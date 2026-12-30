/**
 * @vitest-environment happy-dom
 * 点「会话人格」没有任何反应 —— 守住导航链路本身。
 * 点击 tab 走 navigate → refresh → page.load → render。旧实现里 load 或 render
 * 任一抛异常，refresh 就停在半路：state.tab 已经变了，面板还是旧的
 * 用户看到的就是「点了没反应」。这个文件守三件事：
 * 1. 切页必须真的换面板；
 * 2. 某一页 load 抛错，导航照常完成（不能停在旧页）；
 * 3. 某一页 render 抛错，显示错误卡而不是留白。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { navigate, PAGES, setRoot, type PageDef } from "../src/client/pages";
import { setCtx, setRpcCtx, state } from "../src/client/ui";

it('更新设置保存失败时恢复原选项并显示失败原因', async () => {
  const { updateControl, pageUpdateSettings, stopUpdatePolling } = await import('../src/client/update');
  state.lang = 'zh';
  state.readonly = false;
  const current = { ok: true, phase: 'idle', current: '1.0.6', auto: true, source: 'auto', updates: [], failed: [] };
  setRpcCtx({ remote: { memweave: { invoke: async (method: string) => ({ ok: true,
    value: method === 'update/settings' ? { ...current, ok: false, code: 'E_SETTINGS' } : current }) } } });
  try {
    updateControl();
    const page = pageUpdateSettings();
    const select = page.querySelector('select')!;
    await vi.waitFor(() => expect(select.disabled).toBe(false));
    select.value = 'CNB';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(page.textContent).toContain('更新设置未保存'));
    expect(select.value).toBe('auto');
    expect(select.disabled).toBe(false);
  } finally { stopUpdatePolling(); }
});

it('切换语言只写入运行时时明确警告，拒绝时保留原选项', async () => {
  const root = mount();
  state.lang = 'zh';
  let reject = true;
  setRpcCtx({ remote: { memweave: { invoke: async (key: string) => ({ ok: true, value:
    key === 'settings/update' ? (reject ? {ok:false, code:'E_VALID'} : {ok:true,persisted:false}) : {ok:true,promptLang:'zh'} }) } } });
  await navigate('inject');
  const select = Array.from(root.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'en'))!;
  const change = () => { select.value = 'en'; select.dispatchEvent(new Event('change')); };
  change();
  await vi.waitFor(() => expect(select.value).toBe('zh'));
  reject = false;
  change();
  await vi.waitFor(() => expect(document.body.textContent).toContain('没能写入 settings.json'));
});

it('后台队列仅请求汇总，失败可重试', async () => {
  const root = mount();
  state.lang = 'zh';
  let attempt = 0;
  const invoke = vi.fn(async (key: string) => ({ok:true, value: key !== 'status/queues' ? {ok:true,promptLang:'zh'} : ++attempt === 1 ? {ok:false} : {
    ts: 1, candidates: { pending: 1 }, distill: { open: 2 }, embedding: { pending: 3, processing: 4, failed: 5 }, l0: { last24h: 6 }
  }}));
  setRpcCtx({remote:{memweave:{invoke}}});
  await navigate('overview');
  const button = Array.from(root.querySelectorAll('button')).find(b => b.textContent === '查看后台队列')!;
  button.click();
  await vi.waitFor(() => expect(root.textContent).toContain('队列状态暂不可用'));
  button.click();
  await vi.waitFor(() => expect(root.textContent).toContain('3 / 4 / 5'));
  expect(invoke).toHaveBeenCalledWith('status/queues', {}, 'human');
});

function mount(): HTMLElement {
  document.body.innerHTML = '<div id="mw-root"></div>';
  const root = document.getElementById("mw-root") as HTMLElement;
  setRoot(root);
  return root;
}

function mockRpc(): void {
  setRpcCtx({
    remote: {
      memweave: {
        invoke: async (method: string) => {
          if (method === "status/get") {
            return { ok: true, value: { ok: true, counts: {}, total: 0, readonly: false } };
          }
          if (method === "data/historyStatus") return { ok: true, value: { ok: true, enabled: true, paused: false } };
          if (method === "exclusion/check") return { ok: true, value: { paused: false } };
          if (method === "settings/get") {
            return { ok: true, value: { ok: true, promptLang: "zh", multiPersona: { enabled: false } } };
          }
          if (method === "inject/sessions") return { ok: true, value: { ok: true, sessions: [] } };
          return { ok: true, value: { ok: true } };
        },
      },
    },
  });
  setCtx({});
}

it("暂停轮从徽章快捷跳转只显示当前会话未注入，旧轮同号也不显示历史耗时", async () => {
  const { mountBadge, unmountBadge } = await import("../src/client/badge");
  const root = mount();
  state.lang = "zh";
  state.data.traceSession = "old";
  const invoke = vi.fn(async (key: string, args: Record<string, unknown>) => ({ ok: true, value:
    key === "badge/counts" ? { ok: true, turn: 0, injectionTurn: 0, injected: false, chars: 0, items: 0 } :
    key === "inject/state" ? { skipped: true, turn: 0, state: { injectAt: 123, injectTurn: 0, injectChars: 9876, injected: true } } :
    { ok: true, revision: 0, promptLang: "zh" } }));
  setRpcCtx({ remote: { memweave: { invoke } } });
  try {
    mountBadge({}, document.body, "new");
    document.querySelector<HTMLButtonElement>(".mw-stats-toggle")!.click();
    await vi.waitFor(() => expect(document.getElementById("mw-session-stats")?.textContent).toContain("本轮未注入记忆"));
    document.querySelector<HTMLButtonElement>("#mw-session-stats [data-tab=inject]")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("第 0 轮已暂停，未注入"));
    expect(root.textContent).not.toContain("9876");
    expect(invoke).toHaveBeenCalledWith("inject/state", { sessionId: "new" }, "human");
  } finally { unmountBadge(); delete state.data.traceSession; }
});

const extra: PageDef[] = [];
afterEach(() => {
  // 注意：extra 必须自己清空，否则 while 条件永远为真（就是这行把上一次跑测挂死的）
  while (extra.length > 0) {
    extra.pop();
    PAGES.pop();
  }
  setRpcCtx(null);
  setCtx(null);
  setRoot(null);
  state.data = {};
  state.status = null;
  state.lang = "zh";
});

describe("设置页导航", () => {
  it("无导入记录时不显示空选择框，有记录时跟随选择更新回滚状态", async () => {
    const root = mount();
    const items: Record<string, unknown>[] = [];
    setRpcCtx({ remote: { memweave: { invoke: async () => ({ ok: true, value: {
      ok: true, items, backups: [{ filename: "demo.bak", filepath: "demo.bak", size: 1851392, createdAt: 1700000000000 }],
    } }) } } });
    await navigate("data");
    expect(root.querySelector(".mw-rollback select")).toBeNull();
    expect(root.textContent).toContain("暂无可回滚的导入记录");
    expect(root.textContent).toContain("demo.bak");
    expect(root.textContent).toContain("1.77 MiB");
    items.push({ rollbackId: "old", at: 1, rolledBackAt: 2 }, { rollbackId: "new", at: 3 });
    await navigate("data");
    const select = root.querySelector<HTMLSelectElement>(".mw-rollback select")!;
    const button = root.querySelector<HTMLButtonElement>(".mw-rollback button")!;
    expect(select.value).toBe("new");
    expect(button.disabled).toBe(false);
    select.value = "old";
    select.dispatchEvent(new Event("change"));
    expect(button.disabled).toBe(true);
    select.value = "new";
    select.dispatchEvent(new Event("change"));
    expect(button.disabled).toBe(false);
  });

  it("五组覆盖十页，直接跳转同步选中两级导航", async () => {
    mockRpc();
    const root = mount();
    for (const [group, keys] of Object.entries({ 总览: ["overview"], 人格: ["persona", "profile"], 记忆: ["memory", "candidates"], 治理: ["govern", "inject"], 设置: ["data", "advanced", "updates"] })) {
      for (const key of keys) {
        await navigate(key);
        expect(root.querySelectorAll(".mw-primary .mw-tab")).toHaveLength(5);
        expect(root.querySelector(".mw-primary .mw-active")?.textContent).toBe(group);
        expect(root.querySelectorAll(".mw-secondary .mw-tab")).toHaveLength(keys.length === 1 ? 0 : keys.length);
        expect(root.querySelector(`#mw-tab-${key}`)?.getAttribute("aria-selected")).toBe("true");
        expect(root.querySelector("#mw-panel")?.getAttribute("aria-labelledby")).toBe(`mw-tab-${key}`);
      }
    }
  });

  it("点击一级和二级按钮能打开所有设置页面", async () => {
    mockRpc();
    const root = mount();
    await navigate("overview");
    for (const [first, second] of [["persona", "profile"], ["memory", "candidates"], ["govern", "inject"], ["data", "advanced"]]) {
      for (const id of [`mw-group-${first}`, `mw-tab-${second}`, `mw-tab-${first}`]) {
        root.querySelector<HTMLButtonElement>(`#${id}`)!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(root.querySelector(`#${id}`)?.getAttribute("aria-selected")).toBe("true");
        expect(root.querySelector("#mw-panel")?.getAttribute("aria-labelledby")).toBe(`mw-tab-${state.tab}`);
      }
    }
  });

  it("历史导出必须确认，未启用不下载，不影响普通导出", async () => {
    mockRpc();
    const root = mount();
    await navigate("data");
    const button = Array.from(root.querySelectorAll("button")).find(b => b.textContent === "导出历史版本")!;
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const invoke = vi.fn().mockResolvedValueOnce({ ok: true, value: { ok: false, code: "E_HISTORY_DISABLED" } })
      .mockResolvedValue({ ok: true, value: { ok: true, payload: { versions: [] } } });
    setRpcCtx({ remote: { memweave: { invoke } } });
    try {
      button.click();
      expect(invoke).not.toHaveBeenCalled();
      button.click();
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      expect(download).not.toHaveBeenCalled();
      button.click();
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenLastCalledWith("data/exportHistory", { confirm: "EXPORT_HISTORY" }, "human");
      expect((download.mock.instances[0] as unknown as HTMLAnchorElement).download).toBe("memweave-history.json");
      Array.from(root.querySelectorAll("button")).find(b => b.textContent === "导出")!.click();
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
      expect(invoke).toHaveBeenLastCalledWith("data/export", {}, "human");
    } finally { confirm.mockRestore(); download.mockRestore(); }
  });

  it("人格页不再选择预览模型，保留七个分区、预览及保存入口", async () => {
    mockRpc();
    const root = mount();
    await navigate("persona");
    expect(root.textContent).not.toContain("预览模型档位");
    expect(root.querySelector(".mw-tier-help")).toBeNull();
    expect(root.querySelectorAll(".mw-persona-editor .mw-subnav .mw-tab")).toHaveLength(7);
    expect(root.querySelector(".mw-persona-split")?.textContent).toContain("实时预览");
    expect(root.querySelectorAll('[data-role="save"]')).toHaveLength(2);
    for (const idx of [1, 2, 3, 4, 5, 6, 0]) {
      const selector = ".mw-persona-editor .mw-subnav .mw-tab";
      root.querySelectorAll<HTMLButtonElement>(selector)[idx].click();
      await vi.waitFor(() => expect(root.querySelectorAll(selector)[idx]?.getAttribute("aria-selected")).toBe("true"));
      expect(root.querySelector(".mw-persona-split")).not.toBeNull();
    }
  });

  it("形象卡的标题、展开方式和多行详情切页后仍保留", async () => {
    mockRpc();
    const root = mount();
    const card = { id: "demo", title: "日常", who: "self", brief: "简述", detail: "初始", expand: "full", on: true, auto: false, media: [] };
    setRpcCtx({ remote: { memweave: { invoke: async () => ({ ok: true, value: { ok: true, config: { appearance: { enabled: true, cards: [card] } } } }) } } });
    await navigate("persona");
    const switchTo = async (index: number) => {
      root.querySelectorAll<HTMLButtonElement>(".mw-subnav button")[index].click();
      await vi.waitFor(() => expect(root.querySelectorAll(".mw-subnav button")[index].getAttribute("aria-selected")).toBe("true"));
    };
    await switchTo(1);
    const field = (selector: string) => root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(".mw-appearance-card " + selector)!;
    const fields = [["input[type=text]", "外出", "input"], ["select[aria-label='展开方式']", "brief", "change"], ["textarea", "白衬衫\n蓝外套", "input"]];
    for (const [selector, value, event] of fields) {
      field(selector).value = value;
      field(selector).dispatchEvent(new Event(event, { bubbles: true }));
    }
    await switchTo(2);
    await switchTo(1);
    for (const [selector, value] of fields) expect(field(selector).value).toBe(value);
    root.querySelector<HTMLButtonElement>('[data-role="discard"]')!.click();
    await vi.waitFor(() => expect(field("textarea").value).toBe("初始"));
    await switchTo(0);
  });

  it("点别的 tab 真的切过去（面板与选中态一起变）", async () => {
    mockRpc();
    const root = mount();
    state.tab = "overview";
    await navigate("overview");
    const before = root.querySelector("#mw-panel")?.textContent ?? "";
    await navigate("advanced");
    expect(root.querySelector("#mw-tab-advanced")?.className).toContain("mw-active");
    expect(root.querySelector("#mw-tab-overview")?.className).not.toContain("mw-active");
    expect(root.querySelector("#mw-panel")?.textContent ?? "").not.toBe(before);
  });

  it("某一页 load 抛错时导航照常完成，不会停在旧页面", async () => {
    mockRpc();
    const root = mount();
    const page: PageDef = {
      key: "boomload",
      labelKey: "nav.overview",
      load: async () => {
        throw new Error("load boom");
      },
      render: () => {
        const node = document.createElement("div");
        node.textContent = "load 失败也要有页面";
        return node;
      },
    };
    PAGES.push(page);
    extra.push(page);

    await navigate("boomload");
    expect(root.textContent).toContain("load 失败也要有页面");
    expect(root.querySelector("#mw-tab-boomload")?.className).toContain("mw-active");
  });

  it("某一页 render 抛错时显示错误卡，而不是留白", async () => {
    mockRpc();
    const root = mount();
    const page: PageDef = {
      key: "boomrender",
      labelKey: "nav.overview",
      load: async () => undefined,
      render: () => {
        throw new Error("render boom");
      },
    };
    PAGES.push(page);
    extra.push(page);

    await navigate("boomrender");
    expect(root.textContent).toContain("这一页没能加载");
    expect(root.textContent).toContain("render boom");
  });
});
