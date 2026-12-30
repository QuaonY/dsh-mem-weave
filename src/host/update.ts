import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pkg from '../../package.json';
import { dshHome } from './location';

const repo = 'QuaonY/dsh-mem-weave';
const sources = {
  GitHub: [`https://api.github.com/repos/${repo}/releases`, `https://github.com/${repo}/releases`, 'release-assets.githubusercontent.com'],
  CNB: [`https://cnb.cool/${repo}/-/releases`, `https://cnb.cool/${repo}/-/releases`, 'asset.cnb.cool'],
};
type Source = keyof typeof sources;
type Release = { source: Source; version: string; tag: string; url: string; size: number; digest: string };
const stable = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const maxBytes = 256 * 1024 * 1024;
function compare(a: string, b: string) {
  const right = b.split('.').map(Number);
  return a.split('.').map((part, i) => Number(part) - right[i]).find(Boolean) ?? 0;
}

async function releases(source: Source, abort: AbortSignal): Promise<Release[]> {
  const [api, base] = sources[source];
  const signal = AbortSignal.any([abort, AbortSignal.timeout(12000)]);
  const response = await fetch(api, { headers: { Accept: 'application/json' }, redirect: 'error', signal });
  if (!response.ok) throw Error('unavailable');
  const data = await response.json();
  if (!Array.isArray(data)) throw Error('invalid');
  const found: Release[] = [];
  for (const r of data) {
    if (r?.draft || r?.prerelease || typeof r?.tag_name !== 'string') continue;
    const version = r.tag_name.replace(/^v/, '');
    if (!stable.test(version) || compare(version, pkg.version) <= 0) continue;
    const name = `${pkg.name}-${version}.tgz`;
    const asset = Array.isArray(r.assets) && r.assets.find((a: { name?: string }) => a?.name === name);
    if (!asset) continue;
    const url = `${base}/download/${r.tag_name}/${name}`;
    const digest = String(asset.digest || asset.hash_value || '').replace(/^sha256:/, '').toLowerCase();
    if (asset.browser_download_url !== url || !/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxBytes) throw Error('invalid asset');
    found.push({ version, tag: r.tag_name, source, url, size: asset.size, digest });
  }
  return found;
}

export function installedProfile(file = fileURLToPath(import.meta.url)) {
  const match = file.replace(/\\/g, '/').match(/\/profiles\/([\w.-]+)\/node_modules\//);
  const name = match?.[1] ?? process.env.DSH_PROFILE;
  return name && /^[a-zA-Z0-9_][\w.-]{0,63}$/.test(name) ? name : '';
}

type Preference = Source | 'auto';
type Phase = 'idle' | 'checking' | 'available' | 'downloading' | 'installing' | 'installed' | 'error' | 'cancelled';
type Offer = Release & { id: string; expires: number };
function sameArchive(a: Release, b: Release) {
  return a.source === b.source && a.version === b.version && a.url === b.url && a.size === b.size && a.digest === b.digest;
}
function validSource(value: unknown): value is Preference {
  return value === 'auto' || value === 'GitHub' || value === 'CNB';
}

async function lookup(source: Preference, signal: AbortSignal) {
  const keys: Source[] = source === 'auto' ? ['GitHub', 'CNB'] : [source];
  const responses = await Promise.allSettled(keys.map(key => releases(key, signal)));
  signal.throwIfAborted();
  const failed = keys.filter((_, i) => responses[i].status === 'rejected');
  const available = responses.flatMap(r => r.status === 'fulfilled' ? r.value : []).sort((a,b) => compare(b.version,a.version));
  const expires = Date.now() + 15 * 60000;
  const offers: Offer[] = available.filter(r => r.version === available[0].version).map(release => ({ ...release, id: randomUUID(), expires }));
  return { offers, failed, unavailable: failed.length === keys.length };
}

async function download(release: Release, abort: AbortSignal, progress: (received: number) => void) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(240000)]);
  let response = await fetch(release.url, { redirect: 'manual', signal });
  if ([301,302,303,307,308].includes(response.status)) {
    const url = new URL(response.headers.get('location') || '', release.url);
    await response.body?.cancel();
    if (url.origin !== `https://${sources[release.source][2]}` || url.username || url.password) throw Error('redirect');
    response = await fetch(url, { redirect: 'error', signal });
  }
  if (response.status !== 200 || !response.body) throw Error('download');
  signal.throwIfAborted();
  const bytes = Buffer.allocUnsafe(release.size);
  let offset = 0;
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.length > bytes.length - offset) { stop(); throw Error('size'); }
      bytes.set(value, offset);
      offset += value.length;
      progress(offset);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    reader.releaseLock();
  }
  if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== release.digest) throw Error('checksum');
  // pnpm keeps a file: dependency; do not remove the archive after installation.
  const dir = resolve(dshHome(), 'memweave-updates', release.digest);
  await mkdir(dir, { recursive: true });
  const file = join(dir, basename(release.url));
  const temp = `${file}.${randomUUID()}.part`;
  try {
    await writeFile(temp, bytes, { mode: 0o600, signal });
    signal.throwIfAborted();
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
  signal.throwIfAborted();
  return file;
}

async function runInstaller(profile: string, file: string) {
  const args = ['plugin', '--profile', profile, 'add', 'file:' + file.replace(/\\/g, '/')];
  const options = { windowsHide: true, timeout: 300000, maxBuffer: 4 * 1024 * 1024 };
  if (process.platform === 'win32') {
    const home = process.env.LOCALAPPDATA;
    const exe = /DeepSeek Harness\.exe$/i.test(process.execPath) ? process.execPath : home && join(home, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
    if (exe && existsSync(exe)) {
      const cli = join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
      await promisify(execFile)(exe, ['--expose-internals', cli, ...args], { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      return;
    }
  }
  await promisify(execFile)('dsh', args, options);
}

type Host = { env: { dataDir: string; readonly?: boolean } };
const controllers = new WeakMap<Host, UpdateController>();
export function updatesFor(service: Host, installer = runInstaller) {
  let controller = controllers.get(service);
  if (!controller) {
    controller = new UpdateController(service.env, installer);
    controllers.set(service, controller);
  }
  return controller;
}

export class UpdateController {
  private source: Preference = 'auto';
  private auto = true;
  private phase: Phase = 'idle';
  private offers: Offer[] = [];
  private failed: Source[] = [];
  private received = 0;
  private total = 0;
  private lastChecked = 0;
  private code?: string;
  private file?: string;
  private active?: AbortController;
  private disposed = false;
  private timer?: ReturnType<typeof setInterval>;
  private readonly config?: string;
  completion: Promise<void> = Promise.resolve();

  constructor(private env?: Host['env'], private installer = runInstaller) {
    if (!env?.dataDir) return;
    this.config = join(env.dataDir, 'update-settings.json');
    try {
      const saved = JSON.parse(readFileSync(this.config, 'utf8'));
      if (validSource(saved.source)) this.source = saved.source;
      if (typeof saved.auto === 'boolean') this.auto = saved.auto;
    } catch { /* Missing or malformed preferences use defaults. */ }
  }

  start() {
    if (this.timer || this.disposed) return;
    const tick = () => {
      if (this.auto && !this.active && this.phase !== 'installed') void this.check();
    };
    this.timer = setInterval(tick, 12 * 3600000);
    this.timer.unref?.();
    tick();
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.cancel();
  }

  status(rejection?: string) {
    const code = rejection ?? this.code;
    return {
      ok: !rejection, current: pkg.version, profile: installedProfile(), source: this.source, auto: this.auto,
      phase: this.phase, updates: this.offers.map(({ id, source, version, tag, url, size }) => ({ id, source, version, tag, url, size })),
      failed: [...this.failed], received: this.received, total: this.total, lastChecked: this.lastChecked,
      ...(code && { code }), ...(this.file && { file: this.file }),
    };
  }

  settings(source: unknown, auto: unknown) {
    if (this.env?.readonly) return this.status('E_READONLY');
    if (!validSource(source) || typeof auto !== 'boolean') return this.status('E_VALID');
    if (this.disposed || (this.active && this.phase !== 'checking')) return this.status('E_BUSY');
    if (!this.config) return this.status('E_SETTINGS');
    const temp = `${this.config}.${randomUUID()}`;
    try {
      mkdirSync(dirname(this.config), { recursive: true });
      writeFileSync(temp, JSON.stringify({ source, auto }), { mode: 0o600 });
      renameSync(temp, this.config);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      return this.status('E_SETTINGS');
    }
    if (source !== this.source) {
      this.cancel();
      this.source = source;
      this.offers = [];
      this.failed = [];
      this.lastChecked = 0;
      this.reset('idle');
    }
    this.auto = auto;
    return this.status();
  }

  private reset(phase: Phase) {
    this.phase = phase;
    this.code = this.file = undefined;
    this.received = this.total = 0;
  }

  private async refresh(signal: AbortSignal) {
    const result = await lookup(this.source, signal);
    signal.throwIfAborted();
    this.lastChecked = Date.now();
    this.failed = result.failed;
    for (const offer of result.offers) {
      const previous = this.offers.find(old => sameArchive(old, offer));
      if (previous) offer.id = previous.id;
    }
    this.offers = result.offers;
    if (result.unavailable) throw Error('unavailable');
  }

  async check() {
    if (this.disposed || this.active) return this.status('E_BUSY');
    const job = this.active = new AbortController();
    this.reset('checking');
    try {
      await this.refresh(job.signal);
      if (!job.signal.aborted) this.phase = this.offers.length ? 'available' : 'idle';
    } catch {
      if (!job.signal.aborted) { this.phase = 'error'; this.code = 'E_CHECK'; }
    } finally { if (this.active === job) this.active = undefined; }
    return this.status();
  }

  cancel() {
    if (this.phase === 'installing') return this.status('E_BUSY');
    if (this.active) {
      const job = this.active;
      this.active = undefined;
      this.phase = 'cancelled';
      job.abort();
    }
    return this.status();
  }

  install(id: string, profile: string, confirm: string, installer = this.installer) {
    if (this.env?.readonly) return this.status('E_READONLY');
    if (this.disposed || this.active) return this.status('E_BUSY');
    const offer = this.offers.find(o => o.id === id);
    const current = installedProfile();
    if (!offer || confirm !== offer.version || !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(profile) || (current && current !== profile)) return this.status('E_VALID');
    const job = this.active = new AbortController();
    this.reset('downloading');
    this.total = offer.size;
    this.completion = this.perform(job, offer, profile, installer);
    return this.status();
  }

  private async perform(job: AbortController, offer: Offer, profile: string, installer: typeof runInstaller) {
    const { signal } = job;
    let code = 'E_CHECK';
    try {
      if (offer.expires <= Date.now()) {
        await this.refresh(signal);
        signal.throwIfAborted();
        // A confirmation never transfers to a different archive or mirror.
        code = 'E_VALID';
        if (!this.offers.some(o => sameArchive(o, offer))) throw Error('changed');
      }
      code = 'E_DOWNLOAD';
      const file = await download(offer, signal, n => { this.received = n; });
      signal.throwIfAborted();
      this.phase = 'installing';
      code = 'E_INSTALL';
      try { await installer(profile, file); }
      catch (error) { this.file = pathToFileURL(file).href; throw error; }
      this.offers = [];
      this.phase = 'installed';
    } catch {
      if (!signal.aborted) { this.phase = 'error'; this.code = code; }
    } finally { if (this.active === job) this.active = undefined; }
  }
}

// Compatibility API: the original callers await the final result rather than polling.
const legacy = new UpdateController();
export async function checkUpdates() {
  const result = await legacy.check();
  return { ...result, ok: !result.code };
}
export async function installUpdate(id: string, profile: string, confirm: string, install = runInstaller) {
  const result = legacy.install(id, profile, confirm, install);
  if (result.code) return { ok: false, code: result.code };
  await legacy.completion;
  const { phase, code, file } = legacy.status();
  return phase === 'installed' ? { ok: true, version: confirm } : { ok: false, code, file };
}
