import { LEVEL_ORDER, type Level } from "../core/types";
import { countByLevel, getPersona, listCandidates, listConflicts } from "../store/dao";
import type { WeaveEnv } from "../store/db";
import { linkHealth } from "../store/dream-rounds";
import { runHealthCheck, type HealthReport } from "../store/health";
import { getQueueDetail, getQueueStats, type QueueDetail, type QueueStats } from "../store/queue-monitor";
import { SCHEMA_VERSION } from "../store/schema";
import { getEmbeddingConfig, getEmbeddingProvider, getSqliteVecSource, getVectorBackend, getVectorStats } from "../store/vector";
import type { WeaveService } from "./service";

// 扩展诊断信息
export interface StatusReport {
  plugin: string;
  dataDir: string;
  dbFile: string;
  readonly: boolean;
  schemaVersion: number;
  personaVersion: number;
  counts: Record<Level, number>;
  total: number;
  candidatesPending: number;
  conflictsOpen: number;
  strict: boolean;
  paused: boolean;
  pauseReason: string;
  dataDirSource: "config" | "pointer" | "default";
  sectionRegistered: boolean;
  sectionNames: string[];
  lastReloadAt?: number;
  // 向量后端状态
  vectorBackend: "sqlite-vec" | "vectra" | "builtin" | "disabled";
  /** sqlite-vec 来自包内二进制还是 npm 可选依赖；没生效时为 null */
  sqliteVecSource?: "bundled" | "npm" | null;
  vectorStats?: {
    indexed: number;
    pending: number;
    failed: number;
    totalActive: number;
    /** 维度与当前模型不符的旧向量（切模型后需要重建） */
    stale?: number;
  };
  // embedding 配置
  embeddingConfig?: {
    provider: string | null;
    model: string | null;
    dimensions: number;
    updatedAt: number | null;
  } | null;
  /** 注入的 provider（与 DB 配置分开：配置 ≠ 真的注入成功） */
  embeddingProvider?: { provider: string; model: string; dimensions: number } | null;
  /** 语义路当前是否真的会参与召回，以及不参与的原因 */
  vectorRoute?: { enabled: boolean; reason: "ready" | "no-provider" | "no-backend" | "not-configured" | "disabled" };
  /** 自动发现（仅回环）进行到哪一步；失败时带原因 */
  embeddingDiscovery?: {
    status: "pending" | "found" | "none" | "failed";
    message?: string;
    source?: string;
  } | null;
  /**
   * 设置页「保存并测试」表单的预填值。
   * apiKey 只报有无，绝不回显 —— 状态接口对 agent 可读。
   */
  embeddingSettings?: {
    enabled: boolean;
    provider: string | null;
    baseUrl: string;
    model: string;
    dimensions: number | null;
    hasApiKey: boolean;
    timeoutMs: number;
  } | null;
}

type DiagnosticHost = Pick<WeaveService, "env" | "config" | "paused" | "pauseReason" | "dataDirSource" | "sectionNames" | "lastReloadAt">;
type RouteState = () => NonNullable<StatusReport["vectorRoute"]>;

export function startupLinkHealth(env: WeaveEnv): void {
  if (env.readonly) return;
  try {
    linkHealth(env, "dream");
  } catch {
    // 启动体检失败不阻塞宿主。
  }
}

export function status(host: DiagnosticHost, vectorRouteState: RouteState, discovery: StatusReport["embeddingDiscovery"]): StatusReport {
  const counts = countByLevel(host.env);
  const total = LEVEL_ORDER.reduce((s, l) => s + counts[l], 0);

  // 获取向量后端状态
  let vectorBackend: "sqlite-vec" | "vectra" | "builtin" | "disabled" = "disabled";
  let vectorStats: {
    indexed: number;
    pending: number;
    failed: number;
    totalActive: number;
    stale?: number;
  } | undefined;
  try {
    vectorBackend = getVectorBackend(host.env);
    const stats = getVectorStats(host.env);
    vectorStats = {
      indexed: stats.indexed,
      pending: stats.pending,
      failed: stats.failed,
      totalActive: stats.totalActive,
      stale: stats.stale,
    };
  } catch {
    // 向量表尚未创建（旧库 / 只读库）时按 disabled 展示
  }

  // 获取 embedding 配置
  let embeddingConfig: { provider: string | null; model: string | null; dimensions: number; updatedAt: number | null } | null = null;
  try {
    embeddingConfig = getEmbeddingConfig(host.env);
  } catch {
    // 配置表不存在时为 null
  }

  // 注入的 provider 与语义路状态
  const injected = getEmbeddingProvider();
  const route = vectorRouteState();
  // 设置页要预填「保存并测试」的表单；密钥只报有没有，不回显值
  const embCfg = host.config.embedding;

  return {
    plugin: "dsh-mem-weave",
    dataDir: host.env.dataDir,
    dbFile: host.env.dataDir + "/memweave.db",
    readonly: host.env.readonly,
    schemaVersion: SCHEMA_VERSION,
    personaVersion: getPersona(host.env).version,
    counts,
    total,
    candidatesPending: listCandidates(host.env, "pending").length,
    conflictsOpen: listConflicts(host.env, "open").length,
    strict: getPersona(host.env).config.strict === true,
    // 诊断信息
    paused: host.paused,
    pauseReason: host.pauseReason,
    dataDirSource: host.dataDirSource,
    sectionRegistered: host.sectionNames.length > 0,
    sectionNames: host.sectionNames,
    lastReloadAt: host.lastReloadAt || undefined,
    // 向量后端
    vectorBackend,
    // 包内自带的 sqlite-vec 生效时，设置页要能区分「自带的」和「自己装的」
    sqliteVecSource: getSqliteVecSource(),
    vectorStats,
    // embedding 配置
    embeddingConfig,
    embeddingProvider: injected
      ? { provider: injected.provider, model: injected.model, dimensions: injected.dimensions }
      : null,
    vectorRoute: route,
    // 自动发现（本机 → 云）进行到哪一步；设置页据此解释「为什么现在是关键词」
    embeddingDiscovery: discovery,
    // 设置页「保存并测试」表单的预填值（apiKey 只报有无，不回显）
    embeddingSettings: embCfg
      ? {
          enabled: embCfg.enabled !== false,
          provider: embCfg.provider ?? null,
          baseUrl: String(embCfg.baseUrl ?? ""),
          model: String(embCfg.model ?? ""),
          dimensions: Number.isFinite(Number(embCfg.dimensions)) ? Number(embCfg.dimensions) : null,
          hasApiKey: Boolean(embCfg.apiKey),
          timeoutMs: embCfg.timeoutMs ?? 10000,
        }
      : null,
  };
}

export function health(host: DiagnosticHost, vectorRouteState: RouteState): HealthReport {
  const provider = getEmbeddingProvider();
  let backend: "sqlite-vec" | "vectra" | "builtin" | "disabled" = "disabled";
  try {
    backend = getVectorBackend(host.env);
  } catch {
    backend = "disabled";
  }
  const route = vectorRouteState();
  return runHealthCheck(host.env, {
    budget: host.config.budget,
    auditKeepDays: host.config.governance.auditKeepDays,
    vector: {
      provider: provider?.provider ?? null,
      model: provider?.model ?? null,
      dimensions: provider?.dimensions ?? null,
      backend,
      enabled: route.enabled,
      reason: route.reason,
    },
  });
}

export function queues(env: WeaveEnv, detailLimit?: number): QueueStats & { detail?: QueueDetail } {
  const stats = getQueueStats(env);
  return detailLimit === undefined ? stats : { ...stats, detail: getQueueDetail(env, detailLimit) };
}
