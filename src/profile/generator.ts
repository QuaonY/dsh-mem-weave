/**
 * 用户画像生成器
 * 从 user/soul/fact/project 层记忆聚合用户画像
 */

import type { WeaveEnv } from "../store/db";
import type { Level, MemoryEntry } from "../core/types";
import type { UserProfile, ProfileItem, ProfileConfig, ProfileSource, ProfileBasis, ProfileCategory } from "./types";
import { DEFAULT_PROFILE_CONFIG } from "./types";
import { sourceRef, eligible, currentSources, conflictSet } from "../store/derived";
import { listMemory, listConflicts } from "../store/dao";

/**
 * 从记忆层获取画像相关的记忆
 */
const PROFILE_LEVELS: Level[] = ['user', 'soul', 'fact', 'project'];

function getProfileMemories(env: WeaveEnv, frozen: Set<string>): MemoryEntry[] {
  return PROFILE_LEVELS.flatMap(level => listMemory(env, { level, status: 'active' })
    .filter(e => eligible(e) && !frozen.has(e.id))
    .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt));
}

/**
 * 检测画像内容是否包含敏感关键词
 */
function containsSensitiveKeywords(
  content: string,
  keywords: string[],
  sensitiveList: string[]
): boolean {
  const lowerContent = content.toLowerCase();
  const lowerKeywords = keywords.map(k => k.toLowerCase());
  
  for (const sensitive of sensitiveList) {
    const lowerSensitive = sensitive.toLowerCase();
    if (lowerContent.includes(lowerSensitive) || lowerKeywords.includes(lowerSensitive)) {
      return true;
    }
  }
  
  return false;
}

/**
 * 从记忆推断画像项的分类，并返回命中的规则名（画像依据可追溯）
 */
function inferCategoryWithRule(memory: MemoryEntry): { category: ProfileCategory; rule: string } {
  const content = memory.content.toLowerCase();
  const keywords = memory.keywords.map(k => k.toLowerCase());
  
  // 边界/禁区相关
  if (
    content.includes('不要') ||
    content.includes('不应该') ||
    content.includes('不能') ||
    content.includes('禁止') ||
    keywords.some(k => k.includes('禁止') || k.includes('不要'))
  ) {
    return { category: 'boundary', rule: 'boundary-keyword' };
  }
  
  // 目标相关
  if (
    content.includes('希望') ||
    content.includes('想要') ||
    content.includes('目标') ||
    content.includes('期望') ||
    keywords.some(k => k.includes('目标') || k.includes('期望'))
  ) {
    return { category: 'goal', rule: 'goal-keyword' };
  }
  
  // 沟通风格相关
  if (
    content.includes('喜欢') && (content.includes('说话') || content.includes('交流')) ||
    content.includes('沟通') ||
    content.includes('语气') ||
    keywords.some(k => k.includes('沟通') || k.includes('风格'))
  ) {
    return { category: 'communication', rule: 'communication-keyword' };
  }
  
  // 关系相关
  if (memory.level === 'soul') {
    return { category: 'relationship', rule: 'soul-level' };
  }
  if (content.includes('关系') || content.includes('互动') || keywords.some(k => k.includes('关系'))) {
    return { category: 'relationship', rule: 'relationship-keyword' };
  }
  
  // 默认：偏好
  return { category: 'preference', rule: 'default-preference' };
}

/**
 * 从记忆推断来源类型
 */
function inferSource(memory: MemoryEntry): ProfileSource {
  const content = memory.content.toLowerCase();
  
  // 明说：明确的第一人称陈述
  if (
    content.includes('我喜欢') ||
    content.includes('我希望') ||
    content.includes('我不') ||
    content.includes('我想') ||
    content.includes('我的')
  ) {
    return 'stated';
  }
  
  // 观察：第三人称记录或多次确认（importance 全库 1–5 制）
  if (memory.accessCount >= 2 || memory.importance >= 4) {
    return 'observed';
  }
  
  // 推断：其他
  return 'inferred';
}

/**
 * 计算置信度
 */
function calculateConfidence(memory: MemoryEntry, source: ProfileSource): number {
  let confidence = memory.confidence ?? 0.5;
  
  // 根据来源调整
  if (source === 'stated') {
    confidence = Math.max(confidence, 0.9);
  } else if (source === 'observed') {
    confidence = Math.max(confidence, 0.7);
  } else {
    // inferred
    confidence = Math.min(confidence, 0.7);
  }
  
  // 根据 importance 调整（1–5 制）
  if (memory.importance >= 4) {
    confidence += 0.1;
  } else if (memory.importance < 3) {
    confidence -= 0.1;
  }
  
  // 根据访问次数调整
  if (memory.accessCount >= 3) {
    confidence += 0.05;
  }
  
  return Math.max(0.1, Math.min(1.0, confidence));
}

/**
 * 生成画像摘要
 */
function generateSummary(items: ProfileItem[]): string {
  const parts: string[] = [];
  
  const preferences = items.filter(i => i.category === 'preference');
  const goals = items.filter(i => i.category === 'goal');
  const communication = items.filter(i => i.category === 'communication');
  const boundaries = items.filter(i => i.category === 'boundary');
  const relationship = items.filter(i => i.category === 'relationship');
  
  if (preferences.length > 0) {
    parts.push(`偏好：${preferences.slice(0, 3).map(p => p.content).join('；')}`);
  }
  
  if (goals.length > 0) {
    parts.push(`目标：${goals.slice(0, 2).map(g => g.content).join('；')}`);
  }
  
  if (communication.length > 0) {
    parts.push(`沟通：${communication[0].content}`);
  }
  
  if (boundaries.length > 0) {
    parts.push(`边界：${boundaries.slice(0, 2).map(b => b.content).join('；')}`);
  }
  
  if (relationship.length > 0) {
    parts.push(`关系：${relationship[0].content}`);
  }
  
  return parts.join('。') || '暂无画像信息。';
}

/** 把本次生成过程收成一份依据快照 */
function buildBasis(
  items: ProfileItem[],
  scanned: number,
  excluded: { sensitive: number; lowConfidence: number; expired: number },
  now: number,
  config: ProfileConfig,
): ProfileBasis {
  const byCategory: Record<ProfileCategory, number> = {
    preference: 0,
    communication: 0,
    goal: 0,
    boundary: 0,
    relationship: 0,
  };
  const bySource: Record<ProfileSource, number> = { stated: 0, observed: 0, inferred: 0 };
  for (const item of items) {
    byCategory[item.category] += 1;
    bySource[item.source] += 1;
  }
  return {
    generatedAt: now,
    levels: PROFILE_LEVELS.slice(),
    scanned,
    used: items.length,
    excluded: { ...excluded },
    evidenceIds: items.flatMap((i) => i.evidenceIds),
    byCategory,
    bySource,
    thresholds: {
      minConfidence: config.minConfidence,
      inferredExpiryDays: config.inferredExpiryDays,
      sensitiveKeywords: config.sensitiveKeywords.length,
    },
  };
}

function hasOverrides(env: WeaveEnv): boolean {
  return !env.readonly || !!env.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='profile_overrides'").get();
}

function markProfileUpdated(env: WeaveEnv): void {
  env.db.prepare("INSERT OR REPLACE INTO profile_overrides VALUES ('updatedAt', ?)").run(String(Date.now()));
}

export function exclusions(env: WeaveEnv): Set<string> {
  if (!hasOverrides(env)) return new Set();
  return new Set(env.db.prepare("SELECT key FROM profile_overrides WHERE key NOT IN ('description', 'updatedAt')").all().map(row => String(row.key)));
}

/**
 * 生成用户画像
 */
export function generateUserProfile(
  env: WeaveEnv,
  config: ProfileConfig = DEFAULT_PROFILE_CONFIG
): UserProfile {
  const hidden = exclusions(env);
  
  const frozen = new Set<string>();
  for (const c of listConflicts(env, "open")) {
    for (const t of c.contenders) frozen.add(t.id);
  }
  const memories = getProfileMemories(env, frozen);
  const items: ProfileItem[] = [];
  const now = Date.now();
  const excluded = { sensitive: 0, lowConfidence: 0, expired: 0 };
  
  for (const memory of memories) {
    // 跳过敏感内容
    if (containsSensitiveKeywords(memory.content, memory.keywords, config.sensitiveKeywords)) {
      excluded.sensitive += 1;
      continue;
    }
    
    const source = inferSource(memory);
    const confidence = calculateConfidence(memory, source);
    
    // 跳过低置信度项
    if (confidence < config.minConfidence) {
      excluded.lowConfidence += 1;
      continue;
    }
    
    const { category, rule } = inferCategoryWithRule(memory);
    
    // 计算过期时间（仅 inferred）
    let expiresAt = memory.validTo ?? undefined;
    if (source === 'inferred') {
      const expiryMs = config.inferredExpiryDays * 24 * 60 * 60 * 1000;
      expiresAt = Math.min(expiresAt ?? Infinity, memory.updatedAt + expiryMs);
      
      // 跳过已过期的推断
      if (expiresAt <= now) {
        excluded.expired += 1;
        continue;
      }
    }
    
    const sourceVersion = sourceRef(env, memory).version;
    if (hidden.has(sourceVersion)) continue;
    items.push({
      category,
      content: memory.content,
      source,
      confidence,
      evidenceIds: [memory.id],
      lastConfirmedAt: memory.updatedAt,
      expiresAt,
      trace: {
        level: memory.level,
        project: memory.project,
        sourceVersion,
        categoryRule: rule,
        importance: memory.importance,
        accessCount: memory.accessCount,
        memoryConfidence: memory.confidence ?? null,
        updatedAt: memory.updatedAt,
      },
    });
  }
  
  // 按置信度排序
  items.sort((a, b) => b.confidence - a.confidence);
  
  // 分类
  const preferences = items.filter(i => i.category === 'preference');
  const communicationStyle = items.filter(i => i.category === 'communication');
  const goals = items.filter(i => i.category === 'goal');
  const boundaries = items.filter(i => i.category === 'boundary');
  const relationship = items.filter(i => i.category === 'relationship');
  
  // 画像按需派生，读取本身不是一次更新。空库无更新时间。
  const edit = hasOverrides(env) && env.db.prepare("SELECT value FROM profile_overrides WHERE key='updatedAt'").get();
  const generatedAt = items.reduce((latest, item) => Math.max(latest, item.lastConfirmedAt ?? 0), Number(edit && edit.value) || 0);
  const profile: UserProfile = {
    summary: generateSummary(items),
    preferences,
    communicationStyle,
    goals,
    boundaries,
    relationship,
    generatedAt,
    baseMemoryCount: memories.length,
    basis: buildBasis(items, memories.length, excluded, generatedAt, config),
  };
  origins.set(profile, env);
  return profile;
}

/** 仅画像管理 RPC 读取手写描述，避免进入自动注入和工具。 */
export function profileForDisplay(env: WeaveEnv, config?: ProfileConfig): UserProfile {
  const profile = generateUserProfile(env, config);
  const row = hasOverrides(env) && env.db.prepare("SELECT value FROM profile_overrides WHERE key='description'").get();
  if (row) profile.customDescription = String(row.value);
  profile.lastUpdatedAt = profile.generatedAt;
  return profile;
}

export function saveDescription(env: WeaveEnv, description: string) {
  return env.withWrite(() => {
    if (description.trim()) env.db.prepare("INSERT OR REPLACE INTO profile_overrides VALUES ('description', ?)").run(description);
    else env.db.exec("DELETE FROM profile_overrides WHERE key='description'");
    markProfileUpdated(env);
    return { ok: true };
  });
}

export function regenerateProfile(env: WeaveEnv, config?: ProfileConfig) {
  return env.withWrite(() => {
    env.db.exec("DELETE FROM profile_overrides WHERE key <> 'description'");
    markProfileUpdated(env);
    return { ok: true, enabled: true, profile: profileForDisplay(env, config) };
  });
}

/** 无 target 表示清空；旧客户端仅在当前来源唯一时允许移除。 */
export function excludeProfileItems(env: WeaveEnv, config?: ProfileConfig, target?: { category: string; content: string; sourceVersion?: string }) {
  return env.withWrite(() => {
    const p = generateUserProfile(env, config);
    const items = [...p.preferences, ...p.communicationStyle, ...p.goals, ...p.boundaries, ...p.relationship];
    const matches = target ? items.filter(i => i.category === target.category && i.content === target.content &&
      (target.sourceVersion === undefined || i.trace?.sourceVersion === target.sourceVersion)) : items;
    if (target && matches.length !== 1) return { ok: false, code: 'E_VALID', message: 'Missing or ambiguous profile source. Refresh and retry.' };
    const insert = env.db.prepare("INSERT OR IGNORE INTO profile_overrides VALUES (?, '')");
    for (const item of matches) insert.run(item.trace!.sourceVersion!);
    if (!target) env.db.exec("DELETE FROM profile_overrides WHERE key='description'");
    markProfileUpdated(env);
    return { ok: true, excluded: matches.length };
  });
}

/**
 * 清理过期的推断项
 */
const origins = new WeakMap<UserProfile, WeaveEnv>();
export function pruneExpiredInferences(profile: UserProfile, env = origins.get(profile)): UserProfile {
  const now = Date.now();
  
  const hidden = env && exclusions(env);
  const frozen = env && conflictSet(env);
  const pruneCategory = (items: ProfileItem[]) => items.filter(item => {
    if (item.expiresAt != null && item.expiresAt <= now) return false;
    const version = item.trace?.sourceVersion;
    if (version && hidden?.has(version)) return false;
    if (!env) return !version; // detached snapshots cannot establish freshness
    return !!version && currentSources(env, item.evidenceIds.map(id => ({ id, status: 'active', version })), frozen);
  });
  
  const next: UserProfile = {
    ...profile,
    preferences: pruneCategory(profile.preferences),
    communicationStyle: pruneCategory(profile.communicationStyle),
    goals: pruneCategory(profile.goals),
    boundaries: pruneCategory(profile.boundaries),
    relationship: pruneCategory(profile.relationship),
  };
  // 依据快照跟着裁剪后的条目一起更新，避免「used 比实际条目多」
  if (env) origins.set(next, env);
  const items = [
      ...next.preferences,
      ...next.communicationStyle,
      ...next.goals,
      ...next.boundaries,
      ...next.relationship,
  ];
  if (env || items.length !== profile.preferences.length + profile.communicationStyle.length + profile.goals.length + profile.boundaries.length + profile.relationship.length)
    next.summary = generateSummary(items.sort((a,b) => b.confidence - a.confidence));
  if (profile.basis) {
    const byCategory: Record<ProfileCategory, number> = {
      preference: 0,
      communication: 0,
      goal: 0,
      boundary: 0,
      relationship: 0,
    };
    const bySource: Record<ProfileSource, number> = { stated: 0, observed: 0, inferred: 0 };
    for (const item of items) {
      byCategory[item.category] += 1;
      bySource[item.source] += 1;
    }
    next.basis = {
      ...profile.basis,
      used: items.length,
      evidenceIds: items.flatMap((i) => i.evidenceIds),
      byCategory,
      bySource,
    };
  }
  return next;
}
