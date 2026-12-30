/**
 * 忆织 MemWeave —— 写入治理
 * 管线：硬规则 → 精确去重 → 近似合并 → 语义键冲突 → 风险分级 → 落库 + 审计
 */

import { contentHash } from "../core/hash";
import { matchSensitive } from "../core/sensitive";
import {
  cosine,
  extractKeywords,
  mergeAliasGroups,
  normalizeAliases,
  personaAliasGroups,
  tf,
  tokenize,
} from "../core/tokenize";
import type { Actor, ErrCode, Evidence, Level, MemoryEntry, Tier, Verdict } from "../core/types";
import type { WeaveEnv } from "./db";
import { DEFAULT_AUTOLINK, autoLink, setSessionTag, type AutoLinkConfig } from "./link";
import {
  addAudit,
  appendUndo,
  listConflicts,
  reviseMemory,
  findConflictingSemanticKey,
  getPersona,
  insertCandidate,
  insertConflict,
  getCandidate,
  insertMemory,
  listRecentByLevel,
  newId,
  restoreMemory,
  type CandidateRow,
  type ConflictRow,
  findScopedByHash,
} from "./dao";
import { LEVEL_ORDER } from "../core/types";

export interface WriteInput {
  level: Level;
  content: string;
  project?: string | null;
  section?: string | null;
  keywords?: string[];
  importance?: number;
  semanticKey?: string | null;
  evidence?: Evidence[];
  source?: string;
  tier?: Tier;
  validTo?: number | null;
  /** 附录 A governance.autoAcceptLowRisk：AI 低风险写入是否直接入库（缺省 true） */
  autoAccept?: boolean;
  /** 附录 A governance.requireConfirmFor：需二次确认的写入类型（rules/soul/delete…） */
  requireConfirmFor?: string[];
  /** 附录 A governance.sensitivePatterns：附加敏感词正则（"default" 或省略 = 仅内置） */
  extraSensitive?: string[];
  /** governance.disabledSensitive：用户关闭的内置规则 id（凭据类锁定规则不受影响） */
  disabledSensitive?: string[];
  /** 附录 A recall.synonymsFile：附加同义词组（词表归一扩展） */
  extraAliasGroups?: string[][];
  /** 包含度判据（缺省开） */
  containment?: { enabled: boolean; jaccard: number; containment: number };
  /** 惊讶度定初始重要度（缺省开；只在未显式传 importance 时生效） */
  surprise?: boolean;
  /** 来源加权（缺省开） */
  sourceWeight?: boolean;
  /** 写入会话标记 `<sessionId>#<turn>` */
  sessionTag?: string | null;
  /** 宿主隐私检测已命中时，禁止自动替换现有事实。 */
  isSensitive?: boolean;
  /** 自动建边参数 */
  autoLink?: AutoLinkConfig;
}

/** 判据默认值 */
export const DEFAULT_CONTAINMENT = { enabled: true, jaccard: 0.6, containment: 0.78 };

/** 中文二元组 + 拉丁词集合*/
export function bigramSet(text: string): Set<string> {
  return new Set(tokenize(text));
}

/**
 * 近似合并要对近 100 条同层条目逐条算 TF/Jaccard，缓存按条目不可变标识失效。
 */
const tfCache = new Map<string, { stamp: string; tf: Map<string, number> }>();
const bigramCache = new Map<string, { stamp: string; set: Set<string> }>();
const entryStamp = (e: MemoryEntry): string => `${e.updatedAt}|${e.hash}`;

function cachedTf(e: MemoryEntry): Map<string, number> {
  const stamp = entryStamp(e);
  const hit = tfCache.get(e.id);
  if (hit && hit.stamp === stamp) return hit.tf;
  const value = tfOf(e.content);
  if (tfCache.size >= 50000) tfCache.clear();
  tfCache.set(e.id, { stamp, tf: value });
  return value;
}

function cachedBigramSet(e: MemoryEntry): Set<string> {
  const stamp = entryStamp(e);
  const hit = bigramCache.get(e.id);
  if (hit && hit.stamp === stamp) return hit.set;
  const value = bigramSet(e.content);
  if (bigramCache.size >= 50000) bigramCache.clear();
  bigramCache.set(e.id, { stamp, set: value });
  return value;
}

export function setOverlap(a: Set<string>, b: Set<string>): { inter: number; jaccard: number; containment: number } {
  if (a.size === 0 || b.size === 0) return { inter: 0, jaccard: 0, containment: 0 };
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) inter += 1;
  return { inter, jaccard: inter / (a.size + b.size - inter), containment: inter / Math.min(a.size, b.size) };
}

/** 来源因子：主人 1.33 / AI 转述主人原话 1.2 / 其他 1.0 */
export function sourceFactor(input: Pick<WriteInput, "level" | "evidence">, actor: Actor): number {
  if (actor === "human") return 1.33;
  if (actor === "agent" && (input.level === "user" || (input.evidence ?? []).some((e) => e && typeof e.quote === "string" && e.quote.trim().length > 0))) {
    return 1.2;
  }
  return 1.0;
}

/** imp = clamp(round(3 × (0.8 + 0.4 × s) × sourceFactor), 1, 5)，s = 1 − max Jaccard */
export function initialImportance(surprise: number, factor: number): number {
  const s = Math.max(0, Math.min(1, surprise));
  return Math.max(1, Math.min(5, Math.round(3 * (0.8 + 0.4 * s) * factor)));
}

export interface WriteOutcome {
  ok: boolean;
  code?: ErrCode;
  id?: string;
  deduped?: boolean;
  mergedInto?: string;
  conflictId?: string;
  verdict?: Verdict;
  message?: string;
  /** 本次自动建的边数 */
  links?: number;
  /** 附加步骤（⑦）失败说明；不影响写入结果 */
  warn?: string;
}

export const MAX_CONTENT = 2000;
export const MERGE_THRESHOLD = 0.92;

/** 敏感拦截：只回类别，不回显原文 */
/** 删除性质的表述（L2 须人确认） */
const DELETE_NATURE = /删除|遗忘|作废|废止|不再有效|撤销|清空|作废/;

/** 纯推测（L3 拒绝） */
const SPECULATION = /可能|大概|猜测|好像|也许|估计|应该吧/;
const UNCERTAIN_UPDATE = /不确定|未确定|不清楚|不知道|未知|待定|暂定|似乎|或许|记不清|不记得|疑似|待确认|尚未确认|[?？]|\b(?:maybe|perhaps|unknown|unsure|probably|might|uncertain|tbd)\b/i;

/** 只用内置规则扫描（全部开启） */
export function scanSensitive(text: string): string | null {
  return matchSensitive(text);
}

function tfOf(text: string): Map<string, number> {
  return tf(tokenize(text));
}

function specToCandidate(id: string, input: WriteInput, risk: string, reason: string): CandidateRow {
  return {
    id,
    level: input.level,
    project: input.project ?? null,
    section: input.section ?? null,
    content: input.content,
    keywords: input.keywords ?? [],
    importance: input.importance ?? 3,
    semanticKey: input.semanticKey ?? null,
    evidence: input.evidence ?? [],
    tier: input.tier ?? "hot",
    validTo: input.validTo ?? null,
    verdict: "pending",
    risk,
    reason,
    mergedInto: null,
    createdAt: Date.now(),
    decidedAt: null,
    decidedBy: null,
  };
}

/** 内置规则（可关闭部分）+ 附录 A governance.sensitivePatterns 自定义正则；坏正则跳过（不阻塞） */
export function scanSensitiveContent(text: string, extra?: string[], disabled?: string[]): string | null {
  const hit = matchSensitive(text, extra, disabled);
  // 自定义规则只报类别，不把规则原文写进错误信息 / 审计
  return hit && hit.startsWith("custom:") ? "custom" : hit;
}


export function preferenceItem(entry: Pick<WriteInput, "level" | "semanticKey" | "content">): string | undefined {
  if (entry.level !== "user" || !/^(?:user\.|pref\.)?(?:likes|interests|hobbies|favorites|preferences)$/i.test(entry.semanticKey?.trim() ?? "")) return;
  const match = /^(?:用户|主人|我)(?:也|还|平时|一直)?(?:喜欢|喜爱|爱好|热爱|偏爱|偏好)\s*([^，。！？；,;?!\n]{1,48})[。！!]?$/.exec(entry.content.trim());
  const item = match?.[1].trim().toLowerCase();
  if (!item || /只有|仅限|不|但|最爱|而非|除外|改成|改为|取消|可能|似乎|也许|暂时|今天|这次/.test(item)) return;
  return item;
}

export function sameValidity(old: MemoryEntry | null, input: Pick<WriteInput, "validTo">, now = Date.now()): boolean {
  const end = input.validTo ?? null;
  if (end !== null && (!Number.isFinite(end) || end <= now)) return false;
  return !old || (old.validTo === end && (old.validFrom == null || old.validFrom <= now));
}

type Fact = Pick<WriteInput, "level" | "project" | "section" | "semanticKey" | "content" | "validTo">;

export function factScope(e: Omit<Fact, "content" | "validTo">) {
  return { level: e.level, project: e.project?.trim() || null, section: e.section?.trim() || null, semanticKey: e.semanticKey?.trim() || null };
}

export function factRisk(content: string, level: Level) {
  return {
    dangerousLevel: level === "rules" || level === "soul",
    deleteNature: DELETE_NATURE.test(content),
    speculative: SPECULATION.test(content),
    uncertain: UNCERTAIN_UPDATE.test(content) || /(?:临时命令|仅本次|只是举例|以下是引用|据说|听说|假设|如果|(?:他|她)说[：:“"])/.test(content),
  };
}

/** 仅判定占位关系；恢复、改写、送审或拒绝由各入口按权限决定。 */
export function inspectFact(env: WeaveEnv, input: Fact, excludeId?: string) {
  const scope = factScope(input);
  const hash = contentHash(input.content.trim());
  const match = findScopedByHash(env, hash, scope);
  const occupied = match && match.id !== excludeId ? match : null;
  const contenders = scope.semanticKey ? findConflictingSemanticKey(env, scope.semanticKey, scope).filter(e => e.id !== excludeId) : [];
  const item = preferenceItem(input);
  const compatible = !!item && contenders.every(e => preferenceItem(e) && sameValidity(e, input));
  const duplicate = occupied?.status === "active" ? occupied : compatible ? contenders.find(e => preferenceItem(e) === item) : undefined;
  const conflict = contenders.find(e => !compatible && e.id !== duplicate?.id);
  const action = occupied && !sameValidity(occupied, input) ? "validity-mismatch" : duplicate ? "duplicate" : conflict ? "conflict" : occupied ? "restore" : "insert";
  return { scope, hash, occupied, contenders, compatible, duplicate, action, target: duplicate ?? conflict ?? occupied } as const;
}

// 只合并同一提案，不因重投刷新创建时间、证据或绝对期限。
function repeatProposal(env: WeaveEnv, proposal: CandidateRow) {
  const rows = env.db.prepare(
    "SELECT id FROM candidates WHERE verdict=? AND level=? AND reason=? AND content=? AND valid_to IS ? AND merged_into IS NULL",
  ).all(proposal.verdict, proposal.level, proposal.reason, proposal.content, proposal.validTo ?? null);
  for (const { id } of rows) {
    const prior = getCandidate(env, String(id));
    if (prior && prior.project === proposal.project && prior.section === proposal.section && prior.semanticKey === proposal.semanticKey &&
        prior.tier === proposal.tier && prior.importance === proposal.importance && JSON.stringify(prior.keywords) === JSON.stringify(proposal.keywords) &&
        JSON.stringify(prior.evidence) === JSON.stringify(proposal.evidence)) return prior;
  }
}

export function trustedTarget(env: WeaveEnv, e: MemoryEntry, input: Fact) {
  return e.status === "active" && e.tier !== "core" && !(e as MemoryEntry & { is_sensitive?: number }).is_sensitive &&
    sameValidity(e, input) && !DELETE_NATURE.test(e.content) &&
    !listConflicts(env, "open").some(c => c.contenders.some(t => t.id === e.id));
}

// 语义键只是分组提示，不是覆盖授权。只识别已知单值模板或主体不变的明确纠正。
function singleValueCorrection(old: MemoryEntry, content: string): boolean {
  const key = old.semanticKey?.trim() ?? "";
  const both = (pattern: RegExp) => pattern.test(old.content) && pattern.test(content);
  if (old.level === "user") {
    if (key === "user.reply.language") return both(/^用户偏好的回复语言：(简体中文|繁体中文|中文|英文|英语|日语|日文)$/);
    if (key === "user.reply.style") return both(/^用户偏好的回复风格：(简洁|精简|详细|简短|分点|结构化)$/);
    if (key === "user.editor.default") return both(/^用户默认编辑器：(VS Code|Vim|Neovim|Emacs|Cursor|Qoder|WebStorm|Zed)$/i);
  }
  if (old.level === "project" && key === "project.package-manager" && old.project) {
    const prefix = old.project + " 项目包管理器：";
    return [old.content, content].every(s => s.startsWith(prefix) && /^(pnpm|npm|yarn|bun)$/.test(s.slice(prefix.length)));
  }
  if (old.level !== "project" && old.level !== "fact") return false;
  if (/^(?:[\w-]+\.)+port$/i.test(key)) {
    const port = /^(.+?(?:端口|\bport)|端口|port)\s*(?:为|是|[:：=]|改为|改成|更正为|is)?\s*(\d{1,5})[。.]?$/i;
    const a = port.exec(old.content), b = port.exec(content);
    return !!a && !!b && a[1] === b[1] && (!!old.project || !/^(?:端口|port)$/i.test(a[1].trim())) &&
      [a, b].every(m => Number(m[2]) > 0 && Number(m[2]) <= 65535);
  }
  return /^(?:[\w-]+\.)+(?:release|ship)$/.test(key) && /^发布只走[^，。；、\n]+$/.test(old.content) &&
    /^发布改走[^，。；、\n]+$/.test(content);
}

export async function writeMemory(
  env: WeaveEnv,
  input: WriteInput,
  actor: Actor,
  finishPending?: (id: string) => WriteOutcome | undefined,
): Promise<WriteOutcome> {
  try {
    return await env.withWrite(() => {
      const out = writeMemorySync(env, input, actor);
      return out.ok && out.verdict === "pending" && out.id ? finishPending?.(out.id) ?? out : out;
    });
  } catch (e) {
    return { ok: false, code: "E_DB", message: "memory write failed: " + String(e) };
  }
}

export function writeMemorySync(env: WeaveEnv, input: WriteInput, actor: Actor): WriteOutcome {
  // Preserve the source wording; identity aliases are normalized only in retrieval metadata, not in stored content.
  const personaCfg = getPersona(env).config;
  const content = (input.content ?? "").trim();
  const audit = (o: WriteOutcome, extra: { reason?: string; target?: string }): void => {
    addAudit(env, {
      actor,
      action: "memory.write",
      target: extra.target ?? "-",
      after: o.code === "E_SENSITIVE" ? undefined : content.slice(0, 200),
      reason: (o.code ?? "ok") + (extra.reason ? " / " + extra.reason : ""),
      // 轮后通知按会话圈定窗口；sessionTag 形如 `<sessionId>#<turn>`
      sessionId: input.sessionTag ? input.sessionTag.split("#")[0] : undefined,
    });
  };

  // ① 硬规则
  if (content.length === 0 || content.length > MAX_CONTENT) {
    const o: WriteOutcome = {
      ok: false,
      code: "E_VALID",
      verdict: "rejected",
      message: "content length invalid (1.." + MAX_CONTENT + ")",
    };
    audit(o, { reason: "length" });
    return o;
  }
  const sensitive = scanSensitiveContent(content, input.extraSensitive, input.disabledSensitive);
  if (sensitive) {
    const o: WriteOutcome = {
      ok: false,
      code: "E_SENSITIVE",
      verdict: "rejected",
      message: "sensitive pattern matched: " + sensitive,
    };
    audit(o, { reason: "sensitive:" + sensitive });
    return o;
  }

  const { scope, hash, occupied, contenders, compatible, duplicate } = inspectFact(env, { ...input, content });
  const semKey = scope.semanticKey;
  input = { ...input, ...scope, content };
  const sameScope = (e: MemoryEntry) => JSON.stringify(factScope(e)) === JSON.stringify(scope);
  const strictMode = personaCfg.strict === true;
  const human = actor === "human";
  const { dangerousLevel, deleteNature, uncertain, speculative } = factRisk(content, input.level);
  const confirmCats = new Set(input.requireConfirmFor ?? ["rules", "soul", "delete"]);
  const protectedWrite = strictMode || dangerousLevel || deleteNature || confirmCats.has(input.level) || input.autoAccept === false;

  // ② 有效期不是唯一键，不能把期限变化误报成重复或恢复过期记录。
  if ((occupied && !sameValidity(occupied, input)) || (input.validTo != null && (!Number.isFinite(input.validTo) || (!human && input.validTo <= Date.now())))) {
    const o: WriteOutcome = { ok: false, code: "E_VALID", verdict: "rejected", message: "validity differs or is not current" };
    audit(o, { reason: "validity-mismatch", target: occupied?.id });
    return o;
  }
  if (duplicate) {
    const o: WriteOutcome = { ok: true, deduped: true, id: duplicate.id, verdict: "accepted" };
    audit(o, { reason: duplicate === occupied ? "dedupe" : "preference-duplicate", target: duplicate.id });
    return o;
  }
  if ((contenders.length && (speculative || uncertain)) || (!human && (uncertain || (speculative && !input.evidence?.length)))) {
    const o: WriteOutcome = { ok: false, code: "E_VALID", verdict: "rejected", message: "uncertain semantic update" };
    audit(o, { reason: "uncertain-update" });
    return o;
  }
  if (occupied && (!contenders.length || compatible) && !protectedWrite) {
    restoreMemory(env, occupied.id, actor);
    appendUndo(env, { actor, action: "memory.update", target: occupied.id, payload: { before: { status: occupied.status }, after: { status: "active" } } });
    const o: WriteOutcome = { ok: true, deduped: true, id: occupied.id, verdict: "accepted" };
    audit(o, { reason: "dedupe-restore", target: occupied.id });
    return o;
  }

  // ③ 近似合并（同层近期条目 cosine > 0.92；或 Jaccard ≥ 0.60 且包含度 ≥ 0.78）
  const vec = tfOf(content);
  const cont = input.containment ?? DEFAULT_CONTAINMENT;
  const mySet = bigramSet(content);
  // 有键时只走同范围键匹配；无键时，否定、数字等变化也不能当作复述。
  const markers = (s: string) => (s.match(/不|没|无|禁止|禁用|关闭|取消|反对|讨厌|失败|改为|改成|更正|纠正|\d+(?:\.\d+)*|\b(?:not|never|no|off|disabled)\b/gi) ?? []).join("|");
  const newMarkers = markers(content);
  for (const e of semKey || protectedWrite ? [] : listRecentByLevel(env, input.level, 100)) {
    if (e.status !== "active" || !sameScope(e) || !sameValidity(e, input) || markers(e.content) !== newMarkers) continue;
    const sim = cosine(vec, cachedTf(e));
    let reason = "cosine=" + sim.toFixed(3);
    let near = sim > MERGE_THRESHOLD;
    if (!near && cont.enabled) {
      const oldSet = cachedBigramSet(e);
      const ov = setOverlap(mySet, oldSet);
      // 新版更全：完整包含旧条目且明显更长 → 不吞新的，进 L2 让人决定是否替换
      const oldCovered = oldSet.size > 0 ? ov.inter / oldSet.size : 0;
      if (oldCovered >= 0.9 && content.length >= e.content.length * 1.3 && e.status === "active") {
        const candId = newId();
        const keywordsNew = input.keywords && input.keywords.length > 0 ? input.keywords : extractKeywords(content);
        insertCandidate(env, {
          ...specToCandidate(candId, { ...input, content, keywords: keywordsNew }, "L2", "revise-need-human"),
          mergedInto: e.id,
          patch: { content, keywords: keywordsNew },
        });
        const o: WriteOutcome = {
          ok: true,
          id: candId,
          verdict: "pending",
          message: "newer version covers " + e.id + "; routed to candidates for human confirm",
        };
        audit(o, {
          reason: "supersede jaccard=" + ov.jaccard.toFixed(2) + " covered=" + oldCovered.toFixed(2),
          target: e.id,
        });
        return o;
      }
      if (ov.jaccard >= cont.jaccard && ov.containment >= cont.containment) {
        near = true;
        reason = "jaccard=" + ov.jaccard.toFixed(2) + " containment=" + ov.containment.toFixed(2);
      }
    }
    if (near) {
      // 检查是否含有新信息（新内容明显更长，或包含新的关键实体）
      const oldLen = e.content.length;
      const newLen = content.length;
      const lenDelta = newLen - oldLen;
      const lenRatio = oldLen > 0 ? newLen / oldLen : 1;
      
      // 如果新内容明显更长（>30%），可能包含新事实
      const hasNewInfo = lenDelta > 50 && lenRatio > 1.3;
      
      // 如果检测到新信息，进入候选让人判断
      if (hasNewInfo && e.status === "active") {
        const candId = newId();
        const keywordsNew = input.keywords && input.keywords.length > 0 ? input.keywords : extractKeywords(content);
        insertCandidate(env, {
          ...specToCandidate(candId, { ...input, content, keywords: keywordsNew }, "L2", "merge-with-new-info"),
          mergedInto: e.id,
          patch: { content, keywords: keywordsNew },
        });
        const o: WriteOutcome = {
          ok: true,
          id: candId,
          verdict: "pending",
          message: "similar to " + e.id + " but contains new information; needs human review",
        };
        audit(o, {
          reason: reason + " lenDelta=" + lenDelta + " ratio=" + lenRatio.toFixed(2),
          target: e.id,
        });
        return o;
      }
      
      // 纯重复或内容缩短：直接合并
      const o: WriteOutcome = {
        ok: true,
        mergedInto: e.id,
        id: e.id,
        verdict: "merged",
        message: "merged into " + e.id,
      };
      addAudit(env, {
        actor,
        action: "memory.merge",
        target: e.id,
        after: content.slice(0, 200),
        reason,
      });
      // 撤销留痕（weave_restore「找回被吞原文」/）：被并掉的原文整体存 undo 台账
      appendUndo(env, {
        actor,
        action: "govern.resurrect",
        target: e.id,
        payload: {
          level: input.level,
          project: input.project ?? null,
          section: input.section ?? null,
          content,
          keywords: input.keywords ?? null,
          importance: input.importance ?? 3,
          semanticKey: input.semanticKey ?? null,
          evidence: input.evidence ?? [],
          tier: input.tier ?? "hot",
          validTo: input.validTo ?? null,
        },
      });
      return o;
    }
  }

  const keywords = normalizeAliases(
    input.keywords && input.keywords.length > 0 ? input.keywords : extractKeywords(content),
    mergeAliasGroups(personaAliasGroups(personaCfg), input.extraAliasGroups),
  );

  // ④ 仅单一、未冻结的低风险目标可原位更新。与 undo 同事务，复用 DAO 同步索引。
  if (semKey && contenders.length && !compatible) {
    const old = contenders[0];
    const ordinary = !input.isSensitive && (human || actor === "agent") && old.tier !== "core" && input.tier !== "core" &&
      !(old as MemoryEntry & { is_sensitive?: number }).is_sensitive && !DELETE_NATURE.test(old.content);
    if (ordinary && !protectedWrite && !occupied && contenders.length === 1 && trustedTarget(env, old, input) && singleValueCorrection(old, content)) {
      const { content: former, keywords: oldKeywords, evidence, source, validFrom, validTo, importance, tier } = old;
      const before = { content: former, keywords: oldKeywords, evidence, source, validFrom, validTo, importance, tier };
      const after = {
        content, keywords, evidence: input.evidence ?? [], source: input.source ?? actor,
        validFrom: Date.now(), validTo: input.validTo === undefined ? validTo : input.validTo,
        importance: input.importance ?? importance, tier: input.tier ?? tier,
      };
      const result = reviseMemory(env, old.id, after, actor, old.updatedAt);
      if (!result.ok) return { ok: false, code: result.code };
      appendUndo(env, { actor, action: "memory.update", target: old.id, payload: { before, after } });
      const o: WriteOutcome = { ok: true, id: old.id, verdict: "accepted" };
      audit(o, { reason: "semantic-update", target: old.id });
      return o;
    } else if (ordinary && !protectedWrite) {
      const result: WriteOutcome = { ok: false, code: "E_VALID", verdict: "rejected", message: "ambiguous update; existing memory retained" };
      audit(result, { reason: "ambiguous-update", target: old.id });
      return result;
    } else {
      const candId = newId();
      const proposal: CandidateRow = { ...specToCandidate(candId, input, "L2", "semantic-key-conflict"), verdict: "frozen" };
      const prior = repeatProposal(env, proposal);
      const open = prior && listConflicts(env, "open").find(c => c.contenders.some(t => t.id === prior.id));
      if (open) return { ok: false, code: "E_CONFLICT", conflictId: open.id, verdict: "frozen", message: "semantic key conflict frozen" };
      const conflictId = newId();
      insertCandidate(env, proposal);
      const conflict: ConflictRow = {
        id: conflictId,
        semanticKey: semKey,
        contenders: [
          ...contenders.map((c) => ({
            id: c.id,
            level: c.level,
            content: c.content,
            createdAt: c.createdAt,
            updatedAt: c.updatedAt, project: c.project, section: c.section, validTo: c.validTo,
          })),
          { id: candId, level: input.level, content, createdAt: Date.now() },
        ],
        winnerId: null,
        status: "open",
        note: null,
        createdAt: Date.now(),
        resolvedAt: null,
      };
      insertConflict(env, conflict);
      const o: WriteOutcome = {
        ok: false,
        code: "E_CONFLICT",
        conflictId,
        verdict: "frozen",
        message: "semantic key conflict frozen",
      };
      audit(o, { reason: "conflict:" + semKey, target: conflictId });
      return o;
    }
  }

  // ⑤ 风险分级
  // 附录 A governance.requireConfirmFor：缺省 rules/soul/delete 三类需二次确认
  const needConfirm =
    !!occupied ||
    (strictMode && !human) ||
    confirmCats.has(input.level) ||
    (confirmCats.has("delete") && deleteNature);
  if (needConfirm || (!human && input.autoAccept === false)) {
    const reason = !needConfirm ? "auto-accept-off" : strictMode && !human ? "strict-mode-need-human"
      : dangerousLevel || confirmCats.has(input.level) ? "level-need-confirm" : "delete-nature";
    const proposal = specToCandidate(newId(), { ...input, keywords }, "L2", reason);
    const prior = repeatProposal(env, proposal);
    if (prior) return { ok: true, id: prior.id, verdict: "pending", deduped: true };
    insertCandidate(env, proposal);
    const o: WriteOutcome = { ok: true, id: proposal.id, verdict: "pending",
      message: needConfirm ? "routed to candidates for human confirm" : "autoAcceptLowRisk off: routed to candidates" };
    audit(o, { reason: "L2", target: proposal.id });
    return o;
  }

  // ⑥ 落库 + 审计
  // 只在调用方没显式传 importance 时，按惊讶度 × 来源定初始重要度（不影响把关）
  let importance = input.importance ?? 3;
  if (input.importance === undefined && (input.surprise !== false || input.sourceWeight !== false)) {
    let s = 1;
    if (input.surprise !== false) {
      let maxJ = 0;
      for (const e of listRecentByLevel(env, input.level, 200)) {
        if (e.status !== "active") continue;
        const j = setOverlap(mySet, cachedBigramSet(e)).jaccard;
        if (j > maxJ) maxJ = j;
      }
      s = 1 - maxJ;
    }
    const fac = input.sourceWeight !== false ? sourceFactor(input, actor) : 1;
    importance = input.surprise !== false ? initialImportance(s, fac) : Math.max(1, Math.min(5, Math.round(3 * fac)));
  }
  const id = newId();
  const ts = Date.now();
  const entry: MemoryEntry = {
    id,
    level: input.level,
    project: input.project ?? null,
    section: input.section ?? null,
    content,
    keywords,
    importance,
    status: "active",
    semanticKey: semKey,
    confidence: null,
    validFrom: ts,
    validTo: input.validTo ?? null,
    evidence: input.evidence ?? [],
    hash,
    source: input.source ?? actor,
    accessCount: 0,
    tier: input.tier ?? "hot",
    createdAt: ts,
    updatedAt: ts,
  };
  // 初始化敏感标记为0，后续由上层修改
  (entry as any).is_sensitive = 0;
  insertMemory(env, entry);
  // 撤销留痕：新写条目窗口内可一键回滚（归档）
  appendUndo(env, { actor, action: "memory.write", target: id, payload: { id } });
  const o: WriteOutcome = { ok: true, id, verdict: "accepted" };
  audit(o, { reason: "L0", target: id });
  // ⑦ 落库之后建边；失败不回滚 ⑥，只记 warn
  try {
    if (input.sessionTag) setSessionTag(env, entry.level, id, input.sessionTag);
    const r = autoLink(env, entry, input.sessionTag ?? null, input.autoLink ?? DEFAULT_AUTOLINK, ts);
    if (r.created.length > 0) o.links = r.created.length;
  } catch (e) {
    o.warn = "autolink failed: " + String(e);
  }
  return o;
}

/** 查重与冲突检测（默认阈值 0.5，工具可传 threshold） */
export function similar(
  env: WeaveEnv,
  content: string,
  threshold = 0.5,
): { id: string; sim: number }[] {
  const vec = tfOf(content);
  const out: { id: string; sim: number }[] = [];
  for (const level of LEVEL_ORDER) {
    for (const e of listRecentByLevel(env, level, 500)) {
      if (e.status === "archived") continue;
      const sim = cosine(vec, cachedTf(e));
      if (sim >= threshold) out.push({ id: e.id, sim });
    }
  }
  out.sort((x, y) => y.sim - x.sim || (x.id < y.id ? -1 : 1));
  return out;
}
