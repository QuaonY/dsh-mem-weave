import type { WeaveService } from "./service";
import { splitNames } from "../core/render";

import type { MemoryEntry } from "../core/types";
import { isPending } from "../core/promise";

const context = new WeakMap<WeaveService, Map<string, QuestionContext>>();
export type IdentityIntent = { user: boolean; assistant: boolean };

export function identityQuestion(text: string): IdentityIntent | undefined {
  if (text.length > 130 || /[「」“”`]/.test(text)) return;
  const parts = text.toLowerCase().trim().replace(/^请问[，,\s]*/, "").split(/[？?。！!，,；;\n]+/).map(p => p.trim()).filter(Boolean);
  const user = /^(?:请问\s*)?(?:我是谁(?:你知道吗|你还记得吗)?|(?:你(?:还)?(?:记得|知道))?我(?:是谁|叫(?:什么|啥)(?:名字)?|的名字(?:是(?:什么|啥))?)(?:吗|呢)?|你(?:应该|该)?怎么称呼我|怎么称呼我|who am i|do you (?:know|remember) (?:who i am|my name)|(?:what is|what's) my name)$/;
  const assistant = /^(?:请问\s*)?(?:你是谁(?:你知道吗)?|你(?:知道|记得)自己是谁(?:吗)?|你(?:叫|的名字是)(?:什么|啥)(?:名字)?|请?(?:做个)?自我介绍(?:一下)?|who are you|(?:what is|what's) your name|(?:please )?introduce yourself)$/;
  if (!parts.length || !parts.every(p => user.test(p) || assistant.test(p))) return;
  return { user: parts.some(p => user.test(p)), assistant: parts.some(p => assistant.test(p)) };
}

export type EvidenceKind = "resume" | "preference" | "history" | "project" | "promise";
export interface QuestionContext {
  sessionId?: string;
  project: string;
  language: string;
  now: number;
  identity?: IdentityIntent;
  kinds: EvidenceKind[];
  pendingOnly: boolean;
  asOf?: number;
  compareCurrent?: boolean;
}

export function projectOf(agent?: { project?: unknown; session?: { project?: unknown } }): string {
  return [agent?.session?.project, agent?.project].find((p): p is string => typeof p === "string" && !!p.trim())?.trim() ?? "";
}

const resume = /履历|简历|工作经历|教育经历|工作经验|任职|毕业|就职|曾在|曾任|做过什么|职业|\b(?:résumé|resume|career|work experience)\b/i;
const preference = /偏好|喜欢|习惯|倾向|忌口|爱好|优先使用|更爱|不爱|\b(?:prefer\w*|like|favorite)\b/i;
const progress = /项目(?:的)?(?:进度|进展|状态|近况)|项目.*怎么样|里程碑|\bproject (?:progress|status)\b/i;
const promise = /约定|承诺|待兑现|\b(?:promise[s]?|commitments?)\b/i;

/** 只保存分类和可信作用域，不在会话缓存中留存问题正文。 */
export function classifyQuestion(text: string, scope: Partial<Pick<QuestionContext, "sessionId" | "project" | "language" | "now">> = {}): QuestionContext {
  const kinds: EvidenceKind[] = [];
  const history = /历史版本|过去的偏好|(?:以前|之前|曾经|当时|原来|上个月|去年|过去).{0,18}(?:偏好|喜欢|习惯|叫什么|称呼|约定|进度)|\bas of\b|used to (?:like|prefer)/i.test(text);
  const stamp = /(?:截至|截止到|as of|历史版本)\s*[:：]?\s*(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?)(?![\dT])/i.exec(text)?.[1];
  const at = stamp ? Date.parse(stamp) : NaN;
  const asOf = stamp && Number.isFinite(at) && new Date(at).toISOString().slice(0,10) === stamp.slice(0,10) ? at : undefined;
  if (history || stamp) kinds.push("history");
  if (resume.test(text)) kinds.push("resume");
  if (preference.test(text) && (!history || /现在|目前|当前|如今|\bnow\b/i.test(text))) kinds.push("preference");
  if (progress.test(text) && !history) kinds.push("project");
  if (promise.test(text) && !history) kinds.push("promise");
  let identity = identityLookup(text);
  if (!identity && kinds.length && !/[「」“”`]/.test(text)) {
    for (const part of text.split(/[？?。！!，,；;、\n]|以及|还有|并且|顺便|\band\b|(?<=我是谁|你是谁|我叫什么)和/i)) {
      const intent = identityLookup(part);
      if (intent) {
        identity ??= { user: false, assistant: false };
        identity.user ||= intent.user;
        identity.assistant ||= intent.assistant;
      }
    }
  }
  const compareCurrent = !!(history || stamp) && /现在|目前|当前|如今|\b(?:now|currently|today)\b/i.test(text);
  return { asOf, compareCurrent, sessionId: scope.sessionId, project: scope.project?.trim() ?? "", language: scope.language ?? "zh",
    now: scope.now ?? Date.now(), identity, kinds, pendingOnly: /(?:到期|待兑现|未完成|尚未兑现|未兑现)(?:的)?(?:约定|承诺)/.test(text) };
}

export function exclusion(e: MemoryEntry, project: string | undefined, now: number, frozen?: ReadonlySet<string>) {
  if (project !== undefined && e.project && e.project !== project) return "scope";
  if (frozen?.has(e.id)) return "frozen";
  if (e.validFrom != null && e.validFrom > now) return "future";
  if (e.validTo != null && e.validTo <= now) return "expired";
}

export function matchesQuestion(q: QuestionContext, e: MemoryEntry, includeTerms = false): boolean {
  if (!q.kinds.length) return !q.identity;
  const text = [e.content, e.section, e.semanticKey, ...e.keywords, ...(includeTerms ? e.searchTerms ?? [] : [])].join(" ");
  return q.kinds.some(kind => {
    switch (kind) {
      case "history": return false; // 旧版本不能由当前表代答
      case "resume": return resume.test(text) || /工程师|开发者|负责|维护|从事|工作于|学历|专业|入职/.test(text);
      case "preference": return preference.test(text) || /preference|偏爱|希望回答|默认使用/i.test(text);
      case "project": return !!q.project && e.project === q.project && (e.level === "project" || /进度|进展|完成|发布|上线|阶段|里程碑|status|progress/i.test(text));
      case "promise": return isPending(e) || (!q.pendingOnly && promise.test(text));
    }
  });
}

export function setQuestionTurn(service: WeaveService, session: string, intent?: QuestionContext): void {
  let sessions = context.get(service);
  if (!sessions) context.set(service, sessions = new Map());
  sessions.delete(session);
  if (!intent) return;
  sessions.set(session, intent);
  if (sessions.size > 500) sessions.delete(sessions.keys().next().value!);
}

export function questionForTool(service: WeaveService, session?: string): QuestionContext | undefined {
  return session ? context.get(service)?.get(session) : undefined;
}

export function identityForTool(service: WeaveService, session?: string): IdentityIntent | undefined {
  const q = questionForTool(service, session);
  return q?.kinds.length ? undefined : q?.identity;
}

export function unknownAnswer(q: QuestionContext) {
  return q.language === "en" ? "No reliable evidence. Say you do not know; do not guess." : "没有可靠证据，请明确回答不知道，不要猜测。";
}

export function identityLookup(query: string): IdentityIntent | undefined {
  const direct = identityQuestion(query);
  if (direct) return direct;
  if (query.length <= 130 && /^(?:(?:用户身份|用户称呼|用户姓名|称呼|自我介绍|是谁)[\s，,、]*)+$/.test(query.trim()) && /用户身份|用户称呼|用户姓名/.test(query)) {
    return { user: true, assistant: false };
  }
}

export function identityContext(service: WeaveService, intent: IdentityIntent, session?: string, mixed = false) {
  const persona = service.getPersonaForSession(session);
  const safe = (value: string) => {
    const text = value?.trim();
    return text && text.length <= 60 && !/[\r\n]/.test(text) && !service.hasSensitiveInfo(text) ? text : undefined;
  };
  const addressing = persona.enabled ? splitNames(persona.userName).map(safe).filter(Boolean).filter(v => !/^(?:主人|用户|你|user)$/i.test(v!)) : [];
  const names = persona.enabled ? [...new Set([persona.selfNameFlash, persona.selfNamePro, ...Object.values(persona.selfNameByModel ?? {})]
    .map(safe).filter(Boolean).filter(v => !/^(?:我|助手|assistant|i)$/i.test(v!)))] : [];
  return {
    mode: mixed ? "mixed" : "identity",
    ...(intent.user ? { user: { configuredAddressing: addressing.slice(0, 4), realIdentityVerified: false } } : {}),
    ...(intent.assistant ? { assistant: { host: "DeepSeek Harness", role: "assistant", personaEnabled: persona.enabled,
      configuredPersonaNames: names.slice(0, 4) } } : {}),
    guidance: mixed ? (service.config.promptLang === "en"
      ? "Answer each part separately. Addressing is not verified identity. Never infer identity from other evidence; say unknown when unsupported."
      : "分项回答。配置称呼不是已核实身份，不能用其他证据推断身份；缺乏证据的部分明确回答不知道。") : service.config.promptLang === "en"
      ? "Answer only the requested identity. A configured form of address is not a verified real name. If none is configured, say you do not know. Distinguish assistant persona from the actual host; do not guess the model or select a persona name for an unknown model. Do not use account names, résumé, preferences, profile or older memory snapshots to infer identity."
      : "仅回答本轮问到的身份。配置称呼不是已核实的真实姓名，没有明确称呼就直说不知道。区分助手人格和实际宿主，不猜模型，也不要在模型不明确时任选一个人格名字。不要用账号、履历、偏好、画像或早先的记忆快照推断身份。",
  };
}
