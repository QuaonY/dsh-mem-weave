/**
 * backup 模块 —— 从 host/service.ts 纯搬迁（行为不变）。
 * 记忆库位置（读/迁移/设置持久化）与 备份恢复完整性。
 */
import { copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  clearPointer,
  defaultDataDir,
  normalizeDataDir,
  readPointer,
  readSettings,
  samePath,
  writePointer,
  writeSettings,
} from "../location";
import { addAudit } from "../../store/dao";
import { ensureSchema } from "../../store/migrate";
import { resetBackendDetection } from "../../store/vector";
import type { WeaveEnv } from "../../store/db";
import type { BackupManager } from "../../backup/manager";
import {
  DEFAULT_BACKUP_CONFIG,
  type BackupInfo,
  type BackupOptions,
  type BackupResult,
  type RestoreOptions,
  type RestoreResult,
  type VerificationResult,
} from "../../backup/types";

export interface BackupHost {
  env: WeaveEnv;
  config: import("../service").WeaveConfig;
  dataDirSource: "config" | "pointer" | "default";
  backupManager: BackupManager | null;
  scheduleMirror(): void;
  reload(): { ok: boolean; code?: string; message?: string };
}

export function dataLocation(host: BackupHost): {
  current: string;
  source: string;
  defaultDir: string;
  pending: string;
  restartRequired: boolean;
  locked: boolean;
} {
  const pointed = readPointer();
  const pending = host.dataDirSource === "config" ? host.env.dataDir : pointed || defaultDataDir();
  return {
    current: host.env.dataDir,
    source: host.dataDirSource,
    defaultDir: defaultDataDir(),
    pending,
    restartRequired: !samePath(pending, host.env.dataDir),
    locked: host.dataDirSource === "config",
  };
}

/**
 * 改记忆库目录（下次启动 DSH 生效）。
 * mode=copy：把当前库完整复制过去（目标已有库时拒绝，避免覆盖）；
 * mode=use：直接使用目标目录里已有的库（没有就新建空库）。
 * 原目录的数据原样保留，不做删除。
 */
export function relocate(host: BackupHost, target: string, mode: "copy" | "use", actor: string): Record<string, unknown> {
  if (host.dataDirSource === "config") {
    return { ok: false, code: "E_LOCKED", message: "记忆库目录由插件配置文件里的 dataDir 指定，请在那里修改" };
  }
  const checked = normalizeDataDir(target);
  if (!checked.ok) return { ok: false, code: "E_VALID", message: checked.message };
  const dir = checked.dir;
  const isDefault = samePath(dir, defaultDataDir());
  let stage: string | undefined;
  const published: string[] = [];
  try {
    if (samePath(dir, host.env.dataDir)) {
      if (isDefault) clearPointer();
      else writePointer(dir);
      return { ok: true, dir, restartRequired: false, copied: false };
    }
    mkdirSync(dir, { recursive: true });
    if (mode === "copy") {
      const settings = ["settings.json", "update-settings.json"];
      const reserved = ["memweave.db", "memweave.db-wal", "memweave.db-shm", "memweave.db-journal", ...settings];
      const conflict = reserved.find(name => lstatSync(join(dir, name), { throwIfNoEntry: false }));
      if (conflict) {
        return { ok: false, code: "E_EXISTS", message: `目标目录已有 ${conflict}，请换用空目录或选择“使用目标目录里的库”` };
      }
      stage = mkdtempSync(join(dir, ".mw-copy-"));
      const stagedPath = join(stage, 'memweave.db');
      host.env.db.prepare('VACUUM INTO ?').run(stagedPath);
      // 备份文件留在原目录，副本不得通过保留策略删除原库的恢复点。
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      const stagedDb = new DatabaseSync(stagedPath);
      try {
        stagedDb.exec('PRAGMA journal_mode=DELETE');
        if (stagedDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backups'").get()) {
          stagedDb.exec('DELETE FROM backups');
        }
      } finally { stagedDb.close(); }
      const files: string[] = [];
      for (const name of settings) {
        const source = join(host.env.dataDir, name);
        if (!lstatSync(source, { throwIfNoEntry: false })) continue;
        copyFileSync(source, join(stage, name));
        files.push(name);
      }
      // 同卷硬链接原子发布，不覆盖检查后才出现的文件；数据库最后可见。
      for (const name of [...files, "memweave.db"]) {
        linkSync(join(stage, name), join(dir, name));
        published.push(name);
      }
    }
    if (isDefault) clearPointer();
    else writePointer(dir);
  } catch (e) {
    const failed: string[] = [];
    for (const name of published.reverse()) {
      try {
        const path = join(dir, name);
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        const original = lstatSync(join(stage!, name), { bigint: true });
        if (current && current.dev === original.dev && current.ino === original.ino) unlinkSync(path);
      } catch { failed.push(name); }
    }
    const warning = failed.length ? `；未能回滚：${failed.join("、")}` : "";
    return { ok: false, code: "E_IO", message: "无法写入目标目录：" + String(e) + warning };
  } finally {
    if (stage) {
      try { rmSync(stage, { recursive: true, force: true }); } catch { /* 临时目录不影响下次复制 */ }
    }
  }
  const copied = mode === "copy";
  try {
    if (!host.env.readonly) {
      addAudit(host.env, { actor, action: "data.relocate", target: dir, after: copied ? "copied" : "use-existing" });
    }
  } catch {
    // 审计失败不影响切换
  }
  return { ok: true, dir, copied, restartRequired: true };
}

/** 把这次在设置页改的项并入 settings.json（只存改过的项），重启后仍保留 */
export function persistSettings(host: BackupHost, patch: Record<string, unknown>): boolean {
  try {
    const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
    const merge = (a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = { ...a };
      for (const [k, v] of Object.entries(b)) out[k] = isRec(out[k]) && isRec(v) ? merge(out[k] as Record<string, unknown>, v) : v;
      return out;
    };
    const { dataDir: _ignored, ...clean } = patch;
    writeSettings(host.env.dataDir, merge(readSettings(host.env.dataDir), clean));
    return true;
  } catch {
    return false;
  }
}

function manualBackupManager(host: BackupHost): BackupManager {
  if (host.config.backup?.enabled === false || !host.backupManager) {
    throw new Error("Backup manager not initialized. Enable backup.enabled to create manual backups.");
  }
  return host.backupManager;
}

function createManualBackup(host: BackupHost, options: BackupOptions): BackupResult {
  const manager = manualBackupManager(host);
  const result = manager.createBackup(options);
  manager.cleanupOldBackups(host.config.backup?.maxBackups ?? DEFAULT_BACKUP_CONFIG.maxBackups);
  return result;
}

export function backupNow(host: BackupHost, label: string): string {
  return createManualBackup(host, { label }).filepath;
}

/**
 * 创建备份（增强版，带完整性校验和可选加密）
 */
export async function createBackup(host: BackupHost, options: BackupOptions = {}): Promise<BackupResult> {
  const result = createManualBackup(host, options);

  // 记录审计日志
  await host.env.withWrite(() => {
    addAudit(host.env, {
      actor: "system",
      action: "backup.create",
      target: result.filename,
      after: `size: ${result.size}, sha256: ${result.sha256.substring(0, 16)}...`,
    });
  });

  return result;
}

/**
 * 列出所有备份
 */
export function listBackupsEnhanced(host: BackupHost): BackupInfo[] {
  if (!host.backupManager) {
    return [];
  }
  return host.backupManager.listBackups();
}

/**
 * 验证备份完整性
 */
export function verifyBackup(host: BackupHost, backupId: number): VerificationResult {
  if (!host.backupManager) {
    throw new Error("Backup manager not initialized");
  }
  return host.backupManager.verifyBackup(backupId);
}

/**
 * 删除备份
 */
export async function deleteBackup(host: BackupHost, backupId: number): Promise<boolean> {
  if (!host.backupManager) {
    return false;
  }

  const deleted = host.backupManager.deleteBackup(backupId);

  if (deleted) {
    await host.env.withWrite(() => {
      addAudit(host.env, {
        actor: "system",
        action: "backup.delete",
        target: String(backupId),
        after: "deleted",
      });
    });
  }

  return deleted;
}

/**
 * 恢复备份（增强版，带完整性验证）
 */
export async function restoreBackupEnhanced(
  host: BackupHost,
  backupId: number,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  if (!host.backupManager) {
    return { ok: false, error: "Backup manager not initialized" };
  }

  const { verifyIntegrity = true, createSafetyBackup = true, decryptionKey } = options;

  try {
    // 0. 获取备份信息（在恢复前）
    const manager = host.backupManager;
    const result = await host.env.withExclusive(() => {
      const backupInfo = manager.listBackups().find(b => b.id === backupId);
      if (!backupInfo) throw new Error(`Backup ${backupId} not found`);
      if (verifyIntegrity) {
        const verification = manager.verifyBackup(backupId);
        if (!verification.valid) throw new Error(verification.error || "Integrity verification failed");
      }
      const { tempPath, schemaVersion } = manager.prepareRestore(backupId, decryptionKey);
      try {
        const safetyBackup = createSafetyBackup ? manager.createBackup({ label: "before-restore" }).filename : undefined;
        manager.restoreWithCatalog(tempPath, staged => {
          ensureSchema(staged);
          addAudit(staged, {
            actor: "system", action: "backup.restore", target: backupInfo.filename,
            after: `restored; schema v${schemaVersion}; safety: ${safetyBackup || "none"}`,
          });
        });
        resetBackendDetection();
        return { ok: true, restored: backupInfo.filename, safetyBackup, schemaVersion };
      } finally {
        if (backupInfo.encrypted) manager.cleanupTempFile(tempPath);
      }
    });

    // 文件替换已完成，后续重载异常不能再报告为数据库恢复失败。
    try {
      host.scheduleMirror();
      const reload = host.reload();
      return Object.assign(result, { reloadOk: reload.ok, reloadMessage: reload.message ?? reload.code });
    } catch (error) {
      return Object.assign(result, { reloadOk: false, reloadMessage: String(error) });
    }
  } catch (e) {
    return {
      ok: false,
      error: `Backup restore failed: ${String(e)}`,
    };
  }
}
