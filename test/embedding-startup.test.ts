import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openService } from "../src/host/index";
import { readSettings, writeSettings } from "../src/host/location";
import { installLocalModel, localModelStatus, LOCAL_MODEL_ID } from "../src/store/local-model";
import { setEmbeddingProvider, resetBackendDetection } from "../src/store/vector";

let dir: string;
let runtime: ReturnType<typeof openService> | undefined;
const request = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 2, 3] }] })));
const remote = { baseUrl: "https://example.invalid/v1", model: "embed", dimensions: 3, enabled: true };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weave-provider-"));
  vi.stubEnv("MEMWEAVE_VECTOR_BACKEND", "builtin");
  vi.stubEnv("MEMWEAVE_EMBEDDING_DISCOVERY", "1");
  vi.stubEnv("OPENAI_API_KEY", "unused");
  vi.stubGlobal("fetch", request.mockClear());
  resetBackendDetection();
});
afterEach(async () => {
  await runtime?.service.flushVectorWork();
  runtime?.env.close();
  runtime = undefined;
  setEmbeddingProvider(null);
  resetBackendDetection();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each(["cloud", "local", "explicit", undefined])("历史外部来源 %s 保留配置、无探测或正文外发", async source => {
  writeSettings(dir, { embedding: { ...remote, source } });
  const saved = readSettings(dir);
  runtime = openService(dir);
  await runtime.service.flushVectorWork();
  await runtime.service.recallAsync("private text");
  expect(runtime.service.getEmbeddingProvider()).toBeNull();
  expect(runtime.service.status().embeddingDiscovery?.message).toContain("待确认");
  expect(readSettings(dir)).toEqual(saved);
  expect(request).not.toHaveBeenCalled();
});

it("手动确认外部后可重启复用，显式关闭不会重新发现", async () => {
  runtime = openService(dir, { embedding: { enabled: false } });
  expect(request).not.toHaveBeenCalled();
  expect((await runtime.service.applyEmbeddingConfig(remote)).ok).toBe(true);
  await runtime.service.flushVectorWork();
  runtime.env.close();
  runtime = openService(dir);
  const provider = runtime.service.getEmbeddingProvider()!;
  expect(provider.model).toBe(remote.model);
  await provider.generate("authorized");
  expect(request).toHaveBeenCalledTimes(2);
  await runtime.service.applyEmbeddingConfig({ enabled: false });
  await expect(provider.generate("revoked")).rejects.toThrow("disabled");
  expect(request).toHaveBeenCalledTimes(2);
  expect(runtime.service.scheduleEmbeddingDiscovery()).toBeNull();
  expect(runtime.service.getEmbeddingProvider()).toBeNull();
});

it("关闭期间返回的发现结果失效", async () => {
  request.mockImplementationOnce(async () => new Response(JSON.stringify({data:[{id:"bge-test"}]})));
  runtime = openService(dir);
  await runtime.service.applyEmbeddingConfig({ enabled: false });
  await runtime.service.flushVectorWork();
  expect(runtime.service.getEmbeddingProvider()).toBeNull();
  expect(runtime.service.config.embedding?.enabled).toBe(false);
});

it.runIf(process.env.MEMWEAVE_TEST_BGE_DIR)("真实 BGE 离线导入、自动启用、并发推理及重启", async () => {
  const base = process.env.MEMWEAVE_TEST_BGE_DIR!;
  const offlineDir = localModelStatus(base, LOCAL_MODEL_ID).installed ? join(base, "models", LOCAL_MODEL_ID) : base;
  const installed = await installLocalModel({ dataDir: dir, offlineDir });
  expect(installed.ok, installed.message).toBe(true);
  expect(localModelStatus(dir).integrity).toBe("verified");
  runtime = openService(dir);
  const provider = runtime.service.getEmbeddingProvider()!;
  expect(provider.model).toBe(LOCAL_MODEL_ID);
  const [query, hit, miss] = await Promise.all(["交付前要做什么", "发布前必须跑回归", "今天晚餐吃面条"].map(t => provider.generate(t)));
  expect(query.length).toBe(512);
  const score = (v: Float32Array) => query.reduce((n, x, i) => n + x * v[i], 0);
  expect(score(hit)).toBeGreaterThan(score(miss));
  expect(localModelStatus(dir).runtime).toBe("ready");
  await runtime.service.flushVectorWork();
  runtime.env.close();
  runtime = openService(dir);
  expect(runtime.service.getEmbeddingProvider()?.model).toBe(LOCAL_MODEL_ID);
  expect(request).not.toHaveBeenCalled();
}, 30000);
