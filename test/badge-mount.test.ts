/**
 * @vitest-environment happy-dom
 * 输入框徽章挂载回归。
 *
 * DSH 0.2.x 的插件上下文是受保护对象：往它的副本上写未声明字段会抛
 * `Cannot set property "container" without provide`，导致徽章每次挂载都报错。
 * 这里用一个「写入未声明字段就抛」的代理模拟宿主上下文，守住两件事：
 * 1. mountBadge 不再往 ctx 写 container；
 * 2. 插槽容器显式传入时徽章挂在容器里，没有容器时退回 body 且不抛。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { badgeSession, mountBadge, unmountBadge } from "../src/client/badge";
import { setCtx, setRpcCtx, state } from "../src/client/ui";

const DECLARED = new Set(["fiber", "reflect", "events", "inject", "get", "provide", "set", "effect"]);

/** 模拟宿主受保护的 ctx：读未声明字段、写未声明字段都抛。 */
function guardedCtx(): Record<string, unknown> {
  const target: Record<string, unknown> = { fiber: { runtime: {} }, reflect: { props: {} } };
  return new Proxy(target, {
    get(t, prop) {
      if (prop in t) return t[prop as string];
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
    set(t, prop, value) {
      if (DECLARED.has(String(prop)) || prop in t) {
        t[prop as string] = value;
        return true;
      }
      throw new Error(`cannot set property "${String(prop)}" without provide`);
    },
  });
}

function mockRpc(): void {
  setRpcCtx({
    remote: {
      memweave: {
        invoke: async () => ({ ok: true, value: { ok: true, conflictsOpen: 0, candidatesPending: 0 } }),
      },
    },
  });
}

afterEach(() => {
  unmountBadge();
  document.body.innerHTML = "";
  setCtx(null);
  setRpcCtx(null);
});

describe("会话徽章挂载", () => {
  it("往受保护的 ctx 上挂载不抛错，且挂在插槽容器里", () => {
    mockRpc();
    const host = document.createElement("div");
    document.body.appendChild(host);

    expect(() => mountBadge(guardedCtx() as never, host)).not.toThrow();
    expect(host.querySelector("#memweave-badge")).not.toBeNull();
  });

  it("没有显式容器时退回 body，同样不抛错", () => {
    mockRpc();

    expect(() => mountBadge(guardedCtx() as never)).not.toThrow();
    expect(document.body.querySelector("#memweave-badge")).not.toBeNull();
  });

  it("并发任务全部结束后才显示结果，失败不会一直转圈", async () => {
    const { MemoryActivity } = await import("../src/host/memory-activity");
    const activity = new MemoryActivity();
    setRpcCtx({ remote: { memweave: { invoke: async (method: string, args: Record<string, unknown>) => ({
      ok: true, value: method === "badge/activity" ? await activity.wait(args.revision) : { ok: true, conflictsOpen: 0, candidatesPending: 10, undo: 2 },
    }) } } });
    const host = document.createElement("div");
    mountBadge({}, host);
    const first = activity.begin();
    const second = activity.begin();
    await vi.waitFor(() => expect(host.textContent).toContain("正在整理记忆"));
    first(false);
    expect(activity.snapshot().running).toBe(true);
    second(true);
    await vi.waitFor(() => expect(host.textContent).toContain("整理失败"), { timeout: 2000 });
    expect(host.textContent).toContain("候选 10");
    activity.completed(true);
    await vi.waitFor(() => expect(host.textContent).toContain("已整理"));
    unmountBadge();
    activity.dispose();
  });

  it("会话短任务、并发失败和空检查隔离，全局任务仍可见", async () => {
    const { MemoryActivity } = await import("../src/host/memory-activity");
    const activity = new MemoryActivity();
    const b = activity.wait(0, "B");
    const finish = activity.begin("A");
    activity.begin("A")(false);
    expect(activity.snapshot("B")).toMatchObject({ running: false, revision: 0, recent: false });
    expect(activity.snapshot("").revision).toBe(0);
    finish("checked");
    finish(true);
    expect(activity.snapshot("A")).toMatchObject({ running: false, failed: true, recent: true });
    activity.begin("B")("checked");
    expect(await b).toMatchObject({ running: true });
    expect(activity.snapshot("B")).toMatchObject({ failed: false, recent: true, outcome: "checked" });
    activity.completed(true);
    for (const id of ["", "A", "B"]) expect(activity.snapshot(id)).toMatchObject({ failed: false, outcome: "done" });
    activity.dispose();
  });

  it("从插槽读取当前会话，两个 RPC 与注入跳转使用同一编号", async () => {
    const invoke = vi.fn(async (method: string, args: Record<string, unknown>) => ({ ok: true, value: method === "badge/counts"
      ? { ok: true, chars: args.sessionId === "42" ? 123 : 888 } : { ok: true, revision: 0 } }));
    setRpcCtx({ remote: { memweave: { invoke } } });
    const host = document.createElement("div");
    mountBadge(guardedCtx(), host, badgeSession({ session: { id: 42 } }));
    await vi.waitFor(() => expect(host.textContent).toContain("123 字"));
    expect(invoke.mock.calls.map(([, args]) => args.sessionId)).toEqual(expect.arrayContaining(["42", "42"]));
    const open = (part: number, tab: string) => {
      host.querySelectorAll<HTMLElement>('[data-count]')[part].click();
      document.querySelector<HTMLButtonElement>(`#mw-session-stats [data-tab=${tab}]`)!.click();
      expect(state.tab).toBe(tab);
    };
    expect(host.querySelectorAll('button')).toHaveLength(1);
    open(3, 'inject');
    expect(state.data.traceSession).toBe("42");
    open(2, 'govern');
    open(0, 'candidates');
    open(1, 'candidates');
  });

  it('统计面板按会话显示，Esc 和卸载均关闭', async () => {
    setRpcCtx({remote:{memweave:{invoke:async (key: string) => ({ok:true,value:key === 'badge/counts'
      ? {ok:true,turn:3,injectionTurn:2,injectionAt:1700000000000,recentWriteItems:4,chars:320,items:3,injectMs:4,recallMs:0,conflictsOpen:0,candidatesPending:2,undo:1}
      : {ok:true,revision:0}})}}});
    mountBadge({}, document.body, 's');
    const btn = document.querySelector<HTMLButtonElement>('.mw-stats-toggle')!;
    btn.click();
    const panel = () => document.getElementById('mw-session-stats');
    await vi.waitFor(() => expect(panel()?.textContent).toContain('3 条 · 320 字'));
    expect(panel()?.textContent).toContain('第 3 轮');
    expect(panel()?.textContent).toContain('会话近期写入（最多 20 条）4');
    expect(panel()?.textContent).toContain('最近注入时间');
    expect(panel()?.textContent).toContain('第 2 轮注入');
    expect(btn.innerText).not.toContain('320 字');
    expect(panel()?.textContent).toContain('0 ms');
    document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}));
    expect(panel()).toBeNull();
    btn.click();
    unmountBadge();
    expect(panel()).toBeNull();
  });

  it("卸载后节点移除", () => {
    mockRpc();
    const host = document.createElement("div");
    document.body.appendChild(host);
    mountBadge(guardedCtx() as never, host);
    unmountBadge();
    expect(host.querySelector("#memweave-badge")).toBeNull();
  });

  it("点击徽章按钮：读不到跳转口也不抛错", async () => {
    mockRpc();
    const host = document.createElement("div");
    document.body.appendChild(host);
    mountBadge(guardedCtx() as never, host);
    await new Promise((r) => setTimeout(r, 0));

    const btn = host.querySelector<HTMLButtonElement>("button");
    expect(btn).not.toBeNull();
    expect(() => btn!.click()).not.toThrow();
  });
});
