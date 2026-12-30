/**
 * S1 检索词、待整理队列、S2 会话内归纳的端到端行为。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openService } from "../src/host/index";
import type { WeaveService } from "../src/host/service";
import type { WeaveEnv } from "../src/store/db";
import { getLinks, getStoredMemory, getMemory, insertLink, insertMemory, listDistillGroups } from "../src/store/dao";
import { entry } from "./link-health.test";

const DAY = 86400000;
let dir: string;
let env: WeaveEnv;
let service: WeaveService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-curate-"));
  const rt = openService(dir);
  env = rt.env;
  service = rt.service;
  service.config.dream.enabled = true;
});

afterEach(() => {
  service.stopMirror(false);
  env.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 三条同 project、两两有关联边、40 天没动过的 fact（满足 S2 找组条件） */
function seedGroup(): string[] {
  const old = Date.now() - 40 * DAY;
  const ids = ["g1", "g2", "g3"];
  const texts = [
    "忆织打包流程：先运行构建脚本生成 lib 目录",
    "忆织打包流程：构建完成后执行 npm pack 生成 tgz",
    "忆织打包流程：tgz 解压后覆盖桌面端 node_modules",
  ];
  ids.forEach((id, i) => insertMemory(env, entry({ id, level: "fact", project: "memweave", content: texts[i], updatedAt: old })));
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) insertLink(env, { src: ids[i], dst: ids[j], kind: "related", weight: 1, createdAt: old });
  }
  return ids;
}

describe("S1 检索词", () => {
  it("缺词清单保留总数，0 不列出，旧配置最多列 20 条", () => {
    for (let i = 0; i < 23; i++) insertMemory(env, entry({ id: `term${i}`, level: "fact", content: `缺词记忆${i}` }));
    for (const [limit, expected] of [[0, 0], [1, 1], [20, 20], [100, 20]]) {
      service.config.searchTerms.backfillPerDream = limit;
      const backlog = service.backlog();
      expect(backlog.terms).toHaveLength(expected);
      expect(backlog.counts.terms).toBe(23);
    }
  });

  it("写入带 searchTerms → 召回走 terms 路；正文已有的词被丢掉", async () => {
    const out = await service.remember({ level: "user", content: "不吃香菜，点外卖要备注" }, "human", {
      sessionId: "s",
      turn: 1,
      searchTerms: ["忌口", "饮食", "香菜"],
    });
    expect(out.verdict).toBe("accepted");
    const e = getMemory(env, out.id!)!;
    expect(e.searchTerms).toEqual(["忌口", "饮食"]);
    const hits = service.recall("忌口有哪些");
    expect(hits[0]?.id).toBe(out.id);
    expect(hits[0]?.explain).toContain("terms=");
  });

  it("关掉 searchTerms：参数被忽略，不写词", async () => {
    service.config.searchTerms.enabled = false;
    const out = await service.remember({ level: "user", content: "喜欢深色主题" }, "human", { searchTerms: ["暗色", "主题偏好"] });
    expect(getMemory(env, out.id!)!.searchTerms ?? []).toEqual([]);
  });

  it("weave_annotate 批量补词可撤销", async () => {
    const out = await service.remember({ level: "fact", content: "家里的猫叫橘子" }, "human");
    const r = service.annotate([{ id: out.id, searchTerms: ["宠物", "猫咪名字"] }, { id: "nope", searchTerms: ["x"] }], "agent");
    expect(r.updated).toEqual([out.id]);
    expect(r.skipped[0]).toMatchObject({ id: "nope", reason: "not found" });
    expect(getMemory(env, out.id!)!.searchTerms).toEqual(["宠物", "猫咪名字"]);
    const u = await service.undo(r.undoId!, "human");
    expect(u.ok).toBe(true);
    expect(getMemory(env, out.id!)!.searchTerms ?? []).toEqual([]);
  });
});

describe("待整理提示", () => {
  it("没跑过 dream 不提示；dream 后出现一次，数量不变不再出现", async () => {
    await service.remember({ level: "fact", content: "忆织的库文件叫 memweave.db" }, "human");
    expect(service.curateLine("s1")).toBe("");
    service.consolidate("human");
    const line = service.curateLine("s1");
    expect(line).toContain("【待整理】");
    expect(line).toContain("条缺检索词");
    expect(service.curateLine("s1")).toBe("");
    // 别的会话仍会看到一次
    expect(service.curateLine("s2")).toContain("【待整理】");
  });

  it("dream 之后再写新记忆，提示不会因此重新出现（数量快照只在 dream 时更新）", async () => {
    await service.remember({ level: "fact", content: "忆织默认关掉情绪残响" }, "human");
    service.consolidate("human");
    expect(service.curateLine("s1")).toContain("【待整理】");
    await service.remember({ level: "fact", content: "忆织检索词最多八个" }, "human");
    expect(service.curateLine("s1")).toBe("");
  });

  it("curate.enabled = false 时永远不提示", async () => {
    service.config.curate.enabled = false;
    await service.remember({ level: "fact", content: "忆织的撤销窗口是 24 小时" }, "human");
    service.consolidate("human");
    expect(service.curateLine("s1")).toBe("");
  });
});

describe("S2 会话内归纳", () => {
  it("组建后同毫秒变更拒绝旧摘要，原文仍在，重新找组后可撤销", async () => {
    const ids = seedGroup();
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    env.db.exec("UPDATE fact SET content='忆织打包流程：新版脚本' WHERE id='g1'");
    const summary = getMemory(env, ids[1])!.content;
    expect(service.backlog().groups).toEqual([]);
    expect((await service.submitDistill({ groupId, summary }, "human")).ok).toBe(false);
    service.consolidate("human");
    const next = service.backlog().groups[0].groupId;
    expect(next).not.toBe(groupId);
    const result = await service.submitDistill({ groupId: next, summary }, "human");
    expect(result.ok).toBe(true);
    env.db.exec("UPDATE topic SET access_count=access_count+1");
    expect((await service.undo(result.undoId!, "human")).ok).toBe(true);
    expect(getMemory(env, 'g1')).toMatchObject({ status: 'active', content: '忆织打包流程：新版脚本' });
  });
  it("dream 找组 → weave_backlog 列出 → 提交归纳：成员归档、merged 边、可撤销", async () => {
    const ids = seedGroup();
    service.consolidate("human");
    const bl = service.backlog();
    expect(bl.groups.length).toBe(1);
    expect(bl.groups[0].members.map((m) => m.id).sort()).toEqual(ids);

    const work = service.submitDistill(
      { groupId: bl.groups[0].groupId, summary: "忆织打包流程：先运行构建脚本生成 lib 目录，再执行 npm pack 生成 tgz，解压后覆盖桌面端 node_modules" },
      "human",
    );
    expect(service.activity.snapshot().running).toBe(true);
    const r = await work;
    expect(service.activity.snapshot()).toMatchObject({ running: false, failed: false, recent: true });
    expect(r.ok).toBe(true);
    expect(r.coverage).toBeGreaterThanOrEqual(0.8);
    const sid = r.id!;
    const summary = getMemory(env, sid)!;
    expect(summary.level).toBe("topic");
    expect(summary.section).toBe("distilled");
    for (const id of ids) {
      if (id === sid) continue;
      expect(getMemory(env, id)!.status).toBe("archived");
      expect(getLinks(env, sid).some((l) => l.kind === "merged" && l.dst === id)).toBe(true);
    }
    expect(listDistillGroups(env, "done").length).toBe(1);

    const u = await service.undo(r.undoId!, "human");
    expect(u.ok).toBe(true);
    for (const id of ids) expect(getMemory(env, id)!.status).toBe("active");
    if (r.verdict === "accepted") expect(getMemory(env, sid)).toBeNull();
    expect(listDistillGroups(env, "open").length).toBe(1);
  });

  it.each([
    ["数字", "张三明天负责生产环境部署验证工作，预算为 90 元"],
    ["否定", "张三明天负责生产环境部署验证工作，预算为 80 元"],
    ["时间", "张三今天不负责生产环境部署验证工作，预算为 80 元"],
    ["主体", "李四明天不负责生产环境部署验证工作，预算为 80 元"],
  ])("覆盖率阈值关闭也不能自动归档%s错配的摘要", async (_, summary) => {
    const ids = seedGroup();
    env.db.prepare("UPDATE fact SET content = ? WHERE id = 'g1'").run("张三明天不负责生产环境部署验证工作，预算为 80 元");
    env.db.prepare("UPDATE fact SET content = ? WHERE id = 'g2'").run("李四今天负责测试环境部署验证工作，预算为 90 元");
    service.config.distill.coverage = 0;
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    expect(await service.submitDistill({ groupId, summary }, "agent")).toMatchObject({ verdict: "skipped" });
    for (const id of ids) expect(getMemory(env, id)?.status).toBe("active");
  });

  it.each([["张三负责生产环境部署验证工作", "李四负责生产环境部署验证工作"],
    ["张三不负责生产环境部署验证工作", "张三负责生产环境部署验证工作"],
    ["张三今天负责生产环境部署验证工作", "张三负责生产环境部署验证工作"]])("普通分句也不能换主体或去掉限定：%s", async (source, summary) => {
    seedGroup();
    env.db.prepare("UPDATE fact SET content = ? WHERE id='g1'").run(source);
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    expect(await service.submitDistill({ groupId, summary }, "agent")).toMatchObject({ verdict: "skipped" });
  });

  it("归档中途失败回滚摘要、边与台账，可并发重试且仅成功一次", async () => {
    const ids = seedGroup();
    service.consolidate("human");
    const input = { groupId: service.backlog().groups[0].groupId, summary: getMemory(env, ids[0])!.content };
    const before = service.undoList();
    env.db.exec(`CREATE TEMP TRIGGER fail_archive BEFORE UPDATE OF status ON fact
      WHEN NEW.id = 'g2' BEGIN SELECT RAISE(ABORT, 'archive failure'); END`);
    expect(await service.submitDistill(input, "human")).toMatchObject({ ok: false, code: "E_DB" });
    expect(env.db.prepare("SELECT id FROM topic").all()).toEqual([]);
    expect(env.db.prepare("SELECT src FROM links WHERE kind='merged'").all()).toEqual([]);
    expect(service.undoList()).toEqual(before);
    for (const id of ids) expect(getMemory(env, id)?.status).toBe("active");
    env.db.exec("DROP TRIGGER fail_archive");
    const results = await Promise.all([service.submitDistill(input, "human"), service.submitDistill(input, "human")]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(env.db.prepare("SELECT id FROM topic").all()).toHaveLength(1);
    expect(service.undoList().filter(u => u.target === results.find(r => r.ok)?.id).map(u => u.action)).toEqual(["distill.land"]);
  });

  it.each(["UPDATE topic SET content='后续修改'", "UPDATE fact SET content='同毫秒编辑' WHERE id='g3'",
    "DELETE FROM links WHERE kind='merged' AND dst='g3'", "DELETE FROM fact WHERE id='g3'",
    "UPDATE links SET weight=0.25 WHERE kind='merged' AND dst='g3'"])("整组撤销先校验后写：%s", async sql => {
    const ids = seedGroup();
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    const r = await service.submitDistill({ groupId, summary: getMemory(env, ids[0])!.content }, "human");
    expect(r.undoId).toBeTruthy();
    env.db.exec(sql);
    expect(await service.undo(r.undoId!, "human")).toMatchObject({ ok: false, code: "E_CAS" });
    expect(getMemory(env, ids[0])?.status).toBe("archived");
    expect(getStoredMemory(env, r.id!)?.status).toBe("active");
    expect(getMemory(env, r.id!)).toBeNull();
    expect(listDistillGroups(env, "done")).toHaveLength(1);
  });

  it("完全去重命中已有摘要，撤销不能删除旧摘要或它原有的边", async () => {
    const ids = seedGroup();
    const summary = "忆织打包流程：先运行构建脚本生成 lib 目录，再执行 npm pack 生成 tgz，解压后覆盖桌面端 node_modules";
    const prior = await service.remember({ level: "topic", section: "distilled", project: "memweave", content: summary }, "human");
    insertLink(env, { src: prior.id!, dst: ids[0], kind: "merged", weight: 0.5, createdAt: 1 });
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    await service.updatePersona({ strict: true }, "human");
    const strict = await service.submitDistill({ groupId, summary }, "agent");
    expect(strict.ok && strict.verdict !== "pending").toBe(false);
    for (const id of ids) expect(getMemory(env, id)?.status).toBe("active");
    await service.updatePersona({ strict: false }, "human");
    const result = await service.submitDistill({ groupId, summary }, "human");
    expect(result.id).toBe(prior.id);
    expect((await service.undo(result.undoId!, "human")).ok).toBe(true);
    expect(getMemory(env, prior.id!)?.content).toBe(summary);
    expect(getLinks(env, prior.id!).filter(l => l.kind === "merged")).toMatchObject([{ dst: ids[0], weight: 0.5 }]);
    expect(service.backlog().groups).toHaveLength(1);
  });

  it("低覆盖默认自动跳过，保留原文且下一次 dream 不重排同组", async () => {
    const ids = seedGroup();
    service.config.searchTerms.enabled = false;
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    const r = await service.submitDistill({ groupId, summary: "量子计算机明年将全面取代传统服务器架构" }, "agent");
    expect(r).toMatchObject({ ok: true, verdict: "skipped" });
    expect(service.activity.snapshot()).toMatchObject({ running: false, failed: false, outcome: "checked" });
    expect(r.coverage!).toBeLessThan(0.8);
    expect(service.listCandidates("pending")).toHaveLength(0);
    expect(service.curateLine("new")).toBe("");
    service.consolidate("human");
    expect(service.backlog().groups).toHaveLength(0);
    for (const id of ids) expect(getMemory(env, id)?.status).toBe("active");
  });

  it.each(["time", "co-session", "co-recall", "merged"])("仅 %s 边不足以归纳无关原文", (kind) => {
    seedGroup();
    env.db.prepare("UPDATE links SET kind = ?").run(kind);
    env.db.prepare("UPDATE fact SET content = id").run();
    service.consolidate("human");
    expect(service.backlog().groups).toHaveLength(0);
  });

  it("入队后成员跨项目，既不展示也不允许旧组提交", async () => {
    const ids = seedGroup();
    service.consolidate("human");
    const groupId = service.backlog().groups[0].groupId;
    env.db.prepare("UPDATE fact SET project = 'other' WHERE id = 'g2'").run();
    expect(service.backlog().groups).toHaveLength(0);
    expect((await service.submitDistill({ groupId, summary: "忆织打包流程" }, "agent")).ok).toBe(false);
    for (const id of ids) expect(getMemory(env, id)?.status).toBe("active");
    service.consolidate("human");
    expect(listDistillGroups(env, "open")).toHaveLength(0);
  });

  it.each(["strict", "autoAccept", "topic"])("显式 %s 策略下低覆盖仍须人工确认", async (policy) => {
    if (policy === "strict") await service.updatePersona({ strict: true }, "human");
    if (policy === "autoAccept") service.config.governance.autoAcceptLowRisk = false;
    if (policy === "topic") service.config.governance.requireConfirmFor.push("topic");
    const ids = seedGroup();
    service.consolidate("human");
    const gid = service.backlog().groups[0].groupId;
    const r = await service.submitDistill({ groupId: gid, summary: "量子计算机明年将全面取代传统服务器架构" }, "agent");
    expect(r.ok).toBe(true);
    expect(r.verdict).toBe("pending");
    expect(service.activity.snapshot()).toMatchObject({ running: false, failed: false, outcome: "pending" });
    expect(r.coverage!).toBeLessThan(0.8);
    // 挂着待审候选时不再出现在待归纳清单里
    expect(service.backlog().groups.length).toBe(0);
    for (const id of ids) expect(getMemory(env, id)!.status).toBe("active");

    const cand = service.listCandidates("pending").find((c) => c.id === r.candidateId)!;
    expect((await service.decideCandidate(cand.id, "accepted", "agent")).ok).toBe(false);
    expect((await service.decideCandidate(cand.id, "accepted", "human")).ok).toBe(true);
    for (const id of ids) expect(getMemory(env, id)!.status).toBe("archived");
  });

  it("skip 跳过；超长 / 空归纳被拒", async () => {
    seedGroup();
    service.consolidate("human");
    const gid = service.backlog().groups[0].groupId;
    expect((await service.submitDistill({ groupId: gid, summary: "" }, "agent")).ok).toBe(false);
    expect((await service.submitDistill({ groupId: gid, summary: "长".repeat(201) }, "agent")).ok).toBe(false);
    expect((await service.submitDistill({ groupId: gid, skip: true }, "agent")).verdict).toBe("skipped");
    expect(service.backlog().groups.length).toBe(0);
  });

  it("最近被召回过的条目不进组", async () => {
    seedGroup();
    env.db.prepare("INSERT INTO recall_log (memory_id, session_id, turn, ts) VALUES (?, ?, ?, ?)").run("g1", "s", 1, Date.now());
    service.consolidate("human");
    expect(service.backlog().groups.length).toBe(0);
  });

  it("distill.enabled = false：dream 不找组", async () => {
    service.config.distill.enabled = false;
    seedGroup();
    service.consolidate("human");
    expect(listDistillGroups(env, "open").length).toBe(0);
  });
});

describe("总开关等价", () => {
  it("searchTerms / distill / curate 全关：召回与注入和从没写过检索词的库一致", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "memweave-curate-eq-"));
    const rt2 = openService(dir2);
    try {
      const facts = ["不吃香菜，点外卖要备注", "家里的猫叫橘子，只吃冻干", "删除文件前先问主人", "回答尽量简短"];
      const terms = [["忌口", "饮食"], ["宠物", "猫咪零食"], ["危险操作", "确认"], ["风格", "简洁"]];
      for (let i = 0; i < facts.length; i += 1) {
        await service.remember({ level: "user", content: facts[i] }, "human", { searchTerms: terms[i] });
        await rt2.service.remember({ level: "user", content: facts[i] }, "human");
      }
      for (const s of [service, rt2.service]) {
        s.config.searchTerms.enabled = false;
        s.config.distill.enabled = false;
        s.config.curate.enabled = false;
      }
      service.consolidate("human");
      rt2.service.consolidate("human");
      // 两个库的 id 不同（时间戳 base36 + 随机串），比较前统一抹掉
      const strip = (x: string): string => x.replace(/\[(\w+):[^\]]+\]/g, "[$1:#]").replace(/[0-9a-z]{8,}-[0-9a-z]+/gi, "#");
      for (const q of ["忌口", "猫咪零食注意什么", "删东西之前", "回答风格"]) {
        const a = service.recall(q).map((h) => [h.entry.content, h.score.toFixed(6), strip(h.explain)]);
        const b = rt2.service.recall(q).map((h) => [h.entry.content, h.score.toFixed(6), strip(h.explain)]);
        expect(a).toEqual(b);
        expect(a.some((r) => String(r[2]).includes("terms="))).toBe(false);
      }
      const ra = service.renderTurn({ sessionId: "eq", first: false, query: "忌口", baseline: new Map(), turn: 2 });
      const rb = rt2.service.renderTurn({ sessionId: "eq", first: false, query: "忌口", baseline: new Map(), turn: 2 });
      expect(strip(ra.s3)).toBe(strip(rb.s3));
      expect(ra.s3).not.toContain("【待整理】");
      expect(listDistillGroups(env).length).toBe(0);
    } finally {
      rt2.service.stopMirror(false);
      rt2.env.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});
