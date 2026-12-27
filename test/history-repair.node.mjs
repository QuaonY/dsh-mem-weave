import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const script = fileURLToPath(new URL('../scripts/history-repair.mjs', import.meta.url));
function fixture(t, constraint = '') {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-history-'));
  const file = join(dir, 'history.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE schema_version(id INTEGER PRIMARY KEY,version INTEGER); INSERT INTO schema_version VALUES(1,15);
    CREATE TABLE conflicts(id TEXT PRIMARY KEY,semantic_key,contenders,winner_id,status,note,created_at,resolved_at);
    CREATE TABLE candidates(id TEXT PRIMARY KEY,level,project,content,semantic_key,verdict,risk,reason,merged_into,created_at,decided_at,decided_by,patch ${constraint});
    CREATE TABLE links(src,dst,kind); CREATE TABLE audit_log(id INTEGER PRIMARY KEY);
    CREATE TABLE undo_log(id INTEGER PRIMARY KEY, payload TEXT, undone INTEGER);
    INSERT INTO undo_log VALUES(1,'PRIVATE_UNDO',0);`);
  for (const table of ['soul','user','project','lesson','topic','fact','rules']) {
    db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,project,section,content,status,semantic_key,created_at,updated_at)`);
  }
  for (const n of [1,2,3]) {
    const old = { id: `m${n}`, content: 'PRIVATE_OLD', level: 'fact', createdAt: 1 };
    const incoming = { id: `p${n}`, content: 'PRIVATE_NEW', level: 'fact', createdAt: 2 };
    db.prepare("INSERT INTO fact VALUES(?,'A',NULL,?,'active',?,1,1)").run(old.id, old.content, `PRIVATE_KEY${n}`);
    db.prepare("INSERT INTO candidates VALUES(?,'fact','B',?,?,'frozen','L2','semantic-key-conflict',NULL,2,NULL,NULL,NULL)").run(incoming.id, incoming.content, `PRIVATE_KEY${n}`);
    db.prepare("INSERT INTO conflicts VALUES(?,?,?,NULL,'open',NULL,3,NULL)").run(`c${n}`, `PRIVATE_KEY${n}`, JSON.stringify([old,incoming]));
  }
  function run(status, ...args) {
    const r = spawnSync(process.execPath, [script, '--db', file, ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    assert.doesNotMatch(r.stdout + r.stderr, /PRIVATE/);
    assert.equal(r.status, status, r.stderr + r.stdout);
    return JSON.parse(status ? r.stderr : r.stdout);
  }
  const states = () => db.prepare('SELECT verdict FROM candidates ORDER BY id').all().map(r => r.verdict);
  return { db, dir, file, run, states };
}
const flags = token => ['--op', 'fix-1', '--approve', token];

test('default preview is read-only; ambiguous, missing, malformed and mixed-project evidence is report-only', t => {
  const { db, run, dir } = fixture(t);
  db.exec(`UPDATE candidates SET project=' a ' WHERE id='p1'; UPDATE fact SET updated_at=4 WHERE id='m2';
    UPDATE conflicts SET contenders='PRIVATE_BAD_JSON' WHERE id='c3';
    INSERT INTO topic VALUES('s','B','consolidated','PRIVATE_SUMMARY','active',NULL,1,1);
    INSERT INTO links VALUES('s','m1','merged'),('s','missing','merged');`);
  const files = readdirSync(dir), v = db.prepare('PRAGMA data_version').get().data_version;
  const p = run(0);
  assert.equal(p.eligible, 0);
  for (const reason of ['same-or-unknown-project','missing-or-changed-evidence','ambiguous-conflict','no-verifiable-open-conflict','cross-project-summary','member-not-archived','missing-or-ambiguous-member']) {
    assert.ok(p.findings.some(f => f.reason === reason && !f.reversible), reason);
  }
  run(1, 'apply', ...flags(p.approval));
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, v);
});

test('WAL backup, batched apply, replay, drift guard and reverse rollback', t => {
  const { db, run, states } = fixture(t);
  db.exec('UPDATE schema_version SET version=16');
  const p = run(0), args = flags(p.approval);
  assert.equal(p.eligible, 3);
  const result = run(0, 'apply', ...args, '--batch', '1');
  assert.equal(result.done, 3);
  assert.deepEqual(states(), ['pending','pending','pending']);
  assert.equal(db.prepare("SELECT count(*) n FROM conflicts WHERE status='resolved' AND winner_id IS NULL").get().n, 3);
  assert.equal(db.prepare("SELECT count(*) n FROM fact WHERE status='active'").get().n, 3);
  assert.equal(createHash('sha256').update(readFileSync(result.snapshot.path)).digest('hex'), result.snapshot.sha256);
  const copy = new DatabaseSync(result.snapshot.path, { readOnly: true });
  try { assert.equal(copy.prepare("SELECT count(*) n FROM candidates WHERE verdict='frozen'").get().n, 3); } finally { copy.close(); }
  assert.deepEqual(run(0, 'apply', ...args), result);
  run(1, 'apply', ...flags('a'.repeat(64)));
  db.exec("UPDATE candidates SET verdict='accepted' WHERE id='p1'");
  assert.equal(run(1, 'rollback', ...args).error, 'database-drift');
  db.exec("UPDATE candidates SET verdict='pending' WHERE id='p1'");
  const back = run(0, 'rollback', ...args);
  assert.equal(back.rolledBack, true);
  assert.deepEqual(run(0, 'rollback', ...args), back);
  assert.deepEqual(run(0, 'apply', ...args), back);
  assert.deepEqual(states(), ['frozen','frozen','frozen']);
  assert.equal(run(0).approval, p.approval);
});

test('failed second batch does not partially commit; earlier batch is reversible', t => {
  const { run, states, db } = fixture(t, ", CHECK(id!='p3' OR verdict!='pending')");
  const args = flags(run(0).approval);
  run(1, 'apply', ...args, '--batch', '2');
  assert.deepEqual(states(), ['pending','pending','frozen']);
  assert.equal(db.prepare("SELECT status FROM conflicts WHERE id='c3'").get().status, 'open');
  run(0, 'rollback', ...args);
  assert.deepEqual(states(), ['frozen','frozen','frozen']);
});

test('target key, shared references and unreadable references prevent repair', t => {
  const { run, db } = fixture(t);
  db.exec(`INSERT INTO fact VALUES('other','B',NULL,'PRIVATE','archived','PRIVATE_KEY1',1,1);
    INSERT INTO conflicts SELECT 'duplicate',semantic_key,contenders,NULL,'open',NULL,3,NULL FROM conflicts WHERE id='c2'`);
  assert.equal(run(0).eligible, 1);
  db.exec("UPDATE conflicts SET contenders='bad' WHERE id='duplicate'");
  assert.equal(run(0).eligible, 0);
});

test('undo ledger drift invalidates approval and blocks rollback', t => {
  const { db, run, states } = fixture(t);
  const args = flags(run(0).approval);
  db.exec('UPDATE undo_log SET undone=1');
  assert.equal(run(1, 'apply', ...args).error, 'stale-or-empty-preview');
  assert.deepEqual(states(), ['frozen','frozen','frozen']);
  db.exec('UPDATE undo_log SET undone=0');
  run(0, 'apply', ...args);
  db.exec("UPDATE undo_log SET payload='PRIVATE_CHANGED'");
  assert.equal(run(1, 'rollback', ...args).error, 'database-drift');
  assert.deepEqual(states(), ['pending','pending','pending']);
});

test('rollback commits newest batch first and resumes without replaying it', t => {
  const { db, run, states } = fixture(t);
  const args = flags(run(0).approval);
  run(0, 'apply', ...args, '--batch', '1');
  // Interrupt the second reverse batch, without changing any evidence rows.
  db.exec("CREATE UNIQUE INDEX pause_reverse ON candidates(verdict) WHERE verdict='frozen' AND id IN ('p2','p3')");
  run(1, 'rollback', ...args);
  assert.deepEqual(states(), ['pending','pending','frozen']);
  assert.deepEqual(db.prepare('SELECT status FROM conflicts ORDER BY id').all().map(r => r.status), ['resolved','resolved','open']);
  assert.equal(run(1, 'apply', ...args).error, 'rollback-in-progress');
  db.exec('DROP INDEX pause_reverse');
  const back = run(0, 'rollback', ...args);
  assert.equal(back.rolledBack, true);
  assert.deepEqual(states(), ['frozen','frozen','frozen']);
  assert.deepEqual(run(0, 'rollback', ...args), back);
});

test('backup corruption blocks rollback without modifying candidates', t => {
  const { run, states } = fixture(t);
  const args = flags(run(0).approval);
  appendFileSync(run(0, 'apply', ...args).snapshot.path, 'damage');
  assert.equal(run(1, 'rollback', ...args).error, 'backup-mismatch');
  assert.deepEqual(states(), ['pending','pending','pending']);
});

test('explicit approval bound to file, private evidence, schema and options', t => {
  const { run, db, dir } = fixture(t);
  const p = run(0);
  fixture(t).run(1, 'apply', ...flags(p.approval));
  run(1, 'apply', '--op', 'fix-1');
  run(1, 'apply', ...flags(p.approval), '--batch', '0');
  db.exec("UPDATE candidates SET content='PRIVATE_CHANGED' WHERE id='p1'");
  run(1, 'apply', ...flags(p.approval));
  db.exec('UPDATE schema_version SET version=17');
  assert.equal(run(0).schema, 17);
  db.exec('UPDATE schema_version SET version=999');
  assert.equal(run(1).error, 'unsupported-schema');
  run(1, 'apply', ...flags(p.approval));
  assert.ok(!readdirSync(dir).some(f => f.includes('.history-')));
});
