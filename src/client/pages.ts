/// <reference lib="dom" />
/**
 * 忆织 MemWeave —— 页面注册与装配（七子页 + tab 懒加载）
 */

import { t } from "../i18n";
import { el, ensureLang, ensureStyles, rpc, setRefresher, state } from "./ui";
import { loadPersona, pagePersona, stashPersonaDraft } from "./persona";
import { pageUpdateSettings, updateControl, stopUpdatePolling } from "./update";
import { loadMemory, pageMemory } from "./memory";
import { loadProfile, pageProfile } from "./profile";
import {
  loadAdvanced,
  loadCandidates,
  loadData,
  loadGovern,
  loadInject,
  loadOverview,
  pageAdvanced,
  pageCandidates,
  pageData,
  pageGovern,
  pageInject,
  pageOverview,
} from "./misc";

export interface PageDef {
  key: string;
  labelKey: string;
  render: () => HTMLElement;
  load: () => Promise<void>;
}

export const PAGES: PageDef[] = [
  { key: "overview", labelKey: "nav.overview", render: pageOverview, load: loadOverview },
  { key: "persona", labelKey: "nav.persona", render: pagePersona, load: loadPersona },
  { key: "memory", labelKey: "nav.memory", render: pageMemory, load: loadMemory },
  { key: "profile", labelKey: "nav.profile", render: pageProfile, load: loadProfile },
  { key: "candidates", labelKey: "nav.candidates", render: pageCandidates, load: loadCandidates },
  { key: "inject", labelKey: "nav.inject", render: pageInject, load: loadInject },
  { key: "govern", labelKey: "nav.govern", render: pageGovern, load: loadGovern },
  { key: "data", labelKey: "nav.data", render: pageData, load: loadData },
  { key: "advanced", labelKey: "nav.advanced", render: pageAdvanced, load: loadAdvanced },
  { key: "updates", labelKey: "nav.updates", render: pageUpdateSettings, load: async () => {} },
];

interface NavItem { key: string; labelKey: string }
const groups = [
  { labelKey: "nav.overview", pages: ["overview"] },
  { labelKey: "nav.persona", pages: ["persona", "profile"] },
  { labelKey: "nav.memory", pages: ["memory", "candidates"] },
  { labelKey: "nav.management", pages: ["govern", "inject"] },
  { labelKey: "nav.settings", pages: ["data", "advanced", "updates"] },
];
const subLabels: Record<string, string> = { persona: "nav.aiPersona", memory: "nav.manageMemory", data: "nav.restore", advanced: "nav.preferences" };

function tabs(items: NavItem[], selected: string, label: string, primary = false): HTMLElement {
  const nav = el("nav", { class: primary ? "mw-nav mw-primary" : "mw-nav mw-secondary", role: "tablist", "aria-label": label });
  const id = (key: string) => (primary && key !== "overview" ? "mw-group-" : "mw-tab-") + key;
  for (const [index, item] of items.entries()) {
    const active = item.key === selected;
    const select = (key: string) => void navigate(key).then(() => rootEl?.querySelector<HTMLElement>("#" + id(key))?.focus());
    nav.appendChild(el("button", {
      type: "button", role: "tab", id: id(item.key),
      class: "mw-tab" + (active ? " mw-active" : ""),
      "aria-selected": String(active), "aria-controls": "mw-panel", tabindex: active ? "0" : "-1",
      text: t(item.labelKey, state.lang),
      onclick: () => { if (!active) select(item.key); },
      onkeydown: (raw: Event) => {
        const key = (raw as KeyboardEvent).key;
        const last = items.length - 1;
        const next = key === "Home" ? 0 : key === "End" ? last : key === "ArrowRight" ? (index + 1) % items.length : key === "ArrowLeft" ? (index + last) % items.length : -1;
        if (next < 0) return;
        raw.preventDefault();
        if (next !== index) select(items[next].key);
      },
    }));
  }
  return nav;
}

let rootEl: HTMLElement | null = null;

export function setRoot(root: HTMLElement | null): void {
  stopUpdatePolling();
  rootEl = root;
}

export function navigate(tab: string, sessionId?: string): Promise<void> {
  if (tab === "inject" && sessionId !== undefined) state.data.traceSession = sessionId;
  state.tab = tab;
  return refresh();
}

export async function refresh(): Promise<void> {
  if (!rootEl) return;
  ensureStyles();
  await ensureLang();
  const status = (await rpc("status/get", {})) as Record<string, unknown>;
  if (status && status.ok !== false) state.status = status;
  const ex = (await rpc("exclusion/check", {})) as { paused?: boolean };
  state.readonly = Boolean((state.status ?? {}).readonly);
  state.paused = Boolean(ex?.paused) || Boolean((state.status as { paused?: boolean } | null)?.paused);
  const page = PAGES.find((p) => p.key === state.tab) ?? PAGES[0];
  // 单页 load 失败不能把整次切换变成「点了没反应」——
  // 记下来交给 render 显示，导航照常完成。
  try {
    await page.load();
  } catch (error) {
    loadError = "[" + page.key + "] " + (error instanceof Error ? error.message : String(error));
    console.error("[memweave] page load failed:", page.key, error);
  }
  render();
}

/** 上一次 load 失败的原因；render 用完即清 */
let loadError: string | null = null;

export function render(): void {
  if (!rootEl) return;
  // 人格页的未保存输入在重绘前收进草稿（切分页 / 切导航 / 后台刷新都不丢）
  stashPersonaDraft();
  rootEl.innerHTML = "";
  rootEl.classList.add("mw-root");
  ensureStyles();

  const page = PAGES.find((p) => p.key === state.tab) ?? PAGES[0];
  const group = groups.find(g => g.pages.includes(page.key));
  const primary = groups.map(g => ({ key: g.pages[0], labelKey: g.labelKey }));
  const update = updateControl();
  rootEl.append(el("div", { class: "mw-navigation-head" }, [
    tabs(primary, group?.pages[0] ?? page.key, t("settings.navigation", state.lang), true), update.status, update.button,
  ]), update.panel);
  if (group && group.pages.length > 1) {
    const items = group.pages.map(key => ({ key, labelKey: subLabels[key] ?? PAGES.find(p => p.key === key)!.labelKey }));
    rootEl.appendChild(tabs(items, page.key, t(group.labelKey, state.lang)));
  } else if (!group) {
    rootEl.appendChild(tabs([page], page.key, t(page.labelKey, state.lang)));
  }

  const bannerText = state.readonly
    ? t("banner.readonly", state.lang)
    : state.paused
      ? t("banner.paused", state.lang)
      : "";
  if (bannerText) rootEl.appendChild(el("div", { class: "mw-banner", role: "alert", text: bannerText }));

  rootEl.appendChild(el("main", {
    class: "mw-main",
    id: "mw-panel",
    role: "tabpanel",
    "aria-labelledby": "mw-tab-" + page.key,
    tabindex: "0",
  }, [renderPageOrError(page)]));
}

/**
 * 渲染分页；失败时显示可读的错误而不是留白。
 * 旧实现里任何一页抛异常都会让整次切换停在半路（导航已切、面板还是旧的）
 * 用户看到的就是「点了没反应」。
 */
function renderPageOrError(page: PageDef): HTMLElement {
  const error = loadError;
  loadError = null;
  const wrap = el("div", {}, []);
  if (error) {
    // load 失败也要让用户看见是哪一步失败，而不是看到一张「正常」但数据不全的页面
    wrap.appendChild(
      el("div", { class: "mw-banner", role: "alert", text: t("page.error.load", state.lang) + " " + error }),
    );
  }
  try {
    wrap.appendChild(page.render());
  } catch (e) {
    console.error("[memweave] page render failed:", page.key, e);
    wrap.appendChild(
      el("div", { class: "mw-card mw-warning" }, [
        el("h3", { text: t("page.error.title", state.lang) }),
        el("p", { class: "mw-small", text: t("page.error.body", state.lang) }),
        el("pre", {
          class: "mw-small",
          style: "white-space:pre-wrap;word-break:break-word;",
          text: "[" + page.key + "] " + (e instanceof Error ? e.message : String(e)) + (error ? "\n" + error : ""),
        }),
      ]),
    );
  }
  return wrap;
}

// 各页模块统一调 ui.refresh → 走这里的装载 + 重绘
setRefresher(refresh);
