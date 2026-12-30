import { Window } from "happy-dom";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pageCandidates, pageGovern } from "../src/client/misc";
import { readSettings } from "../src/host/location";
import { loadPersona, pagePersona, resetPersonaDraft, stashPersonaDraft } from "../src/client/persona";
import { loadMemory, openMemoryDrawer, pageMemory } from "../src/client/memory";
import { loadProfile, pageProfile } from "../src/client/profile";
import { setRpcCtx, state } from "../src/client/ui";
import { invokeRpc } from "../src/host/rpc";
import { defaultConfig, WeaveService } from "../src/host/service";
import { openWeaveDb } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import { t } from "../src/i18n";

let dir: string;
let service: WeaveService;
const invoke = vi.fn(async (id: string, args: Record<string, unknown>, actor: string) => ({
  ok: true, value: await invokeRpc(service, id, args, actor),
}));
let env: ReturnType<typeof openWeaveDb>;
beforeEach(() => {
  const dom = new Window();
  vi.stubGlobal("window", dom);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("Event", dom.Event);
  dir = mkdtempSync(join(tmpdir(), "mw-client-review-"));
  env = openWeaveDb(dir);
  ensureSchema(env);
  service = new WeaveService(env, defaultConfig(dir));
  state.lang = "en";
  state.readonly = false;
  state.data = {};
  setRpcCtx({ remote: { memweave: { invoke } } });
});
afterEach(() => {
  setRpcCtx(null);
  resetPersonaDraft();
  vi.restoreAllMocks();
  invoke.mockClear();
  vi.unstubAllGlobals();
  env.db.close();
  rmSync(dir, { recursive: true, force: true });
});
function button(root: HTMLElement, label: string) {
  const match = Array.from(root.querySelectorAll("button")).find(b => b.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}
function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

it("契约不可合并，普通候选可合并，多方冲突显示末尾差异", () => {
  state.lang = "zh";
  state.data.candidates = [{ id: "p", level: "persona", reason: "contract-promotion" }, { id: "f", level: "fact" }];
  const contenders = [1, 2, 3].map(id => ({ id, content: "长".repeat(500) + id }));
  state.data.conflicts = [{ id: "c", contenders }];
  const root = pageCandidates();
  const merge = t("candidates.merge", "zh");
  expect(button(root.querySelector<HTMLElement>('[data-id=p]')!, merge).disabled).toBe(true);
  expect(button(root.querySelector<HTMLElement>('[data-id=f]')!, merge).disabled).toBe(false);
  for (const { content } of contenders) expect(root.textContent).toContain(content);
});

it("撤销可翻到第 51 条并按正确 ID 操作，翻回后仍受只读限制", async () => {
  state.data.undo = Array.from({ length: 51 }, (_, i) => ({ id: `u${i}`, target: `target-${i}` }));
  const root = pageGovern();
  expect(root.textContent).not.toContain("target-50");
  button(root, "Next").click();
  expect(root.textContent).toContain("target-50");
  button(root, t("govern.undo", "en")).click();
  expect(invoke).toHaveBeenCalledWith("undo/run", { id: "u50" }, "human");
  state.readonly = true;
  button(root, "Previous").click();
  expect(button(root, t("govern.undo", "en")).disabled).toBe(true);
});

it("读取不刷新画像时间，编辑摘要和移除条目才更新时间", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const content = "我喜欢函数式编程";
  await service.remember({ level: "user", content }, "human");
  const check = async (time: number) => {
    await loadProfile();
    expect(state.data.profileResult).toMatchObject({ profile: { generatedAt: time, lastUpdatedAt: time, basis: { generatedAt: time } } });
  };
  clock.mockReturnValue(now + 1000);
  await check(now);
  await invokeRpc(service, "profile/updateDescription", { description: "summary" });
  clock.mockReturnValue(now + 2000);
  await check(now + 1000);
  await invokeRpc(service, "profile/deleteItem", { category: "preference", content });
  clock.mockReturnValue(now + 3000);
  await check(now + 2000);
});

it("画像注入开关独立持久化且即时改变真实首轮 S2", async () => {
  await service.remember({ level: "user", content: "我喜欢函数式编程" }, "human");
  for (const injectToS2 of [false, true]) {
    await loadProfile();
    const toggle = pageProfile().querySelector<HTMLInputElement>("[name=injectToS2]")!;
    expect(toggle.checked).toBe(!injectToS2);
    document.body.append(toggle);
    toggle.click();
    await vi.waitFor(() => expect(state.data.injectToS2).toBe(injectToS2));
    expect(readSettings(dir)).toMatchObject({ profile: { enabled: true, injectToS2 } });
    await loadProfile();
    expect(pageProfile().querySelectorAll("article")).toHaveLength(1);
    expect(pageProfile().querySelector<HTMLInputElement>("[name=injectToS2]")!.checked).toBe(injectToS2);
    const turn = service.renderTurn({ sessionId: `profile-${injectToS2}`, first: true, baseline: new Map() });
    expect(turn.s2.includes("我对你的理解")).toBe(injectToS2);
  }
  state.readonly = true;
  expect(pageProfile().querySelector<HTMLInputElement>("[name=injectToS2]")!.disabled).toBe(true);
});

it("旧配置禁用会话时不提供保存，启用后持久化并即时恢复覆盖", async () => {
  service.setSessionPersona("legacy", { stance: "local stance" });
  await invokeRpc(service, "settings/update", { patch: { multiPersona: { enabled: false } } });
  expect(service.getPersonaForSession("legacy").stance).not.toBe("local stance");
  await loadPersona();
  state.readonly = true;
  expect(button(pagePersona(), "Enable session overrides").disabled).toBe(true);
  state.readonly = false;
  const panel = pagePersona().querySelector("details")!;
  expect(panel.textContent).not.toContain("Save overrides");
  button(panel, "Enable session overrides").click();
  await vi.waitFor(() => expect(state.data.sessionEnabled).toBe(true));
  expect(readSettings(dir)).toMatchObject({ multiPersona: { enabled: true } });
  expect(service.getPersonaForSession("legacy").stance).toBe("local stance");
  await loadPersona();
  expect(button(pagePersona(), "View overrides")).toBeDefined();
  window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const disable = button(pagePersona(), 'Disable session overrides');
  disable.click();
  expect(state.data.sessionEnabled).toBe(true);
  disable.click();
  await vi.waitFor(() => expect(state.data.sessionEnabled).toBe(false));
  expect(readSettings(dir)).toMatchObject({ multiPersona: { enabled: false } });
  expect(service.getPersonaForSession('legacy').stance).not.toBe('local stance');
  button(pagePersona(), 'Enable session overrides').click();
  await vi.waitFor(() => expect(service.getPersonaForSession('legacy').stance).toBe('local stance'));
});

it('版本比较只读已保存内容，预览告警遵守配置', async () => {
  service.config.budget.totalWarnChars = 100;
  await loadPersona();
  state.data.persona = {version: 2, config: {character: 'saved-character'}};
  state.data.history = [{version:1,config:{character:'earlier'}}];
  state.data.preview = {segments:[{chars:500}]};
  const root = pagePersona();
  expect(Array.from(root.querySelectorAll('.mw-warn')).some(n => n.textContent?.includes('500'))).toBe(true);
  const field = Array.from(root.querySelectorAll('textarea')).find(n => n.value === 'saved-character')!;
  type(field, 'unsaved-character');
  button(root, t('persona.versions','en')).click();
  const versions = pagePersona();
  button(versions, t('persona.diff','en')).click();
  expect(versions.textContent).toContain('Saved v2');
  expect(versions.textContent).toContain('saved-character');
  expect(versions.textContent).not.toContain('unsaved-character');
});

it("空库可直接填写摘要，重绘保留草稿，保存后可读回", async () => {
  await loadProfile();
  const root = pageProfile();
  button(root, "Edit summary").click();
  const area = root.querySelector("textarea")!;
  expect(area.value).toBe("");
  type(area, "first summary");
  const again = pageProfile();
  expect(again.querySelector("textarea")!.value).toBe("first summary");
  button(again, t("common.save", "en")).click();
  await vi.waitFor(async () => {
    await loadProfile();
    expect(pageProfile().querySelector(".mw-portrait-text")?.textContent).toBe("first summary");
  });
  const saved = pageProfile();
  button(saved, 'Edit summary').click();
  type(saved.querySelector('textarea')!, 'discard this draft');
  window.prompt = () => 'CLEAR';
  button(saved, 'Clear profile').click();
  await vi.waitFor(async () => {
    await loadProfile();
    expect(pageProfile().querySelector('textarea')!.value).toBe('');
  });
});

it("同文同类跨项目只排除点击的来源，拒绝歧义和过期请求", async () => {
  const content = "我喜欢用表格记录进度";
  for (const project of ["Atlas", "Nova"]) {
    await service.remember({ level: "project", content, project }, "human");
  }
  const args = { category: "preference", content };
  expect(await invokeRpc(service, "profile/deleteItem", args)).toMatchObject({ ok: false });
  await loadProfile();
  const rows = Array.from(pageProfile().querySelectorAll("article"));
  expect(rows).toHaveLength(2);
  window.confirm = () => true;
  button(rows.find(r => r.textContent?.includes("Atlas"))!, "Remove").click();
  const payload = invoke.mock.calls.find(([id]) => id === "profile/deleteItem")![1];
  expect(payload.sourceVersion).toBeTruthy();
  await vi.waitFor(async () => {
    await loadProfile();
    expect(pageProfile().querySelectorAll("article")).toHaveLength(1);
  });
  expect(pageProfile().textContent).toContain("Nova");
  expect(await invokeRpc(service, "profile/deleteItem", payload)).toMatchObject({ ok: false });
  expect(service.listMemory({ level: "project", status: "active" })).toHaveLength(2);
});

it("到期边界管理与注入同时回退，UI 不回填过期值", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  service.setSessionPersona("ttl", { stance: "old stance" });
  const expiry = now + service.config.multiPersona!.defaultTTL * 1000;
  clock.mockReturnValue(expiry - 1);
  expect(service.getPersonaForSession("ttl").stance).toBe("old stance");
  expect(service.getSessionPersona("ttl")?.overrides.stance).toBe("old stance");
  clock.mockReturnValue(expiry);
  expect(service.getPersonaForSession("ttl")).toEqual(service.persona().config);
  expect(service.getSessionPersona("ttl")).toBeNull();
  const panel = pagePersona().querySelector("details")!;
  type(panel.querySelector("input")!, "ttl");
  button(panel, "View overrides").click();
  await vi.waitFor(() => expect(panel.textContent).toContain("Overrides expired"));
  expect(panel.querySelector<HTMLTextAreaElement>("[name=stance]")!.value).toBe("");
  expect(button(panel, "Clear overrides").disabled).toBe(true);
});

it("敏感管理默认遮蔽，查看和标记需确认，拒绝只读和非人类写入", async () => {
  const content = "private sample text";
  const { id } = await service.remember({ level: "fact", content }, "human");
  openMemoryDrawer(id!);
  await loadMemory();
  const mark = button(pageMemory(), "Mark sensitive");
  window.confirm = () => false;
  mark.click();
  expect(service.getSensitiveMemories()).toHaveLength(0);
  window.confirm = () => true;
  mark.click();
  await vi.waitFor(() => expect(service.getSensitiveMemories()).toHaveLength(1));
  await service.remember({ level: "fact", content: "public sample text" }, "human");
  env.db.prepare("UPDATE fact SET updated_at=1 WHERE id=?").run(id!);
  const masked = await invokeRpc(service, "privacy/getSensitiveMemories", { limit: 1 });
  expect(masked).toMatchObject({ memories: [{ id }] });
  expect(JSON.stringify(masked)).not.toContain(content);
  expect(await invokeRpc(service, "privacy/markSensitive", { level: "fact", id, sensitive: false }, "agent")).toMatchObject({ ok: false });
  openMemoryDrawer(id!);
  await loadMemory();
  const root = pageMemory();
  const panel = root.querySelector("details")!;
  panel.open = true;
  panel.dispatchEvent(new Event("toggle"));
  await vi.waitFor(() => expect(panel.textContent).toContain(id));
  expect(root.outerHTML).not.toContain(content);
  window.confirm = () => false;
  button(panel, "Show text").click();
  expect(root.textContent).not.toContain(content);
  window.confirm = () => true;
  button(panel, "Show text").click();
  await vi.waitFor(() => expect(panel.textContent).toContain(content));
  button(panel, "Hide text").click();
  expect(root.outerHTML).not.toContain(content);
  state.readonly = true;
  button(panel, "Unmark sensitive").click();
  expect(service.getSensitiveMemories()).toHaveLength(1);
  state.readonly = false;
  button(panel, "Unmark sensitive").click();
  await vi.waitFor(() => expect(service.getSensitiveMemories()).toHaveLength(0));
});

it("会话覆盖查询、修改和清除不影响七个全局子页和草稿", async () => {
  service.setSessionPersona("s1", { stance: "initial", tone: "quiet" });
  const root = pagePersona();
  expect(root.querySelectorAll('[role=tab]')).toHaveLength(7);
  const global = root.querySelector<HTMLTextAreaElement>(".mw-persona-editor textarea")!;
  type(global, "global draft");
  const panel = root.querySelector("details")!;
  type(panel.querySelector("input")!, "s1");
  button(panel, "View overrides").click();
  const stance = panel.querySelector<HTMLTextAreaElement>('[name=stance]')!;
  await vi.waitFor(() => expect(stance.value).toBe("initial"));
  type(stance, "changed");
  stashPersonaDraft();
  const again = pagePersona();
  expect(again.querySelector<HTMLTextAreaElement>(".mw-persona-editor textarea")!.value).toBe("global draft");
  expect(again.querySelector<HTMLTextAreaElement>('[name=stance]')!.value).toBe("changed");
  button(again, "Save overrides").click();
  await vi.waitFor(() => expect(button(again, "Clear overrides").disabled).toBe(false));
  expect(service.getSessionPersona("s1")?.overrides).toEqual({ stance: "changed", tone: "quiet" });
  window.confirm = () => true;
  button(again, "Clear overrides").click();
  await vi.waitFor(() => expect(again.textContent).toContain("No overrides"));
  expect(service.getSessionPersona("s1")).toBeNull();
  expect(again.querySelector<HTMLTextAreaElement>(".mw-persona-editor textarea")!.value).toBe("global draft");
  expect(invoke.mock.calls.some(([id]) => id === "persona/update")).toBe(false);
});
