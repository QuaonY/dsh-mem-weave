/**
 * 向量索引 Worker
 * 后台任务：
 * - 从 embedding_jobs 队列读取待处理任务
 * - 调用宿主 embedding API 生成向量
 * - 存储到向量后端（sqlite-vec 或 vectra）
 * - 失败重试，遵循 原则（不阻塞主流程）
 */

import type { WeaveEnv } from "./db";
import type { EmbeddingJob, EmbeddingProvider } from "./vector";
import { randomUUID } from "node:crypto";
import { LAYER_TABLES } from "./schema";
import { getEmbeddingProvider, getVectorBackend, getPendingJobs, writeEmbedding } from "./vector";
import { embeddingFingerprint, eligible, finishRebuild, generation, matchesProvider, recoverJobs, vectorWrite, writeFingerprint, writeGeneration } from "./vector-generation";

/** Embedding 生成器接口由 `./vector` 定义，这里保持再导出以免旧导入路径失效 */
export type { EmbeddingProvider };

/** Worker 配置 */
export interface WorkerConfig {
  /** 批次大小 */
  batchSize: number;
  /** 单个任务超时（毫秒） */
  timeoutMs: number;
  /** 最大重试次数 */
  maxRetries: number;
  /** 重试延迟（毫秒） */
  retryDelayMs: number;
}

const DEFAULT_WORKER_CONFIG: WorkerConfig = {
  batchSize: 10,
  timeoutMs: 30000, // 30 秒
  maxRetries: 3,
  retryDelayMs: 5000, // 5 秒
};

// 生成前检查一次，生成后持写锁再次检查；批次里的下一项也可能已经被撤销。
function validSource({ db }: WeaveEnv, job: EmbeddingJob) {
  const table = LAYER_TABLES[job.level];
  return !!table && !!db.prepare("SELECT 1 FROM " + table + " WHERE id=? AND content=? AND " + eligible)
    .get(job.memoryId, job.content);
}

async function processJob(env: WeaveEnv, job: EmbeddingJob, provider: EmbeddingProvider, cfg: WorkerConfig): Promise<keyof Omit<WorkerStats, "processed">> {
  const db = env.db;
  const claim = randomUUID();
  const owner = getEmbeddingProvider();
  const claimed = vectorWrite(env, () => {
    if (!db.prepare(`UPDATE embedding_jobs SET status='processing',claim=?,lease_until=?
      WHERE id=? AND status='pending' AND content=? AND retries=? AND generation=${writeGeneration} AND fingerprint IS ${writeFingerprint}`)
      .run(claim, Date.now() + cfg.timeoutMs + 5000, job.id, job.content, job.retries).changes) return false;
    if (!matchesProvider(env, provider)) {
      db.prepare("UPDATE embedding_jobs SET status='pending',claim=NULL,lease_until=NULL WHERE claim=?").run(claim);
      return false;
    }
    if (!validSource(env, job)) {
      db.prepare("DELETE FROM embedding_jobs WHERE id=?").run(job.id);
      return false;
    }
    return true;
  });
  if (!claimed) return "skipped";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (result: Float32Array | string) => vectorWrite(env, () => {
    if (db !== env.db || !db.prepare(`UPDATE embedding_jobs SET claim=NULL,lease_until=NULL,processed_at=?
        WHERE id=? AND claim=? AND status='processing' AND generation=${writeGeneration} AND fingerprint IS ${writeFingerprint}`).run(Date.now(), job.id, claim).changes) return "skipped" as const;
    if (!validSource(env, job)) {
      db.prepare("DELETE FROM embedding_jobs WHERE id=?").run(job.id);
      return "skipped" as const;
    }
    if (!matchesProvider(env, provider) || (owner === provider && owner !== getEmbeddingProvider())) {
      db.prepare("UPDATE embedding_jobs SET status='pending' WHERE id=?").run(job.id);
      return "skipped" as const;
    }
    if (typeof result === "string") {
      const retry = job.retries + 1 < cfg.maxRetries;
      db.prepare("UPDATE embedding_jobs SET status=?, retries=retries+1, error=? WHERE id=?")
        .run(retry ? "pending" : "failed", result, job.id);
      return retry ? "retried" as const : "failed" as const;
    }
    if (result.length !== provider.dimensions) throw new Error("embedding dimension mismatch");
    writeEmbedding(env, job.memoryId, job.level, result, provider.provider, provider.model, embeddingFingerprint(provider));
    db.prepare("UPDATE embedding_jobs SET status='done',error=NULL,content='' WHERE id=?").run(job.id);
    return "succeeded" as const;
  });
  try {
    if (job.retries >= cfg.maxRetries) return finish("max retries exceeded");
    const embedding = await Promise.race([
      provider.generate(job.content),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), cfg.timeoutMs); }),
    ]);
    return finish(embedding);
  } catch (err) {
    return finish(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** Worker 统计 */
export interface WorkerStats {
  processed: number;
  succeeded: number;
  failed: number;
  retried: number;
  skipped: number;
}

/**
 * 运行向量索引 Worker（处理一批任务）
 * @param env 数据环境
 * @param provider Embedding 生成器；省略时用宿主注入的全局 provider
 * @param config Worker 配置
 * @returns 处理统计
 */
export async function runVectorWorker(
  env: WeaveEnv,
  provider: EmbeddingProvider | null = getEmbeddingProvider(),
  config: Partial<WorkerConfig> = {},
): Promise<WorkerStats> {
  const cfg = { ...DEFAULT_WORKER_CONFIG, ...config };
  const stats: WorkerStats = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    skipped: 0,
  };

  // 检查向量后端
  const backend = getVectorBackend(env);
  if (backend === "disabled") {
    return stats; // 向量功能禁用，跳过
  }

  // 检查 provider
  if (!provider) {
    return stats; // 无 provider，跳过（宿主未实现）
  }

  if (env.readonly || !matchesProvider(env, provider)) return stats;
  recoverJobs(env);
  const connection = env.db;
  const managed = getEmbeddingProvider() === provider;
  for (const job of getPendingJobs(env, cfg.batchSize)) {
    if (connection !== env.db || (managed && getEmbeddingProvider() !== provider)) break;
    const result = await processJob(env, job, provider, cfg);
    stats.processed++;
    stats[result]++;
    if (result === "retried" && cfg.retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, cfg.retryDelayMs));
  }
  if (connection === env.db && generation(env).building != null) vectorWrite(env, () => finishRebuild(env));
  return stats;
}

/**
 * 获取队列状态
 */
export function getQueueStatus(env: WeaveEnv): {
  pending: number;
  processing: number;
  done: number;
  failed: number;
} {
  try {
    const row = env.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) as processing,
           SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) as done,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
         FROM embedding_jobs`,
      )
      .get() as any;

    return {
      pending: row?.pending ?? 0,
      processing: row?.processing ?? 0,
      done: row?.done ?? 0,
      failed: row?.failed ?? 0,
    };
  } catch {
    return { pending: 0, processing: 0, done: 0, failed: 0 };
  }
}

/**
 * 清理已完成的任务（保留最近 N 条）
 */
export function pruneCompletedJobs(env: WeaveEnv, keepRecent: number = 1000): number {
  try {
    const result = env.db
      .prepare(
        `DELETE FROM embedding_jobs
         WHERE (status='done' OR (status='failed' AND NOT EXISTS (SELECT 1 FROM vector_generation WHERE building IS NOT NULL)))
         AND id NOT IN (
           SELECT id FROM embedding_jobs
           WHERE (status='done' OR (status='failed' AND NOT EXISTS (SELECT 1 FROM vector_generation WHERE building IS NOT NULL)))
           ORDER BY processed_at DESC
           LIMIT ?
         )`,
      )
      .run(keepRecent);

    return Number(result.changes);
  } catch {
    return 0;
  }
}

/**
 * 重置失败的任务（用于重试）
 */
export function retryFailedJobs(env: WeaveEnv): number {
  try {
    const result = env.db
      .prepare(
        `UPDATE embedding_jobs
         SET status = 'pending', error = NULL, retries = 0
         WHERE status = 'failed'`,
      )
      .run();

    return Number(result.changes);
  } catch {
    return 0;
  }
}
