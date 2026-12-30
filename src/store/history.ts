import { LEVEL_ORDER, type Level, type MemoryEntry } from "../core/types";
import { matchSensitive } from "../core/sensitive";
import { SensitivityDetector } from "../privacy/detector";
import { DEFAULT_PRIVACY_CONFIG } from "../privacy/types";
import type { WeaveEnv } from "./db";
import { appendUndo, forgetMemory, getMemory, reviseMemory, rowToEntry } from "./dao";
import { prepareSummaryRebase } from './derived';
import { LAYER_TABLES, SCHEMA_VERSION } from "./schema";
import { CLOCK, EXPIRE, HISTORY_SCHEMA, installLayer, snapshot, WINDOW_MS } from "./history-schema";

function installed(env: WeaveEnv): boolean {
  return !!env.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='fact_versions'").get();
}

function atomic<T>(env: WeaveEnv, fn: () => T): T {
  if (env.readonly) throw new Error("E_READONLY");
  env.db.exec("SAVEPOINT fact_history");
  try {
    const result = fn();
    env.db.exec("RELEASE fact_history");
    return result;
  } catch (error) {
    env.db.exec("ROLLBACK TO fact_history; RELEASE fact_history");
    throw error;
  }
}

export function historyStatus(env: WeaveEnv) {
  const available = installed(env);
  const gaps = available && env.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='fact_history_gaps'").get()
    ? env.db.prepare("SELECT stopped_at AS stoppedAt,resumed_at AS resumedAt FROM fact_history_gaps ORDER BY rowid").all() : [];
  const paused = gaps.some(g => g.resumedAt === null);
  return { available, enabled: available && !paused, paused, gaps };
}

const tables = Object.values(LAYER_TABLES);
function checkTriggers(env: WeaveEnv, paused: boolean) {
  const has = env.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=? AND tbl_name=?");
  const actions = paused ? ["privacy", "DELETE", "identity"] : ["INSERT", "UPDATE", "DELETE", "identity"];
  if (!has.get("fact_remove_sources", "fact_versions") || tables.some(table => actions.some(a => !has.get(`fact_${table}_${a}`, table))) ||
      !env.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='fact_sources'").get())
    throw new Error("incomplete history schema");
}

export function disableHistory(env: WeaveEnv): void {
  atomic(env, () => {
    if (!historyStatus(env).enabled) return;
    checkTriggers(env, false);
    const rebase = prepareSummaryRebase(env);
    const { db } = env;
    db.exec(`CREATE TABLE IF NOT EXISTS fact_history_gaps(stopped_at INTEGER NOT NULL, resumed_at INTEGER)`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('fact_history_gaps') WHERE name='binding_epoch'").get())
      db.exec('ALTER TABLE fact_history_gaps ADD COLUMN binding_epoch TEXT');
    const stop = db.prepare(`INSERT INTO fact_history_gaps(stopped_at,binding_epoch)
      VALUES (${CLOCK},'gap-' || lower(hex(randomblob(16)))) RETURNING stopped_at`).get()!.stopped_at;
    // 停止前冻结主表指针；仍保留删除、敏感化清理和 ID 约束，不记录新正文。
    for (const table of tables) {
      db.prepare(`UPDATE fact_versions SET snapshot=${snapshot('m')}, closed_at=?, effective_to=?
        FROM ${table} m WHERE level=? AND fact_id=m.id AND closed_at IS NULL`).run(stop, stop, table);
      db.exec(`DROP TRIGGER fact_${table}_INSERT; DROP TRIGGER fact_${table}_UPDATE;
        CREATE TRIGGER fact_${table}_privacy AFTER UPDATE ON ${table} WHEN NEW.is_sensitive BEGIN
          DELETE FROM fact_versions WHERE level='${table}' AND fact_id=NEW.id;
        END;`);
    }
    if (db.prepare('SELECT 1 FROM fact_versions WHERE closed_at IS NULL').get()) throw new Error('unresolved history head');
    db.prepare('UPDATE fact_versions SET effective_to=? WHERE effective_to>?').run(stop, stop);
    rebase();
  });
}

/** DDL、基线和来源一起提交，普通 ensureSchema 不安装。 */
export function enableHistory(env: WeaveEnv): void {
  atomic(env, () => {
    const { db } = env;
    if (db.prepare("SELECT version FROM schema_version WHERE id=1").get()?.version !== SCHEMA_VERSION)
      throw new Error("unsupported schema");
    const { available, paused } = historyStatus(env);
    if (available) {
      checkTriggers(env, paused);
      db.exec(EXPIRE);
      if (!paused) return;
    }
    const ids = Object.values(LAYER_TABLES).map(t => `SELECT id FROM ${t}`).join(" UNION ALL ");
    if (db.prepare(`SELECT 1 FROM (${ids}) GROUP BY id HAVING id IS NULL OR id='' OR count(*)>1 LIMIT 1`).get())
      throw new Error("duplicate or missing fact id");
    const rebase = prepareSummaryRebase(env);
    let resumedAt: number | undefined;
    if (paused) {
      resumedAt = Number(db.prepare(`UPDATE fact_history_gaps SET resumed_at=${CLOCK} WHERE resumed_at IS NULL RETURNING resumed_at`).get()!.resumed_at);
      for (const table of tables) db.exec(`DROP TRIGGER fact_${table}_privacy; DROP TRIGGER fact_${table}_DELETE; DROP TRIGGER fact_${table}_identity;`);
    } else db.exec(HISTORY_SCHEMA);
    for (const table of tables) db.exec(installLayer(table, resumedAt));
    rebase();
  });
}

/** 无写入时供维护任务清理；查询也始终执行截止条件（含只读备份）。 */
export function pruneHistory(env: WeaveEnv): void {
  if (installed(env)) atomic(env, () => env.db.exec(EXPIRE));
}

/** 独立只读导出。保留窗口按关闭时间算；effective_to 仅描述版本交替，不是清理期限。 */
export function exportHistory(env: WeaveEnv, custom?: string[]) {
  if (!installed(env)) return null;
  const detector = new SensitivityDetector();
  const safe = (value: unknown): value is string => typeof value === "string" && !!value.trim()
    && !matchSensitive(value, custom) && !detector.detect(value, DEFAULT_PRIVACY_CONFIG).length
    && !/(?:\b(?:authorization|cookie|secret|pwd|password|token)["']?\s*[:=：]|\bbearer\s+|:\/\/[^/\s]+@)/i.test(value);
  const safeId = (value: unknown): value is string => safe(value) && /^[\w.:-]{1,160}$/.test(value);
  // 同一条语句读取主行、版本和来源。主行必须仍存在，绝不返回整个 snapshot、source 自由文本或 evidence。
  const layers = LEVEL_ORDER.map(level => `SELECT '${level}' AS level, m.id AS factId,
    v.version, v.kind, v.recorded_at AS recordedAt, v.closed_at AS closedAt,
    v.effective_from AS effectiveFrom, v.effective_to AS effectiveTo,
    v.valid_from AS validFrom, v.valid_to AS validTo,
    CASE WHEN v.closed_at IS NULL THEN m.content ELSE json_extract(v.snapshot,'$.content') END AS content,
    s.session_id AS sessionId, s.evidence_refs AS refs,
    CASE WHEN s.source IN ('human','agent','manual','import','dream','system') THEN s.source END AS source
    FROM ${LAYER_TABLES[level]} m JOIN fact_versions v ON v.level='${LAYER_TABLES[level]}' AND v.fact_id=m.id
    JOIN fact_sources s ON s.operation=v.operation
    WHERE NOT coalesce(m.is_sensitive,0) AND coalesce(m.status,'active')='active'
      AND (m.valid_to IS NULL OR m.valid_to>${CLOCK}) AND coalesce(v.status,'active')='active'
      AND (v.valid_to IS NULL OR v.valid_to>${CLOCK}) AND v.effective_from<=${CLOCK}
      AND (v.closed_at IS NULL OR (v.closed_at>${CLOCK}-${WINDOW_MS}
        AND NOT coalesce(json_extract(v.snapshot,'$.is_sensitive'),0)))`);
  const versions = [];
  for (const row of env.db.prepare(layers.join(" UNION ALL ") + " ORDER BY level,factId,version").iterate()) {
    const { level, factId, version, kind, recordedAt, closedAt, effectiveFrom, effectiveTo, validFrom, validTo,
      content, sessionId, refs, source } = row;
    if (!safeId(factId) || !safe(content) || !["baseline", "insert", "change", "correction", "compensation"].includes(String(kind))
      || ![version, recordedAt, closedAt, effectiveFrom, effectiveTo, validFrom, validTo].every(n => n === null || Number.isSafeInteger(n))) continue;
    const evidenceRefs: { sessionId: string; seq: number }[] = [];
    let parsed: unknown;
    try { parsed = JSON.parse(String(refs)); } catch { parsed = []; }
    if (Array.isArray(parsed)) {
      for (const ref of parsed) {
        if (safeId(ref?.sessionId) && Number.isSafeInteger(ref.seq) && ref.seq >= 0)
          evidenceRefs.push({ sessionId: ref.sessionId, seq: ref.seq });
      }
    }
    versions.push({ level, factId, version, kind, recordedAt, closedAt, effectiveFrom, effectiveTo, validFrom, validTo,
      content, source, sessionId: safeId(sessionId) ? sessionId : null, evidenceRefs });
  }
  return { spec: "memweave-history/1", exportedAt: Date.now(), versions, gaps: historyStatus(env).gaps };
}

/** 业务时点，不是系统快照。未知起点最早只能回到第一次观测。 */
export function historyAt(env: WeaveEnv, at: number): MemoryEntry[] {
  if (!Number.isSafeInteger(at)) throw new RangeError("invalid history timestamp");
  if (!installed(env)) return [];
  const layers = LEVEL_ORDER.map(level => `SELECT '${level}' AS layer,${snapshot("m")} AS body
    FROM ${LAYER_TABLES[level]} m JOIN visible v ON v.level='${level}' AND v.fact_id=m.id
    WHERE v.closed_at IS NULL AND NOT coalesce(m.is_sensitive,0)`);
  const rows = env.db.prepare(`WITH visible AS (
    SELECT * FROM fact_versions WHERE $at >= ${CLOCK}-${WINDOW_MS}
      AND (closed_at IS NULL OR closed_at>${CLOCK}-${WINDOW_MS})
      AND effective_from <= $at AND (effective_to IS NULL OR $at < effective_to)
      AND (valid_to IS NULL OR $at < valid_to) AND coalesce(status,'active')='active'
  ) SELECT level AS layer,snapshot AS body FROM visible WHERE closed_at IS NOT NULL
    UNION ALL ${layers.join(" UNION ALL ")}`).all({ $at: at });
  return rows.map(r => rowToEntry(r.layer as Level, JSON.parse(String(r.body))));
}

/** 明确的追溯更正。用不可复用的操作号防止同毫秒编辑和删除后重建的 ABA。 */
export function correctHistory(env: WeaveEnv, id: string, expectedOperation: string,
  patch: Pick<MemoryEntry, "content" | "source" | "evidence" | "keywords">, actor: string): string {
  return atomic(env, () => {
    const old = getMemory(env, id);
    const head = env.db.prepare(`SELECT operation,effective_from FROM fact_versions
      WHERE fact_id=? AND closed_at IS NULL`).get(id);
    if (!old || !head || head.operation !== expectedOperation) throw new Error("E_CAS");
    const { content, keywords, evidence, source } = old;
    const after = { content: patch.content, keywords: patch.keywords, evidence: patch.evidence, source: patch.source };
    if (!reviseMemory(env, id, after, actor, old.updatedAt).ok) throw new Error("E_CAS");
    const result = env.db.prepare(`UPDATE fact_versions SET kind='correction', effective_from=?
      WHERE fact_id=? AND closed_at IS NULL AND operation<>? RETURNING operation`).get(head.effective_from, id, expectedOperation);
    if (!result) throw new Error("no correction");
    env.db.prepare("UPDATE fact_versions SET effective_to=effective_from WHERE operation=?").run(expectedOperation);
    return appendUndo(env, { action: "memory.update", target: id, actor, payload: {
      before: { content, keywords, evidence, source }, after, correctionOperation: result.operation,
    } });
  });
}

/** 不同于普通可撤销 forget。离线副本、外部索引及跨域派生数据需由各自所有者另行清理。 */
export function purgeHistory(env: WeaveEnv, id: string, actor: string): void {
  atomic(env, () => {
    const { db } = env;
    // RAISE(IGNORE) 不会抛错；逐项检查，避免把部分删除报告为成功。
    const clear = (table: string, where: string, ...args: string[]) => {
      db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...args);
      if (db.prepare(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`).get(...args))
        throw new Error(`incomplete purge: ${table}`);
    };
    if (installed(env)) {
      // 主行删除会触发版本清理，必须在操作号还可查时先清来源。
      clear("fact_sources", "operation IN (SELECT operation FROM fact_versions WHERE fact_id=?)", id);
      clear("fact_versions", "fact_id=?", id);
    }
    forgetMemory(env, id, actor);
    if (getMemory(env, id)) throw new Error("incomplete memory purge");
    clear("undo_log", "target=?", id);
    db.prepare("UPDATE audit_log SET before=NULL,after=NULL,reason=NULL WHERE target=?").run(id);
    if (db.prepare(`SELECT 1 FROM audit_log WHERE target=? AND
      (before IS NOT NULL OR after IS NOT NULL OR reason IS NOT NULL)`).get(id))
      throw new Error("incomplete purge: audit_log");
    clear("links", "src=? OR dst=?", id, id);
    clear("recall_log", "memory_id=?", id);
    clear("memory_conflicts", "memory_id_a=? OR memory_id_b=?", id, id);
    for (const table of ["memory_fts", "embedding_jobs", "memory_embeddings"]) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))
        clear(table, table === "memory_fts" ? "id=?" : "memory_id=?", id);
    }
  });
}
