import { contentHash } from "../../core/hash";
import { isPending, PROMISE_DUE_REASON } from "../../core/promise";
import type { EntryStatus, ErrCode, Level, Verdict } from "../../core/types";
import { addAudit, appendUndo, decideCandidate, findScopedByHash, getCandidate, getDistillGroup, getMemory, matchesContender,
  insertMemory, listCandidates, listConflicts, newId, resolveConflict, reviseMemory, setDistillStatus, updatePersona,
  type CandidateRow, type ConflictRow } from "../../store/dao";
import { DISTILL_CAND_REASON, groupMembers, landDistill, type DistillUndo } from "../../store/distill-queue";
import { ARCHIVE_REASON, CORE_REASON } from "../../store/dream-rounds";
import { factScope, inspectFact, MAX_CONTENT, sameValidity, scanSensitiveContent } from "../../store/govern";
import { CONTRACT_ID_PREFIX, CONTRACT_TEXT_MAX, PROMOTION_REASON } from "../../store/promote";
import { REVIEW_REASON } from "../../store/review";
import { bumpRelation as bumpRelationStore } from "../../store/relation";
import { conflictStamp } from "../conflict-stamp";
import { archiveInTransaction, reviseInTransaction, settlePromise, termsSensitive, type WriteHost } from "../write";

const WRITE_REASONS = new Set(["strict-mode-need-human", "level-need-confirm", "delete-nature", "auto-accept-off", "distill-rules"]);

export class CandidateDecisions {
  constructor(private readonly host: WriteHost, private readonly reloadPersona: () => void) {}

  listCandidates(verdict?: Verdict): CandidateRow[] {
    return listCandidates(this.host.env, verdict);
  }

  /**
   * 候选裁决。晋升候选（reason=contract-promotion）被接受时
   * 只有人可以写 persona.contracts，版本 +1，记审计。
   */
  async decideCandidate(
    id: string,
    verdict: Verdict,
    actor: string,
    targetId?: string,
  ): Promise<{ ok: boolean; code?: ErrCode; message?: string; promoted?: boolean; version?: number }> {
    type Result = { ok: boolean; code?: ErrCode; message?: string; promoted?: boolean; version?: number };
    class Rejected extends Error {
      constructor(readonly result: Result) { super(result.message); }
    }
    let reload = false;
    const result = await this.host.env.withWrite<Result>(() => {
      const cand = getCandidate(this.host.env, id);
      if (!cand || cand.verdict !== "pending") return { ok: false, code: "E_VALID", message: "candidate is not pending" };
      if (actor !== "human") return { ok: false, code: "E_PERM", message: "candidate decision requires human review" };
      if (verdict !== "accepted" && verdict !== "rejected" && verdict !== "merged") return { ok: false, code: "E_VALID" };
      if (verdict !== "rejected" && !sameValidity(null, cand)) return { ok: false, code: "E_VALID", message: "expired proposal" };
      if (verdict === "merged") {
        const target = targetId && getMemory(this.host.env, targetId);
        if (!target || target.status !== "active" || target.level !== cand.level || !sameValidity(target, cand) ||
            JSON.stringify(factScope(target)) !== JSON.stringify(factScope({ ...cand, level: target.level }))) {
          return { ok: false, code: "E_VALID", message: "invalid merge target" };
        }
      }
      // 先关当前候选，避免约定结算把本条再拒绝一次。动作失败必须抛出以回滚裁决和审计。
      const decision = decideCandidate(this.host.env, id, verdict, actor, verdict === "merged" ? targetId : undefined);
      if (!decision.ok) throw new Rejected(decision);
      if (verdict === "merged") return decision;
      const applied = this.applyCandidate(cand, verdict, actor);
      if (!applied.ok) throw new Rejected(applied);
      reload = applied.version !== undefined;
      if (verdict === "accepted" && cand.reason !== REVIEW_REASON && cand.reason !== PROMISE_DUE_REASON) {
        try { bumpRelationStore(this.host.env, { trustDelta: 0.05 }, actor); } catch { /* 关系联动不影响裁决 */ }
      }
      return applied;
    }).catch((e): Result => e instanceof Rejected ? e.result : { ok: false, code: "E_DB", message: String(e) });
    if (result.ok) {
      this.host.scheduleMirror();
      if (reload) this.reloadPersona();
    }
    return result;
  }

  /** 与候选终态同一同步事务，不在这里嵌套 withWrite。 */
  private applyCandidate(
    cand: CandidateRow,
    verdict: "accepted" | "rejected",
    actor: string,
  ): { ok: boolean; code?: ErrCode; message?: string; promoted?: boolean; version?: number } {
    if (verdict === "accepted" && (cand.reason === "revise-need-human" || cand.reason === "merge-with-new-info")) {
      const target = cand.mergedInto && getMemory(this.host.env, cand.mergedInto);
      if (!target || target.level !== cand.level || !cand.patch) return { ok: false, code: "E_VALID", message: "invalid revision proposal" };
      const { updatedAt, hash, ...patch } = cand.patch;
      if (target.status !== "active" || updatedAt === undefined || updatedAt !== target.updatedAt || hash !== contentHash(target.content)) {
        return { ok: false, code: "E_CAS", message: "revision target changed" };
      }
      if (!sameValidity(target, target) || !sameValidity(null, patch) || (cand.validTo != null && cand.validTo !== target.validTo)) {
        return { ok: false, code: "E_VALID", message: "revision validity expired or changed" };
      }
      return reviseInTransaction(this.host, target.id, patch, actor, updatedAt);
    }
    if (verdict === "accepted" && (cand.reason === REVIEW_REASON || cand.reason === PROMOTION_REASON)) {
      const contracts = (this.host.persona().config.contracts ?? []).filter(Boolean);
      if (cand.reason === REVIEW_REASON) {
        if (!contracts.some(c => c.id === cand.mergedInto && c.on)) return { ok: true };
        return updatePersona(this.host.env, { contracts: contracts.map(c => c.id === cand.mergedInto ? { ...c, on: false } : c) }, actor);
      }
      const cid = CONTRACT_ID_PREFIX + (cand.mergedInto ?? cand.id);
      if (contracts.some(c => c.id === cid)) return { ok: true };
      if (contracts.length >= 40) return { ok: false, code: "E_VALID", message: "contracts full (max 40)" };
      contracts.push({ id: cid, text: cand.content.trim().slice(0, CONTRACT_TEXT_MAX), on: true });
      const r = updatePersona(this.host.env, { contracts }, actor);
      return { ...r, promoted: r.ok };
    }
    // 确认约定结果。接受 = 兑现，拒绝 = 落空；只认人（不自动判落空）
    if (cand.reason === PROMISE_DUE_REASON) {
      if (actor !== "human") return { ok: false, code: "E_PERM", message: cand.reason + " requires actor=human" };
      const target = cand.mergedInto ? getMemory(this.host.env, cand.mergedInto) : null;
      if (!target || !isPending(target)) return { ok: true }; // 已经结算过（或已延期另问）：只关掉候选
      const r = settlePromise({ ...this.host, scheduleMirror() {} }, target.id, verdict === "accepted" ? "kept" : "broken", actor);
      return r.ok ? { ok: true } : { ok: false, code: r.code, message: r.message };
    }
    // 覆盖率不足的归纳。接受 = 写 topic（distilled）并落地成员；拒绝 = 这组跳过。只认人
    if (cand.reason === DISTILL_CAND_REASON) {
      if (actor !== "human") return { ok: false, code: "E_PERM", message: cand.reason + " requires actor=human" };
      const gid = cand.semanticKey?.slice(DISTILL_CAND_REASON.length + 1) ?? "";
      const g = getDistillGroup(this.host.env, gid);
      if (!g || g.status !== "open") return { ok: true };
      if (verdict === "rejected") {
        setDistillStatus(this.host.env, g.id, "skipped");
        return { ok: true };
      }
      const members = groupMembers(this.host.env, g);
      if (members.length === 0) return { ok: true };
      const ts = Date.now();
      const mid = newId();
      const hash = contentHash(cand.content);
      const taken = findScopedByHash(this.host.env, hash, { level: "topic", project: cand.project, section: "distilled" });
      insertMemory(this.host.env, {
        id: mid,
        level: "topic",
        project: cand.project,
        section: "distilled",
        content: cand.content,
        keywords: cand.keywords,
        importance: cand.importance,
        status: "active",
        semanticKey: null,
        confidence: null,
        validFrom: ts,
        validTo: null,
        evidence: [],
        hash: taken ? null : hash,
        source: actor,
        accessCount: 0,
        tier: "hot",
        createdAt: ts,
        updatedAt: ts,
      });
      const u: DistillUndo = { ...landDistill(this.host.env, mid, g, members, actor, ts), created: true };
      addAudit(this.host.env, { actor, action: "distill.land", target: mid, reason: "candidate-accepted:" + cand.id });
      appendUndo(this.host.env, { actor, action: "distill.land", target: mid, payload: u });
      return { ok: true };
    }
    const kind =
      cand.reason === ARCHIVE_REASON ? "archive" : cand.reason === CORE_REASON ? "core" : WRITE_REASONS.has(cand.reason ?? "") ? "write" : null;
    if (!kind) return { ok: true };
    if (actor !== "human") return { ok: false, code: "E_PERM", message: cand.reason + " requires actor=human" };
    if (kind === "write") {
      if (verdict !== "accepted" || cand.level === "persona") return { ok: true };
      const result = this.landFact(cand, actor, "candidate-accepted:" + cand.id);
      if (!result.ok) return result;
      if (result.created) {
        // 撤回编辑也会刷新时间戳；按落库后的实际字段校验，不比较访问计数和更新时间。
        const { updatedAt: _updatedAt, accessCount: _accessCount, ...after } = getMemory(this.host.env, result.id)!;
        appendUndo(this.host.env, { actor, action: "memory.write", target: result.id, payload: { id: result.id, after } });
      }
      return { ok: true };
    }
    const target = cand.mergedInto ? getMemory(this.host.env, cand.mergedInto) : null;
    if (!target) return { ok: true };
    if (kind === "archive") {
      if (verdict === "accepted") {
        archiveInTransaction(this.host, target.id, actor);
      } else if (target.status === "stale") {
        const fact = inspectFact(this.host.env, { ...target, validTo: null }, target.id);
        if (fact.duplicate || (!fact.compatible && fact.contenders.length)) return { ok: false, code: "E_CAS" };
        reviseMemory(this.host.env, target.id, { status: "active", validTo: null }, actor);
        appendUndo(this.host.env, { actor, action: "dream.status", target: target.id, payload: { before: { status: "stale", validTo: target.validTo }, after: { status: "active", validTo: null } } });
      }
      return { ok: true };
    }
    if (verdict === "accepted" && target.tier !== "core") {
      reviseMemory(this.host.env, target.id, { tier: "core" }, actor);
      appendUndo(this.host.env, { actor, action: "memory.update", target: target.id, payload: { before: { tier: target.tier }, after: { tier: "core" } } });
    }
    return { ok: true };
  }

  /** 审批和冲突胜者走同一落库检查；冲突的撤销由外层整组记录。 */
  private landFact(cand: CandidateRow, actor: string, reason: string):
    { ok: true; id: string; created: boolean } | { ok: false; code: ErrCode; message?: string } {
    const { env, config, sensitivityDetector } = this.host;
    const content = cand.content.trim();
    const ts = Date.now();
    if (!content || content.length > MAX_CONTENT || cand.level === "persona" || !sameValidity(null, cand)) return { ok: false, code: "E_VALID" };
    const { custom, disabled } = termsSensitive(config);
    const privacy = config.privacy;
    if (scanSensitiveContent(content, custom, disabled) ||
        (privacy?.enabled && privacy.detectPII && privacy.strictMode && sensitivityDetector?.detect(content, privacy).length)) {
      return { ok: false, code: "E_SENSITIVE" };
    }
    const fact = inspectFact(env, { ...cand, level: cand.level as Level, content, semanticKey: cand.reason === "distill-rules" ? null : cand.semanticKey });
    if (fact.action === "validity-mismatch") return { ok: false, code: "E_VALID", message: "validity differs or is not current" };
    if (fact.duplicate) return { ok: true, id: fact.duplicate.id, created: false };
    if (fact.action === "conflict") return { ok: false, code: "E_CONFLICT", message: "semantic target changed" };
    const id = newId();
    insertMemory(env, { ...fact.scope, id, content, keywords: cand.keywords, importance: cand.importance, status: "active",
      confidence: null, validFrom: ts, validTo: cand.validTo ?? null, evidence: cand.evidence, hash: fact.occupied ? null : fact.hash,
      source: actor, accessCount: 0, tier: cand.tier, createdAt: ts, updatedAt: ts });
    addAudit(env, { actor, action: "memory.write", target: id, after: content.slice(0, 200), reason });
    return { ok: true, id, created: true };
  }

  listConflicts(status?: string): ConflictRow[] {
    return listConflicts(this.host.env, status);
  }

  /**
   * 冲突裁决：只裁决 open 的冲突。
   * 语义键冲突里新写入的一方是冻结候选（不是记忆）：选它时把候选落成记忆，败者归档；
   * 不选它时候选记为 rejected。整次裁决写一条 undo，可在治理页撤销。
   */
  resolveConflict(id: string, winnerId: string | null, actor: string): { ok: boolean; code?: ErrCode; message?: string; memoryId?: string } {
    if (actor !== "human") return { ok: false, code: "E_PERM" };
    const db = this.host.env.db;
    db.exec("SAVEPOINT resolve_conflict");
    try {
      const result = this.resolveInTransaction(id, winnerId, actor);
      if (!result.ok) db.exec("ROLLBACK TO resolve_conflict");
      db.exec("RELEASE resolve_conflict");
      if (result.ok) this.host.scheduleMirror();
      return result;
    } catch (err) {
      db.exec("ROLLBACK TO resolve_conflict; RELEASE resolve_conflict");
      return { ok: false, code: "E_DB", message: String(err) };
    }
  }

  private resolveInTransaction(id: string, winnerId: string | null, actor: string): { ok: boolean; code?: ErrCode; message?: string; memoryId?: string } {
    const conflict = listConflicts(this.host.env).find((c) => c.id === id);
    if (!conflict) return { ok: false, code: "E_VALID", message: "conflict not found" };
    if (conflict.status !== "open") return { ok: false, code: "E_VALID", message: "conflict already resolved" };
    if (winnerId !== null && !conflict.contenders.some((t) => t.id === winnerId)) {
      return { ok: false, code: "E_VALID", message: "winner is not a contender" };
    }
    for (const t of conflict.contenders) {
      const memory = getMemory(this.host.env, t.id);
      const candidate = memory ? null : getCandidate(this.host.env, t.id);
      // 旧冲突只记录正文；新冲突在原 JSON 内也保存提名时的范围与版本。
      if (memory ? (memory.status !== "active" || !matchesContender(t, memory, conflict.semanticKey))
          : (!candidate || candidate.verdict !== "frozen" || candidate.content !== t.content || candidate.level !== t.level)) {
        return { ok: false, code: "E_CAS", message: "conflict contender changed" };
      }
      if (memory && t.id === winnerId && !sameValidity(memory, memory)) return { ok: false, code: "E_VALID" };
    }
    const r = resolveConflict(this.host.env, id, winnerId, actor);
    if (!r.ok) return r;
    const undo: { conflictId: string; archived: Array<{ id: string; before: EntryStatus }>; candidates: string[]; created: string | null } = {
      conflictId: id,
      archived: r.archived ?? [],
      candidates: [],
      created: null,
    };
    let memoryId: string | undefined;
    for (const t of conflict.contenders) {
      const cand = getMemory(this.host.env, t.id) ? null : getCandidate(this.host.env, t.id);
      if (!cand || cand.verdict !== "frozen") continue;
      undo.candidates.push(cand.id);
      if (t.id === winnerId && cand.level !== "persona") {
        const result = this.landFact(cand, actor, "conflict-resolved:" + id);
        if (!result.ok) return result;
        if (result.created) undo.created = result.id;
        memoryId = result.id;
        const decision = decideCandidate(this.host.env, cand.id, "accepted", actor, memoryId);
        if (!decision.ok) return decision;
      } else {
        const decision = decideCandidate(this.host.env, cand.id, "rejected", actor);
        if (!decision.ok) return decision;
      }
    }
    appendUndo(this.host.env, { actor, action: "conflict.resolve", target: id, payload: { ...undo, stamp: conflictStamp(this.host.env, id, undo.created) } });
    return { ok: true, memoryId };
  }

}
