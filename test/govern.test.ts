/**
 * 写入治理测试：硬规则 / 去重 / 近似合并 / 敏感 / 冲突冻结 / 风险分级 / 审计
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import { SCHEMA_VERSION } from "../src/store/schema";
import { MERGE_THRESHOLD, scanSensitive, similar, writeMemory } from "../src/store/govern";
import {
  archiveMemory,
  findConflictingSemanticKey,
  getMemory,
  getPersona,
  listCandidates,
  listConflicts,
  listMemory,
  listUndo,
  queryAudit,
  reviseMemory,
  updatePersona,
} from "../src/store/dao";

let dir: string;
let env: WeaveEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-govern-"));
  env = openWeaveDb(dir);
  ensureSchema(env);
});

afterEach(() => {
  env.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("硬规则与敏感拦截", () => {
  it("空内容 / 超长内容 → E_VALID + rejected", async () => {
    const empty = await writeMemory(env, { level: "fact", content: "   " }, "human");
    expect(empty.ok).toBe(false);
    expect(empty.code).toBe("E_VALID");
    expect(empty.verdict).toBe("rejected");
    const long = await writeMemory(env, { level: "fact", content: "x".repeat(2001) }, "human");
    expect(long.code).toBe("E_VALID");
  });

  it("敏感内容 → E_SENSITIVE 只回类别不回显原文", async () => {
    const out = await writeMemory(env, { level: "fact", content: "password: SuperSecret9527" }, "human");
    expect(out.ok).toBe(false);
    expect(out.code).toBe("E_SENSITIVE");
    expect(out.message).toContain("password");
    expect(out.message).not.toContain("SuperSecret9527");
    expect(listMemory(env, {})).toHaveLength(0);
  });

  it("scanSensitive 覆盖各类别", () => {
    expect(scanSensitive("api_key: abc")).toBe("api-key");
    expect(scanSensitive("我的身份证是 110101199001011234")).toBe("id-card");
    expect(scanSensitive("手机号 13800138000")).toBe("phone");
    expect(scanSensitive("主人偏好像素风")).toBeNull();
  });
});

describe("去重与近似合并", () => {
  it("精确去重（contentHash）→ deduped", async () => {
    const a = await writeMemory(env, { level: "fact", content: "主人偏爱像素风的游戏美术风格" }, "human");
    expect(a.ok).toBe(true);
    const b = await writeMemory(env, { level: "fact", content: "主人偏爱像素风的游戏美术风格" }, "agent");
    expect(b.ok).toBe(true);
    expect(b.deduped).toBe(true);
    expect(b.id).toBe(a.id);
    expect(listMemory(env, {})).toHaveLength(1);
  });

  it("近似合并 cosine > 0.92 → mergedInto，不新增条目", async () => {
    expect(MERGE_THRESHOLD).toBeCloseTo(0.92);
    const a = await writeMemory(env, { level: "fact", content: "主人偏爱像素风的游戏美术风格" }, "human");
    const b = await writeMemory(env, { level: "fact", content: "主人偏爱像素风的游戏美术风格啊" }, "agent");
    expect(b.ok).toBe(true);
    expect(b.mergedInto).toBe(a.id);
    expect(listMemory(env, {})).toHaveLength(1);
    expect(queryAudit(env, { action: "memory.merge" }).length).toBe(1);
  });

  it("similar 查重按相似度降序", async () => {
    await writeMemory(env, { level: "fact", content: "主人偏爱像素风的游戏美术风格" }, "human");
    await writeMemory(env, { level: "topic", content: "视频导出规范要求 1080p" }, "human");
    const hits = similar(env, "主人偏爱像素风的游戏美术风格");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].sim).toBeGreaterThan(0.9);
  });

  it("重写已归档内容 → 恢复旧行而非撞 hash 唯一约束", async () => {
    const a = await writeMemory(env, { level: "fact", content: "部署窗口在每周五晚上" }, "human");
    expect(a.ok).toBe(true);
    archiveMemory(env, a.id!, "human");
    expect(getMemory(env, a.id!)?.status).toBe("archived");

    const b = await writeMemory(env, { level: "fact", content: "部署窗口在每周五晚上" }, "agent");
    expect(b.ok).toBe(true);
    expect(b.deduped).toBe(true);
    expect(b.id).toBe(a.id);
    expect(getMemory(env, a.id!)?.status).toBe("active");
    expect(listMemory(env, {})).toHaveLength(1);

    // 撤销台账能把状态还原回归档
    const row = listUndo(env, 0).find((u) => u.action === "memory.update" && u.target === a.id);
    expect(row).toBeDefined();
    expect(JSON.parse(row!.payload).before.status).toBe("archived");
  });

  it("重写 stale 内容同样恢复，且台账记录原状态 stale", async () => {
    const a = await writeMemory(env, { level: "fact", content: "构建产物输出到 dist 目录" }, "human");
    expect(a.ok).toBe(true);
    expect(reviseMemory(env, a.id!, { status: "stale" }, "human").ok).toBe(true);

    const b = await writeMemory(env, { level: "fact", content: "构建产物输出到 dist 目录" }, "agent");
    expect(b.ok).toBe(true);
    expect(b.id).toBe(a.id);
    expect(getMemory(env, a.id!)?.status).toBe("active");

    const row = listUndo(env, 0).find((u) => u.action === "memory.update" && u.target === a.id);
    expect(JSON.parse(row!.payload).before.status).toBe("stale");
  });

  it("归档行只占本层唯一索引：跨层写同内容不受影响", async () => {
    const a = await writeMemory(env, { level: "fact", content: "缓存过期时间是三十分钟" }, "human");
    archiveMemory(env, a.id!, "human");
    const b = await writeMemory(env, { level: "lesson", content: "缓存过期时间是三十分钟" }, "human");
    expect(b.ok).toBe(true);
    expect(b.id).not.toBe(a.id);
    expect(getMemory(env, a.id!)?.status).toBe("archived");
    expect(getMemory(env, b.id!)?.status).toBe("active");
  });
});

describe("语义键更新与隔离", () => {
  const base = { level: "fact", project: "alpha", semanticKey: "build.port", content: "本地开发环境的默认服务监听端口为 8080" } as const;
  it("v15 升级保留原行与归档状态，重复迁移后仍按范围约束空值", async () => {
    const a = await writeMemory(env, base, "human");
    const b = await writeMemory(env, { level: "fact", content: "原有归档记录" }, "human");
    archiveMemory(env, b.id!, "human");
    env.db.exec(`DROP INDEX ux_fact_scoped_hash;
      CREATE UNIQUE INDEX ux_fact_hash ON fact(hash) WHERE hash IS NOT NULL;
      UPDATE schema_version SET version = 15`);
    const rows = () => env.db.prepare("SELECT * FROM fact ORDER BY id").all();
    const before = rows();
    ensureSchema(env);
    ensureSchema(env);
    expect(rows()).toEqual(before);
    expect(env.db.prepare("SELECT version FROM schema_version").get()).toMatchObject({ version: SCHEMA_VERSION });
    expect(() => env.db.exec(`INSERT INTO fact(id, content, hash, project, section, semantic_key)
      SELECT 'duplicate', content, hash, '', ' ', '' FROM fact WHERE status='archived'`)).toThrow(/UNIQUE/);
    const other = await writeMemory(env, { ...base, project: "beta" }, "human");
    expect(other.ok).toBe(true);
    expect(other.id).not.toBe(a.id);
    const copy = await writeMemory(env, { level: "fact", content: "原有归档记录", project: "beta" }, "human");
    expect(copy.ok).toBe(true);
    expect(getMemory(env, b.id!)?.status).toBe("archived");
    expect(await writeMemory(env, { level: "fact", content: "原有归档记录", project: " ", semanticKey: "" }, "human"))
      .toMatchObject({ id: b.id, deduped: true });
  });

  it.each([{ project: "beta" }, { section: "other" }, { level: "project" as const }, { semanticKey: "test.port" }])("相同正文跨域独立，改回相同值不串行 %j", async change => {
    const a = await writeMemory(env, base, "human");
    const b = await writeMemory(env, { ...base, ...change }, "agent");
    expect(b.ok).toBe(true);
    expect(b.id).not.toBe(a.id);
    const content = base.content.replace("8080", "9090");
    expect(await writeMemory(env, { ...base, content }, "agent")).toMatchObject({ id: a.id, verdict: "accepted" });
    expect(getMemory(env, b.id!)?.content).toBe(base.content);
    expect(await writeMemory(env, base, "agent")).toMatchObject({ id: a.id, verdict: "accepted" });
    expect(await writeMemory(env, { ...base, ...change }, "agent")).toMatchObject({ id: b.id, deduped: true });
  });

  it.each([
    ["user.likes", "用户喜欢咖啡", "用户不喜欢咖啡"],
    ["user.reply.language", "用户偏好的回复语言：中文", "用户偏好的回复语言：中文和英语"],
    ["general", "甲的端口为 8080", "甲的端口改为 9090"],
    ["build.port", "前端端口为 8080", "后端端口改为 9090"],
    ["build.port", "前端端口为 8080", "改为 9090"],
  ])("不能仅凭同键覆盖：%s / %s / %s", async (semanticKey, content, next) => {
    const spec = { ...base, level: semanticKey.startsWith("user.") ? "user" as const : "fact" as const, semanticKey, content };
    const a = await writeMemory(env, spec, "human");
    expect(await writeMemory(env, { ...spec, content: next }, "agent")).toMatchObject({ verdict: "rejected" });
    expect(listConflicts(env, "open")).toHaveLength(0);
    expect(getMemory(env, a.id!)?.content).toBe(content);
  });

  it("不同有效期不可去重、恢复或自动覆盖", async () => {
    const validTo = Date.now() + 60000;
    const a = await writeMemory(env, { ...base, validTo }, "human");
    expect((await writeMemory(env, base, "human")).verdict).toBe("rejected");
    expect((await writeMemory(env, { ...base, validTo: validTo + 1000, content: base.content.replace("8080", "9090") }, "agent")).verdict).toBe("rejected");
    expect(listConflicts(env, "open")).toHaveLength(0);
    expect(getMemory(env, a.id!)).toMatchObject({ content: base.content, validTo });
    archiveMemory(env, a.id!, "human");
    expect((await writeMemory(env, base, "human")).verdict).toBe("rejected");
    expect(getMemory(env, a.id!)?.status).toBe("archived");
  });

  it("同键纠正优先于近似合并，旧版本写入更新台账", async () => {
    const a = await writeMemory(env, base, "human");
    const content = base.content.replace("8080", "9090");
    expect(await writeMemory(env, { ...base, content }, "agent")).toMatchObject({ verdict: "accepted", id: a.id });
    expect(getMemory(env, a.id!)?.content).toBe(content);
    expect(JSON.parse(listUndo(env, 0).find(u => u.action === "memory.update")!.payload)).toMatchObject({ before: { content: base.content } });
    expect(listConflicts(env, "open")).toHaveLength(0);
    expect(listCandidates(env)).toHaveLength(0);
  });

  it.each([{ project: "beta" }, { section: "other" }, { level: "project" as const }, { semanticKey: "test.port" }])("不同范围或键独立写入 %j", async change => {
    const a = await writeMemory(env, base, "human");
    const b = await writeMemory(env, { ...base, ...change, content: base.content.replace("8080", "9090") }, "agent");
    expect(b.verdict).toBe("accepted");
    expect(b.id).not.toBe(a.id);
    expect(getMemory(env, a.id!)?.content).toBe(base.content);
  });

  it("无键长句中的否定纠正不能被近似合并吞掉", async () => {
    const content = "本地开发环境的默认服务启动时启用自动备份功能";
    await writeMemory(env, { level: "fact", content }, "human");
    const b = await writeMemory(env, { level: "fact", content: content.replace("启用", "不启用") }, "human");
    expect(b.verdict).toBe("accepted");
  });

  it.each(["可能改为 9090", "端口暂未确定", "端口是 9090 吗？"])("模糊同键不覆盖也不冻结：%s", async content => {
    const a = await writeMemory(env, base, "human");
    const b = await writeMemory(env, { ...base, content }, "human");
    expect(b.verdict).toBe("rejected");
    expect(getMemory(env, a.id!)?.content).toBe(base.content);
    expect(listConflicts(env, "open")).toHaveLength(0);
  });

  it.each([{ autoAccept: false }, { requireConfirmFor: ["fact"] }, { content: "删除旧端口" }, { tier: "core" as const }, { isSensitive: true }])("受保护的同键更新不可自动覆盖 %j", async change => {
    const a = await writeMemory(env, base, "human");
    const b = await writeMemory(env, { ...base, content: base.content.replace("8080", "9090"), ...change }, "agent");
    expect(b.verdict).toBe("frozen");
    expect(getMemory(env, a.id!)?.content).toBe(base.content);
  });

  it("严格模式同 semanticKey 不同内容 → 冻结候选 + 开放冲突", async () => {
    updatePersona(env, { strict: true }, "human");
    const a = await writeMemory(
      env,
      { level: "fact", content: "主人偏爱像素风的游戏美术风格", semanticKey: "pref.art-style" },
      "human",
    );
    expect(a.ok).toBe(true);
    const b = await writeMemory(
      env,
      { level: "fact", content: "主人更喜欢写实厚涂的美术路线", semanticKey: "pref.art-style" },
      "human",
    );
    expect(b.ok).toBe(false);
    expect(b.code).toBe("E_CONFLICT");
    expect(b.verdict).toBe("frozen");
    expect(b.conflictId).toBeTruthy();
    // 新内容不落七层表
    expect(listMemory(env, {})).toHaveLength(1);
    expect(findConflictingSemanticKey(env, "pref.art-style")).toHaveLength(1);
    // 冻结候选 + open 冲突
    const frozen = listCandidates(env, "frozen");
    expect(frozen.length).toBe(1);
    expect(frozen[0].content).toBe("主人更喜欢写实厚涂的美术路线");
    const open = listConflicts(env, "open");
    expect(open.length).toBe(1);
    expect(open[0].semanticKey).toBe("pref.art-style");
    expect(open[0].contenders).toHaveLength(2);
  });
});

describe("风险分级写权", () => {
  it("L2：rules / soul 层任何 actor 都进候选池 pending", async () => {
    const r1 = await writeMemory(env, { level: "rules", content: "输出必须使用中文" }, "human");
    expect(r1.ok).toBe(true);
    expect(r1.verdict).toBe("pending");
    const r2 = await writeMemory(env, { level: "soul", content: "核心人格设定第一条" }, "agent");
    expect(r2.verdict).toBe("pending");
    expect(listCandidates(env, "pending")).toHaveLength(2);
    expect(listMemory(env, {})).toHaveLength(0);
  });

  it("L2：删除性质表述 → pending", async () => {
    const r = await writeMemory(env, { level: "fact", content: "删除旧的视频导出规范" }, "agent");
    expect(r.verdict).toBe("pending");
    expect(listCandidates(env, "pending")[0].reason).toBe("delete-nature");
  });

  it("L2：strict 模式下非 human 写入 → pending；human 直接落库", async () => {
    updatePersona(env, { strict: true }, "human");
    expect(getPersona(env).config.strict).toBe(true);
    const agent = await writeMemory(env, { level: "fact", content: "视频导出规范要求 1080p" }, "agent");
    expect(agent.verdict).toBe("pending");
    const human = await writeMemory(env, { level: "fact", content: "视频导出规范要求 720p" }, "human");
    expect(human.verdict).toBe("accepted");
    expect(listMemory(env, {})).toHaveLength(1);
  });

  it("L3：无证据推测词非 human → E_VALID + rejected；有证据可落库", async () => {
    const spec = await writeMemory(env, { level: "fact", content: "主人可能喜欢蓝色界面" }, "agent");
    expect(spec.ok).toBe(false);
    expect(spec.code).toBe("E_VALID");
    expect(spec.verdict).toBe("rejected");
    const withEv = await writeMemory(
      env,
      {
        level: "fact",
        content: "主人可能喜欢蓝色界面",
        evidence: [{ sessionId: "s1", seq: 3, quote: "把主题换成蓝色吧" }],
      },
      "agent",
    );
    expect(withEv.ok).toBe(true);
    expect(withEv.verdict).toBe("accepted");
    expect(listMemory(env, {})).toHaveLength(1);
  });

  it("human 正常事实直接落库并写审计", async () => {
    const r = await writeMemory(env, { level: "fact", content: "主人住在杭州" }, "human");
    expect(r.ok).toBe(true);
    expect(r.verdict).toBe("accepted");
    expect(r.id).toBeTruthy();
    const audits = queryAudit(env, { action: "memory.write" });
    expect(audits.length).toBeGreaterThan(0);
    expect(audits[0].actor).toBe("human");
  });
});
