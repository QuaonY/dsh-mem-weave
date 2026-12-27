import type { MemoryEntry } from "../core/types";
import { buildCandidatePairs } from "./candidates";
import { jaccard, tokenSet } from "./tokens";
import type { ConflictType, MemoryConflict, ConflictResolution } from "./types";

// 每组只比较同一属性。负向短语必须先整体匹配，避免把“不喜欢”同时当成“喜欢”。
const opposites: [RegExp, RegExp, ConflictType?][] = [
  [/喜欢|热爱|偏好/, /不太喜欢|不喜欢|讨厌|不爱|厌恶/],
  [/是|确实|肯定/, /不是|并非|否定/],
  [/可以|能|会/, /不能|不可以|不会/],
  [/有/, /没有|无/],
  [/支持|赞成/, /反对|不支持/],
  [/允许|同意/, /禁止|拒绝|不允许|不同意/],
  [/很好|很棒|不错|优秀|棒|好/, /不好|很糟糕|糟糕|很差|不行/],
  [/启用|开启|打开/, /不启用|不开启|关闭|禁用/],
  [/通过|成功|完成/, /不通过|失败|未完成/],
  [/满意/, /不满意/, "opinion"],
  [/好用/, /难用/, "opinion"],
  [/舒服/, /别扭/, "opinion"],
  [/方便/, /麻烦/, "opinion"],
];
const timeGroups = [
  /上午|早上|早晨|清晨|下午|傍晚|晚上|夜间/,
  /今天|昨天|前天|明天|后天/,
  /[本上下]周/, /[本上下]月/, /[今去明]年/,
  /(?:周|星期)[一二三四五六日天]|monday|tuesday|wednesday|thursday|friday|saturday|sunday/,
];

// 只允许一个谓词或时间槽不同，其余主语、对象、限定语必须一致。
function sameFrame(a: string, b: string, x: RegExpExecArray, y: RegExpExecArray): boolean {
  const prefix = a.slice(0, x.index);
  const suffix = a.slice(x.index + x[0].length).replace(/^了|了$/g, "");
  return !!(prefix || suffix) && prefix === b.slice(0, y.index) &&
    suffix === b.slice(y.index + y[0].length).replace(/^了|了$/g, "");
}

export class ConflictDetector {
  detectConflict(a: MemoryEntry, b: MemoryEntry, threshold = 0.85): MemoryConflict | null {
    // 允许跨层核对同一事实；不同项目、分区或显式属性不得互相否定。
    if (a.id === b.id || (a.project ?? null) !== (b.project ?? null) ||
        (a.section ?? null) !== (b.section ?? null) || (a.semanticKey ?? null) !== (b.semanticKey ?? null)) return null;
    const normalize = (s: string) => s.toLowerCase().trim().replace(/[。！!]+$/, "");
    const left = normalize(a.content);
    const right = normalize(b.content);
    const confidence = 0.85;
    if (left === right || threshold > confidence || jaccard(tokenSet(a.content), tokenSet(b.content)) < 0.5) return null;
    if ([left, right].some(s => /可能|也许|或许|不确定|[?？]/.test(s))) return null;

    // createdAt / validFrom 是记录元数据，不代表事件时间。
    for (const pattern of timeGroups) {
      const x = pattern.exec(left);
      const y = pattern.exec(right);
      if (!x || !y || !sameFrame(left, right, x, y)) continue;
      const canonical = (s: string) => s.replace(/早上|早晨|清晨/, "上午").replace(/夜间|傍晚/, "晚上")
        .replace("星期", "周").replace("周天", "周日");
      if (canonical(x[0]) !== canonical(y[0])) {
        return this.createConflict(a, b, "time", confidence, "Different time references for the same event");
      }
    }

    for (const [positive, negative, type] of opposites) {
      const negA = negative.exec(left);
      const negB = negative.exec(right);
      if (!!negA === !!negB) continue;
      const x = negA ?? positive.exec(left);
      const y = negB ?? positive.exec(right);
      if (!x || !y || !sameFrame(left, right, x, y)) continue;
      // 情绪只用于区分观点与事实，不能单凭正负分数推断矛盾。
      const va = a.valence ?? 0;
      const vb = b.valence ?? 0;
      const opinion = type === "opinion" || (va >= 0.3 && vb <= -0.3) || (va <= -0.3 && vb >= 0.3);
      return this.createConflict(a, b, opinion ? "opinion" : "fact", confidence, "Opposite statements about the same subject");
    }
    return null;
  }

  private createConflict(
    a: MemoryEntry,
    b: MemoryEntry,
    type: ConflictType,
    confidence: number,
    reason: string,
  ): MemoryConflict {
    let suggested: ConflictResolution = "keep_b";
    if (a.createdAt && b.createdAt) suggested = a.createdAt > b.createdAt ? "keep_a" : "keep_b";
    if (a.confidence && b.confidence && Math.abs(a.confidence - b.confidence) > 0.3) {
      suggested = a.confidence > b.confidence ? "keep_a" : "keep_b";
    }
    if (type === "opinion") suggested = "complement";
    return {
      id: 0,
      memory_id_a: a.id,
      memory_id_b: b.id,
      level_a: a.level,
      level_b: b.level,
      conflict_type: type,
      confidence,
      status: "pending",
      reason,
      suggested_resolution: suggested,
      created_at: Date.now(),
    };
  }

  /** 前缀过滤仅生成 Jaccard ≥ 0.5 的候选对，再按原始下标顺序核对。 */
  detectConflicts(
    memories: MemoryEntry[],
    threshold: number = 0.85,
    options: { maxCandidatesPerDoc?: number } = {},
  ): MemoryConflict[] {
    const { pairs } = buildCandidatePairs(
      memories.map((m) => ({ id: m.id, content: m.content })),
      { maxCandidatesPerDoc: options.maxCandidatesPerDoc },
    );
    const conflicts: MemoryConflict[] = [];
    for (const [i, j] of pairs) {
      const conflict = this.detectConflict(memories[i], memories[j], threshold);
      if (conflict) conflicts.push(conflict);
    }
    return conflicts;
  }
}
