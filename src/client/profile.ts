/// <reference lib="dom" />
import { t } from "../i18n";
import { dangerConfirm, el, fmtTime, refresh, report, rpc, state } from "./ui";
import type { ProfileItem, UserProfile } from "../profile/types";

export async function loadProfile(): Promise<void> {
  const [result, settings] = await Promise.all([rpc("profile/get", {}), rpc("settings/get", {})]);
  state.data.profileResult = result;
  state.data.injectToS2 = (settings as { profile?: { injectToS2?: boolean } })?.profile?.injectToS2;
}

const tr = (key: string) => t(key, state.lang);
const copy = (zh: string, en: string) => state.lang === "zh" ? zh : en;

function button(text: string, click: () => void, write = false): HTMLButtonElement {
  return el("button", { type: "button", text, onclick: click, disabled: write && state.readonly ? "disabled" : undefined });
}

function readable(text: string): HTMLElement {
  const body = el("p", { text, class: "mw-portrait-text" });
  if (text.length <= 115 && text.split("\n").length <= 3) return body;
  const short = Array.from(text).slice(0, 110).join("").split("\n").slice(0, 3).join("\n").trimEnd() + "…";
  body.textContent = short;
  const more = copy("展开全文", "Read more");
  const toggle = button(more, () => {
    const expand = toggle.getAttribute("aria-expanded") !== "true";
    body.textContent = expand ? text : short;
    toggle.textContent = expand ? copy("收起", "Show less") : more;
    toggle.setAttribute("aria-expanded", String(expand));
  });
  toggle.className = "mw-portrait-link";
  toggle.setAttribute("aria-expanded", "false");
  return el("div", {}, [body, toggle]);
}

let summaryDraft: string | undefined;

function overview(profile?: UserProfile): HTMLElement {
  const description = profile?.customDescription || (profile?.baseMemoryCount ? profile.summary : "");
  const display = readable(description || tr("profile.summary.empty"));
  const area = el("textarea", { rows: 6, value: description, "aria-label": tr("profile.settings.aiDescription") });
  const edit = button(copy("编辑摘要", "Edit summary"), () => {
    display.hidden = edit.hidden = true;
    editor.hidden = false;
    area.focus();
  }, true);
  area.oninput = () => { summaryDraft = area.value; };
  const cancel = button(tr("common.cancel"), () => {
    summaryDraft = undefined;
    area.value = description;
    editor.hidden = true;
    display.hidden = edit.hidden = false;
    edit.focus();
  });
  const save = button(tr("common.save"), async () => {
    save.disabled = cancel.disabled = true;
    area.readOnly = true;
    try {
      const out = await rpc("profile/updateDescription", { description: area.value.trim() });
      if (report(out, copy("摘要已保存", "Summary saved"))) {
        if (summaryDraft === area.value) summaryDraft = undefined;
        await refresh();
      }
    } finally {
      save.disabled = state.readonly;
      area.readOnly = cancel.disabled = false;
    }
  }, true);
  save.className = "mw-primary";
  const editor = el("div", { class: "mw-col", hidden: "" }, [area, el("div", { class: "mw-row" }, [save, cancel])]);
  if (summaryDraft !== undefined && !state.readonly) {
    area.value = summaryDraft;
    display.hidden = edit.hidden = true;
    editor.hidden = false;
  }
  const basis = profile?.basis;
  const details = basis ? el("details", { class: "mw-small" }, [
    el("summary", { text: copy(`生成依据 · 采用 ${basis.used} / ${basis.scanned} 条记忆`, `Sources · ${basis.used} of ${basis.scanned} memories used`) }),
    el("p", { text: [basis.levels.join(" / "), copy(`敏感 ${basis.excluded.sensitive} · 低置信 ${basis.excluded.lowConfidence} · 过期 ${basis.excluded.expired}`, `Sensitive ${basis.excluded.sensitive} · Low confidence ${basis.excluded.lowConfidence} · Expired ${basis.excluded.expired}`), copy("最低置信度", "Minimum confidence") + ` ${Math.round(basis.thresholds.minConfidence * 100)}%`].join("\n"), class: "mw-portrait-text" }),
  ]) : null;
  return el("section", { class: "mw-portrait-summary mw-col" }, [
    el("div", { class: "mw-row mw-portrait-head" }, [el("h4", { text: copy("画像摘要", "Summary") }), edit]), display, editor, details,
  ]);
}

function profileRow(item: ProfileItem, remove: () => void): HTMLElement {
  const trace = item.trace;
  const evidence = el("div", { class: "mw-portrait-evidence mw-small", hidden: "" }, [
    el("div", { text: `${tr("profile.evidence.ids")}：${item.evidenceIds?.join(", ") || tr("profile.evidence.none")}` }),
    el("div", { text: `${tr("profile.evidence.lastConfirmed")}：${item.lastConfirmedAt ? fmtTime(item.lastConfirmedAt) : tr("profile.evidence.never")}` }),
    trace ? el("div", { text: copy(`来源层 ${trace.level} · 分类规则 ${trace.categoryRule} · 重要度 ${trace.importance} · 访问 ${trace.accessCount} · 记忆置信度 ${trace.memoryConfidence ?? "-"}`, `Layer ${trace.level} · Rule ${trace.categoryRule} · Importance ${trace.importance} · Visits ${trace.accessCount} · Memory confidence ${trace.memoryConfidence ?? "-"}`) }) : null,
  ]);
  const view = button(tr("profile.actions.viewEvidence"), () => {
    evidence.hidden = !evidence.hidden;
    view.textContent = evidence.hidden ? tr("profile.actions.viewEvidence") : copy("收起依据", "Hide evidence");
    view.setAttribute("aria-expanded", String(!evidence.hidden));
  });
  view.setAttribute("aria-expanded", "false");
  const del = button(copy("移除", "Remove"), remove, true);
  del.className = "mw-portrait-remove";
  return el("article", { class: "mw-portrait-row" }, [
    readable(item.content),
    el("div", { class: "mw-row mw-portrait-meta" }, [
      el("span", { text: `${tr(`profile.source.${item.source}`)} · ${copy("置信度", "Confidence")} ${Math.round(item.confidence * 100)}%` }),
      trace?.project ? el("span", { text: `${tr("field.project")} · ${trace.project}` }) : null,
      item.expiresAt ? el("span", { text: `${tr("profile.expiresAt")} ${fmtTime(item.expiresAt).split(" ")[0]}` }) : null,
      el("div", { class: "mw-portrait-actions" }, [view, del]),
    ]), evidence,
  ]);
}

export function pageProfile(): HTMLElement {
  const result = state.data.profileResult as { ok: boolean; profile?: UserProfile; message?: string } | undefined;
  const root = el("div", { class: "mw-portrait mw-col" });
  if (!result?.ok) {
    root.append(el("div", { role: "alert", class: "mw-hint", text: result?.message || tr("common.actionFailed") }), button(copy("重新加载", "Retry"), refresh));
    return root;
  }
  const profile = result.profile;
  const groups = new Map<ProfileItem["category"], ProfileItem[]>();
  for (const item of [profile?.preferences, profile?.communicationStyle, profile?.goals, profile?.boundaries, profile?.relationship].flatMap(items => items ?? [])) {
    const group = groups.get(item.category) ?? [];
    group.push(item);
    groups.set(item.category, group);
  }
  const count = [...groups.values()].reduce((n, g) => n + g.length, 0);
  async function change(method: string, args: Record<string, unknown>, message: string) {
    if (state.readonly || root.hasAttribute("aria-busy")) return;
    if (method === "clearAll" ? !dangerConfirm("CLEAR", message) : !window.confirm(message)) return;
    root.setAttribute("aria-busy", "true");
    try {
      if (report(await rpc("profile/" + method, args))) {
        if (method === 'clearAll') summaryDraft = undefined;
        await refresh();
      }
    } finally { root.removeAttribute("aria-busy"); }
  }
  const regenerate = button(copy("重新生成", "Regenerate"), () => change("regenerate", {}, copy("重新从记忆生成画像？已移除的条目可能再次出现。", "Regenerate from memory? Removed entries may return.")), true);
  root.append(el("header", { class: "mw-row mw-portrait-head" }, [
    el("div", {}, [el("h3", { text: tr("profile.summary.title") }), el("div", { class: "mw-small", text: [copy(`共 ${count} 项`, `${count} items`), profile?.generatedAt ? `${tr("profile.stats.updated")} ${fmtTime(profile.lastUpdatedAt ?? profile.generatedAt)}` : ""].filter(Boolean).join(" · ") })]), regenerate,
  ]));
  const inject = el("input", { type: "checkbox", name: "injectToS2" });
  inject.checked = state.data.injectToS2 === true;
  inject.disabled = state.readonly || typeof state.data.injectToS2 !== "boolean";
  inject.onchange = async () => {
    if (inject.disabled || state.readonly) return;
    const injectToS2 = inject.checked;
    inject.disabled = true;
    try {
      const out = await rpc("settings/update", { patch: { profile: { injectToS2 } } }) as { ok: boolean; persisted: boolean };
      if (!report(out)) return;
      state.data.injectToS2 = injectToS2;
      if (!out.persisted) report({ ok: false, message: copy("已生效，但未保存到磁盘", "Applied but not saved to disk") });
      await refresh();
    } finally {
      inject.checked = state.data.injectToS2 === true;
      inject.disabled = state.readonly;
    }
  };
  root.append(el("label", { class: "mw-row" }, [inject, copy("首轮将画像注入 S2", "Include profile in first-turn S2")]),
    el("div", { class: "mw-small", text: typeof state.data.injectToS2 === "boolean"
      ? copy("关闭后仍会生成画像。手写摘要不会注入。", "Profiles are still generated when off. Custom summaries are never injected.")
      : copy("无法读取注入设置，请刷新重试。", "Could not load injection settings. Refresh to retry.") }));
  root.append(overview(profile));
  if (count) {
    const filters = el("div", { class: "mw-row mw-portrait-filters", role: "group", "aria-label": copy("按类别筛选", "Filter by category") });
    const list = el("div", { class: "mw-portrait-list" });
    const sections = new Map<string, HTMLElement>();
    const filter = (key: string, label: string) => {
      const btn = button(label, () => {
        for (const child of Array.from(filters.children)) child.setAttribute("aria-pressed", String(child === btn));
        for (const [id, section] of sections) section.hidden = !!key && key !== id;
      });
      btn.setAttribute("aria-pressed", String(!key));
      filters.append(btn);
    };
    filter("", copy("全部", "All"));
    for (const [category, items] of groups) {
      const title = tr(`profile.category.${category}`);
      filter(category, `${title} ${items.length}`);
      const section = el("section", {}, [el("h4", { text: title })]);
      for (const item of items) section.append(profileRow(item, () => change("deleteItem", { category, content: item.content, sourceVersion: item.trace?.sourceVersion ?? "" }, copy("从画像中移除此项？不会删除原始记忆。", "Remove this item from the profile? The source memory will be kept."))));
      sections.set(category, section);
      list.append(section);
    }
    root.append(filters, list);
  } else root.append(el("p", { class: "mw-empty", text: copy("暂无画像条目。可以重新生成，或等待新的记忆。", "No profile items yet. Regenerate or wait for new memories.") }));
  if (count || profile?.customDescription) root.append(el("footer", { class: "mw-row mw-portrait-head" }, [
    el("span", { class: "mw-small", text: copy("清空画像不会删除原始记忆。", "Clearing the profile keeps source memories.") }),
    button(copy("清空画像", "Clear profile"), () => change("clearAll", {}, copy("清空当前画像和自定义摘要？原始记忆会保留。", "Clear profile items and the custom summary? Source memories will be kept.")), true),
  ]));
  return root;
}
