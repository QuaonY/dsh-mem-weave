/**
 * 忆织 MemWeave —— 会话原文旁路
 * 数据源：$DSH_HOME/sessions/<ws>/<sid>/session*.jsonl.zst(d)，一律只读。
 * 宿主写的是多帧 zstd 拼接流，标准解压只出首帧，这里逐帧解出全部 jsonl。
 * 红线：不改写会话日志；zstd 不可用时 quote.enabled 强制关闭；索引只进 session_fts。
 */

import { createRequire } from "node:module";
import { readdir, readFile, lstat } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { join } from "node:path";
import type { WeaveEnv } from "./db";

const nodeRequire = createRequire(import.meta.url);

interface ZstdApi {
  zstdDecompressSync?: (buf: Uint8Array) => Uint8Array;
}

type ZstdFn = (buf: Uint8Array) => Uint8Array;

let zstdFn: ZstdFn | null | undefined;

/** zstd 运行时探测：zlib.zstdDecompressSync 是否存在（探测一次缓存） */
export function zstdAvailable(): boolean {
  if (zstdFn === undefined) {
    try {
      const zlib = nodeRequire("node:zlib") as ZstdApi;
      zstdFn = typeof zlib.zstdDecompressSync === "function" ? (zlib.zstdDecompressSync as ZstdFn) : null;
    } catch {
      zstdFn = null;
    }
  }
  return zstdFn !== null;
}

/** 仅测试用：覆写探测结果（null = 不可用） */
export function setZstdProbeForTest(fn: ZstdFn | null | undefined): void {
  zstdFn = fn;
}

// ---------- 多帧 zstd 解压 ----------

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 一帧最多向后合并几段：防止压缩数据里大量假魔数时退化成平方级 */
const MAX_FRAME_SPANS = 64;

/**
 * 解压「多帧 zstd 拼接」文件内容：按帧魔数切分，逐帧独立解压拼接。
 * 每次只解 [本帧起点, 下一个魔数) 这一段，不把后面的帧带进去：
 * 不同 Node / libzstd 版本对「输入里带着后续帧」的处理不一样，有的会把后续帧一起解出来（内容重复）
 * 有的遇到后面损坏的帧会整段报错。压缩数据里碰巧出现魔数字节时，这一段解不开，就并上下一段再试。
 * 单帧解压失败跳过该帧，不整体失败（宿主正写入的尾帧可能不完整）。
 */
export function decodeZstdConcat(buf: Buffer, maxBytes = 8 * 1024 * 1024): string {
  const decoder = decodeSteps(buf, maxBytes);
  let step = decoder.next();
  while (!step.done) step = decoder.next();
  return step.value;
}

// 同步 API 与后台任务共用帧边界和坏帧容错；后台按时间片归还事件循环。
function* decodeSteps(buf: Buffer, maxBytes = 8 * 1024 * 1024): Generator<void, string> {
  let deadline = Date.now() + 8;
  if (!zstdAvailable()) return "";
  const fn = zstdFn as ZstdFn;
  const offsets: number[] = [];
  let i = buf.indexOf(ZSTD_MAGIC);
  while (i !== -1 && offsets.length < 20000) {
    offsets.push(i);
    i = buf.indexOf(ZSTD_MAGIC, i + 4);
  }
  if (offsets.length === 0) {
    try {
      return Buffer.from(fn(buf)).toString("utf8").slice(0, maxBytes);
    } catch {
      return "";
    }
  }
  const parts: string[] = [];
  let size = 0;
  let k = 0;
  while (k < offsets.length && size < maxBytes) {
    const start = offsets[k];
    let next = k + 1;
    let decoded: string | null = null;
    // 先试到下一个魔数为止；解不开说明那个魔数可能是假的，并上下一段再试
    for (let spans = 0; spans < MAX_FRAME_SPANS && decoded === null; spans += 1) {
      if (Date.now() >= deadline) {
        yield;
        deadline = Date.now() + 8;
      }
      const end = next < offsets.length ? offsets[next] : buf.length;
      try {
        decoded = Buffer.from(fn(buf.subarray(start, end))).toString("utf8");
      } catch {
        if (next >= offsets.length) break;
        next += 1;
      }
    }
    if (decoded !== null) {
      parts.push(decoded);
      size += decoded.length;
      k = next;
    } else {
      // 尾帧未写完 / 损坏：跳过这个起点，从下一个魔数继续
      k += 1;
    }
  }
  return parts.join("").slice(0, maxBytes);
}

// ---------- jsonl 行解析 ----------

export interface SessionRow {
  seq: number;
  role: string;
  text: string;
}

/** 每行文本上限：原文旁路只做定位引用，不搬全文 */
const ROW_TEXT_MAX = 2000;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
      const t = (block as Record<string, unknown>).text;
      if (typeof t === "string" && t.length > 0) parts.push(t);
    }
  }
  return parts.join("\n");
}

/**
 * 从会话 jsonl 文本提取可索引行：只收 user/assistant 正文。
 * system / tool 结果 / 事件行不入索引（防灌入噪音，不自动全量灌入）。
 */
export function extractSessionRows(jsonl: string): SessionRow[] {
  const rows: SessionRow[] = [];
  const lines = jsonl.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.length === 0) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(obj.type ?? "");
    let role = "";
    let text = "";
    if (type === "user/message") {
      role = "user";
      const data = (obj.data ?? {}) as Record<string, unknown>;
      text = textOf(data.content);
    } else if (type === "assistant/message") {
      role = "assistant";
      const data = (obj.data ?? {}) as Record<string, unknown>;
      const msg = (data.message ?? {}) as Record<string, unknown>;
      text = textOf(msg.content);
    } else {
      continue;
    }
    text = text.trim().slice(0, ROW_TEXT_MAX);
    if (text.length === 0) continue;
    const seq = typeof obj.seq === "number" ? obj.seq : i;
    rows.push({ seq, role, text });
  }
  return rows;
}

// ---------- 增量索引（session_fts + session_files） ----------

export interface QuoteSyncReport {
  available: boolean;
  files: number;
  indexed: number;
  skipped: number;
  pruned: number;
  rows: number;
  reason?: "disabled" | "readonly" | "paused" | "lease" | "cancelled" | "source" | "zstd";
}

const SESSION_FILE_RE = /^session[^/\\]*\.jsonl\.zst(d)?$/i;
const DAY_MS = 86400000;

export function quoteDays(days: unknown): number {
  if (typeof days !== "number" || !Number.isFinite(days)) return 90;
  return Math.min(3650, Math.max(1, Math.round(days)));
}

interface TrackedFile {
  path: string;
  mtime: number;
  size: number;
  first_rowid: number | null;
  rows: number;
}

/** 缺失可确认删除；权限/IO 错误不能当作空目录。 */
async function* sessionFiles(root: string, report: QuoteSyncReport, active: () => boolean) {
  async function entries(dir: string) {
    if (!active()) return [];
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") report.reason = "source";
      return [];
    }
  }
  for (const ws of await entries(root)) {
    if (!active()) return;
    if (!ws.isDirectory()) continue;
    for (const sid of await entries(join(root, ws.name))) {
      if (!active()) return;
      if (!sid.isDirectory()) continue;
      const dir = join(root, ws.name, sid.name);
      for (const file of await entries(dir)) {
        if (!active()) return;
        if (!file.isFile() || !SESSION_FILE_RE.test(file.name)) continue;
        const path = join(dir, file.name);
        try {
          const st = await lstat(path);
          if (st.isFile()) yield { ws: ws.name, sid: sid.name, path, mtime: st.mtimeMs, size: st.size };
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") report.reason = "source";
        }
      }
    }
  }
}

function removeFile(env: WeaveEnv, f: TrackedFile): void {
  if (f.first_rowid !== null && f.rows > 0) {
    env.db.prepare("DELETE FROM session_fts WHERE rowid BETWEEN ? AND ?").run(f.first_rowid, f.first_rowid + f.rows - 1);
  }
  env.db.prepare("DELETE FROM session_files WHERE path = ?").run(f.path);
}

/** 文件扫描和读盘不占写锁；只在单文件替换时进入写队列。 */
export async function syncSessionIndex(
  env: WeaveEnv,
  opts: { sessionsDir: string; indexDays?: number; now?: number; active?: () => boolean },
): Promise<QuoteSyncReport> {
  const report: QuoteSyncReport = { available: zstdAvailable(), files: 0, indexed: 0, skipped: 0, pruned: 0, rows: 0 };
  const active = () => {
    if (!env.readonly && (opts.active?.() ?? true)) return true;
    report.reason = env.readonly ? "readonly" : "cancelled";
    return false;
  };
  if (!report.available || !active()) return report;
  const cutoff = (opts.now ?? Date.now()) - quoteDays(opts.indexDays) * DAY_MS;
  const tracked = env.db.prepare("SELECT path, mtime, size, first_rowid, rows FROM session_files").all() as unknown as TrackedFile[];
  const pending = new Map(tracked.map(f => [f.path, f]));
  // 旧版按 sid 覆盖，无法反推文件归属，首次同步清掉旧 FTS（含历史孤行）。
  if (tracked.some(f => f.first_rowid === null) || (!tracked.length && env.db.prepare("SELECT 1 FROM session_fts LIMIT 1").get())) {
    await env.withWrite(() => {
      if (active()) env.db.exec("DELETE FROM session_fts; DELETE FROM session_files");
    });
    pending.clear();
  }
  for await (const f of sessionFiles(opts.sessionsDir, report, active)) {
    if (!active()) return report;
    report.files++;
    const previous = pending.get(f.path);
    if (f.mtime < cutoff) continue;
    pending.delete(f.path);
    if (previous && previous.mtime === f.mtime && previous.size === f.size) {
      report.skipped++;
      continue;
    }
    let jsonl: string;
    try {
      const bytes = await readFile(f.path);
      if (!active()) return report;
      const decoder = decodeSteps(bytes);
      let step = decoder.next();
      while (!step.done) {
        await yieldTurn();
        if (!active()) return report;
        step = decoder.next();
      }
      jsonl = step.value;
    } catch {
      report.reason = "source";
      continue;
    }
    await yieldTurn();
    if (!active()) return report;
    const rows = extractSessionRows(jsonl);
    let sid = f.sid;
    try {
      const h = JSON.parse(jsonl.split("\n", 1)[0]) as Record<string, unknown>;
      if (h && typeof h.id === "string" && h.id.length > 0) sid = h.id;
    } catch {
      // 无头行：用目录名
    }
    await env.withWrite(() => {
      if (!active()) return;
      if (previous) removeFile(env, previous);
      const ins = env.db.prepare("INSERT INTO session_fts (workspace, session_id, seq, role, text) VALUES (?, ?, ?, ?, ?)");
      let first = 0;
      for (const r of rows) {
        const result = ins.run(f.ws, sid, r.seq, r.role, r.text);
        if (!first) first = Number(result.lastInsertRowid);
      }
      env.db.prepare("INSERT INTO session_files (path, workspace, session_id, mtime, size, rows, indexed_at, first_rowid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(f.path, f.ws, sid, f.mtime, f.size, rows.length, Date.now(), first);
      report.indexed++;
      report.rows += rows.length;
    });
  }
  for (const old of pending.values()) {
    if (!active()) break;
    if (report.reason === "source" && old.mtime >= cutoff) continue;
    await env.withWrite(() => {
      if (!active()) return;
      removeFile(env, old);
      report.pruned++;
    });
    if (report.pruned % 16 === 0) await yieldTurn();
  }
  return report;
}

// ---------- 查询 ----------

export interface QuoteHit {
  sessionId: string;
  seq: number;
  text: string;
}

// 保留标识符内部的符号；句末标点仍分词，% 和 _ 在首尾也按字面量查询。
const WORD_RE = /[\p{L}\p{N}_%]+(?:[!#$&*+./:=?@\\^|~-]+[\p{L}\p{N}_%]+)*/gu;
const PLAIN_WORD = /^[\p{L}\p{N}]+$/u;

function termsOf(query: string): string[] {
  const words = query.match(WORD_RE) ?? [];
  return [...new Set(words.filter(t => /[\p{L}\p{N}]/u.test(t)))].slice(0, 8);
}

/**
 * FTS 前缀查 + LIKE 子串兜底（unicode61 对中文整段切一词，"价格" 这类后缀词只能靠 LIKE）。
 * 参数全部走绑定，天然免注入。
 */
export function queryQuotes(env: WeaveEnv, query: string, limit = 3, opts: { indexDays?: number; now?: number; sessionsDir?: string } = {}): QuoteHit[] {
  const cutoff = (opts.now ?? Date.now()) - quoteDays(opts.indexDays) * DAY_MS;
  const prefix = opts.sessionsDir ? join(opts.sessionsDir, "./") : "";
  const select = "SELECT session_fts.session_id, seq, text FROM session_fts JOIN session_files f" +
    " ON session_fts.rowid BETWEEN f.first_rowid AND f.first_rowid + f.rows - 1" +
    " WHERE f.mtime >= ? AND instr(f.path, ?) = 1 AND ";
  const terms = termsOf(query);
  if (terms.length === 0) return [];
  const toHit = (r: Record<string, unknown>): QuoteHit => ({
    sessionId: String(r.session_id ?? ""),
    seq: Number(r.seq ?? 0),
    text: String(r.text ?? ""),
  });

  // unicode61 会丢掉标识符中的分隔符，即便加引号也无法区分 foo%bar 和 foo bar。
  // 混合查询用同一组字面量条件，避免 FTS 提前返回或在 LIMIT 前挤掉真命中。
  const plain = terms.every(t => PLAIN_WORD.test(t));
  if (plain) {
    try {
      const expr = terms.map(t => `"${t}"*`).join(" OR ");
      const rows = env.db
        .prepare(select + "session_fts MATCH ? ORDER BY seq LIMIT ?")
        .all(cutoff, prefix, expr, limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) return rows.map(toHit);
    } catch {
      // 表不存在 / 表达式问题：落 LIKE 兜底
    }
  }

  const likes = plain ? terms.filter(t => t.length >= 2).slice(0, 4) : terms;
  if (likes.length === 0) return [];
  const where = likes.map(() => "text LIKE ? ESCAPE '!'").join(" OR ");
  const patterns = likes.map((t) => "%" + t.replace(/[!_%]/g, "!$&") + "%");
  try {
    const rows = env.db
      .prepare(select + "(" + where + ") LIMIT ?")
      .all(cutoff, prefix, ...patterns, limit) as Array<Record<string, unknown>>;
    return rows.map(toHit);
  } catch {
    return [];
  }
}
