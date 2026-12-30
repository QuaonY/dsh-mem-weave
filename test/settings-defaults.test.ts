/**
 * 设置页「恢复默认」的后端口径：settings/defaults 返回出厂值
 * （插件配置 + 内置默认），不受设置页保存过的 settings.json 影响。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openService, type WeaveRuntime } from "../src/host/index";
import { invokeRpc } from "../src/host/rpc";
import { defaultConfig } from "../src/host/service";

let dir = "";
let rt: WeaveRuntime | null = null;

afterEach(() => {
  rt?.service.stopMirror(false);
  rt?.env.close();
  rt = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

type Cfg = { budget: Record<string, number>; recall: { rrfK: number; weights: Record<string, number> }; dream: { idleMinutes: number; peakHours: number[][] } };

describe("settings/defaults", () => {
  it('无效时区整批拒绝，合法时区重启保留，留空恢复本机时区', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mw-zone-'));
    rt = openService(dir);
    const save = (timeZone: string, promptLang: string) => invokeRpc(rt!.service, 'settings/update', { patch: { calendar: { timeZone }, promptLang } });
    expect(await save('Asia/Shanghai', 'zh')).toMatchObject({ ok: true, persisted: true });
    expect(await save('Invalid/Zone', 'en')).toMatchObject({ ok: false, code: 'E_VALID' });
    expect(rt.service.config.promptLang).toBe('zh');
    rt.service.stopMirror(false);
    rt.env.close();
    rt = openService(dir);
    expect(rt.service.config.calendar.timeZone).toBe('Asia/Shanghai');
    expect(await save('', 'en')).toMatchObject({ ok: true, persisted: true });
    expect(rt.service.config.calendar.timeZone).toBe('');
  });
  it("召回双限额原子保存、拒绝坏值、恢复各自默认值；写盘失败只改运行时", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-budget-"));
    const runtime = rt = openService(dir);
    const update = (patch: Record<string, unknown>) => invokeRpc(runtime.service, "settings/update", { patch }, "human");
    const defaults = defaultConfig(dir);
    const limits = { budget: { recallMaxItems: 12 }, memory: { hitTopK: 12 } };
    expect(await update({ ...limits, searchTerms: { backfillPerDream: 99 } })).toMatchObject({ ok: true, persisted: true });
    expect(runtime.service.config).toMatchObject({ ...limits, searchTerms: { backfillPerDream: 20 } });
    for (const memory of [{ hitTopK: 0 }, { hitTopK: 51 }, { hitTopK: 1.5 }, { unknown: 1 }, null]) {
      expect(await update({ budget: { recallMaxItems: 3 }, memory })).toMatchObject({ ok: false, code: "E_VALID" });
      expect(runtime.service.config).toMatchObject(limits);
    }
    expect(await update({ budget: defaults.budget, memory: defaults.memory, searchTerms: { backfillPerDream: 0 } })).toMatchObject({ persisted: true });
    runtime.service.persistSettings = () => false;
    expect(await update(limits)).toMatchObject({ ok: true, persisted: false });
    expect(runtime.service.config).toMatchObject(limits);
    runtime.service.stopMirror(false);
    runtime.env.close();
    rt = openService(dir);
    expect(rt.service.config).toMatchObject({ budget: defaults.budget, memory: defaults.memory, searchTerms: { backfillPerDream: 0 } });
  });

  it("没有插件配置时等于内置默认；设置页改过、重启后仍返回出厂值", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-defaults-"));
    rt = openService(dir);
    const builtin = defaultConfig(dir);
    let d = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as Cfg;
    expect(d.budget).toEqual(builtin.budget);
    expect(d.recall.rrfK).toBe(builtin.recall.rrfK);
    expect(d.dream.peakHours).toEqual(builtin.dream.peakHours);

    const up = (await invokeRpc(rt.service, "memweave.settings/update", { patch: { recall: { rrfK: 30 }, dream: { idleMinutes: 15 } } }, "human")) as { ok: boolean; persisted: boolean };
    expect(up.ok).toBe(true);
    expect(up.persisted).toBe(true);
    d = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as Cfg;
    expect(d.recall.rrfK).toBe(builtin.recall.rrfK);
    expect(d.dream.idleMinutes).toBe(builtin.dream.idleMinutes);

    // 重启：settings.json 叠上去，当前值是改过的，出厂值不变
    rt.service.stopMirror(false);
    rt.env.close();
    rt = openService(dir);
    const cur = (await invokeRpc(rt.service, "memweave.settings/get", {}, "agent")) as Cfg;
    expect(cur.recall.rrfK).toBe(30);
    d = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as Cfg;
    expect(d.recall.rrfK).toBe(builtin.recall.rrfK);
    expect(d.dream.idleMinutes).toBe(builtin.dream.idleMinutes);
  });

  it("记忆优先的出厂值与用户保存的关闭项分离", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-factory-"));
    rt = openService(dir);
    const factory = { recall: { intent: { enabled: true, factor: 1.05 }, semanticMinScore: 0.42 }, scene: { enabled: true }, multiPersona: { enabled: true }, curate: { autoProcess: true }, profile: { enabled: true, injectToS2: true }, write: { autoMemory: true }, quote: { enabled: true, indexDays: 90 }, emotion: { enabled: true, residue: { enabled: true } }, promise: { enabled: true, affectRelation: true }, privacy: { enabled: true, detectPII: true } };
    expect(rt.service.config).toMatchObject(factory);
    const patch = { quote: { enabled: false }, emotion: { enabled: false, residue: { enabled: false } }, promise: { enabled: false, affectRelation: false }, recall: { intent: { enabled: false }, semanticMinScore: 0.53 }, scene: { enabled: false }, multiPersona: { enabled: false }, curate: { autoProcess: false }, write: { autoMemory: false } };
    expect(await invokeRpc(rt.service, "settings/update", { patch }, "human")).toMatchObject({ persisted: true });
    rt.service.stopMirror(false);
    rt.env.close();
    rt = openService(dir);
    expect(rt.service.config).toMatchObject(patch);
    expect(await invokeRpc(rt.service, "settings/defaults", {}, "human")).toMatchObject(factory);
  });

  it("插件配置（cordis.patch.yml）给的值算出厂值", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-defaults-"));
    rt = openService(dir, { budget: { snapshotMaxChars: 4321 } } as never);
    const d = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as Cfg;
    expect(d.budget.snapshotMaxChars).toBe(4321);
    // 没写的键仍取内置默认
    expect(d.budget.deltaMaxChars).toBe(defaultConfig(dir).budget.deltaMaxChars);
  });

  it("出厂值与当前配置互不影响（不是同一个对象）", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-defaults-"));
    rt = openService(dir);
    await invokeRpc(rt.service, "memweave.settings/update", { patch: { budget: { recallMaxChars: 777 } } }, "human");
    const d = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as Cfg;
    expect(d.budget.recallMaxChars).toBe(defaultConfig(dir).budget.recallMaxChars);
  });

  it("settings/get 对 agent 不回显 embedding.apiKey（内部配置不受影响）", async () => {
    dir = mkdtempSync(join(tmpdir(), "mw-defaults-"));
    rt = openService(dir);
    await invokeRpc(rt.service, "memweave.settings/update", { patch: { embedding: { apiKey: "sk-test-secret" } } }, "human");
    expect(rt.service.config.embedding?.apiKey).toBe("sk-test-secret");

    const got = (await invokeRpc(rt.service, "memweave.settings/get", {}, "agent")) as { embedding?: { apiKey?: string } };
    expect(got.embedding?.apiKey ?? "").toBe("");
    // 脱敏是副本，不能把服务端真实配置抹掉
    expect(rt.service.config.embedding?.apiKey).toBe("sk-test-secret");

    const defaults = (await invokeRpc(rt.service, "memweave.settings/defaults", {}, "agent")) as { embedding?: { apiKey?: string } };
    expect(defaults.embedding?.apiKey ?? "").toBe("");
  });
});
