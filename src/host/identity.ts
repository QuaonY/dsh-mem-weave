import type { WeaveService } from "./service";
import { splitNames } from "../core/render";

const context = new WeakMap<WeaveService, Map<string, IdentityIntent>>();
export type IdentityIntent = { user: boolean; assistant: boolean };

export function identityQuestion(text: string): IdentityIntent | undefined {
  if (text.length > 130 || /[「」“”`]/.test(text)) return;
  const parts = text.toLowerCase().trim().replace(/^请问[，,\s]*/, "").split(/[？?。！!，,；;\n]+/).map(p => p.trim()).filter(Boolean);
  const user = /^(?:请问\s*)?(?:我是谁(?:你知道吗|你还记得吗)?|(?:你(?:还)?(?:记得|知道))?我(?:是谁|叫(?:什么|啥)(?:名字)?|的名字(?:是(?:什么|啥))?)(?:吗|呢)?|你(?:应该|该)?怎么称呼我|怎么称呼我|who am i|do you (?:know|remember) (?:who i am|my name)|(?:what is|what's) my name)$/;
  const assistant = /^(?:请问\s*)?(?:你是谁(?:你知道吗)?|你(?:知道|记得)自己是谁(?:吗)?|你(?:叫|的名字是)(?:什么|啥)(?:名字)?|请?(?:做个)?自我介绍(?:一下)?|who are you|(?:what is|what's) your name|(?:please )?introduce yourself)$/;
  if (!parts.length || !parts.every(p => user.test(p) || assistant.test(p))) return;
  return { user: parts.some(p => user.test(p)), assistant: parts.some(p => assistant.test(p)) };
}

export function setIdentityTurn(service: WeaveService, session: string, intent?: IdentityIntent): void {
  let sessions = context.get(service);
  if (!sessions) context.set(service, sessions = new Map());
  sessions.delete(session);
  if (!intent) return;
  sessions.set(session, intent);
  if (sessions.size > 500) sessions.delete(sessions.keys().next().value!);
}

export function identityForTool(service: WeaveService, session?: string): IdentityIntent | undefined {
  return session ? context.get(service)?.get(session) : undefined;
}

export function identityLookup(query: string): IdentityIntent | undefined {
  const direct = identityQuestion(query);
  if (direct) return direct;
  if (query.length <= 130 && /^(?:(?:用户身份|用户称呼|用户姓名|称呼|自我介绍|是谁)[\s，,、]*)+$/.test(query.trim()) && /用户身份|用户称呼|用户姓名/.test(query)) {
    return { user: true, assistant: false };
  }
}

export function identityContext(service: WeaveService, intent: IdentityIntent, session?: string) {
  const persona = service.getPersonaForSession(session);
  const safe = (value: string) => {
    const text = value?.trim();
    return text && text.length <= 60 && !/[\r\n]/.test(text) && !service.hasSensitiveInfo(text) ? text : undefined;
  };
  const addressing = persona.enabled ? splitNames(persona.userName).map(safe).filter(Boolean).filter(v => !/^(?:主人|用户|你|user)$/i.test(v!)) : [];
  const names = persona.enabled ? [...new Set([persona.selfNameFlash, persona.selfNamePro, ...Object.values(persona.selfNameByModel ?? {})]
    .map(safe).filter(Boolean).filter(v => !/^(?:我|助手|assistant|i)$/i.test(v!)))] : [];
  return {
    mode: "identity",
    ...(intent.user ? { user: { configuredAddressing: addressing.slice(0, 4), realIdentityVerified: false } } : {}),
    ...(intent.assistant ? { assistant: { host: "DeepSeek Harness", role: "assistant", personaEnabled: persona.enabled,
      configuredPersonaNames: names.slice(0, 4) } } : {}),
    guidance: service.config.promptLang === "en"
      ? "Answer only the requested identity. A configured form of address is not a verified real name. If none is configured, say you do not know. Distinguish assistant persona from the actual host; do not guess the model or select a persona name for an unknown model. Do not use account names, résumé, preferences, profile or older memory snapshots to infer identity."
      : "仅回答本轮问到的身份。配置称呼不是已核实的真实姓名，没有明确称呼就直说不知道。区分助手人格和实际宿主，不猜模型，也不要在模型不明确时任选一个人格名字。不要用账号、履历、偏好、画像或早先的记忆快照推断身份。",
  };
}
