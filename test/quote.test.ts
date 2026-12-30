/**
 * 会话原文旁路测试：多帧 zstd 解压 / 行提取 / mtime 增量索引 / 查询兜底 / 降级
 * 索引在临时目录建库 + 伪造 sessions 目录，不碰真实 $DSH_HOME。
 */
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeRpc } from "../src/host/rpc";

import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { ensureSchema } from "../src/store/migrate";
import {
  decodeZstdConcat,
  extractSessionRows,
  queryQuotes,
  setZstdProbeForTest,
  syncSessionIndex,
  zstdAvailable,
} from "../src/store/quote";
import { WeaveService, defaultConfig } from "../src/host/service";

const nodeRequire = createRequire(import.meta.url);
const zlib = nodeRequire("node:zlib") as {
  zstdCompressSync?: (buf: Uint8Array) => Uint8Array;
  zstdDecompressSync?: (buf: Uint8Array) => Uint8Array;
};

/** 多帧 zstd：宿主就是逐次 flush 追加成多帧文件 */
function compressFrames(chunks: string[]): Buffer {
  if (typeof zlib.zstdCompressSync !== "function") {
    throw new Error("zstdCompressSync unavailable in this Node");
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(zlib.zstdCompressSync!(Buffer.from(c, "utf8")))));
}

function jsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function userLine(seq: number, text: string): string {
  return jsonlLine({ type: "user/message", seq, time: 1, data: { content: [{ type: "text", text }] } });
}

function assistantLine(seq: number, text: string): string {
  return jsonlLine({
    type: "assistant/message",
    seq,
    time: 1,
    data: { message: { role: "assistant", content: [{ type: "text", text }] } },
  });
}

let dir: string;
let sessionsDir: string;
let env: WeaveEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-quote-"));
  sessionsDir = join(dir, "sessions");
  env = openWeaveDb(join(dir, "memweave"));
  ensureSchema(env);
});

afterEach(() => {
  setZstdProbeForTest(undefined);
  env.close();
  rmSync(dir, { recursive: true, force: true });
});

function writeSession(ws: string, sid: string, chunks: string[], mtimeMs?: number): string {
  const sdir = join(sessionsDir, ws, sid);
  mkdirSync(sdir, { recursive: true });
  const file = join(sdir, "session.v4.jsonl.zstd");
  writeFileSync(file, compressFrames(chunks));
  if (mtimeMs !== undefined) {
    const t = new Date(mtimeMs);
    utimesSync(file, t, t);
  }
  return file;
}

describe("多帧 zstd 解压", () => {
  it("拼接帧全部解出（单帧解压只出首帧的对照）", () => {
    const buf = compressFrames(['{"type":"session","id":"s1"}\n', '{"seq":1}\n', '{"seq":2}\n']);
    const out = decodeZstdConcat(buf);
    expect(out).toContain("s1");
    expect(out).toContain('"seq":1');
    expect(out).toContain('"seq":2');
  });

  it("每帧只解一次：不因 libzstd 连带解出后续帧而重复（Linux CI 曾重复成 2 行）", () => {
    const buf = compressFrames(["A1\n", "B2\n", "C3\n"]);
    expect(decodeZstdConcat(buf)).toBe("A1\nB2\nC3\n");
  });

  it("中间帧损坏只丢这一帧，前后帧都在且不重复", () => {
    const a = compressFrames(["A1\n"]);
    const c = compressFrames(["C3\n"]);
    const bad = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff]);
    expect(decodeZstdConcat(Buffer.concat([a, bad, c]))).toBe("A1\nC3\n");
  });

  it("尾帧损坏只丢尾帧", () => {
    const good = compressFrames(['{"type":"session","id":"s1"}\n']);
    const bad = Buffer.concat([good, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff])]);
    const out = decodeZstdConcat(bad);
    expect(out).toBe('{"type":"session","id":"s1"}\n');
  });

  it("zstd 不可用时返回空串", () => {
    setZstdProbeForTest(null);
    expect(zstdAvailable()).toBe(false);
    expect(decodeZstdConcat(compressFrames(["x"]))).toBe("");
  });
});

describe("jsonl 行提取", () => {
  it("只收 user / assistant 正文，seq 保留", () => {
    const jsonl = [
      jsonlLine({ type: "session", id: "s1" }),
      userLine(8, "视频导出要求 1080p"),
      jsonlLine({ type: "system/message", seq: 9, data: { message: { content: [{ type: "text", text: "system noise" }] } } }),
      jsonlLine({ type: "tool/result", seq: 10, data: { message: { content: [{ type: "text", text: "tool noise" }] } } }),
      assistantLine(11, "已记录视频导出要求"),
    ].join("\n");
    const rows = extractSessionRows(jsonl);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ seq: 8, role: "user", text: "视频导出要求 1080p" });
    expect(rows[1]).toMatchObject({ seq: 11, role: "assistant" });
  });

  it("坏行跳过、超长截断", () => {
    const jsonl = ["not-json", userLine(1, "x".repeat(5000))].join("\n");
    const rows = extractSessionRows(jsonl);
    expect(rows).toHaveLength(1);
    expect(rows[0].text.length).toBeLessThanOrEqual(2000);
  });
});

describe("mtime 增量索引", () => {
  it("索引 → 未变跳过 → 变更重索", async () => {
    writeSession("--D-DSH--", "sess-a", [
      jsonlLine({ type: "session", id: "sess-a" }) + "\n",
      userLine(1, "中转站价格核实任务") + "\n",
    ]);
    const r1 = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r1.available).toBe(true);
    expect(r1.indexed).toBe(1);
    expect(r1.rows).toBe(1);

    const r2 = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r2.indexed).toBe(0);
    expect(r2.skipped).toBe(1);

    writeSession("--D-DSH--", "sess-a", [
      jsonlLine({ type: "session", id: "sess-a" }) + "\n",
      userLine(1, "中转站价格核实任务") + "\n",
      assistantLine(2, "已抓取各平台价格页") + "\n",
    ]);
    const r3 = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r3.indexed).toBe(1);
    const count = env.db.prepare("SELECT COUNT(*) AS n FROM session_fts").get() as { n: number };
    expect(Number(count.n)).toBe(2);
  });

  it("超出窗口的旧文件出清索引", async () => {
    const old = Date.now() - 200 * 86400000;
    writeSession("--D-DSH--", "sess-old", [userLine(1, "旧会话内容") + "\n"], old);
    const r1 = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r1.indexed).toBe(0);
    expect(r1.pruned).toBe(0);

    // 先落索引（宽窗口），再收窄窗口 → prune
    await syncSessionIndex(env, { sessionsDir, indexDays: 400, now: old + 86400000 });
    const r3 = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r3.pruned).toBe(1);
    const count = env.db.prepare("SELECT COUNT(*) AS n FROM session_fts").get() as { n: number };
    expect(Number(count.n)).toBe(0);
  });

  it("zstd 不可用或只读库时不动索引", async () => {
    writeSession("--D-DSH--", "sess-b", [userLine(1, "内容") + "\n"]);
    setZstdProbeForTest(null);
    const r = await syncSessionIndex(env, { sessionsDir, indexDays: 90 });
    expect(r.available).toBe(false);
    expect(r.indexed).toBe(0);
  });
});

describe("查询：FTS 前缀 + LIKE 子串兜底", () => {
  it("中文前缀词走 FTS，后缀词走 LIKE 兜底", async () => {
    writeSession("--D-DSH--", "sess-q", [
      userLine(1, "中转站与聚合平台价格核实") + "\n",
      assistantLine(2, "OpenRouter 报价已抓取") + "\n",
    ]);
    await syncSessionIndex(env, { sessionsDir, indexDays: 90 });

    const byPrefix = queryQuotes(env, "中转站");
    expect(byPrefix.length).toBeGreaterThan(0);
    expect(byPrefix[0].text).toContain("中转站");

    const bySuffix = queryQuotes(env, "价格核实");
    expect(bySuffix.length).toBeGreaterThan(0);
    expect(bySuffix[0].sessionId).toBe("sess-q");
  });

  it.each(["_", "%"])("LIKE 兜底把 %s 视为字面量", async (symbol) => {
    writeSession("ws", "literal", [userLine(1, "prefix50X") + "\n", userLine(2, `prefix50${symbol}`)]);
    await syncSessionIndex(env, { sessionsDir });
    expect(queryQuotes(env, `50${symbol}`).map(hit => hit.seq)).toEqual([2]);
  });

  it.each(["%", "_", "!", "-", ".", "+", "/", "@", "#"])('标识符 foo%sbar 不拆词，也不匹配其他分隔符', async (symbol) => {
    const id = `foo${symbol}bar`;
    const texts = ["foo", "bar", "foo bar", "fooXbar", `prefix${id}`, id];
    writeSession("ws", "literal", texts.map((text, i) => userLine(i + 1, text) + "\n"));
    await syncSessionIndex(env, { sessionsDir });
    expect(queryQuotes(env, id, 2).map(hit => hit.seq)).toEqual([5, 6]);
    expect(queryQuotes(env, `${id}missing`)).toEqual([]);
  });

  it("普通关键词保留前缀 OR，混合查询不拆标识符", async () => {
    writeSession("ws", "mixed", [userLine(1, "foo") + "\n", userLine(2, "alphaBeta") + "\n", userLine(3, "foo%bar")]);
    await syncSessionIndex(env, { sessionsDir });
    expect(queryQuotes(env, "foo，alpha").map(hit => hit.seq)).toEqual([1, 2, 3]);
    expect(queryQuotes(env, "foo%bar alpha").map(hit => hit.seq)).toEqual([2, 3]);
  });

  it("FTS 特殊字符不炸、空词返回空", () => {
    expect(queryQuotes(env, ' " OR NOT * ')).toEqual([]);
    expect(queryQuotes(env, "")).toEqual([]);
  });
});

describe("原文保留与同步入口", () => {
  function service() {
    const cfg = defaultConfig(join(dir, "memweave"));
    cfg.quote = { enabled: true, sessionsDir, indexDays: 90 };
    return new WeaveService(env, cfg);
  }

  it("头部 ID 相同的两个分片独立；删除单文件及整目录均出清", async () => {
    const header = '{"id":"real"}\n';
    const file = writeSession("ws", "folder", [header, userLine(1, "alpha")]);
    writeFileSync(join(sessionsDir, "ws", "folder", "session2.jsonl.zst"), compressFrames([header, userLine(2, "beta")]));
    const svc = service();
    expect((await svc.refreshQuoteIndex()).indexed).toBe(2);
    rmSync(file);
    expect(await svc.refreshQuoteIndex()).toMatchObject({ pruned: 1, skipped: 1 });
    expect(svc.quoteLookup("alpha")).toEqual([]);
    expect(svc.quoteLookup("beta")[0].sessionId).toBe("real");
    rmSync(sessionsDir, { recursive: true });
    expect((await svc.refreshQuoteIndex()).pruned).toBe(1);
    expect(env.db.prepare("SELECT * FROM session_fts").all()).toEqual([]);
  });

  it("服务查询按当前原文目录和保留期过滤普通词与标识符", async () => {
    writeSession("ws", "scoped", [userLine(1, "alpha foo%bar")], Date.now() - 2 * 86400000);
    const svc = service();
    await svc.refreshQuoteIndex();
    for (const query of ["alpha", "foo%bar"]) {
      svc.config.quote.sessionsDir = sessionsDir;
      svc.config.quote.indexDays = 90;
      expect(svc.quoteLookup(query)).toHaveLength(1);
      svc.config.quote.sessionsDir = join(dir, "session");
      expect(svc.quoteLookup(query)).toEqual([]);
      svc.config.quote.sessionsDir = sessionsDir;
      svc.config.quote.indexDays = 1;
      expect(svc.quoteLookup(query)).toEqual([]);
    }
  });

  it("收窄保留期后无需同步即可屏蔽 FTS 和 LIKE，随后物理清理", async () => {
    writeSession("ws", "folder", ['{"id":"real"}\n', userLine(1, "alpha 前文尾词")], Date.now() - 2 * 86400000);
    const svc = service();
    await svc.refreshQuoteIndex();
    expect(svc.quoteLookup("尾词")).toHaveLength(1);
    svc.config.quote.indexDays = 1;
    expect(svc.quoteLookup("alpha")).toEqual([]);
    expect(svc.quoteLookup("尾词")).toEqual([]);
    expect((await svc.refreshQuoteIndex()).pruned).toBe(1);
    expect(env.db.prepare("SELECT * FROM session_fts").all()).toEqual([]);
  });

  it("自动首轮无需工具，手动只返回统计，定时器停止后不再同步", async () => {
    writeSession("ws", "auto", [userLine(1, "localonly")]);
    const svc = service();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    const refresh = vi.spyOn(svc, "refreshQuoteIndex");
    const stop = svc.startQuoteSync();
    try {
      vi.advanceTimersByTime(3000);
      expect(refresh).toHaveBeenCalledTimes(1);
      await refresh.mock.results[0].value;
      expect(svc.quoteLookup("localonly")).toHaveLength(1);
      expect(await invokeRpc(svc, "quote/sync", {}, "agent")).toMatchObject({ code: "E_PERM" });
      const result = await invokeRpc(svc, "quote/sync", {}, "human");
      expect(result).toMatchObject({ ok: true, skipped: 1 });
      expect(JSON.stringify(result)).not.toContain("localonly");
      stop();
      vi.advanceTimersByTime(120000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("同实例立即重启：旧扫描保持取消，旧 stop 不影响新定时器", async () => {
    writeSession("ws", "restart", [userLine(1, "restartable")]);
    const svc = service();
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    const stop = svc.startQuoteSync();
    const old = svc.refreshQuoteIndex();
    stop();
    const stopNew = svc.startQuoteSync();
    try {
      stop();
      const refresh = vi.spyOn(svc, "refreshQuoteIndex");
      vi.advanceTimersByTime(3000);
      expect(refresh).toHaveBeenCalledTimes(1);
      const current = refresh.mock.results[0].value;
      expect(current).not.toBe(old);
      expect((await old).reason).toBe("cancelled");
      expect((await current).indexed).toBe(1);
      expect(svc.quoteLookup("restartable")).toHaveLength(1);
    } finally {
      stopNew();
      vi.useRealTimers();
    }
  });

  it("暂停、只读、无租约、扫描中卸载均不写；并发请求共用一次扫描", async () => {
    writeSession("ws", "blocked", [userLine(1, "blocked")]);
    const svc = service();
    svc.paused = true;
    expect((await svc.refreshQuoteIndex()).reason).toBe("paused");
    svc.paused = false;
    const readonly = new WeaveService({ ...env, readonly: true }, svc.config);
    expect((await readonly.refreshQuoteIndex()).reason).toBe("readonly");
    vi.spyOn(svc, "canRunBackground").mockReturnValueOnce(false);
    expect((await svc.refreshQuoteIndex()).reason).toBe("lease");
    const stop = svc.startQuoteSync();
    const job = svc.refreshQuoteIndex();
    expect(svc.refreshQuoteIndex()).toBe(job);
    stop();
    expect((await job).reason).toBe("cancelled");
    expect(env.db.prepare("SELECT * FROM session_files").all()).toEqual([]);
  });
});

describe("服务接线（降级分支）", () => {
  it("enabled=false 时 quoteLookup 恒空，refresh 不建索引", async () => {
    writeSession("--D-DSH--", "sess-s", [userLine(1, "内容") + "\n"]);
    const cfg = defaultConfig(join(dir, "memweave"));
    cfg.quote.enabled = false;
    cfg.quote.sessionsDir = sessionsDir;
    const svc = new WeaveService(env, cfg);
    expect(svc.quoteLookup("内容")).toEqual([]);
    const r = await svc.refreshQuoteIndex();
    expect(r.indexed).toBe(0);
  });

  it("enabled=true 走通：同步后可查；zstd 不可用强制关", async () => {
    writeSession("--D-DSH--", "sess-s2", [userLine(1, "像素风偏好记录") + "\n"]);
    const cfg = defaultConfig(join(dir, "memweave"));
    cfg.quote.enabled = true;
    cfg.quote.sessionsDir = sessionsDir;
    const svc = new WeaveService(env, cfg);
    const r = await svc.refreshQuoteIndex();
    expect(r.indexed).toBe(1);
    expect(svc.quoteLookup("像素风").length).toBeGreaterThan(0);

    setZstdProbeForTest(null);
    const r2 = await svc.refreshQuoteIndex();
    expect(r2.available).toBe(false);
    expect(svc.config.quote.enabled).toBe(false);
    expect(svc.quoteLookup("像素风")).toEqual([]);
  });

  it("renderTurn：关键词有命中不掺原文，两路全空才兜底原文", async () => {
    writeSession("--D-DSH--", "sess-r", [userLine(1, "记忆条目甲 与 ZebraQuote 都在原文里") + "\n"]);
    const cfg = defaultConfig(join(dir, "memweave"));
    cfg.quote.enabled = true;
    cfg.quote.sessionsDir = sessionsDir;
    const svc = new WeaveService(env, cfg);
    await svc.refreshQuoteIndex();
    await svc.remember(
      {
        level: "fact",
        content: "记忆条目甲的结论",
        project: null,
        section: null,
        keywords: [],
        importance: 3,
        semanticKey: null,
        evidence: [],
        tier: "hot",
        validTo: null,
      },
      "human",
    );

    // 关键词有命中 → 即便原文里也有该词，也不掺原文
    const withHits = svc.renderTurn({ sessionId: "s-x", first: false, query: "记忆条目甲", baseline: new Map() });
    expect(withHits.result.segments.some((s) => s.name === "s3-quote" && s.items > 0)).toBe(false);

    // 两路全空 → 兜底原文（ZebraQuote 只在会话原文里出现）
    const noHits = svc.renderTurn({ sessionId: "s-y", first: false, query: "ZebraQuote", baseline: new Map() });
    expect(noHits.result.segments.some((s) => s.name === "s3-quote" && s.items > 0)).toBe(true);
  });
});
