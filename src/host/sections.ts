/**
 * 忆织 MemWeave —— S1 段文本生成与段位注册
 * 首选 deployment:persona-prefix / deployment:persona-suffix；
 * 占用失败降级 memweave:* 自有名；注册失败只告警不抛。
 */

import { renderS1 } from "../core/render";
import type { BudgetConfig, PersonaConfig } from "../core/types";

export interface SectionSpec {
  name: string;
  order: number;
  text: string;
  /** 占用失败时的降级名 */
  fallbackName?: string;
  /** 降级段位 order */
  fallbackOrder?: number;
}

export interface SectionHost {
  section(spec: { name: string; order: number; text: string }): unknown;
  getSectionOrder?(key: string): number | undefined;
}

export function buildSections(
  persona: PersonaConfig,
  modelHint?: string,
  budget?: BudgetConfig,
): SectionSpec[] {
  const s1 = renderS1(persona, modelHint, budget);
  return [
    {
      name: "deployment:persona-prefix",
      order: 0,
      text: s1.prefix,
      fallbackName: "memweave:persona",
      fallbackOrder: 1,
    },
    {
      name: "memweave:thinking-language",
      order: 20,
      text: s1.thinking,
      fallbackName: "memweave:thinking-language",
      fallbackOrder: 21,
    },
    {
      name: "deployment:persona-suffix",
      order: 10200,
      text: s1.suffix,
      fallbackName: "memweave:persona-suffix",
      fallbackOrder: 10201,
    },
  ];
}

/** order 优先问宿主 getSectionOrder，查不到回落常量 */
function resolveOrder(svc: SectionHost, key: string, fallback: number): number {
  try {
    const o = svc.getSectionOrder?.(key);
    if (typeof o === "number" && Number.isFinite(o)) return o;
  } catch {
    // 忽略：回落常量
  }
  return fallback;
}

export interface RegisteredSection {
  name: string;
  order: number;
  dispose: () => void;
}

export function registerSections(
  svc: SectionHost,
  specs: SectionSpec[],
  warn: (msg: string) => void,
): RegisteredSection[] {
  const out: RegisteredSection[] = [];
  const orderKeys = ["PERSONA_PREFIX", "THINKING_LANGUAGE", "PERSONA_SUFFIX"];
  specs.forEach((spec, i) => {
    const fallbackOrder = spec.fallbackOrder ?? spec.order + 1;
    const tries: Array<{ name: string; order: number }> = [
      { name: spec.name, order: resolveOrder(svc, orderKeys[i] ?? "", spec.order) },
    ];
    if (spec.fallbackName && spec.fallbackName !== spec.name) {
      tries.push({
        name: spec.fallbackName,
        order: resolveOrder(svc, orderKeys[i] ?? "", fallbackOrder),
      });
    }
    let registered = false;
    for (const t of tries) {
      try {
        const dispose = svc.section({ name: t.name, order: t.order, text: spec.text }) as unknown;
        out.push({
          name: t.name,
          order: t.order,
          dispose: typeof dispose === "function" ? (dispose as () => void) : () => undefined,
        });
        registered = true;
        return;
      } catch {
        // 段名被占用 / 注册失败：吞异常，尝试降级名
      }
    }
    // 如果所有尝试都失败，发出警告
    if (!registered) {
      warn("section registration failed: " + spec.name);
    }
  });
  return out;
}

/** systemPrompt 服务未就绪时轮询等待（20s 超时后继续重试，最多 60s） */
export async function waitFor<T>(
  probe: () => T | undefined,
  timeoutMs = 60000,
  stepMs = 250,
  signal?: AbortSignal,
): Promise<T | null> {
  const start = Date.now();
  let warned = false;
  while (!signal?.aborted) {
    let value: T | undefined;
    try {
      value = probe();
    } catch {
      value = undefined;
    }
    if (value) return value;
    const elapsed = Date.now() - start;
    // 20s 时给出警告但继续重试
    if (!warned && elapsed >= 20000) {
      warned = true;
      console.warn("systemPrompt service not ready after 20s, will retry until 60s");
    }
    if (elapsed >= timeoutMs) return null;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(stepMs, timeoutMs - elapsed));
      signal?.addEventListener("abort", done, { once: true });
      if (signal?.aborted) done();
    });
  }
  return null;
}
