import { Window } from "happy-dom";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openService } from "../src/host/index";
import { invokeRpc } from "../src/host/rpc";
import { loadInject, pageInject } from "../src/client/misc";
import { setRpcCtx, state } from "../src/client/ui";
import { addLedger } from "../src/store/dao";

let dir: string;
let runtime: ReturnType<typeof openService>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mw-budget-"));
  runtime = openService(dir);
  const dom = new Window();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Event", dom.Event);
  vi.stubGlobal("Node", dom.Node);
  state.lang = "zh";
  state.paused = false;
  delete state.data.traceSession;
  setRpcCtx({ remote: { memweave: { invoke: async (method: string, args: Record<string, unknown>) => ({
    ok: true, value: await invokeRpc(runtime.service, method, args, "human"),
  }) } } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRpcCtx(null);
  runtime.service.stopMirror(false);
  runtime.env.close();
  rmSync(dir, { recursive: true, force: true });
});
const usage = (page: HTMLElement) => Array.from(page.querySelectorAll(".mw-budget-usage"), n => n.textContent);

it("同毫秒多轮只读最近轮；保留真实零、召回解释和历史账本", async () => {
  const { service } = runtime;
  await service.remember({ level: "user", content: "我喜欢橙色雨伞" }, "human");
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const input = { sessionId: "a", baseline: new Map(), turn: 0 };
  const first = service.renderTurn({ ...input, first: true });
  expect(first.s2.length).toBeGreaterThan(0);
  const second = await service.renderTurnAsync({ ...input, first: false, query: "橙色雨伞" });
  const recall = second.result.segments.find(s => s.name === "s3-recall")!;
  expect(recall.items).toBeGreaterThan(0);
  await loadInject();
  const page = pageInject();
  expect(state.data.traceSession).toBe("a");
  expect(usage(page)).toEqual(["已用 0 / ", `已用 ${second.result.segments.find(s => s.name === "s3-delta")!.chars} / `,
    `已用 ${recall.chars} / `, `已用 ${recall.items} / `].map(s => expect.stringContaining(s)));
  expect(page.querySelector("details")?.textContent).toContain("routes=");
  expect(page.querySelectorAll("details .mw-item")).toHaveLength(service.ledger("a").length);
  const slider = page.querySelectorAll<HTMLInputElement>("input[type=range]")[2];
  slider.value = "500";
  slider.dispatchEvent(new Event("input"));
  expect(usage(page)[2]).toBe(`已用 ${recall.chars} / 500`);
  state.data.traceSession = "unknown";
  await loadInject();
  expect(usage(pageInject())).toEqual(Array(4).fill("暂无数据"));
  expect(pageInject().querySelector("details")).toBeNull();
});

it("同轮号跳过时隐藏历史用量，切换会话不复用暂停标记", async () => {
  const { service } = runtime;
  const input = { first: true, baseline: new Map(), turn: 0 };
  service.renderTurn({ ...input, sessionId: "paused" });
  service.recordBadgeChars("paused", null);
  service.renderTurn({ ...input, sessionId: "normal" });
  state.data.traceSession = "paused";
  await loadInject();
  expect(usage(pageInject())).toEqual(Array(4).fill("已暂停，未注入"));
  expect(pageInject().querySelector("details")).not.toBeNull();
  state.data.traceSession = "normal";
  await loadInject();
  expect(usage(pageInject()).every(value => value?.startsWith("已用"))).toBe(true);
});

it("历史问答不补上轮快照，暂停不新增账本，不以预览或历史用量代替", async () => {
  const { service, env } = runtime;
  const input = { sessionId: "b", first: true, baseline: new Map(), turn: 1 };
  service.renderTurn(input);
  addLedger(env, { sessionId: "b", segment: "s3-recall", chars: 43, items: 2, trimmed: 1, detail: '{"history":[]}' });
  state.lang = "en";
  await loadInject();
  expect(usage(pageInject())).toEqual(["No data", "No data", expect.stringContaining("Used 43 /"), expect.stringContaining("Used 2 /")]);
  const before = service.ledger("b");
  service.paused = true;
  service.renderTurn({ ...input, replay: true });
  service.paused = false;
  expect(service.ledger("b")).toEqual(before);
  await loadInject();
  expect(usage(pageInject())).toEqual(Array(4).fill("Paused · not injected"));
  expect(pageInject().textContent).toContain("Preview without session context");
});
