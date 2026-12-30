/**
 * 压缩后重放（退路方案：检查消息列表里的压缩标记）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { invokeRpc } from "../src/host/rpc";
import { enableHistory } from "../src/store/history";
import plugin, { needsReplay, buildTools } from "../src/host/index";

type Handler = (payload: unknown, next?: () => unknown) => unknown;
type Msg = { role: string; content: Array<{ type?: string; text: string }>; source?: { kind: string; form?: string; sections?: Array<{ name: string }> } };

let dir: string;
let handlers: Map<string, Handler>;

function makeCtx(): unknown {
  return {
    get: (): unknown => undefined,
    logger: { warn: () => undefined },
    on(event: string, handler: Handler): () => void {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  };
}

async function turn(agent: object, messages: Msg[], n: number): Promise<Msg[]> {
  const out = (await handlers.get("agent/pre-step")!({ agent, messages, turn: n, step: 1 }, () => ({ kind: "enter", messages }))) as { messages: Msg[] };
  return out.messages.slice(messages.length);
}

const user = (t: string): Msg => ({ role: "user", content: [{ type: "text", text: t }] });
const checkpoint = (): Msg => ({ role: "user", content: [{ text: "This is an automatically generated checkpoint condensing an earlier span…" }], source: { kind: "compaction", form: "summary" } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-creplay-"));
  handlers = new Map();
  plugin.apply(makeCtx(), { dataDir: dir });
});

afterEach(() => {
  plugin.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("badge/counts 会话轮次", () => {
  const counts = (sessionId: string) => invokeRpc(plugin.runtime()!.service, "badge/counts", { sessionId });

  it("第三轮身份问答和暂停更新当前轮，不覆盖最近普通注入", async () => {
    const agent = { session: { id: "a" } };
    await turn(agent, [user("你好")], 1);
    await turn(agent, [user("继续")], 2);
    await turn(agent, [user("你是谁？")], 3);
    expect(await counts("a")).toMatchObject({ ok: true, turn: 3, injectionTurn: 2, injectionAt: expect.any(Number),
      chars: expect.any(Number), items: expect.any(Number), injected: expect.any(Boolean),
      injectMs: expect.any(Number), recallMs: expect.any(Number) });
    plugin.runtime()!.service.paused = true;
    await turn(agent, [user("继续")], 9);
    expect(await counts("a")).toMatchObject({ turn: 9, injectionTurn: 2, injected: false, chars: 0, items: 0 });
  });

  it("暂停与上次注入同轮号时不复用旧指标，恢复后按会话清除标记", async () => {
    const service = plugin.runtime()!.service;
    const agent = { session: { id: "a" } };
    await service.remember({ level: "user", content: "偏好直接回答" }, "human");
    await turn(agent, [user("你好")], 0);
    const last = service.injectState("a");
    expect(last?.injectChars).toBeGreaterThan(0);
    service.paused = true;
    await turn(agent, [user("继续")], 0);
    await turn({ id: "b" }, [user("继续")], 1);
    service.paused = false;
    expect(await counts("a")).toMatchObject({ turn: 0, injected: false, chars: 0, items: 0, injectMs: undefined, recallMs: undefined });
    expect(await invokeRpc(service, "inject/state", { sessionId: "a" })).toMatchObject({ skipped: true, turn: 0, state: last });
    await turn(agent, [user("继续")], 1);
    expect(await counts("a")).toMatchObject({ injected: true, injectionTurn: 1 });
    expect(await counts("b")).toMatchObject({ injected: false, chars: 0, items: 0 });
  });

  it("同轮多步、缺失轮号和复用 agent 不串会话", async () => {
    const agent = { session: { id: "a" } };
    const messages = [user("你是谁？")];
    const step = (step: number, turn?: number) => handlers.get("agent/pre-step")!(
      { agent, messages, turn, step }, () => ({ kind: "enter", messages }));
    await step(1, 7);
    await step(2, 7);
    await step(3);
    expect(await counts("a")).toMatchObject({ turn: 7, injectionTurn: undefined });
    agent.session.id = "b";
    await step(1, 0);
    expect(await counts("b")).toMatchObject({ turn: 0 });
    await step(1);
    await step(2);
    expect(await counts("b")).toMatchObject({ turn: 1 });
    expect(await counts("a")).toMatchObject({ turn: 7 });
    expect(await counts("")).toMatchObject({ turn: undefined, recentWriteItems: undefined });
  });

  it("仅统计本会话近期写入缓存，去重且有上限", async () => {
    const service = plugin.runtime()!.service;
    await service.remember({ level: "user", content: "偏好简明回答" }, "human", { sessionId: "a" });
    expect(await counts("a")).toMatchObject({ recentWriteItems: 1 });
    expect(await counts("b")).toMatchObject({ recentWriteItems: 0 });
    for (let i = 0; i < 25; i++) service.noteSessionWrite("b", "same");
    expect(await counts("b")).toMatchObject({ recentWriteItems: 1 });
    for (let i = 0; i < 25; i++) service.noteSessionWrite("b", String(i));
    expect(await counts("b")).toMatchObject({ recentWriteItems: 20 });
  });
});

describe("身份问答与普通召回隔离", () => {
  it("已到期记忆仍留在库中，但不进入首轮、增量与压缩重放", async () => {
    const service = plugin.runtime()!.service;
    const agent = { session: { id: "expiry" } };
    const text = "本周临时称呼 Zeta";
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const saved = await service.remember({ level: "user", content: text, validTo: now + 5000 }, "human", { sessionId: "expiry" });
      expect(JSON.stringify(await turn(agent, [user("你好")], 1))).toContain(text);
      clock.mockReturnValue(now + 5000);
      expect(JSON.stringify(await turn(agent, [user("Zeta")], 2))).not.toContain(text);
      expect(JSON.stringify(await turn(agent, [checkpoint(), user("Zeta")], 3))).not.toContain(text);
      expect(JSON.stringify(await turn({ id: "fresh" }, [user("Zeta")], 1))).not.toContain(text);
      expect(service.getMemory(saved.id!)?.content).toBe(text);
    } finally { clock.mockRestore(); }
  });

  it("时点查询只返回当时可见的版本，工具和注入一致", async () => {
    const { service, env } = plugin.runtime()!;
    const agent = { session: { id: "past", project: "alpha" } };
    const at = Date.now() - 60000;
    const query = `截至 ${new Date(at).toISOString()} orbitport`;
    const tool = buildTools(service).find(t => t.descriptor.name === "weave_recall")!;
    const saved = await service.remember({ level: "fact", project: "alpha", content: "orbitport 8801" }, "human");
    await service.remember({ level: "fact", project: "beta", content: "orbitport 9901" }, "human");
    env.db.prepare("UPDATE fact SET valid_from=?").run(at-10);
    expect(await tool.handler({ query }, { agent })).toMatchObject({ mode: "history", unknown: true });
    enableHistory(env);
    expect((await service.revise(saved.id!, { content: "orbitport 8802" }, "human")).ok).toBe(true);
    const text = JSON.stringify(await turn(agent, [user(query)], 1));
    expect(text).toContain("orbitport 8801");
    expect(text).not.toMatch(/orbitport (?:8802|9901)/);
    expect(await tool.handler({ query }, { agent })).toMatchObject({ mode: "history", hits: [{ content: "orbitport 8801" }] });
    const mixed = query + "？现在呢？";
    const comparison = JSON.stringify(await turn(agent, [user(mixed)], 2));
    expect(comparison).toContain("orbitport 8801");
    expect(comparison).toContain("orbitport 8802");
    expect(comparison).not.toContain("orbitport 9901");
    expect(await tool.handler({ query: mixed }, { agent })).toMatchObject({ mode: "comparison", historicalHits: [{ content: "orbitport 8801" }], currentHits: [{ content: "orbitport 8802" }] });
    expect(JSON.stringify(await turn(agent, [user("orbitport")], 3))).toContain("orbitport 8802");
  });

  it("过去与现在的偏好分开取证，未启用历史时只回答现在", async () => {
    const { service, env } = plugin.runtime()!;
    const agent = { session: { id: "coffee-tea", project: "alpha" } };
    const at = Date.now() - 60000;
    const query = `截至 ${new Date(at).toISOString()} 我喜欢什么？现在喜欢什么？`;
    const tool = buildTools(service).find(t => t.descriptor.name === "weave_recall")!;
    await service.remember({ level: "fact", content: "什么是缓存：临时存储" }, "human");
    env.db.prepare("UPDATE fact SET valid_from=?").run(at - 1);
    const saved = await service.remember({ level: "user", content: "用户喜欢咖啡" }, "human");
    env.db.prepare("UPDATE user SET valid_from=? WHERE id=?").run(at - 1, saved.id!);
    expect(await tool.handler({ query }, { agent })).toMatchObject({ historyUnknown: true, historicalHits: [], currentHits: [{ content: "用户喜欢咖啡" }] });
    enableHistory(env);
    await service.revise(saved.id!, { content: "用户喜欢茶" }, "human");
    const result = service.renderTurn({ query, first: true, baseline: new Map(), sessionId: "coffee-tea" });
    expect(JSON.parse(result.s3)).toMatchObject({ historicalEvidence: ["用户喜欢咖啡"], currentEvidence: ["用户喜欢茶"] });
    expect(await tool.handler({ query }, { agent })).toMatchObject({ historicalHits: [{ content: "用户喜欢咖啡" }], currentHits: [{ content: "用户喜欢茶" }] });
    expect(await tool.handler({ query: "我以前喜欢什么，现在呢？" }, { agent })).toMatchObject({ historyUnknown: true, historicalHits: [], currentHits: [{ content: "用户喜欢茶" }] });
  });

  it("英文偏好请求不把无关履历当偏好", async () => {
    await plugin.runtime()!.service.remember({ level: "user", content: "履历：维护过 ZX77" }, "human");
    const text = JSON.stringify(await turn({ id: "pref-only" }, [user("what is my preference?")], 1));
    expect(text).not.toContain("ZX77");
    expect(text).toContain("没有可靠证据");
  });

  it("截图问法隔离画像、账号和履历；普通问题恢复召回", async () => {
    const service = plugin.runtime()!.service;
    const agent = { session: { id: "identity-session" } };
    if (service.config.profile) service.config.profile.enabled = true;
    await service.remember({ level: "user", content: "账号 node77，喜欢两列 Excel 表" }, "human");
    await service.remember({ level: "fact", content: "履历：维护 orioncache" }, "human");
    await service.updatePersona({ userName: "阿宁", selfNamePro: "小满", enabled: true }, "human");
    const tools = buildTools(service);
    const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.descriptor.name === name)!.handler(args, { agent });
    const text = JSON.stringify(await turn(agent, [user("我是谁你知道吗？你是谁你知道吗？")], 1));
    expect(text).toContain("阿宁");
    expect(text).toContain("小满");
    expect(text).not.toMatch(/node77|orioncache|Excel/);
    const recall = await call("weave_recall", { query: "用户身份 称呼 自我介绍 是谁" });
    expect(recall).toMatchObject({ hits: [], mode: "identity", user: { realIdentityVerified: false } });
    expect(await call("weave_user_profile", { format: "brief" })).toMatchObject({ mode: "identity" });
    expect(JSON.stringify(await turn(agent, [user("orioncache 履历")], 2))).toContain("维护 orioncache");
    expect(await call("weave_user_profile", { format: "brief" })).not.toHaveProperty("mode", "identity");
  });

  it.each(["我叫什么名字？", "请问，我的名字是什么？", "你还记得我叫什么名字吗？", "你应该怎么称呼我？", "What's my name?"])("%s 只取称呼，不注入履历", async query => {
    const service = plugin.runtime()!.service;
    await service.remember({ level: "user", content: "履历 ZX77" }, "human");
    const out = await turn({ sessionId: "names" }, [user(query)], 1);
    expect(out[0].source?.sections?.[0].name).toBe("memweave:identity");
    expect(JSON.stringify(out)).not.toContain("ZX77");
    const recall = buildTools(service).find(t => t.descriptor.name === "weave_recall")!;
    expect(await recall.handler({ query })).toMatchObject({ mode: "identity", hits: [], user: { realIdentityVerified: false } });
  });

  it("同一助手不同会话的画像和召回按真实会话隔离", async () => {
    const service = plugin.runtime()!.service;
    const tools = buildTools(service);
    const a = { id: "shared", sessionId: " a " };
    const b = { id: "shared", sessionId: "b" };
    await turn(a, [user("我是谁？")], 1);
    await turn(b, [user("查履历")], 1);
    for (const name of ["weave_user_profile", "weave_recall"]) {
      const tool = tools.find(t => t.descriptor.name === name)!;
      expect(await tool.handler({ query: "履历" }, { agent: a })).toMatchObject({ mode: "identity" });
      expect(await tool.handler({ query: "履历" }, { agent: b })).not.toHaveProperty("mode", "identity");
    }
  });

  it("空白嵌套 ID 回退到顶层数字 ID，画像与注入保持一致", async () => {
    const agent = { session: { id: " " }, sessionId: "fallback", id: "shared" };
    const messages = [user("我叫什么名字？")];
    await handlers.get("agent/pre-step")!({ agent, sessionId: 0, messages, step: 1 }, () => ({ kind: "enter", messages }));
    const tool = buildTools(plugin.runtime()!.service).find(t => t.descriptor.name === "weave_user_profile")!;
    expect(await tool.handler({}, { sessionId: "0" })).toMatchObject({ mode: "identity" });
    expect(await tool.handler({}, { agent })).not.toHaveProperty("mode", "identity");
  });

  it("默认称呼不是身份；停用人格不提供旧自称", async () => {
    const service = plugin.runtime()!.service;
    const tool = buildTools(service).find(t => t.descriptor.name === "weave_recall")!;
    expect(await tool.handler({ query: "我是谁？" })).toMatchObject({ user: { configuredAddressing: [], realIdentityVerified: false } });
    await service.updatePersona({ enabled: false, selfNamePro: "旧人格" }, "human");
    expect(await tool.handler({ query: "你是谁？" })).toMatchObject({ assistant: { personaEnabled: false, configuredPersonaNames: [] } });
  });
});

describe("needsReplay 判定", () => {
  it("无压缩标记 → 不重放（宿主只传增量消息时不误判）", () => {
    expect(needsReplay([user("hi")])).toBe(false);
    expect(needsReplay([])).toBe(false);
  });
  it("压缩标记之后没有 S2 → 重放；之后已有 S2 → 不重放", () => {
    const s2: Msg = { role: "user", content: [{ text: "x" }], source: { kind: "runtime-context", sections: [{ name: "memweave:s2-snapshot" }] } };
    expect(needsReplay([s2, checkpoint(), user("继续")])).toBe(true);
    expect(needsReplay([checkpoint(), s2, user("继续")])).toBe(false);
  });
});

describe("首轮与恢复召回", () => {
  it("同步首轮与异步重放降级都保留预算内的 S3", async () => {
    const service = plugin.runtime()!.service;
    await service.remember({ level: "fact", content: "orioncache 使用蓝色节点" }, "human");
    service.config.budget.recallMaxItems = 1;
    const sync = vi.spyOn(service, "recall");
    const input = { sessionId: "sync", first: true, baseline: new Map(), query: "orioncache" };
    expect(service.renderTurn(input).s3).toContain("蓝色节点");
    vi.spyOn(service, "recallAsync").mockRejectedValueOnce(new Error("offline"));
    expect((await service.renderTurnAsync({ ...input, replay: true })).s3).toContain("蓝色节点");
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith("orioncache", expect.objectContaining({ limit: 1 }));
  });

  it("只用最新用户文本，隔离同一 agent 的不同会话及项目，不从消息推断项目", async () => {
    const service = plugin.runtime()!.service;
    await service.remember({ level: "user", content: "偏好简明回答" }, "human");
    await service.remember({ level: "fact", content: "orioncache 使用蓝色节点", project: "blue" }, "human");
    await service.remember({ level: "project", content: "红色节点只供另一个项目使用", project: "red" }, "human");
    const recall = vi.spyOn(service, "recallAsync");
    const a = { id: "shared", session: { id: "a", project: "blue" } };
    const first = await turn(a, [user("历史"), user("orioncache project:red")], 1);
    expect(recall).toHaveBeenLastCalledWith("orioncache project:red", expect.objectContaining({ project: "blue" }));
    expect(first[0].content[0].text).toContain("蓝色节点");
    expect(first[0].content[0].text).not.toContain("红色节点");
    const replay = await turn(a, [...first, checkpoint(), user("orioncache"), { ...user("提示"), source: { kind: "memweave" } }], 2);
    expect(replay[0].source?.sections?.map((s) => s.name)).toEqual(["memweave:s2-snapshot", "memweave:s3-dynamic"]);
    expect(recall).toHaveBeenLastCalledWith("orioncache", expect.objectContaining({ project: "blue" }));
    const other = await turn({ id: "shared", sessionId: "b" }, [user("project:red")], 1);
    expect(other[0].source?.sections?.[0].name).toBe("memweave:s2-snapshot");
    expect(recall.mock.calls.at(-1)?.[1]?.project).toBe("");
    expect(service.currentTurn("b")).toBe(1);
    expect(replay[0].content[0].text).toContain("蓝色节点");
  });

  it("同会话切换作用域重建快照，未知项目只召回和重放全局", async () => {
    const service = plugin.runtime()!.service;
    const session = { id: "switch", project: "blue" };
    const agent = { session };
    service.config.profile = { ...service.config.profile!, enabled: true, injectToS2: true };
    await service.remember({ level: "user", project: "blue", content: "我喜欢蓝组专属界面" }, "human");
    await service.remember({ level: "fact", project: "blue", content: "准备报告" }, "agent", {
      dueAt: new Date(Date.now() + 86400000).toISOString(), promiseLabel: "蓝组专属约定",
    });
    await service.remember({ level: "user", content: "全局常驻" }, "human");
    await service.remember({ level: "fact", content: "orioncache 公共节点" }, "human");
    await service.remember({ level: "project", project: "blue", content: "orioncache 蓝组专属" }, "agent", { sessionId: session.id, turn: 1 });
    service.noteSessionProject(session.id, "blue");
    await service.remember({ level: "project", project: "red", content: "红组专属" }, "human");
    const run = async (n: number, replay = false) => JSON.stringify(await turn(agent, [...(replay ? [checkpoint()] : []), user("orioncache")], n));
    expect(await run(1)).toContain("蓝组专属约定");
    session.project = "red";
    const red = await run(2);
    expect(red).toContain("红组专属");
    expect(red).not.toContain("蓝组专属");
    session.project = " ";
    const global = await run(3);
    expect(global).toContain("全局常驻");
    expect(global).toContain("公共节点");
    expect(global).not.toContain("专属");
    await service.remember({ level: "fact", project: "red", content: "后续专属" }, "human");
    expect(await run(4)).not.toContain("专属");
    const replay = await run(5, true);
    expect(replay).toContain("全局常驻");
    expect(replay).not.toMatch(/专属|blue/);
    expect(service.recall("orioncache").some(h => h.entry.project === "blue")).toBe(true);
  });

  it("暂停时恢复不消耗首轮，恢复和后续基线不调用 listMemory({})", async () => {
    const service = plugin.runtime()!.service;
    await service.remember({ level: "user", content: "偏好简明回答" }, "human");
    const list = vi.spyOn(service, "listMemory");
    const agent = { session: { id: "restored" } };
    const resume = () => handlers.get("agent/pre-step")!({ agent, step: 3 }, () => ({ kind: "enter", messages: [user("偏好")] }));
    service.paused = true;
    expect(await resume()).toMatchObject({ messages: [user("偏好")] });
    service.paused = false;
    const restored = await resume() as { messages: Msg[] };
    expect(restored.messages[1]?.source?.sections?.[0].name).toBe("memweave:s2-snapshot");
    await turn(agent, [user("继续")], 2);
    expect(list).not.toHaveBeenCalledWith({});
  });
});

describe("压缩后重放", () => {
  it("重放账本只记追加块，按裁剪后实际可见的正文计数", async () => {
    const service = plugin.runtime()!.service;
    const sessionId = "replay-budget";
    service.config.budget.snapshotMaxChars = 400;
    for (const content of ["蓝色".repeat(130), "第二条被裁掉"]) {
      await service.remember({ level: "fact", content }, "human", { sessionId });
    }
    const out = service.renderTurn({ sessionId, first: true, replay: true, baseline: new Map(), turn: 1 });
    const extra = service.replayBlock(sessionId);
    expect(extra).toHaveLength(200);
    expect(extra).not.toContain("第二条被裁掉");
    expect(out.s2.endsWith(extra)).toBe(true);
    expect(service.ledger(sessionId).find(s => s.segment === "s2-replay")).toMatchObject({ chars: 200, items: 1, trimmed: 1 });
    const base = out.result.segments.filter(s => s.name !== "s1-persona").reduce((n,s) => n + s.items, 0);
    expect(await invokeRpc(service, "badge/counts", { sessionId })).toMatchObject({ items: base + 1, chars: out.s2.length + out.s3.length });
  });

  it("项目和待整理提示仅计字数，不计为记忆", () => {
    const service = plugin.runtime()!.service;
    const sessionId = "only-hints";
    service.noteSessionProject(sessionId, "示例");
    const first = service.renderTurn({ sessionId, first: true, replay: true, baseline: new Map() });
    expect(first.s2).toContain("示例");
    expect(service.injectState(sessionId)).toMatchObject({ injectItems: 0, injectChars: first.s2.length });
    vi.spyOn(service, "curateLine").mockReturnValue("待整理提示");
    const next = service.renderTurn({ sessionId, first: false, baseline: new Map() });
    expect(service.ledger(sessionId).find(s => s.segment === "s3-curate")).toMatchObject({ chars: 5, items: 0 });
    expect(service.injectState(sessionId)).toMatchObject({ injectItems: 0, injectChars: next.s3.length });
  });
  it("压缩后下一轮重发 S2，附本会话写过的记忆和查过的项目", async () => {
    const service = plugin.runtime()!.service;
    const agent = { id: "a1", session: { id: "s-replay", project: "忆织" } };
    await service.remember({ level: "user", content: "主人喜欢简洁回复" }, "human");
    const first = await turn(agent, [user("你好")], 1);
    expect(first.length).toBe(1);

    await service.remember({ level: "project", project: "忆织", content: "v0.3 正在做压缩后重放" }, "agent", { sessionId: "s-replay", turn: 1 });
    service.noteSessionProject("s-replay", "忆织");

    const normal = await turn(agent, [user("普通的下一轮")], 2);
    const normalText = normal.map((m) => m.content[0].text).join("\n");
    expect(normalText).not.toContain("本会话写过的记忆");

    const after = await turn(agent, [checkpoint(), user("压缩后继续")], 3);
    const text = after.map((m) => m.content[0].text).join("\n");
    expect(text).toContain("本会话写过的记忆");
    expect(text).toContain("v0.3 正在做压缩后重放");
    expect(text).toContain("本会话查过的项目");
    expect(text).toContain("忆织");
    expect(after[0].source?.sections?.some((s) => s.name === "memweave:s2-snapshot")).toBe(true);
  });

  it("关闭开关 → 压缩后不重放", async () => {
    const service = plugin.runtime()!.service;
    service.config.replay.enabled = false;
    const agent = { id: "a2", session: { id: "s-off" } };
    await turn(agent, [user("你好")], 1);
    await service.remember({ level: "fact", content: "关闭时不该重放的条目" }, "agent", { sessionId: "s-off", turn: 1 });
    const after = await turn(agent, [checkpoint(), user("继续")], 2);
    expect(after.map((m) => m.content[0].text).join("\n")).not.toContain("本会话写过的记忆");
  });
});
