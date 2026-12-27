// node test/bench/scale.mjs --sizes 1000,10000,100000 --out baseline.json
// node test/bench/scale.mjs --baseline baseline.json --out current.json
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const metrics = { firstP95Ms: 1, continuousP95Ms: 1, baselineRssMiB: 1, baselineHeapMiB: 1,
  firstRecallAt5: -1, continuousRecallAt5: -1, firstMrrAt5: -1, continuousMrrAt5: -1,
  hostBaselineRssMiB: 1, hostBaselineHeapMiB: 1, hostFirstP95Ms: 1, hostContinuousP95Ms: 1, hostCompactP95Ms: 1,
  firstInjectionHitRate: -1, continuousInjectionHitRate: -1, compactInjectionHitRate: -1 };

export function compare(current, baseline) {
  for (const key of ['version', 'seed', 'samples', 'rounds']) {
    if (current[key] !== baseline[key]) throw new Error(`Incompatible baseline: ${key}`);
  }
  const changes = [];
  for (const row of current.results) {
    const matches = baseline.results.filter(r => r.size === row.size);
    if (matches.length !== 1) throw new Error(`Expected one baseline for size ${row.size}`);
    for (const [metric, direction] of Object.entries(metrics)) {
      const before = matches[0][metric], after = row[metric];
      if (![before, after].every(v => Number.isFinite(v) && (direction === 1 ? v > 0 : v >= 0 && v <= 1))) {
        throw new Error(`Invalid ${metric} for size ${row.size}`);
      }
      // Exactly 10% is allowed. A zero quality baseline cannot regress.
      const failed = direction * (after - before) > before * (0.1 + Number.EPSILON * 2);
      changes.push({ size: row.size, metric, before, after, failed });
    }
  }
  return changes;
}

function integer(value, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`Expected integer 1..${max}: ${value}`);
  return n;
}

async function main() {
  const { values } = parseArgs({ options: {
    sizes: { type: 'string', default: '1000,10000,100000' }, samples: { type: 'string', default: '20' },
    rounds: { type: 'string', default: '3' }, baseline: { type: 'string' }, out: { type: 'string' },
  } });
  const sizes = [...new Set(values.sizes.split(',').map(s => integer(s, 100000)))];
  if (sizes.some(size => ![1000, 10000, 100000].includes(size))) throw new Error('Expected sizes: 1000,10000,100000');
  const report = { version: 2, seed: 20261227, samples: integer(values.samples, 1000),
    rounds: integer(values.rounds, 100), node: process.version, platform: `${process.platform}-${process.arch}`, results: [] };
  const baseline = values.baseline ? JSON.parse(readFileSync(values.baseline, 'utf8')) : null;
  const root = mkdtempSync(join(tmpdir(), 'weave-scale-'));
  try {
    const outfile = join(root, 'worker.mjs');
    await build({ entryPoints: [fileURLToPath(new URL('./scale-worker.ts', import.meta.url))],
      outfile, bundle: true, platform: 'node', format: 'esm' });
    for (const size of sizes) {
      const dir = mkdtempSync(join(root, 'db-'));
      const run = mode => execFileSync(process.execPath, ['--expose-gc', outfile, mode, basename(dir),
        ...[size, report.seed, report.samples, report.rounds].map(String)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
      run('seed'); // Do not retain insertion allocations in the measured process.
      report.results.push({ ...JSON.parse(run('measure')), ...JSON.parse(run('host')) });
    }
  } finally {
    rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
  console.table(report.results);
  if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  if (values.baseline) {
    const changes = compare(report, baseline);
    console.table(changes);
    if (changes.some(c => c.failed)) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
