import { readFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash, sha1 } from "../../core/hash";
import type { MemoryEntry, PersonaConfig } from "../../core/types";
import { BUILTIN_PREFIX } from "../../presets";
import { addAudit, forgetMemory, getStoredMemory, getPersona, insertLink, insertMemory, newId, updatePersona } from "../../store/dao";
import { binding, bindSummary, conflictSet, eligible, generatedSummary, saveBinding, sourceRef } from "../../store/derived";
import { scanSensitiveContent } from "../../store/govern";
import type { WeaveEnv } from "../../store/db";
import { BackupManager } from "../../backup/manager";
import { SCHEMA_VERSION } from "../../store/schema";
import { isDeepStrictEqual } from "node:util";
import { sanitizePresetPayload } from "../persona-presets";
import { importClassifier } from "./import-classifier";

function personaPatch({ persona }: Payload) {
  return persona && typeof persona === "object" && !Array.isArray(persona) && Object.keys(persona).length
    ? persona as Partial<PersonaConfig> : null;
}

const SPEC = "memweave-export/1";
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;
type Payload = Record<string, unknown>;
type SavePreset = (id: string, payload: PersonaConfig, label?: string) => void;

function invalidSpec() {
  return { ok: false, code: "E_VALID", message: "只认 spec: memweave-export/1，其它格式拒绝导入" };
}

type Portable = MemoryEntry & { derived?: { ids: string[]; version: string } };

// 不携带历史操作号；校验包内的完整行与有序来源，落库后按目标库版本重绑。
function portableVersion({ derived, ...row }: Portable, sources: Portable[]) {
  return snapshot([sourceRef(undefined, row), sources.map(({ derived, ...e }) => sourceRef(undefined, e))]);
}

export function exportMemories(env: WeaveEnv, rows: MemoryEntry[]): Portable[] {
  const visible = new Map(rows.filter(e => !(e as MemoryEntry & { is_sensitive?: number }).is_sensitive &&
    !scanSensitiveContent(e.content)).map(e => [e.id, e]));
  const out = new Map<string, Portable>();
  function include(id: string): boolean {
    if (out.has(id)) return true;
    const row = visible.get(id);
    if (!row) return false;
    const b = (row.level === 'topic' || row.level === 'project') && binding(env, 'summary', id);
    if (!b) out.set(id, row);
    else {
      const ids = b.refs.map(ref => ref.id);
      if (!ids.every(include)) return false;
      out.set(id, { ...row, derived: { ids, version: portableVersion(row, ids.map(key => visible.get(key)!)) } });
    }
    return true;
  }
  return rows.filter(e => include(e.id)).map(e => out.get(e.id)!);
}

function classifyBatch(env: WeaveEnv, payload: Payload) {
  const memories = Array.isArray(payload.memories) ? payload.memories as Portable[] : [];
  const classify = importClassifier(env);
  const accepted: Portable[] = [];
  const unique = new Map<string, Portable | null>();
  let skipped = 0;
  let conflicts = 0;
  let derivedSkipped = 0;
  const frozen = conflictSet(env);
  const now = Date.now();
  const waiting = new Map<string, Portable[]>();
  const remaining = new Map<Portable, number>();
  const ready: Portable[] = [];
  for (const entry of memories) {
    if (entry?.id) unique.set(entry.id, unique.has(entry.id) ? null : entry);
  }

  // 先按原顺序分类普通条目。只有唯一、未重映射且实际获准新增的来源才能解锁摘要。
  for (const row of memories) {
    if (!row || typeof row !== 'object' || !('derived' in row)) {
      if (typeof row?.content === 'string' && generatedSummary(row)) derivedSkipped++;
      else ready.push(row);
      continue;
    }
    const d = row.derived;
    if (!d || !Array.isArray(d.ids) || !d.ids.length || typeof row.id !== 'string' ||
        unique.get(row.id) !== row || getStoredMemory(env, row.id) || frozen.has(row.id) ||
        !eligible(row, now, row.status) || !['topic', 'project'].includes(row.level) ||
        typeof row.hash !== 'string' || !row.hash || new Set(d.ids).size !== d.ids.length) {
      derivedSkipped++;
      continue;
    }
    remaining.set(row, d.ids.length);
    for (const id of d.ids) {
      const dependents = waiting.get(id);
      if (dependents) dependents.push(row);
      else waiting.set(id, [row]);
    }
  }

  // 队列按依赖逐层扩展。版本或状态不符时不能调用有状态的 classify 占用去重键。
  for (const row of ready) {
    if (row?.derived) {
      const sources = row.derived.ids.map(id => unique.get(id)!);
      if (!sources.every(source => eligible(source, now, row.level === 'project' ? 'active' : 'archived') &&
          (row.level !== 'project' || (source.level === 'topic' && source.project === row.project))) ||
          row.derived.version !== portableVersion(row, sources)) {
        derivedSkipped++;
        continue;
      }
    }
    const kind = classify(row);
    if (kind === 'conflict') { conflicts++; continue; }
    if (kind !== 'ok') { skipped++; continue; }
    accepted.push(row);
    const dependents = waiting.get(row.id);
    if (!dependents || typeof row.id !== 'string' || unique.get(row.id) !== row ||
        frozen.has(row.id) || getStoredMemory(env, row.id)) continue;
    for (const dependent of dependents) {
      const left = remaining.get(dependent)! - 1;
      if (left) remaining.set(dependent, left);
      else {
        remaining.delete(dependent);
        ready.push(dependent);
      }
    }
  }
  // 缺失、歧义、被跳过的来源及依赖环均不会就绪。
  derivedSkipped += remaining.size;
  return { accepted, skipped: skipped + derivedSkipped, derivedSkipped, conflicts, total: memories.length };
}

export function importScan(env: WeaveEnv, payload: Payload): Payload {
  if (payload.spec !== SPEC) return invalidSpec();
  const { accepted, skipped, derivedSkipped, conflicts, total } = classifyBatch(env, payload);
  return {
    ok: true, adds: accepted.length, skips: skipped, derivedSkipped, conflicts, total,
    personaWillChange: !!personaPatch(payload),
    ...classifyPresets(env, payload).stats,
    mirror: payload.mirror && typeof payload.mirror === "object" ? Object.keys(payload.mirror).length : 0,
  };
}

function presetRow(env: WeaveEnv, id: string) {
  return env.db.prepare("SELECT * FROM persona_presets WHERE id = ?").get(id);
}

// 仅在写事务中规划；不复用预览时的判定、空闲 ID 或人格快照。
function planImport(env: WeaveEnv, payload: Payload) {
  const { accepted, skipped, derivedSkipped, conflicts } = classifyBatch(env, payload);
  const reserved = new Set<string>();
  const additions = accepted.map(entry => {
    const ts = Date.now();
    const id = entry.id && !reserved.has(entry.id) && !getStoredMemory(env, entry.id) ? entry.id : newId();
    reserved.add(id);
    return { ...entry, id, hash: entry.derived ? entry.hash : contentHash(entry.content), createdAt: entry.createdAt || ts, updatedAt: entry.updatedAt || ts };
  });
  const { presets, stats } = classifyPresets(env, payload);
  return { additions, skipped, derivedSkipped, conflicts, presets, stats, persona: personaPatch(payload) };
}

function classifyPresets(env: WeaveEnv, payload: Payload) {
  const presets = new Map<string, { payload: PersonaConfig; label?: string }>();
  const cards = Array.isArray(payload.presets) ? payload.presets : [];
  let presetConflicts = 0;
  for (const p of cards) {
    const id = typeof p?.id === "string" ? p.id : "";
    if (!VALID_ID.test(id) || id.startsWith(BUILTIN_PREFIX) || !p.payload || typeof p.payload !== "object" || Array.isArray(p.payload)) continue;
    const card = sanitizePresetPayload(p.payload);
    const prior = presets.get(id)?.payload ?? presetRow(env, id)?.payload;
    if (prior !== undefined) {
      try {
        const existing = typeof prior === "string" ? JSON.parse(prior) : prior;
        if (!isDeepStrictEqual(existing, card)) presetConflicts++;
      } catch { presetConflicts++; }
      continue;
    }
    presets.set(id, { payload: card, label: typeof p.label === "string" ? p.label : undefined });
  }
  return { presets, stats: { presets: presets.size, presetSkipped: cards.length - presets.size, presetConflicts } };
}

interface Undo {
  addedIds?: string[];
  addedItems?: Array<{ id: string; hash?: string; derived?: boolean; snapshot?: string }>;
  newPresetIds?: string[];
  presetSnapshots?: Record<string, string>;
  personaBefore?: PersonaConfig | null;
  personaVersion?: number;
  personaSnapshot?: string;
  at?: number;
  actor?: string;
}

// 去重 hash 会忽略标点和大小写，不能证明原文、元数据或卡片未被编辑。
function snapshot(row: object): string {
  return sha1(JSON.stringify(row));
}

function memorySnapshot(entry: MemoryEntry): string {
  return snapshot({ ...entry, accessCount: 0 });
}

function executeImport(env: WeaveEnv, payload: Payload, actor: string, savePreset: SavePreset) {
  const { additions, skipped, derivedSkipped, conflicts, presets, stats, persona } = planImport(env, payload);
  const personaBefore = persona ? getPersona(env).config : null;
  const rollbackId = "imp-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  for (const entry of additions) insertMemory(env, entry);
  const addedItems = additions.map(entry => {
    if (entry.derived) {
      const sources = entry.derived.ids.map(dst => {
        insertLink(env, { src: entry.id, dst, kind: 'merged', weight: 1, createdAt: entry.updatedAt });
        return getStoredMemory(env, dst)!;
      });
      bindSummary(env, entry.id, sources);
    }
    return { id: entry.id, hash: entry.hash, derived: !!entry.derived, snapshot: memorySnapshot(getStoredMemory(env, entry.id)!) };
  });
  const presetSnapshots: Record<string, string> = Object.create(null);
  for (const [id, card] of presets) {
    // 复用门面的 savePreset 清洗规则，记录清洗后的实际落库行。
    savePreset(id, card.payload, card.label);
    presetSnapshots[id] = snapshot(presetRow(env, id)!);
  }
  let personaVersion: number | undefined;
  if (persona) {
    const updated = updatePersona(env, persona, actor);
    if (!updated.ok) throw new Error("persona import failed: " + String(updated.code));
    personaVersion = updated.version;
  }
  const undo = {
    rollbackId, at: Date.now(), actor, addedIds: additions.map(e => e.id), addedItems,
    newPresetIds: [...presets.keys()], presetSnapshots, personaBefore, personaVersion,
    personaSnapshot: persona ? snapshot(getPersona(env)) : undefined,
  };
  env.db.prepare("INSERT INTO import_undo (id, created_at, actor, payload, rolled_back_at) VALUES (?, ?, ?, ?, NULL)")
    .run(rollbackId, undo.at, actor, JSON.stringify(undo));
  const report = { added: additions.length, skipped, derivedSkipped, conflicts, rollbackId, ...stats };
  addAudit(env, { actor, action: "import.run", target: SPEC, after: JSON.stringify(report) });
  return { ok: true, ...report };
}

export async function importRun(env: WeaveEnv, payload: Payload, actor: string, savePreset: SavePreset): Promise<Payload> {
  if (payload.spec !== SPEC) return invalidSpec();
  try {
    const input = structuredClone({ memories: payload.memories, presets: payload.presets, persona: payload.persona });
    // VACUUM INTO 不能在事务中执行。连续入队，避免两次并发导入共用同一份前置状态。
    let backup = "";
    const saved = env.withExclusive(() => {
      const label = "before-import";
      // 登记独立于导入事务，写入失败仍能从普通列表找回快照。
      const result = new BackupManager(env, SCHEMA_VERSION).registerSnapshot(env.backup(label), label);
      backup = result.filepath;
      return result.id;
    });
    const applied = env.withWrite(() => {
      if (!backup) throw new Error("missing import backup");
      return executeImport(env, input, actor, savePreset);
    });
    const [backupId, report] = await Promise.all([saved, applied]);
    return { ...report, backup, backupId };
  } catch (e) {
    return { ok: false, code: "E_DB", message: "import failed: " + String(e) };
  }
}

function applyRollback(env: WeaveEnv, rollbackId: string, actor: string) {
  const stored = env.db.prepare("SELECT payload, rolled_back_at FROM import_undo WHERE id = ?").get(rollbackId);
  if (stored?.rolled_back_at != null) {
    return { ok: true, removed: 0, skipped: 0, personaRestored: false, alreadyRolledBack: true };
  }
  let undo: Undo;
  try {
    const file = join(env.dataDir, "import-undo", rollbackId + ".json");
    undo = JSON.parse(stored ? String(stored.payload) : readFileSync(file, "utf8"));
  } catch {
    return { ok: false, code: "E_VALID", message: "rollback id not found: " + rollbackId };
  }
  let removed = 0;
  let removedPresets = 0;
  let skipped = 0;
  let personaRestored = false;
  // 旧句柄只有 ID 或归一化 hash，无法排除同文编辑或 ID 复用，保守跳过。
  const items: NonNullable<Undo["addedItems"]> = undo.addedItems ?? (undo.addedIds ?? []).map(id => ({ id }));
  for (const item of items) {
    const current = getStoredMemory(env, item.id);
    if (!current) continue;
    if (item.snapshot !== memorySnapshot(current) && item.snapshot !== snapshot(current)) { skipped++; continue; }
    if (item.derived) {
      env.db.prepare("DELETE FROM links WHERE src=? AND kind='merged'").run(item.id);
      saveBinding(env, 'summary', item.id);
    }
    forgetMemory(env, item.id, actor);
    removed++;
  }
  for (const id of undo.newPresetIds ?? []) {
    const row = presetRow(env, id);
    if (!row) continue;
    if (undo.presetSnapshots?.[id] !== snapshot(row)) { skipped++; continue; }
    env.db.prepare("DELETE FROM persona_presets WHERE id = ?").run(id);
    removedPresets++;
  }
  if (undo.personaBefore) {
    const current = getPersona(env);
    if (undo.personaVersion !== current.version || undo.personaSnapshot !== snapshot(current)) skipped++;
    else {
      const restored = updatePersona(env, undo.personaBefore, actor, undo.personaVersion, "replace");
      if (!restored.ok) throw new Error("persona rollback failed: " + String(restored.code));
      personaRestored = true;
    }
  }
  const changed = removed > 0 || removedPresets > 0 || personaRestored;
  const outcome = skipped ? (changed ? "partial" : "skipped") : changed ? "complete" : "noop";
  const report = { removed, removedPresets, skipped, personaRestored, personaSkipped: !!undo.personaBefore && !personaRestored, outcome };
  addAudit(env, { actor, action: "import.rollback", target: rollbackId, after: JSON.stringify(report) });
  if (stored) {
    env.db.prepare("UPDATE import_undo SET rolled_back_at = ?, payload = json_set(payload, '$.outcome', ?) WHERE id = ? AND rolled_back_at IS NULL").run(Date.now(), outcome, rollbackId);
  } else {
    env.db.prepare("INSERT INTO import_undo (id, created_at, actor, payload, rolled_back_at) VALUES (?, ?, ?, ?, ?)")
      .run(rollbackId, undo.at ?? 0, undo.actor ?? "unknown", JSON.stringify({ ...undo, outcome }), Date.now());
  }
  return { ok: true, ...report };
}

export async function rollbackImport(env: WeaveEnv, rollbackId: string, actor: string): Promise<Payload> {
  if (!VALID_ID.test(rollbackId)) return { ok: false, code: "E_VALID", message: "bad rollback id" };
  try {
    return await env.withWrite(() => applyRollback(env, rollbackId, actor));
  } catch (e) {
    return { ok: false, code: "E_DB", message: "import rollback failed: " + String(e) };
  }
}
