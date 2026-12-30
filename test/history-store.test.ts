import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { forget, undo, undoList, type WriteHost } from "../src/host/write";
import { autoLink } from "../src/store/link";
import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { appendUndo, archiveMemory, getMemory } from "../src/store/dao";
import { ensureSchema } from "../src/store/migrate";
import { correctHistory, enableHistory, historyAt, pruneHistory, purgeHistory } from "../src/store/history";
import { disableHistory, exportHistory, historyStatus } from "../src/store/history";
import { WINDOW_MS } from "../src/store/history-schema";
import { LAYER_TABLES } from "../src/store/schema";

let env: WeaveEnv;
let dir: string;
const t = 1800000000000;
let now: number;
function clock(e: WeaveEnv) {
  e.db.function("unixepoch", (_mode) => now / 1000);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weave-history-"));
  env = openWeaveDb(dir);
  ensureSchema(env);
  now = t;
  clock(env);
});
afterEach(() => {
  env.close();
  rmSync(dir, { recursive: true, force: true });
});
function seed(from: number | null = t - 100) {
  env.db.prepare(`INSERT INTO fact(id,content,valid_from,source,session_id,evidence)
    VALUES ('a','old',?,'human','s',?)`).run(from, JSON.stringify([{ sessionId: "s", seq: 2, quote: "private" }, null, "bad"]));
}
function head() {
  return env.db.prepare("SELECT * FROM fact_versions WHERE fact_id='a' AND closed_at IS NULL").get()!;
}
const at = (ms: number) => historyAt(env, ms).map(e => e.content);
const patch = { content: "new", keywords: [], source: "human", evidence: [] };

it("is opt-in, seeds all layers once, and stores references without quotes", () => {
  for (const table of Object.values(LAYER_TABLES)) env.db.exec(`INSERT INTO ${table}(id,content) VALUES ('${table}','value')`);
  seed();
  expect(at(t)).toEqual([]);
  expect(env.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fact_versions'").get()).toBeUndefined();
  enableHistory(env);
  env.db.exec("UPDATE fact SET access_count=1, updated_at=2");
  enableHistory(env);
  expect(at(t - 1)).toEqual(["old"]);
  expect(at(t)).toHaveLength(8);
  expect(head()).toMatchObject({ version: 1, kind: "baseline", snapshot: null });
  expect(env.db.prepare("SELECT * FROM fact_sources WHERE operation=?").get(head().operation))
    .toMatchObject({ session_id: "s", evidence_refs: '[{"sessionId":"s","seq":2}]' });
});

it("rejects ambiguous IDs before and after installation and detects missing triggers", () => {
  seed();
  env.db.exec("INSERT INTO user(id,content) VALUES('a','duplicate')");
  expect(() => enableHistory(env)).toThrow(/duplicate/);
  env.db.exec("DELETE FROM user");
  enableHistory(env);
  expect(() => env.db.exec("INSERT INTO user(id,content) VALUES('a','duplicate')")).toThrow();
  expect(() => env.db.exec("INSERT INTO fact(content) VALUES('missing')")).toThrow();
  env.db.exec(`DROP TRIGGER fact_fact_UPDATE; CREATE TRIGGER fact_other AFTER UPDATE ON fact BEGIN SELECT 1; END`);
  expect(() => enableHistory(env)).toThrow(/incomplete/);
});

it("停用冻结正文，重新启用不补录或跨缺口回溯", () => {
  seed();
  enableHistory(env);
  now += 10;
  disableHistory(env);
  disableHistory(env);
  env.db.exec("UPDATE fact SET content='hidden',session_id='hidden'; INSERT INTO user(id,content) VALUES('u','hidden')");
  expect(at(t)).toEqual(['old']);
  expect(at(now)).toEqual([]);
  expect(exportHistory(env)?.versions.map(v => v.content)).toEqual(['old']);
  expect(JSON.stringify(exportHistory(env))).not.toContain('hidden');
  env.db.exec("DELETE FROM user; UPDATE fact SET content='baseline',session_id='s'");
  now += 10;
  enableHistory(env);
  expect(head()).toMatchObject({ version: 2, previous: null, kind: 'baseline', effective_from: now });
  expect(at(now)).toEqual(['baseline']);
  expect(historyStatus(env).gaps).toEqual([{ stoppedAt: t + 10, resumedAt: now }]);
  now++;
  env.db.exec("UPDATE fact SET content='later',valid_from=1");
  expect(at(t + 15)).toEqual([]);
  expect(at(t)).toEqual(['old']);
  expect(JSON.stringify(exportHistory(env))).not.toContain('hidden');
});

it('停用期间已有撤销仍有效，敏感化仍清理历史', async () => {
  seed();
  enableHistory(env);
  const id = correctHistory(env, 'a', String(head().operation), patch, 'human');
  now++;
  disableHistory(env);
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  expect(await undo(host, id)).toMatchObject({ ok: true });
  expect(head()).toBeUndefined();
  expect(at(t)).toEqual(['new']);
  env.db.exec('UPDATE fact SET is_sensitive=1');
  expect(at(t)).toEqual([]);
});

it("uses half-open intervals, preserves unknown starts and clips overlapping backdates", () => {
  seed(null);
  enableHistory(env);
  now += 10;
  env.db.exec("UPDATE fact SET content='second'");
  expect(at(t - 1)).toEqual([]);
  expect(at(t)).toEqual(["old"]);
  expect(at(now)).toEqual(["second"]);
  env.db.prepare("UPDATE fact SET content='third',valid_from=?,valid_to=?").run(t + 5, t + 20);
  expect(at(t + 4)).toEqual(["old"]);
  expect(at(t + 5)).toEqual(["third"]);
  expect(at(t + 10)).toEqual(["third"]);
  expect(at(t + 20)).toEqual([]);
  expect(() => historyAt(env, NaN)).toThrow(RangeError);
});

it("corrects and compensates a scheduled version without clipping its predecessor", async () => {
  seed();
  enableHistory(env);
  env.db.prepare("UPDATE fact SET valid_from=?,content='scheduled'").run(t + 100);
  const op = String(head().operation);
  const id = await env.withWrite(() => correctHistory(env, "a", op, patch, "human"));
  expect(head().kind).toBe("correction");
  expect(at(t + 99)).toEqual(["old"]);
  expect(at(t + 100)).toEqual(["new"]);
  expect(() => correctHistory(env, "a", op, patch, "human")).toThrow("E_CAS");
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  expect(await undo(host, id)).toMatchObject({ ok: true });
  expect(head()).toMatchObject({ kind: "compensation", undo_id: id, previous: 3 });
  expect(at(t + 99)).toEqual(["old"]);
  expect(at(t + 100)).toEqual(["scheduled"]);
});

it("连续撤销更正只回溯到普通编辑的实际起点，普通撤销从当时生效", async () => {
  seed();
  enableHistory(env);
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  now += 10;
  env.db.exec("UPDATE fact SET content='A'");
  const edit = appendUndo(env, { actor: 'human', target: 'a', action: 'memory.update',
    payload: { before: { content: 'old' }, after: { content: 'A' } } });
  const correct = (content: string) => correctHistory(env, 'a', String(head().operation), { ...patch, content }, 'human');
  now += 10;
  const b = correct('B');
  const c = correct('C');
  expect(at(t + 10)).toEqual(['C']);
  for (const [id, text] of [[c, 'B'], [b, 'A']]) {
    now += 10;
    expect(await undo(host, id)).toMatchObject({ ok: true });
    expect(getMemory(env, 'a')?.content).toBe(text);
    expect(at(t + 9)).toEqual(['old']);
    expect(at(t + 10)).toEqual([text]);
    expect(at(now - 1)).toEqual([text]);
    expect(at(now)).toEqual([text]);
  }
  now += 10;
  expect(await undo(host, edit)).toMatchObject({ ok: true });
  expect(at(now - 1)).toEqual(['A']);
  expect(at(now)).toEqual(['old']);
});

it('恢复后的更正撤销不越过新基线，暂停前的撤销不回填缺口', async () => {
  seed();
  enableHistory(env);
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  const first = correctHistory(env, 'a', String(head().operation), patch, 'human');
  now += 10;
  disableHistory(env);
  now += 10;
  enableHistory(env);
  const second = correctHistory(env, 'a', String(head().operation), { ...patch, content: 'C' }, 'human');
  now += 10;
  expect(await undo(host, second)).toMatchObject({ ok: true });
  now += 10;
  expect(await undo(host, first)).toMatchObject({ ok: true });
  expect(at(t)).toEqual(['new']);
  expect(at(t + 15)).toEqual([]);
  expect(at(t + 20)).toEqual(['new']);
  expect(at(now)).toEqual(['old']);
});

it('撤销遗忘原样恢复 S#1，后续 S#2 创建同会话边', async () => {
  seed();
  env.db.exec("UPDATE fact SET session_id='S#1'");
  enableHistory(env);
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  await forget(host, 'a', 'human');
  expect(await undo(host, undoList(host)[0].id)).toMatchObject({ ok: true });
  expect(env.db.prepare('SELECT session_id FROM fact_sources WHERE operation=?').get(head().operation))
    .toMatchObject({ session_id: 'S#1' });
  env.db.exec("INSERT INTO fact(id,content,session_id) VALUES('b','other','S#2')");
  autoLink(env, getMemory(env, 'b')!, 'S#2');
  expect(env.db.prepare("SELECT 1 FROM links WHERE src='a' AND dst='b' AND kind='co-session'").get()).toBeTruthy();
});

it("compensates an ordinary archive from undo time, preserving the archived interval", async () => {
  seed();
  enableHistory(env);
  archiveMemory(env, "a", "human");
  const id = appendUndo(env, { actor: "human", target: "a", action: "memory.archive",
    payload: { beforeStatus: "active", after: { status: "archived" } } });
  now += 20;
  const host = { env, config: { governance: { undoWindowHours: 1 } }, scheduleMirror() {} } as WriteHost;
  expect(await undo(host, id)).toMatchObject({ ok: true });
  expect(head()).toMatchObject({ kind: "compensation", undo_id: id, previous: 2 });
  expect(at(t - 1)).toEqual(["old"]);
  expect(at(t)).toEqual([]);
  expect(at(now - 1)).toEqual([]);
  expect(at(now)).toEqual(["old"]);
});

it("fails closed if a source deletion is silently ignored", () => {
  seed();
  enableHistory(env);
  env.db.exec("CREATE TRIGGER skip_source BEFORE DELETE ON fact_sources BEGIN SELECT RAISE(IGNORE); END");
  expect(() => purgeHistory(env, "a", "human")).toThrow(/fact_sources/);
  expect(at(t)).toEqual(["old"]);
});

it("never records sensitive bodies and rejects stale operations after deletion and recreation", () => {
  seed();
  env.db.exec("INSERT INTO user(id,content,is_sensitive) VALUES('b','hidden',1)");
  enableHistory(env);
  const op = String(head().operation);
  env.db.exec("UPDATE fact SET content='changed'; UPDATE fact SET is_sensitive=1; UPDATE fact SET content='hidden'");
  expect(at(t - 1)).toEqual([]);
  expect(env.db.prepare("SELECT * FROM fact_sources").all()).toEqual([]);
  expect(env.db.prepare("SELECT * FROM fact_versions").all()).toEqual([]);
  env.db.exec("UPDATE fact SET is_sensitive=0,content='public'; DELETE FROM fact");
  seed();
  expect(() => correctHistory(env, "a", op, patch, "human")).toThrow("E_CAS");
  expect(at(t)).toEqual(["old"]);
});

it("filters expired snapshots on readonly connections and prunes sources at the exact cutoff", () => {
  seed();
  enableHistory(env);
  env.db.exec("UPDATE fact SET content='current'");
  now += WINDOW_MS - 1;
  expect(at(t - 1)).toEqual(["old"]);
  now++;
  const reader = openWeaveDb(dir, { readonly: true });
  try {
    clock(reader);
    expect(historyAt(reader, t - 1)).toEqual([]);
    expect(historyAt(reader, t)[0].content).toBe("current");
    expect(() => enableHistory(reader)).toThrow("E_READONLY");
  } finally { reader.close(); }
  pruneHistory(env);
  expect(env.db.prepare("SELECT operation FROM fact_sources").all()).toEqual([{ operation: head().operation }]);
});

it("restores the backup's opt-in state and resumes tracking on the reopened connection", () => {
  seed();
  const plain = env.backup("plain");
  enableHistory(env);
  env.db.exec("UPDATE fact SET content='saved'");
  const saved = env.backup("history");
  purgeHistory(env, "a", "human");
  env.restoreFromBackup(saved);
  clock(env);
  enableHistory(env);
  now++;
  env.db.exec("UPDATE fact SET content='later'");
  expect(at(t - 1)).toEqual(["old"]);
  expect(at(t)).toEqual(["saved"]);
  expect(at(now)).toEqual(["later"]);
  env.restoreFromBackup(plain);
  expect(at(t)).toEqual([]);
});

it("rolls back failed purge, removes sources even without cascade, and leaves unrelated data alone", () => {
  seed();
  enableHistory(env);
  correctHistory(env, "a", String(head().operation), patch, "human");
  env.db.exec(`INSERT INTO user(id,content) VALUES('b','keep');
    INSERT INTO recall_log(ts,memory_id) VALUES(1,'a');
    CREATE TRIGGER block BEFORE DELETE ON recall_log BEGIN SELECT RAISE(ABORT,'blocked'); END`);
  expect(() => purgeHistory(env, "a", "human")).toThrow("blocked");
  expect(head().kind).toBe("correction");
  env.db.exec("DROP TRIGGER block; DROP TRIGGER fact_remove_sources");
  purgeHistory(env, "a", "human");
  purgeHistory(env, "a", "human");
  expect(at(t)).toEqual(["keep"]);
  for (const table of ["fact", "undo_log", "recall_log"]) expect(env.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(env.db.prepare("SELECT * FROM memory_fts WHERE id='a'").all()).toEqual([]);
  expect(env.db.prepare("SELECT * FROM audit_log WHERE before IS NOT NULL OR after IS NOT NULL OR reason IS NOT NULL").all()).toEqual([]);
  expect(env.db.prepare("SELECT * FROM fact_sources").all()).toHaveLength(1);
});
