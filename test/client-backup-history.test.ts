/** @vitest-environment happy-dom */
import { afterEach, expect, it, vi } from "vitest";
import { navigate, setRoot } from "../src/client/pages";
import { setCtx, setRpcCtx, state } from "../src/client/ui";

async function mount(enabled = false, backupEnabled = true) {
  document.body.innerHTML = '<div id="mw-root"></div>';
  setRoot(document.getElementById("mw-root"));
  setCtx({});
  let paused = false;
  let pending = '/current';
  const invoke = vi.fn(async (method: string, args?: Record<string, unknown>) => {
    if (method === 'data/location') return { ok: true, value: { ok: true, current: '/current', pending, restartRequired: pending !== '/current' } };
    if (method === 'data/relocate') {
      pending = String(args?.dir);
      return { ok: true, value: { ok: true, copied: args?.mode === 'copy', restartRequired: pending !== '/current' } };
    }
    if (method === "data/disableHistory") { enabled = false; paused = true; }
    const value = method === "data/historyStatus" ? { ok: true, enabled, paused }
      : method === "settings/get" ? { backup: { enabled: backupEnabled } }
      : method === "backup/list" ? { ok: true, backups: [
      { id: 8, filename: "plain" }, { id: 9, filename: "locked", encrypted: true }, { path: "legacy" },
    ] } : method === "import/scan" ? { ok: true, personaWillChange: true }
      : method === "import/list" ? { ok: true, items: [{ rollbackId: "sample", rolledBackAt: null }] }
      : method === "import/rollback" ? { ok: true, outcome: "partial", skipped: 1, removed: 2, personaSkipped: true }
      : method === "backup/verify" ? { ok: true, verification: { valid: false, error: "checksum mismatch" } }
      : method === "backup/restore" ? { ok: false, message: "key rejected" }
      : { ok: true, enabled: false, items: [], readonly: false, counts: {} };
    return { ok: true, value };
  });
  setRpcCtx({ remote: { memweave: { invoke } } });
  await navigate("data");
  invoke.mockClear();
  return invoke;
}
afterEach(() => {
  vi.restoreAllMocks();
  setRpcCtx(null);
  setCtx(null);
  setRoot(null);
  state.data = {};
  state.status = null;
});

it('复制须确认，刷新仍提示真实写入位置并可取消', async () => {
  const invoke = await mount();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const input = document.querySelector<HTMLInputElement>('.mw-manual input')!;
  input.value = '/snapshot';
  const submit = input.closest('.mw-item-card')!.querySelector<HTMLButtonElement>('button.mw-primary')!;
  submit.click();
  expect(confirm.mock.calls[0][0]).toContain('不会同步');
  expect(invoke).not.toHaveBeenCalled();
  submit.click();
  expect(invoke).toHaveBeenCalledWith('data/relocate', { current: '/current', dir: '/snapshot', mode: 'copy', confirm: 'NO_SYNC' }, 'human');
  const alert = () => document.querySelector('.mw-item-card [role="alert"]');
  await vi.waitFor(() => expect(alert()?.textContent).toContain('/current'));
  await navigate('data');
  expect(alert()?.textContent).toContain('不会同步');
  (alert()!.nextElementSibling as HTMLButtonElement).click();
  await vi.waitFor(() => expect(alert()).toBeNull());
});

it("禁用备份时说明原因并禁止两种创建入口", async () => {
  const invoke = await mount(false, false);
  expect(document.body.textContent).toContain("backup.enabled");
  for (const label of ["立即备份", "创建加密备份"]) {
    const button = Array.from(document.querySelectorAll("button")).find(b => b.textContent === label)!;
    expect(button.disabled).toBe(true);
    button.click();
  }
  expect(invoke).not.toHaveBeenCalled();
});

it("只发送编号；密钥空缺、取消均不调用，错误可见且清空输入", async () => {
  const invoke = await mount();
  const [plain, locked, legacy] = Array.from(document.querySelectorAll<HTMLButtonElement>(".mw-data-panel .mw-item button:first-of-type"));
  const key = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValue("RESTORE");
  expect(legacy.disabled).toBe(true);
  locked.click();
  expect(prompt).not.toHaveBeenCalled();
  key.value = "cancel";
  locked.click();
  expect(key.value).toBe("");
  expect(invoke).not.toHaveBeenCalled();
  key.value = " test ";
  locked.click();
  expect(invoke).toHaveBeenLastCalledWith("backup/restore", { backupId: 9, decryptionKey: " test " }, "human");
  expect(key.value).toBe("");
  await vi.waitFor(() => expect(document.body.textContent).toContain("key rejected"));
  plain.click();
  expect(invoke).toHaveBeenLastCalledWith("backup/restore", { backupId: 8 }, "human");
});

it("预检与确认提示人格修改，部分回滚提示跳过人格", async () => {
  const invoke = await mount();
  const input = document.querySelector<HTMLInputElement>('.mw-data-panel input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [{ text: async () => '{"persona":{"userName":"sample"}}' }] });
  input.dispatchEvent(new Event("change"));
  await vi.waitFor(() => expect(document.querySelector(".mw-scan")?.textContent).toContain("修改当前人格"));
  const prompt = vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValue("ROLLBACK");
  document.querySelector<HTMLButtonElement>(".mw-scan + .mw-row button.mw-primary")!.click();
  expect(prompt.mock.calls[0][0]).toContain("修改当前人格");
  expect(invoke.mock.calls.map(([id]) => id)).not.toContain("import/run");
  document.querySelector<HTMLButtonElement>(".mw-rollback button")!.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("人格已跳过"));
  expect(document.body.textContent).toContain("部分回滚");
});

it("校验读取内层结果，删除需确认且仅提交编号", async () => {
  const invoke = await mount();
  const [, verify, remove] = Array.from(document.querySelectorAll<HTMLButtonElement>(".mw-data-panel .mw-item button"));
  verify.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain("checksum mismatch"));
  expect(invoke).toHaveBeenCalledWith("backup/verify", { backupId: 8 }, "human");
  vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValue("DELETE");
  remove.click();
  expect(invoke).toHaveBeenCalledTimes(1);
  remove.click();
  await vi.waitFor(() => expect(remove.disabled).toBe(false));
  expect(invoke).toHaveBeenCalledWith("backup/delete", { backupId: 8 }, "human");
});

it("加密创建不降级，取消与提交都立即清空密钥", async () => {
  const invoke = await mount();
  const key = document.querySelector<HTMLInputElement>('input[aria-label="加密密钥"]')!;
  const create = key.parentElement!.querySelector("button")!;
  vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValue("BACKUP");
  create.click();
  key.value = "cancel";
  create.click();
  expect(invoke).not.toHaveBeenCalled();
  expect(key.value).toBe("");
  key.value = " test secret ";
  create.click();
  expect(key.value).toBe("");
  await vi.waitFor(() => expect(create.disabled).toBe(false));
  expect(invoke).toHaveBeenCalledWith("backup/create", { label: "ui", encrypt: true, encryptionKey: " test secret " }, "human");
  expect(JSON.stringify(state.data)).not.toContain("test secret");
});

it("停用需要人工确认，停用后仍可导出且说明新基线和缺口", async () => {
  const invoke = await mount(true);
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)!;
  vi.spyOn(window, 'prompt').mockReturnValueOnce(null).mockReturnValue('DISABLE_HISTORY');
  button('停止记录历史版本').click();
  expect(invoke).not.toHaveBeenCalled();
  button('停止记录历史版本').click();
  expect(invoke).toHaveBeenCalledWith('data/disableHistory', { confirm: 'DISABLE_HISTORY' }, 'human');
  await vi.waitFor(() => expect(button('重新启用历史版本')).toBeDefined());
  expect(button('导出历史版本').disabled).toBe(false);
  expect(document.body.textContent).toContain('新基线');
  expect(document.body.textContent).toContain('缺口不会补录');
});

it("未启用时先提示，取消不迁移，确认启用不自动导出", async () => {
  const invoke = await mount();
  expect(document.body.textContent).toContain("历史版本未启用");
  const buttons = Array.from(document.querySelectorAll("button"));
  expect(buttons.find(b => b.textContent === "导出历史版本")?.disabled).toBe(true);
  const enable = buttons.find(b => b.textContent === "启用历史版本")!;
  vi.spyOn(window, "prompt").mockReturnValueOnce(null).mockReturnValue("ENABLE_HISTORY");
  enable.click();
  expect(invoke).not.toHaveBeenCalled();
  enable.click();
  await vi.waitFor(() => expect(enable.disabled).toBe(false));
  expect(invoke).toHaveBeenCalledWith("data/enableHistory", { confirm: "ENABLE_HISTORY" }, "human");
  expect(invoke.mock.calls.map(([id]) => id)).not.toContain("data/exportHistory");
});
