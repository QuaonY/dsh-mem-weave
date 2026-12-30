import { el, flash, fmtTime, rpc, state } from './ui';
import { version } from '../../package.json';

type Offer = { id: string; version: string; tag?: string; url: string; size: number; source: string };
type Update = {
  ok: boolean; current: string; updates: Offer[]; failed: string[]; profile: string;
  auto: boolean; source: 'auto' | 'GitHub' | 'CNB'; lastChecked: number;
  received: number; total: number; code?: string; file?: string;
  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'installing' | 'installed' | 'error' | 'cancelled';
};
const msg = (zh: string, en: string) => state.lang === 'zh' ? zh : en;
let timer: number | undefined;
let serial = 0;
let settingsView: ((s: Update, busy: boolean) => void) | undefined;
let latest: Update | undefined;
let repaint: ((s: Update, busy: boolean) => void) | undefined;
let pending = false;

export function stopUpdatePolling() {
  window.clearTimeout(timer);
  serial++;
  settingsView = repaint = undefined;
  pending = false;
}

async function request(method = 'status', args: Record<string, unknown> = {}) {
  if (pending && method !== 'status') return;
  const token = ++serial;
  window.clearTimeout(timer);
  pending = method !== 'status';
  if (pending && latest) settingsView?.(latest, true);
  const data = await rpc('update/' + method, args) as Update;
  if (token !== serial || !repaint) return;
  pending = false;
  if (Array.isArray(data?.updates)) latest = data;
  else latest = { current: version, source: 'auto', profile: '', auto: true, lastChecked: 0, updates: [], failed: [], received: 0, total: 0,
    ...latest, ok: false, code: data?.code, phase: 'error' };
  if (!latest.ok && method !== 'status') flash(message(latest), 'bad');
  repaint(latest, false);
  settingsView?.(latest, false);
  const fast = ['checking','downloading','installing'].includes(latest.phase);
  timer = window.setTimeout(() => { void request(); }, fast ? 500 : 30000);
}

function message(s: Update) {
  if (!s.ok) {
    switch (s.code) {
      case 'E_SETTINGS': return msg('更新设置未保存，请检查目录写入权限', 'Update settings not saved. Check folder permissions.');
      case 'E_READONLY': return msg('只读模式下无法修改或安装更新', 'Cannot change settings or install updates in read-only mode.');
      case 'E_BUSY': return msg('更新任务正在运行，请稍后重试', 'Another update operation is running. Try again later.');
      case 'E_VALID': return msg('更新参数无效，请重新检查版本和配置', 'Invalid update request. Recheck the version and profile.');
    }
  }
  switch (s.phase) {
    case 'checking': return msg('正在检查更新…', 'Checking for updates…');
    case 'downloading': return msg('正在下载', 'Downloading');
    case 'installing': return msg('校验并安装中，请勿退出 DSH', 'Verifying and installing. Keep DSH open.');
    case 'installed': return msg('更新已安装，请重启 DSH', 'Installed. Restart DSH.');
    case 'cancelled': return msg('已取消下载', 'Download cancelled');
    case 'error': return msg('操作失败，请重新检查', 'Update failed. Check again.');
    default: return s.updates.length ? msg('发现新版本', 'Update available') : s.failed.length ? msg('部分来源不可用', 'Partial check') : s.lastChecked ? msg('已是最新版本', 'Up to date') : msg('尚未检查', 'Not checked yet');
  }
}

const github = 'https://github.com/QuaonY/dsh-mem-weave';
function versionLink(value: string, tag?: string) {
  return el('a', { class: tag ? 'mw-release-link' : 'mw-home-link', href: tag ? `${github}/releases/tag/${encodeURIComponent(tag)}` : github,
    target: '_blank', rel: 'noopener noreferrer', title: tag ? msg('在 GitHub 查看此版本说明', 'View release notes on GitHub') : msg('打开忆织 GitHub 主页', 'Open MemWeave on GitHub') },
    [`v${value}`, el('span', { 'aria-hidden': 'true', text: '↗' })]);
}

export function updateControl() {
  stopUpdatePolling();
  const status = el('span', { class: 'mw-update-status', role: 'status', 'aria-atomic': 'true' });
  const button = el('button', { type: 'button', class: 'mw-update', hidden: '' });
  const panel = el('dialog', { class: 'mw-update-panel', 'aria-labelledby': 'mw-update-title' });
  const close = el('button', { type: 'button', text: msg('取消', 'Cancel'), onclick: () => panel.close() });
  const open = (s: Update, offer: Offer) => {
    const profile = el('input', { value: s.profile, placeholder: 'desktop / web', readonly: s.profile ? '' : undefined });
    const install = el('button', { type: 'button', class: 'mw-primary', text: msg('确认更新', 'Confirm update') });
    const validate = () => { install.disabled = state.readonly || !/^[a-zA-Z0-9_][\w.-]{0,63}$/.test(profile.value.trim()); };
    profile.oninput = validate;
    validate();
    install.onclick = () => {
      if (install.disabled || pending) return;
      panel.close();
      button.disabled = true;
      void request('install', { id: offer.id, profile: profile.value.trim(), confirm: offer.version });
    };
    panel.replaceChildren(el('h3', { id: 'mw-update-title', text: `MemWeave  v${s.current} → v${offer.version}` }),
      el('span', { text: `${offer.source} · ${(offer.size / 1048576).toFixed(1)} MiB` }),
      el('label', { class: 'mw-field-stack' }, [msg('DSH 配置环境', 'DSH profile'), profile]),
      el('div', { class: 'mw-small', text: msg('请先保存修改并备份记忆库。下载完成后将自动校验并安装，重启 DSH 后生效。', 'Save changes and back up first. The download will be verified and installed. Restart DSH afterwards.') }),
      el('div', { class: 'mw-row' }, [el('a', { text: msg('手动下载', 'Download'), href: offer.url, target: '_blank', rel: 'noopener noreferrer' }), close, install]));
    panel.showModal();
    close.focus();
  };
  repaint = s => {
    const offer = s.updates[0];
    status.replaceChildren(versionLink(s.current));
    status.title = message(s);
    button.hidden = false;
    button.disabled = false;
    button.onclick = null;
    if (s.phase === 'downloading') {
      const pct = s.total > 0 ? Math.min(100, Math.floor(100 * s.received / s.total)) : null;
      status.append(el('progress', { max: 100, value: pct ?? undefined, 'aria-label': msg('下载进度', 'Download progress') }), pct === null ? `${(s.received/1048576).toFixed(1)} MiB` : `${pct}%`);
      button.textContent = msg('取消下载', 'Cancel download');
      button.onclick = () => { button.disabled = true; void request('cancel'); };
    } else if (s.phase === 'installed' || s.phase === 'installing') {
      button.hidden = true;
      status.append(s.phase === 'installed' ? msg('已安装 · 请重启 DSH', 'Installed · Restart DSH') : msg('正在安装…', 'Installing…'));
    } else if (s.phase === 'error') {
      button.textContent = msg('更新失败 · 重试', 'Retry');
      button.onclick = () => { button.disabled = true; void request('check'); };
    } else if (offer && s.phase !== 'checking') {
      const tag = offer.tag ?? offer.url.split('/').at(-2) ?? `v${offer.version}`;
      status.append('→', versionLink(offer.version, tag));
      button.textContent = msg('下载并更新', 'Download & update');
      button.onclick = () => open(s, offer);
    } else button.hidden = true;
  };
  status.append(versionLink(version));
  void request();
  return { status, button, panel };
}

export function pageUpdateSettings(): HTMLElement {
  const source = el('select', { disabled: '' }, ['auto','GitHub','CNB'].map(value => el('option', { value, text: value === 'auto' ? msg('自动选择', 'Automatic') : value })));
  const auto = el('input', { type: 'checkbox', disabled: '' });
  const check = el('button', { type: 'button', text: msg('立即检查', 'Check now'), onclick: () => request('check') });
  const result = el('div', { role: 'status', class: 'mw-small' });
  const fallback = el('code', { class: 'mw-small' });
  const save = () => request('settings', { source: source.value, auto: auto.checked });
  source.onchange = auto.onchange = save;
  const versions = el('strong', {}, ['MemWeave ', versionLink(version)]);
  settingsView = (s, busy) => {
    const next = s.updates[0];
    if (versions.dataset.next !== (next?.version ?? '')) {
      versions.dataset.next = next?.version ?? '';
      versions.replaceChildren('MemWeave ', versionLink(s.current));
      if (next) versions.append(' → ', versionLink(next.version, next.tag ?? `v${next.version}`));
    }
    result.dataset.error = String(!s.ok || s.phase === 'error');
    if (!busy) { source.value = s.source; auto.checked = s.auto; }
    check.disabled = busy || ['downloading','checking','installing','installed'].includes(s.phase);
    source.disabled = auto.disabled = check.disabled || state.readonly;
    result.textContent = [message(s), s.lastChecked ? msg('上次检查 ', 'Last checked ') + fmtTime(s.lastChecked) : '', s.failed.length ? s.failed.join(' / ') + msg(' 不可用', ' unavailable') : ''].filter(Boolean).join(' · ');
    fallback.hidden = !s.file;
    fallback.textContent = s.file ? msg('自动安装未完成，退出 DSH 后手动安装：', 'Quit DSH and install manually: ') + s.file : '';
  };
  if (latest) settingsView(latest, pending);
  return el('section', { class: 'mw-col mw-update-settings' }, [
    el('div', { class: 'mw-version-box' }, [el('div', { class: 'mw-card-head' }, [versions, check]), result, fallback]),
    el('label', { class: 'mw-card-head' }, [el('span', {}, [msg('更新源', 'Update source'), el('p', { text: msg('自动选择会比较 GitHub 和 CNB 的稳定版本。', 'Automatic compares stable releases on GitHub and CNB.') })]), source]),
    el('label', { class: 'mw-card-head' }, [el('span', {}, [msg('自动检查更新', 'Automatically check for updates'), el('p', { text: msg('启动时检查，之后每 12 小时一次。仅在你确认后下载安装。', 'Check on startup and every 12 hours. Install only after confirmation.') })]), auto]),
  ]);
}
