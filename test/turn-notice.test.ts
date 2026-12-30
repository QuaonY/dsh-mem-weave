/**
 * 轮后通知：本轮写了/整理了记忆，turn-stopping 时往会话追加一条 memweave notice。
 * 走真实 plugin.apply + 假宿主 ctx（同时接 agent/pre-step 与 agent/turn-stopping）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import plugin from "../src/host/index";
import { buildTurnNotice } from "../src/host/turn-notice";

type Handler = (payload: unknown, next?: () => unknown) => unknown;
type Appended = { type: string; data: { role: string; content: Array<{ text: string }>; source: { kind: string; form: string; summary: string } } };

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

function makeAgent(): { agent: object; appended: Appended[] } {
  const appended: Appended[] = [];
  const agent = {
    id: "agent-n",
    session: {
      id: "session-notice",
      append(type: string, data: Appended["data"]): void {
        appended.push({ type, data });
      },
    },
  };
  return { agent, appended };
}

async function startTurn(agent: object, turn: number): Promise<void> {
  const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
  await handlers.get("agent/pre-step")!({ agent, messages, turn, step: 1 }, () => ({ kind: "enter", messages }));
}

async function stopTurn(agent: object, turn: number): Promise<unknown> {
  return await handlers.get("agent/turn-stopping")!({ agent, turn });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-notice-"));
  handlers = new Map();
});

afterEach(() => {
  plugin.dispose(); // 内部已 stopMirror + 关库
  rmSync(dir, { recursive: true, force: true });
});

describe("轮后通知 turn notice", () => {
  it("卸载取消轮询，服务已就绪的微任务也不能重新注册", async () => {
    vi.useFakeTimers();
    const section = vi.fn();
    const get = vi.fn((name: string) => name === "systemPrompt" ? { section } : undefined);
    try {
      plugin.apply({ ...makeCtx() as object, get }, { dataDir: dir });
      plugin.dispose();
      await vi.advanceTimersByTimeAsync(1);
      expect(section).not.toHaveBeenCalled();
      get.mockReturnValue(undefined);
      plugin.apply({ ...makeCtx() as object, get }, { dataDir: dir });
      plugin.dispose();
      get.mockClear();
      await vi.advanceTimersByTimeAsync(61000);
      expect(get.mock.calls.filter(([name]) => name === "systemPrompt")).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("复用 agent 同轮号切换会话，旧停止事件不能抢走新会话的补查", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const begin = vi.spyOn(service.activity, "begin");
    const organize = vi.spyOn(service, "organizeAfterTurn");
    const agent = { session: { id: "old", append: vi.fn() } };
    await startTurn(agent, 0);
    agent.session.id = "new";
    const messages = [{ role: "user", content: "请记住：我喜欢绿茶；我的默认编辑器是Vim" }];
    await handlers.get("agent/pre-step")!({ agent, messages, turn: 0, step: 1 }, () => ({ kind: "enter", messages }));
    const stop = (sessionId: string) => handlers.get("agent/turn-stopping")!({ agent, turn: 0, sessionId });
    expect(stop("old")).toBeUndefined();
    expect(begin).not.toHaveBeenCalled();
    expect(organize).not.toHaveBeenCalled();
    stop("new");
    stop("new");
    await vi.waitFor(() => expect(agent.session.append).toHaveBeenCalledTimes(1));
    expect(begin).toHaveBeenCalledWith("new");
    expect(organize).toHaveBeenCalledTimes(1);
    expect(service.undoList()).toHaveLength(2);
  });

  it("轮后补查明确的多条偏好，只写一次，不保存含临时条件的内容", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const { agent, appended } = makeAgent();
    const messages = [{ role: "user", content: "请记住：我喜欢绿茶；我的默认编辑器是Vim" }];
    await handlers.get("agent/pre-step")!({ agent, messages, turn: 1, step: 1 }, () => ({ kind: "enter", messages }));
    expect(service.undoList()).toHaveLength(0);
    const stop = handlers.get("agent/turn-stopping")!;
    expect(stop({ agent, turn: 1 })).toBeUndefined();
    expect(stop({ agent, turn: 1 })).toBeUndefined();
    await vi.waitFor(() => expect(appended).toHaveLength(1));
    expect(appended[0].data.source.summary).toBe("忆织：本轮写入 2 条");
    expect(service.undoList()).toHaveLength(2);
    await stopTurn(agent, 1);
    expect(appended).toHaveLength(1);
    messages[0].content = "记住：我喜欢咖啡；今天我喜欢红茶";
    await handlers.get("agent/pre-step")!({ agent, messages, turn: 2, step: 1 }, () => ({ kind: "enter", messages }));
    await stopTurn(agent, 2);
    await vi.waitFor(() => expect(service.activity.snapshot().running).toBe(false));
    expect(service.undoList()).toHaveLength(2);
  });

  it("轮后检查不依赖向量，重复停止不重复执行，下一轮可恢复", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const { agent } = makeAgent();
    await startTurn(agent, 1);
    await stopTurn(agent, 1);
    await vi.waitFor(() => expect(service.activity.snapshot()).toMatchObject({running:false, outcome:"checked", recent:true}));
    vi.spyOn(service, "getEmbeddingProvider").mockReturnValue({provider: "test", model: "mock", dimensions: 1, generate: async () => new Float32Array([1])});
    vi.spyOn(service, "getVectorQueueStatus").mockReturnValue({backend: "builtin", pending: 1, processing: 0, done: 0, failed: 0});
    type Stats = { processed: number; succeeded: number; failed: number };
    let resolve!: (value: Stats) => void;
    const work = { promise: new Promise<Stats>(done => { resolve = done; }), resolve };
    const pump = vi.spyOn(service, "pumpVectorQueue").mockReturnValueOnce(work.promise).mockRejectedValueOnce(new Error("offline"));
    await startTurn(agent, 2);
    const started = service.activity.wait(service.activity.snapshot().revision);
    await stopTurn(agent, 2);
    expect(await started).toMatchObject({running:true});
    const done = service.activity.wait(service.activity.snapshot().revision);
    work.resolve({processed:1,succeeded:1,failed:0});
    expect(await done).toMatchObject({running:false,recent:true,failed:false});
    await stopTurn(agent, 2);
    expect(pump).toHaveBeenCalledTimes(1);
    await startTurn(agent, 3);
    await stopTurn(agent, 3);
    expect(service.activity.snapshot()).toMatchObject({running:false,failed:true});
  });

  it("本轮写入记忆后追加一条 memweave notice，折叠摘要带条数，正文带内容", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    expect(handlers.has("agent/turn-stopping")).toBe(true);
    const { agent, appended } = makeAgent();

    await startTurn(agent, 1);
    expect((await service.remember({ level: "user", content: "用户喜欢简洁回复" }, "agent")).ok).toBe(true);
    expect((await service.remember({ level: "project", content: "忆织插件版本号放在 package.json" }, "agent")).ok).toBe(true);
    const ret = await stopTurn(agent, 1);

    expect(ret).toBeUndefined(); // serial 事件不拦截
    expect(appended).toHaveLength(1);
    const msg = appended[0];
    expect(msg.type).toBe("user/message");
    expect(msg.data.role).toBe("user");
    expect(msg.data.source).toMatchObject({ kind: "memweave", form: "notice" });
    expect(msg.data.source.summary).toBe("忆织：本轮写入 2 条");
    const body = msg.data.content[0].text;
    expect(body).toContain("非用户发言");
    expect(body).toContain("用户喜欢简洁回复");
    expect(body).toContain("忆织插件版本号放在 package.json");
  });

  it("本轮没有记忆动作就不出卡片；同一轮重复 turn-stopping 不重复计数", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const { agent, appended } = makeAgent();

    await startTurn(agent, 1);
    await stopTurn(agent, 1);
    expect(appended).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 3)); // 轮界按毫秒划分，快机器上同一毫秒会被两轮同时圈进
    await startTurn(agent, 2);
    await service.remember({ level: "fact", content: "第二轮写入的一条事实" }, "agent");
    await stopTurn(agent, 2);
    await stopTurn(agent, 2);
    expect(appended).toHaveLength(1);
    expect(appended[0].data.source.summary).toBe("忆织：本轮写入 1 条");
  });

  it("同一毫秒内的重复 turn-stopping 也只发一张卡片", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const { agent, appended } = makeAgent();

    // 冻结时钟，复现「写入与第二次 turn-stopping 同毫秒」的竞态
    const realNow = Date.now;
    const fixed = realNow();
    Date.now = () => fixed;
    try {
      await startTurn(agent, 1);
      await service.remember({ level: "fact", content: "同一毫秒写入的一条事实" }, "agent");
      await stopTurn(agent, 1);
      await stopTurn(agent, 1);
      await stopTurn(agent, 1);
      await startTurn(agent, 2);
      await stopTurn(agent, 1); // 上一轮迟到的停止事件
      await service.remember({ level: "fact", content: "下一轮独立事实" }, "agent");
      await stopTurn(agent, 2);
    } finally {
      Date.now = realNow;
    }

    expect(appended).toHaveLength(2);
    expect(appended[1].data.source.summary).toBe("忆织：本轮写入 1 条");
  });

  it("敏感内容被拦截：只报条数，不把原文写进通知", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const { agent, appended } = makeAgent();

    await startTurn(agent, 1);
    const out = await service.remember({ level: "user", content: "key：sk-example0123456789abcdefghijklmn" }, "agent");
    expect(out.ok).toBe(false);
    await stopTurn(agent, 1);

    expect(appended).toHaveLength(1);
    expect(appended[0].data.source.summary).toBe("忆织：本轮已拦截 1 条");
    expect(appended[0].data.content[0].text).not.toContain("sk-0000test");
  });

  it("关闭开关后不追加", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    service.config.governance.turnNotice = { enabled: false };
    const { agent, appended } = makeAgent();

    await startTurn(agent, 1);
    await service.remember({ level: "user", content: "关掉通知后写的记忆" }, "agent");
    await stopTurn(agent, 1);
    expect(appended).toHaveLength(0);
  });

  it("dream 整理计入「整理」，英文提示语言输出英文", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const since = Date.now() - 1;
    const w = await service.remember({ level: "fact", content: "will expire soon" }, "agent");
    expect(w.ok).toBe(true);
    await service.revise(w.id!, { status: "stale" }, "human");
    const notice = buildTurnNotice(service.env, since, "en", { enabled: true });
    expect(notice.enabled).toBe(true);
    expect(notice.summary).toBe("MemWeave: 1 written, 1 organized");
    expect(notice.body).toContain("will expire soon");
  });

  it("别的会话的写入不进本会话卡片；无会话归属的系统动作仍可见", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    const since = Date.now() - 1;
    const mine = await service.remember({ level: "fact", content: "本会话写入的事实" }, "agent", { sessionId: "session-notice" });
    const other = await service.remember({ level: "fact", content: "别的会话写入的秘密" }, "agent", { sessionId: "session-other" });
    const global = await service.remember({ level: "fact", content: "无会话归属的写入" }, "agent");
    expect(mine.ok && other.ok && global.ok).toBe(true);

    const notice = buildTurnNotice(service.env, since, "zh", { enabled: true }, "session-notice");
    expect(notice.enabled).toBe(true);
    expect(notice.body).toContain("本会话写入的事实");
    expect(notice.body).toContain("无会话归属的写入");
    expect(notice.body).not.toContain("别的会话写入的秘密");
    expect(notice.summary).toBe("忆织：本轮写入 2 条");
  });

  it("卡片正文里的 PII 先脱敏再给模型看", async () => {
    plugin.apply(makeCtx(), { dataDir: dir });
    const service = plugin.runtime()!.service;
    // 用户关掉手机号拦截（非锁定规则允许关）：写入放行，但通知边界仍须脱敏
    service.config.governance.disabledSensitive = ["phone"];
    const { agent, appended } = makeAgent();

    await startTurn(agent, 1);
    const out = await service.remember({ level: "user", content: "用户的联系方式是13812345678，喜欢简洁回复" }, "agent", { sessionId: "session-notice" });
    expect(out.ok).toBe(true);
    await stopTurn(agent, 1);

    expect(appended).toHaveLength(1);
    const body = appended[0].data.content[0].text;
    expect(body).not.toContain("13812345678");
    expect(body).toContain("喜欢简洁回复");
  });
});
