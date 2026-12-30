import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pnpm = process.env.npm_execpath;
if (!pnpm || !process.env.npm_config_user_agent?.startsWith('pnpm/')) {
  throw new Error('Run this check with pnpm release:check');
}
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'memweave-release-check-'));
try {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    copyFileSync(join(root, file), join(dir, file));
  }
  const result = spawnSync(process.execPath, [pnpm, 'install', '--frozen-lockfile',
    `--store-dir=${join(dir, 'store')}`, `--cache-dir=${join(dir, 'cache')}`, '--reporter=append-only'], {
    cwd: dir, env: { ...process.env, CI: 'true' }, stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  if (result.status === 0) console.log('Cold-cache frozen install passed.');
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
