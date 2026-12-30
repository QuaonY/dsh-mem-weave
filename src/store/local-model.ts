/**
 * 可选的真语义模型（本地 ONNX），由设置页「一键下载」安装到数据目录。
 * 模型权重（20+ MB 起）不随包：首次联网下载到数据目录，之后完全离线。
 * 推理内核（@huggingface/transformers + onnxruntime 五平台原生库）随包放在 lib/vendor/；
 * 包内没有或加载失败时退回 node_modules，不可用时报告错误，不自动换模型。
 * 目录结构（与 transformers.js 的 localModelPath 约定一致）：
 *   <dataDir>/models/<modelId>
 *     config.json  tokenizer.json  tokenizer_config.json  special_tokens_map.json
 *     onnx/model_quantized.onnx
 *     manifest.json   ← 安装完成才写；记录每个文件的大小与 sha256，之后用来校验
 */
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdtempSync, readSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { EmbeddingProvider } from "./vector";
import { bundledVendorDir } from "./vendor-path";

/** 设置页「向量来源」里的第三项 */
import { embeddingFingerprint } from "./vector-generation";

export const LOCAL_MODEL_PROVIDER = "local-model";
/** 默认模型（中文小模型，512 维，int8 量化后约 23 MB） */
export const LOCAL_MODEL_ID = "bge-small-zh-v1.5";

export interface LocalModelSpec {
  id: string;
  /** Hugging Face 上的 ONNX 转换仓库 */
  repo: string;
  revision?: string;
  hashes?: Record<string, string>;
  dimensions: number;
  /** 参考体积（下载前估算进度用；实际以 Content-Length 为准） */
  approxBytes: number;
  /** 语言倾向：给界面排序与提示用 */
  langs: "zh" | "en" | "multi";
  /**
   * 建议的最低内存（GB）。不是模型文件大小：
   * 跑起来还要算上 onnxruntime 本身、反量化后的浮点权重与词表，实测峰值约为文件体积的 6–10 倍。
   * 设置页在下载前就把这个数字摆出来，免得 4 GB 机器下完 560 MB 的模型才发现跑不动。
   */
  ramGb: number;
  /** 一句话说明（英文技术描述；中文文案在 i18n 里按 id 映射） */
  note: string;
}

export const LOCAL_MODEL_REVISION = "75c43b069aac4d136ba6bc1122f995fedcfd2781";

/** 可下载的模型清单。加到这里的模型会直接出现在设置页下拉里。 */
export const LOCAL_MODELS: LocalModelSpec[] = [
  {
    id: "bge-small-zh-v1.5",
    repo: "Xenova/bge-small-zh-v1.5",
    revision: LOCAL_MODEL_REVISION,
    hashes: {
      "config.json": "d4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f",
      "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
      "tokenizer_config.json": "e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a",
      "special_tokens_map.json": "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
      "onnx/model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc"
    },
    dimensions: 512,
    approxBytes: 24451175,
    langs: "zh",
    ramGb: 4,
    note: "BAAI BGE small (Chinese), 512d, ~0.4 GB RAM at runtime",
  },
  {
    id: "all-MiniLM-L6-v2",
    repo: "Xenova/all-MiniLM-L6-v2",
    dimensions: 384,
    approxBytes: 23685172,
    langs: "en",
    ramGb: 4,
    note: "SentenceTransformers MiniLM, 384d, English, ~0.4 GB RAM",
  },
  {
    id: "multilingual-e5-small",
    repo: "Xenova/multilingual-e5-small",
    dimensions: 384,
    approxBytes: 135380000,
    langs: "multi",
    ramGb: 6,
    note: "Microsoft E5 small, 384d, 100+ languages, ~0.8 GB RAM",
  },
  {
    id: "bge-m3",
    repo: "Xenova/bge-m3",
    dimensions: 1024,
    approxBytes: 586800000,
    langs: "multi",
    ramGb: 8,
    note: "BAAI BGE-M3, 1024d, strong zh/en, large, ~2 GB RAM",
  },
];

export const LOCAL_MODEL_DIMENSIONS = LOCAL_MODELS[0].dimensions;

export function getLocalModel(id?: string): LocalModelSpec {
  return LOCAL_MODELS.find((m) => m.id === id) ?? LOCAL_MODELS[0];
}

/** 国内网络常需要镜像；可用 MEMWEAVE_MODEL_ENDPOINT 覆盖 */
export const DEFAULT_MODEL_ENDPOINT = "https://huggingface.co";
/** 可显式指定的镜像，不自动请求 */
export const MIRROR_MODEL_ENDPOINT = "https://hf-mirror.com";
export const MODEL_ENDPOINT_ENV = "MEMWEAVE_MODEL_ENDPOINT";

/**
 * 连接超时：只等响应头，8 秒没动静就放弃这个源。
 * 只访问指定源，避免向未选择的第三方镜像发请求。
 */
const CONNECT_TIMEOUT_MS = 8000;

class ConnectTimeout extends Error {
  constructor(urls: string[]) {
    super("连接超时：" + urls.join(" / "));
    this.name = "ConnectTimeout";
  }
}

/** 需要下载的文件（相对模型目录） */
export const LOCAL_MODEL_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "special_tokens_map.json",
  "onnx/model_quantized.onnx",
] as const;

export interface LocalModelStatus {
  provider: typeof LOCAL_MODEL_PROVIDER;
  id: string;
  dimensions: number;
  approxBytes: number;
  langs: LocalModelSpec["langs"];
  /** 建议最低内存（GB，含推理运行时与词表常驻） */
  ramGb: number;
  /** 目录（给用户看，也方便手动放文件） */
  dir: string;
  installed: boolean;
  revision?: string;
  integrity: "missing" | "invalid" | "verified" | "legacy";
  runtime: "idle" | "loading" | "ready" | "failed";
  /** 已下载字节数与文件数 */
  bytes: number;
  files: number;
  totalFiles: number;
  /** 正在下载：当前文件名 + 已完成文件数 */
  downloading: boolean;
  /** 本进程里正在装（与 downloading 的区别：下载中断后 .download.json 还在，但没人在跑） */
  installing: boolean;
  currentFile?: string;
  doneFiles?: number;
  /** 进度：已完成字节 / 预估总字节（0–1 用在进度条上） */
  bytesDone?: number;
  bytesTotal?: number;
  error?: string;
}

export function localModelRoot(dataDir: string): string {
  return join(dataDir, "models");
}

export function localModelDir(dataDir: string, id = LOCAL_MODEL_ID): string {
  return join(localModelRoot(dataDir), getLocalModel(id).id);
}

interface Manifest {
  id: string;
  provider: string;
  dimensions: number;
  revision?: string;
  installedAt: number;
  files: Record<string, { size: number; sha256: string }>;
}

interface Progress {
  model: string;
  file?: string;
  doneFiles?: number;
  bytesDone?: number;
  bytesTotal?: number;
  at?: number;
}

/**
 * 后台安装任务：RPC 立即返回，下载在后台跑；状态通过 .download.json 反映。
 * 放在文件靠前的位置，好让 localModelStatus 也能读到「本进程是否在装」——
 * 只靠 .download.json 会有一个盲区：点了下载、第一个文件还没开始写的几百毫秒里
 * 界面上什么都看不到，用户就以为按钮没反应。
 */
const installJobs = new Map<string, Promise<unknown>>();
const installErrors = new Map<string, string>();

function jobKey(dataDir: string, id: string): string {
  return resolve(localModelDir(dataDir, id));
}

/** 某个模型是否正在下载（进程内判断；跨进程以 .download.json 为准） */
export function localModelInstalling(dataDir: string, id?: string): boolean {
  return installJobs.has(jobKey(dataDir, getLocalModel(id).id));
}

/** 最近一次安装失败的原因（重新下载时清空） */
export function localModelLastError(dataDir: string, id?: string): string | undefined {
  return installErrors.get(jobKey(dataDir, getLocalModel(id).id));
}

function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  } catch {
    return null;
  }
}

function readProgress(dir: string): Progress | null {
  try {
    return JSON.parse(readFileSync(join(dir, ".download.json"), "utf8")) as Progress;
  } catch {
    return null;
  }
}

/** 进度文件多久没更新就算过期（下载中断 / 进程被杀，别一直显示「下载中」） */
const PROGRESS_TTL_MS = 3 * 60 * 1000;

/** 模型是否装好：有 manifest，且清单里的文件都在、大小对得上 */
export function localModelStatus(dataDir: string, id = LOCAL_MODEL_ID): LocalModelStatus {
  const spec = getLocalModel(id);
  const dir = localModelDir(dataDir, spec.id);
  const manifest = readManifest(dir);
  const rawProgress = readProgress(dir);
  const installing = localModelInstalling(dataDir, spec.id);
  // 只有本进程在装，或进度文件是新鲜的，才算「下载中」；
  // 否则昨天中断留下的 .download.json 会让设置页永远停在某个百分比。
  const progress =
    rawProgress && (installing || Date.now() - (rawProgress.at ?? 0) < PROGRESS_TTL_MS) ? rawProgress : null;
  const base: LocalModelStatus = {
    provider: LOCAL_MODEL_PROVIDER,
    id: spec.id,
    dimensions: spec.dimensions,
    approxBytes: spec.approxBytes,
    langs: spec.langs,
    ramGb: spec.ramGb,
    dir,
    installed: false,
    revision: spec.revision ?? manifest?.revision,
    integrity: existsSync(join(dir, "manifest.json")) ? "invalid" : "missing",
    runtime: runtimeState.get(resolve(dir)) ?? "idle",
    bytes: 0,
    files: 0,
    totalFiles: LOCAL_MODEL_FILES.length,
    downloading: Boolean(progress) || installing,
    installing,
    currentFile: progress?.file,
    doneFiles: progress?.doneFiles,
    bytesDone: progress?.bytesDone,
    bytesTotal: progress?.bytesTotal ?? spec.approxBytes,
  };
  if (!manifest) {
    let bytes = 0;
    for (const rel of LOCAL_MODEL_FILES) {
      try {
        bytes += statSync(join(dir, rel)).size;
      } catch {
        // 还没下到
      }
    }
    return { ...base, bytes };
  }
  let bytes = 0;
  let files = 0;
  if (manifest.id !== spec.id || manifest.provider !== LOCAL_MODEL_PROVIDER || manifest.dimensions !== spec.dimensions ||
      !manifest.files || Object.keys(manifest.files).length !== LOCAL_MODEL_FILES.length ||
      (spec.revision && manifest.revision && manifest.revision !== spec.revision)) {
    return { ...base, error: "模型安装清单无效或版本不匹配" };
  }
  for (const rel of LOCAL_MODEL_FILES) {
    const meta = manifest.files[rel];
    if (!meta || !/^[a-f0-9]{64}$/.test(meta.sha256) || (spec.hashes && spec.hashes[rel] !== meta.sha256)) {
      return { ...base, bytes, files, error: "模型清单校验失败：" + rel };
    }
    try {
      const st = statSync(join(dir, rel));
      if (!st.isFile() || !st.size || st.size !== meta.size) return { ...base, bytes, files, error: "文件大小与安装清单不一致：" + rel };
      if (hashFile(join(dir, rel), st) !== meta.sha256) return { ...base, bytes, files, error: "SHA256 校验失败：" + rel };
      bytes += st.size;
      files += 1;
    } catch {
      return { ...base, bytes, files, error: "缺少文件：" + rel };
    }
  }
  return { ...base, installed: true, integrity: spec.hashes ? "verified" : "legacy", bytes, files, downloading: Boolean(progress) };
}

// 状态轮询复用未变化文件的摘要；分块读取，避免大模型整文件常驻。
const verified = new Map<string, { stamp: string; digest: string }>();
function hashFile(path: string, st = statSync(path)): string {
  const stamp = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
  const cached = verified.get(path);
  if (cached?.stamp === stamp) return cached.digest;
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(Math.min(st.size, 1024 * 1024));
  const fd = openSync(path, "r");
  try {
    let n;
    while ((n = readSync(fd, buf)) > 0) hash.update(buf.subarray(0, n));
  } finally { closeSync(fd); }
  const digest = hash.digest("hex");
  verified.set(path, { stamp, digest });
  return digest;
}

function modelEndpoint(env: Record<string, string | undefined> = process.env): string {
  return (env[MODEL_ENDPOINT_ENV] ?? "").trim().replace(/\/+$/, "") || DEFAULT_MODEL_ENDPOINT;
}

/** HF 直链：<endpoint>/<repo>/resolve/<rev>/<file> */
export function modelFileUrl(
  file: string,
  opts: { endpoint?: string; repo?: string; revision?: string } = {},
): string {
  const endpoint = (opts.endpoint ?? DEFAULT_MODEL_ENDPOINT).replace(/\/+$/, "");
  const repo = opts.repo ?? LOCAL_MODELS[0].repo;
  const revision = opts.revision ?? LOCAL_MODELS.find(m => m.repo === repo)?.revision ?? "main";
  return endpoint + "/" + repo + "/resolve/" + revision + "/" + file;
}

export interface InstallLocalModelOptions {
  dataDir: string;
  /** 模型 id（来自 LOCAL_MODELS）；缺省用默认模型 */
  modelId?: string;
  /** 覆盖下载源（镜像、内网缓存） */
  endpoint?: string;
  /** 仅从该目录复制清单文件，绝不回退到下载。 */
  offlineDir?: string;
  fetchImpl?: typeof fetch;
  /** 连接超时毫秒数（测试用；默认 8 秒） */
  connectTimeoutMs?: number;
  /** 每完成一个文件回调一次，便于界面刷新进度 */
  onProgress?: (info: { file: string; index: number; total: number; bytes: number }) => void;
}

function writeProgress(dir: string, p: Progress): void {
  try {
    writeFileSync(join(dir, ".download.json"), JSON.stringify({ ...p, at: Date.now() }), "utf8");
  } catch {
    // 进度写不进去不影响下载
  }
}

type InstallResult = { ok: boolean; message: string; status?: LocalModelStatus };

export async function installLocalModel(opts: InstallLocalModelOptions): Promise<InstallResult> {
  const spec = getLocalModel(opts.modelId);
  if (opts.modelId && opts.modelId !== spec.id) return { ok: false, message: "未知本地模型" };
  const key = jobKey(opts.dataDir, spec.id);
  if (installJobs.has(key)) return { ok: false, message: "此模型正在安装" };
  installErrors.delete(key);
  const job = Promise.resolve().then(() => stageModel(opts, spec)).catch((e: unknown) => ({
    ok: false, message: e instanceof Error ? e.message : String(e),
  })).finally(() => installJobs.delete(key));
  installJobs.set(key, job);
  const result = await job;
  if (!result.ok) installErrors.set(key, result.message);
  return { ...result, status: localModelStatus(opts.dataDir, spec.id) };
}

async function stageModel(opts: InstallLocalModelOptions, spec: LocalModelSpec): Promise<InstallResult> {
  const live = localModelDir(opts.dataDir, spec.id);
  if (opts.offlineDir === undefined && localModelReady(opts.dataDir, spec.id)) {
    rmSync(join(live, ".download.json"), { force: true });
    return { ok: true, message: "模型已安装" };
  }
  const root = localModelRoot(opts.dataDir);
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, ".install-"));
  const backup = stage + ".previous";
  const files: Manifest["files"] = {};
  const bytesTotal = spec.approxBytes;
  let bytesDone = 0;
  try {
    mkdirSync(join(stage, "onnx"));
    mkdirSync(live, { recursive: true });
    for (const [index, file] of LOCAL_MODEL_FILES.entries()) {
      const path = join(stage, file);
      const progress = () => writeProgress(live, { model: spec.id, file, doneFiles: index, bytesDone, bytesTotal });
      progress();
      if (opts.offlineDir !== undefined) {
        if (!opts.offlineDir.trim()) throw new Error("离线目录不能为空");
        copyFileSync(join(opts.offlineDir, file), path);
        bytesDone += statSync(path).size;
      } else {
        const endpoint = opts.endpoint ?? modelEndpoint();
        const url = modelFileUrl(file, { repo: spec.repo, endpoint, revision: spec.revision });
        await downloadFile(opts.fetchImpl ?? globalThis.fetch, url, path, delta => {
          bytesDone += delta;
          progress();
        }, opts.connectTimeoutMs);
      }
      const size = statSync(path).size;
      const sha256 = hashFile(path);
      if (!size || (spec.hashes && spec.hashes[file] !== sha256)) throw new Error("SHA256 校验失败：" + file);
      files[file] = { size, sha256 };
      opts.onProgress?.({ file, index: index + 1, total: LOCAL_MODEL_FILES.length, bytes: size });
    }
    const manifest: Manifest = { id: spec.id, provider: LOCAL_MODEL_PROVIDER, dimensions: spec.dimensions,
      revision: spec.revision, installedAt: Date.now(), files };
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));
    const pipe = await loadPipeline(stage);
    try { await infer(pipe, "MemWeave embedding probe", spec.dimensions); }
    finally { await pipe.dispose?.(); }
    rmSync(join(live, ".download.json"), { force: true });
    // Windows 上 ORT 释放文件句柄可能晚于 dispose。在换出旧目录之前完成重试。
    const ready = stage + ".ready";
    for (let attempt = 0; ; attempt++) {
      try { await rename(stage, ready); break; }
      catch (e) {
        if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
        await new Promise(done => setTimeout(done, 20 * 2 ** attempt));
      }
    }
    try {
      renameSync(live, backup);
      try { renameSync(ready, live); }
      catch (e) { renameSync(backup, live); throw e; }
    } finally { rmSync(ready, { recursive: true, force: true }); }
    invalidatePipeline(live);
    try { rmSync(backup, { recursive: true, force: true }); } catch { /* 保留旧副本 */ }
    return { ok: true, message: "已安装 " + spec.id };
  } finally {
    try { rmSync(join(live, ".download.json"), { force: true }); } catch { /* best effort */ }
    rmSync(stage, { recursive: true, force: true });
    for (const rel of LOCAL_MODEL_FILES) verified.delete(join(stage, rel));
  }
}

async function downloadFile(doFetch: typeof fetch, url: string, dest: string, onChunk: (n: number) => void,
  connectTimeoutMs = CONNECT_TIMEOUT_MS): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), connectTimeoutMs);
  let res: Response;
  try { res = await doFetch(url, { signal: controller.signal }); }
  catch (e) { if (controller.signal.aborted) throw new ConnectTimeout([url]); throw e; }
  finally { clearTimeout(timer); }
  if (!res.ok || !res.body) throw new Error("下载失败 HTTP " + res.status);
  if (res.headers.get("content-type")?.includes("text/html")) throw new Error("下载源返回网页");
  const reader = res.body.getReader();
  const fd = openSync(dest, "w");
  try {
    for (;;) {
      const idle = setTimeout(() => controller.abort(), 60000);
      const { done, value } = await reader.read().finally(() => clearTimeout(idle));
      if (done) break;
      if (writeSync(fd, value) !== value.byteLength) throw new Error("模型文件写入不完整");
      onChunk(value.byteLength);
    }
  } finally { controller.abort(); closeSync(fd); }
}

/**
 * 启动下载并立即返回。
 * 设置页要用它：如果 RPC 一直等到下载完才 resolve，界面在几十秒里拿不到任何
 * 反馈（有的宿主还会把同命名空间的请求排队，连进度查询都一起卡住）
 * 用户看到的就是「点了没反应」。所以下载放后台，进度走 .download.json。
 */
export function startLocalModelInstall(opts: InstallLocalModelOptions): {
  ok: boolean;
  started: boolean;
  message: string;
} {
  const spec = getLocalModel(opts.modelId);
  const key = jobKey(opts.dataDir, spec.id);
  if (opts.modelId && opts.modelId !== spec.id) return { ok: false, started: false, message: "未知模型" };
  if (installJobs.has(key)) return { ok: true, started: false, message: "这个模型正在下载中" };
  // 先落一次进度：第一次轮询就能看到「downloading」，不用等下第一个文件
  try {
    const dir = localModelDir(opts.dataDir, spec.id);
    mkdirSync(join(dir, "onnx"), { recursive: true });
    writeProgress(dir, {
      model: spec.id,
      file: LOCAL_MODEL_FILES[0],
      bytesDone: 0,
      bytesTotal: spec.approxBytes,
    });
  } catch {
    // 目录建不出来下面 installLocalModel 会返回明确错误
  }
  void installLocalModel(opts);
  return { ok: true, started: true, message: "已开始下载 " + spec.id };
}

/** 删除本地模型（设置页「删除模型」） */
export function removeLocalModel(dataDir: string, id?: string): { ok: boolean; message: string } {
  if (id && getLocalModel(id).id !== id) return { ok: false, message: "未知模型" };
  if (localModelInstalling(dataDir, id)) return { ok: false, message: "此模型正在安装" };
  const dir = localModelDir(dataDir, id);
  try {
    invalidatePipeline(dir);
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, message: "已删除本地模型文件" };
  } catch (e) {
    return { ok: false, message: "删除失败：" + String(e) };
  }
}

/** 包内没带时退回 node_modules 用的包名，单独存一个变量：避免打包器把它当成静态依赖 */
const TRANSFORMERS_PACKAGE = "@huggingface/transformers";

type TransformersModule = {
  env: { allowRemoteModels: boolean; allowLocalModels: boolean; localModelPath: string; version?: string };
  pipeline: (task: string, model: string, options: Record<string, unknown>) => Promise<unknown>;
};

async function loadTransformers(): Promise<TransformersModule> {
  // 随包自带（lib/vendor/）优先；没有或加载失败再走 node_modules（用户自行安装的）
  const vendorDir = bundledVendorDir();
  if (vendorDir) {
    const entry = join(vendorDir, "node_modules", "@huggingface", "transformers", "dist", "transformers.node.mjs");
    try {
      return (await import(pathToFileURL(entry).href)) as TransformersModule;
    } catch {
      // 退回 node_modules
    }
  }
  return (await import(TRANSFORMERS_PACKAGE)) as TransformersModule;
}

/** 推理组件是否可用；加载失败时给一句能照做的提示，而不是一个栈 */
export async function transformersAvailable(): Promise<{ ok: boolean; version?: string; message?: string }> {
  try {
    const mod = await loadTransformers();
    return { ok: true, version: mod?.env?.version };
  } catch (e) {
    return {
      ok: false,
      message:
        "本地模型推理组件加载失败（插件包内的 lib/vendor/ 可能不完整，重新安装插件即可），也可以改用外部 embedding 服务。" +
        (e instanceof Error ? " " + e.message : ""),
    };
  }
}

type Pipeline = {
  (text: string, options: Record<string, unknown>): Promise<{ data: Float32Array }>;
  dispose?(): Promise<void>;
};
const runtimeState = new Map<string, LocalModelStatus["runtime"]>();
const pipelines = new Map<string, { fingerprint: string; loading: Promise<Pipeline>; active: number; retired: boolean }>();

const dtype = "q8";
const inferenceOptions = { pooling: "mean", normalize: true };
function localFingerprint(dir: string, spec: LocalModelSpec) {
  const manifest = readManifest(dir);
  const digest = (file: string) => manifest?.files?.[file]?.sha256 ?? spec.hashes?.[file];
  return embeddingFingerprint({ provider: LOCAL_MODEL_PROVIDER, model: spec.id, dimensions: spec.dimensions,
    revision: spec.revision ?? manifest?.revision, weightsSha256: digest("onnx/model_quantized.onnx"),
    quantization: dtype, ...inferenceOptions, source: spec.repo,
    preprocessing: JSON.stringify(["raw-v1", ...LOCAL_MODEL_FILES.map(digest)]) })!;
}

async function loadPipeline(dir: string): Promise<Pipeline> {
  const mod = await loadTransformers();
  // 使用绝对路径，避免并发初始化不同库时相互改写全局 localModelPath。
  return await mod.pipeline("feature-extraction", resolve(dir).replaceAll("\\", "/"), {
    dtype, local_files_only: true,
  }) as Pipeline;
}

async function infer(pipe: Pipeline, text: string, dims: number): Promise<Float32Array> {
  const out = await pipe(text, inferenceOptions);
  const data = Float32Array.from(out.data);
  if (data.length !== dims || !data.every(Number.isFinite) || !data.some(n => n !== 0)) {
    throw new Error("本地模型输出维度或数值无效");
  }
  return data;
}

function invalidatePipeline(dir: string): void {
  const key = resolve(dir);
  const entry = pipelines.get(key);
  runtimeState.delete(key);
  if (!entry) return;
  pipelines.delete(key);
  entry.retired = true;
  if (!entry.active) void entry.loading.then(pipe => pipe.dispose?.()).catch(() => {});
}

export function createLocalModelEmbeddingProvider(opts: {
  dataDir: string; modelId?: string; dimensions?: number;
}): EmbeddingProvider & { dispose(): void; warmup(): Promise<void> } {
  const spec = getLocalModel(opts.modelId);
  if ((opts.modelId && spec.id !== opts.modelId) || (opts.dimensions != null && opts.dimensions !== spec.dimensions)) {
    throw new Error("本地模型或维度不匹配");
  }
  const key = jobKey(opts.dataDir, spec.id);
  const fingerprint = localFingerprint(key, spec);
  let closed = false;
  return {
    fingerprint,
    dimensions: spec.dimensions,
    provider: LOCAL_MODEL_PROVIDER,
    model: spec.id,
    dispose() { closed = true; invalidatePipeline(key); },
    async warmup() { await this.generate("MemWeave embedding probe"); },
    async generate(text) {
      if (closed) throw new Error("本地模型已关闭");
      if (fingerprint !== localFingerprint(key, spec)) throw new Error("本地模型已切换");
      if (pipelines.get(key)?.fingerprint !== fingerprint) invalidatePipeline(key);
      let entry = pipelines.get(key);
      if (!entry) {
        if (!localModelReady(opts.dataDir, spec.id)) throw new Error("本地权重未通过校验");
        runtimeState.set(key, "loading");
        entry = { fingerprint, loading: loadPipeline(key), active: 0, retired: false };
        pipelines.set(key, entry);
      }
      entry.active++;
      try {
        const pipe = await entry.loading;
        if (entry.retired || closed) throw new Error("本地模型已切换");
        const result = await infer(pipe, text, spec.dimensions);
        if (entry.retired || closed) throw new Error("本地模型已切换");
        runtimeState.set(key, "ready");
        return result;
      } catch (e) {
        if (pipelines.get(key) === entry) {
          invalidatePipeline(key);
          runtimeState.set(key, "failed");
        }
        throw e;
      } finally {
        if (--entry.active === 0 && entry.retired) void entry.loading.then(pipe => pipe.dispose?.()).catch(() => {});
      }
    },
  };
}

/** 模型文件是否齐（provider 创建前先查一次，省得跑到第一次写入才报错） */
export function localModelReady(dataDir: string, id?: string): boolean {
  const spec = getLocalModel(id);
  if (id && spec.id !== id) return false;
  return (
    localModelStatus(dataDir, spec.id).installed &&
    existsSync(join(localModelDir(dataDir, spec.id), "onnx/model_quantized.onnx"))
  );
}

/** 列出所有可下载模型的状态（设置页下拉用） */
export function listLocalModels(dataDir: string): LocalModelStatus[] {
  return LOCAL_MODELS.map((m) => localModelStatus(dataDir, m.id));
}
