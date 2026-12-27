import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import plugin, { openService } from '../src/host/index';
import { DB_FILE } from '../src/store/db';
import { insertCandidate, insertConflict } from '../src/store/dao';

const { backup } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const script = fileURLToPath(new URL('../scripts/history-repair.mjs', import.meta.url));
it('runs the standalone history repair suite in the standard Vitest gate', () => {
  execFileSync(process.execPath, ['--test', fileURLToPath(new URL('./history-repair.node.mjs', import.meta.url))], { encoding: 'utf8' });
}, 60000);

type Message = { content: { text: string }[]; source?: { sections: { name: string; text: string }[] } };
type Hook = (event: unknown, next: () => unknown) => Promise<{ messages: Message[] }>;

it('legacy cross-project freeze: FTS, recall, host snapshot and existing undo survive apply and reverse rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-history-'));
  const { env, service } = openService(dir);
  const file = join(dir, DB_FILE);
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, '--db', file, ...args], { encoding: 'utf8' }));
  try {
    expect(env.dataDir).toBe(dir);
    const seeds = [
      ['orioncache', '缓存采用蓝色节点', 'A'],
      ['solarbuild', '发布使用本地流水线', 'A'],
      ['lunarstore', '归档保留七天', 'B'], // genuine same-project conflict
    ].map(([term, text, project], i) => ({ term, content: `${term} ${text}`, project, id: '', candidate: `p${i}`, conflict: `c${i}` }));
    for (const s of seeds) {
      const semanticKey = `legacy.${s.term}`;
      const saved = await service.remember({ level: 'fact', project: s.project, content: s.content, semanticKey, tier: 'core' }, 'human');
      expect(saved.verdict).toBe('accepted');
      s.id = saved.id!;
      const old = service.getMemory(s.id)!;
      const createdAt = Date.now(), content = `unapproved ${s.term}`;
      // Reproduce the historic writer's payload without depending on today's conflict policy.
      insertCandidate(env, { id: s.candidate, level: 'fact', project: 'B', semanticKey, content, keywords: [],
        importance: 3, evidence: [], tier: 'hot', verdict: 'frozen', risk: 'L2', reason: 'semantic-key-conflict',
        mergedInto: null, createdAt, decidedAt: null, decidedBy: null });
      insertConflict(env, { id: s.conflict, semanticKey, contenders: [
        { id: old.id, level: old.level, content: old.content, createdAt: old.createdAt },
        { id: s.candidate, level: 'fact', content, createdAt },
      ], winnerId: null, status: 'open', note: null, createdAt, resolvedAt: null });
    }
    const undo = service.undoList().find(r => r.action === 'memory.write' && r.target === seeds[0].id)!;
    expect(undo.undone).toBe(false);
    const ledger = () => env.db.prepare('SELECT * FROM undo_log ORDER BY rowid').all();
    const original = ledger();
    async function verify(stage: string, repaired: boolean) {
      expect(ledger()).toEqual(original);
      expect(env.db.prepare('SELECT count(*) n FROM fact').get()?.n).toBe(3);
      expect(env.db.prepare("SELECT id FROM memory_fts WHERE memory_fts MATCH 'unapproved'").all()).toEqual([]);
      for (const s of seeds) {
        const visible = repaired && s.project === 'A';
        expect(env.db.prepare('SELECT id FROM memory_fts WHERE memory_fts MATCH ?').all(s.term)).toEqual([{ id: s.id }]);
        expect(env.db.prepare('SELECT verdict,decided_at,decided_by,merged_into FROM candidates WHERE id=?').get(s.candidate))
          .toEqual({ verdict: visible ? 'pending' : 'frozen', decided_at: null, decided_by: null, merged_into: null });
        expect(env.db.prepare('SELECT status,winner_id FROM conflicts WHERE id=?').get(s.conflict))
          .toEqual({ status: visible ? 'resolved' : 'open', winner_id: null });
      }
      // Run real hooks and destructive undo only on a fresh copy, never mutate the repair baseline.
      const copy = join(dir, stage);
      mkdirSync(copy);
      await backup(env.db, join(copy, DB_FILE));
      const hooks = new Map<string, Hook>();
      try {
        plugin.apply({ get: () => undefined, on(name: string, hook: Hook) { hooks.set(name, hook); return () => hooks.delete(name); } }, { dataDir: copy });
        const rt = plugin.runtime()!;
        expect(rt.env.dataDir).toBe(copy);
        const inject = async (project: string, id: string) => {
          const messages = [{ role: 'user', content: [{ type: 'text', text: '你好' }] }];
          const out = await hooks.get('agent/pre-step')!({ agent: { session: { id, project } }, messages, turn: 1, step: 1 }, () => ({ kind: 'enter', messages }));
          expect(JSON.stringify(out.messages)).not.toContain('unapproved');
          return out.messages.flatMap(m => m.source?.sections ?? []).filter(s => s.name === 'memweave:s2-snapshot').map(s => s.text).join('\n');
        };
        const snapshot = await inject('A', 'alpha');
        const other = await inject('B', 'beta');
        for (const s of seeds) {
          const visible = repaired && s.project === 'A';
          const hits = rt.service.recall(s.term, { project: 'A' });
          expect(hits.some(h => h.id === s.id)).toBe(visible);
          if (visible) expect(hits[0].id).toBe(s.id);
          expect(rt.service.recall(s.term, { project: 'B' })).toEqual([]);
          expect(snapshot.includes(s.content)).toBe(visible);
          expect(other).not.toContain(s.content);
        }
        expect(rt.service.recall('unapproved').some(h => h.entry.content.includes('unapproved'))).toBe(false);
        expect((await rt.service.undo(undo.id, 'human')).ok).toBe(true);
        expect(rt.service.getMemory(seeds[0].id)?.status).toBe('archived');
        expect(await inject('A', 'after-undo')).not.toContain(seeds[0].content);
        expect((await rt.service.undo(undo.id, 'human')).ok).toBe(false);
      } finally { plugin.dispose(); }
    }
    const preview = run();
    expect(preview.eligible).toBe(2);
    const flags = ['--op', 'synthetic', '--approve', preview.approval];
    await verify('before', false);
    const applied = run('apply', ...flags, '--batch', '1');
    expect(applied.done).toBe(2);
    expect(run('apply', ...flags)).toEqual(applied);
    expect(run().eligible).toBe(0);
    await verify('applied', true);
    const back = run('rollback', ...flags);
    expect(back.rolledBack).toBe(true);
    expect(run('rollback', ...flags)).toEqual(back);
    expect(run()).toEqual(preview);
    await verify('restored', false);
  } finally {
    service.stopMirror(false);
    env.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
