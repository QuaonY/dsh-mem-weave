import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWeaveDb } from '../../src/store/db';
import { ensureSchema } from '../../src/store/migrate';
import { rebuildMemoryFTS } from '../../src/store/fts';
import { clearDocTokenCache, recallEntries } from '../../src/host/recall';

const [, , mode, dir, ...args] = process.argv;
const [size, seed, samples, rounds] = args.map(Number);
const now = Date.UTC(2026, 0, 1);
// Only accept a sibling scratch directory created by scale.mjs.
if (!/^db-\w{6}$/.test(dir) || !['seed', 'measure', 'host'].includes(mode)) throw new Error('Run scale.mjs');
const dataDir = join(dirname(fileURLToPath(import.meta.url)), dir);

function fixture(i: number) {
  const group = `cluster${i % 100}`;
  const ticket = `ticket${Math.floor(i / 100)}`;
  const topic = ['backup', 'deploy', 'storage', 'release'][(Math.imul(i, 31) + seed) % 4];
  return { id: `fact-${i}`, group, ticket, topic };
}

async function populate() {
  const env = openWeaveDb(dataDir);
  try {
    ensureSchema(env);
    await env.withWrite(() => {
      // Empty fixture DB: avoid per-row FTS delete scans; build the real index once.
      const insert = env.db.prepare(`INSERT INTO fact
        (id, content, keywords, valid_from, created_at, updated_at, source, evidence)
        VALUES (?, ?, ?, ?, ?, ?, 'test', '[]')`);
      // Reserve one row for S2 so both processes see exactly size active memories.
      env.db.prepare(`INSERT INTO user
        (id, content, keywords, valid_from, created_at, updated_at, source, evidence)
        VALUES ('scale-anchor', '偏好简明回答', '[]', ?, ?, ?, 'test', '[]')`).run(now, now, now);
      for (let i = 0; i < size - 1; i++) {
        const { id, group, ticket, topic } = fixture(i);
        insert.run(id, `${group} ${topic} resolved ${ticket}`, JSON.stringify([group, ticket]), now, now, now);
      }
      if (rebuildMemoryFTS(env) !== size) throw new Error('Incomplete synthetic FTS index');
    });
  } finally { env.close(); }
}

function series() {
  const times: number[] = [];
  let hits = 0, reciprocal = 0;
  return {
    record(ms: number, rank: number) {
      times.push(ms);
      if (rank > 0) { hits++; reciprocal += 1 / rank; }
    },
    summary() {
      times.sort((a, b) => a - b);
      return { p95: times[Math.ceil(times.length * 0.95) - 1], recall: hits / times.length, mrr: reciprocal / times.length };
    },
  };
}

function measure() {
  const first = series(), continuous = series();
  let state = seed;
  let baselineRssMiB = 0, baselineHeapMiB = 0;
  for (let sample = 0; sample < samples; sample++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const target = fixture(Math.floor(state / 2 ** 32 * (size - 1)));
    clearDocTokenCache();
    const env = openWeaveDb(dataDir, { readonly: true });
    try {
      if (!sample) {
        global.gc?.();
        const memory = process.memoryUsage();
        baselineRssMiB = memory.rss / 2 ** 20;
        baselineHeapMiB = memory.heapUsed / 2 ** 20;
      }
      for (let round = 0; round <= rounds; round++) {
        // Pair the same workload across cold/warm rounds, including some broad topic queries.
        const query = sample % 2 ? `${target.ticket} ${target.topic} ${target.group}` : `${target.group} ${target.ticket}`;
        const start = performance.now();
        const hits = recallEntries(env, query, { limit: 5, now });
        const elapsed = performance.now() - start;
        const rank = hits.slice(0, 5).findIndex(hit => hit.entry.id === target.id) + 1;
        (round ? continuous : first).record(elapsed, rank);
      }
    } finally { env.close(); }
  }
  const a = first.summary(), b = continuous.summary();
  console.log(JSON.stringify({ size, firstP95Ms: a.p95, continuousP95Ms: b.p95, baselineRssMiB, baselineHeapMiB,
    firstRecallAt5: a.recall, continuousRecallAt5: b.recall, firstMrrAt5: a.mrr, continuousMrrAt5: b.mrr }));
}

type Message = {
  role: string; content: { type: string; text: string }[];
  source?: { kind: string; form?: string; sections?: { name: string }[] };
};
type Decision = { kind: string; messages: Message[] };
type Step = (payload: unknown, next: () => Decision) => Promise<Decision>;

async function measureHost() {
  const { default: plugin } = await import('../../src/host/index');
  const handlers = new Map<string, Step>();
  const first = series(), continuous = series(), compact = series();
  let state = seed;
  try {
    await plugin.apply({
      get: (name: string) => name === 'systemPrompt' ? { section: () => () => undefined } : undefined,
      logger: { warn: (message: string) => { if (message.includes('pre-step')) console.error(message); } },
      on(event: string, handler: Step) {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
    }, { dataDir, embedding: { enabled: false } });
    const step = handlers.get('agent/pre-step');
    if (!step) throw new Error('Missing agent/pre-step handler');
    global.gc?.();
    const memory = process.memoryUsage();
    for (let sample = 0; sample < samples; sample++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const index = Math.floor(state / 2 ** 32 * (size - 1));
      const agent = { id: 'local', session: { id: `scale-${sample}` } };
      let messages: Message[] = [];
      clearDocTokenCache();
      for (let round = 0; round <= rounds + 1; round++) {
        const replay = round > rounds;
        if (replay) messages = [{ role: 'user', source: { kind: 'compaction', form: 'summary' },
          content: [{ type: 'text', text: 'Earlier conversation summary' }] }];
        // Rotate targets so a stale response cannot pass the following turn.
        const { group, topic, ticket } = fixture((index + round * 101) % (size - 1));
        const query = sample % 2 ? `${ticket} ${topic} ${group}` : `${group} ${ticket}`;
        messages.push({ role: 'user', content: [{ type: 'text', text: query }] });
        const count = messages.length;
        const start = performance.now();
        const out = await step({ agent, messages, turn: round + 1, step: 1 }, () => ({ kind: 'enter', messages }));
        const elapsed = performance.now() - start;
        const added = out.messages.slice(count).filter(m => m.source?.kind === 'runtime-context');
        const snapshot = added.some(m => m.source?.sections?.some(s => s.name === 'memweave:s2-snapshot'));
        if (snapshot !== (!round || replay)) throw new Error(`Unexpected S2 at sample ${sample}, round ${round}`);
        // Match the complete fact in visible text, not query tokens, candidate IDs or previous context.
        const expected = new RegExp(`\\b${group} ${topic} resolved ${ticket}\\b`);
        const hit = added.some(m => m.content.some(c => c.type === 'text' && expected.test(c.text)));
        (replay ? compact : round ? continuous : first).record(elapsed, Number(hit));
        messages = out.messages;
      }
    }
    const a = first.summary(), b = continuous.summary(), c = compact.summary();
    console.log(JSON.stringify({ hostBaselineRssMiB: memory.rss / 2 ** 20, hostBaselineHeapMiB: memory.heapUsed / 2 ** 20,
      hostFirstP95Ms: a.p95, hostContinuousP95Ms: b.p95, hostCompactP95Ms: c.p95,
      firstInjectionHitRate: a.recall, continuousInjectionHitRate: b.recall, compactInjectionHitRate: c.recall }));
  } finally { plugin.dispose(); }
}

if (mode === 'seed') await populate();
else if (mode === 'host') await measureHost();
else measure();
