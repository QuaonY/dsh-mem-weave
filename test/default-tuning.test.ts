import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openService } from '../src/host';
import { loadTerms, runBench } from './bench/run';

it('比较召回参数：同一批记忆的原问、改述、关联与多样性', async () => {
  const rows = [];
  const base = [1,60,0.5,1];
  const profiles = [base, ...[1.02,1.05,1.1,1.2,1.35].map(f => [f,60,0.5,1]),
    [1.05,30,0.5,1],[1.05,90,0.5,1],[1.05,60,0.7,1],[1.05,60,0.5,2],[1.05,60,0.5,3]];
  const start = Date.UTC(2026, 11, 28);
  let tick = start;
  const clock = vi.spyOn(Date,'now').mockImplementation(() => tick++);
  try {
    for (const [factor,rrfK,link,routeTop] of profiles) {
      const dir = mkdtempSync(join(tmpdir(),'mw-default-bench-'));
      const rt = openService(dir,{embedding:{enabled:false}});
      try {
        const c = rt.service.config;
        c.mirror.enabled = false;
        c.recall.intent.enabled = factor > 1;
        c.recall.intent.factor = factor;
        c.recall.rrfK = rrfK;
        c.recall.weights.link = link;
        c.searchTerms.routeTop = routeTop;
        c.emotion.enabled = factor > 1;
        if (c.emotion.residue) c.emotion.residue.enabled = factor > 1;
        const {top3,mrr,avgChars,linkTop5,diversityTop3} = await runBench(rt.service,undefined,loadTerms());
        rows.push({factor,rrfK,link,routeTop,top3,mrr,linkTop5,diversityTop3,avgChars});
      } finally { rt.service.stopMirror(false);rt.env.close();rmSync(dir,{recursive:true,force:true}); }
    }
  } finally { clock.mockRestore(); }
  console.table(rows);
  const chosen = rows[2];
  for (const key of ['top3','mrr','linkTop5','diversityTop3'] as const) {
    expect(chosen[key]).toBeGreaterThanOrEqual(rows[0][key]);
  }
  expect(chosen.avgChars).toBeLessThanOrEqual(rows[0].avgChars * 1.2);
  expect(rows[0].top3).toBeGreaterThan(0.85);
}, 90000);
