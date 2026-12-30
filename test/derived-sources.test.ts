import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openService } from '../src/host/index';
import { enableHistory, disableHistory, correctHistory } from '../src/store/history';
import { binding, sourceRef } from '../src/store/derived';
import { getMemory, getStoredMemory, insertMemory, listMemory, reviseMemory } from '../src/store/dao';
import { DEFAULT_DISTILL, distillProjects } from '../src/store/dream-rounds';
import { DEFAULT_PROFILE_CONFIG, generateProfileInjection, generateUserProfile } from '../src/profile';
import { DEFAULT_SCENE_CONFIG, SceneManager } from '../src/scene';
import { entry } from './link-health.test';

let rt: ReturnType<typeof openService>;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'weave-derived-'));
  rt = openService(dir);
});
afterEach(() => {
  vi.useRealTimers();
  rt.service.stopMirror(false);
  rt.env.close();
  rmSync(dir, { recursive: true, force: true });
});
const cfg = { ...DEFAULT_PROFILE_CONFIG, enabled: true, injectToS2: true, minConfidence: 0 };
const rebuild = () => distillProjects(rt.env, { ...DEFAULT_DISTILL, topicsPerProject: 1 }, 'human').summaries;

it.each([false, true])('source update, expiry and recomputation (history=%s)', history => {
  const { env } = rt;
  if (history) enableHistory(env);
  const now = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  insertMemory(env, entry({ level: 'topic', id: 't', project: 'alpha', content: 'oldtoken', validTo: now + 1000 }));
  const [id] = rebuild();
  const scenes = () => new SceneManager(dir, { ...DEFAULT_SCENE_CONFIG, enabled: true, minEntries: 1 }, env);
  const aggregate = () => scenes().aggregateScenes(listMemory(env, { level: 'project' }));
  const [scene] = aggregate().sceneIds;
  const p = generateUserProfile(env, cfg);
  expect(generateProfileInjection(p, cfg)).toContain('oldtoken');
  expect(scenes().getScene(scene)?.sources?.[0].version).toBeTruthy();
  env.db.exec("UPDATE topic SET content='newtoken' WHERE id='t'");
  expect(getMemory(env, id)).toBeNull();
  expect(getStoredMemory(env, id)?.content).toContain('oldtoken');
  expect(generateProfileInjection(p, cfg)).not.toContain('oldtoken');
  expect(scenes().recallScenes('alpha')).toEqual([]);
  expect(rt.service.recall('oldtoken').map(x => x.id)).not.toContain(id);
  expect(rebuild()).toEqual([id]);
  expect(aggregate().sceneIds).toEqual([scene]);
  expect(scenes().getScene(scene)).not.toBeNull();
  expect(getMemory(env, id)?.content).toContain('newtoken');
  vi.setSystemTime(now + 1000);
  expect(scenes().getScene(scene)).toBeNull();
  expect(getMemory(env, id)).toBeNull();
  expect(rebuild()).toEqual([]);
  expect(getMemory(env, 't')?.content).toBe('newtoken');
  expect(!!env.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fact_versions'").get()).toBe(history);
});

it('a correction and its compensation both supersede cached profile versions', async () => {
  const { env, service } = rt;
  enableHistory(env);
  insertMemory(env, entry({ level: 'user', id: 'f', content: '喜欢红茶' }));
  const p = generateUserProfile(env, cfg);
  const op = env.db.prepare("SELECT operation FROM fact_versions WHERE fact_id='f'").get()!.operation;
  expect(p.preferences[0].trace?.sourceVersion).toContain(op);
  const undo = correctHistory(env, 'f', String(op), { content: '喜欢绿茶', keywords: [], evidence: [], source: 'human' }, 'human');
  const revised = generateUserProfile(env, cfg);
  expect(generateProfileInjection(p, cfg)).not.toContain('红茶');
  expect(generateProfileInjection(revised, cfg)).toContain('绿茶');
  expect((await service.undo(undo, 'human')).ok).toBe(true);
  expect(generateProfileInjection(revised, cfg)).not.toContain('绿茶');
  expect(generateProfileInjection(p, cfg)).not.toContain('红茶');
  expect(generateUserProfile(env, cfg).summary).toContain('红茶');
});

it.each([false, true])('cold fold → project index: withdrawal propagates, originals survive (history=%s)', history => {
  const { env, service } = rt;
  if (history) enableHistory(env);
  const updatedAt = Date.now() - 300 * 86400000;
  for (const id of ['a', 'b']) insertMemory(env, entry({ id, content: `原始记录${id}`, project: 'alpha', updatedAt }));
  service.config.dream.enabled = true;
  const topic = service.consolidate('human').topicId!;
  expect(getMemory(env, topic)?.content).toContain('原始记录a');
  const [index] = rebuild();
  expect(getMemory(env, index)?.content).toContain(topic);
  env.db.exec("UPDATE fact SET is_sensitive=1 WHERE id='a'");
  expect(getMemory(env, topic)).toBeNull();
  expect(getMemory(env, index)).toBeNull();
  expect(listMemory(env, { status: 'active' })).toEqual([]);
  for (const id of ['a', 'b']) expect(getMemory(env, id)).toMatchObject({ status: 'archived', content: `原始记录${id}` });
});

it('keeps imported summaries through first baseline, pause and resume', async () => {
  for (const id of ['a', 'b']) insertMemory(rt.env, entry({ level: 'topic', id, project: 'alpha', content: id }));
  const [index] = rebuild();
  const { env, service } = openService(join(dir, 'baseline'));
  try {
    expect(await service.importRun(JSON.parse(JSON.stringify(rt.service.exportAll())), 'human')).toMatchObject({ added: 3 });
    expect(service.exportAll().memories).toHaveLength(3);
    for (const switchHistory of [enableHistory, disableHistory, enableHistory]) {
      switchHistory(env);
      expect(service.exportAll().memories).toHaveLength(3);
      expect(binding(env, 'summary', index)?.refs).toContainEqual(sourceRef(env, getStoredMemory(env, 'a')!));
    }
    // Identical fields, different operations: never downgrade to digest-only matching.
    env.db.exec("UPDATE topic SET content='changed' WHERE id='a'; UPDATE topic SET content='a' WHERE id='a'");
    for (const switchHistory of [enableHistory, disableHistory, enableHistory]) {
      switchHistory(env);
      expect(getMemory(env, index)).toBeNull();
    }
  } finally {
    service.stopMirror(false);
    env.close();
  }
});

it.each(['first', 'resume'])('does not adopt stale sources at %s baseline', stage => {
  const { env } = rt;
  if (stage === 'resume') enableHistory(env);
  insertMemory(env, entry({ level: 'topic', id: 't', project: 'alpha', content: 'before' }));
  const [index] = rebuild();
  if (stage === 'resume') disableHistory(env);
  expect(getMemory(env, index)).not.toBeNull();
  env.db.exec("UPDATE topic SET content='after' WHERE id='t'");
  expect(getMemory(env, index)).toBeNull();
  enableHistory(env);
  expect(getMemory(env, index)).toBeNull();
  env.db.exec("UPDATE topic SET content='before' WHERE id='t'");
  disableHistory(env);
  expect(getMemory(env, index)).toBeNull();
  enableHistory(env);
  expect(getMemory(env, index)).toBeNull();
});

it.each(['update', 'delete'])('JSON round trip preserves nested summaries until source %s', async change => {
  const { env, service } = rt;
  enableHistory(env);
  const updatedAt = Date.now() - 300 * 86400000;
  for (const id of ['a', 'b']) insertMemory(env, entry({ id, content: `原始记录${id}`, project: 'alpha', updatedAt }));
  service.config.dream.enabled = true;
  const topic = service.consolidate('human').topicId!;
  const [index] = rebuild();
  const payload = JSON.parse(JSON.stringify(service.exportAll()));
  const dst = openService(join(dir, 'empty'));
  try {
    const legacy = structuredClone(payload);
    for (const row of legacy.memories) delete row.derived;
    expect(dst.service.importScan(legacy)).toMatchObject({ adds: 2, skips: 2, derivedSkipped: 2 });
    const old = await dst.service.importRun(legacy, 'human');
    expect(old).toMatchObject({ added: 2, skipped: 2, derivedSkipped: 2 });
    for (const id of [index, topic]) expect(getStoredMemory(dst.env, id)).toBeNull();
    expect(await dst.service.rollbackImport(String(old.rollbackId))).toMatchObject({ removed: 2 });
    const missing = structuredClone(payload);
    missing.memories = missing.memories.filter((e: { id: string }) => e.id !== 'a');
    expect(dst.service.importScan(missing)).toMatchObject({ adds: 1, derivedSkipped: 2 });
    const altered = structuredClone(payload);
    altered.memories.find((e: { id: string }) => e.id === 'a').content += '!';
    expect(dst.service.importScan(altered)).toMatchObject({ adds: 2, skips: 2 });
    expect(dst.service.importScan(payload)).toMatchObject({ adds: 4 });
    const result = await dst.service.importRun(payload, 'human');
    expect(result).toMatchObject({ ok: true, added: 4 });
    for (const id of [index, topic]) expect(getMemory(dst.env, id)?.hash).toBe(getMemory(env, id)!.hash);
    expect(dst.env.db.prepare("SELECT dst FROM links WHERE kind='merged'").all()).toHaveLength(3);
    for (const switchHistory of [enableHistory, disableHistory, enableHistory]) {
      switchHistory(dst.env);
      for (const id of [topic, index]) expect(getMemory(dst.env, id)).not.toBeNull();
    }
    dst.env.db.exec(change === 'update' ? "UPDATE fact SET content='changed' WHERE id='a'" : "DELETE FROM fact WHERE id='a'");
    for (const id of [index, topic]) expect(getMemory(dst.env, id)).toBeNull();
    expect(await dst.service.rollbackImport(String(result.rollbackId))).toMatchObject({ ok: true, removed: 3 });
    for (const id of [index, topic]) expect(getStoredMemory(dst.env, id)).toBeNull();
    expect(dst.env.db.prepare('SELECT * FROM derived_sources').all()).toEqual([]);
    expect(dst.env.db.prepare('SELECT * FROM links').all()).toEqual([]);
    if (change === 'update') expect(getMemory(dst.env, 'a')?.content).toBe('changed');
    service.rebuildMirrorNow();
    env.db.exec("UPDATE fact SET is_sensitive=1 WHERE id='a'");
    expect(JSON.stringify(service.exportAll())).not.toContain('原始记录a');
  } finally {
    dst.service.stopMirror(false);
    dst.env.close();
  }
});

it('undo of a cold fold withdraws its downstream project index without history', async () => {
  const { env, service } = rt;
  const updatedAt = Date.now() - 300 * 86400000;
  for (const id of ['a', 'b']) insertMemory(env, entry({ id, content: `原文${id}`, project: 'alpha', updatedAt }));
  service.config.dream.enabled = true;
  const topic = service.consolidate('human').topicId!;
  const [index] = rebuild();
  expect(getMemory(env, index)?.content).toContain(topic);
  const undo = service.undoList().find(row => row.action === 'dream.merge' && row.target === topic)!;
  expect((await service.undo(undo.id, 'human')).ok).toBe(true);
  expect(getMemory(env, index)).toBeNull();
  for (const id of ['a', 'b']) expect(getMemory(env, id)).toMatchObject({ status: 'active', content: `原文${id}` });
});

it('project index undo restores the prior binding and does not overwrite a manual note', async () => {
  const { env, service } = rt;
  insertMemory(env, entry({ level: 'project', section: 'distilled', id: 'note', project: 'alpha', content: 'original' }));
  insertMemory(env, entry({ level: 'topic', id: 't1', project: 'alpha', content: 'first' }));
  const [id] = rebuild();
  insertMemory(env, entry({ level: 'topic', id: 't2', project: 'alpha', content: 'second' }));
  expect(rebuild()).toEqual([id]);
  const undo = service.undoList().find(u => u.action === 'dream.status' && u.target === id)!;
  expect((await service.undo(undo.id, 'human')).ok).toBe(true);
  expect(getMemory(env, id)?.content).toContain('first');
  expect(getMemory(env, id)?.content).not.toContain('second');
  expect(getMemory(env, 'note')?.content).toBe('original');
  reviseMemory(env, 't1', { status: 'stale' }, 'human');
  expect(getMemory(env, id)).toBeNull();
});
