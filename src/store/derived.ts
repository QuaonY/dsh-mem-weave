import { createHash } from "node:crypto";
import type { MemoryEntry } from "../core/types";
import type { WeaveEnv } from "./db";
import { getStoredMemory, listConflicts } from "./dao";

// No source text in the binding. History is optional and is never installed here.
export interface SourceRef { id: string; version: string; status: MemoryEntry['status'] }
export interface Binding { refs: SourceRef[]; output?: string; edges?: string }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const installed = (env: WeaveEnv, name: string) => !!env.db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

export function sourceRef(env: WeaveEnv | undefined, e: MemoryEntry): SourceRef {
  const { accessCount, ...fields } = e;
  let version = digest(fields);
  if (env && installed(env, 'fact_versions')) {
    const head = env.db.prepare('SELECT operation FROM fact_versions WHERE level=? AND fact_id=? AND closed_at IS NULL').get(e.level, e.id);
    // A paused binding must not match a later gap after an intervening edit.
    // Keep the old empty prefix for gaps opened before this column existed.
    const gap = !head && installed(env, 'fact_history_gaps') ? env.db.prepare(
      'SELECT * FROM fact_history_gaps WHERE resumed_at IS NULL').get() : undefined;
    version = String(head?.operation ?? gap?.binding_epoch ?? '') + ':' + version;
  }
  return { id: e.id, status: e.status, version };
}

export function eligible(e: MemoryEntry, now = Date.now(), status: MemoryEntry['status'] = 'active'): boolean {
  return e.status === status && !(e as MemoryEntry & { is_sensitive?: number }).is_sensitive &&
    (e.validFrom == null || e.validFrom <= now) && (e.validTo == null || now < e.validTo);
}

export function binding(env: WeaveEnv, kind: string, id: string): Binding | undefined {
  if (!installed(env, 'derived_sources')) return;
  const row = env.db.prepare('SELECT body FROM derived_sources WHERE kind=? AND id=?').get(kind, id);
  if (!row) return;
  try {
    const b = JSON.parse(String(row.body));
    if (Array.isArray(b?.refs)) return b;
  } catch { /* Invalid bindings must not fall back to ordinary notes. */ }
  return { refs: [] };
}

export function saveBinding(env: WeaveEnv, kind: string, id: string, value?: Binding): void {
  env.db.exec(`CREATE TABLE IF NOT EXISTS derived_sources(
    kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id))`);
  if (!value) env.db.prepare('DELETE FROM derived_sources WHERE kind=? AND id=?').run(kind, id);
  else env.db.prepare('INSERT OR REPLACE INTO derived_sources VALUES(?,?,?)').run(kind, id, JSON.stringify(value));
}

const outputKey = (e: MemoryEntry) => digest([e.level, e.project, e.section, e.createdAt, e.content]);
function edgeVersion(env: WeaveEnv, id: string): string {
  return digest(env.db.prepare("SELECT dst,weight,created_at FROM links WHERE src=? AND kind='merged' ORDER BY dst").all(id));
}
export function bindSummary(env: WeaveEnv, id: string, sources: MemoryEntry[]): void {
  const target = getStoredMemory(env, id);
  if (!target || !sources.length) throw new Error('incomplete summary');
  const linked = new Set(env.db.prepare("SELECT dst FROM links WHERE src=? AND kind='merged'").all(id).map(r => r.dst));
  if (sources.some(e => !linked.has(e.id))) throw new Error('missing summary link');
  saveBinding(env, 'summary', id, { output: outputKey(target), edges: edgeVersion(env, id), refs: sources.map(e => sourceRef(env, e)) });
  if (!binding(env, 'summary', id)?.refs.length) throw new Error('missing summary binding');
}

export function conflictSet(env: WeaveEnv): Set<string> {
  return new Set(listConflicts(env, 'open').flatMap(c => c.contenders.map(t => t.id)));
}

export function currentSources(env: WeaveEnv, refs: SourceRef[], frozen = conflictSet(env), seen = new Set<string>()): boolean {
  return Array.isArray(refs) && refs.length > 0 && refs.every(ref => {
    if (!ref || seen.has(ref.id) || frozen.has(ref.id)) return false;
    const e = getStoredMemory(env, ref.id);
    return !!e && eligible(e, Date.now(), ref.status) && ref.version === sourceRef(env, e).version &&
      visibleSummary(env, e, frozen, seen);
  });
}

// Snapshot the whole valid graph before changing heads. Checking nodes during
// rebinding would make nested summaries depend on iteration order.
export function prepareSummaryRebase(env: WeaveEnv): () => void {
  if (!installed(env, 'derived_sources')) return () => {};
  const frozen = conflictSet(env);
  const valid = new Map<string, Binding>();
  for (const row of env.db.prepare("SELECT id FROM derived_sources WHERE kind='summary'").all()) {
    const e = getStoredMemory(env, String(row.id));
    if (e && (e.level === 'topic' || e.level === 'project') && visibleSummary(env, e, frozen)) {
      valid.set(e.id, binding(env, 'summary', e.id)!);
    }
  }
  return () => {
    const update = env.db.prepare("UPDATE derived_sources SET body=? WHERE kind='summary' AND id=?");
    for (const [id, b] of valid) {
      for (const ref of b.refs) {
        const source = getStoredMemory(env, ref.id);
        if (!source || ref.version.split(':').pop() !== sourceRef(undefined, source).version)
          throw new Error('summary source changed during history transition');
        ref.version = sourceRef(env, source).version;
      }
      if (update.run(JSON.stringify(b), id).changes !== 1) throw new Error('summary rebase failed');
    }
  };
}

export function generatedSummary(e: MemoryEntry): boolean {
  return (e.level === 'topic' || e.level === 'project') && (
    (typeof e.hash === 'string' && /^(consolidated|distilled):/.test(e.hash)) ||
    (e.level === 'project' && e.content.startsWith('项目「' + e.project + '」主题索引（')) ||
    (e.level === 'topic' && e.section === 'consolidated' && Array.isArray(e.keywords) && e.keywords.includes('consolidated')));
}

// Check nested summaries too: a project index can point at a folded topic.
export function visibleSummary(env: WeaveEnv, e: MemoryEntry, frozen?: Set<string>, seen = new Set<string>()): boolean {
  if (e.level !== 'topic' && e.level !== 'project') return true;
  const b = binding(env, 'summary', e.id);
  if (!b) {
    // Legacy generated summaries have no provable version. Do not adopt today's sources.
    return !generatedSummary(e) && (e.section !== 'distilled' && e.section !== 'consolidated' ||
      !env.db.prepare("SELECT 1 FROM undo_log WHERE target=? AND action='distill.land' AND undone=0").get(e.id));
  }
  const blocked = frozen ?? conflictSet(env);
  if (b.output !== outputKey(e) || blocked.has(e.id) || !eligible(e, Date.now(), e.status)) return false;
  // F3 transfers the folded topic's edges to its replacement while archived.
  if (e.status === 'active' && b.edges !== edgeVersion(env, e.id)) return false;
  return currentSources(env, b.refs, blocked, new Set([...seen, e.id]));
}
