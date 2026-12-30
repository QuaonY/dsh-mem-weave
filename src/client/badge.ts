/// <reference lib="dom" />
import { t } from "../i18n";
import { type AnyCtx, el, ensureStyles, rpc, setCtx, state } from "./ui";
import { navigate } from "./pages";

let dispose: (() => void) | undefined;

function go(ctx: AnyCtx, tab: string, sessionId: string): void {
  void navigate(tab, sessionId);
  for (const key of ["openTab", "openSettings"]) {
    try {
      const open = ctx[key];
      if (typeof open !== "function") continue;
      void Promise.resolve(open.call(ctx, tab)).catch(() => undefined);
      break;
    } catch { /* 受保护的 ctx 可能只声明了另一个入口 */ }
  }
  window.dispatchEvent(new CustomEvent("memweave:navigate", { detail: { tab, sessionId } }));
}

export function badgeSession(source: Record<string, unknown>): string {
  for (const key of ["sessionId", "session", "conversationId", "conversation"]) {
    try {
      const value = source[key];
      const id = typeof value === "object" ? (value as { id?: unknown } | null)?.id : value;
      if (typeof id === "string" && id.trim()) return id.trim();
      if (typeof id === "number" && Number.isFinite(id)) return String(id);
    } catch { /* 未声明 */ }
  }
  return "";
}

interface Activity { ok: boolean; revision: number; running: boolean; recent: boolean; failed: boolean; outcome: "checked" | "pending" | "done" }
interface Counts { ok: boolean; conflictsOpen: number; candidatesPending: number; undo: number; chars?: number; turn?: number; injectionTurn?: number; injectionAt?: number; recentWriteItems?: number; items?: number; injectMs?: number; recallMs?: number; injected?: boolean }

function memoryStats(toggle: HTMLButtonElement, sid: string, refresh: () => void, open: (tab: string) => void) {
  const tr = (zh: string, en: string) => state.lang === 'zh' ? zh : en;
  const title = tr('会话记忆统计', 'Session memory');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'mw-session-stats');
  toggle.setAttribute('aria-label', title);
  toggle.append(el('span', { class: 'mw-stats-label', text: tr('记忆', 'Memory') }));
  const shortcuts = el('footer', {}, [['inject', tr('注入与预算','Injection')], ['candidates', tr('候选与冲突','Candidates')], ['govern', tr('治理与撤销','Undo')]].map(([tab, text]) =>
    el('button', { type: 'button', text, 'data-tab': tab, onclick: () => { close(); open(tab); } })));
  const panel = el('div', { id: 'mw-session-stats', role: 'region', 'aria-label': title });
  const details = el('section', {});
  panel.append(details, shortcuts);
  let last: Counts | undefined;
  function place() {
    if (!panel.isConnected) return;
    const b = toggle.getBoundingClientRect();
    const h = panel.offsetHeight;
    panel.style.left = Math.max(8, Math.min(b.right - panel.offsetWidth, window.innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.style.top = Math.max(8, b.top >= h + 14 ? b.top - h - 6 : Math.min(b.bottom + 6, window.innerHeight - h - 8)) + 'px';
  }
  function render(data?: Counts) {
    last = data;
    if (!panel.isConnected) return;
    const row = (label: string, value: string) => el('div', {}, [el('span', { text: label }), el('strong', { text: value })]);
    const ms = (n?: number) => n == null ? '–' : `${+n.toFixed(1)} ms`;
    details.replaceChildren(row(title, sid && data?.turn != null ? tr(`第 ${data.turn} 轮`, `Turn ${data.turn}`) : ''));
    if (!data) details.append(tr('读取中…', 'Loading…'));
    else if (!data.ok) details.append(tr('暂时无法读取统计', 'Statistics unavailable'));
    else {
      if (!sid) details.append(tr('未获取到当前会话', 'No session selected'));
      else if (data.injected === false) details.append(tr('本轮未注入记忆', 'No injection this turn'));
      else if (data.chars == null) details.append(tr('本会话暂无注入记录', 'No injection recorded yet'));
      else {
        const previous = data.injectionTurn != null && data.injectionTurn !== data.turn;
        details.append(row(previous ? tr(`第 ${data.injectionTurn} 轮注入`, `Injection · turn ${data.injectionTurn}`) : tr('最近注入', 'Latest injection'), tr(`${data.items ?? '–'} 条 · ${data.chars.toLocaleString()} 字`, `${data.items ?? '–'} items · ${data.chars.toLocaleString()} chars`)), row(tr('检索耗时', 'Retrieval'), ms(data.recallMs)), row(tr('装配耗时', 'Assembly'), ms(data.injectMs)));
      }
      if (sid && data.injectionAt && data.injected !== false) {
        details.append(row(tr('最近注入时间', 'Last injection'), new Date(data.injectionAt).toLocaleTimeString(tr('zh-CN', 'en-US'), { hour12: false })));
      }
      if (sid && data.recentWriteItems != null) {
        details.append(row(tr('会话近期写入（最多 20 条）', 'Recent writes (up to 20)'), `${data.recentWriteItems}`));
      }
      details.append(row(tr('全库', 'Library'), tr(`冲突 ${data.conflictsOpen} · 候选 ${data.candidatesPending} · 可撤销 ${data.undo}`, `${data.conflictsOpen} conflicts · ${data.candidatesPending} pending · ${data.undo} undo`)));
    }
    place();
  }
  function close() {
    panel.remove();
    toggle.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
  }
  function outside(e: Event) { if (!panel.contains(e.target as Node) && !toggle.contains(e.target as Node)) close(); }
  function escape(e: KeyboardEvent) { if (e.key === 'Escape') { close(); toggle.focus(); } }
  toggle.onclick = () => {
    if (panel.isConnected) return close();
    toggle.setAttribute('aria-expanded', 'true');
    document.body.append(panel);
    render(last);
    refresh();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
  };
  return { render, close };
}

export function mountBadge(ctx: AnyCtx, host?: HTMLElement, slotSession = ""): void {
  const readSessionId = () => slotSession || badgeSession(ctx);
  const sid = readSessionId();
  unmountBadge();
  setCtx(ctx);
  ensureStyles();
  const status = el("span", { class: "mw-organize", role: "status", "aria-live": "polite", "aria-atomic": "true" });
  const root = el('div', { id: 'memweave-badge' });
  const toggle = el('button', { type: 'button', class: 'mw-stats-toggle' }, [status]);
  root.append(toggle);
  const counter = (key: string) => {
    const button = el('span', {});
    toggle.append(button);
    return (value?: number) => {
      button.hidden = key === "turn" && value == null;
      button.dataset.count = value ? key : "zero";
      button.textContent = `${t("badge." + key, state.lang)} ${value ?? "–"}` + (key === "turn" ? (state.lang === "zh" ? " 字" : " chars") : "");
    };
  };
  const conflicts = counter('conflict');
  const candidates = counter('candidate');
  const undo = counter('undo');
  const chars = counter('turn');
  (host ?? fallbackHost(ctx)).append(root);
  let stopped = false;
  let revision: number | undefined;
  let watchTimer: number | undefined;
  let hideTimer: number | undefined;
  let sequence = 0;
  async function refreshCounts() {
    const seq = ++sequence;
    const result = await rpc("badge/counts", { sessionId: sid }) as Counts;
    if (stopped || seq !== sequence || sid !== readSessionId()) return;
    conflicts(result?.ok ? result.conflictsOpen : undefined);
    candidates(result?.ok ? result.candidatesPending : undefined);
    undo(result?.ok ? result.undo : undefined);
    stats.render(result);
    const current = result?.injectionTurn == null || result.injectionTurn === result.turn;
    chars(result?.ok && sid && current && result.injected !== false ? result.chars : undefined);
  }
  let settleTimer: number | undefined;
  let spinningUntil = 0;
  async function watch() {
    const result = await rpc("badge/activity", { sessionId: sid, ...(revision == null ? {} : { revision }) }) as Activity;
    if (stopped || sid !== readSessionId()) return;
    const valid = result?.ok && typeof result.revision === "number";
    if (!valid || revision !== result.revision) {
      window.clearTimeout(hideTimer);
      window.clearTimeout(settleTimer);
      const zh = state.lang === "zh";
      const finished = valid && result.recent && !result.running;
      if (valid && (result.running || (finished && revision != null))) {
        if (status.dataset.state !== "busy") spinningUntil = performance.now() + 720;
        status.dataset.state = "busy";
        status.textContent = zh ? "正在整理记忆" : "Organizing memories";
      } else if (!finished) {
        status.dataset.state = "idle";
        status.textContent = "";
      }
      if (finished) {
        settleTimer = window.setTimeout(() => {
          status.dataset.state = result.failed ? "failed" : result.outcome === "pending" ? "pending" : "done";
          status.textContent = result.failed ? (zh ? "整理失败" : "Failed")
            : result.outcome === "pending" ? (zh ? "待确认" : "Needs review")
            : result.outcome === "checked" ? (zh ? "已检查" : "Checked") : (zh ? "已整理" : "Organized");
          hideTimer = window.setTimeout(() => { status.textContent = ""; }, 2400);
        }, Math.max(0, spinningUntil - performance.now()));
      }
      if (valid && !result.running && revision != null) void refreshCounts();
      revision = valid ? result.revision : undefined;
    }
    watchTimer = window.setTimeout(watch, valid ? 50 : 3000);
  }
  const stats = memoryStats(toggle, sid, () => void refreshCounts(), tab => go(ctx, tab, sid));
  chars();
  void refreshCounts();
  void watch();
  const sessionTimer = slotSession ? undefined : window.setInterval(() => {
    if (readSessionId() !== sid) mountBadge(ctx, host);
  }, 300);
  const timer = window.setInterval(refreshCounts, 5000);
  dispose = () => {
    stats.close();
    window.clearInterval(sessionTimer);
    stopped = true;
    window.clearTimeout(settleTimer);
    window.clearTimeout(watchTimer);
    window.clearTimeout(hideTimer);
    window.clearInterval(timer);
    root.remove();
  };
}

function fallbackHost(ctx: AnyCtx): HTMLElement {
  try {
    const c = (ctx as { container?: HTMLElement }).container ?? (ctx as { element?: HTMLElement }).element;
    if (c) return c;
  } catch { /* protected host */ }
  return document.body;
}

export function unmountBadge(): void {
  dispose?.();
  dispose = undefined;
}
