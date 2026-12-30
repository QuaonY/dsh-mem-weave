import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readPointer, writePointer } from "../src/host/location";

vi.mock("../src/host/location", async importOriginal => ({
  ...await importOriginal<typeof import("../src/host/location")>(),
  readPointer: vi.fn(() => ""), clearPointer: vi.fn(), writePointer: vi.fn(),
}));
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWeaveDb } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import { defaultConfig, WeaveService } from "../src/host/service";
import { RPC_METHODS } from "../src/host/rpc";

let s: WeaveService;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mw-catalog-"));
  const env = openWeaveDb(dir);
  ensureSchema(env);
  s = new WeaveService(env, defaultConfig(dir));
  vi.spyOn(s, "scheduleMirror").mockImplementation(() => {});
  vi.spyOn(s, "reload").mockReturnValue({ ok: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  s.env.close();
  rmSync(dir, { recursive: true, force: true });
});
async function call(id: string, args = {}, actor = "human") {
  return await RPC_METHODS.find(m => `${m.ns}/${m.method}` === id)!.handler(s, args, actor) as Record<string, unknown>;
}
it('普通与增强共用配额，保护导入、恢复和 CLI 重置安全点', async () => {
  s.config.backup!.maxBackups = 1;
  const manager = s.backupManager!;
  const imported = manager.registerSnapshot(s.env.backup('before-import'), 'before-import');
  const restored = manager.createBackup({ label: 'before-restore' });
  const reset = s.backupNow('reset');
  const old = await s.createBackup({ label: 'old' });
  const manual = await call('backup/now', { label: 'manual' });
  expect(manual.ok).toBe(true);
  expect(s.listBackupsEnhanced().map(b => b.filepath).sort()).toEqual([imported.filepath, restored.filepath, reset, manual.path].sort());
  expect(() => readFileSync(old.filepath)).toThrow();
  const latest = await s.createBackup({ encrypt: true, encryptionKey: 'test' });
  expect(() => readFileSync(String(manual.path))).toThrow();
  expect(s.listBackupsEnhanced().map(b => b.filepath).sort()).toEqual([imported.filepath, restored.filepath, reset, latest.filepath].sort());
  for (const b of s.listBackupsEnhanced()) expect(s.verifyBackup(b.id).valid).toBe(true);
});

it('确认绑定当前库，快照后写入只在原库，取消失败可重试', async () => {
  let pointer = dir;
  vi.mocked(readPointer).mockImplementation(() => pointer);
  vi.mocked(writePointer).mockImplementation(path => { pointer = path; });
  const target = join(dir, 'snapshot');
  const args = { current: dir, dir: target, mode: 'copy', confirm: 'NO_SYNC' };
  for (const patch of [{ confirm: '' }, { current: target }]) {
    expect(await call('data/relocate', { ...args, ...patch })).toMatchObject({ code: 'E_CONFIRM' });
  }
  s.env.db.exec('CREATE TABLE marker(v)');
  expect(await call('data/relocate', args)).toMatchObject({ ok: true, copied: true });
  s.env.db.exec('INSERT INTO marker VALUES (1)');
  const copy = openWeaveDb(target);
  try { expect(copy.db.prepare('SELECT * FROM marker').all()).toEqual([]); } finally { copy.close(); }
  const cancel = { ...args, dir, mode: 'use' };
  vi.mocked(writePointer).mockImplementationOnce(() => { throw Error('offline'); });
  expect(await call('data/relocate', cancel)).toMatchObject({ code: 'E_IO' });
  expect(await call('data/location')).toMatchObject({ current: dir, pending: target, restartRequired: true });
  expect(await call('data/relocate', cancel)).toMatchObject({ ok: true, restartRequired: false });
  expect(s.dataLocation().pending).toBe(dir);
  expect(s.env.db.prepare('SELECT v FROM marker').get()?.v).toBe(1);
});

it('迁移副本不继承原目录的备份文件管理权', async () => {
  const original = await call('backup/now', { label: 'source' });
  expect(original.ok).toBe(true);
  const target = join(dir, 'copy');
  expect(s.relocate(target, 'copy', 'human').ok).toBe(true);
  const copy = openWeaveDb(target);
  try {
    expect(copy.db.prepare('SELECT count(*) AS n FROM backups').get()?.n).toBe(0);
    expect(s.env.db.prepare('SELECT count(*) AS n FROM backups').get()?.n).toBe(1);
    expect(readFileSync(String(original.path)).length).toBeGreaterThan(0);
  } finally { copy.close(); }
});

it("复制迁移在指针失败后可重试，逐字保留两份设置和目标无关文件", () => {
  const target = join(dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep"), "existing");
  const files = ["settings.json", "update-settings.json"];
  for (const name of files) writeFileSync(join(dir, name), JSON.stringify({ name }) + "\n");
  vi.mocked(writePointer).mockImplementationOnce(() => { throw new Error("pointer unavailable"); });
  expect(s.relocate(target, "copy", "human")).toMatchObject({ ok: false, code: "E_IO" });
  expect(readdirSync(target)).toEqual(["keep"]);
  expect(s.relocate(target, "copy", "human")).toMatchObject({ ok: true, copied: true });
  expect(readdirSync(target).sort()).toEqual(["keep", "memweave.db", ...files]);
  for (const name of files) expect(readFileSync(join(target, name))).toEqual(readFileSync(join(dir, name)));
});

it.each(["settings.json", "update-settings.json", "memweave.db", "memweave.db-wal"])("复制不覆盖目标 %s", name => {
  const target = join(dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, name), "existing");
  expect(s.relocate(target, "copy", "human")).toMatchObject({ ok: false, code: "E_EXISTS" });
  expect(readdirSync(target)).toEqual([name]);
  expect(readFileSync(join(target, name), "utf8")).toBe("existing");
});

it("禁用时 backup/now 明确失败且不产生孤儿文件", async () => {
  const config = defaultConfig(dir);
  config.backup!.enabled = false;
  s = new WeaveService(s.env, config);
  const before = readdirSync(dir, { recursive: true });
  expect(await call("backup/now")).toMatchObject({ ok: false, code: "E_BACKUP", message: expect.stringContaining("backup.enabled") });
  await expect(s.createBackup()).rejects.toThrow("not initialized");
  expect(readdirSync(dir, { recursive: true })).toEqual(before);
});

function checkClean() {
  expect(readdirSync(dir).filter(f => f.includes(".restore-"))).toEqual([]);
  expect(readdirSync(join(dir, "backups")).filter(f => f.endsWith(".tmp"))).toEqual([]);
}

it("普通恢复保留来源、后续快照和安全备份，不复活删除项或复用旧编号", async () => {
  s.env.db.exec("CREATE TABLE marker(v); INSERT INTO marker VALUES (1)");
  const old = await s.createBackup({ label: "old" });
  const source = await s.createBackup({ label: "source" });
  await s.deleteBackup(old.id);
  s.env.db.exec("UPDATE marker SET v=2");
  const later = await s.createBackup({ label: "later" });
  expect(await call("backup/restore", { path: source.filepath })).toMatchObject({ ok: false });
  const out = await call("backup/restore", { backupId: source.id });
  expect(out).toMatchObject({ ok: true, reloadOk: true });
  const marker = () => s.env.db.prepare("SELECT v FROM marker").get()?.v;
  expect(marker()).toBe(1);
  const all = s.listBackupsEnhanced();
  expect(all).toHaveLength(3);
  expect(all).toEqual(expect.arrayContaining([source, later]));
  const safety = all.find(b => b.filename === out.safetyBackup)!;
  for (const b of all) expect(s.verifyBackup(b.id).valid).toBe(true);
  expect(await s.restoreBackupEnhanced(safety.id, { createSafetyBackup: false })).toMatchObject({ ok: true });
  expect(marker()).toBe(2);
  await s.deleteBackup(safety.id);
  expect(await s.restoreBackupEnhanced(source.id, { createSafetyBackup: false })).toMatchObject({ ok: true });
  expect((await s.createBackup({ label: "next" })).id).toBeGreaterThan(safety.id);
  checkClean();
});

it("加密恢复密钥错误或替换失败清理临时文件，重载异常不误报恢复失败", async () => {
  const decryptionKey = " synthetic key ";
  const source = await s.createBackup({ encrypt: true, encryptionKey: decryptionKey });
  const backupId = source.id;
  for (const key of [undefined, "wrong"]) {
    expect(await call("backup/restore", { backupId, decryptionKey: key })).toMatchObject({ ok: false, message: expect.stringMatching(/key/i) });
    checkClean();
  }
  expect(s.listBackupsEnhanced()).toHaveLength(1);
  vi.spyOn(s.env, "restoreFromBackup").mockImplementationOnce(() => { throw Error("swap failed"); });
  expect(await call("backup/restore", { backupId, decryptionKey })).toMatchObject({ ok: false, message: expect.stringContaining("swap failed") });
  expect(s.reload).not.toHaveBeenCalled();
  checkClean();
  vi.mocked(s.reload).mockReturnValueOnce({ ok: false, message: "offline" }).mockImplementationOnce(() => { throw Error("offline"); });
  for (let i = 0; i < 2; i++) {
    expect(await call("backup/restore", { backupId, decryptionKey })).toMatchObject({ ok: true, reloadOk: false, reloadMessage: expect.stringContaining("offline") });
    expect(s.verifyBackup(backupId).valid).toBe(true);
    checkClean();
  }
});

it("状态、普通导出和历史导出都不迁移；仅人工单独确认启用", async () => {
  expect(await call("data/historyStatus")).toMatchObject({ enabled: false });
  expect(await call("data/export")).toMatchObject({ ok: true });
  expect(await call("data/exportHistory", { confirm: "EXPORT_HISTORY" })).toMatchObject({ code: "E_HISTORY_DISABLED" });
  const enable = { confirm: "ENABLE_HISTORY" };
  expect(await call("data/enableHistory", enable, "agent")).toMatchObject({ ok: false });
  expect(await call("data/enableHistory", { confirm: "EXPORT_HISTORY" })).toMatchObject({ ok: false });
  expect(await call("data/historyStatus")).toMatchObject({ enabled: false });
  expect(await call("data/enableHistory", enable)).toMatchObject({ ok: true });
  expect(await call("data/historyStatus")).toMatchObject({ enabled: true });
  expect(await call("data/exportHistory", enable)).toMatchObject({ ok: false });
  expect(await call("data/exportHistory", { confirm: "EXPORT_HISTORY" })).toMatchObject({ ok: true, payload: { versions: [] } });
  const stop = { confirm: "DISABLE_HISTORY" };
  expect(await call("data/disableHistory", stop, "agent")).toMatchObject({ ok: false });
  expect(await call("data/disableHistory", enable)).toMatchObject({ ok: false });
  expect(await call("data/historyStatus")).toMatchObject({ enabled: true });
  expect(await call("data/disableHistory", stop)).toMatchObject({ enabled: false, paused: true });
  expect(await call("data/exportHistory", { confirm: "EXPORT_HISTORY" })).toMatchObject({ ok: true, payload: { gaps: [{ resumedAt: null }] } });
  expect(await call("data/enableHistory", enable)).toMatchObject({ enabled: true });
});
