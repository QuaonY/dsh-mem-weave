/**
 * render 模块 —— 从 host/service.ts 纯搬迁（行为不变）。
 * 注入装配（S1 人格 / S2 快照 / S3 delta+召回+原文旁路）
 * 会话轨迹重放、约定小节与原文索引同步。
 */
import { dirname, join } from "node:path";
import { openConflictIds } from "../govern";
import {
  renderAll,
  renderS1,
  sanitizeLine,
  type RenderInput,
} from "../../core/render";
import {
  DEFAULT_PROFILE_CONFIG,
  generateProfileInjection,
  generateUserProfile,
} from "../../profile";
import {
  promiseLine,
  surfacePromises,
} from "../../core/promise";
import { renderHash } from "../../core/hash";
import { temporalEvidence } from "../recall/history";
import { recallDetail, recallDiagnostics, withQuestion, type RecallDiagnostics } from "../recall";
import { classifyQuestion, exclusion, matchesQuestion, unknownAnswer, type QuestionContext } from "../identity";
import type {
  DeltaChange,
  Level,
  MemoryEntry,
  PersonaConfig,
  PersonaRow,
  RenderResult,
} from "../../core/types";
import type { RankedHit } from "../../core/score";
import {
  addLedger,
  bumpAccess,
  computeDelta,
  listMemory,
  recordInjectMetric,
} from "../../store/dao";
import { logRecall } from "../../store/link";
import { queryQuotes, syncSessionIndex, zstdAvailable, type QuoteHit, type QuoteSyncReport } from "../../store/quote";
import type { WeaveEnv } from "../../store/db";

export interface RenderHost {
  env: WeaveEnv;
  config: import("../service").WeaveConfig;
  warn: ((m: string) => void) | null;
  paused: boolean;
  timeZone(): string;
  persona(): PersonaRow;
  getPersonaForSession(sessionId?: string): PersonaConfig;
  listMemory(f: Parameters<typeof listMemory>[1]): MemoryEntry[];
  getMemory(id: string): MemoryEntry | null;
  recall(
    query: string,
    opts?: { limit?: number; project?: string | null; halfLife?: Record<Level, number>; rrfK?: number },
  ): RankedHit[];
  /** 语义召回入口；缺省时 renderTurnAsync 退回同步 recall */
  recallAsync?(
    query: string,
    opts?: { limit?: number; project?: string | null; halfLife?: Record<Level, number>; rrfK?: number },
  ): Promise<RankedHit[]>;
  /**
   * 注入前的条目光脱敏（S2 快照 / delta / 约定 / 重放）。
   * 缺省时原样返回，测试宿主与只读装配不必实现。
   */
  redactForInject?(entries: MemoryEntry[]): MemoryEntry[];
  /** 注入文本（画像摘要）脱敏；缺省时原样返回 */
  redactInjectText?(text: string): string;
  curateLine(sessionId: string, now?: number): string;
}

/** 会话级进程内状态：约定小节是否注入过、本会话写过的/查过的（重放） */
export class SessionRenderState {
  private turns = new Map<string, number>();

  beginTurn(sessionId: string, hostTurn?: number, step = 1): number {
    // 宿主轮号不做基数转换。缺失时仅首步推进，重放或工具续步沿用本轮。
    const previous = this.turns.get(sessionId);
    const n = typeof hostTurn === "number" && Number.isSafeInteger(hostTurn) && hostTurn >= 0
      ? hostTurn : previous === undefined ? 1 : step === 1 ? previous + 1 : previous;
    this.turns.delete(sessionId);
    this.turns.set(sessionId, n);
    if (this.turns.size > 500) {
      const oldest = this.turns.keys().next().value!;
      this.turns.delete(oldest);
      this.promiseShown.delete(oldest);
      this.sessionWrites.delete(oldest);
      this.sessionProjects.delete(oldest);
    }
    return n;
  }

  currentTurn(sessionId: string): number | undefined {
    return this.turns.get(sessionId);
  }
  private promiseShown = new Map<string, string>();
  private sessionWrites = new Map<string, string[]>();
  private sessionProjects = new Map<string, string[]>();

  /**
   * 约定小节去同质：内容和本会话上次注入的一样就不再注入；
   * 首轮（含压缩重放）清空记录。
   */
  promisesFor(sessionId: string, lines: string[], first: boolean): string[] {
    if (first) this.promiseShown.delete(sessionId);
    const key = lines.join("\n");
    if (key === (this.promiseShown.get(sessionId) ?? "")) return [];
    this.promiseShown.set(sessionId, key);
    if (this.promiseShown.size > 500) {
      const firstKey = this.promiseShown.keys().next().value;
      if (firstKey !== undefined && firstKey !== sessionId) this.promiseShown.delete(firstKey);
    }
    return lines;
  }

  /** 仅统计进程内重放缓存的不同条目（最多 20），不是累计写入次数。 */
  recentWriteItems(sessionId: string): number {
    return this.sessionWrites.get(sessionId)?.length ?? 0;
  }

  noteWrite(sessionId: string, id: string): void {
    const list = (this.sessionWrites.get(sessionId) ?? []).filter((x) => x !== id);
    list.push(id);
    this.sessionWrites.set(sessionId, list.slice(-20));
  }

  noteProject(sessionId: string, project: string): void {
    if (!project) return;
    const list = (this.sessionProjects.get(sessionId) ?? []).filter((x) => x !== project);
    list.push(project);
    this.sessionProjects.set(sessionId, list.slice(-8));
  }

  /** 重放附加块：受 S2 预算约束（snapshotMaxChars 的一半） */
  replayBlock(host: RenderHost, sessionId: string, project?: string): string {
    return this.replayStats(host, sessionId, project).text;
  }

  replayStats(host: RenderHost, sessionId: string, project?: string) {
    const en = host.config.promptLang === "en";
    const max = Math.max(200, Math.floor((host.config.budget.snapshotMaxChars ?? 2000) / 2));
    const lines: string[] = [];
    const frozen = openConflictIds(host.env);
    const rawWrites = (this.sessionWrites.get(sessionId) ?? [])
      .map((id) => host.getMemory(id))
      .filter((e): e is MemoryEntry => !!e && e.status === "active" && !frozen.has(e.id) && inProject(e, project));
    // 重放块同样按隐私策略脱敏（不能因为绕过 recall 就漏掉）
    const writes = host.redactForInject ? host.redactForInject(rawWrites) : rawWrites;
    const contentStarts: number[] = [];
    if (writes.length > 0) {
      lines.push(en ? "## Memories written in this session" : "## 本会话写过的记忆");
      let length = lines[0].length;
      for (const e of writes) {
        const prefix = `- [${e.level}] `;
        const content = sanitizeLine(e.content);
        if (content) contentStarts.push(length + 1 + prefix.length);
        lines.push(prefix + content);
        length += 1 + prefix.length + content.length;
      }
    }
    const projects = (this.sessionProjects.get(sessionId) ?? []).filter((p) => project === undefined || p === project);
    if (projects.length > 0) {
      lines.push(en ? "## Projects looked up in this session" : "## 本会话查过的项目");
      for (const p of projects) {
        const n = host.listMemory({ project: p, status: "active", limit: 200 }).length;
        // 清洗项目名称
        lines.push("- " + sanitizeLine(p) + (en ? " (" + n + " entries)" : "（" + n + " 条）"));
      }
    }
    const raw = lines.join("\n");
    const end = raw.length > max ? max - 1 : raw.length;
    // 保留了部分正文也算一条；只有标题、层名前缀或项目提示不算。
    const items = contentStarts.filter(start => start < end).length;
    return { text: raw.length > max ? raw.slice(0, end) + "…" : raw, items, trimmed: writes.length - items };
  }
}

export function renderPersona(
  host: RenderHost,
  modelHint?: string,
): { prefix: string; thinking: string; suffix: string; blocks: string[]; warn: string[] } {
  return renderS1(host.persona().config, modelHint, host.config.budget);
}

/** 用户画像注入块：未启用或没内容时返回 undefined */
function userProfileBlock(host: RenderHost): string | undefined {
  const profileConfig = host.config.profile ?? DEFAULT_PROFILE_CONFIG;
  if (!(profileConfig.enabled && profileConfig.injectToS2)) return undefined;
  const profile = generateUserProfile(host.env, profileConfig);
  // 保留原对象的来源校验关联，generateProfileInjection 会据裁剪后的条目重算摘要。
  const categories = ["preferences", "communicationStyle", "goals", "boundaries", "relationship"] as const;
  for (const key of categories) {
    profile[key] = profile[key].filter(item => item.trace && !item.trace.project);
  }
  if (!categories.some(key => profile[key].length)) return undefined;
  const text = generateProfileInjection(profile, profileConfig);
  // 段标题由 renderAll 按 promptLang 统一加；去掉注入文本自带的中文标题，避免重复与语言错配
  const body = text.replace(/^## [^\n]*\n+/, "");
  return host.redactInjectText ? host.redactInjectText(body) : body;
}

/** 注入前按隐私策略处理条目；宿主没实现时原样返回 */
function redactEntries(host: RenderHost, entries: MemoryEntry[]): MemoryEntry[] {
  return host.redactForInject ? host.redactForInject(entries) : entries;
}

/**
 * delta 的脱敏。
 * `redactForInject` 在 `filter` 策略下会删条目，因此按 id 回填并跳过被删项
 * 不能按下标一一对应。
 */
function redactDelta(host: RenderHost, delta: DeltaChange[]): DeltaChange[] {
  if (!host.redactForInject || delta.length === 0) return delta;
  const byId = new Map(host.redactForInject(delta.map((d) => d.entry)).map((e) => [e.id, e]));
  const out: DeltaChange[] = [];
  for (const d of delta) {
    const entry = byId.get(d.entry.id);
    if (!entry) continue;
    out.push(entry === d.entry ? d : { ...d, entry });
  }
  return out;
}

export function preview(host: RenderHost, modelHint?: string): RenderResult {
  const input: RenderInput = {
    persona: host.persona().config,
    modelHint,
    budget: host.config.budget,
    snapshotItems: snapshotItems(host),
    delta: [],
    recallHits: [],
    quotes: [],
    userProfile: userProfileBlock(host),
    promptLang: host.config.promptLang,
  };
  return renderAll(input);
}

/** 真实预览 - 模拟实际注入场景（包括 delta、召回、S3） */
export function previewWithContext(
  host: RenderHost,
  params?: { modelHint?: string; sessionId?: string; query?: string; first?: boolean },
): RenderResult {
  const { modelHint, sessionId = "preview-session", query, first = true } = params ?? {};

  const frozenIds = openConflictIds(host.env);
  const delta: DeltaChange[] = first
    ? []
    : redactDelta(host, computeDelta(host.env, sessionId, new Map()).filter((d) => !frozenIds.has(d.entry.id)));

  let hits: RankedHit[] = [];
  if (query?.trim() && !host.paused) {
    hits = host.recall(query, {
      limit: Math.min(host.config.memory.hitTopK, host.config.budget.recallMaxItems),
    });
  }

  // 模拟原文旁路（无召回时）
  const quotes = !first && hits.length === 0 && query ? quoteLookup(host, query) : [];
  const promises = host.config.promise.enabled ? promiseLines(host) : [];

  const input: RenderInput = {
    persona: host.persona().config,
    modelHint,
    budget: host.config.budget,
    snapshotItems: snapshotItems(host), // 首轮和后续都提供，renderAll 会根据是否为空处理
    delta,
    recallHits: hits,
    quotes,
    promises,
    userProfile: userProfileBlock(host),
    firstTurn: first,
    promptLang: host.config.promptLang,
  };

  return renderAll(input);
}

/** S2 快照取材：soul / user / rules / project 的 active 条目 + tier=core 的 fact/lesson/topic（open 冲突双方便都不注入） */
function inProject(entry: MemoryEntry, project?: string, now = Date.now()): boolean {
  return !exclusion(entry, project, now);
}

export function snapshotItems(host: RenderHost, project?: string): MemoryEntry[] {
  const frozen = openConflictIds(host.env);
  const levels: Level[] = ["soul", "user", "rules", "project"];
  const out: MemoryEntry[] = [];
  for (const level of levels) {
    out.push(...host.listMemory({ level, status: "active" }).filter((e) => !frozen.has(e.id)));
  }
  // 首轮记忆可用性 - 添加 tier=core 的其他层级
  const coreOnlyLevels: Level[] = ["fact", "lesson", "topic"];
  for (const level of coreOnlyLevels) {
    const coreEntries = host.listMemory({ level, status: "active", coreOnly: true }).filter(
      (e) => !frozen.has(e.id) && e.tier === "core",
    );
    out.push(...coreEntries);
  }
  return redactEntries(host, out.filter((entry) => inProject(entry, project)));
}
/**
 * 装配一轮注入：S2 首轮 / S3 后续（delta+召回+原文旁路）。
 * 互斥暂停（paused）时只算不注入，返回空串。
 */
export function renderTurn(
  host: RenderHost,
  state: SessionRenderState,
  input: TurnInput,
): { result: RenderResult; inject: boolean; s2: string; s3: string } {
  const t0 = nowMs();
  const turn = prepareTurn(host, input);
  const recall = (query: string) => withQuestion(turn.question, turn.diagnostics, () => host.recall(query, recallOptions(host, input)));
  let hits: RankedHit[] = [];
  if (input.query?.trim() && !host.paused && !turn.question.kinds.includes("history")) {
    hits = recall(input.query);
  }
  const recalledAt = nowMs();
  const out = finishTurn(host, state, turn, hits);
  recordInject(host, input, out, recalledAt - t0, nowMs() - t0);
  return out;
}

/**
 * 异步装配一轮注入。
 * 与 `renderTurn` 唯一的区别是「召回那一步可能等一次 embedding」。
 * 宿主没实现 `recallAsync` 时行为与同步版一致。
 */
export async function renderTurnAsync(
  host: RenderHost,
  state: SessionRenderState,
  input: TurnInput,
): Promise<{ result: RenderResult; inject: boolean; s2: string; s3: string }> {
  const t0 = nowMs();
  const turn = prepareTurn(host, input);
  const recall = (query: string) => withQuestion(turn.question, turn.diagnostics, () => host.recall(query, recallOptions(host, input)));
  let hits: RankedHit[] = [];
  if (input.query?.trim() && !host.paused && !turn.question.kinds.includes("history")) {
    const opts = recallOptions(host, input);
    if (host.recallAsync) {
      try {
        hits = await withQuestion(turn.question, turn.diagnostics, () => host.recallAsync!(input.query!, opts));
      } catch (e) {
        host.warn?.("async recall failed, falling back to sync: " + String(e));
        hits = recall(input.query);
      }
    } else {
      hits = recall(input.query);
    }
  }
  const recalledAt = nowMs();
  const out = finishTurn(host, state, turn, hits);
  recordInject(host, input, out, recalledAt - t0, nowMs() - t0);
  return out;
}

/** 单调时钟（毫秒）；没有 performance 的旧环境退回 Date.now */
function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

/**
 * 记录本轮注入耗时与规模。
 * inject_ms 是整轮装配（含检索），recall_ms 是其中检索那一段；只读模式下跳过。
 */
function recordInject(
  host: RenderHost,
  input: TurnInput,
  out: ReturnType<typeof finishTurn>,
  recallMs: number,
  injectMs: number,
): void {
  if (host.env.readonly) return;
  try {
    let items = out.replayItems ?? 0;
    for (const seg of out.result.segments) if (seg.name !== "s1-persona") items += seg.items;
    recordInjectMetric(host.env, {
      sessionId: input.sessionId,
      at: Date.now(),
      turn: input.turn ?? 0,
      injectMs,
      recallMs,
      chars: out.s2.length + out.s3.length,
      items,
      injected: out.inject,
    });
  } catch (e) {
    host.warn?.("inject metric write failed (readonly?): " + String(e));
  }
}

function recallOptions(host: RenderHost, input: TurnInput) {
  return {
    limit: Math.min(host.config.memory.hitTopK, host.config.budget.recallMaxItems),
    ...(input.project !== undefined ? { project: input.project } : {}),
  };
}

function prepareTurn(host: RenderHost, input: TurnInput) {
  const question = input.question ?? classifyQuestion(input.query ?? "", { ...input, language: host.config.promptLang });
  return { ...input, question, diagnostics: recallDiagnostics() };
}

interface TurnInput {
  question?: QuestionContext;
  project?: string;
  sessionId: string;
  first: boolean;
  modelHint?: string;
  query?: string;
  baseline: Map<string, number>;
  /** 本会话第几轮（recall_log 分组用） */
  turn?: number;
  /** 压缩后重放（S2 + 本会话写过的 + 查过的项目） */
  replay?: boolean;
}

/** 拿到 hits 之后的共同装配（同步 / 异步入口共用） */
function finishTurn(
  host: RenderHost,
  state: SessionRenderState,
  input: TurnInput & { question: QuestionContext; diagnostics: RecallDiagnostics },
  hits: RankedHit[],
): { result: RenderResult; inject: boolean; s2: string; s3: string; replayItems?: number } {
  // 使用会话级 persona（如果有）
  const { question, diagnostics } = input;
  const focused = !!question.identity || question.kinds.length > 0;
  const personaCfg = host.getPersonaForSession(input.sessionId);
  if (question.kinds.includes("history")) {
    const budget = host.config.budget;
    const { past, current } = temporalEvidence(host, input.query ?? "", question, budget.recallMaxItems);
    const result = renderAll({ persona: personaCfg, modelHint: input.modelHint, budget, snapshotItems: [], delta: [], recallHits: [], promptLang: host.config.promptLang });
    const rows = past.flatMap((row, i) => current?.[i] ? [row, current[i]] : [row]).concat(current?.slice(past.length) ?? []);
    const selected = rows.slice(0, budget.recallMaxItems);
    let s3 = "";
    while (selected.length) {
      const historicalEvidence = selected.filter(r => r.routes.includes("history")).map(r => r.content);
      const currentEvidence = selected.filter(r => !r.routes.includes("history")).map(r => r.content);
      const text = JSON.stringify({ asOf: question.asOf ?? null, historicalEvidence,
        ...(current ? { currentEvidence, historyUnknown: !historicalEvidence.length, currentUnknown: !currentEvidence.length } : {}) });
      if (text.length <= budget.recallMaxChars) { s3 = text; break; }
      selected.pop();
    }
    if (!s3 && !host.paused) s3 = unknownAnswer(question).slice(0, budget.recallMaxChars);
    const segment = { name: "s3-recall" as const, items: selected.length, trimmed: rows.length - selected.length, chars: s3.length, text: s3 };
    result.segments = [...result.segments.filter(s => s.name === "s1-persona"), segment];
    result.s2 = "";
    result.s3 = result.dynamicContext = s3;
    result.hash = renderHash([result.s1.prefix, result.s1.thinking, result.s1.suffix, "", s3]);
    if (!host.env.readonly && !host.paused) {
      try {
        addLedger(host.env, { sessionId: input.sessionId, segment: segment.name, chars: segment.chars, items: segment.items, trimmed: segment.trimmed, detail: JSON.stringify({ history: selected.map(r => r.id) }) });
      } catch { host.warn?.("history ledger unavailable"); }
    }
    return { result, inject: !host.paused, s2: "", s3 };
  }
  const frozenIds = openConflictIds(host.env);
  const now = Date.now();
  const allowed = (entry: MemoryEntry) => !exclusion(entry, input.project, now, frozenIds) && matchesQuestion(question, entry, host.config.searchTerms.enabled);
  const grouped = new Map<Level, string[]>();
  for (const { id, entry } of hits) {
    const ids = grouped.get(entry.level) ?? [];
    ids.push(id);
    grouped.set(entry.level, ids);
  }
  const verified = new Map<string, number>();
  for (const [level, ids] of grouped) {
    for (const entry of host.listMemory({ level, ids, status: "active" })) {
      if (allowed(entry)) verified.set(entry.id, entry.updatedAt);
    }
  }
  hits = hits.filter(hit => verified.get(hit.id) === hit.entry.updatedAt);
  const delta: DeltaChange[] = input.first
    ? []
    : redactDelta(
        host,
        computeDelta(host.env, input.sessionId, input.baseline).filter((d) =>
          allowed(d.entry)),
      );
  if (input.query?.trim() && !host.paused) {
    // 只读模式下 bumpAccess/logRecall 失败不影响注入
    if (!host.env.readonly) {
      try {
        bumpAccess(host.env, hits.map((h) => h.id));
      } catch (e) {
        host.warn?.("bumpAccess failed (readonly?): " + String(e));
      }
      try {
        // 记命中原因（keyword/vector/link/terms 的组合），排障时不必再重跑召回
        const reasons = new Map(hits.map((h) => [h.id, h.routes.join("+")]));
        logRecall(host.env, hits.map((h) => h.id), input.sessionId, input.turn ?? 0, Date.now(), reasons);
      } catch (e) {
        host.warn?.("recall_log write failed (readonly?): " + String(e));
      }
    }
  }
  // 仅关键词与语义两路都空时才走原文旁路
  const quotes = !focused && !input.first && input.project === undefined && hits.length === 0 ? quoteLookup(host, input.query ?? "") : [];
  // 约定小节；内容和本会话上次注入的一样就不再注入（同 delta 无变化零注入）
  const promises = (!focused || question.kinds.includes("promise")) && host.config.promise.enabled
    ? state.promisesFor(input.sessionId, promiseLines(host, now, input.project), input.first || focused) : [];
  const result = renderAll({
    persona: personaCfg,
    modelHint: input.modelHint,
    budget: host.config.budget,
    snapshotItems: input.first ? snapshotItems(host, input.project).filter(allowed) : [],
    delta,
    recallHits: hits,
    quotes,
    promises,
    userProfile: !focused && input.first && !input.project ? userProfileBlock(host) : undefined,
    firstTurn: input.first,
    promptLang: host.config.promptLang,
  });
  const recallSegment = result.segments.find(s => s.name === "s3-recall");
  diagnostics.returned = recallSegment?.items ?? 0;
  diagnostics.trimmed += recallSegment?.trimmed ?? 0;
  const extraRows: Array<{ segment: string; chars: number; items: number; trimmed: number }> = [];
  const inject = !host.paused;
  let s2 = input.first ? result.s2 : "";
  // 首轮约定仍跟在快照后，只把预算裁剪后的召回段放入 S3。
  const promiseText = result.segments.find((s) => s.name === "s3-promise")?.text ?? "";
  if (input.first && promiseText) s2 = s2 ? s2 + "\n\n" + promiseText : promiseText;
  let replayItems = 0;
  if (!focused && input.first && input.replay) {
    const extra = state.replayStats(host, input.sessionId, input.project);
    replayItems = extra.items;
    if (extra.text) s2 = s2 ? s2 + "\n\n" + extra.text : extra.text;
    extraRows.push({ segment: "s2-replay", chars: extra.text.length, items: extra.items, trimmed: extra.trimmed });
  }
  // S3 末尾的【待整理】一行（数量变化才出现，每会话每天最多一次）
  let s3 = input.first ? result.segments.find((s) => s.name === "s3-recall")?.text ?? "" : result.s3;
  if (!input.first) {
    let line = "";
    try {
      line = host.curateLine(input.sessionId);
    } catch {
      line = "";
    }
    if (line) {
      s3 = s3 ? s3 + "\n\n" + line : line;
      extraRows.push({ segment: "s3-curate", chars: line.length, items: 0, trimmed: 0 });
    }
  }
  const fallback = question.kinds.length > 0 && !s2 && !s3;
  if (fallback) s3 = unknownAnswer(question).slice(0, host.config.budget.recallMaxChars);
  // 最终装配后再记账，暂停只记监控，兜底回答也占用召回预算。
  if (inject && !host.env.readonly) {
    try {
      for (const seg of result.segments) {
        const recall = seg.name === "s3-recall";
        addLedger(host.env, {
          sessionId: input.sessionId, segment: seg.name,
          chars: recall && fallback ? s3.length : seg.chars, items: seg.items, trimmed: seg.trimmed,
          detail: recall ? [recallDetail(hits.slice(0, seg.items)), JSON.stringify(diagnostics)].filter(Boolean).join("\n") : undefined,
        });
      }
      for (const row of extraRows) addLedger(host.env, { sessionId: input.sessionId, ...row });
    } catch (e) {
      host.warn?.("addLedger failed: " + String(e));
    }
  }
  return { result, inject, s2, s3, replayItems };
}

/** S3 约定小节的行（绝对日期） */
export function promiseLines(host: RenderHost, now: number = Date.now(), project?: string): string[] {
  const tz = host.timeZone();
  const frozen = openConflictIds(host.env);
  const candidates = redactEntries(
    host,
    host.listMemory({ status: "active", pendingPromise: true }).filter((e) => !frozen.has(e.id) && inProject(e, project)),
  );
  const list = surfacePromises(candidates, now, tz, host.config.promise);
  return list.map((e) => promiseLine(e, now, tz, host.config.promptLang === "en" ? "en" : "zh"));
}

/** 会话原文旁路：FTS 索引未建时返回空 */
export function quoteLookup(host: Pick<RenderHost, "env" | "config" | "paused">, query: string): QuoteHit[] {
  if (host.paused || host.config.quote.enabled !== true || !query || !zstdAvailable()) return [];
  return queryQuotes(host.env, query, 3, { indexDays: host.config.quote.indexDays, sessionsDir: quoteSessionsDir(host) });
}

/** 原文旁路数据源：$DSH_HOME/sessions（config.quote.sessionsDir 可覆盖） */
export function quoteSessionsDir(host: Pick<RenderHost, "env" | "config">): string {
  if (typeof host.config.quote.sessionsDir === "string" && host.config.quote.sessionsDir.length > 0) {
    return host.config.quote.sessionsDir;
  }
  const home = process.env.DSH_HOME;
  if (typeof home === "string" && home.length > 0) return join(home, "sessions");
  return join(dirname(host.env.dataDir), "sessions");
}

/**
 * 按文件 mtime 增量同步会话原文索引。
 * zstd 不可用时强制 quote.enabled=false（降级分支），返回 available:false。
 */
export async function refreshQuoteIndex(
  host: Pick<RenderHost, "env" | "config" | "paused"> & { canRunBackground(): boolean },
  opts?: { now?: number; stopped?: () => boolean },
): Promise<QuoteSyncReport> {
  const empty = (reason: QuoteSyncReport["reason"]): QuoteSyncReport =>
    ({ available: reason !== "zstd", files: 0, indexed: 0, skipped: 0, pruned: 0, rows: 0, reason });
  if (opts?.stopped?.()) return empty("cancelled");
  if (!zstdAvailable()) {
    host.config.quote.enabled = false;
    return empty("zstd");
  }
  if (host.config.quote.enabled !== true) return empty("disabled");
  if (host.env.readonly) return empty("readonly");
  if (host.paused) return empty("paused");
  if (!host.canRunBackground()) return empty("lease");
  const sessionsDir = quoteSessionsDir(host);
  const indexDays = host.config.quote.indexDays;
  let leaseCheck = Date.now();
  return syncSessionIndex(host.env, {
    sessionsDir, indexDays, now: opts?.now,
    active: () => {
      if (opts?.stopped?.() || host.paused || host.config.quote.enabled !== true ||
          host.config.quote.indexDays !== indexDays || quoteSessionsDir(host) !== sessionsDir) return false;
      if (Date.now() - leaseCheck < 30000) return true;
      leaseCheck = Date.now();
      return host.canRunBackground();
    },
  });
}
