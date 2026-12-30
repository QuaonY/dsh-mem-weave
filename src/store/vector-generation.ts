import type { WeaveEnv } from "./db";
import { LEVEL_ORDER, type Level } from "../core/types";
import { LAYER_TABLES } from "./schema";
import type { EmbeddingProvider } from "./vector";
import { createHash } from "node:crypto";

/** 仅摘要入库。未声明扩展信息的旧自定义 provider 继续使用三元组 + NULL。 */
export interface EmbeddingIdentity {
  revision?: string;
  weightsSha256?: string;
  quantization?: string;
  pooling?: string;
  normalize?: boolean;
  preprocessing?: string;
  source?: string;
  baseUrl?: string;
  fingerprint?: string;
}

export function embeddingFingerprint(cfg: EmbeddingIdentity & { provider?: string; model?: string; dimensions: number }) {
  let endpoint: string | undefined;
  if (cfg.baseUrl) {
    const url = new URL(cfg.baseUrl);
    const path = url.pathname.replace(/\/+$/, "").replace(/\/embeddings$/, "");
    endpoint = url.origin + path; // 排除 userinfo、查询凭据和 fragment
  }
  const fields = [cfg.revision, cfg.weightsSha256, cfg.quantization, cfg.pooling,
    cfg.normalize, cfg.preprocessing ?? (endpoint ? "raw-v1" : undefined), cfg.source, endpoint];
  if (fields.every(v => v == null)) {
    if (cfg.fingerprint == null) return null;
    if (!/^[a-f0-9]{64}$/.test(cfg.fingerprint)) throw new Error("invalid embedding fingerprint");
    return cfg.fingerprint;
  }
  return createHash("sha256").update(JSON.stringify(["r2", cfg.provider, cfg.model, cfg.dimensions, ...fields])).digest("hex");
}

// SAVEPOINT 允许在 DAO 的同步写事务里复用；绝不跨 await 持锁。
export function vectorWrite<T>({ db }: WeaveEnv, fn: () => T): T {
  db.exec("SAVEPOINT vector_write");
  try {
    const out = fn();
    db.exec("RELEASE vector_write");
    return out;
  } catch (e) {
    db.exec("ROLLBACK TO vector_write; RELEASE vector_write");
    throw e;
  }
}

export function ensureGenerations(env: WeaveEnv) {
  const { db } = env;
  vectorWrite(env, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS vector_generation (
      id INTEGER PRIMARY KEY CHECK(id=1), active INTEGER NOT NULL DEFAULT 0,
      building INTEGER, previous INTEGER, serial INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO vector_generation(id) VALUES(1);
      CREATE INDEX IF NOT EXISTS ix_embedding_memory ON embedding_jobs(memory_id);
      CREATE TABLE IF NOT EXISTS vector_stage AS SELECT * FROM memory_embeddings WHERE 0;
      CREATE UNIQUE INDEX IF NOT EXISTS ix_stage_id ON vector_stage(memory_id);
      CREATE TABLE IF NOT EXISTS vector_previous AS SELECT * FROM memory_embeddings WHERE 0;
      CREATE UNIQUE INDEX IF NOT EXISTS ix_previous_id ON vector_previous(memory_id);
      CREATE TRIGGER IF NOT EXISTS vector_config_reset AFTER DELETE ON vector_config BEGIN
        DELETE FROM vector_stage; DELETE FROM vector_previous;
        UPDATE vector_generation SET building=NULL, previous=NULL, active=0, revision=revision+1;
      END;`);
    for (const table of ["embedding_config", "vector_config", "memory_embeddings", "vector_stage", "vector_previous", "embedding_jobs"]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (columns.length && !columns.some(c => c.name === "fingerprint")) db.exec(`ALTER TABLE ${table} ADD COLUMN fingerprint TEXT`);
    }
    db.exec(`DROP TRIGGER IF EXISTS vector_change;
      CREATE TRIGGER IF NOT EXISTS vector_change_r2 AFTER UPDATE OF provider,model,dimensions,fingerprint ON vector_config
      WHEN OLD.provider IS NOT NEW.provider OR OLD.model IS NOT NEW.model OR OLD.dimensions<>NEW.dimensions
        OR OLD.fingerprint IS NOT NEW.fingerprint BEGIN
        DELETE FROM embedding_jobs; DELETE FROM vector_stage;
        UPDATE vector_generation SET building=NULL, revision=revision+1;
      END;`);
    for (const event of ["INSERT", "DELETE", "UPDATE"]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS vector_revision_${event} AFTER ${event} ON memory_embeddings BEGIN
        UPDATE vector_generation SET revision=revision+1; END`);
    }
    const columns = db.prepare("PRAGMA table_info(embedding_jobs)").all();
    if (!columns.some(c => c.name === "generation")) db.exec("ALTER TABLE embedding_jobs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
    if (!columns.some(c => c.name === "claim")) db.exec("ALTER TABLE embedding_jobs ADD COLUMN claim TEXT");
    if (!columns.some(c => c.name === "lease_until")) db.exec("ALTER TABLE embedding_jobs ADD COLUMN lease_until INTEGER");
    recoverJobs(env);
  });
}

export function recoverJobs({ db }: WeaveEnv) {
  db.prepare(`UPDATE embedding_jobs SET status='pending', claim=NULL, lease_until=NULL
    WHERE status='processing' AND COALESCE(lease_until,0)<=?`).run(Date.now());
}

export function generation({ db }: WeaveEnv) {
  return db.prepare("SELECT * FROM vector_generation WHERE id=1").get() as {
    active: number; building: number | null; previous: number | null; revision: number; imported: number;
  };
}

export function matchesProvider({ db }: WeaveEnv, p: EmbeddingProvider) {
  return !!db.prepare(`SELECT 1 FROM vector_config WHERE enabled=1 AND dimensions=?
    AND (provider IS NULL OR provider=?) AND (model IS NULL OR model=?) AND fingerprint IS ?`)
    .get(p.dimensions, p.provider, p.model, embeddingFingerprint(p));
}

export const eligible = "status='active' AND COALESCE(is_sensitive,0)=0";
export const compatible = `(NOT EXISTS (SELECT 1 FROM vector_config WHERE dimensions<>e.dimensions
  OR fingerprint IS NOT e.fingerprint OR (provider IS NOT NULL AND provider IS NOT e.provider) OR (model IS NOT NULL AND model IS NOT e.model)))`;
export const writeFingerprint = "(SELECT fingerprint FROM vector_config WHERE id=1)";

export const writeGeneration = "(SELECT COALESCE(building,active) FROM vector_generation WHERE id=1)";

export function queueLevel({ db }: WeaveEnv, level: Level, id?: string) {
  return Number(db.prepare(`INSERT INTO embedding_jobs(id,memory_id,level,content,created_at,generation,fingerprint)
    SELECT 'emb-'||hex(randomblob(16)),id,?,content,?,${writeGeneration},${writeFingerprint} FROM ${LAYER_TABLES[level]}
    WHERE ${eligible} ${id === undefined ? "" : "AND id=?"}`)
    .run(level, Date.now(), ...(id === undefined ? [] : [id])).changes);
}

export function beginRebuild(env: WeaveEnv): number {
  const { db } = env;
  return vectorWrite(env, () => {
    if (!db.prepare("UPDATE vector_config SET needs_reindex=1 WHERE enabled=1").run().changes) return 0;
    // 队列仅属于当前写代，替换任务使用随机 id；旧租约即使在同一毫秒返回也不再有效。
    db.exec(`UPDATE vector_generation SET serial=serial+1, building=serial+1;
      DELETE FROM embedding_jobs; DELETE FROM vector_stage;`);
    const n = LEVEL_ORDER.reduce((sum, level) => sum + queueLevel(env, level), 0);
    if (!n) finishRebuild(env);
    return n;
  });
}

// 只在持有写锁时发布。失败任务未重试完之前，读者始终读旧表。
export function finishRebuild(env: WeaveEnv) {
  const { db } = env;
  if (generation(env).building == null || !db.prepare("SELECT 1 FROM vector_config WHERE enabled=1").get() ||
      db.prepare("SELECT 1 FROM embedding_jobs WHERE status IN ('pending','processing','failed') LIMIT 1").get()) return;
  for (const level of LEVEL_ORDER) {
    const table = LAYER_TABLES[level];
    db.prepare(`DELETE FROM vector_stage WHERE level=? AND memory_id NOT IN (SELECT id FROM ${table} WHERE ${eligible})`).run(level);
    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${eligible} AND id NOT IN (SELECT memory_id FROM vector_stage) LIMIT 1`).get()) return;
  }
  if (db.prepare(`SELECT 1 FROM vector_stage e WHERE NOT ${compatible} LIMIT 1`).get()) return;
  db.exec(`DELETE FROM vector_previous;
    INSERT INTO vector_previous SELECT * FROM memory_embeddings;
    DELETE FROM memory_embeddings;
    INSERT INTO memory_embeddings SELECT * FROM vector_stage;
    DELETE FROM vector_stage;
    UPDATE vector_generation SET previous=active, active=building, building=NULL;
    UPDATE vector_config SET needs_reindex=0;`);
}

export function rollbackVectorIndex(env: WeaveEnv): boolean {
  const { db } = env;
  return vectorWrite(env, () => {
    const state = generation(env);
    if (state.building == null && state.previous == null) return false;
    db.exec("DELETE FROM embedding_jobs; DELETE FROM vector_stage; UPDATE vector_generation SET building=NULL;");
    if (state.building == null) db.exec(`DELETE FROM memory_embeddings;
      INSERT INTO memory_embeddings SELECT * FROM vector_previous; DELETE FROM vector_previous;
      UPDATE vector_generation SET active=previous, previous=NULL;`);
    // 回退不擅自切换宿主 provider；不同模型仍由读闸门隔离。
    db.exec("UPDATE vector_config SET needs_reindex=1");
    return true;
  });
}
