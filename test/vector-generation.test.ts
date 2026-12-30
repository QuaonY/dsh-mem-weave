import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultConfig, WeaveService } from "../src/host/service";
import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import { forgetMemory, insertMemory, reviseMemory } from "../src/store/dao";
import { getQueueStatus, pruneCompletedJobs, retryFailedJobs, runVectorWorker } from "../src/store/vector-worker";
import { getVectorGeneration, getVectorStats, resetBackendDetection, rollbackVectorIndex, searchVectorsAsync,
  setVectorConfig, type EmbeddingProvider } from "../src/store/vector";
import { needsReindex, updateEmbeddingConfig, searchSimilar, getVectorConfig } from "../src/store/vector";
import { createHttpEmbeddingProvider } from "../src/store/embedding";
import { createLocalModelEmbeddingProvider, localModelReady } from "../src/store/local-model";
import { loadOptionalDep, setOptionalDepResolver } from "../src/store/vector-loader";

let env: WeaveEnv;
let dir: string;
let service: WeaveService;
const vec = (n: number) => new Float32Array([n, 1 - n]);
const a: EmbeddingProvider = { dimensions: 2, provider: "offline", model: "a", generate: async () => vec(1) };
const b = { ...a, model: "b", generate: async () => vec(0) };
const hits = (n: number) => searchVectorsAsync(env, vec(n), { minScore: 0.99 });
const needs = () => env.db.prepare("SELECT needs_reindex FROM vector_config").get()?.needs_reindex;
function open() {
  env = openWeaveDb(dir);
  ensureSchema(env);
  service = new WeaveService(env, defaultConfig(dir));
}
function add(id: string) {
  const now = Date.now();
  insertMemory(env, { id, level: "fact", content: id, project: null, section: null, keywords: [], importance: 3,
    status: "active", semanticKey: null, confidence: null, validFrom: now, validTo: null, evidence: [], hash: null,
    source: "test", accessCount: 0, tier: "hot", createdAt: now, updatedAt: now });
}
function pause() {
  let release!: (v: Float32Array) => void;
  const pending = new Promise<Float32Array>(r => { release = r; });
  const work = runVectorWorker(env, { ...a, generate: () => pending });
  expect(getQueueStatus(env).processing).toBe(1);
  return () => { release(vec(1)); return work; };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weave-generation-"));
  setOptionalDepResolver(() => { throw Object.assign(new Error("offline"), { code: "MODULE_NOT_FOUND" }); });
  resetBackendDetection();
  open();
  setVectorConfig(env, { ...a, enabled: true });
});
afterEach(() => {
  env.close();
  rmSync(dir, { recursive: true, force: true });
  setOptionalDepResolver(null);
  resetBackendDetection();
});

it("完整指纹逐项触发重建，等价地址及凭据轮换不改变身份", () => {
  const cfg = { ...a, baseUrl: "https://user:secret@EXAMPLE.org:443/v1/?token=secret#secret", apiKey: "secret",
    source: "manual", revision: "r1", weightsSha256: "a".repeat(64), quantization: "q8", pooling: "mean",
    normalize: true, preprocessing: "raw" };
  updateEmbeddingConfig(env, a);
  expect(updateEmbeddingConfig(env, cfg)).toBe(true);
  const rotated = { ...cfg, apiKey: "other", baseUrl: "https://example.org/v1/embeddings" };
  expect(needsReindex(env, rotated)).toBe(false);
  for (const change of [{ revision: "r2" }, { weightsSha256: "b".repeat(64) }, { quantization: "q4" },
    { pooling: "cls" }, { normalize: false }, { preprocessing: "prefix" }, { source: "auto" },
    { baseUrl: "https://example.org/v2" }, { baseUrl: "https://other.org/v1" }]) {
    expect(needsReindex(env, { ...cfg, ...change })).toBe(true);
  }
  setVectorConfig(env, createHttpEmbeddingProvider(cfg));
  expect(getVectorConfig(env)?.fingerprint).toBe(createHttpEmbeddingProvider(rotated).fingerprint);
  for (const table of ["embedding_config", "vector_config"]) {
    expect(JSON.stringify(env.db.prepare(`SELECT * FROM ${table}`).get())).not.toMatch(/secret|example/i);
  }
});

it("关闭向量时清除旧设置中的密钥及 URL 凭据", async () => {
  service.persistSettings({ embedding: { apiKey: "old-secret" } });
  await service.applyEmbeddingConfig({ enabled: false, apiKey: "new-secret",
    baseUrl: "https://user:secret@example.org/v1?token=secret" });
  expect(readFileSync(join(dir, "settings.json"), "utf8")).not.toMatch(/secret|apiKey/);
});

it("宿主同名端点切换重建，密钥轮换复用当前代", async () => {
  add("one");
  const cfg = { provider: "offline", model: "a", dimensions: 2, baseUrl: "https://mock.invalid/v1",
    apiKey: "secret", source: "manual", fetchImpl: async () => Response.json({ embedding: [1, 0] }) };
  try {
    expect(service.configureEmbedding(cfg).ok).toBe(true);
    await service.flushVectorWork();
    const active = getVectorGeneration(env).active;
    expect(active).toBeGreaterThan(0);
    expect(service.configureEmbedding({ ...cfg, apiKey: "rotated" }).ok).toBe(true);
    await service.flushVectorWork();
    expect(getVectorGeneration(env).active).toBe(active);
    expect(service.configureEmbedding({ ...cfg, baseUrl: "https://mock.invalid/v2" }).ok).toBe(true);
    await service.flushVectorWork();
    expect(getVectorGeneration(env).active).toBeGreaterThan(active);
    expect(await hits(1)).toHaveLength(1);
    expect(service.configureEmbedding({ ...cfg, baseUrl: "https://mock.invalid/v2", normalize: false }).ok).toBe(true);
    await service.flushVectorWork();
    expect(getVectorGeneration(env).active).toBeGreaterThan(active + 1);
  } finally { service.configureEmbedding(undefined); }
});

it("同名同维换修订隔离在途查询、任务和回退代", async () => {
  const first = { ...a, revision: "one" };
  const next = { ...a, revision: "two" };
  setVectorConfig(env, first);
  add("one");
  expect((await runVectorWorker(env, first)).succeeded).toBe(1);
  service.rebuildVectorIndexNow();
  let release!: (v: Float32Array) => void;
  const wait = new Promise<Float32Array>(r => { release = r; });
  const slow = { ...first, generate: () => wait };
  const work = runVectorWorker(env, slow);
  const query = searchSimilar(env, "one", { provider: slow });
  expect(getQueueStatus(env).processing).toBe(1);
  setVectorConfig(env, next);
  expect(await hits(1)).toEqual([]);
  expect(service.rebuildVectorIndexNow()).toBe(1);
  expect((await runVectorWorker(env, first)).processed).toBe(0);
  expect((await runVectorWorker(env, next)).succeeded).toBe(1);
  release(vec(1));
  expect((await work).skipped).toBe(1);
  expect(await query).toEqual([]);
  expect(await hits(1)).toHaveLength(1);
  expect(rollbackVectorIndex(env)).toBe(true);
  expect(await hits(1)).toEqual([]);
  setVectorConfig(env, first);
  expect(await hits(1)).toHaveLength(1);
});

it("只读本地 BGE 权重，临时库验证真实向量", async ctx => {
  const dataDir = process.env.MEMWEAVE_TEST_BGE_DIR;
  if (!dataDir) return ctx.skip();
  setOptionalDepResolver(null);
  expect(localModelReady(dataDir)).toBe(true);
  const p = createLocalModelEmbeddingProvider({ dataDir });
  try {
    expect(p.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    setVectorConfig(env, p);
    add("向量检索");
    expect((await runVectorWorker(env, p)).succeeded).toBe(1);
    expect(await searchSimilar(env, "向量检索", { provider: p, minScore: 0.99 })).toHaveLength(1);
  } finally { p.dispose(); }
}, 60000);

it("改写和同模型重建后旧结果不能覆盖较新任务", async () => {
  add("one");
  const old = pause();
  reviseMemory(env, "one", { content: "updated" }, "test");
  await runVectorWorker(env, { ...a, generate: b.generate });
  expect((await old()).skipped).toBe(1);
  expect(await hits(0)).toHaveLength(1);
  expect(service.rebuildVectorIndexNow()).toBe(1);
  const stale = pause();
  expect((await service.rebuildVectorIndex()).enqueued).toBe(1);
  expect((await stale()).skipped).toBe(1);
  expect(getQueueStatus(env).pending).toBe(1);
  expect(needs()).toBe(1);
});

it("另一连接删除正在处理及批内未处理的任务，旧结果和上一代都不能复活它们", async () => {
  add("one"); add("two");
  await runVectorWorker(env, a);
  service.rebuildVectorIndexNow();
  await runVectorWorker(env, a);
  service.rebuildVectorIndexNow();
  const done = pause();
  const writer = openWeaveDb(dir);
  try {
    ensureSchema(writer);
    expect((await runVectorWorker(writer, a, { batchSize: 1 })).succeeded).toBe(1);
    for (const id of ["one", "two"]) forgetMemory(writer, id, "test");
  } finally { writer.close(); }
  expect((await done()).succeeded).toBe(0);
  for (const table of ["memory_embeddings", "vector_stage", "vector_previous", "embedding_jobs"]) {
    expect(env.db.prepare("SELECT * FROM " + table).all()).toEqual([]);
  }
  expect(needs()).toBe(0);
});

it("同维模型隔离；重启回收过期任务，完整发布后可回退", async () => {
  add("one"); add("two");
  await runVectorWorker(env, a);
  const old = getVectorGeneration(env).active;
  setVectorConfig(env, b);
  expect(getVectorStats(env).stale).toBe(2);
  expect(await hits(1)).toEqual([]);
  expect(service.rebuildVectorIndexNow()).toBe(2);
  expect(getVectorStats(env)).toMatchObject({ indexed: 0, stale: 0, pending: 2 });
  expect(env.db.prepare("SELECT count(*) AS n FROM memory_embeddings").get()?.n).toBe(2);
  expect((await runVectorWorker(env, a)).processed).toBe(0);
  await runVectorWorker(env, b, { batchSize: 1 });
  expect(needs()).toBe(1);
  expect(await hits(0)).toEqual([]);
  env.db.exec("UPDATE embedding_jobs SET status='processing',lease_until=1 WHERE status='pending'");
  env.close(); open();
  expect(getQueueStatus(env)).toMatchObject({ done: 1, pending: 1 });
  await runVectorWorker(env, b);
  expect(getVectorGeneration(env)).toMatchObject({ previous: old, building: null });
  expect(needs()).toBe(0);
  expect(await hits(0)).toHaveLength(2);
  expect(rollbackVectorIndex(env)).toBe(true);
  setVectorConfig(env, a);
  expect(await hits(1)).toHaveLength(2);
});

it("写入失败不能标 done，失败重试期间保留可读代，发布异常可再次恢复", async () => {
  add("one");
  await runVectorWorker(env, a);
  service.rebuildVectorIndexNow();
  env.db.exec("CREATE TRIGGER broken BEFORE INSERT ON vector_stage BEGIN SELECT RAISE(ABORT,'disk error'); END");
  const next = { ...a, generate: b.generate };
  expect((await runVectorWorker(env, next, { maxRetries: 1 })).failed).toBe(1);
  expect(pruneCompletedJobs(env, 0)).toBe(0);
  expect(needs()).toBe(1);
  expect(await hits(1)).toHaveLength(1);
  expect(retryFailedJobs(env)).toBe(1);
  env.db.exec("DROP TRIGGER broken; CREATE TRIGGER broken BEFORE INSERT ON memory_embeddings BEGIN SELECT RAISE(ABORT,'publish error'); END");
  await expect(runVectorWorker(env, next)).rejects.toThrow("publish error");
  expect(needs()).toBe(1);
  expect(await hits(1)).toHaveLength(1);
  env.db.exec("DROP TRIGGER broken");
  await runVectorWorker(env, next);
  expect(needs()).toBe(0);
  expect(await hits(0)).toHaveLength(1);
});

it("宿主切换入队失败时回滚配置、队列及提供者", async () => {
  add("one");
  service.setEmbeddingProvider(a);
  try {
    await runVectorWorker(env, a);
    env.db.exec("CREATE TRIGGER broken BEFORE INSERT ON embedding_jobs BEGIN SELECT RAISE(ABORT,'queue error'); END");
    expect(service.configureEmbedding({ provider: "local-hash", dimensions: 384 }).ok).toBe(false);
    expect(service.getEmbeddingProvider()).toBe(a);
    expect(await hits(1)).toHaveLength(1);
    expect(getQueueStatus(env).done).toBe(1);
    expect(needs()).toBe(0);
  } finally { service.setEmbeddingProvider(null); }
});

it("本机 Vectra 查询快照随删除失效", async ctx => {
  setOptionalDepResolver(null);
  const dep = loadOptionalDep("vectra");
  if (!dep.available) return ctx.skip();
  setOptionalDepResolver(id => id === "vectra" ? dep.mod : {});
  resetBackendDetection();
  add("one");
  await runVectorWorker(env, a);
  expect(getVectorStats(env).backend).toBe("vectra");
  expect(await hits(1)).toHaveLength(1);
  forgetMemory(env, "one", "test");
  expect(await hits(1)).toEqual([]);
});

it("在途标敏感、同批次撤回均不会把原文再次发送或写回", async () => {
  add("one"); add("two");
  const calls: string[] = [];
  await runVectorWorker(env, { ...a, async generate(text) {
    calls.push(text);
    env.db.exec("UPDATE fact SET is_sensitive=1");
    return vec(1);
  } });
  expect(calls).toHaveLength(1);
  expect(getVectorStats(env).indexed).toBe(0);
  expect(env.db.prepare("SELECT * FROM embedding_jobs").all()).toEqual([]);
  expect(service.rebuildVectorIndexNow()).toBe(0);
  expect(needs()).toBe(0);
});
