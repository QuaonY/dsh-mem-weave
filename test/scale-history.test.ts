import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = join(__dirname, 'bench', 'scale.mjs');
const row = { size: 1000, firstP95Ms: 10, continuousP95Ms: 5, baselineRssMiB: 50, baselineHeapMiB: 4,
  firstRecallAt5: 1, continuousRecallAt5: 0.8, firstMrrAt5: 0.5, continuousMrrAt5: 0.9,
  hostBaselineRssMiB: 60, hostBaselineHeapMiB: 8, hostFirstP95Ms: 20, hostContinuousP95Ms: 10, hostCompactP95Ms: 30,
  firstInjectionHitRate: 1, continuousInjectionHitRate: 0.8, compactInjectionHitRate: 0.5 };
const baseline = { version: 2, seed: 42, samples: 20, rounds: 3, results: [row] };

describe('可选规模基准', () => {
  it('相对回退恰好 10% 通过；耗时、内存和质量按各自方向逐项拦截', async () => {
    const { compare } = await import(pathToFileURL(script).href);
    const changes = (patch: Partial<typeof row>) => compare({ ...baseline, results: [{ ...row, ...patch }] }, baseline)
      .filter((c: { failed: boolean }) => c.failed).map((c: { metric: string }) => c.metric);
    expect(changes({ firstP95Ms: 11, baselineHeapMiB: 4.4, continuousRecallAt5: 0.72, firstMrrAt5: 0.6 })).toEqual([]);
    expect(changes({ continuousP95Ms: 5.51, baselineRssMiB: 56, firstMrrAt5: 0.44, continuousRecallAt5: 0.71 }))
      .toEqual(['continuousP95Ms', 'baselineRssMiB', 'continuousRecallAt5', 'firstMrrAt5']);
    expect(changes({ hostCompactP95Ms: 33, firstInjectionHitRate: 0.9, continuousInjectionHitRate: 0.72 })).toEqual([]);
    for (const key of Object.keys(row).filter(k => k.startsWith('host') || k.endsWith('HitRate'))) {
      expect(changes({ [key]: row[key as keyof typeof row] * (key.startsWith('host') ? 1.11 : 0.89) })).toEqual([key]);
    }
    expect(() => changes({ compactInjectionHitRate: 1.1 })).toThrow(/Invalid/);
    expect(() => compare(baseline, { ...baseline, version: 1 })).toThrow(/version/);
    expect(() => changes({ size: 100 })).toThrow(/size/);
    expect(() => compare(baseline, { ...baseline, samples: 1 })).toThrow(/samples/);
    expect(() => changes({ firstP95Ms: NaN })).toThrow(/Invalid/);
  });

  it('临时库冒烟、固定种子复跑和回退退出码', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scale-check-'));
    try {
      const file = join(dir, 'before.json'), next = join(dir, 'after.json');
      const run = (...args: string[]) => spawnSync(process.execPath, [script, '--sizes', '1000', '--samples', '20', '--rounds', '3', ...args], { encoding: 'utf8' });
      const first = run('--out', file);
      expect(first.status, first.stderr).toBe(0);
      const report = JSON.parse(readFileSync(file, 'utf8'));
      expect(report.version).toBe(2);
      expect(report.results[0]).toMatchObject({ size: 1000, firstRecallAt5: 1, continuousRecallAt5: 1,
        firstInjectionHitRate: 1, continuousInjectionHitRate: 1, compactInjectionHitRate: 1 });
      for (const key of Object.keys(row).filter(k => k.startsWith('host'))) expect(report.results[0][key]).toBeGreaterThan(0);
      report.results[0].hostCompactP95Ms = 0.001;
      writeFileSync(file, JSON.stringify(report));
      const second = run('--baseline', file, '--out', next);
      expect(second.status, second.stderr).toBe(1);
      expect(second.stdout).toContain('true');
      const current = JSON.parse(readFileSync(next, 'utf8'));
      expect(current.seed).toBe(report.seed);
      for (const key of ['firstRecallAt5', 'continuousRecallAt5', 'firstMrrAt5', 'continuousMrrAt5',
        'firstInjectionHitRate', 'continuousInjectionHitRate', 'compactInjectionHitRate']) {
        expect(current.results[0][key]).toBe(report.results[0][key]);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
});
