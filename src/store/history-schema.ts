import { LAYER_COLUMNS, LAYER_TABLES } from "./schema";

// 独立扩展，绝不能放入默认 SCHEMA_SQL。当前版本只存指针，旧正文从 OLD 取，
// 避免长期复制仍在使用的正文。删除/敏感化连同来源一起清除，不依赖 foreign_keys。
export const CLOCK = "CAST(round(unixepoch('subsec') * 1000) AS INTEGER)";
export const WINDOW_MS = 30 * 86400000;
export const EXPIRE = `DELETE FROM fact_versions WHERE closed_at <= ${CLOCK} - ${WINDOW_MS}`;
export const HISTORY_SCHEMA = `
  CREATE TABLE fact_versions (
    level TEXT NOT NULL, fact_id TEXT NOT NULL, version INTEGER NOT NULL, previous INTEGER,
    operation TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))), kind TEXT NOT NULL,
    valid_from INTEGER, valid_to INTEGER, effective_from INTEGER NOT NULL, effective_to INTEGER,
    recorded_at INTEGER NOT NULL, closed_at INTEGER, snapshot TEXT, status TEXT, undo_id TEXT,
    serial INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(level, fact_id, version)
  );
  CREATE UNIQUE INDEX fact_head ON fact_versions(level, fact_id) WHERE closed_at IS NULL;
  CREATE INDEX fact_expiry ON fact_versions(closed_at) WHERE closed_at IS NOT NULL;
  CREATE TABLE fact_sources (
    operation TEXT PRIMARY KEY, source TEXT, session_id TEXT, evidence_refs TEXT NOT NULL
  );
  CREATE TRIGGER fact_remove_sources AFTER DELETE ON fact_versions BEGIN
    DELETE FROM fact_sources WHERE operation=OLD.operation;
  END;`;

const columns = LAYER_COLUMNS.map(([name]) => name);
const changed = columns.filter(c => !["access_count", "updated_at", "id"].includes(c))
  .map(c => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
export function snapshot(alias: string): string {
  return `json_object(${columns.map(c => `'${c}',${alias}.${c}`).join(",")})`;
}

// 引用只记录有依据的 session/seq；不从审计摘要反推证据或复制 quote。
function sources(table: string, alias: string): string {
  return `INSERT INTO fact_sources(operation,source,session_id,evidence_refs)
    SELECT v.operation,${alias}.source,${alias}.session_id,
      (SELECT json_group_array(json_object('sessionId',j.value->>'sessionId','seq',j.value->>'seq'))
       FROM json_each(CASE WHEN json_valid(${alias}.evidence) THEN ${alias}.evidence ELSE '[]' END) j
       WHERE CASE WHEN j.type='object' THEN json_type(j.value,'$.sessionId')='text'
         AND json_type(j.value,'$.seq')='integer' END)
    FROM fact_versions v ${alias === "m" ? `JOIN ${table} m ON m.id=v.fact_id` : ""}
    WHERE v.fact_id=${alias}.id AND v.level='${table}' AND v.closed_at IS NULL;`;
}

export function installLayer(table: string, resumedAt?: number): string {
  if (!Object.values(LAYER_TABLES).includes(table)) throw new Error("unknown layer");
  const key = `level='${table}' AND fact_id=NEW.id`;
  const fields = "level,fact_id,version,previous,kind,valid_from,valid_to,effective_from,recorded_at,status";
  // 恢复后即使补写更早的业务时间，也不能跨越缺口。新基线不链接上一段。
  const effective = (start: string) => resumedAt === undefined ? `coalesce(${start},${CLOCK})`
    : `max(${resumedAt},coalesce(${start},${CLOCK}))`;
  const version = resumedAt === undefined ? "1" : `(SELECT coalesce(max(version),0)+1 FROM fact_versions WHERE level='${table}' AND fact_id=m.id)`;
  const baseline = resumedAt === undefined ? effective('valid_from') : `max(${resumedAt},coalesce(valid_from,${resumedAt}))`;
  const seed = `INSERT INTO fact_versions(${fields})
    SELECT '${table}',id,${version},NULL,'baseline',valid_from,valid_to,${baseline},${resumedAt ?? CLOCK},status
    FROM ${table} m WHERE NOT coalesce(is_sensitive,0); ${sources(table, "m")}`;
  const duplicate = Object.values(LAYER_TABLES).filter(t => t !== table)
    .map(t => `EXISTS(SELECT 1 FROM ${t} WHERE id=NEW.id)`).join(" OR ");
  const trigger = (update: boolean) => {
    const action = update ? "UPDATE" : "INSERT";
    // 沿用旧起点不允许回溯，也不能让计划中的版本提前生效。
    const start = update ? `CASE WHEN NEW.valid_from IS NOT OLD.valid_from OR NEW.valid_from>${CLOCK}
      THEN NEW.valid_from END` : "NEW.valid_from";
    return `CREATE TRIGGER fact_${table}_${action} AFTER ${action} ON ${table}
      ${update ? `WHEN ${changed}` : ""} BEGIN
      ${update ? "" : `SELECT RAISE(ABORT,'duplicate or missing fact id') WHERE NEW.id IS NULL OR NEW.id='' OR ${duplicate};`}
      ${EXPIRE};
      DELETE FROM fact_versions WHERE ${key}${update ? " AND coalesce(NEW.is_sensitive,0)" : ""};
      ${update ? `UPDATE fact_versions SET snapshot=${snapshot("OLD")},closed_at=${CLOCK},
        effective_to=${effective(start)} WHERE ${key} AND closed_at IS NULL;
        UPDATE fact_versions SET effective_to=${effective(start)}
          WHERE ${key} AND effective_to>${effective(start)};` : ""}
      INSERT INTO fact_versions(${fields})
        SELECT '${table}',NEW.id,coalesce(prev,0)+1,prev,'${update ? "change" : "insert"}',
          NEW.valid_from,NEW.valid_to,${effective(start)},${CLOCK},NEW.status
        FROM (SELECT max(version) prev FROM fact_versions WHERE ${key}) WHERE NOT coalesce(NEW.is_sensitive,0);
      ${sources(table, "NEW")}
    END;`;
  };
  return `${seed} ${trigger(false)} ${trigger(true)}
    CREATE TRIGGER fact_${table}_DELETE AFTER DELETE ON ${table} BEGIN
      DELETE FROM fact_versions WHERE level='${table}' AND fact_id=OLD.id;
      ${EXPIRE};
    END;
    CREATE TRIGGER fact_${table}_identity BEFORE UPDATE OF id ON ${table} WHEN NEW.id IS NOT OLD.id BEGIN
      SELECT RAISE(ABORT,'fact id is immutable');
    END;`;
}
