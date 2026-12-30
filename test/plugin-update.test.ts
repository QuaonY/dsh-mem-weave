import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkUpdates, installUpdate, installedProfile, updatesFor } from '../src/host/update';
import { invokeRpc } from '../src/host/rpc';
import type { WeaveService } from '../src/host/service';

const bytes = 'mock archive';
const digest = createHash('sha256').update(bytes).digest('hex');
function release(v: string, cnb = false) {
  const name = `dsh-mem-weave-${v}.tgz`;
  const base = cnb ? 'https://cnb.cool/QuaonY/dsh-mem-weave/-' : 'https://github.com/QuaonY/dsh-mem-weave';
  return { tag_name: `v${v}`, assets: [{ name, size: bytes.length, browser_download_url: `${base}/releases/download/v${v}/${name}`,
    ...(cnb ? { hash_value: digest } : { digest: 'sha256:' + digest }) }] };
}
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
});

function fixture(install = vi.fn(async (_profile: string, _file: string) => {})) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mw-update-rpc-'));
  vi.stubEnv('DSH_HOME', dataDir);
  vi.stubEnv('DSH_PROFILE', 'desktop');
  const svc = { env: { dataDir, readonly: false } } as WeaveService;
  const updater = updatesFor(svc, install);
  cleanup.push(() => { updater.dispose(); rmSync(dataDir, { recursive: true, force: true }); });
  const rpc = (method: string, args = {}) => invokeRpc(svc, `update/${method}`, args) as Promise<ReturnType<typeof updater.status>>;
  async function offer() {
    await rpc('settings', { source: 'GitHub', auto: false });
    const { updates } = await rpc('check');
    expect(updates[0]).toEqual({ id: expect.any(String), tag: 'v5.0.0', version: '5.0.0', source: 'GitHub', size: bytes.length, url: release('5.0.0').assets[0].browser_download_url });
    return { id: updates[0].id, profile: 'desktop', confirm: '5.0.0' };
  }
  return { svc, updater, install, rpc, offer };
}

it('guards all update RPCs and persists independent preferences without starting a download', async () => {
  const { svc, rpc, install } = fixture();
  const fetch = vi.fn(async (_url: string) => Response.json([release('5.0.0', true)]));
  vi.stubGlobal('fetch', fetch);
  for (const method of ['check', 'status', 'settings', 'install', 'cancel']) {
    expect(await invokeRpc(svc, `update/${method}`, {}, 'agent')).toMatchObject({ code: 'E_PERM' });
  }
  expect(await rpc('status')).toMatchObject({ ok: true, source: 'auto', auto: true, phase: 'idle', lastChecked: 0, received: 0, total: 0, failed: [], updates: [] });
  expect(await rpc('settings', { source: 'other', auto: false })).toMatchObject({ ok: false, code: 'E_VALID', auto: true });
  await rpc('settings', { source: 'CNB', auto: false });
  const restored = updatesFor({ env: svc.env }, install);
  expect(restored.status()).toMatchObject({ source: 'CNB', auto: false });
  restored.start(); restored.dispose();
  expect(fetch).not.toHaveBeenCalled();
  expect(await rpc('check')).toMatchObject({ phase: 'available', updates: [{ source: 'CNB' }] });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://cnb.cool/QuaonY/dsh-mem-weave/-/releases']);
  expect(install).not.toHaveBeenCalled();
});

it('checks at startup and every 12 hours, respects disable and dispose, never installs', async () => {
  vi.useFakeTimers();
  const { updater, rpc, install } = fixture();
  const fetch = vi.fn(async () => Response.json([release('5.0.0')]));
  vi.stubGlobal('fetch', fetch);
  updater.start(); updater.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
  const first = (await rpc('status')).updates[0];
  expect(first.source).toBe('GitHub');
  const interval = 12 * 3600000;
  await vi.advanceTimersByTimeAsync(interval);
  expect((await rpc('status')).updates[0].id).toBe(first.id);
  expect(fetch).toHaveBeenCalledTimes(4);
  await rpc('settings', { source: 'auto', auto: false });
  await vi.advanceTimersByTimeAsync(interval);
  await rpc('settings', { source: 'auto', auto: true });
  updater.dispose();
  await vi.advanceTimersByTimeAsync(interval);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(install).not.toHaveBeenCalled();
});

it('reports streamed progress, aborts the pending read and cannot install after cancellation', async () => {
  const { updater, rpc, install, offer } = fixture();
  const cancel = vi.fn();
  let signal: AbortSignal | undefined;
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (!url.includes('/download/')) return Response.json([release('5.0.0')]);
    signal = options.signal!;
    return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('mock')); }, cancel }));
  });
  const args = await offer();
  expect(await rpc('install', args)).toMatchObject({ ok: true, phase: 'downloading', total: bytes.length });
  await vi.waitFor(async () => expect((await rpc('status')).received).toBe(4));
  expect(await rpc('install', args)).toMatchObject({ code: 'E_BUSY' });
  expect(await rpc('cancel')).toMatchObject({ phase: 'cancelled' });
  await updater.completion;
  expect(signal?.aborted).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(install).not.toHaveBeenCalled();
  expect(await rpc('status')).toMatchObject({ phase: 'cancelled' });
});

it('revalidates an expired confirmation and refuses cancellation once the installer starts', async () => {
  let finish!: () => void;
  const install = vi.fn(async () => new Promise<void>(resolve => { finish = resolve; }));
  const { updater, rpc, offer } = fixture(install);
  const fetch = vi.fn(async (url: string) => url.includes('/download/') ? new Response(bytes) : Response.json([release('5.0.0')]));
  vi.stubGlobal('fetch', fetch);
  const args = await offer();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
  expect(await rpc('install', args)).toMatchObject({ phase: 'downloading' });
  await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await rpc('cancel')).toMatchObject({ phase: 'installing', code: 'E_BUSY', received: bytes.length });
  finish(); await updater.completion;
  expect(await rpc('status')).toMatchObject({ phase: 'installed', updates: [] });
});

it('does not reuse a confirmation when the same tag has a different digest', async () => {
  const { updater, rpc, offer, install } = fixture();
  const asset = release('5.0.0');
  const fetch = vi.fn(async () => Response.json([asset]));
  vi.stubGlobal('fetch', fetch);
  const args = await offer();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
  Object.assign(asset.assets[0], { digest: 'a'.repeat(64) });
  await rpc('install', args); await updater.completion;
  expect(await rpc('status')).toMatchObject({ ok: true, phase: 'error', code: 'E_VALID' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(install).not.toHaveBeenCalled();
});

it('orders stable versions numerically, rejects prereleases and installs only after confirmation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mw-update-'));
  try {
    vi.stubEnv('DSH_HOME', dir);
    vi.stubEnv('DSH_PROFILE', 'desktop');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/download/') ? new Response(bytes) : Response.json(url.includes('cnb.cool') ? [release('5.10.0', true)] : [release('5.9.0'), release('7.0.0-beta'), { ...release('9.0.0'), draft: true }])));
    const {updates} = await checkUpdates();
    expect(updates.map(x => x.source)).toEqual(['CNB']);
    const install = vi.fn(async (profile: string, file: string) => { expect(profile).toBe('desktop'); expect(readFileSync(file, 'utf8')).toBe(bytes); });
    const offer = updates[0];
    expect((await installUpdate(offer.id, 'web', offer.version, install)).ok).toBe(false);
    expect((await installUpdate(offer.id, 'desktop', '', install)).ok).toBe(false);
    expect((await installUpdate(offer.id, 'desktop', offer.version, install)).ok).toBe(true);
    expect((await installUpdate(offer.id, 'desktop', offer.version, install)).ok).toBe(false);
    expect(install).toHaveBeenCalledTimes(1);
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

it('rejects corrupt files, foreign URLs and automated installation', async () => {
  const svc = {} as WeaveService;
  expect(await invokeRpc(svc,'update/install',{},'agent')).toMatchObject({code:'E_PERM'});
  const bad = release('4.0.0', true);
  bad.assets[0].browser_download_url = 'https://example.invalid/file';
  vi.stubGlobal('fetch', async (url: string) => url.includes('/download/') ? new Response('mock damaged') : Response.json([url.includes('cnb.cool') ? bad : release('3.0.0')]));
  const {updates,failed} = await checkUpdates();
  expect(failed).toEqual(['CNB']);
  const install = vi.fn();
  expect(await installUpdate(updates[0].id, installedProfile() || 'desktop', '3.0.0', install)).toMatchObject({code:'E_DOWNLOAD'});
  expect(install).not.toHaveBeenCalled();
  expect(installedProfile('/demo/profiles/web/node_modules/dsh-mem-weave/lib/index.js')).toBe('web');
});

it('distinguishes no updates from both sources failing', async () => {
  vi.stubGlobal('fetch', async () => Response.json([release('0.0.1')]));
  expect(await checkUpdates()).toMatchObject({ok:true,updates:[]});
  vi.stubGlobal('fetch', async () => new Response('', {status:503}));
  expect(await checkUpdates()).toMatchObject({ok:false,failed:['GitHub','CNB']});
});
