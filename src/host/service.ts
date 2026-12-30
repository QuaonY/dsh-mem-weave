/**
 * 忆织 MemWeave —— 服务门面：聚合 dao / govern / render，供 host/tools/rpc 共用
 * （三个写面同源：AI 工具 / CLI / UI 全走这里）
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { contentHash } from "../core/hash";
import { FileLogger, normalizeLevel } from "./logger";
// 画像生成
import {
  DEFAULT_DECAY_FLOOR,
  DEFAULT_DIVERSITY,
  DEFAULT_HALF_LIFE_DAYS,
  DEFAULT_RUMINATION,
  normalizeDecayFloor,
  normalizeHalfLife,
  type DiversityConfig,
  type RankedHit,
  type RuminationConfig,
} from "../core/score";
import {
  DEFAULT_PROMISE,
  type PromiseConfig,
} from "../core/promise";
import { safeZone } from "../core/localdate";
import {
  DEFAULT_CALENDAR,
  resolveTimeZone,
  type CalendarConfig,
} from "../core/calendar";
import { DEFAULT_SEARCH_TERMS, type SearchTermsConfig } from "../core/terms";
import {
  DEFAULT_GROUP_DISTILL,
  undoDistill,
  type GroupDistillConfig,
} from "../store/distill-queue";
import { normalizeProfileConfig, type ProfileConfig } from "../profile/types";
// 隐私保护
import type { PrivacyConfig } from "../privacy/types";
import { DEFAULT_PRIVACY_CONFIG } from "../privacy/types";
import { SensitivityDetector } from "../privacy/detector";
import { redactMemoryEntry, redactText } from "../privacy/redact";
// 冲突解决
import type { ConflictConfig, MemoryConflict, ConflictResolveOptions, ConflictDetectionResult } from "../conflict/types";
import { DEFAULT_CONFLICT_CONFIG } from "../conflict/types";
import { ConflictDetector } from "../conflict/detector";

import type { BackupConfig, BackupOptions, BackupResult, BackupInfo, RestoreOptions, RestoreResult, VerificationResult } from "../backup/types";
import { DEFAULT_BACKUP_CONFIG } from "../backup/types";
import { BackupManager } from "../backup/manager";

/** 全局待整理队列：允许会话空闲时主动处理 */
export interface CurateConfig {
  enabled: boolean;
  autoProcess: boolean;
  promptOncePerDay: boolean;
}
export const DEFAULT_CURATE: CurateConfig = { enabled: true, autoProcess: true, promptOncePerDay: true };
import type { PromiseState } from "../core/types";
import {
  DEFAULT_AUTOLINK,
  RECALL_LOG_KEEP_DAYS,
  autoLink,
  jaccard,
  pruneRecallLog,
  type AutoLinkConfig,
} from "../store/link";
import { mergeAliasGroups, tokenize } from "../core/tokenize";
import {
  DEFAULT_BUDGET,
  LEVEL_ORDER,
  type Actor,
  type BudgetConfig,
  type ErrCode,
  type Level,
  type MemoryEntry,
  type PersonaConfig,
  type PersonaRow,
  type RenderResult,
  type Verdict,
} from "../core/types";
import type { WeaveEnv } from "../store/db";
import { exportHistory } from "../store/history";
import { ensureSchema } from "../store/migrate";
import { type LeaseGuard } from "../store/lease";
import {
  addAudit,
  defaultPersona,
  findConflictingSemanticKey,
  getInjectState,
  getLedger,
  listLedgerSessions,
  getLinks,
  getMemory,
  getPersona,
  existingRevision,
  insertCandidate as insertCandidateRow,
  listCandidates,
  listConflicts,
  listMemory,
  listPersonaHistory,
  newId,
  queryAudit,
  updatePersona,
  type AuditRow,
  type CandidateRow,
  type ConflictRow,
  type InjectState,
  type LedgerRow,
  type PersonaHistoryRow,
  type UndoRow,
} from "../store/dao";
import { exportMemories, importScan, importRun, rollbackImport } from "./backup/import";
import { similar, type WriteInput, type WriteOutcome } from "../store/govern";
import {
  clearMirror,
  renderLine,
  renderPersonaLines,
  rebuildMirror,
  type MirrorConfigLike,
  type MirrorReport,
} from "../store/mirror";
import {
  type DreamConfigLike,
  type DreamReport,
  type DreamStateRow,
} from "../store/dream";
import {
  type QuoteHit,
  type QuoteSyncReport,
} from "../store/quote";
import { DEFAULT_EMOTION, DEFAULT_INTENT, detectIntent, residueFloor, type EmotionConfig, type IntentConfig } from "../core/intent";
import {
  DEFAULT_BOOST,
  DEFAULT_CORECALL,
  DEFAULT_DISTILL,
  DEFAULT_MAX_CANDIDATES,
  DEFAULT_STALE_ASK_DAYS,
  undoDreamC,
  type BoostConfig,
  type CoRecallConfig,
  type DistillConfig,
} from "../store/dream-rounds";
// 短期上下文 Offload
import { OffloadManager, DEFAULT_OFFLOAD_CONFIG, type OffloadConfig } from "../offload";
// L2 场景块
import { SceneManager, DEFAULT_SCENE_CONFIG, type SceneAggregationConfig } from "../scene";
// 多模型 Persona
import {
  DEFAULT_MULTI_PERSONA_CONFIG,
  type MultiPersonaConfig,
  type SessionPersona,
  type SessionPersonaOverrides,
} from "../persona";
// 向量后端与可选依赖改为静态导入 / 统一加载器
import { vectorWrite, matchesProvider } from "../store/vector-generation";
import {
  beginRebuild,
  clearAllVectorsAsync,
  detectBestBackend,
  getVectorGeneration,
  getEmbeddingConfig as getEmbeddingConfigStore,
  getEmbeddingProvider as getEmbeddingProviderStore,
  getSqliteVecSource,
  getVectorBackend,
  getVectorConfig as getVectorConfigStore,
  getVectorStats,
  resetBackendDetection,
  searchSimilar as searchSimilarStore,
  setEmbeddingProvider as setEmbeddingProviderStore,
  setVectorConfig,
  updateEmbeddingConfig as updateEmbeddingConfigStore,
  type EmbeddingProvider,
} from "../store/vector";
import {
  getQueueStatus,
  pruneCompletedJobs,
  retryFailedJobs,
  runVectorWorker as runVectorWorkerStore,
} from "../store/vector-worker";
import { optionalDepStatus } from "../store/vector-loader";
import {
  createHttpEmbeddingProvider,
  createLocalHashEmbeddingProvider,
  discoverEmbeddingConfig,
  embeddingDiscoveryEnabled,
  isLoopbackEmbeddingUrl,
  LOCAL_HASH_DIMENSIONS,
  LOCAL_HASH_MODEL,
  LOCAL_HASH_PROVIDER,
  probeEmbeddingConfig,
  resolveEmbeddingConfig,
  type DiscoveredEmbeddingConfig,
  type EmbeddingDiscoveryOptions,
  type HttpEmbeddingConfig,
} from "../store/embedding";
import {
  createLocalModelEmbeddingProvider,
  getLocalModel,
  localModelReady,
  LOCAL_MODELS,
  LOCAL_MODEL_DIMENSIONS,
  LOCAL_MODEL_ID,
  LOCAL_MODEL_PROVIDER,
} from "../store/local-model";

/** 接受后要真正写进记忆的 L2 写入候选（把关分流过来的） */
import { CandidateDecisions } from "./govern/candidates";
import { bumpRelation as bumpRelationStore, type RelationPatch, type RelationResult } from "../store/relation";
import { LAYER_TABLES, SCHEMA_VERSION } from "../store/schema";
import type { HealthReport } from "../store/health";
import type { QueueDetail, QueueStats } from "../store/queue-monitor";
import { getMemoryDetail, type MemoryDetail } from "../store/evidence-tracker";
// 召回实现搬到 ./recall（纯搬迁，行为不变），这里继续对外导出同一组符号
import {
  RECALL_PREFILTER_LIMIT,
  clearDocTokenCache,
  recallDetail,
  recallEntries,
  recallEntriesAsync,
} from "./recall";
export { RECALL_PREFILTER_LIMIT, clearDocTokenCache, recallDetail, recallEntries, recallEntriesAsync };

// 隐私查询与冲突治理搬到 ./govern（纯搬迁，行为不变）
import {
  detectConflicts as governDetectConflicts,
  detectSensitiveInfo as governDetectSensitive,
  getSensitiveTypes as governSensitiveTypes,
  hasSensitiveInfo as governHasSensitive,
  listConflicts as listConflictRows,
  listSensitiveMemories,
  markMemorySensitive,
  resolveMemoryConflict as governResolveConflict,
  setMemorySensitive,
} from "./govern";

// dream 管线与待整理队列搬到 ./dream（纯搬迁，行为不变）
import {
  CuratePrompter,
  backlog as dreamBacklog,
  backlogCounts as dreamBacklogCounts,
  consolidate as dreamConsolidate,
  dreamCfg as dreamCfgOf,
  dreamStatus as dreamStatusOf,
  maybeDream as dreamMaybeDream,
  pruneGovernanceLogs as dreamPruneGovernanceLogs,
  pruneRecallLog as dreamPruneRecallLog,
  pruneUndoContent as dreamPruneUndoContent,
  submitDistill as dreamSubmitDistill,
} from "./dream";

// 库位置与备份恢复搬到 ./backup（纯搬迁，行为不变）
import {
  backupNow as backupNowOf,
  createBackup as createBackupOf,
  dataLocation as dataLocationOf,
  deleteBackup as deleteBackupOf,
  listBackupsEnhanced as listBackupsEnhancedOf,
  persistSettings as persistSettingsOf,
  relocate as relocateData,
  restoreBackupEnhanced as restoreBackupEnhancedOf,
  verifyBackup as verifyBackupOf,
} from "./backup";

// 注入装配与原文索引搬到 ./render（纯搬迁，行为不变）
import {
  SessionRenderState,
  preview as previewOf,
  previewWithContext as previewWithContextOf,
  promiseLines as promiseLinesOf,
  quoteLookup as quoteLookupOf,
  quoteSessionsDir as quoteSessionsDirOf,
  refreshQuoteIndex as refreshQuoteIndexOf,
  renderPersona as renderPersonaOf,
  renderTurn as renderTurnOf,
  renderTurnAsync as renderTurnAsyncOf,
  snapshotItems as snapshotItemsOf,
} from "./render";

// 写入主链、修订归档与撤销搬到 ./write（纯搬迁，行为不变）
import {
  annotate as writeAnnotate,
  archive as writeArchive,
  forget as writeForget,
  remember as writeRemember,
  restore as writeRestore,
  revise as writeRevise,
  setAnchor as writeSetAnchor,
  setFlash as writeSetFlash,
  setTerms as writeSetTerms,
  settlePromise as writeSettlePromise,
  termsSensitive as writeTermsSensitive,
  undo as writeUndo,
  undoList as writeUndoList,
  type WriteHost,
} from "./write";
import * as presets from "./persona-presets";
export { sanitizePresetPayload } from "./persona-presets";
import { SessionPersonas } from "./session-personas";
import { MemoryActivity } from "./memory-activity";
import * as background from "./background-lease";
import * as diagnostics from "./diagnostics";
import type { StatusReport } from "./diagnostics";
export type { StatusReport } from "./diagnostics";

export interface WeaveConfig {
  dataDir: string;
  promptLang: "zh" | "en";
  strict: boolean;
  quote: { enabled: boolean; indexDays: number; sessionsDir?: string };
  mirror: { enabled: boolean; rebuildDebounceMs: number; maxFileKb: number; maxLines: number; dir?: string };
  dream: DreamConfigLike;
  budget: BudgetConfig;
  /** 附录 A memory.hitTopK：每消息注入的召回命中条数（S3） */
  memory: { hitTopK: number };
  /** 附录 A recall：路由与融合参数（routes/rrfK/weights/synonymsFile） */
  recall: {
    routes: string[];
    rrfK: number;
    weights: { keyword: number; semantic: number; link: number };
    synonymsFile?: string;
    /** 语义路的最小余弦：本地小模型的相关度普遍落在 0.45–0.6，0.5 会整段被丢掉 */
    semanticMinScore?: number;
    diversity: DiversityConfig;
    rumination: RuminationConfig;
    /** recall_log 保留天数 */
    logKeepDays: number;
    /** 仅等价测试用，界面不展示 */
    legacyAccessBonus: boolean;
    intent: IntentConfig;
  };
  emotion: EmotionConfig;
  promise: PromiseConfig;
  calendar: CalendarConfig;
  /** S1 */
  searchTerms: SearchTermsConfig;
  /** 会话内归纳（与 lifecycle.distill 的 项目摘要是两件事） */
  distill: GroupDistillConfig;
  /** 待整理队列 */
  curate: CurateConfig;
  links: { autoLink: AutoLinkConfig; coRecall: CoRecallConfig };
  /** 文件日志；dir 留空为 <dataDir>/logs */
  log: { dir: string; maxFileMb: number; keepDays: number };
  /** 设置页「日志级别」 */
  logLevel?: string;
  /** 连续工具调用后提示反思 */
  reflect: { enabled: boolean; afterToolSteps: number };
  /** 压缩后重放 */
  replay: { enabled: boolean };
  write: {
    autoMemory?: boolean;
    surprise: { enabled: boolean };
    sourceWeight: { enabled: boolean };
    containment: { enabled: boolean; jaccard: number; containment: number };
  };
  /** 附录 A lifecycle：衰减与冷合并策略 */
  lifecycle: {
    halfLifeDays: Record<Level, number>;
    /** 衰减下限（0 = 不设下限，恢复 之前的纯指数衰减） */
    decayFloor: number;
    coldMemoryMonths: number;
    mergeOnDream: boolean;
    autoDream: boolean;
    boost: BoostConfig;
    /** stale 持续天数达到后询问归档 */
    staleAskDays: number;
    distill: DistillConfig;
    /** 每次 dream 最多新增候选 */
    maxCandidatesPerDream: number;
  };
  /** 附录 A governance：写入治理与撤销窗口 */
  governance: {
    autoAcceptLowRisk: boolean;
    undoWindowHours: number;
    requireConfirmFor: string[];
    sensitivePatterns?: string[] | "default";
    /** 用户关闭的内置敏感规则 id（凭据类锁定规则不可关闭） */
    disabledSensitive?: string[];
    /** 轮后通知：每轮结束后在对话里显示本轮写入/整理概况 */
    turnNotice?: { enabled: boolean };
    /** 审计日志保留天数 */
    auditKeepDays?: number;
    /** 预算账本保留天数 */
    budgetKeepDays?: number;
    /** 撤销日志保留天数（超出 undoWindowHours 后可删除） */
    undoKeepDays?: number;
    /** 候选池保留天数（已决裁或已合并的候选） */
    candidateKeepDays?: number;
    /** 冲突记录保留天数 */
    conflictKeepDays?: number;
  };
  /** 用户画像 */
  profile?: ProfileConfig;
  /** 短期上下文 offload */
  offload?: OffloadConfig;
  /** L2 场景块 */
  scene?: SceneAggregationConfig;
  /** 多模型 persona */
  multiPersona?: MultiPersonaConfig;
  /** 隐私与敏感信息保护 */
  privacy?: PrivacyConfig;
  /** 记忆冲突解决 */
  conflict?: ConflictConfig;
  /** 备份恢复完整性 */
  backup?: BackupConfig;
  /**
   * 宿主 embedding 能力（OpenAI 兼容 HTTP）。
   * 不配置 = 向量主路径保持停用；配置后语义路参与融合，并在状态/健康检查里显式呈现。
   */
  embedding?: Partial<HttpEmbeddingConfig>;
  [k: string]: unknown;
}

/** 默认时区跟随运行环境；拿不到就用 UTC（面向全球用户，不写死 Asia/Shanghai） */
function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function defaultConfig(dataDir: string): WeaveConfig {
  return {
    dataDir,
    promptLang: "zh",
    strict: false,
    quote: { enabled: true, indexDays: 90 },
    mirror: {
      enabled: true,
      rebuildDebounceMs: 60000,
      maxFileKb: 25,
      maxLines: 400,
      dir: join(dataDir, "mirror"),
    },
    dream: {
      enabled: true,
      idleMinutes: 180,
      timezone: systemTimeZone(),
      peakHours: [[9, 12], [14, 18]],
      leaseHours: 6,
      maxFailures: 3,
    },
    budget: { ...DEFAULT_BUDGET },
    memory: { hitTopK: DEFAULT_BUDGET.recallMaxItems },
    recall: {
      routes: ["keyword", "link", "semantic"],
      rrfK: 60,
      weights: { keyword: 1.0, semantic: 0.8, link: 0.5 },
      // 0.5 是给 OpenAI 这类大模型的；bge-small-zh 这类 512 维小模型相关度普遍低一截
      // 实测 107 条真实记忆里相关条目在 0.45–0.62，卡 0.5 会只剩一两条。
      semanticMinScore: 0.42,
      diversity: { ...DEFAULT_DIVERSITY, factors: [...DEFAULT_DIVERSITY.factors] },
      rumination: { ...DEFAULT_RUMINATION },
      logKeepDays: RECALL_LOG_KEEP_DAYS,
      legacyAccessBonus: false,
      intent: { ...DEFAULT_INTENT, rules: DEFAULT_INTENT.rules.map((r) => ({ ...r, words: [...r.words] })) },
    },
    emotion: { ...DEFAULT_EMOTION, residue: { ...DEFAULT_EMOTION.residue! } },
    promise: { ...DEFAULT_PROMISE },
    calendar: { ...DEFAULT_CALENDAR },
    searchTerms: { ...DEFAULT_SEARCH_TERMS },
    distill: { ...DEFAULT_GROUP_DISTILL },
    curate: { ...DEFAULT_CURATE },
    links: { autoLink: { ...DEFAULT_AUTOLINK }, coRecall: { ...DEFAULT_CORECALL } },
    log: { dir: "", maxFileMb: 5, keepDays: 7 },
    logLevel: "info",
    reflect: { enabled: true, afterToolSteps: 7 },
    replay: { enabled: true },
    write: {
      autoMemory: true,
      surprise: { enabled: true },
      sourceWeight: { enabled: true },
      containment: { enabled: true, jaccard: 0.6, containment: 0.78 },
    },
    lifecycle: {
      // 附录 A：rules 0 = 不衰减（∞）
      halfLifeDays: { ...DEFAULT_HALF_LIFE_DAYS },
      // 老条目保留 10% 权重，不被指数衰减抹成噪声
      decayFloor: DEFAULT_DECAY_FLOOR,
      coldMemoryMonths: 6,
      mergeOnDream: true,
      autoDream: true,
      boost: { ...DEFAULT_BOOST },
      staleAskDays: DEFAULT_STALE_ASK_DAYS,
      distill: { ...DEFAULT_DISTILL },
      maxCandidatesPerDream: DEFAULT_MAX_CANDIDATES,
    },
    governance: {
      autoAcceptLowRisk: true,
      undoWindowHours: 24,
      requireConfirmFor: ["rules", "soul", "persona", "delete"],
      sensitivePatterns: "default",
      turnNotice: { enabled: true },
      auditKeepDays: 90,
      budgetKeepDays: 30,
      undoKeepDays: 30,
      candidateKeepDays: 90,
      conflictKeepDays: 90,
    },
    profile: normalizeProfileConfig(undefined),
    offload: { ...DEFAULT_OFFLOAD_CONFIG },
    scene: { ...DEFAULT_SCENE_CONFIG },
    multiPersona: { ...DEFAULT_MULTI_PERSONA_CONFIG },
    privacy: { ...DEFAULT_PRIVACY_CONFIG },
    conflict: { ...DEFAULT_CONFLICT_CONFIG },
    backup: { ...DEFAULT_BACKUP_CONFIG },
  };
}

/** 硬规则：预设卡导出永远不含记忆类数据 */
export class WeaveService {
  readonly env: WeaveEnv;
  config: WeaveConfig;
  /** 记忆库目录来自哪里：插件配置 / 设置页指定 / 默认 */
  dataDirSource: "config" | "pointer" | "default" = "default";
  /** 设置页「恢复默认」用的出厂值（openService 填入；直接 new 时退回内置默认） */
  defaults: WeaveConfig | null = null;
  /** 互斥暂停：只写库不注入 */
  paused = false;
  /**
   * 跨进程后台租约（`openService` 装配；直接 new WeaveService 时为 null）。
   * 为 null 表示「没有多进程概念」，后台任务照常跑（CLI / 单测场景）。
   */
  backgroundLease: LeaseGuard | null = null;

  /** 「立即 reload 并生效」：宿主装配时注册的段位重装配回调 */
  reloadHook: (() => void) | null = null;
  /** recall.synonymsFile 缓存（按 mtime 失效） */
  private aliasFileCache = new Map<string, { mtime: number; groups: string[][] }>();
  pauseReason = "";
  /** weave_* 工具注册结果（宿主装配时填写；自检与总览用） */
  toolStatus: { registered: string[]; failed: string[]; lastError: string } = { registered: [], failed: [], lastError: "" };
  /** 宿主装配时注入的 warn（写入附加步骤失败等，不阻塞） */
  warn: ((m: string) => void) | null = null;
  /**
   * 宿主注入的 LLM 调用（system, user => 文本）。
   * 当前没有默认 provider；为 null 时 weave_extract 显式返回 E_UNAVAILABLE，而不是假装「没有新记忆」。
   */
  llmCall: ((system: string, user: string) => Promise<string>) | null = null;
  /** 文件日志 */
  logger: FileLogger | null = null;
  /** systemPrompt 段位注册状态 */
  sectionNames: string[] = [];
  /** 工具调用预算（每轮每工具的调用次数限制） */
  private toolCallBudget = new Map<string, { limit: number; used: Map<string, number> }>();
  /** 当前轮次标识（用于重置预算） */
  private currentTurnId: string | null = null;
  lastReloadAt: number = 0;
  /** Offload 管理器 */
  private offloadManager: OffloadManager | null = null;
  /** 场景块管理器 */
  private sceneManager: SceneManager | null = null;
  /** Persona 管理器 */
  private readonly sessionPersonas = new SessionPersonas();
  /** 敏感信息检测器 */
  private sensitivityDetector: SensitivityDetector | null = null;
  /** 冲突检测器 */
  private conflictDetector: ConflictDetector | null = null;
  /** 备份管理器 */
  /** 备份引擎：host/backup 的模块函数需要它（起公开只读用途） */
  backupManager: BackupManager | null = null;

  attachLogger(now?: () => number): FileLogger {
    const lc = this.config.log ?? { dir: "", maxFileMb: 5, keepDays: 7 };
    this.logger = new FileLogger({
      dir: lc.dir && lc.dir.trim() ? lc.dir : join(this.env.dataDir, "logs"),
      level: normalizeLevel(this.config.logLevel),
      maxFileMb: lc.maxFileMb,
      keepDays: lc.keepDays,
      now,
    });
    return this.logger;
  }
  // null 表示该会话本轮因暂停跳过，不能回退到持久化的上次注入。
  private readonly badgeTurns = new Map<string, number | null>();

  skippedInjection(sessionId: string): boolean {
    return this.badgeTurns.get(sessionId) === null;
  }

  badgeChars(sessionId: string): number | undefined {
    if (!sessionId || this.skippedInjection(sessionId)) return undefined;
    return this.badgeTurns.get(sessionId) ?? this.injectState(sessionId)?.injectChars;
  }

  recordBadgeChars(sessionId: string, chars: number | null): void {
    this.badgeTurns.delete(sessionId);
    this.badgeTurns.set(sessionId, chars);
    if (this.badgeTurns.size > 500) this.badgeTurns.delete(this.badgeTurns.keys().next().value!);
  }

  beginTurn(sessionId: string, hostTurn?: number, step?: number): number {
    return this.renderState.beginTurn(sessionId, hostTurn, step);
  }

  recentWriteItems(sessionId: string): number {
    return this.renderState.recentWriteItems(sessionId);
  }

  currentTurn(sessionId: string): number | undefined {
    return this.renderState.currentTurn(sessionId);
  }

  constructor(env: WeaveEnv, config: WeaveConfig) {
    this.env = env;
    // 衰减参数只有一份口径。settings.json 可手改，旧版本也可能缺键或写坏值
    // 在入口归一化一次，之后所有召回路径都读 this.config，不再各自兜底。
    this.config = {
      ...config,
      profile: normalizeProfileConfig(config.profile),
      lifecycle: {
        ...config.lifecycle,
        halfLifeDays: normalizeHalfLife(config.lifecycle?.halfLifeDays),
        decayFloor: normalizeDecayFloor(config.lifecycle?.decayFloor),
      },
    };
    // 初始化 offload 管理器
    if (config.offload?.enabled) {
      this.offloadManager = new OffloadManager(env.dataDir, config.offload);
    }
    // 初始化场景块管理器
    if (config.scene?.enabled) {
      this.sceneManager = new SceneManager(env.dataDir, config.scene, env);
    }
    // 初始化 persona 管理器（改配置后由 syncMultiPersona 同步，不必重启）
    this.syncMultiPersona();
    // 初始化敏感信息检测器
    if (config.privacy?.enabled) {
      this.sensitivityDetector = new SensitivityDetector();
    }
    // 初始化冲突检测器
    if (config.conflict?.enabled) {
      this.conflictDetector = new ConflictDetector();
    }
    // 初始化备份管理器
    if (config.backup?.enabled) {
      this.backupManager = new BackupManager(env, SCHEMA_VERSION);
    }
  }

  /** 插件启动时体检一次关联网（只读库跳过；失败不阻塞） */
  startupLinkHealth(): void {
    return diagnostics.startupLinkHealth(this.env);
  }

  // ---------- 状态 ----------

  status(): StatusReport {
    return diagnostics.status(this, () => this.vectorRouteState(), this.embeddingDiscoveryStatus);
  }

  /**
   * 语义路是否真的可用。
   * 四个条件缺一不可，顺序按「用户能不能修」排：
   * - 配置了 embedding（provider 已注入）；
   * - 向量后端可用（不是 `disabled`：内置 sqlite-vec / builtin 默认就有）；
   * - vector_config.enabled（可用 ≠ 开启）；
   * - recall.routes 含 semantic，或 embedding 配置显式开启。
   */
  private vectorRouteState(): { enabled: boolean; reason: "ready" | "no-provider" | "no-backend" | "not-configured" | "disabled" } {
    // 用户明确关掉开关：理由要写「已关闭」，不能和「从来没配过」混为一谈
    if (this.config.embedding?.enabled === false) return { enabled: false, reason: "disabled" };
    if (!this.config.embedding) return { enabled: false, reason: "not-configured" };
    if (!getEmbeddingProviderStore()) return { enabled: false, reason: "no-provider" };
    let backend: string = "disabled";
    try {
      backend = getVectorBackend(this.env);
    } catch {
      backend = "disabled";
    }
    if (backend === "disabled") return { enabled: false, reason: "no-backend" };
    let enabled = false;
    try {
      enabled = getVectorConfigStore(this.env)?.enabled === true;
    } catch {
      enabled = false;
    }
    if (!enabled) return { enabled: false, reason: "disabled" };
    return { enabled: true, reason: "ready" };
  }

  // ---------- 人格 ----------

  persona(): PersonaRow {
    return getPersona(this.env);
  }

  /**
   * 获取带会话覆盖的 persona 配置
   */
  getPersonaForSession(sessionId?: string, base?: PersonaConfig): PersonaConfig {
    return this.sessionPersonas.getPersonaForSession(this, sessionId, base);
  }

  /** persona 版本历史（版本页：列表 + 前端 diff + 回滚） */
  personaHistory(limit = 50): PersonaHistoryRow[] {
    return listPersonaHistory(this.env, limit);
  }

  async updatePersona(
    patch: Partial<PersonaConfig>,
    actor: string,
    expectedVersion?: number,
  ): Promise<{ ok: boolean; version?: number; code?: ErrCode; current?: number }> {
    // updatePersona 使用 withWrite 包装事务
    const r = await this.env.withWrite(() => updatePersona(this.env, patch, actor, expectedVersion));
    this.scheduleMirror();
    // persona 更新后自动 reload S1
    if (r.ok) this.reloadPersona();
    return r;
  }

  private reloadPersona(): void {
    if (this.reloadHook) {
      try {
        this.reloadHook();
      } catch (e) {
        this.warn?.("persona reload failed: " + String(e));
      }
    }
  }

  renderPersona(modelHint?: string): { prefix: string; thinking: string; suffix: string; blocks: string[]; warn: string[] } {
    return renderPersonaOf(this, modelHint);
  }

  preview(modelHint?: string): RenderResult {
    return previewOf(this, modelHint);
  }

  /** 真实预览 - 模拟实际注入场景（包括 delta、召回、S3） */
  previewWithContext(params?: {
    modelHint?: string;
    sessionId?: string;
    query?: string;
    first?: boolean;
  }): RenderResult {
    return previewWithContextOf(this, params);
  }

  /** S2 快照取材：soul / user / rules / project 的 active 条目 + tier=core 的 fact/lesson/topic（open 冲突双方便都不注入） */
  snapshotItems(): MemoryEntry[] {
    return snapshotItemsOf(this);
  }

  // ---------- 隐私与敏感信息----------

  /**
   * 检测文本中的敏感信息
   */
  detectSensitiveInfo(text: string): import("../privacy/types").SensitiveInfo[] {
    return governDetectSensitive(this.sensitivityDetector, this.config.privacy, text);
  }

  /**
   * 检查文本是否包含敏感信息
   */
  hasSensitiveInfo(text: string): boolean {
    return governHasSensitive(this.sensitivityDetector, this.config.privacy, text);
  }

  /**
   * 获取敏感信息类型列表
   */
  getSensitiveTypes(text: string): string[] {
    return governSensitiveTypes(this.sensitivityDetector, this.config.privacy, text);
  }

  /**
   * 标记记忆为敏感（内部方法）
   */
  private markMemoryAsSensitiveInternal(id: string, level: Level): void {
    markMemorySensitive(this.env, id, level);
  }

  /**
   * 标记或取消标记记忆为敏感（公开方法，设置页手动操作）。
   * 校验层名与条目实际所在层。此前 `level` 被直接拿去索引 `LAYER_TABLES`
   * 传错层名会拼出 `UPDATE undefined ...`（报错含糊），层名合法但条目在别的层
   * 则静默更新 0 行 —— 界面显示成功，实际没有任何变化。
   */
  markMemoryAsSensitive(
    id: string,
    level: Level,
    sensitive = true,
  ): { ok: boolean; code?: ErrCode; message?: string } {
    if (!LAYER_TABLES[level]) {
      return { ok: false, code: "E_VALID", message: "unknown level: " + String(level) };
    }
    const entry = this.getMemory(id);
    if (!entry) return { ok: false, code: "E_VALID", message: "memory not found: " + id };
    if (entry.level !== level) {
      return { ok: false, code: "E_VALID", message: `memory ${id} is in ${entry.level}, not ${level}` };
    }
    setMemorySensitive(this.env, id, level, sensitive);
    return { ok: true };
  }

  /**
   * 获取所有敏感记忆
   */
  getSensitiveMemories(level?: Level, limit = 100): MemoryEntry[] {
    return listSensitiveMemories(this.env, level, limit);
  }

  // ---------- 冲突解决----------

  /**
   * 检测记忆冲突
   */
  detectConflicts(): ConflictDetectionResult {
    return governDetectConflicts(
      this.env,
      this.conflictDetector,
      this.config.conflict,
      this.logger,
    );
  }

  /**
   * 获取冲突列表
   */
  getConflicts(status?: "pending" | "resolved" | "ignored"): MemoryConflict[] {
    return listConflictRows(this.env, status);
  }

  /**
   * 解决冲突
   * @returns The merged memory ID if resolution is "merge", otherwise undefined
   */
  resolveMemoryConflict(conflictId: number, options: ConflictResolveOptions): string | undefined {
    return governResolveConflict(this.env, conflictId, options);
  }

  /**
   * 合并冲突记忆（便捷方法）
   * @returns The merged memory ID
   */
  mergeConflictingMemories(conflictId: number, mergedContent: string): string | undefined {
    return this.resolveMemoryConflict(conflictId, {
      resolution: "merge",
      merged_content: mergedContent,
      reason: "manual merge",
    });
  }

  /** 写入口的宿主角（模块函数不直接持有 WeaveService） */
  private writeDeps(): WriteHost {
    return {
      env: this.env,
      config: this.config,
      warn: this.warn,
      logger: this.logger,
      sensitivityDetector: this.sensitivityDetector,
      timeZone: () => this.timeZone(),
      persona: () => this.persona(),
      listMemory: (f) => this.listMemory(f),
      fileAliasGroups: () => this.fileAliasGroups(),
      noteSessionWrite: (sessionId, id) => this.noteSessionWrite(sessionId, id),
      markSensitiveOnWrite: (id, level) => this.markMemoryAsSensitiveInternal(id, level),
      scheduleMirror: () => this.scheduleMirror(),
    };
  }

  // ---------- 记忆 ----------

  async remember(
    input: WriteInput,
    actor: Actor,
    meta?: {
      sessionId?: string;
      turn?: number;
      violatesContract?: string;
      /** 写入方给的情绪值 */ valence?: number;
      arousal?: number;
      /** 约定到期（绝对时间：UTC 毫秒或 ISO 字符串） */ dueAt?: number | string;
      promiseLabel?: string;
      /** 日历锚点 */ anchor?: unknown;
      /** 检索词 */ searchTerms?: unknown;
    },
  ): Promise<WriteOutcome> {
    return writeRemember(this.writeDeps(), input, actor, meta);
  }

  /**
   * 记下情绪值；arousal ≥ flashArousal 且今天的闪光灯没到上限 → flash=1。
   * 超出上限按 0 处理并记审计。emotion 关着时什么都不写。
   */


  /** 写约定字段；返回 warn（字段被拒）或 null */




  /** 写锚点字段；返回 warn 或 null */


  /**
   * 写入后附加检索词（过完四级把关之后）。
   * merged = 合并命中：与目标已有检索词取并集截到上限。返回 warn 文本（丢词原因）。
   */


  /** 检索词敏感词检查沿用写入把关的配置（"default" = 只用内置规则） */
  private termsSensitive(): { custom?: string[]; disabled?: string[] } {
    return writeTermsSensitive(this.config);
  }

  /** 设置页编辑检索词（整体替换；空数组 = 清空）；可撤销 */
  setTerms(id: string, raw: unknown, actor: string): { ok: boolean; code?: ErrCode; message?: string; searchTerms?: string[]; warn?: string } {
    return writeSetTerms(this.writeDeps(), id, raw, actor);
  }

  /**
   * weave_annotate 批量补词。只补 / 替换检索词，不改正文；
   * 整批写一条撤销台账（24 小时内可撤销）。
   */
  annotate(
    items: unknown,
    actor: string,
  ): { ok: boolean; code?: ErrCode; message?: string; updated: string[]; skipped: Array<{ id: string; reason: string }>; warn?: string; undoId?: string } {
    return writeAnnotate(this.writeDeps(), items, actor);
  }

  // ---------- 待整理队列（S1 待补检索词 + S2 待归纳） ----------

  /** 待归纳组：open 且成员仍可用、且没有挂着待审的低覆盖率候选 */


  /** 两类待整理的数量（S3 提示与设置页用） */
  backlogCounts(): { terms: number; groups: number } {
    return dreamBacklogCounts(this);
  }

  /** weave_backlog：最多 20 条待补检索词 + 3 组待归纳（正文按数据给出） */
  backlog(): {
    terms: Array<{ id: string; level: Level; content: string }>;
    groups: Array<{ groupId: string; reason: string | null; members: Array<{ id: string; level: Level; content: string }> }>;
    counts: { terms: number; groups: number };
  } {
    return dreamBacklog(this);
  }

  /**
   * S2 weave_distill：提交归纳或跳过。
   * 敏感词拒绝；低覆盖默认跳过并保留原文，显式严格策略才送审。
   * 成员建 merged 边并归档，写撤销台账。
   */
  async submitDistill(
    a: { groupId: string; summary?: string; keywords?: string[]; searchTerms?: unknown; skip?: boolean },
    actor: string,
  ): Promise<{ ok: boolean; code?: ErrCode; message?: string; id?: string; verdict?: string; candidateId?: string; coverage?: number; undoId?: string; warn?: string }> {
    const finish = a.skip ? undefined : this.activity.begin();
    let success: boolean | "checked" | "pending" = false;
    try {
      const result = await dreamSubmitDistill({
        env: this.env,
        config: this.config,
        writeHost: this.writeDeps(),
        termsSensitive: () => this.termsSensitive(),
        scheduleMirror: () => this.scheduleMirror(),
      }, a, actor);
      success = !result.ok ? false : result.verdict === "skipped" ? "checked" : result.verdict === "pending" ? "pending" : true;
      return result;
    } finally { finish?.(success); }
  }

  readonly activity = new MemoryActivity();
  private organizing = false;

  async organizeAfterTurn(): Promise<void> {
    if (this.organizing || this.paused || this.env.readonly || !this.getEmbeddingProvider() ||
        !this.canRunBackground() || !this.getVectorQueueStatus().pending) return;
    this.organizing = true;
    const finish = this.activity.begin();
    let success: boolean | "checked" = false;
    try {
      const stats = await this.pumpVectorQueue(1);
      success = stats.failed ? false : stats.succeeded ? true : "checked";
    } finally {
      this.organizing = false;
      finish(success);
    }
  }

  private curateSnap = new CuratePrompter();

  /** S3 末尾的【待整理】一行；不该出现时返回空串 */
  curateLine(sessionId: string, now: number = Date.now()): string {
    return this.curateSnap.line(this, sessionId, now);
  }

  /** 设置页加 / 删锚点；可撤销 */
  setAnchor(id: string, anchor: unknown, actor: string): { ok: boolean; code?: ErrCode; message?: string } {
    return writeSetAnchor(this.writeDeps(), id, anchor, actor);
  }

  /**
   * 结算约定（weave_promise / 设置页 / 候选裁决）。
   * kept / broken：改状态；extend：换新的到期日（照常校验）。AI 调用写审计，可撤销。
   */
  settlePromise(
    id: string,
    outcome: "kept" | "broken" | "extend",
    actor: string,
    dueAt?: number | string,
  ): { ok: boolean; code?: ErrCode; message?: string; state?: PromiseState; dueAt?: number | null } {
    return writeSettlePromise(this.writeDeps(), id, outcome, actor, dueAt);
  }

  /** 结算后，还挂着的「确认约定结果」候选一并关掉（不再重复问） */


  /** 关键词重叠 + 「已经做了」语气 → 记一条 promise.hint 审计，轮后通知展示 */


  /** 设置页取消 / 恢复闪光灯 */
  setFlash(id: string, flash: boolean, actor: string): { ok: boolean; code?: ErrCode; message?: string } {
    return writeSetFlash(this.writeDeps(), id, flash, actor);
  }

  listMemory(f: Parameters<typeof listMemory>[1]): MemoryEntry[] {
    return listMemory(this.env, f);
  }

  getMemory(id: string): MemoryEntry | null {
    return getMemory(this.env, id);
  }

  async revise(id: string, patch: Partial<MemoryEntry>, actor: string, expectedUpdatedAt?: number): Promise<{ ok: boolean; code?: ErrCode; message?: string }> {
    return writeRevise(this.writeDeps(), id, patch, actor, expectedUpdatedAt);
  }

  async archive(id: string, actor: string): Promise<void> {
    return writeArchive(this.writeDeps(), id, actor);
  }

  async restore(id: string, actor: string): Promise<void> {
    return writeRestore(this.writeDeps(), id, actor);
  }

  async forget(id: string, actor: string): Promise<void> {
    return writeForget(this.writeDeps(), id, actor);
  }

  // ---------- 撤销（近 N 小时自动动作一键回滚；自动动作 100% 可撤销） ----------

  /** 可撤销动作列表（窗口 = governance.undoWindowHours，默认 24h） */
  undoList(hours?: number): UndoRow[] {
    return writeUndoList(this.writeDeps(), hours);
  }

  /** 执行一条撤销（只回滚台账里的逆操作；同一条只生效一次） */
  async undo(
    id: string,
    actor: string = "human",
  ): ReturnType<typeof writeUndo> {
    return writeUndo(this.writeDeps(), id, actor);
  }

  // ---------- 人格段位重装配（「立即 reload 并生效」） ----------

  reload(): { ok: boolean; code?: ErrCode; message?: string } {
    if (!this.reloadHook) return { ok: false, code: "E_UNAVAILABLE", message: "no section host bound" };
    try {
      this.reloadHook();
      return { ok: true };
    } catch (e) {
      return { ok: false, code: "E_UNAVAILABLE", message: String(e).slice(0, 200) };
    }
  }

  /** 附录 A recall.synonymsFile：外部同义词表（JSON 二维数组或 {groups:[]}）；坏文件降级为空 */
  fileAliasGroups(): string[][] {
    const path = this.config.recall.synonymsFile;
    if (!path || typeof path !== "string") return [];
    try {
      const st = statSync(path);
      const cached = this.aliasFileCache.get(path);
      if (cached && cached.mtime === st.mtimeMs) return cached.groups;
      const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
      const arr = Array.isArray(raw) ? raw : ((raw as { groups?: unknown }).groups ?? []);
      const groups = mergeAliasGroups(Array.isArray(arr) ? (arr as string[][]) : []);
      this.aliasFileCache.set(path, { mtime: st.mtimeMs, groups });
      return groups;
    } catch {
      return [];
    }
  }

  similar(content: string, threshold?: number): { id: string; sim: number }[] {
    return similar(this.env, content, threshold);
  }

  linksOf(id: string): ReturnType<typeof getLinks> {
    return getLinks(this.env, id);
  }

  /** rules/soul 修正提案：只入候选池，不生效（L2） */
  proposeRevise(entry: MemoryEntry, patch: Partial<MemoryEntry>, actor: string): string {
    const id = newId();
    const proposed = { ...entry, ...patch, id: entry.id, level: entry.level };
    const candidate: CandidateRow = {
      id,
      level: entry.level,
      project: proposed.project,
      content: proposed.content,
      keywords: proposed.keywords,
      importance: proposed.importance,
      semanticKey: proposed.semanticKey,
      evidence: proposed.evidence,
      tier: proposed.tier,
      verdict: "pending",
      risk: "L2",
      reason: "revise-need-human",
      mergedInto: entry.id,
      createdAt: Date.now(),
      decidedAt: null,
      decidedBy: null,
      // patch 中的版本信息只用于审批前比对，不交给 revise 写回。
      patch: { ...patch, updatedAt: entry.updatedAt, hash: contentHash(entry.content) },
    };
    const existing = existingRevision(this.env, candidate);
    if (existing) return existing;
    insertCandidateRow(this.env, candidate);
    addAudit(this.env, {
      actor,
      action: "memory.revise.propose",
      target: entry.id,
      after: JSON.stringify(patch).slice(0, 200),
      reason: "L2",
    });
    return id;
  }

  conflictsOf(id: string): string[] {
    return findConflictingSemanticKey(this.env, id).map((e) => e.id);
  }

  // ---------- 召回（三路：关键词 + 关联图；起语义路由可用时并入） ----------

  /** 两个 recall 入口共用的一组配置映射（同步/异步只差向量那一段） */
  private recallConfig(
    opts?: { limit?: number; project?: string | null; halfLife?: Record<Level, number>; rrfK?: number },
  ) {
    return {
      limit: opts?.limit ?? this.config.memory.hitTopK,
      project: opts?.project,
      halfLife: normalizeHalfLife(opts?.halfLife ?? this.config.lifecycle.halfLifeDays),
      decayFloor: normalizeDecayFloor(this.config.lifecycle.decayFloor),
      rrfK: opts?.rrfK ?? this.config.recall.rrfK,
      routes: this.config.recall.routes,
      weights: this.config.recall.weights,
      aliasGroups: this.fileAliasGroups(),
      rumination: this.config.recall.rumination,
      diversity: this.config.recall.diversity,
      legacyAccessBonus: this.config.recall.legacyAccessBonus === true,
      intent: this.config.recall.intent,
      emotion: this.config.emotion,
      promise: this.config.promise,
      calendar: this.config.calendar,
      searchTerms: this.config.searchTerms,
    };
  }

  /**
   * 召回命中敏感条目时的处理策略。
   * - `off`：隐私关或 `filterOnRecall=false`，原样返回（兼容旧配置）；
   * - `filter`：整条丢弃（旧行为）；
   * - `redact`：字段级脱敏后保留（默认）。
   */
  private privacyPolicy(): "off" | "filter" | "redact" {
    const cfg = this.config.privacy ?? DEFAULT_PRIVACY_CONFIG;
    if (!cfg.enabled || !cfg.filterOnRecall) return "off";
    return cfg.recallPolicy === "filter" ? "filter" : "redact";
  }

  /**
   * 召回结果的隐私处理（同步/异步两个入口共用）。
   * 默认脱敏而不是整条删除：a24 的教训是「删掉整条」会让
   * 正确但带一个公网 IP 的记忆彻底不可用；字段级掩码既守住隐私，也保住语义。
   */
  private sanitizeHits(hits: RankedHit[]): RankedHit[] {
    const policy = this.privacyPolicy();
    if (policy === "off" || hits.length === 0) return hits;

    if (policy === "filter") {
      const kept = hits.filter((hit) => !(hit.entry as { is_sensitive?: number }).is_sensitive);
      if (kept.length < hits.length) {
        this.logger?.info("[Privacy] Filtered sensitive memories from recall", {
          filtered: hits.length - kept.length,
          remaining: kept.length,
        });
      }
      return kept;
    }

    const cfg = this.config.privacy ?? DEFAULT_PRIVACY_CONFIG;
    let redacted = 0;
    const out = hits.map((hit) => {
      const entry = redactMemoryEntry(hit.entry, this.sensitivityDetector, cfg);
      if (entry === hit.entry) return hit;
      redacted += 1;
      return { ...hit, entry };
    });
    if (redacted > 0) {
      this.logger?.info("[Privacy] Redacted sensitive memories in recall", {
        redacted,
        remaining: out.length,
      });
    }
    return out;
  }

  /**
   * 注入前的隐私处理。
   * S2 快照、delta、约定、重放都直接从库里读条目，不经过 `recall`；
   * 单独给一个入口，让这些路径与召回用同一套策略（默认脱敏，`filter` 时丢弃）。
   */
  redactForInject(entries: MemoryEntry[]): MemoryEntry[] {
    const policy = this.privacyPolicy();
    if (policy === "off" || entries.length === 0) return entries;
    if (policy === "filter") {
      return entries.filter((e) => !(e as { is_sensitive?: number }).is_sensitive);
    }
    const cfg = this.config.privacy ?? DEFAULT_PRIVACY_CONFIG;
    return entries.map((e) => redactMemoryEntry(e, this.sensitivityDetector, cfg));
  }

  /** 注入文本（画像摘要等非条目来源）的脱敏入口 */
  redactInjectText(text: string): string {
    if (this.privacyPolicy() === "off") return text;
    return redactText(text, this.sensitivityDetector, this.config.privacy ?? DEFAULT_PRIVACY_CONFIG);
  }

  recall(
    query: string,
    opts?: {
      limit?: number;
      project?: string | null;
      halfLife?: Record<Level, number>;
      rrfK?: number;
    },
  ): RankedHit[] {
    // 附录 A recall/lifecycle/memory 配置生效：routes/rrfK/weights/halfLife/hitTopK/synonymsFile
    return this.sanitizeHits(recallEntries(this.env, query, this.recallConfig(opts)));
  }

  /**
   * 异步召回（语义路由的入口）。
   * 语义路可用时，先向宿主 provider 要查询向量，再把 `recallEntriesAsync` 的
   * keyword/link/terms/calendar/semantic 一起交给 RRF。任一环节失败都退回同步召回
   * 不让「向量挂了」变成「记忆检索挂了」。
   * 语义路不可用（未配置 / 后端 disabled / 开关关闭 / 注入失败）时**不产生任何额外开销**
   * 直接走同步实现，行为与 完全一致。
   */
  async recallAsync(
    query: string,
    opts?: {
      limit?: number;
      project?: string | null;
      halfLife?: Record<Level, number>;
      rrfK?: number;
    },
  ): Promise<RankedHit[]> {
    const state = this.vectorRouteState();
    const provider = getEmbeddingProviderStore();
    const routes = this.config.recall.routes ?? [];
    // 配置成功即默认开启（configureEmbedding 会补 `enabled: true`）；只有显式 false 才关。
    // 这里不再要求用户额外写 `enabled: true` —— 那正是「配了却不生效」的来源。
    const wantSemantic = routes.includes("semantic") || this.config.embedding?.enabled !== false;
    if (!state.enabled || !provider || !wantSemantic) {
      return this.recall(query, opts);
    }

    let queryEmbedding: Float32Array | null = null;
    try {
      queryEmbedding = await provider.generate(query);
      if (queryEmbedding.length !== provider.dimensions) queryEmbedding = null;
    } catch (e) {
      this.logger?.warn?.("[Recall] query embedding failed, falling back to keyword routes: " + String(e));
      queryEmbedding = null;
    }
    if (!queryEmbedding) return this.recall(query, opts);

    try {
      const lookup = (embedding: Float32Array) => provider !== getEmbeddingProviderStore() || !matchesProvider(this.env, provider) ? [] : recallEntriesAsync(this.env, query, {
        ...this.recallConfig(opts),
        routes: routes.includes("semantic") ? routes : [...routes, "semantic"],
        queryEmbedding: embedding,
        vector: { enabled: true, minScore: this.config.recall.semanticMinScore ?? 0.42 },
      });
      let hits = await lookup(queryEmbedding);
      if (!hits.length && provider.provider === LOCAL_MODEL_PROVIDER && provider.model === "bge-small-zh-v1.5") {
        const compact = query.trim().replace(/[？?]$/, "").replace(/(?:是什么|是啥)$/, "").replace(/怎样|如何/, "").trim();
        if (compact.length >= 4 && compact !== query.trim().replace(/[？?]$/, "") && !/[不没无非否禁]|\d/.test(query)) {
          const retry = await provider.generate(compact);
          if (retry.length === provider.dimensions) hits = await lookup(retry);
        }
      }
      return this.sanitizeHits(hits);
    } catch (e) {
      this.logger?.warn?.("[Recall] semantic route failed, falling back: " + String(e));
      return this.recall(query, opts);
    }
  }

  // ---------- 治理 ----------

  private candidateDecisions() {
    return new CandidateDecisions(this.writeDeps(), () => this.reloadPersona());
  }

  listCandidates(verdict?: Verdict): CandidateRow[] {
    return this.candidateDecisions().listCandidates(verdict);
  }

  decideCandidate(id: string, verdict: Verdict, actor: string, targetId?: string) {
    return this.candidateDecisions().decideCandidate(id, verdict, actor, targetId);
  }

  /**
   * 关系/情绪小步：单次 ±0.05、每日 ±0.15 封顶；
   * 只改 meta 措辞提示，不改契约、不改记忆内容。
   */
  bumpRelation(patch: RelationPatch, actor: string = "agent"): RelationResult {
    const r = bumpRelationStore(this.env, patch, actor);
    if (r.ok) this.scheduleMirror();
    return r;
  }

  listConflicts(status?: string): ConflictRow[] {
    return this.candidateDecisions().listConflicts(status);
  }

  resolveConflict(id: string, winnerId: string | null, actor: string) {
    return this.candidateDecisions().resolveConflict(id, winnerId, actor);
  }

  audit(f: { actor?: string; action?: string; since?: number; limit?: number }): AuditRow[] {
    return queryAudit(this.env, f);
  }

  ledger(sessionId: string): LedgerRow[] {
    return getLedger(this.env, sessionId);
  }

  ledgerSessions(limit = 20): Array<{ sessionId: string; lastTs: number; turns: number; chars: number }> {
    return listLedgerSessions(this.env, limit);
  }

  /** 最近一次注入的延迟与规模（只读） */
  injectState(sessionId: string): InjectState | null {
    return getInjectState(this.env, sessionId);
  }

  /**
   * 本进程是否负责后台任务（dream / 向量索引）。
   * - 没有租约句柄（单进程、直接 new、单测）→ true；
   * - 有句柄 → 续期或抢占；持续拿不到就说明别的进程在负责。
   * 调用即续期，所以定时器每轮调用一次即可保活；只读库恒为 false。
   */
  canRunBackground(now: number = Date.now()): boolean {
    return background.canRunBackground(this.backgroundLease, now);
  }

  /**
   * 后台租约状态（只读，不续期）。
   * `shared=false` 表示没有租约（单进程/只读/直接 new），后台任务照常跑。
   */
  backgroundLeaseStatus(): background.BackgroundLeaseStatus {
    return background.backgroundLeaseStatus(this.backgroundLease);
  }

  // ---------- 白盒监控（只读） ----------

  health(): HealthReport {
    return diagnostics.health(this, () => this.vectorRouteState());
  }

  queues(detailLimit?: number): QueueStats & { detail?: QueueDetail } {
    return diagnostics.queues(this.env, detailLimit);
  }

  memoryDetail(id: string): MemoryDetail | null {
    return getMemoryDetail(this.env, id);
  }

  // ---------- 记忆库位置（设置页「备份」→ 存储位置） ----------

  /** 当前库位置、来源与下次启动将使用的位置 */
  dataLocation(): {
    current: string;
    source: string;
    defaultDir: string;
    pending: string;
    restartRequired: boolean;
    locked: boolean;
  } {
    return dataLocationOf(this);
  }

  /**
   * 改记忆库目录（下次启动 DSH 生效）。
   * mode=copy：把当前库完整复制过去（目标已有库时拒绝，避免覆盖）；
   * mode=use：直接使用目标目录里已有的库（没有就新建空库）。
   * 原目录的数据原样保留，不做删除。
   */
  relocate(target: string, mode: "copy" | "use", actor: string): Record<string, unknown> {
    return relocateData(this, target, mode, actor);
  }

  /** 把这次在设置页改的项并入 settings.json（只存改过的项），重启后仍保留 */
  persistSettings(patch: Record<string, unknown>): boolean {
    return persistSettingsOf(this, patch);
  }

  backupNow(label: string): string {
    return backupNowOf(this, label);
  }

  // ---------- 备份恢复完整性 ----------

  /**
   * 创建备份（增强版，带完整性校验和可选加密）
   */
  async createBackup(options: BackupOptions = {}): Promise<BackupResult> {
    return createBackupOf(this, options);
  }

  /**
   * 列出所有备份
   */
  listBackupsEnhanced(): BackupInfo[] {
    return listBackupsEnhancedOf(this);
  }

  /**
   * 验证备份完整性
   */
  verifyBackup(backupId: number): VerificationResult {
    return verifyBackupOf(this, backupId);
  }

  /**
   * 删除备份
   */
  async deleteBackup(backupId: number): Promise<boolean> {
    return deleteBackupOf(this, backupId);
  }

  /**
   * 恢复备份（增强版，带完整性验证）
   */
  async restoreBackupEnhanced(backupId: number, options: RestoreOptions = {}): Promise<RestoreResult> {
    return restoreBackupEnhancedOf(this, backupId, options);
  }

  // ---------- Offload 相关方法 ----------

  /**
   * 记录一次工具调用（用于 offload）
   */
  /**
   * 记录工具调用到 offload 系统
   */
  recordToolCallToOffload(params: {
    sessionId: string;
    step: number;
    toolName: string;
    input: string;
    output: string;
    success: boolean;
    error?: string;
  }): void {
    if (!this.offloadManager) return;
    try {
      this.offloadManager.recordToolCall(params);
    } catch (err) {
      // 静默失败，不影响主流程
      this.logger?.warn("[Offload] recordToolCall failed:", { error: String(err) });
    }
  }

  /**
   * 获取 offload 注入内容
   */
  getOffloadInjection(sessionId: string): string {
    if (!this.offloadManager) return "";
    try {
      const injection = this.offloadManager.generateInjection(sessionId);
      return injection.offloaded ? injection.text : "";
    } catch (err) {
      this.logger?.warn("[Offload] generateInjection failed:", { error: String(err) });
      return "";
    }
  }

  /**
   * 获取 offload 指标
   */
  getOffloadMetrics(sessionId: string): {
    enabled: boolean;
    active: boolean;
    totalCalls: number;
    savedChars: number;
    savedTokensEstimate: number;
  } {
    if (!this.offloadManager) {
      return {
        enabled: false,
        active: false,
        totalCalls: 0,
        savedChars: 0,
        savedTokensEstimate: 0,
      };
    }
    try {
      return this.offloadManager.getMetrics(sessionId);
    } catch (err) {
      this.logger?.warn("[Offload] getMetrics failed:", { error: String(err) });
      return {
        enabled: true,
        active: false,
        totalCalls: 0,
        savedChars: 0,
        savedTokensEstimate: 0,
      };
    }
  }

  /**
   * 清除会话的 offload 数据
   */
  clearOffloadSession(sessionId: string): void {
    if (!this.offloadManager) return;
    try {
      this.offloadManager.clearSession(sessionId);
    } catch (err) {
      this.logger?.warn("[Offload] clearSession failed:", { error: String(err) });
    }
  }

  // ---------- 场景块相关方法 ----------

  /**
   * 聚合生成场景块
   */
  aggregateScenes(): { created: number; updated: number; archived: number; sceneIds: string[] } {
    if (!this.sceneManager) {
      return { created: 0, updated: 0, archived: 0, sceneIds: [] };
    }

    try {
      const entries = listMemory(this.env, { status: "active" });
      return this.sceneManager.aggregateScenes(entries);
    } catch (err) {
      this.logger?.warn("[Scene] aggregateScenes failed:", { error: String(err) });
      return { created: 0, updated: 0, archived: 0, sceneIds: [] };
    }
  }

  /**
   * 召回相关场景
   */
  recallScenes(query: string, limit: number = 5): Array<{
    scene: any;
    score: number;
    matchedKeywords: string[];
  }> {
    if (!this.sceneManager) return [];
    try {
      return this.sceneManager.recallScenes(query, limit);
    } catch (err) {
      this.logger?.warn("[Scene] recallScenes failed:", { error: String(err) });
      return [];
    }
  }

  /**
   * 获取场景块统计
   */
  getSceneStatistics(): {
    total: number;
    active: number;
    inactive: number;
    archived: number;
  } {
    if (!this.sceneManager) {
      return { total: 0, active: 0, inactive: 0, archived: 0 };
    }
    try {
      return this.sceneManager.getStatistics();
    } catch (err) {
      this.logger?.warn("[Scene] getStatistics failed:", { error: String(err) });
      return { total: 0, active: 0, inactive: 0, archived: 0 };
    }
  }

  // ---------- 会话级 Persona 相关方法 ----------

  /**
   * 按当前配置同步多人格管理器。
   * 旧实现只在构造时创建 `personaManager`，设置页把 `multiPersona.enabled` 改开之后
   * 仍要重启 DSH 才生效，而界面上没有任何提示 —— 用户会以为开关坏了。
   * 现在设置页保存后立即调用这里，启用/停用都在当轮生效。
   */
  syncMultiPersona(): void {
    return this.sessionPersonas.syncMultiPersona(this);
  }

  /**
   * 设置会话级 persona 覆盖
   */
  setSessionPersona(sessionId: string, overrides: SessionPersonaOverrides): void {
    return this.sessionPersonas.setSessionPersona(this, sessionId, overrides);
  }

  /**
   * 清除会话级 persona
   */
  clearSessionPersona(sessionId: string): void {
    return this.sessionPersonas.clearSessionPersona(this, sessionId);
  }

  /**
   * 获取会话级 persona（如果有）
   */
  getSessionPersona(sessionId: string): SessionPersona | null {
    return this.resolveSessionPersona(sessionId).sessionPersona;
  }

  resolveSessionPersona(sessionId: string) {
    return this.sessionPersonas.resolveSessionPersona(this, sessionId);
  }

  // ---------- 注入装配（会话级） ----------

  /**
   * 装配一轮注入：S2 首轮 / S3 后续（delta+召回+原文旁路）。
   * 互斥暂停（paused）时只算不注入，返回空串。
   */
  renderTurn(input: {
    sessionId: string;
    first: boolean;
    modelHint?: string;
    query?: string;
    baseline: Map<string, number>;
    /** 本会话第几轮（recall_log 分组用） */
    turn?: number;
    /** 压缩后重放（S2 + 本会话写过的 + 查过的项目） */
    replay?: boolean;
  }): { result: RenderResult; inject: boolean; s2: string; s3: string } {
    return renderTurnOf(this, this.renderState, input);
  }

  /** 异步装配一轮注入（召回可走语义路，失败退回同步） */
  async renderTurnAsync(input: {
    sessionId: string;
    first: boolean;
    modelHint?: string;
    query?: string;
    baseline: Map<string, number>;
    turn?: number;
    replay?: boolean;
  }): Promise<{ result: RenderResult; inject: boolean; s2: string; s3: string }> {
    return renderTurnAsyncOf(this, this.renderState, input);
  }

  // ---------- 约定 ----------
  /** 会话级注入状态（约定去同质 + 重放轨迹） */
  private renderState = new SessionRenderState();

  /** 本地时区：日历配置的 timeZone 优先，留空取宿主进程时区 */
  timeZone(): string {
    return safeZone(resolveTimeZone(this.config.calendar));
  }

  /** S3 约定小节的行（绝对日期） */
  promiseLines(now: number = Date.now()): string[] {
    return promiseLinesOf(this, now);
  }

  // ---------- 会话轨迹（写过的 ≤ 20、查过的项目 ≤ 8） ----------
  noteSessionWrite(sessionId: string, id: string): void {
    this.renderState.noteWrite(sessionId, id);
  }

  noteSessionProject(sessionId: string, project: string): void {
    this.renderState.noteProject(sessionId, project);
  }

  /** 重放附加块：受 S2 预算约束（snapshotMaxChars 的一半） */
  replayBlock(sessionId: string): string {
    return this.renderState.replayBlock(this, sessionId);
  }

  /** 会话原文旁路：FTS 索引未建时返回空 */
  quoteLookup(query: string): QuoteHit[] {
    return quoteLookupOf(this, query);
  }

  /** 原文旁路数据源：$DSH_HOME/sessions（config.quote.sessionsDir 可覆盖） */
  quoteSessionsDir(): string {
    return quoteSessionsDirOf(this);
  }

  /**
   * 按文件 mtime 增量同步会话原文索引。
   * zstd 不可用时强制 quote.enabled=false（降级分支），返回 available:false。
   */
  private quoteRun: { stopped: boolean; job?: Promise<QuoteSyncReport> } = { stopped: false };

  refreshQuoteIndex(opts?: { now?: number }): Promise<QuoteSyncReport> {
    const run = this.quoteRun;
    return run.job ??= refreshQuoteIndexOf(this, { ...opts, stopped: () => run.stopped })
      .finally(() => { run.job = undefined; });
  }

  startQuoteSync(): () => void {
    // 停止标记只属于本轮，重启不复用旧任务或它的 finally。
    if (this.quoteRun.stopped) this.quoteRun = { stopped: false };
    const run = this.quoteRun;
    const tick = () => {
      if (!run.stopped && this.config.quote.enabled === true && !this.paused && !this.env.readonly) {
        void this.refreshQuoteIndex().catch(() => { /* 后台失败等下轮重试，不记录路径或原文 */ });
      }
    };
    const first = setTimeout(tick, 3000);
    const timer = setInterval(tick, 60000);
    first.unref?.();
    timer.unref?.();
    return () => {
      run.stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }

  // ---------- Markdown 镜像（只读派生视图，SQLite 为准） ----------

  private mirrorTimer: ReturnType<typeof setTimeout> | null = null;

  /** 立即重建（一键重建；手动改镜像产生的冲突以 SQLite 为准覆盖） */
  rebuildMirrorNow(): MirrorReport {
    return rebuildMirror(this.env, this.config.mirror);
  }

  /** 节流合并写（默认 60s）：窗口内多次写只落盘一次 */
  scheduleMirror(): void {
    if (this.config.mirror.enabled !== true || this.env.readonly) return;
    if (this.mirrorTimer !== null) return;
    const ms = this.config.mirror.rebuildDebounceMs;
    this.mirrorTimer = setTimeout(() => {
      this.mirrorTimer = null;
      try {
        rebuildMirror(this.env, this.config.mirror);
      } catch {
        // 镜像失败绝不阻塞会话
      }
    }, ms > 0 ? ms : 1);
    (this.mirrorTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** 停表；flush=true 时把挂起的重建立刻落盘（dispose 用） */
  stopMirror(flush = true): void {
    if (this.mirrorTimer !== null) {
      clearTimeout(this.mirrorTimer);
      this.mirrorTimer = null;
    }
    if (!flush || this.env.readonly) return;
    try {
      rebuildMirror(this.env, this.config.mirror);
    } catch {
      // 同上
    }
  }

  // ---------- dream 收梭管线（生命周期：过期 stale / 冷记忆合并 / 租约） ----------

  /** 测试可直接读运行配置（与 dreamCfg 同源，见 host/dream） */
  private dreamCfg(): DreamConfigLike {
    return dreamCfgOf(this);
  }

  /** 手动触发（weave_consolidate / /weave dream）：与自动 dream 同一管线；resetFailures 解除失败上限 */
  consolidate(actor: string = "dream", opts?: { resetFailures?: boolean }): DreamReport {
    const r = dreamConsolidate(this, actor, opts);
    if (r.ran) {
      this.curateSnap.refresh(this);
      this.activity.completed(!r.roundErrors?.length);
    }
    this.scheduleMirror();
    return r;
  }

  /** 自动 dream 入口：空闲 ≥idleMinutes 且非峰时才跑（定时器调用） */
  maybeDream(): DreamReport {
    const r = dreamMaybeDream(this);
    if (r.ran) {
      this.curateSnap.refresh(this);
      this.scheduleMirror();
      this.activity.completed(!r.roundErrors?.length);
    }
    return r;
  }

  /** recall_log 只保留 logKeepDays（默认 90）天 */
  pruneRecallLog(now: number = Date.now()): number {
    return dreamPruneRecallLog(this, now);
  }

  /** 清理过期的审计日志、预算账本、撤销记录、候选、冲突 */
  pruneGovernanceLogs(now: number = Date.now()): { audit: number; budget: number; undo: number; candidates: number; conflicts: number } {
    return dreamPruneGovernanceLogs(this, now);
  }

  /** forget 窗口结束后清除 undo 原文（保留 id/actor/action 用于审计） */
  pruneUndoContent(now: number = Date.now()): number {
    return dreamPruneUndoContent(this, now);
  }

  /** dream 运行配置：dream 段 + lifecycle（冷合并窗口月数/合并开关）合并 */


  dreamStatus(): DreamStateRow & { due: boolean; peak: boolean } {
    return dreamStatusOf(this);
  }

  // ---------- 预设卡（spec memweave-preset/1，不含记忆） ----------

  listPresets(): Array<{ id: string; spec: string; label: string | null; description: string | null; importedAt: number; builtin: boolean }> {
    return presets.listPresets(this.env);
  }

  seedBuiltinPresets(): number {
    return presets.seedBuiltinPresets(this.env);
  }

  getPreset(id: string): { id: string; payload: PersonaConfig } | null {
    return presets.getPreset(this.env, id);
  }

  async applyPreset(id: string, actor: string = "human"): Promise<{ ok: boolean; message?: string; code?: ErrCode }> {
    return presets.applyPreset(this, id, actor);
  }

  deletePreset(id: string, actor: string): { ok: boolean; code?: ErrCode; message?: string } {
    return presets.deletePreset(this, id, actor);
  }

  savePreset(id: string, payload: PersonaConfig, label?: string): void {
    return presets.savePreset(this.env, id, payload, label);
  }

  // ---------- 备份 / 导入导出 / 彻底重置 ----------

  listBackups(): Array<{ name: string; path: string; size: number; mtime: number }> {
    const dir = join(this.env.dataDir, "backups");
    try {
      return readdirSync(dir)
        .filter((n) => n.startsWith("memweave.db.bak.") || n.startsWith("memweave.db.backup."))
        .map((n) => {
          const p = join(dir, n);
          const st = statSync(p);
          return { name: n, path: p, size: st.size, mtime: st.mtimeMs };
        })
        .sort((x, y) => y.mtime - x.mtime);
    } catch {
      return [];
    }
  }

  async restoreBackup(path: string, actor: string): Promise<Record<string, unknown>> {
    const selected = this.listBackups().find((backup) => resolve(backup.path) === resolve(path));
    if (!selected) return { ok: false, code: "E_PERM", message: "backup path is not in the MemWeave backup directory" };
    try {
      const safetyBackup = await this.env.withExclusive(() => this.env.backup("before-restore"));
      await this.env.withExclusive(() => this.env.restoreFromBackup(selected.path));
      ensureSchema(this.env);
      // 库文件已整体替换：进程级后端缓存（sqlite-vec 加载源/vectra 索引）指向旧库，必须重探
      resetBackendDetection();
      await this.env.withWrite(() => addAudit(this.env, {
        actor,
        action: "backup.restore",
        target: selected.name,
        after: "restored; safety backup: " + safetyBackup,
      }));
      this.scheduleMirror();
      const reload = this.reload();
      return { ok: true, restored: selected.name, safetyBackup, reloadOk: reload.ok, reloadMessage: reload.message };
    } catch (e) {
      return { ok: false, code: "E_DB", message: "backup restore failed: " + String(e) };
    }
  }

  listImportRollbacks(): Array<{ rollbackId: string; at: number; actor: string; rolledBackAt: number | null; outcome?: string }> {
    const rows = this.env.db.prepare("SELECT id, created_at, actor, rolled_back_at, CASE WHEN rolled_back_at IS NOT NULL AND json_valid(payload) THEN json_extract(payload, '$.outcome') END AS outcome FROM import_undo ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
    const out = rows.map((row) => ({
      ...(typeof row.outcome === "string" ? { outcome: row.outcome } : {}),
      rollbackId: String(row.id),
      at: Number(row.created_at),
      actor: String(row.actor),
      rolledBackAt: row.rolled_back_at == null ? null : Number(row.rolled_back_at),
    }));
    const seen = new Set(out.map((row) => row.rollbackId));
    try {
      for (const name of readdirSync(join(this.env.dataDir, "import-undo"))) {
        if (!/^[A-Za-z0-9_-]{1,64}\.json$/.test(name)) continue;
        const item = JSON.parse(readFileSync(join(this.env.dataDir, "import-undo", name), "utf8")) as Record<string, unknown>;
        const rollbackId = String(item.rollbackId ?? name.slice(0, -5));
        if (!seen.has(rollbackId)) out.push({ rollbackId, at: Number(item.at ?? 0), actor: String(item.actor ?? "unknown"), rolledBackAt: null });
      }
    } catch {
      // No legacy rollback directory.
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** 历史单独导出，不作为备份或导入载荷的一部分。 */
  exportHistory() {
    return exportHistory(this.env, this.termsSensitive().custom);
  }

  /** 导出：记忆 JSON（七层 + 元数据）+ 人格预设卡 + Markdown 镜像目录 */
  exportAll(): Record<string, unknown> {
    const memories = exportMemories(this.env, LEVEL_ORDER.flatMap(l => listMemory(this.env, { level: l })));
    // 镜像可能尚未刷新，只附带仍与本次导出一致的行。
    const lines = new Set(memories.filter(e => e.status !== 'archived').map(e =>
      renderLine(e.id, (e.status === 'active' ? '' : `[${e.status}] `) + e.content)));
    for (const line of renderPersonaLines(this.persona().config)) lines.add(renderLine(line.id, line.text));
    const mirror = this.exportMirror();
    for (const name of Object.keys(mirror)) {
      mirror[name] = mirror[name].split(/\r?\n/).filter(line => lines.has(line)).join('\n');
    }
    // 内置预设随插件自带，不进导出包（导到别处会变成普通预设，之后插件更新就跟不上了）
    const presets = this.listPresets()
      .filter((p) => !p.builtin)
      .map(({ builtin: _builtin, ...p }) => ({
        ...p,
        payload: this.getPreset(p.id)?.payload ?? null,
      }));
    return {
      spec: "memweave-export/1",
      exportedAt: Date.now(),
      persona: this.persona().config,
      presets,
      memories,
      mirror,
    };
  }

  /** 镜像目录 → 文件名到文本（派生视图随导出附带；导入侧不回写，可随时重建） */
  exportMirror(): Record<string, string> {
    const dir = this.config.mirror?.dir ?? join(this.env.dataDir, "mirror");
    const out: Record<string, string> = {};
    try {
      const names = readdirSync(dir)
        .filter((n) => n.toLowerCase().endsWith(".md"))
        .sort()
        .slice(0, 50);
      for (const name of names) out[name] = readFileSync(join(dir, name), "utf8");
    } catch {
      // 无镜像目录：导出里给空对象
    }
    return out;
  }

  importScan(payload: Record<string, unknown>): Record<string, unknown> {
    return importScan(this.env, payload);
  }

  async importRun(payload: Record<string, unknown>, actor: string): Promise<Record<string, unknown>> {
    const result = await importRun(this.env, payload, actor, this.savePreset.bind(this));
    if (result.ok) this.scheduleMirror();
    return result;
  }

  async rollbackImport(rollbackId: string, actor: string = "human"): Promise<Record<string, unknown>> {
    const result = await rollbackImport(this.env, rollbackId, actor);
    if (result.ok && !result.alreadyRolledBack) this.scheduleMirror();
    return result;
  }

  // ---------- 向量后端管理----------

  /** 获取向量后端详细状态 */
  getVectorBackendStatus(): {
    backend: "sqlite-vec" | "vectra" | "builtin" | "disabled";
    available: { sqliteVec: boolean; vectra: boolean };
    /** sqlite-vec 实际来自包内二进制还是 npm 可选依赖 */
    sqliteVecSource: "bundled" | "npm" | null;
    /** 可选依赖的解析结果，把「没装」和「装了但加载失败」分开 */
    detail: {
      sqliteVec: { available: boolean; reason: "not-installed" | "load-failed" | null; error: string | null };
      vectra: { available: boolean; reason: "not-installed" | "load-failed" | null; error: string | null };
    };
    canRetry: boolean;
    stats: { indexed: number; pending: number; failed: number; totalActive: number };
  } {
    const sqliteVec = optionalDepStatus("sqlite-vec");
    const vectra = optionalDepStatus("vectra");
    const source = getSqliteVecSource();
    // 包内二进制生效时 optionalDepStatus 会说「没装」，别让设置页/重试逻辑误判
    const sqliteVecDetail =
      source === "bundled" ? { available: true, reason: null, error: null } : sqliteVec;
    const broken = [sqliteVec, vectra].filter((d) => d.reason === "load-failed");
    if (broken.length > 0) {
      // 装了但坏掉不是常态：留一条 warn，别和「没装」一样悄悄降级
      this.logger?.warn("[Vector] optional backend failed to load", {
        errors: broken.map((d) => d.error).filter(Boolean).join(" | "),
      });
    }
    const available = { sqliteVec: sqliteVecDetail.available, vectra: vectra.available };
    const detail = { sqliteVec: sqliteVecDetail, vectra };
    try {
      const backend = getVectorBackend(this.env);
      const stats = getVectorStats(this.env);
      
      // 如果当前是降级状态且有更好的后端可用，可以重试
      const canRetry =
        (backend === "vectra" && available.sqliteVec) ||
        (backend === "builtin" && (available.sqliteVec || available.vectra));
      
      return {
        backend,
        available,
        sqliteVecSource: source,
        detail,
        canRetry,
        stats: {
          indexed: stats.indexed,
          pending: stats.pending,
          failed: stats.failed,
          totalActive: stats.totalActive,
        },
      };
    } catch {
      return {
        backend: "disabled",
        available,
        sqliteVecSource: source,
        detail,
        canRetry: false,
        stats: { indexed: 0, pending: 0, failed: 0, totalActive: 0 },
      };
    }
  }

  /** 重试安装向量后端（用于设置页"重试安装"按钮） */
  retryVectorBackend(): {
    ok: boolean;
    before: "sqlite-vec" | "vectra" | "builtin" | "disabled";
    after: "sqlite-vec" | "vectra" | "builtin" | "disabled";
    message: string;
  } {
    try {
      const before = getVectorBackend(this.env);
      
      // 重置检测缓存（连同可选依赖的解析结果一起清掉，才能重新探测）
      resetBackendDetection();
      
      // 重新检测
      const after = detectBestBackend(this.env);
      
      if (after === before) {
        return {
          ok: false,
          before,
          after,
          message: `No better backend available. Current: ${before}`,
        };
      }
      
      return {
        ok: true,
        before,
        after,
        message: `Successfully upgraded from ${before} to ${after}`,
      };
    } catch (e) {
      return {
        ok: false,
        before: "disabled",
        after: "disabled",
        message: "Vector module not available: " + String(e),
      };
    }
  }

  /** 清空向量索引（用于切换后端或重建） */
  async clearVectorIndex(actor: string): Promise<{ ok: boolean; message: string }> {
    try {
      const backend = getVectorBackend(this.env);
      
      if (backend === "disabled") {
        return { ok: false, message: "Vector backend is disabled" };
      }
      
      await clearAllVectorsAsync(this.env);
      
      addAudit(this.env, {
        actor,
        action: "vector.clear",
        target: backend,
        after: "cleared",
      });
      
      return { ok: true, message: `Cleared vector index (backend: ${backend})` };
    } catch (e) {
      return { ok: false, message: "Failed to clear vector index: " + String(e) };
    }
  }

  /** 运行向量索引 Worker（处理一批 embedding 任务） */
  async runVectorWorker(
    provider: any | null,
    config?: { batchSize?: number; timeoutMs?: number; maxRetries?: number; retryDelayMs?: number },
  ): Promise<{
    ok: boolean;
    stats: {
      processed: number;
      succeeded: number;
      failed: number;
      retried: number;
      skipped: number;
    };
    message: string;
  }> {
    try {
      const backend = getVectorBackend(this.env);
      if (backend === "disabled") {
        return {
          ok: false,
          stats: { processed: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 },
          message: "Vector backend is disabled",
        };
      }
      
      if (!provider) {
        const queueStatus = getQueueStatus(this.env);
        return {
          ok: false,
          stats: { processed: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 },
          message: `No embedding provider (${queueStatus.pending} pending)`,
        };
      }
      
      const stats = await runVectorWorkerStore(this.env, provider, config);
      
      return {
        ok: true,
        stats,
        message: `Processed ${stats.processed} jobs: ${stats.succeeded} ok, ${stats.failed} failed, ${stats.retried} retried, ${stats.skipped} skipped`,
      };
    } catch (e) {
      return {
        ok: false,
        stats: { processed: 0, succeeded: 0, failed: 0, retried: 0, skipped: 0 },
        message: "Worker failed: " + String(e),
      };
    }
  }

  /**
   * 注入宿主 embedding 能力（null = 解除）。
   * 注入后 `searchSimilar` 与省略 provider 的 Worker 才会真正工作；
   * 不注入时向量主路径保持停用，不会假装有检索结果。
   */
  setEmbeddingProvider(provider: EmbeddingProvider | null): void {
    setEmbeddingProviderStore(provider);
  }

  /** 当前注入的 embedding provider（宿主用于确认是否已接上） */
  getEmbeddingProvider(): EmbeddingProvider | null {
    return getEmbeddingProviderStore();
  }

  /** configureEmbedding 派生的后台任务（重建索引 / 消费队列）；可等待，便于观测与测试 */
  private vectorWork: Promise<void> = Promise.resolve();

  /** 自动发现（仅回环）只跑一次；进程内复用同一个 promise */
  private embeddingDiscovery: Promise<{ ok: boolean; message: string; source?: string }> | null = null;

  private embeddingEpoch = 0;
  private managedEmbedding?: EmbeddingProvider & { dispose?(): void };

  closeEmbedding(): void {
    this.embeddingEpoch++;
    if (this.managedEmbedding === getEmbeddingProviderStore()) setEmbeddingProviderStore(null);
    this.managedEmbedding?.dispose?.();
    this.managedEmbedding = undefined;
  }

  /** 启动时只自动启用已有兼容权重；绝不因缺配置覆盖旧索引。 */
  initializeEmbedding(cfg: Partial<HttpEmbeddingConfig> | undefined, saved: boolean) {
    if (cfg) {
      const external = cfg.provider !== LOCAL_MODEL_PROVIDER && cfg.provider !== LOCAL_HASH_PROVIDER &&
        !isLoopbackEmbeddingUrl(cfg.baseUrl ?? "");
      if (cfg.enabled !== false && external && (saved || cfg.source != null) && cfg.source !== "manual") {
        this.configureEmbedding(undefined);
        this.config.embedding = cfg;
        const message = "外部向量服务待确认，请检查地址后手动保存；未发送查询或历史正文";
        this.embeddingDiscoveryStatus = { status: "none", source: cfg.source ?? "unknown", message };
        return { ok: false, message };
      }
      return this.configureEmbedding(cfg);
    }
    const idle = this.configureEmbedding(undefined);
    if (this.env.readonly || getVectorBackend(this.env) === "disabled") return idle;
    const old = getEmbeddingConfigStore(this.env);
    const previous = getVectorConfigStore(this.env);
    if (previous && !previous.enabled && (previous.model || old)) return idle;
    const prior = old ?? previous;
    const spec = LOCAL_MODELS.find(m => (!prior?.model || (prior.provider === LOCAL_MODEL_PROVIDER &&
      prior.model === m.id && prior.dimensions === m.dimensions)) && localModelReady(this.env.dataDir, m.id));
    if (spec) return this.configureEmbedding({ provider: LOCAL_MODEL_PROVIDER, model: spec.id, dimensions: spec.dimensions });
    this.embeddingDiscoveryStatus = { status: "none", message: prior?.model ? "保留历史索引，请手动确认向量服务" : "缺少可用本地权重，请安装或离线导入" };
    if (!prior?.model) this.scheduleEmbeddingDiscovery();
    return idle;
  }

  /** 自动发现的最后状态，用于设置页说明「为什么现在是关键词」 */
  private embeddingDiscoveryStatus: {
    status: "pending" | "found" | "none" | "failed";
    message?: string;
    source?: string;
  } | null = null;

  /**
   * 把一段后台工作接到向量任务链上，而不是覆盖。
   * 自动发现本身就是链上的一环：发现成功后 `configureEmbedding` 会再挂上重建索引。
   * 直接赋值会让 `flushVectorWork` 只等到其中一段（甚至漏掉重建）。
   */
  private trackVectorWork(job: Promise<unknown>): void {
    this.vectorWork = this.vectorWork
      .then(() => job)
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /**
   * 等待后台向量任务跑完。
   * 正常运行时宿主不必调用（索引慢一点不影响召回）；它存在的意义是让
   * 「配置完成后立刻断言索引状态」成为可能，避免用例靠 sleep 猜时间。
   */
  async flushVectorWork(): Promise<void> {
    await this.vectorWork;
  }

  /**
   * 按配置装配 embedding provider（`openService` 启动时调用）。
   * 做四件事，任何一步失败都只影响语义路，不影响关键词召回：
   * 1. 建 provider（OpenAI 兼容 HTTP）；
   * 2. 注入全局 provider；
   * 3. 写 `embedding_config` 与 `vector_config.enabled`；
   * 4. 首次配置 / 换模型时后台重建索引并开始消费队列。
   * @returns 是否装配成功；失败原因写日志，不抛给宿主。
   */
  configureEmbedding(cfg: Partial<HttpEmbeddingConfig> | undefined): { ok: boolean; message: string } {
    const oldManaged = this.managedEmbedding;
    const oldProvider = getEmbeddingProviderStore();
    const oldConfig = this.config.embedding;
    if (!cfg || cfg.enabled === false) this.closeEmbedding();
    else this.embeddingEpoch++;
    this.embeddingDiscoveryStatus = null;
    if (!cfg) {
      // 没有任何配置：解除注入，语义路退回关键词
      setEmbeddingProviderStore(null);
      this.config.embedding = undefined;
      return { ok: false, message: "embedding is not enabled" };
    }
    if (cfg.enabled === false) {
      // 显式关闭是**用户意图**，不是失败。保留配置（开关要能记住地址与模型）
      // 只解除注入并把 enabled 落库为 0。
      setEmbeddingProviderStore(null);
      this.config.embedding = { ...cfg, enabled: false };
      if (!this.env.readonly) {
        try {
          const cur = getVectorConfigStore(this.env);
          setVectorConfig(this.env, {
            enabled: false,
            dimensions: cur?.dimensions,
            provider: cur?.provider,
            model: cur?.model,
          });
        } catch {
          // 落库失败不影响关键词召回
        }
      }
      return { ok: true, message: "embedding is disabled" };
    }
    const restore = () => {
      if (this.managedEmbedding !== oldManaged) this.managedEmbedding?.dispose?.();
      this.managedEmbedding = oldManaged;
      setEmbeddingProviderStore(oldProvider);
      if (oldProvider) this.config.embedding = oldConfig;
    };
    // 先记账再解析：配置写错时状态里应显示「有配置但 provider 不可用」
    // 而不是含糊的「未配置」，否则用户不知道该去改什么。
    this.config.embedding = { ...cfg };
    const resolved = resolveEmbeddingConfig(cfg);
    if (!resolved) {
      restore();
      return { ok: false, message: "embedding config is incomplete (need baseUrl, model, dimensions)" };
    }
    if (this.env.readonly) {
      restore();
      return { ok: false, message: "database is readonly; embedding config not applied" };
    }

    let provider: EmbeddingProvider;
    if (resolved.provider === LOCAL_MODEL_PROVIDER && !localModelReady(this.env.dataDir, resolved.model)) {
      restore();
      return { ok: false, message: "本地模型还没装好：去设置页的「向量检索」里点「下载模型」" };
    }
    try {
      provider =
        resolved.provider === LOCAL_HASH_PROVIDER
          ? createLocalHashEmbeddingProvider(resolved.dimensions)
          : resolved.provider === LOCAL_MODEL_PROVIDER
            ? createLocalModelEmbeddingProvider({
                dataDir: this.env.dataDir,
                modelId: resolved.model,
                dimensions: resolved.dimensions,
              })
            : createHttpEmbeddingProvider(resolved);
    } catch (e) {
      restore();
      return { ok: false, message: "failed to create embedding provider: " + String(e) };
    }

    this.managedEmbedding = provider;
    setEmbeddingProviderStore(provider);
    // 修正：配置成功就等于开启。`HttpEmbeddingConfig.enabled` 缺省视为开启
    // 这里把它显式补成 true，`recallAsync` 才不会因为用户没写 enabled 而跳过语义路。
    this.config.embedding = { ...cfg, enabled: true };

    // 用户把后端显式关了（MEMWEAVE_VECTOR_BACKEND=off）：provider 照常注入
    // 状态里要能看出「backend 被关」而不是「没配置」；但不写开启标记、不入队
    // 否则队列只进不出，而且下次开后端还会因为 enabled 已是 true 而跳过重建。
    try {
      if (getVectorBackend(this.env) === "disabled") {
        oldManaged?.dispose?.();
        return { ok: false, message: "vector backend is disabled (MEMWEAVE_VECTOR_BACKEND=off)" };
      }
    } catch {
      restore();
      return { ok: false, message: "vector backend is unavailable" };
    }

    let rebuilding: boolean;
    try {
      rebuilding = vectorWrite(this.env, () => {
        const previous = getVectorConfigStore(this.env);
        const target = provider;
        const changed = updateEmbeddingConfigStore(this.env, target);
        setVectorConfig(this.env, { enabled: true, ...target });
        if (!matchesProvider(this.env, provider)) throw new Error("vector config not persisted");
        const pending = this.env.db.prepare("SELECT needs_reindex FROM vector_config WHERE id=1").get()?.needs_reindex;
        // 同一目标重启保留已完成的分批结果和失败记录，不重置其它进程的租约。
        if (previous?.enabled && getVectorGeneration(this.env).building != null) return true;
        if (changed || !previous?.enabled || pending) {
          beginRebuild(this.env);
          return true;
        }
        return false;
      });
    } catch (e) {
      restore();
      return { ok: false, message: "failed to persist embedding config: " + String(e) };
    }
    oldManaged?.dispose?.();
    try {
      // 多进程时只让后台租约持有者真正跑 embedding / 消费队列
      if (!this.canRunBackground()) {
        return {
          ok: true,
          message: "embedding provider ready; background indexing is owned by another process",
        };
      }
      this.trackVectorWork(
        rebuilding
          ? this.pumpVectorQueue(20).then(() => undefined)
          : this.pumpVectorQueue().then(() => undefined),
      );
      return { ok: true, message: `embedding provider ready (${provider.provider}/${provider.model}, ${provider.dimensions}d)` };
    } catch (e) {
      return { ok: false, message: "failed to schedule embedding work: " + String(e) };
    }
  }

  // settings 使用深合并，显式覆盖旧密钥；带凭据的 URL 不能在重启后静默换成另一端点。
  private persistEmbeddingSettings(cfg: Partial<HttpEmbeddingConfig>): boolean {
    const { enabled, provider, model, dimensions, timeoutMs, source, revision, weightsSha256,
      quantization, pooling, normalize, preprocessing } = cfg;
    let baseUrl = cfg.baseUrl;
    if (baseUrl) {
      try {
        const url = new URL(baseUrl);
        if (url.username || url.password || url.search || url.hash) baseUrl = undefined;
      } catch { baseUrl = undefined; }
    }
    return this.persistSettings({ embedding: { enabled: cfg.baseUrl && !baseUrl ? false : enabled, provider, model,
      dimensions, timeoutMs, source, baseUrl, apiKey: undefined, revision, weightsSha256, quantization,
      pooling, normalize, preprocessing } });
  }

  /**
   * 设置页「保存并测试」/ 开关的唯一入口。
   * 与 `configureEmbedding` 的区别：这里负责把配置验证好再落库 ——
   * 模型留空就从 `/models` 里挑，维度留空就真打一次 `/embeddings` 量出来
   * 用户不必知道 nomic-embed-text 是 768 维。验证失败只回原因，不改现有 provider。
   */
  async applyEmbeddingConfig(input: Pick<Partial<HttpEmbeddingConfig>, "enabled" | "provider" | "baseUrl" |
    "model" | "apiKey" | "dimensions" | "revision" | "weightsSha256" | "quantization" | "pooling" |
    "normalize" | "preprocessing">): Promise<{ ok: boolean; persisted?: boolean; apiKeySessionOnly?: boolean; message: string; model?: string; dimensions?: number }> {
    if (this.env.readonly) return { ok: false, message: "记忆库处于只读模式，无法修改向量配置" };
    const prev = this.config.embedding ?? {};
    const baseUrl = (input.baseUrl ?? "").trim() || String(prev.baseUrl ?? "");
    // 同地址省略 model 才沿用；显式空串交给 HTTP 探测自动挑选。
    const model = input.model?.trim() ?? (baseUrl === prev.baseUrl ? String(prev.model ?? "") : "");
    const apiKey = (input.apiKey ?? "").trim() || (baseUrl === prev.baseUrl ? prev.apiKey : undefined);
    const prior = baseUrl === prev.baseUrl && model === prev.model ? prev : {};
    const identity = {
      revision: input.revision ?? prior.revision, weightsSha256: input.weightsSha256 ?? prior.weightsSha256,
      quantization: input.quantization ?? prior.quantization, pooling: input.pooling ?? prior.pooling,
      normalize: input.normalize ?? prior.normalize, preprocessing: input.preprocessing ?? prior.preprocessing,
    };
    const declaredInput = Number(input.dimensions);
    const providerName =
      (input.provider ?? "").trim() ||
      (prev.provider === LOCAL_HASH_PROVIDER || prev.provider === LOCAL_MODEL_PROVIDER ? String(prev.provider) : "");

    if (input.enabled === false) {
      const next: Partial<HttpEmbeddingConfig> = {
        ...identity,
        enabled: false,
        provider: providerName || prev.provider,
        baseUrl,
        model,
        apiKey,
        dimensions: Number.isFinite(declaredInput) && declaredInput > 0
          ? Math.floor(declaredInput)
          : prev.dimensions,
      };
      const r = this.configureEmbedding(next);
      const persisted = r.ok && this.persistEmbeddingSettings(next);
      return { ...r, persisted, apiKeySessionOnly: r.ok && !!apiKey, message: r.ok ? "语义检索已关闭，召回走关键词 + 关联图" : r.message };
    }

    if (providerName === LOCAL_HASH_PROVIDER) {
      // 内置本地向量：不联网、不需要地址；维度沿用上次或默认 256
      const dims = Number.isFinite(declaredInput) && declaredInput > 0
        ? Math.floor(declaredInput)
        : prev.provider === LOCAL_HASH_PROVIDER && prev.dimensions
          ? Math.floor(prev.dimensions)
          : LOCAL_HASH_DIMENSIONS;
      const next: Partial<HttpEmbeddingConfig> = {
        enabled: true,
        provider: LOCAL_HASH_PROVIDER,
        model: LOCAL_HASH_MODEL,
        dimensions: dims,
      };
      const r = this.configureEmbedding(next);
      const persisted = r.ok && this.persistEmbeddingSettings(next);
      return { ...r, persisted, model: LOCAL_HASH_MODEL, dimensions: dims };
    }

    if (providerName === LOCAL_MODEL_PROVIDER) {
      // 下载式本地模型：要求先把权重装好；之后完全离线
      const spec = getLocalModel(model || (prev.provider === LOCAL_MODEL_PROVIDER ? prev.model : undefined));
      if (!localModelReady(this.env.dataDir, spec.id)) {
        return {
          ok: false,
          message: "本地模型「" + spec.id + "」还没下载：先在这一栏点「下载模型」，之后完全离线",
        };
      }
      // 维度跟着模型走：用户填的只在同模型下有意义，换模型一律以清单为准
      const dims = spec.dimensions;
      const next: Partial<HttpEmbeddingConfig> = {
        enabled: true,
        provider: LOCAL_MODEL_PROVIDER,
        model: spec.id,
        dimensions: dims,
        timeoutMs: 20000,
      };
      const r = this.configureEmbedding(next);
      const persisted = r.ok && this.persistEmbeddingSettings(next);
      return { ...r, persisted, model: spec.id, dimensions: dims };
    }

    if (!baseUrl) {
      return { ok: false, message: "请填写服务地址，例如 http://127.0.0.1:11434/v1" };
    }

    const epoch = ++this.embeddingEpoch;
    const probe = await probeEmbeddingConfig({
      baseUrl,
      model: model || undefined,
      apiKey,
      dimensions: Number.isFinite(declaredInput) && declaredInput > 0 ? Math.floor(declaredInput) : undefined,
    });
    if (epoch !== this.embeddingEpoch) return { ok: false, message: "配置已变更，忽略旧探测结果" };
    if (!probe.ok) return { ok: false, message: probe.message };

    const next: Partial<HttpEmbeddingConfig> = {
      ...identity,
      enabled: true,
      baseUrl,
      provider: "openai-compatible",
      source: "manual",
      model: probe.model,
      dimensions: probe.dimensions,
      apiKey,
      timeoutMs: 15000,
    };
    const r = this.configureEmbedding(next);
    const persisted = r.ok && this.persistEmbeddingSettings(next);
    return { ...r, persisted, apiKeySessionOnly: r.ok && !!apiKey, model: probe.model, dimensions: probe.dimensions };
  }

  /**
   * 设置页「重新探测」——绕过「探测只跑一次」的限制，立即重扫本机。
   * 与启动时一样，显式配置优先：只有在没有可用 provider 时才值得点。
   * 探测失败不清掉现有 provider（宁可保持现状，也不要让用户点一下把语义路弄没）。
   */
  async rediscoverEmbedding(): Promise<{ ok: boolean; persisted?: boolean; message: string; status?: string }> {
    if (this.env.readonly) return { ok: false, message: "记忆库处于只读模式，无法探测 embedding 服务" };
    const epoch = ++this.embeddingEpoch;
    this.embeddingDiscoveryStatus = { status: "pending" };
    let found: DiscoveredEmbeddingConfig | null = null;
    try {
      const env = { ...process.env };
      if (!env.MEMWEAVE_EMBEDDING_DISCOVERY) env.MEMWEAVE_EMBEDDING_DISCOVERY = "1";
      found = await discoverEmbeddingConfig({ env });
    } catch (e) {
      const message = String(e);
      this.embeddingDiscoveryStatus = { status: "failed", message };
      return { ok: false, message };
    }
    if (epoch !== this.embeddingEpoch) return { ok: false, message: "配置已变更" };
    if (!found) {
      this.embeddingDiscoveryStatus = { status: "none", message: "no embedding endpoint found" };
      return { ok: false, message: "未发现本机 embedding 服务；装好 Ollama / LM Studio 后重试", status: "none" };
    }
    const applied = this.configureEmbedding(found);
    this.embeddingDiscoveryStatus = applied.ok
      ? { status: "found", source: found.source }
      : { status: "failed", message: applied.message };
    return { ok: applied.ok, persisted: applied.ok && this.persistEmbeddingSettings(found), message: applied.message, status: found.source };
  }

  /**
   * 自动装配 embedding —— 仅回环（Ollama / LM Studio）。
   * 只在「用户没有显式配置」时由 `openService` 触发；显式配置（包括显式关闭）
   * 一律优先。发现失败不抛错，语义路退回关键词，用户仍可手动配置。
   */
  async autoConfigureEmbedding(
    opts: EmbeddingDiscoveryOptions = {},
  ): Promise<{ ok: boolean; message: string; source?: string }> {
    if (getEmbeddingProviderStore()) return { ok: true, message: "embedding provider already configured" };
    if (this.config.embedding || this.env.readonly) return { ok: false, message: "embedding discovery skipped" };

    const epoch = this.embeddingEpoch;
    this.embeddingDiscoveryStatus = { status: "pending" };
    let found: DiscoveredEmbeddingConfig | null = null;
    try {
      found = await discoverEmbeddingConfig(opts);
    } catch (e) {
      const message = "embedding discovery failed: " + String(e);
      this.embeddingDiscoveryStatus = { status: "failed", message };
      return { ok: false, message };
    }
    if (epoch !== this.embeddingEpoch) return { ok: false, message: "配置已变更" };
    if (!found) {
      const message = "no embedding endpoint found on loopback";
      this.embeddingDiscoveryStatus = { status: "none", message };
      return { ok: false, message };
    }
    // 发现期间用户可能已经手动配置：以用户配置为准，不覆盖
    if (getEmbeddingProviderStore()) {
      this.embeddingDiscoveryStatus = { status: "found", message: "configured while discovering" };
      return { ok: true, message: "embedding provider was configured while discovery was running" };
    }

    const applied = this.configureEmbedding(found);
    this.embeddingDiscoveryStatus = {
      status: applied.ok ? "found" : "failed",
      message: applied.message,
      source: found.source,
    };
    if (applied.ok) {
      this.logger?.info?.(
        "[Vector] embedding discovered: " + found.label + " / " + found.model + " (" + found.dimensions + "d)",
      );
    }
    return { ...applied, source: found.source };
  }

  /**
   * 触发一次自动发现并纳入 `vectorWork`；重复调用返回同一个 promise。
   * `openService` 用它把「默认打开」做在启动路径上：不阻塞启动（探测在后台）
   * 但 `flushVectorWork` 能等到「发现 + 首次建索引」全部结束。
   * vitest 下默认不探测（见 `embeddingDiscoveryEnabled`），避免用例联网。
   */
  scheduleEmbeddingDiscovery(
    opts: EmbeddingDiscoveryOptions = {},
  ): Promise<{ ok: boolean; message: string; source?: string }> | null {
    if (this.embeddingDiscovery) return this.embeddingDiscovery;
    if (this.config.embedding || getEmbeddingProviderStore()) return null;
    if (!embeddingDiscoveryEnabled(opts.env ?? process.env)) return null;

    const run = this.autoConfigureEmbedding(opts);
    this.embeddingDiscovery = run;
    this.trackVectorWork(run);
    return run;
  }

  /**
   * 消费向量索引队列（宿主定时器调用）。
   * 每批默认 10 条，一次最多跑 `maxBatches` 批，避免网络慢时长时间占住定时器。
   * 没有 provider / 后端 disabled / 队列空都直接返回，不做无意义调用。
   * `retryDelayMs` 默认 0：这是周期性任务，60 秒后还会再来一轮
   * 没必要在计时器里再睡 5 秒；真正的退避交给显式调用的 `runVectorWorker`。
   */
  async pumpVectorQueue(
    maxBatches = 5,
    opts: { retryDelayMs?: number; maxRetries?: number } = {},
  ): Promise<{ processed: number; succeeded: number; failed: number }> {
    const total = { processed: 0, succeeded: 0, failed: 0 };
    const provider = getEmbeddingProviderStore();
    if (!provider) return total;
    try {
      if (getVectorBackend(this.env) === "disabled") return total;
      if (!getVectorConfigStore(this.env)?.enabled) return total;
    } catch {
      return total;
    }
    for (let i = 0; i < Math.max(1, maxBatches); i++) {
      const stats = await runVectorWorkerStore(this.env, provider, {
        retryDelayMs: opts.retryDelayMs ?? 0,
        maxRetries: opts.maxRetries,
      });
      total.processed += stats.processed;
      total.succeeded += stats.succeeded;
      total.failed += stats.failed;
      if (stats.processed === 0 || stats.retried > 0) break;
    }
    return total;
  }

  /**
   * 语义相似搜索（宿主接口）。
   * 只有「后端可用 + `vector_config.enabled` + 已注入 provider」三者同时满足才会有结果
   * 否则返回空数组，不抛错。
   */
  async searchSimilar(
    content: string,
    options: { limit?: number; minScore?: number; provider?: EmbeddingProvider } = {},
  ): Promise<Array<{ score: number; content: string; memoryId: string }>> {
    return searchSimilarStore(this.env, content, options);
  }

  /** 获取向量索引队列状态*/
  getVectorQueueStatus(): {
    backend: "sqlite-vec" | "vectra" | "builtin" | "disabled";
    pending: number;
    processing: number;
    done: number;
    failed: number;
  } {
    try {
      const backend = getVectorBackend(this.env);
      const status = getQueueStatus(this.env);
      
      return { backend, ...status };
    } catch {
      return { backend: "disabled", pending: 0, processing: 0, done: 0, failed: 0 };
    }
  }

  /** 重试失败的向量索引任务（用于宿主重新配置 embedding API 后） */
  retryFailedVectorJobs(actor: string): { ok: boolean; retried: number; message: string } {
    try {
      const retried = retryFailedJobs(this.env);
      
      if (retried > 0) {
        addAudit(this.env, {
          actor,
          action: "vector.retry",
          target: "failed-jobs",
          after: `${retried} reset`,
        });
      }
      
      return { ok: true, retried, message: `Reset ${retried} failed jobs to pending` };
    } catch (e) {
      return { ok: false, retried: 0, message: "Failed to retry jobs: " + String(e) };
    }
  }

  /** 清理已完成的向量索引任务（定期维护） */
  pruneVectorJobs(keepRecent: number = 1000): { ok: boolean; pruned: number; message: string } {
    try {
      const pruned = pruneCompletedJobs(this.env, keepRecent);
      
      return { ok: true, pruned, message: `Pruned ${pruned} completed jobs (kept ${keepRecent} recent)` };
    } catch (e) {
      return { ok: false, pruned: 0, message: "Failed to prune jobs: " + String(e) };
    }
  }

  /** 获取 embedding 配置 */
  getEmbeddingConfig(): {
    provider: string | null;
    model: string | null;
    dimensions: number;
    updatedAt: number | null;
  } | null {
    try {
      const config = getEmbeddingConfigStore(this.env);
      
      if (!config) {
        return null;
      }
      
      return {
        provider: config.provider,
        model: config.model,
        dimensions: config.dimensions,
        updatedAt: config.updatedAt,
      };
    } catch {
      return null;
    }
  }

  /** 更新 embedding 配置（检测是否需要重建） */
  updateEmbeddingConfig(config: Parameters<typeof updateEmbeddingConfigStore>[1]): {
    ok: boolean;
    needsReindex: boolean;
    message: string;
  } {
    try {
      const needsReindex = updateEmbeddingConfigStore(this.env, config);
      
      return {
        ok: true,
        needsReindex,
        message: needsReindex
          ? `Config updated. Reindex required (model/provider/dimensions changed)`
          : `Config updated. No reindex needed`,
      };
    } catch (e) {
      return {
        ok: false,
        needsReindex: false,
        message: "Failed to update config: " + String(e),
      };
    }
  }

  /** 同步创建待发布代；后台成功消费完整队列后才替换可读索引。 */
  rebuildVectorIndexNow(): number {
    try {
      if (getVectorBackend(this.env) === "disabled") return 0;
      if (!getVectorConfigStore(this.env)?.enabled) return 0;
      return beginRebuild(this.env);
    } catch (e) {
      this.logger?.warn?.("[Vector] sync reindex failed: " + String(e));
      return 0;
    }
  }

  /** 创建新一代向量索引并入队 */
  async rebuildVectorIndex(): Promise<{
    ok: boolean;
    enqueued: number;
    message: string;
  }> {
    try {
      const backend = getVectorBackend(this.env);
      if (backend === "disabled") {
        return {
          ok: false,
          enqueued: 0,
          message: "Vector backend is disabled",
        };
      }

      if (!getVectorConfigStore(this.env)?.enabled) {
        return {
          ok: false,
          enqueued: 0,
          message: "Vector index is not enabled (vector_config.enabled = false)",
        };
      }

      const enqueued = beginRebuild(this.env);
      return {
        ok: true,
        enqueued,
        message: `Enqueued ${enqueued} memories for reindexing`,
      };
    } catch (e) {
      return {
        ok: false,
        enqueued: 0,
        message: "Failed to rebuild index: " + String(e),
      };
    }
  }

  /**
   * 重置后按当前注入的 provider 重建 embedding / vector 配置行。
   * `resetAll` 把 `embedding_config` 与 `vector_config` 也清了（配置属于「彻底重置」的
   * 一部分），但当前进程里 provider 仍然注入着。如果不同步写回，状态页与 `status`
   * 会说「未配置」，实际语义路又随时可用，直到重启才重新落库 —— 两套状态。
   * 向量数据已随重置清空，所以 `needs_reindex` 保持 0：没有旧向量需要作废。
   * 后端被显式关闭（`MEMWEAVE_VECTOR_BACKEND=off`）时不写开启标记
   * 与 `configureEmbedding` 保持一致，免得下次开后端又跳过重建。
   */
  private restoreLiveEmbeddingConfig(): void {
    const provider = getEmbeddingProviderStore();
    if (!provider || this.env.readonly) return;
    try {
      updateEmbeddingConfigStore(this.env, provider);
      if (getVectorBackend(this.env) === "disabled") return;
      setVectorConfig(this.env, { ...provider, enabled: true });
    } catch {
      // 写回失败不影响重置本身；下次启动 configureEmbedding 会重新落库
    }
  }

  /** 彻底重置：强制备份 → 清库 → 人格恢复出厂 → 审计 */
  async resetAll(actor: string): Promise<Record<string, unknown>> {
    const backup = this.env.backup("before-reset");
    const result = await this.env.withWrite(() => {
      const legacyHandles = this.listImportRollbacks();
      const tables = [
        ...LEVEL_ORDER.map((l) => LAYER_TABLES[l]),
        "candidates",
        "conflicts",
        "links",
        "audit_log",
        "inject_state",
        "budget_ledger",
        "undo_log",
        "persona_history",
        "persona_presets",
        "persona_cards",
        "session_fts",
        "session_files",
        "distill_queue",
        "dream_state",
        "recall_log",
        "memory_fts",
        "memory_embeddings",
        "embedding_jobs",
        "embedding_config",
        // 修正：这三张表此前被漏掉，重置后留下指向已删记忆的悬空数据。
        // l0_messages 同时是隐私面：用户点了「彻底重置」，原始对话必须真的消失
        // 而不是留在库里继续被 reader 读到。
        "l0_messages",
        "memory_conflicts", // 冲突对指向已删的两条记忆，治理页会显示无法解析的冲突
        "session_persona", // 会话级人格覆盖，属于「人格恢复出厂」的一部分
        // 语义路开关也是配置，一并回到「未配置」；下面按当前注入的
        // provider 重建配置行，避免「库里说没配、内存里还在用」的两套状态。
        "vector_config",
      ];
      for (const t of tables) {
        try {
          this.env.db.exec("DELETE FROM " + t);
        } catch {
          // 表不存在（如 session_fts）时忽略
        }
      }
      this.restoreLiveEmbeddingConfig();
      const invalidatedAt = Date.now();
      this.env.db.prepare("UPDATE import_undo SET rolled_back_at = COALESCE(rolled_back_at, ?)").run(invalidatedAt);
      for (const handle of legacyHandles) {
        this.env.db.prepare(
          "INSERT OR IGNORE INTO import_undo (id, created_at, actor, payload, rolled_back_at) VALUES (?, ?, ?, '{}', ?)",
        ).run(handle.rollbackId, handle.at, handle.actor, invalidatedAt);
      }
      this.env.db.exec("DELETE FROM profile_overrides");
      this.env.db.exec("DELETE FROM persona");
      this.seedBuiltinPresets();
      clearMirror(this.config.mirror);
      addAudit(this.env, { actor, action: "reset", target: "all", after: "factory-defaults" });
      return true;
    });
    // vectra 的向量不在 SQLite 里，删表删不掉；索引目录要异步清。
    // sqlite-vec / builtin 走同一分支（表已清空，再清一次是幂等的）。
    if (result) {
      try {
        await clearAllVectorsAsync(this.env);
      } catch {
        // 清索引失败不影响重置：下次重建会覆盖
      }
    }
    const reload = result ? this.reload() : { ok: false, message: "reset failed" };
    return { ok: result, backup, reloadOk: reload.ok, reloadMessage: reload.message };
  }

  // ==================== 工具调用预算管理 ====================

  /**
   * 初始化新轮次的工具预算
   * @param turnId 轮次标识（如 sessionId:turnNumber）
   * @param limits 各工具的调用次数限制（默认：recall=3, read=10, quote=3）
   */
  initToolBudget(turnId: string, limits?: { recall?: number; read?: number; quote?: number }): void {
    this.currentTurnId = turnId;
    this.toolCallBudget.clear();
    
    const defaults = {
      recall: limits?.recall ?? 3,
      read: limits?.read ?? 10,
      quote: limits?.quote ?? 3,
    };
    
    this.toolCallBudget.set("weave_recall", { limit: defaults.recall, used: new Map() });
    this.toolCallBudget.set("weave_read", { limit: defaults.read, used: new Map() });
    this.toolCallBudget.set("weave_quote", { limit: defaults.quote, used: new Map() });
  }

  /**
   * 检查工具调用是否超出预算
   * @param toolName 工具名称
   * @param turnId 当前轮次标识
   * @returns { allowed: boolean, used: number, limit: number, message?: string }
   */
  checkToolBudget(toolName: string, turnId: string): {
    allowed: boolean;
    used: number;
    limit: number;
    message?: string;
  } {
    // 如果轮次变化，自动初始化新预算
    if (this.currentTurnId !== turnId) {
      this.initToolBudget(turnId);
    }
    
    const budget = this.toolCallBudget.get(toolName);
    if (!budget) {
      // 未设置预算的工具不限制
      return { allowed: true, used: 0, limit: -1 };
    }
    
    const used = budget.used.get(turnId) ?? 0;
    const allowed = used < budget.limit;
    
    return {
      allowed,
      used,
      limit: budget.limit,
      message: allowed ? undefined : `Tool ${toolName} exceeded budget: ${used}/${budget.limit} calls in this turn`,
    };
  }

  /**
   * 记录工具调用
   * @param toolName 工具名称
   * @param turnId 当前轮次标识
   */
  recordToolCallBudget(toolName: string, turnId: string): void {
    if (this.currentTurnId !== turnId) {
      this.initToolBudget(turnId);
    }
    
    const budget = this.toolCallBudget.get(toolName);
    if (!budget) return;
    
    const used = budget.used.get(turnId) ?? 0;
    budget.used.set(turnId, used + 1);
  }

  /**
   * 获取当前轮次的工具使用统计
   */
  getToolUsageStats(turnId?: string): Record<string, { used: number; limit: number }> {
    const tid = turnId ?? this.currentTurnId;
    if (!tid) return {};
    
    const stats: Record<string, { used: number; limit: number }> = {};
    
    for (const [toolName, budget] of this.toolCallBudget.entries()) {
      stats[toolName] = {
        used: budget.used.get(tid) ?? 0,
        limit: budget.limit,
      };
    }
    
    return stats;
  }
}

export function serviceStatus(s: WeaveService): StatusReport {
  return s.status();
}

export function defaultPersonaConfig(): PersonaConfig {
  return defaultPersona();
}
