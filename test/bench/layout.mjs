// node test/bench/layout.mjs [--quick]  (offline; no database/path arguments)
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Bundled into a private scratch directory. No production module is patched.
async function worker() {
  const [mode, name, n, count, seedArg] = process.argv.slice(2);
  assert.match(name, /^db-\w{6}$/);
  const dataDir = join(dirname(fileURLToPath(import.meta.url)), name);
  const size = Number(n), samples = Number(count), seed = Number(seedArg);
  const levels = Object.keys(LAYER_TABLES), columns = LAYER_COLUMNS.map(([c]) => c);
  const now = Date.UTC(2026, 11, 28, 12);
  Date.now = () => now;
  globalThis.fetch = () => { throw Error('offline'); };
  const union = levels.map(l => `SELECT '${l}' AS level,* FROM ${l}`).join(' UNION ALL ');
  const hash = () => createHash('sha256');
  const rss = () => process.resourceUsage().maxRSS / 1024;
  const clock = () => performance.now();
  let peak = 0;
  function disk() {
    const bytes = ['', '-wal', '-shm', '-journal'].reduce((sum, suffix) =>
      sum + (statSync(join(dataDir, DB_FILE + suffix), { throwIfNoEntry: false })?.size ?? 0), 0);
    peak = Math.max(peak, bytes);
    return bytes;
  }
  function fixture(i) {
    const key = `ticket${i}`, group = `cluster${(i + seed) % 97}`;
    return { key, group, content: `${group} resolved ${key} result${i}` };
  }
  function populate(env) {
    const { db } = env;
    db.exec('BEGIN');
    const inserts = levels.map(l => db.prepare(`INSERT INTO ${l}
      (id, content, keywords, hash, status, project, section, semantic_key, valid_from, valid_to,
       due_at, created_at, updated_at, source, evidence, search_terms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'test', '[]', ?)`));
    let active = 0;
    for (let i = 0; i < size; i++) {
      const { key, group, content } = fixture(i);
      const status = i && i % 23 === 0 ? 'archived' : i && i % 37 === 0 ? 'stale' : 'active';
      if (status === 'active') active++;
      // Cover every level, with a long tail of searchable facts.
      const level = i < 70 ? i % 7 : 3;
      inserts[level].run(`m${i}`, content, JSON.stringify([key, group]), contentHash(content), status,
        i % 13 ? null : 'alpha', i % 17 ? null : 'ops', `key${i}`, now - size + i,
        i % 19 ? null : now + 3600000, i % 11 ? null : now + 7200000, now - size + i, now - size + i,
        JSON.stringify([`alias${i}`]));
    }
    assert.equal(rebuildMemoryFTS(env), active);
    for (const userName of ['阿青', '阿青,小青']) assert(updatePersona(env, { enabled: true, userName }, 'test').ok);
    for (const content of ['revision one', 'revision two']) assert(reviseMemory(env, 'm3', { content }, 'test').ok);
    db.exec(`INSERT INTO links(src,dst,kind) VALUES ('m1','m3','co-recall'),('m3','m4','co-session');
      INSERT INTO memory_embeddings(memory_id,level,embedding,dimensions,created_at) VALUES ('m3','fact',X'0000803F00000000',2,${now});
      INSERT INTO embedding_jobs(id,memory_id,level,content,created_at) SELECT 'job','m1','user',content,${now} FROM user WHERE id='m1';
      COMMIT`);
  }
  function snapshot(db) {
    const one = sql => db.prepare(sql).get();
    const duplicate = one(`SELECT id,group_concat(level) levels FROM (${union}) GROUP BY id HAVING count(*)>1 LIMIT 1`);
    if (duplicate) throw Error(`Cross-layer duplicate: ${JSON.stringify(duplicate)}`);
    const digest = sql => {
      const h = hash(); let rows = 0;
      for (const row of db.prepare(sql).iterate()) { h.update(JSON.stringify(row)); rows++; }
      assert(rows > 0, sql);
      return { rows, sha256: h.digest('hex') };
    };
    const result = { entries: digest(`SELECT * FROM (${union}) ORDER BY level,id`),
      states: db.prepare(`SELECT level,status,count(*) n FROM (${union}) GROUP BY level,status ORDER BY level,status`).all(),
      fts: digest('SELECT rowid,* FROM memory_fts ORDER BY rowid') };
    assert.equal(result.entries.rows, size);
    for (const table of ['schema_version','persona','persona_history','audit_log','links','memory_embeddings','embedding_jobs']) {
      result[table] = digest(`SELECT * FROM ${table} ORDER BY rowid`);
    }
    assert.equal(result.persona_history.rows, 2);
    assert.equal(one('SELECT user_name FROM persona').user_name, '阿青,小青');
    const revisions = db.prepare("SELECT before,after FROM audit_log WHERE target='m3' AND action='memory.revise' ORDER BY id").all();
    assert.equal(revisions.length, 2);
    assert.equal(revisions[0].after, revisions[1].before);
    assert.equal(JSON.parse(revisions[1].after).content, one("SELECT content FROM fact WHERE id='m3'").content);
    assert.equal(one('PRAGMA integrity_check').integrity_check, 'ok');
    db.exec("INSERT INTO memory_fts(memory_fts) VALUES('integrity-check')");
    assert.equal(one("SELECT id FROM memory_fts WHERE memory_fts MATCH 'ticket101'").id, 'm101');
    assert.equal(result.fts.rows, result.states.reduce((s,r) => s + (r.status === 'active' ? r.n : 0), 0));
    assert.equal(one('SELECT count(distinct id) n FROM memory_fts').n, result.fts.rows);
    for (const [source, condition] of [ ['memory_fts',"m.id=r.id AND m.level=r.level AND m.status='active'"],
      ['links','m.id=r.src'],['links','m.id=r.dst'],['memory_embeddings','m.id=r.memory_id AND m.level=r.level'],
      ['embedding_jobs','m.id=r.memory_id AND m.level=r.level'] ]) {
      assert(!one(`SELECT 1 FROM ${source} r LEFT JOIN (${union}) m ON ${condition} WHERE m.id IS NULL LIMIT 1`), source);
    }
    return result;
  }
  if (mode === 'seed') {
    const env = openWeaveDb(dataDir);
    try {
      ensureSchema(env); populate(env);
      console.log(JSON.stringify(snapshot(env.db)));
    } finally { env.close(); }
    return;
  }
  function migrate(db) {
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='fact' AND sql IS NOT NULL").all();
    const triggers = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='fact' AND name LIKE 'mw_delta_%'").all();
    assert.equal(triggers.length, 3);
    db.exec(`BEGIN IMMEDIATE; CREATE TABLE unified(level TEXT NOT NULL CHECK(level IN (${levels.map(l => `'${l}'`)})),
      ${LAYER_COLUMNS.map(([,ddl]) => ddl)}); INSERT INTO unified ${union}`);
    disk();
    for (const { sql } of indexes) db.exec(sql.replace('_fact_', '_unified_').replace(/ ON fact\s*\(/i, ' ON unified(level,'));
    disk();
    // Keep the real per-turn delta cursor on the physical table, not the views.
    for (const { sql } of triggers) db.exec(sql.replace('_fact_', '_unified_').replace(' ON fact', ' ON unified')
      .replace("'fact'", sql.includes('AFTER DELETE') ? 'OLD.level' : 'NEW.level'));
    for (const l of levels) {
      const where = `level='${l}' AND id=OLD.id`;
      db.exec(`DROP TABLE ${l}; CREATE VIEW ${l} AS SELECT ${columns} FROM unified WHERE level='${l}';
        CREATE TRIGGER put_${l} INSTEAD OF INSERT ON ${l} BEGIN
          INSERT INTO unified VALUES('${l}',${columns.map(c => `NEW.${c}`)}); END;
        CREATE TRIGGER edit_${l} INSTEAD OF UPDATE ON ${l} BEGIN
          UPDATE unified SET ${columns.map(c => `${c}=NEW.${c}`)} WHERE ${where}; END;
        CREATE TRIGGER remove_${l} INSTEAD OF DELETE ON ${l} BEGIN DELETE FROM unified WHERE ${where}; END;`);
    }
    disk(); db.exec('COMMIT'); disk();
  }
  const handlers = new Map();
  try {
    await plugin.apply({ get: key => key === 'systemPrompt' ? { section: () => () => {} } : undefined,
      on: (event, fn) => { handlers.set(event, fn); return () => handlers.delete(event); },
      logger: { warn: msg => { if (/pre-step/.test(msg)) throw Error(msg); } } },
      { dataDir, embedding: { enabled: false } });
    const { env } = plugin.__runtime, { db } = env;
    assert(!env.readonly && env.dataDir === dataDir);
    turnBaseline(env);
    const initialBytes = disk(), start = clock();
    if (mode === 'unified') migrate(db);
    const migrationMs = mode === 'unified' ? clock() - start : 0, migrationPeakBytes = peak, migrationPeakRssMiB = rss();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const readyBytes = disk();
    const verified = snapshot(db);
    assert.equal(JSON.stringify(verified), readFileSync(join(dataDir, 'expected.json'), 'utf8'));
    const validationPeakRssMiB = rss();
    const rules = db.prepare(`SELECT type,count(*) n FROM sqlite_master WHERE tbl_name IN ('unified',${levels.map(l => `'${l}'`)})
      AND sql IS NOT NULL GROUP BY type ORDER BY type`).all();
    const step = handlers.get('agent/pre-step');
    assert(step);
    global.gc();
    const times = [[],[],[]], hits = [0,0,0], visible = hash();
    let state = seed;
    for (let sample = 0; sample < samples; sample++) {
      const agent = { id: 'local', session: { id: `layout-${sample}` } };
      let messages = [];
      clearDocTokenCache();
      for (let r = 0; r < 3; r++) {
        state = (Math.imul(1664525,state) + 1013904223) >>> 0;
        let i = 70 + state % (size - 80);
        while ([13,17,23,37].some(d => i % d === 0)) i++;
        const { key, group, content } = fixture(i);
        if (r === 2) messages = [{ role: 'user', source: { kind: 'compaction', form: 'summary' }, content: [{ type: 'text', text: 'Summary' }] }];
        messages.push({ role: 'user', content: [{ type: 'text', text: `${group} ${key}` }] });
        const before = messages.length, t = clock();
        const out = await step({ agent, messages, turn: r + 1, step: 1 }, () => ({ kind: 'enter', messages }));
        times[r].push(clock() - t);
        const added = out.messages.slice(before).filter(m => m.source?.kind === 'runtime-context');
        assert.equal(added.some(m => m.source.sections?.some(s => s.name === 'memweave:s2-snapshot')), r !== 1);
        const text = added.flatMap(m => m.content.map(c => c.text)).join('\n');
        visible.update(JSON.stringify(text));
        if (new RegExp(`\\b${content}\\b`).test(text)) hits[r]++;
        messages = out.messages;
      }
      disk();
    }
    const p95 = a => a.sort((a,b) => a-b)[Math.ceil(a.length * .95)-1];
    const injectionPeakRssMiB = rss();
    const rows = Array.from({ length: 70 }, (_, i) => ({ ...getMemory(env, 'm3'), id: `w${i}`, level: levels[i%7],
      semanticKey: `write${i}`, content: `writebench ${i}`, hash: contentHash(`writebench ${i}`) }));
    const t = clock();
    for (const row of rows) await env.withWrite(() => insertMemory(env, row));
    const writeMs = clock() - t;
    disk();
    const peakRssMiB = rss();
    assert.equal(db.prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'writebench'").get().n, rows.length);
    assert.equal(db.prepare("SELECT count(*) n FROM mw_delta WHERE id LIKE 'w%'").get().n, rows.length);
    const writes = hash();
    for (const row of rows) {
      const saved = getMemory(env, row.id);
      assert.equal(saved.level, row.level); assert.equal(saved.content, row.content);
      writes.update(JSON.stringify(saved));
    }
    console.log(JSON.stringify({ mode, migrationMs, initialBytes, migrationPeakBytes, readyBytes, peakBytes: peak,
      verified: true, validationPeakRssMiB, migrationPeakRssMiB, injectionPeakRssMiB, peakRssMiB, rules, p95Ms: p95(times.flat()), firstP95Ms: p95(times[0]),
      continuousP95Ms: p95(times[1]), replayP95Ms: p95(times[2]), hits, visible: visible.digest('hex'),
      writeMs, writesPerSec: rows.length * 1000 / writeMs, writes: writes.digest('hex') }));
  } finally { plugin.dispose(); }
}

const { values: { quick } } = parseArgs({ options: { quick: { type: 'boolean' } } });
const repo = fileURLToPath(new URL('../../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'weave-layout-'));
const report = { node: process.version, sqlite: process.versions.sqlite, cpu: cpus()[0].model, platform: process.platform,
  seed: 20261228, samples: quick ? 3 : 20, repeats: quick ? 1 : 3, results: [] };
try {
  const outfile = join(root, 'worker.mjs');
  await build({ stdin: { resolveDir: repo, contents: `
    import assert from 'node:assert/strict'; import { createHash } from 'node:crypto';
    import { statSync,readFileSync } from 'node:fs'; import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
    import plugin, { openWeaveDb, ensureSchema } from './src/host/index';
    import { DB_FILE } from './src/store/db'; import { LAYER_COLUMNS,LAYER_TABLES } from './src/store/schema';
    import { updatePersona,reviseMemory,getMemory,insertMemory,turnBaseline } from './src/store/dao';
    import { contentHash } from './src/core/hash'; import { rebuildMemoryFTS } from './src/store/fts';
    import { clearDocTokenCache } from './src/host/recall';
    await (${worker.toString()})();` }, outfile, platform: 'node', format: 'esm', bundle: true });
  for (const size of quick ? [1000] : [1000,10000,100000]) {
    const run = (mode, dir) => JSON.parse(execFileSync(process.execPath,
      ['--expose-gc', outfile, mode, dir.slice(-9), size, report.samples, report.seed].map(String),
      { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','inherit'], env: { SystemRoot: process.env.SystemRoot,
        HOME: dir, USERPROFILE: dir, DSH_HOME: dir, TEMP: dir, TMP: dir, TZ: 'UTC' } }));
    const source = mkdtempSync(join(root,'db-'));
    const result = { size, fixture: run('seed',source), runs: [] };
    for (let rep = 0; rep < report.repeats; rep++) {
      const pair = {};
      for (const mode of rep % 2 ? ['unified','seven'] : ['seven','unified']) {
        const dir = mkdtempSync(join(root,'db-'));
        copyFileSync(join(source,'memweave.db'), join(dir,'memweave.db'));
        writeFileSync(join(dir,'expected.json'),JSON.stringify(result.fixture));
        pair[mode] = run(mode,dir);
        rmSync(dir,{ recursive:true, maxRetries:3 });
      }
      result.runs.push(pair);
      console.log(size, rep+1, pair.seven.p95Ms, pair.unified.p95Ms, pair.seven.hits, pair.unified.hits);
    }
    result.sameVisibleText = result.runs.every(p => p.seven.visible === p.unified.visible);
    result.sameWrites = result.runs.every(p => p.seven.writes === p.unified.writes);
    result.medians = {};
    result.pause = [];
    for (const metric of ['p95Ms','firstP95Ms','continuousP95Ms','replayP95Ms','writeMs','writesPerSec','peakRssMiB','peakBytes','migrationMs']) {
      const median = mode => result.runs.map(p => p[mode][metric]).sort((a,b) => a-b)[Math.floor(report.repeats/2)];
      const seven = median('seven'), unified = median('unified');
      result.medians[metric] = { seven, unified, changePct: seven ? 100*(unified/seven-1) : null };
      if (seven && (metric.endsWith('Ms') || metric === 'peakRssMiB') && unified > seven*1.1) result.pause.push(metric);
    }
    for (const mode of ['seven','unified']) result[mode+'MaxRssMiB'] = Math.max(...result.runs.map(p => p[mode].peakRssMiB));
    report.results.push(result);
    console.log(result.medians, result.pause, result.sameVisibleText, result.sameWrites);
  }
  report.method = [
    'node test/bench/layout.mjs' + (quick ? ' --quick' : ''),
    'Fixed UTC 2026-12-28, plugin defaults except embedding off. Independent child processes, same closed synthetic SQLite seed per size. Cross-level duplicate check before copies.',
    'verified = all columns by level/id + states, FTS rowids/payload/integrity/MATCH, persona aliases/history, two chained revision audits, schema version, links, synthetic vector/job payloads and references match seed before workload.',
    'agent/pre-step first, continuous, compaction replay (hits in this order); nearest-rank P95 across all turns and per phase. 70 individual withWrite + insertMemory including FTS; not end-to-end governance.',
    'RSS cumulative process high water including migration and verification. Disk sampled DB+WAL+SHM+journal per copy, excluding source, sort temporaries, logs; lower bound. Migration includes copy into unified, indexes, views, triggers, commit; excludes checkpoint/validation.',
    'rules count explicit SQLite objects, not independent business rules. Shared DDL already generated. Compatibility adds 7 views + 21 forwarding triggers. pause lists median latency/RSS regressions >10%; requires profiling before any switch.'
  ];
  report.notCovered = ['Independent fact version/source chain absent in tested schema; audit is not history',
    'Real embeddings, semantic retrieval, held-out quality, final answers, UI, concurrency, fault recovery, restart with new DDL, production traffic',
    'Native unified DAO, all view default/rowcount semantics, online migration, incremental catchup and reverse replay'];
  report.recommendation = 'Retain seven tables. No quality clearance. Scratch rollback discards copy; after live writes rollback needs verified reverse replay, not restoring an old snapshot.';
  mkdirSync(join(repo,'bench-results'),{ recursive:true });
  writeFileSync(join(repo,'bench-results',quick ? 'layout-quick.json' : 'layout.json'),JSON.stringify(report,null,2));
} finally { rmSync(root,{ recursive:true, force:true, maxRetries:3 }); }
