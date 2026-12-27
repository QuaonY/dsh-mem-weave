// Offline only. No host imports: opening a WeaveEnv would migrate the source.
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, realpathSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const layers = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(s);
const label = id => validId(id) ? id : `masked:${digest(id).slice(0, 16)}`;
class Refusal extends Error {}
function check(ok, code) { if (!ok) throw new Refusal(code); }
function open(file, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly });
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000');
  if (readOnly) db.exec('PRAGMA query_only=ON');
  return db;
}
function version(db) {
  const rows = db.prepare('SELECT id,version FROM schema_version').all();
  check(rows.length === 1 && rows[0].id === 1 && [15, 16, 17].includes(rows[0].version), 'unsupported-schema');
  return rows[0].version;
}
function verify(db) {
  check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
    !db.prepare('PRAGMA foreign_key_check').get(), 'integrity-failed');
}
// Include private evidence in the fingerprint, never in the report or journal.
function fingerprint(db) {
  const hash = createHash('sha256');
  for (const table of ['schema_version', ...layers, 'candidates', 'conflicts', 'links', 'audit_log', 'undo_log']) {
    hash.update(table);
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}
function contenders(row) {
  try {
    const a = JSON.parse(row.contenders);
    if (Array.isArray(a) && a.every(t => validId(t?.id))) return a;
  } catch { /* unverifiable */ }
  return [];
}
const scope = s => typeof s === 'string' ? s.trim().normalize('NFKC').toLowerCase() : '';
function plan(db, file) {
  const schema = version(db);
  const memory = db.prepare(layers.map(l => `SELECT '${l}' level,id,project,content,semantic_key,status,created_at,updated_at FROM ${l} WHERE id=?`).join(' UNION ALL '));
  const lookup = id => memory.all(...layers.map(() => id));
  const candidate = db.prepare('SELECT * FROM candidates WHERE id=?');
  const conflicts = db.prepare("SELECT * FROM conflicts WHERE status='open' ORDER BY id").all();
  const uses = new Map();
  let incomplete = false;
  for (const c of conflicts) {
    const items = contenders(c);
    if (!items.length) incomplete = true;
    for (const t of items) uses.set(t.id, (uses.get(t.id) ?? 0) + 1);
  }
  // Index once, rather than scanning the whole layer for every conflict.
  const occupied = new Set();
  const key = row => JSON.stringify([row.level, scope(row.project), scope(row.semantic_key)]);
  for (const level of layers) {
    for (const r of db.prepare(`SELECT project,semantic_key FROM ${level} WHERE semantic_key IS NOT NULL`).iterate()) {
      occupied.add(key({ ...r, level }));
    }
  }
  const findings = [], changes = [];
  const skip = (kind, id, ids, reason) => findings.push({ kind, id: label(id), ids: ids.map(label), reason, change: 'none', reversible: false });
  for (const c of conflicts) {
    const a = contenders(c), ids = a.map(t => t.id);
    const reject = reason => skip('conflict', c.id, ids, reason);
    if (a.length !== 2 || !validId(c.id) || c.winner_id !== null || c.resolved_at !== null || c.note !== null ||
        ids.some(id => uses.get(id) !== 1) || !scope(c.semantic_key)) { reject('ambiguous-conflict'); continue; }
    const [old, incoming] = a;
    const rows = lookup(old.id), m = rows[0], p = candidate.get(incoming.id);
    if (rows.length !== 1 || lookup(incoming.id).length || candidate.get(old.id) || !p || p.verdict !== 'frozen' ||
        p.reason !== 'semantic-key-conflict' || p.risk !== 'L2' || p.patch !== null || p.decided_at !== null ||
        p.decided_by !== null || p.merged_into !== null || m.status !== 'active' || m.level !== p.level ||
        m.level !== old.level || p.level !== incoming.level || m.semantic_key !== c.semantic_key || p.semantic_key !== c.semantic_key ||
        !scope(m.content) || !scope(p.content) || m.content !== old.content || p.content.trim() !== incoming.content ||
        ![m.created_at, m.updated_at, p.created_at, incoming.createdAt, c.created_at].every(n => Number.isSafeInteger(n) && n > 0) ||
        old.createdAt !== m.created_at || m.updated_at !== m.created_at || m.updated_at > p.created_at ||
        p.created_at > incoming.createdAt || incoming.createdAt > c.created_at) { reject('missing-or-changed-evidence'); continue; }
    if (!scope(m.project) || !scope(p.project) || scope(m.project) === scope(p.project)) { reject('same-or-unknown-project'); continue; }
    // Old candidates lack section. Any competing key in the target project is disqualifying.
    if (occupied.has(key(p))) { reject('target-key-occupied'); continue; }
    if (incomplete) { reject('unverified-open-references'); continue; }
    changes.push({ conflict: c.id, candidate: p.id });
    findings.push({ kind: 'conflict', id: c.id, ids, reason: 'matching-snapshots-distinct-projects-no-target-key',
      change: 'open->resolved (no winner); frozen->pending; memories unchanged', reversible: true });
  }
  for (const p of db.prepare("SELECT id FROM candidates WHERE verdict='frozen' ORDER BY id").iterate()) {
    if (!uses.has(p.id)) skip('candidate', p.id, [], 'no-verifiable-open-conflict');
  }
  const links = db.prepare("SELECT dst FROM links WHERE src=? AND kind='merged' ORDER BY dst");
  for (const s of db.prepare("SELECT id,project,content FROM topic WHERE section='consolidated' ORDER BY id").iterate()) {
    const ids = links.all(s.id).map(r => r.dst);
    const problems = new Set();
    const problem = reason => problems.add(reason);
    const count = /（(\d+) 条）：\n/.exec(s.content)?.[1];
    if (!ids.length || (count && Number(count) !== ids.length)) problem('missing-links-or-count-mismatch');
    if (count && ids.some(id => !s.content.includes(`\n- [${id}] `))) problem('truncated-or-mismatched-summary');
    for (const id of ids) {
      const rows = lookup(id);
      if (id === s.id || rows.length !== 1) problem('missing-or-ambiguous-member');
      else {
        if (rows[0].status !== 'archived') problem('member-not-archived');
        if ((rows[0].project ?? '').trim() !== (s.project ?? '').trim()) problem('cross-project-summary');
      }
    }
    for (const reason of problems) skip('summary', s.id, ids, reason);
  }
  const before = fingerprint(db);
  const reportHash = digest(findings);
  return { schema, findings, changes, before, reportHash, approval: digest(['history-v1', file, schema, before, reportHash, changes]) };
}

async function checksum(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
// Caller holds BEGIN IMMEDIATE. A separate reader includes committed WAL frames.
async function safeguard(file, before) {
  const dir = mkdtempSync(`${file}.history-`);
  const path = join(dir, 'snapshot.sqlite'), trial = join(dir, 'trial.sqlite');
  const source = open(file);
  try { await backup(source, path); } finally { source.close(); }
  const snapshot = open(path);
  try { await backup(snapshot, trial); } finally { snapshot.close(); }
  const restored = open(trial);
  try {
    verify(restored);
    version(restored);
    check(fingerprint(restored) === before, 'restore-mismatch');
  } finally {
    restored.close();
    for (const ext of ['', '-wal', '-shm']) rmSync(trial + ext, { force: true });
  }
  return { path, sha256: await checksum(path) };
}
function transition(db, pair, ts, undo) {
  const conflict = undo
    ? "UPDATE conflicts SET status='open',resolved_at=NULL WHERE id=? AND status='resolved' AND resolved_at=? AND winner_id IS NULL"
    : "UPDATE conflicts SET status='resolved',resolved_at=? WHERE id=? AND status='open' AND resolved_at IS NULL AND winner_id IS NULL";
  const args = undo ? [pair.conflict, ts] : [ts, pair.conflict];
  check(db.prepare(conflict).run(...args).changes === 1, 'conflict-drift');
  const states = undo ? ['frozen', 'pending'] : ['pending', 'frozen'];
  check(db.prepare('UPDATE candidates SET verdict=? WHERE id=? AND verdict=?').run(states[0], pair.candidate, states[1]).changes === 1, 'candidate-drift');
  const after = db.prepare(`SELECT c.status,c.resolved_at,c.winner_id,p.verdict FROM conflicts c,candidates p
    WHERE c.id=? AND p.id=?`).get(pair.conflict, pair.candidate);
  check(after?.status === (undo ? 'open' : 'resolved') && after.resolved_at === (undo ? null : ts) &&
    after.winner_id === null && after.verdict === states[0], 'postcondition-failed');
}

async function execute(file, action, op, approval, size) {
  const db = open(file, action === 'preview');
  try {
    if (action === 'preview') {
      db.exec('BEGIN');
      const { schema, findings, approval, changes } = plan(db, file);
      return { schema, findings, eligible: changes.length, approval };
    }
    const undo = action === 'rollback';
    let first = true;
    for (;;) {
      db.exec('BEGIN IMMEDIATE');
      const schema = version(db);
      check(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND lower(tbl_name) IN ('conflicts','candidates','history_repair_v1')").get(), 'unexpected-trigger');
      const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_repair_v1'").get();
      const row = exists && db.prepare('SELECT state FROM history_repair_v1 WHERE op=?').get(op);
      let state;
      if (!row) {
        check(!undo, 'unknown-operation');
        const p = plan(db, file);
        check(approval === p.approval && p.changes.length, 'stale-or-empty-preview');
        const snapshot = await safeguard(file, p.before);
        state = { approval, schema, snapshot, reportHash: p.reportHash, changes: p.changes, initial: p.before, current: p.before, done: 0, batches: [] };
        db.exec('CREATE TABLE IF NOT EXISTS history_repair_v1(op TEXT PRIMARY KEY,state TEXT NOT NULL)');
      } else {
        state = JSON.parse(row.state);
        check(state.approval === approval && schema === state.schema && state.approval === digest(['history-v1', file, schema, state.initial, state.reportHash, state.changes]), 'operation-mismatch');
        check(state.current === fingerprint(db), 'database-drift');
        if (first) {
          for (const saved of [state.snapshot, state.reverse].filter(Boolean)) {
            check(saved.path.startsWith(`${file}.history-`) && realpathSync(saved.path) === saved.path &&
              await checksum(saved.path) === saved.sha256, 'backup-mismatch');
          }
        }
      }
      first = false;
      const result = () => ({ op, schema, done: state.done, total: state.changes.length, rolledBack: !!state.reverse && !state.done,
        snapshot: state.snapshot, rollbackSnapshot: state.reverse });
      if (state.reverse && !state.done || !undo && state.done === state.changes.length && !state.reverse) return result();
      check(undo || !state.reverse, 'rollback-in-progress');
      if (undo && !state.reverse) state.reverse = await safeguard(file, state.current);
      const batch = undo ? state.batches.pop() : { start: state.done, end: Math.min(state.done + size, state.changes.length), ts: Date.now(), before: state.current };
      const pairs = state.changes.slice(batch.start, batch.end);
      for (const pair of undo ? pairs.reverse() : pairs) transition(db, pair, batch.ts, undo);
      state.current = fingerprint(db);
      if (undo) check(state.current === batch.before, 'rollback-mismatch');
      else state.batches.push(batch);
      state.done = undo ? batch.start : batch.end;
      db.prepare('INSERT INTO history_repair_v1 VALUES(?,?) ON CONFLICT(op) DO UPDATE SET state=excluded.state').run(op, JSON.stringify(state));
      const complete = undo ? !state.done : state.done === state.changes.length;
      if (complete) verify(db);
      db.exec('COMMIT');
      if (complete) return result();
    }
  } finally { db.close(); } // SQLite rolls back any unfinished batch.
}

try {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    db: { type: 'string' }, op: { type: 'string' }, approve: { type: 'string' }, batch: { type: 'string' },
  } });
  const action = positionals[0] ?? 'preview';
  check(positionals.length <= 1 && ['preview', 'apply', 'rollback'].includes(action) && v.db, 'usage');
  const size = Number(v.batch ?? 25);
  check(action === 'preview' ? Object.keys(v).length === 1 : validId(v.op) && /^[a-f0-9]{64}$/.test(v.approve) &&
    Number.isInteger(size) && size > 0 && size <= 500 && !(action === 'rollback' && v.batch), 'invalid-options');
  const file = realpathSync(v.db);
  check(statSync(file).isFile(), 'not-file');
  console.log(JSON.stringify(await execute(file, action, v.op, v.approve, size)));
} catch (e) {
  console.error(JSON.stringify({ error: e instanceof Refusal ? e.message : 'operation-failed' }));
  process.exitCode = 1;
}
