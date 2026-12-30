import { LEVEL_ORDER, type MemoryEntry } from "../../core/types";
import { contentHash } from "../../core/hash";
import type { WeaveEnv } from "../../store/db";
import { factScope, inspectFact, MAX_CONTENT, preferenceItem, scanSensitiveContent } from "../../store/govern";

const VALID_LEVELS = new Set<string>(LEVEL_ORDER);


/** 导入条目分类：可入库 / 重复跳过 / 语义键冲突不并入 / 非法跳过 */
export function importClassifier(env: WeaveEnv) {
  const seen = new Map<string, Map<string, number | null>>();
  return (entry: MemoryEntry) => {
    const kind = classifyImportEntry(env, entry);
    if (kind !== "ok") return kind;
    const scope = JSON.stringify(factScope(entry));
    const item = preferenceItem(entry);
    const key = item ? `item:${item}` : `hash:${contentHash(entry.content.trim())}`;
    const expiry = entry.validTo ?? null;
    const prior = seen.get(scope);
    if (prior?.has(key)) return prior.get(key) === expiry ? "dup" : "conflict";
    if (prior && entry.semanticKey?.trim()) {
      const [firstKey, firstExpiry] = prior.entries().next().value!;
      if (!item || !firstKey.startsWith("item:") || firstExpiry !== expiry) return "conflict";
    }
    if (prior) prior.set(key, expiry);
    else seen.set(scope, new Map([[key, expiry]]));
    return "ok";
  };
}

function classifyImportEntry(
  env: WeaveEnv,
  e: MemoryEntry | null | undefined,
): "ok" | "dup" | "conflict" | "invalid" {
  if (!e || typeof e.content !== "string" || e.content.trim().length === 0 || e.content.trim().length > MAX_CONTENT) return "invalid";
  if (!VALID_LEVELS.has(e.level) || scanSensitiveContent(e.content)) return "invalid";
  if ([e.project, e.section, e.semanticKey].some(v => v != null && typeof v !== "string") ||
      (e.validTo != null && !Number.isFinite(e.validTo))) return "invalid";
  const { action } = inspectFact(env, e);
  if (action === "duplicate" || action === "restore") return "dup";
  if (action !== "insert") return "conflict";
  return "ok";
}
