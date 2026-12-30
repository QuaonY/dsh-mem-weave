/**
 * test/conflict：同 semanticKey 互斥结论 ⇒ 双方便都不注入
 * （S2 快照 / S3 增量 / 召回三路都不得出现），人工裁决后胜者恢复可注入。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSchema } from "../src/store/migrate";
import { insertMemory, newId } from "../src/store/dao";
import { contentHash } from "../src/core/hash";

import { openService } from "../src/host/index";
import type { WeaveService } from "../src/host/service";
import type { WeaveEnv } from "../src/store/db";

let dir: string;
let env: WeaveEnv;
let service: WeaveService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-conflict-"));
  const rt = openService(dir);
  env = rt.env;
  service = rt.service;
});

afterEach(() => {
  service.stopMirror(false);
  env.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("候选绝对有效期", () => {
  const base = { level: "user", semanticKey: "user.editor.default", content: "默认编辑器 Zed" } as const;
  afterEach(() => { vi.restoreAllMocks(); });

  it("v16 的待审记录补列后仍可审批", async () => {
    const c = await service.remember({ ...base, autoAccept: false }, "agent");
    env.db.exec("ALTER TABLE candidates DROP COLUMN valid_to; UPDATE schema_version SET version=16");
    ensureSchema(env);
    expect(service.listCandidates("pending")[0].validTo).toBeNull();
    expect((await service.decideCandidate(c.id!, "accepted", "human")).ok).toBe(true);
    expect(service.listMemory({ level: "user" })[0].validTo).toBeNull();
  });

  it("并发提案和裁决只生效一次；受保护多值不冻结，修订不能制造同义重复", async () => {
    const save = (content: string) => service.remember({ level: "user", semanticKey: "user.likes", content, autoAccept: false }, "agent");
    const [a, b] = await Promise.all([save("用户喜欢茶"), save("用户喜欢茶")]);
    expect(a.id).toBe(b.id);
    expect(service.listCandidates("pending")).toHaveLength(1);
    const results = await Promise.all([a, b].map(x => service.decideCandidate(x.id!, "accepted", "human")));
    expect(results.filter(r => r.ok)).toHaveLength(1);
    const coffee = await save("用户还喜欢咖啡");
    expect(coffee.verdict).toBe("pending");
    expect((await service.decideCandidate(coffee.id!, "accepted", "human")).ok).toBe(true);
    expect((await save("我也喜欢茶")).deduped).toBe(true);
    const entries = service.listMemory({ level: "user" });
    expect(entries).toHaveLength(2);
    const target = entries.find(e => e.content.includes("咖啡"))!;
    expect((await service.revise(target.id, { content: "用户也喜欢茶" }, "human")).code).toBe("E_DUP");
    expect(service.listConflicts("open")).toHaveLength(0);
    expect(service.audit({ action: "candidate.decide" })).toHaveLength(2);
  });

  it("重复冻结复用冲突，提名后范围变化阻止归档和裁决审计", async () => {
    const original = await service.remember(base, "human");
    const freeze = () => service.remember({ ...base, content: "默认编辑器 Vim", autoAccept: false }, "agent");
    const [a, b] = await Promise.all([freeze(), freeze()]);
    expect(a.conflictId).toBe(b.conflictId);
    expect(service.listConflicts("open")).toHaveLength(1);
    const winner = service.listCandidates("frozen")[0];
    expect((await service.revise(original.id!, { section: "manual" }, "human")).ok).toBe(true);
    expect(service.resolveConflict(a.conflictId!, winner.id, "human").code).toBe("E_CAS");
    expect(service.getMemory(original.id!)?.status).toBe("active");
    expect(service.audit({ action: "conflict.resolve" })).toHaveLength(0);
    expect(service.listCandidates("frozen")).toHaveLength(1);
  });

  it("到期修订审批及跨范围合并不消耗提案", async () => {
    const original = await service.remember(base, "human");
    const other = await service.remember({ ...base, project: "other" }, "human");
    const validTo = Date.now() + 60000;
    const id = service.proposeRevise(service.getMemory(original.id!)!, { content: "默认编辑器 Vim", validTo }, "agent");
    expect((await service.decideCandidate(id, "merged", "human", other.id)).code).toBe("E_VALID");
    vi.spyOn(Date, "now").mockReturnValue(validTo);
    expect((await service.decideCandidate(id, "accepted", "human")).code).toBe("E_VALID");
    expect(service.getMemory(original.id!)?.content).toBe(base.content);
    expect(service.audit({ action: "candidate.decide" })).toHaveLength(0);
    expect(service.listCandidates("pending")[0].id).toBe(id);
  });

  for (const mode of ["审批", "裁决"]) {
    it.each(["有效", "到期", "同正文不同期限"])(`${mode}：%s`, async scenario => {
      const validTo = Date.now() + 60000;
      const other = scenario === "同正文不同期限"
        ? await service.remember({ ...base, autoAccept: false }, "agent") : null;
      const old = mode === "裁决" ? await service.remember({ ...base, content: "默认编辑器 Vim" }, "human") : null;
      const out = await service.remember({ ...base, validTo, autoAccept: false, requireConfirmFor: ["user"] }, "agent");
      const verdict = old ? "frozen" : "pending";
      const cand = service.listCandidates(verdict).find(c => c.id !== other?.id)!;
      expect(cand.validTo).toBe(validTo);
      if (other && old) {
        // 新审批不能再制造同键双活；直接构造旧库已有的不同期限占位。
        expect(await service.decideCandidate(other.id!, "accepted", "human")).toMatchObject({ ok: false, code: "E_CONFLICT" });
        insertMemory(env, { ...service.getMemory(old.id!)!, id: newId(), content: base.content, hash: contentHash(base.content) });
      } else if (other) expect((await service.decideCandidate(other.id!, "accepted", "human")).ok).toBe(true);
      vi.spyOn(Date, "now").mockReturnValue(scenario === "到期" ? validTo : validTo - 1000);
      const result = old ? service.resolveConflict(out.conflictId!, cand.id, "human")
        : await service.decideCandidate(cand.id, "accepted", "human");
      const saved = service.listMemory({ level: "user", status: "active" }).filter(e => e.content === base.content);
      if (scenario === "有效") {
        expect(result.ok).toBe(true);
        expect(saved.map(e => e.validTo)).toEqual([validTo]);
      } else {
        expect(result).toMatchObject({ ok: false, code: "E_VALID" });
        expect(saved.map(e => e.validTo)).toEqual(other ? [null] : []);
        expect(service.listCandidates(verdict).map(c => c.id)).toContain(cand.id);
        if (old) {
          expect(service.getMemory(old.id!)?.status).toBe("active");
          expect(service.listConflicts("open")).toHaveLength(1);
        }
      }
    });
  }
});

describe("conflict：互斥结论两条都不注入", () => {
  it("同键兼容喜好在下一会话共存，撤销只移除新增的喜好", async () => {
    const save = (content: string) => service.remember({ level: "user", semanticKey: "user.likes", content }, "agent");
    const coffee = await save("用户喜欢咖啡");
    const tea = await save("用户还喜欢茶");
    expect(tea.verdict).toBe("accepted");
    expect((await save("用户也喜欢茶")).id).toBe(tea.id);
    const snapshot = (sessionId: string) => service.renderTurn({ sessionId, first: true, baseline: new Map() }).result.s2;
    expect(snapshot("new")).toContain("用户喜欢咖啡");
    expect(snapshot("new")).toContain("用户还喜欢茶");
    expect((await save("用户可能喜欢果汁")).ok).toBe(false);
    expect((await save("用户不喜欢咖啡")).ok).toBe(false);
    expect(service.listConflicts("open")).toHaveLength(0);
    expect(service.listCandidates("pending")).toHaveLength(0);
    expect(service.recall("咖啡").map(h => h.id)).toContain(coffee.id);
    expect((await service.revise(coffee.id!, { semanticKey: "user.likes", content: "用户喜欢黑咖啡" }, "human")).ok).toBe(true);
    const undo = service.undoList().find(u => u.action === "memory.write" && u.target === tea.id)!;
    expect((await service.undo(undo.id, "human")).ok).toBe(true);
    expect(snapshot("next")).toContain("咖啡");
    expect(snapshot("next")).not.toContain("喜欢茶");
  });

  it("普通同键变更原位生效，现有 undo 可恢复旧值及来源", async () => {
    const base = { level: "project", semanticKey: "k.release", content: "发布只走本地脚本打包" } as const;
    const a = await service.remember(base, "human");
    const b = await service.remember({ ...base, content: "发布改走 CI 流水线" }, "agent");
    expect(b).toMatchObject({ id: a.id, verdict: "accepted" });
    expect(service.getMemory(a.id!)?.content).toBe("发布改走 CI 流水线");
    expect(service.listConflicts("open")).toHaveLength(0);
    const row = service.undoList().find(u => u.action === "memory.update" && u.target === a.id)!;
    expect((await service.undo(row.id, "human")).ok).toBe(true);
    expect(service.getMemory(a.id!)).toMatchObject({ content: base.content, source: "human", status: "active" });
  });

  it("修订允许另一项目的相同正文，但移动到已占用范围时拒绝", async () => {
    const a = { level: "project", project: "alpha", content: "使用 npm", semanticKey: "project.package-manager" } as const;
    const first = await service.remember(a, "human");
    await service.remember({ ...a, project: "beta", content: "使用 pnpm" }, "human");
    expect((await service.revise(first.id!, { content: "使用 pnpm", semanticKey: a.semanticKey }, "human")).ok).toBe(true);
    expect((await service.revise(first.id!, { project: "beta" }, "human")).code).toBe("E_DUP");
  });

  it("同项目同正文的待审候选按分区独立落库", async () => {
    const base = { level: "project", project: "alpha", content: "发布使用本地脚本打包", autoAccept: false } as const;
    const sections = ["client", "server"];
    for (const section of sections) {
      expect((await service.remember({ ...base, section }, "agent")).verdict).toBe("pending");
    }
    const pending = service.listCandidates("pending");
    expect(pending).toHaveLength(2);
    for (const c of pending) expect((await service.decideCandidate(c.id, "accepted", "human")).ok).toBe(true);
    const saved = service.listMemory({ level: "project", status: "active" }).filter(e => e.project === base.project && e.content === base.content);
    expect(saved.map(e => e.section).sort()).toEqual(sections);
    expect(pending.map(c => c.section).sort()).toEqual(sections);
  });

  it("裁决写入失败回滚，撤销不得覆盖后续修订", async () => {
    const base = { level: "user", section: "desktop", semanticKey: "user.editor.default", content: "默认编辑器 Vim" } as const;
    const original = await service.remember(base, "human");
    const frozen = await service.remember({ ...base, content: "默认编辑器 Zed", requireConfirmFor: ["user"] }, "agent");
    const id = frozen.conflictId!;
    const winner = service.listConflicts("open")[0].contenders.find(t => t.id !== original.id)!.id;
    env.db.exec("CREATE TRIGGER fail_resolution BEFORE INSERT ON undo_log BEGIN SELECT RAISE(ABORT, 'stop'); END");
    expect(service.resolveConflict(id, winner, "human").ok).toBe(false);
    expect(service.getMemory(original.id!)?.status).toBe("active");
    env.db.exec("DROP TRIGGER fail_resolution");
    const result = service.resolveConflict(id, winner, "human");
    expect(result.ok).toBe(true);
    expect(service.getMemory(result.memoryId!)?.section).toBe(base.section);
    await service.revise(result.memoryId!, { content: "后续手工修订" }, "human");
    const row = service.undoList().find(u => u.action === "conflict.resolve")!;
    expect((await service.undo(row.id, "human")).code).toBe("E_CAS");
    expect(service.getMemory(result.memoryId!)?.status).toBe("active");
    expect(service.getMemory(original.id!)?.status).toBe("archived");
  });

  it("需确认的冲突 open 期间两边都不注入，裁决后胜者恢复", async () => {
    const a = await service.remember(
      { level: "project", content: "构建发布只走本地脚本打包，不上 CI", semanticKey: "k.release" },
      "human",
    );
    expect(a.ok).toBe(true);
    const b = await service.remember(
      { level: "project", content: "夜间整理任务全部停用，不做任何自动维护", semanticKey: "k.release", requireConfirmFor: ["project"] },
      "human",
    );
    expect(b.ok).toBe(false);
    expect(b.code).toBe("E_CONFLICT");
    const conflictId = String(b.conflictId);

    // 冲突登记：open 状态、两个 contender
    const open = service.listConflicts("open");
    expect(open).toHaveLength(1);
    expect(open[0].contenders).toHaveLength(2);

    // ① S2 快照：两边都不得注入
    const preview = service.preview();
    const all = preview.s1.prefix + preview.s2 + preview.s3;
    expect(all).not.toContain("不上 CI");
    expect(all).not.toContain("夜间整理任务");
    const snap = service.snapshotItems().map((e) => e.id);
    expect(snap).not.toContain(a.id);

    // ② S3 增量：冻结条目不得出现在 delta
    const baseline = new Map<string, number>();
    const turn = service.renderTurn({ sessionId: "s-conf", first: false, query: "构建发布", baseline });
    const turnText = turn.result.s2 + turn.result.s3;
    expect(turnText).not.toContain("不上 CI");
    expect(turnText).not.toContain("夜间整理任务");

    // ③ 召回：冻结条目不命中
    const hits = service.recall("构建发布脚本");
    expect(hits.map((h) => h.id)).not.toContain(a.id);

    // 人工裁决：a 胜出 ⇒ 恢复可注入；b 侧候选被归档
    const r = service.resolveConflict(conflictId, String(a.id), "human");
    expect(r.ok).toBe(true);
    const after = service.preview();
    expect(after.s2).toContain("不上 CI");
    expect(service.recall("构建发布脚本").map((h) => h.id)).toContain(a.id);
  });
});
