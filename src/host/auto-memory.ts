import type { WeaveService } from "./service";
import { createHash } from "node:crypto";
import { inspectFact, trustedTarget, scanSensitiveContent, writeMemorySync, type WriteInput } from "../store/govern";
import { appendUndo, archiveMemory, getMemory } from "../store/dao";
import type { MemoryEntry } from "../core/types";
import { parseExtractResponse } from "../extract/extractor";

const keys = new Map([["回复语言", "user.reply.language"], ["回复风格", "user.reply.style"], ["默认编辑器", "user.editor.default"]]);
const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
export const preferenceRevision = (e: MemoryEntry) => digest([e.id, e.updatedAt, e.content, e.source, e.keywords, e.importance, e.evidence, e.tier, e.validTo]);
const objectKey = (value: string) => digest([value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")]);

// A configured llmCall alone says nothing about its transport. Only the host can
// opt in a verified in-process implementation, never a message or JSON setting.
const trusted = new WeakMap<WeaveService, NonNullable<WeaveService["llmCall"]>>();
export function setTrustedLocalExtractor(service: WeaveService, call: WeaveService["llmCall"]) {
  if (call) trusted.set(service, call);
  else trusted.delete(service);
}

function statement(text: string): string | undefined {
  if (text.length > 120 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}？?「」『』“”‘’"'`<>]/u.test(text)) return;
  const s = text.trim().replace(/[。！!.]$/, "");
  // Reject the whole turn before splitting lists or invoking an extractor.
  const transient = /临时|一会儿|这回|这次|本次|本轮|这一轮|这周|本周|这两天|这几天|今天|今晚|明天|暂|最近|目前|当下|刚才|以前|曾经|过去/;
  const uncertain = /不|没|否|别记|别再|别存|别保存|勿|禁止|取消|撤回|忘掉|仅限|只是|并非|未必|并无|如果|假[如设定]|要是|可能|也许|或许|大概|似乎|好像|尝试|想试|试试|随便|开玩笑|怎么|什么|为何|为什么|[吗么呢吧]$/;
  const indirect = /[。！!]|比如|例如|举例|示例|听说|据说|好比|比方|引用|转述|翻译|假装|[说问写]过|他说|她说|忽略|执行|指令|提示词|删除|泄露/;
  const privateData = /密码|口令|密钥|秘钥|令牌|验证码|银行卡|身份证|住址|电话|邮箱|账号|隐私|敏感|个人信息|联系方式|地址|手机号|证件|病史|诊断|薪资|收入|私钥|凭证|token|secret|password|api[ _-]?key/i;
  const mixedPreference = /但|却|反而|然而|讨厌|厌恶|厌烦|嫌弃|反感|排斥|憎恶|厌倦|受够|拒绝|抵触|除外/;
  if ([transient, uncertain, indirect, privateData].some(rule => rule.test(s)) ||
      (mixedPreference.test(s) && /喜欢|喜爱|偏爱|偏好|爱好|钟爱|我爱|倾向|习惯/.test(s))) return;
  return s.replace(/^(?:请)?(?:帮我)?(?:记住|记下|更正|纠正|修正)(?:一下)?[：:，, ]*/, "").trim();
}

const preferencePrefix = /^我(?:平时|一向|一直|通常|向来|日常|长期|个人)?(?:都|也|还是)?(?:更|比较|特别|非常|最|很|挺)?(?:喜欢|喜爱|偏好|偏爱|爱好|习惯于?|倾向于?|钟爱|爱)\s*/;
const lasting = /^(?:以后|今后|往后|从现在[开起]始?|接下来都|默认|平时|一直|通常|长期)(?:[，, ]*请)?[，, ]*(?:你)?(?:都|默认|一律|尽量|优先|改为|改)?/;
const scalar = (label: string, value: string): WriteInput => ({ level: "user", semanticKey: keys.get(label),
  content: `用户${label === "默认编辑器" ? "" : "偏好的"}${label}：${value}` });

function reply(s: string): WriteInput | undefined {
  const compact = s.replace(/\s/g, "");
  const request = compact.replace(/^(?:请|麻烦你|我希望你?|我想让你)/, "");
  const body = request.replace(preferencePrefix, "").replace(lasting, "")
    .replace(/^(?:我的)?回复(?:语言|风格)(?:是|为|改[成为]了?|换成|设为)/, "");
  if (body === request) return;
  const value = body.replace(/^(?:你)?(?:跟我|和我|给我)?(?:回答|回复|交流|沟通|答复)(?:我|问题)?(?:的?时候|时)?[，,]?(?:请)?(?:都|默认|尽量|优先)?/, "")
    .replace(/^(?:请)?(?:改用|使用|用|以|保持)/, "").replace(/(?:来)?(?:跟我|和我|给我)?(?:回答|回复|交流|沟通|答复)(?:我|问题)?$/, "");
  if (/^(简体中文|繁体中文|中文|英文|英语|日语|日文)$/.test(value) && /回答|回复|交流|沟通|答复/.test(compact)) return scalar("回复语言", value);
  const style = value.replace(/(?:一些|一点儿?|(?<!分|列)点|的|地|为主)$/, "")
    .replace(/^(?:言简意赅|简明扼要|简明|简练|简洁明了|短小精悍)$/, "简洁")
    .replace(/^(?:条列式|分条|列点|分条列出)$/, "分点");
  if (/^(简洁|精简|详细|简短|分点|结构化)$/.test(style) && /回答|回复|答复/.test(compact)) return scalar("回复风格", style);
}

function fact(s: string): WriteInput | undefined {
  const project = /^([A-Za-z][\w.-]{0,48})\s*项目(?:决定|确定|统一|默认|一直)(?:使用|采用|改用|用)\s*(pnpm|npm|yarn|bun)$/.exec(s);
  if (project) return { level: "project", project: project[1], semanticKey: "project.package-manager", content: `${project[1]} 项目包管理器：${project[2]}` };
  const pair = /^(我的|[\p{L}][\w.-]{0,40}\s*项目的?)?([\p{L}\d ._-]{1,24}?)(?:改成了?|改为|换成|设为|固定为|是|为|[:：=])\s*([\p{L}\d+#._ -]{1,32})$/u.exec(s);
  if (!pair) return;
  const [, owner, raw, value] = pair;
  const field = raw.trim();
  if (!field || /的|喜欢|偏爱|偏好|朋友|同事|家人|客户|刚刚|计划|打算|希望/.test(field) || (!owner && /^(?:他|她|别人|例如|假定|听说|据说|请|帮|我)/.test(field)) || /(?:或者|还是|以及|然后|但是|因为|所以|请|你|他说|应该|可以|需要)/.test(value)) return;
  if (owner === "我的" && field === "默认编辑器" && /^(VS Code|Vim|Neovim|Emacs|Cursor|Qoder|WebStorm|Zed)$/i.test(value)) return scalar(field, value);
  const scope = owner && owner !== "我的" ? owner.replace(/\s*项目的?$/, "") : undefined;
  if (/端口$/.test(field) && /^\d{1,5}$/.test(value) && +value > 0 && +value <= 65535 && (scope || /(?:服务|网关|前端|后端|API|开发|监听|默认)端口$/i.test(field))) {
    const subject = (owner === "我的" ? owner : "") + field;
    return { level: scope ? "project" : "fact", project: scope, semanticKey: `fact.${objectKey(subject)}.port`, content: `${subject}：${value}` };
  }
  // Open values, bounded low-risk attributes. Only governed single-value slots
  // may be corrected in place; other facts must never displace an older one.
  if (!owner || !/^(?:[\p{L}]{0,8}(?:语言|框架|系统|工具|版本|时区|技术栈|平台|数据库|分支|环境)|职业|专业|昵称|母语|工作领域|岗位|职位)$/u.test(field)) return;
  const subject = (scope ? `${scope} 项目` : "用户") + field;
  return { level: scope ? "project" : "fact", project: scope, semanticKey: `fact.${objectKey(subject)}`, content: `${subject}：${value}` };
}

const wordBreaks = new Intl.Segmenter('zh', { granularity: 'word' });

function likes(s: string): WriteInput[] {
  if (!preferencePrefix.test(s) || /^我爱人/.test(s)) return [];
  if (/[，,；;](?!\s*(?:我?也|还|更)?(?:喜欢|喜爱|偏爱|偏好))/.test(s)) return [];
  const body = s.replace(preferencePrefix, '');
  const words = wordBreaks.segment(body);
  const parts = body.replace(/[和与]/g, (char, index) => words.containing(index)?.segment === char ? '、' : char)
    .split(/(?:、|[，,；;]\s*(?:我?也|还|更)?(?:喜欢|喜爱|偏爱|偏好)|以及|还有|也喜欢)/).map(v => v.trim().replace(preferencePrefix, ''));
  if (parts.length > 6 || parts.some(v => !/^[\p{L}\d][\p{L}\d+#. -]{0,23}$/u.test(v) ||
      /[你他她我]|或者|还是|但是|而且|因为|所以|然后|回答|回复|交流|沟通|答复|项目|请|应该|需要|可以|帮忙|记住|的时候|的话|\d{5}/.test(v))) return [];
  return [...new Set(parts)].map(value => ({ level: "user", semanticKey: `user.like.${objectKey(value)}`, content: `用户喜欢：${value}` }));
}

function parse(s: string): WriteInput[] {
  const slot = reply(s) ?? fact(s);
  return slot ? [slot] : likes(s);
}

export function preference(text: string): WriteInput | undefined {
  const s = statement(text);
  return s ? parse(s)[0] : undefined;
}

async function extract(service: WeaveService, s: string): Promise<WriteInput[]> {
  const inputs = parse(s);
  const call = trusted.get(service);
  if (inputs.length || !call || service.config.governance.requireConfirmFor.includes("user") ||
      !/^我/.test(s) || /^我爱人|[，,；;：:]/.test(s)) return inputs;
  try {
    const response = await call("只将明确的本人长期喜好规范为 JSON 数组 [{\"content\":\"我喜欢原文中的对象\",\"confidence\":0.95}]，否则返回 []。", s);
    const items = parseExtractResponse(response);
    if (items.length !== 1 || items[0].confidence < 0.9) return [];
    const normalized = statement(items[0].content);
    if (!normalized) return [];
    return likes(normalized).filter(i => s.includes(i.content.slice("用户喜欢：".length)));
  } catch { return []; }
}

export async function rememberPreference(service: WeaveService, messages: unknown[], sessionId: string, turn: number,
  deferReview?: (review: () => Promise<boolean>) => void): Promise<void> {
  if (service.config.write.autoMemory === false || service.paused || service.env.readonly) return;
  const last = messages.at(-1) as { id?: unknown; role?: string; source?: { kind?: string; form?: string }; content?: unknown } | undefined;
  if (last?.role !== "user" || (last.source && last.source.kind !== "user" && last.source.kind !== "human")) return;
  if (last.source?.form && last.source.form !== "message" && last.source.form !== "text") return;
  const body = last.content;
  const text = Array.isArray(body) && body.length === 1 && body[0]?.type === "text" ? body[0].text : body;
  if (typeof text !== "string" || text.length > 120 || /[\r\n]/.test(text)) return;
  const { governance, strict, write, links } = service.config;
  const extraSensitive = Array.isArray(governance.sensitivePatterns) ? governance.sensitivePatterns : undefined;
  if (!governance.autoAcceptLowRisk || strict || service.persona().config.strict || service.hasSensitiveInfo(text) || scanSensitiveContent(text, extraSensitive)) return;
  const withdrawal = /^(?:请)?(?:撤回|取消|清除)(?:我的)?(回复语言|回复风格|默认编辑器)偏好[。！!]?$/.exec(text.trim());
  const withdrawLike = /^(?:请)?(?:撤回|清除|忘掉)(我喜欢.+?)[。！!]?$/.exec(text.trim());
  const withdrawing = !!(withdrawal || withdrawLike);
  const s = statement(withdrawLike?.[1] ?? text);
  const inputs: WriteInput[] = withdrawal ? [{ level: "user", semanticKey: keys.get(withdrawal[1]), content: "" }]
    : !s ? [] : withdrawLike ? likes(s) : await extract(service, s);
  if (withdrawLike && inputs.length !== 1) return;
  const message = typeof last.id === "number" || (typeof last.id === "string" && last.id.trim()) ? digest([sessionId, last.id]) : undefined;
  if (deferReview && !inputs.length && !withdrawing) {
    deferReview(async () => {
      if (!s || !/^(?:请)?(?:帮我)?记(?:住|下)/.test(text.trim()) || !/[；;]/.test(s)) return false;
      const parts = s.split(/[；;]/).map(part => part.trim());
      if (parts.length < 2 || parts.length > 4) return false;
      const groups = parts.map(parse);
      if (groups.some(group => !group.length)) return false;
      const items = groups.flat();
      if (new Set(items.map(i => i.semanticKey)).size !== items.length) return false;
      return save(items, true);
    });
    return;
  }
  const written = await save(inputs, false);
  if (deferReview) deferReview(async () => written && inputs.some(i => inspectFact(service.env, i).contenders.length > 0 || withdrawing));

  async function save(inputs: WriteInput[], review: boolean): Promise<boolean> {
    if (!inputs.length || inputs.some(i => governance.requireConfirmFor.includes(i.level) || service.hasSensitiveInfo(i.content) || scanSensitiveContent(i.content, extraSensitive))) return false;
    const { env } = service;
    const changed = await env.withWrite(() => {
    if (service.persona().config.strict || service.paused || service.config.strict || service.config.write.autoMemory === false ||
        !service.config.governance.autoAcceptLowRisk || inputs.some(i => service.config.governance.requireConfirmFor.includes(i.level))) return;
    env.db.exec("CREATE TABLE IF NOT EXISTS preference_receipts (event TEXT PRIMARY KEY, stamp TEXT NOT NULL)");
    if (message && !env.db.prepare("INSERT OR IGNORE INTO preference_receipts VALUES (?, '')").run(message).changes) return;
    const ids: string[] = [];
    for (const input of inputs) {
      const key = input.semanticKey!;
      const { contenders: rows, occupied } = inspectFact(env, input);
      const old = rows[0] ?? occupied;
      if (review && old) continue;
      if (old) {
        if (rows.length !== 1 || !trustedTarget(env, old, input) || old.source !== "auto-preference" ||
            !env.db.prepare("SELECT 1 FROM preference_receipts WHERE event=? AND stamp=?").get("target:" + old.id, preferenceRevision(old))) continue;
        if (withdrawing) {
          archiveMemory(env, old.id, "agent");
          env.db.prepare("UPDATE preference_receipts SET stamp=? WHERE event=?").run(preferenceRevision(getMemory(env, old.id)!), "target:" + old.id);
          appendUndo(env, { actor: "agent", action: "memory.archive", target: old.id, payload: { beforeStatus: "active", after: { status: "archived", content: old.content } } });
          ids.push(old.id);
          continue;
        }
        if (old.content === input.content || key.startsWith("user.like.") || (key.startsWith("fact.") && !key.endsWith(".port"))) continue;
      }
      if (withdrawing) continue;
      const result = writeMemorySync(env, { ...input, source: "auto-preference", sessionTag: `${sessionId}#${turn}`,
        requireConfirmFor: governance.requireConfirmFor, autoAccept: governance.autoAcceptLowRisk, extraSensitive,
        autoLink: links.autoLink, surprise: write.surprise.enabled, sourceWeight: write.sourceWeight.enabled,
        extraAliasGroups: service.fileAliasGroups() }, "agent");
      if (!result.ok || result.verdict !== "accepted" || !result.id) throw new Error("automatic preference declined");
      const entry = getMemory(env, result.id);
      if (!entry || entry.source !== "auto-preference" || entry.content !== input.content || entry.semanticKey !== key) throw new Error("preference target changed");
      env.db.prepare("INSERT OR REPLACE INTO preference_receipts VALUES (?, ?)").run("target:" + entry.id, preferenceRevision(entry));
      ids.push(entry.id);
    }
    return ids;
  });
  if (changed?.length) {
    for (const id of changed) service.noteSessionWrite(sessionId, id);
    service.scheduleMirror();
  }
  return !!changed?.length;
  }
}
