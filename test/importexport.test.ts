/**
 * 导入导出测试：memweave-export/1 导出/导入/强制备份/报告/可回滚
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { contentHash } from "../src/core/hash";
import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import { getMemory, getStoredMemory, insertLink, insertMemory, newId } from "../src/store/dao";
import { binding, bindSummary } from "../src/store/derived";
import { exportMemories } from "../src/host/backup/import";
import { captureL0Message } from "../src/store/l0";
import { getEmbeddingConfig, getVectorConfig, setEmbeddingProvider } from "../src/store/vector";
import { setSessionPersona } from "../src/persona/storage";
import { WeaveService, defaultConfig } from "../src/host/service";
import type { MemoryEntry, PersonaConfig } from "../src/core/types";

let dir: string;
let env: WeaveEnv;
let service: WeaveService;

function entry(p: Partial<MemoryEntry> & { content: string }): MemoryEntry {
  const ts = Date.now();
  return {
    id: p.id ?? newId(),
    level: p.level ?? "fact",
    project: p.project ?? null,
    section: null,
    content: p.content,
    keywords: p.keywords ?? [],
    importance: 3,
    status: "active",
    semanticKey: p.semanticKey ?? null,
    confidence: null,
    validFrom: ts,
    validTo: null,
    evidence: [],
    hash: p.hash ?? contentHash(p.content),
    source: "test",
    accessCount: 0,
    tier: "hot",
    createdAt: ts,
    updatedAt: ts,
  };
}

function openSide(): { dir: string; env: WeaveEnv; service: WeaveService } {
  const d = mkdtempSync(join(tmpdir(), "memweave-io-"));
  const e = openWeaveDb(join(d, "memweave"));
  ensureSchema(e);
  return { dir: d, env: e, service: new WeaveService(e, defaultConfig(d)) };
}

function closeSide(s: { dir: string; env: WeaveEnv; service: WeaveService }): void {
  s.service.stopMirror(true);
  s.env.close();
  rmSync(s.dir, { recursive: true, force: true });
}

beforeEach(() => {
  const side = openSide();
  dir = side.dir;
  env = side.env;
  service = side.service;
});

afterEach(() => {
  closeSide({ dir, env, service });
});

describe("备份恢复", () => {
  it("reset invalidates persistent import rollback handles", async () => {
    const payload = { spec: "memweave-export/1", memories: [entry({ id: "reset-import", content: "reset removes imported memory" })] };
    const imported = await service.importRun(payload as unknown as Record<string, unknown>, "human") as Record<string, unknown>;
    const rollbackId = String(imported.rollbackId);
    await service.resetAll("human");
    const handle = service.listImportRollbacks().find((item) => item.rollbackId === rollbackId);
    expect(handle).toBeTruthy();
    expect(handle?.rolledBackAt).toEqual(expect.any(Number));
    const rollback = await service.rollbackImport(rollbackId, "human");
    expect(rollback.ok).toBe(true);
    expect(rollback.alreadyRolledBack).toBe(true);
    expect(getMemory(env, "reset-import")).toBeNull();
  });


  it("reset clears raw messages, conflicts and per-session persona", async () => {
    const memory = await service.remember({ level: "fact", content: "要被彻底重置的记忆内容甲乙" }, "human");
    expect(memory.ok).toBe(true);
    captureL0Message(env, "sess-reset", "user", "原始对话：我的手机号是 13800001111", {
      enabled: true,
      retentionDays: 7,
      captureUser: true,
      captureAssistant: true,
    });
    env.db
      .prepare(
        "INSERT INTO memory_conflicts (memory_id_a, memory_id_b, level_a, level_b, conflict_type, confidence, status, created_at) " +
          "VALUES (?, ?, 'fact', 'fact', 'value', 0.9, 'pending', ?)",
      )
      .run(String(memory.id), "gone-after-reset", Date.now());
    setSessionPersona(env, "sess-reset", { tone: "brief" });

    const count = (table: string): number =>
      (env.db.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number }).n;
    expect(count("l0_messages")).toBe(1);
    expect(count("memory_conflicts")).toBe(1);
    expect(count("session_persona")).toBe(1);

    const reset = await service.resetAll("human");
    expect(reset.ok).toBe(true);
    // l0_messages 存原始对话（含隐私信息），「彻底重置」后必须真的消失；
    // memory_conflicts / session_persona 否则会留下指向已删记忆的悬空数据。
    expect(count("l0_messages")).toBe(0);
    expect(count("memory_conflicts")).toBe(0);
    expect(count("session_persona")).toBe(0);
    expect(service.getMemory(String(memory.id))).toBeNull();
  });

  it("reset rebuilds the live embedding config and clears it when no provider is injected", async () => {
    setEmbeddingProvider({
      dimensions: 4,
      provider: "fake",
      model: "fake-embed",
      generate: async () => new Float32Array(4),
    });
    try {
      const reset = await service.resetAll("human");
      expect(reset.ok).toBe(true);
      // provider 仍注入着：配置行要同步写回，不能「库里说没配、内存里还在用」
      expect(getVectorConfig(env)?.enabled).toBe(true);
      expect(getEmbeddingConfig(env)?.model).toBe("fake-embed");
      // 向量数据已清空，不需要标记重建
      expect(
        (env.db.prepare("SELECT needs_reindex AS n FROM vector_config WHERE id = 1").get() as { n: number }).n,
      ).toBe(0);
    } finally {
      setEmbeddingProvider(null);
    }

    await service.resetAll("human");
    expect(getVectorConfig(env)).toBeNull();
    expect(getEmbeddingConfig(env)).toBeNull();
  });

  it("restores a listed backup and preserves a safety backup", async () => {
    const first = await service.remember({ level: "fact", content: "memory in saved backup" }, "human");
    const backupPath = service.backupNow("restore-test");
    const later = await service.remember({ level: "fact", content: "memory after backup" }, "human");
    const result = await service.restoreBackup(backupPath, "human") as Record<string, unknown>;
    expect(result.ok).toBe(true);
    expect(existsSync(String(result.safetyBackup))).toBe(true);
    expect(service.getMemory(String(first.id))).not.toBeNull();
    expect(service.getMemory(String(later.id))).toBeNull();
  });

  it("rejects paths outside the plugin backup list", async () => {
    const result = await service.restoreBackup(join(dir, "not-a-backup.db"), "human");
    expect(result.ok).toBe(false);
    expect(result.code).toBe("E_PERM");
  });
});

describe("导出 memweave-export/1", () => {
  it("含记忆 JSON（七层 + 元数据）/ 预设卡 / 镜像目录", () => {
    insertMemory(env, entry({ id: "f1", content: "事实：导出测试" }));
    service.savePreset("card1", { ...service.persona().config, userName: "测试主人" } as PersonaConfig);
    service.rebuildMirrorNow();

    const payload = service.exportAll() as Record<string, unknown>;
    expect(payload.spec).toBe("memweave-export/1");
    expect(typeof payload.exportedAt).toBe("number");
    const memories = payload.memories as MemoryEntry[];
    expect(memories.some((m) => m.id === "f1")).toBe(true);

    const presets = payload.presets as Array<Record<string, unknown>>;
    expect(presets[0].id).toBe("card1");
    expect((presets[0].payload as Record<string, unknown>).userName).toBe("测试主人");

    const mirror = payload.mirror as Record<string, string>;
    expect(Object.keys(mirror).length).toBeGreaterThan(0);
    expect(mirror["fact.md"]).toContain("导出测试");
  });
});

describe("导入：只认自家格式 + 报告", () => {
  it("非 memweave-export/1 一律拒绝", () => {
    const r = service.importScan({ spec: "whale-persona-preset/1" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("E_VALID");
  });

  it.each([true, false])("缺来源摘要不占用同文普通条目的名额（摘要在前=%s）", async first => {
    const note = entry({ id: "note", level: "topic", content: "同文主题" });
    const bad = { ...note, id: "bad", derived: { ids: ["missing"], version: "invalid" } };
    const payload = { spec: "memweave-export/1", memories: first ? [bad, note] : [note, bad] };
    expect(service.importScan(payload)).toMatchObject({ adds: 1, skips: 1, derivedSkipped: 1, conflicts: 0 });
    expect(await service.importRun(payload, "human")).toMatchObject({ added: 1, skipped: 1, derivedSkipped: 1, conflicts: 0 });
    expect(getMemory(env, note.id)?.content).toBe(note.content);
    expect(getStoredMemory(env, bad.id)).toBeNull();
    expect(binding(env, "summary", note.id)).toBeUndefined();
  });

  it.each(["完整", "无效同文摘要", "同文替代", "来源重名", "目标库占用"])("逆序派生链只绑定本批原始来源：%s", async mode => {
    const src = openSide();
    try {
      const fact = { ...entry({ id: "base", content: "原始事实" }), status: "archived" as const };
      const topic = entry({ id: "topic1", level: "topic", content: "来源主题", project: "alpha" });
      const index = entry({ id: "index1", level: "project", content: "项目索引", project: "alpha" });
      for (const row of [fact, topic, index]) insertMemory(src.env, row);
      for (const [output, source] of [[topic, fact], [index, topic]]) {
        insertLink(src.env, { src: output.id, dst: source.id, kind: "merged", weight: 1, createdAt: Date.now() });
        bindSummary(src.env, output.id, [source]);
      }
      const memories = exportMemories(src.env, [index, topic, fact]);
      if (mode === "无效同文摘要") memories.unshift({ ...memories[1], id: "wrong-version" });
      if (mode === "同文替代") memories.unshift({ ...fact, id: "other" });
      if (mode === "来源重名") memories.push({ ...fact });
      if (mode === "目标库占用") insertMemory(env, entry({ id: fact.id, content: "本地事实" }));
      const payload = { spec: "memweave-export/1", memories };
      const added = mode === "完整" || mode === "无效同文摘要" ? 3 : 1;
      const skipped = memories.length - added;
      const derivedSkipped = added === 3 ? skipped : 2;
      expect(service.importScan(payload)).toMatchObject({ adds: added, skips: skipped, derivedSkipped });
      expect(await service.importRun(payload, "human")).toMatchObject({ added, skipped, derivedSkipped });
      expect(getStoredMemory(env, "wrong-version")).toBeNull();
      if (added === 3) {
        expect(getMemory(env, index.id)?.content).toBe(index.content);
        expect(binding(env, "summary", topic.id)?.refs.map(r => r.id)).toEqual([fact.id]);
      } else {
        for (const id of [topic.id, index.id]) expect(getStoredMemory(env, id)).toBeNull();
        expect(env.db.prepare("SELECT dst FROM links WHERE kind='merged'").all()).toEqual([]);
      }
    } finally { closeSide(src); }
  });

  it("预检报告 新增/跳过/冲突，并识别 payload 内部重复", () => {
    insertMemory(env, entry({ id: "e1", content: "已存在的事实", semanticKey: "k1" }));
    const payload = {
      spec: "memweave-export/1",
      memories: [
        entry({ id: "n1", content: "新事实" }),
        entry({ id: "n2", content: "新事实" }), // payload 内重复
        entry({ id: "d1", content: "已存在的事实", semanticKey: "k1" }), // 重复
        entry({ id: "c1", content: "与 k1 冲突的不同内容", semanticKey: "k1" }), // 语义键冲突
      ],
    };
    const r = service.importScan(payload as unknown as Record<string, unknown>);
    expect(r.ok).toBe(true);
    expect(r.adds).toBe(1);
    expect(r.skips).toBe(2);
    expect(r.conflicts).toBe(1);
  });
});

describe("导入执行：强制备份 + 可回滚", () => {
  it("直接写入、增量和整包导入对同义偏好去重，不合并不同分区或不同对象", async () => {
    const pref = (content: string, section = "drink") => ({ ...entry({ level: "user", project: "alpha", semanticKey: "user.likes", content }), section });
    const first = await service.remember(pref("用户喜欢咖啡"), "agent");
    expect(await service.remember(pref("用户也喜欢咖啡"), "agent")).toMatchObject({ id: first.id, deduped: true });
    const payload = { spec: "memweave-export/1", memories: [pref("用户也喜欢咖啡"), pref("用户还喜欢茶"), pref("我喜欢茶"), pref("用户喜欢咖啡", "food")] };
    expect(service.importScan(payload)).toMatchObject({ adds: 2, skips: 2, conflicts: 0 });
    expect(await service.importRun(payload, "human")).toMatchObject({ added: 2, skipped: 2, conflicts: 0 });
    expect(service.importScan(payload)).toMatchObject({ adds: 0, skips: 4, conflicts: 0 });
    expect(service.listMemory({ level: "user" })).toHaveLength(3);
    expect(service.getMemory(first.id!)?.content).toBe("用户喜欢咖啡");
  });
  it("同义偏好有效期不同，整包与增量导入均报告冲突且保留原期限", async () => {
    const validTo = Date.now() + 3600000;
    const first = { ...entry({ level: "user", semanticKey: "user.likes", content: "用户喜欢咖啡" }), validTo };
    const second = entry({ level: "user", semanticKey: "user.likes", content: "用户也喜欢咖啡" });
    const payload = { spec: "memweave-export/1", memories: [first, second] };
    expect(service.importScan(payload)).toMatchObject({ adds: 1, conflicts: 1 });
    expect(await service.importRun(payload, "human")).toMatchObject({ added: 1, conflicts: 1 });
    expect(service.importScan(payload)).toMatchObject({ skips: 1, conflicts: 1 });
    expect(service.getMemory(first.id)?.validTo).toBe(validTo);
  });
  it("直接写入、候选审批、导入均保留同一分区与绝对期限", async () => {
    const validTo = Date.now() + 3600000;
    const scope = { level: "fact" as const, project: "alpha", section: "frontend", validTo };
    const sample = { ...scope, content: "限时构建通知" };
    expect((await service.remember(sample, "agent")).verdict).toBe("accepted");
    const side = openSide();
    try {
      const pending = await side.service.remember({ ...sample, autoAccept: false }, "agent");
      expect(pending.verdict).toBe("pending");
      expect((await side.service.decideCandidate(pending.id!, "accepted", "human")).ok).toBe(true);
      const [approved] = side.service.listMemory({ level: "fact" });
      expect(approved).toMatchObject(sample);
      expect(service.importScan({ spec: "memweave-export/1", memories: [approved] })).toMatchObject({ skips: 1, adds: 0 });
      const imported = { ...approved, project: "beta" };
      expect(await service.importRun({ spec: "memweave-export/1", memories: [imported] }, "human")).toMatchObject({ added: 1 });
      expect(service.listMemory({ level: "fact", project: "beta" })[0]).toMatchObject({ ...sample, project: "beta" });
    } finally { closeSide(side); }
  });
  it("多值喜好支持整包和增量导入", async () => {
    const memories = ["用户喜欢咖啡", "用户还喜欢茶"].map(content => entry({ level: "user", semanticKey: "user.likes", content }));
    const payload = { spec: "memweave-export/1", memories };
    expect(service.importScan(payload)).toMatchObject({ adds: 2, conflicts: 0 });
    await service.importRun({ ...payload, memories: memories.slice(0, 1) }, "human");
    expect(await service.importRun(payload, "human")).toMatchObject({ added: 1, skipped: 1 });
    expect(service.snapshotItems().map(e => e.content).sort()).toEqual(memories.map(e => e.content).sort());
  });
  it("同一份包里相同正文和属性按项目独立去重，预览与执行一致", async () => {
    const memories = ["alpha", "beta", "alpha"].map(project => entry({ content: "默认使用 pnpm", project, semanticKey: "project.package-manager" }));
    const payload = { spec: "memweave-export/1", memories };
    expect(service.importScan(payload)).toMatchObject({ adds: 2, skips: 1, conflicts: 0 });
    expect(await service.importRun(payload, "human")).toMatchObject({ ok: true, added: 2, skipped: 1 });
    expect(service.importScan(payload)).toMatchObject({ adds: 0, skips: 3, conflicts: 0 });
  });
  it("roundtrip 导入 → 回滚后恢复原状", async () => {
    const a = openSide();
    insertMemory(a.env, entry({ id: "m1", content: "第一条记忆" }));
    insertMemory(a.env, entry({ id: "m2", content: "第二条记忆", level: "lesson" }));
    a.service.savePreset("cardA", { ...a.service.persona().config } as PersonaConfig);
    await a.service.updatePersona({ userName: "阿主" } as Partial<PersonaConfig>, "human");
    const exported = a.service.exportAll();
    closeSide(a);

    const r = await service.importRun(exported, "human") as Record<string, unknown>;
    expect(r.ok).toBe(true);
    expect(r.added).toBe(2);
    expect(r.conflicts).toBe(0);
    expect(existsSync(String(r.backup))).toBe(true);
    expect(getMemory(env, "m1")?.content).toBe("第一条记忆");
    expect(service.getPreset("cardA")).not.toBeNull();
    expect(service.persona().config.userName).toBe("阿主");

    const rollbackId = String(r.rollbackId);
    const rb = await service.rollbackImport(rollbackId, "human") as Record<string, unknown>;
    expect(rb.ok).toBe(true);
    expect(rb.removed).toBe(2);
    expect(getMemory(env, "m1")).toBeNull();
    expect(service.getPreset("cardA")).toBeNull();
    expect(service.persona().config.userName).not.toBe("阿主");

    // 回滚幂等：再回滚条目已不在，removed=0
    const again = await service.rollbackImport(rollbackId, "human") as Record<string, unknown>;
    expect(again.ok).toBe(true);
    expect(again.removed).toBe(0);
  });

  it("排队期间新出现的重复、冲突、占用 ID 和人格以事务开始时为准", async () => {
    const payload = {
      spec: "memweave-export/1",
      memories: [entry({ content: "重复事实" }), entry({ content: "外来值", semanticKey: "queued" }), entry({ id: "taken", content: "独立事实" })],
      presets: [{ id: "queued", payload: { userName: "外来卡" } }],
      persona: { userName: "导入人格" },
    };
    expect(service.importScan(payload)).toMatchObject({ adds: 3 });
    const prior = env.withWrite(() => {
      insertMemory(env, entry({ id: "taken", content: "重复事实" }));
      insertMemory(env, entry({ content: "本地值", semanticKey: "queued" }));
      service.savePreset("queued", { ...service.persona().config, userName: "本地卡" });
    });
    const change = service.updatePersona({ userName: "排队人格" }, "human");
    const [, , result] = await Promise.all([prior, change, service.importRun(payload, "human")]);
    expect(result).toMatchObject({ ok: true, added: 1, skipped: 1, conflicts: 1, presets: 0 });
    expect(service.getMemory("taken")?.content).toBe("重复事实");
    expect(service.persona().config.userName).toBe("导入人格");
    const undo = () => service.rollbackImport(String(result.rollbackId));
    const [first, second] = await Promise.all([undo(), undo()]);
    expect(first).toMatchObject({ removed: 1, personaRestored: true });
    expect(second).toMatchObject({ alreadyRolledBack: true });
    expect(service.getPreset("queued")?.payload.userName).toBe("本地卡");
    expect(service.persona().config.userName).toBe("排队人格");
  });

  it("同 ID 不同内容保留本地或首张，预检和写入给出相同预设统计", async () => {
    service.savePreset("local", { ...service.persona().config, userName: "本地" });
    const payload = { spec: "memweave-export/1", presets: [
      { id: "local", payload: { userName: "外来" } },
      { id: "first", payload: { userName: "甲" } },
      { id: "first", payload: { userName: "乙" } },
      { id: "first", payload: { userName: "甲" } },
    ] };
    const stats = { presets: 1, presetSkipped: 3, presetConflicts: 2 };
    expect(service.importScan(payload)).toMatchObject(stats);
    expect(await service.importRun(payload, "human")).toMatchObject(stats);
    expect(service.getPreset("local")?.payload.userName).toBe("本地");
    expect(service.getPreset("first")?.payload.userName).toBe("甲");
  });

  it("人格预检与实际写入一致，精确回滚并保留可校验的前置备份", async () => {
    const spec = "memweave-export/1";
    const before = service.persona();
    const payload = { spec, persona: { userName: "导入", importOnly: { extra: true } } };
    expect(service.importScan({ spec, persona: {} })).toMatchObject({ personaWillChange: false });
    expect(service.importScan(payload)).toMatchObject({ personaWillChange: true });
    expect(service.persona()).toEqual(before);
    const result = await service.importRun(payload, "human");
    expect(service.persona().config).toMatchObject(payload.persona);
    const backup = service.listBackupsEnhanced().find(b => b.id === result.backupId)!;
    expect(backup.filepath).toBe(result.backup);
    expect(await service.rollbackImport(String(result.rollbackId))).toMatchObject({ outcome: "complete", personaRestored: true });
    expect(service.persona().config).toStrictEqual(before.config);
    expect(service.verifyBackup(backup.id)).toMatchObject({ valid: true, checksumSource: "sidecar" });
  });

  it("回退保留同 hash 的编辑、仅元数据修改、改名卡片及后续人格", async () => {
    const result = await service.importRun({
      spec: "memweave-export/1",
      memories: [entry({ id: "case", content: "Text" }), entry({ id: "meta", content: "元数据" })],
      presets: [{ id: "edited", label: "旧名", payload: {} }, { id: "clean", payload: {} }],
      persona: { userName: "导入人格" },
    }, "human");
    const edits = env.withWrite(() => {
      env.db.exec("UPDATE fact SET content = 'TEXT' WHERE id = 'case'; UPDATE fact SET importance = 4 WHERE id = 'meta'; UPDATE persona_presets SET label = '新名' WHERE id = 'edited'");
    });
    const change = service.updatePersona({ userName: "后续人格" }, "human");
    const [, , rb] = await Promise.all([edits, change, service.rollbackImport(String(result.rollbackId))]);
    expect(rb).toMatchObject({ ok: true, removed: 0, removedPresets: 1, skipped: 4, personaRestored: false, personaSkipped: true, outcome: "partial" });
    expect(service.listImportRollbacks()[0].outcome).toBe("partial");
    expect(service.getMemory("case")?.content).toBe("TEXT");
    expect(service.getMemory("meta")?.importance).toBe(4);
    expect(service.getPreset("edited")).not.toBeNull();
    expect(service.getPreset("clean")).toBeNull();
    expect(service.persona().config.userName).toBe("后续人格");
  });

  it("召回增加访问计数后仍可回退未编辑的导入条目", async () => {
    const result = await service.importRun({ spec: "memweave-export/1", memories: [entry({ id: "read-only", content: "orbitcounter 统计" })] }, "human");
    service.renderTurn({ sessionId: "read-only-session", first: true, query: "orbitcounter", baseline: new Map() });
    expect(service.getMemory("read-only")?.accessCount).toBeGreaterThan(0);
    expect(await service.rollbackImport(String(result.rollbackId))).toMatchObject({ removed: 1, skipped: 0 });
  });

  it("旧句柄缺少落库快照时不能仅凭 ID 或归一化 hash 撤销", async () => {
    const memory = entry({ id: "legacy", content: "Later" });
    insertMemory(env, memory);
    service.savePreset("legacy", service.persona().config);
    const before = service.persona();
    const undo = { addedItems: [{ id: memory.id, hash: contentHash("later") }], newPresetIds: ["legacy"], personaBefore: { userName: "旧值" } };
    env.db.prepare("INSERT INTO import_undo (id, created_at, actor, payload) VALUES ('legacy', ?, 'human', ?)").run(Date.now(), JSON.stringify(undo));
    expect(await service.rollbackImport("legacy")).toMatchObject({ removed: 0, skipped: 3, personaRestored: false });
    expect(service.getMemory(memory.id)?.content).toBe("Later");
    expect(service.getPreset("legacy")).not.toBeNull();
    expect(service.persona().version).toBe(before.version);
  });

  it("备份失败不写入数据或句柄", async () => {
    env.backup = () => { throw new Error("no backup"); };
    const result = await service.importRun({ spec: "memweave-export/1", memories: [entry({ id: "blocked", content: "不能落库" })] }, "human");
    expect(result).toMatchObject({ ok: false, code: "E_DB" });
    await env.withExclusive(() => {
      expect(service.getMemory("blocked")).toBeNull();
      expect(service.listImportRollbacks()).toHaveLength(0);
    });
  });

  it("transaction failure leaves no partial import or rollback handle", async () => {
    env.db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON fact WHEN NEW.content = 'force import failure' BEGIN SELECT RAISE(ABORT, 'forced import failure'); END");
    const payload = {
      spec: "memweave-export/1",
      memories: [
        entry({ id: "partial-ok", content: "first imported row" }),
        entry({ id: "partial-fail", content: "force import failure" }),
      ],
    };
    const result = await service.importRun(payload as unknown as Record<string, unknown>, "human") as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(getMemory(env, "partial-ok")).toBeNull();
    expect(getMemory(env, "partial-fail")).toBeNull();
    expect(service.listImportRollbacks()).toHaveLength(0);
    const [safety] = service.listBackupsEnhanced();
    expect(service.verifyBackup(safety.id).valid).toBe(true);
  });
  it("rollback skips imported entries edited after import", async () => {
    const payload = { spec: "memweave-export/1", memories: [entry({ id: "edited-after-import", content: "original imported text" })] };
    const imported = await service.importRun(payload as unknown as Record<string, unknown>, "human") as Record<string, unknown>;
    const id = String(imported.rollbackId);
    const revised = await service.revise("edited-after-import", { content: "later human edit" }, "human");
    expect(revised.ok).toBe(true);
    const rollback = await service.rollbackImport(id, "human") as Record<string, unknown>;
    expect(rollback.ok).toBe(true);
    expect(rollback.removed).toBe(0);
    expect(rollback.skipped).toBe(1);
    expect(getMemory(env, "edited-after-import")?.content).toBe("later human edit");
  });
  it("导入不覆盖已有预设卡", async () => {
    service.savePreset("cardX", { ...service.persona().config, userName: "原卡" } as PersonaConfig);
    const payload = {
      spec: "memweave-export/1",
      memories: [],
      presets: [{ id: "cardX", payload: { userName: "外来卡" } }],
    };
    const r = await service.importRun(payload as unknown as Record<string, unknown>, "human") as Record<string, unknown>;
    expect(r.ok).toBe(true);
    expect(r.presets).toBe(0);
    expect((service.getPreset("cardX")!.payload as Record<string, unknown>).userName).toBe("原卡");
  });
});
