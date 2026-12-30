import type { ErrCode, PersonaConfig } from "../core/types";
import { BUILTIN_PREFIX, BUILTIN_PRESETS } from "../presets";
import { addAudit } from "../store/dao";
import type { WeaveEnv } from "../store/db";
import type { WeaveService } from "./service";

const PRESET_FORBIDDEN_KEYS = ["memory", "memories", "candidates", "conflicts", "entries", "audit", "ledger"];

export function sanitizePresetPayload(payload: PersonaConfig): PersonaConfig {
  const out: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const k of PRESET_FORBIDDEN_KEYS) delete out[k];
  return out as PersonaConfig;
}

/** 预设卡白名单键（MUST NOT 携带记忆） */
const PERSONA_KEYS: Array<keyof PersonaConfig> = [
  "enabled",
  "selfNameByModel",
  "selfNamePro",
  "selfNameFlash",
  "userName",
  "stance",
  "character",
  "suffix",
  "appearance",
  "tone",
  "contracts",
  "thinkingLanguage",
  "meta",
  "applyNextSession",
];

export function listPresets(env: WeaveEnv): Array<{ id: string; spec: string; label: string | null; description: string | null; importedAt: number; builtin: boolean }> {
  const rows = env.db
    .prepare(
      "SELECT id, spec, label, description, source, imported_at FROM persona_presets" +
        " ORDER BY CASE WHEN source = 'builtin' THEN 0 ELSE 1 END, imported_at DESC, id",
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    spec: String(r.spec),
    label: r.label == null ? null : String(r.label),
    description: r.description == null ? null : String(r.description),
    importedAt: Number(r.imported_at ?? 0),
    builtin: r.source === "builtin",
  }));
}

/**
 * 内置预设写进 persona_presets（启动 / 彻底重置后调用）。
 * 只覆盖 source = 'builtin' 的同 id 行，插件升级时内置内容跟着更新；
 * 不改当前人格。只读模式下写不了就跳过。
 */
export function seedBuiltinPresets(env: WeaveEnv): number {
  let n = 0;
  try {
    const upsert = env.db.prepare(
      "INSERT INTO persona_presets (id, spec, label, description, author, tags, payload, source, imported_at)" +
        " VALUES (?, ?, ?, ?, NULL, NULL, ?, 'builtin', 0)" +
        " ON CONFLICT(id) DO UPDATE SET spec = excluded.spec, label = excluded.label," +
        " description = excluded.description, payload = excluded.payload" +
        " WHERE persona_presets.source = 'builtin'",
    );
    for (const p of BUILTIN_PRESETS) {
      const payload = JSON.stringify(sanitizePresetPayload(p.payload));
      const cur = env.db
        .prepare("SELECT payload, label, description, source FROM persona_presets WHERE id = ?")
        .get(p.id) as Record<string, unknown> | undefined;
      if (cur && (cur.source !== "builtin" || (cur.payload === payload && cur.label === p.label && cur.description === p.description))) continue;
      upsert.run(p.id, p.spec, p.label, p.description, payload);
      n += 1;
    }
    // 插件已下架的内置卡（旧版本写进库、新版本不再提供的 builtin- 行）：只删 source='builtin' 的行，用户自己的卡不动；
    // 已经应用到当前人格的内容不受影响（人格表与预设表分开存）
    const keep = BUILTIN_PRESETS.map((p) => p.id);
    const stale = env.db
      .prepare("DELETE FROM persona_presets WHERE source = 'builtin' AND id NOT IN (" + keep.map(() => "?").join(", ") + ")")
      .run(...keep) as { changes?: number };
    n += Number(stale.changes ?? 0);
  } catch {
    // 只读库 / 表不存在：内置预设不可用，不影响其它功能
  }
  return n;
}

export function getPreset(env: WeaveEnv, id: string): { id: string; payload: PersonaConfig } | null {
  const r = env.db.prepare("SELECT id, payload FROM persona_presets WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!r) return null;
  try {
    return {
      id: String(r.id),
      payload: sanitizePresetPayload(JSON.parse(String(r.payload)) as PersonaConfig),
    };
  } catch {
    return null;
  }
}

/** 应用 = 只覆盖卡里出现的白名单键；切卡前自动存 autosave */
export async function applyPreset(service: Pick<WeaveService, "getPreset" | "persona" | "savePreset" | "updatePersona">, id: string, actor: string): Promise<{ ok: boolean; message?: string; code?: ErrCode }> {
  const preset = service.getPreset(id);
  if (!preset) return { ok: false, code: "E_VALID", message: "preset not found: " + id };
  const cur = service.persona().config;
  service.savePreset("autosave", cur, "auto save before applying " + id);
  const patch: Partial<PersonaConfig> = {};
  for (const key of PERSONA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(preset.payload, key)) {
      (patch as Record<string, unknown>)[key] = (preset.payload as Record<string, unknown>)[key];
    }
  }
  const r = await service.updatePersona(patch, actor);
  return r.ok ? { ok: true } : { ok: false, code: r.code, message: "apply failed" };
}

/**
 * 删除用户自己的预设卡（含 autosave）。内置卡不能删：删了下次启动也会被重新写回。
 * 不进撤销台账：删除就是为了让内容彻底不在库里，台账里存一份就白删了；审计只记 id 和标题。
 */
export function deletePreset(service: Pick<WeaveService, "env" | "scheduleMirror">, id: string, actor: string): { ok: boolean; code?: ErrCode; message?: string } {
  if (id.startsWith(BUILTIN_PREFIX)) return { ok: false, code: "E_VALID", message: "内置预设不能删除" };
  const r = service.env.db.prepare("SELECT label, source FROM persona_presets WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  if (!r) return { ok: false, code: "E_VALID", message: "preset not found: " + id };
  if (r.source === "builtin") return { ok: false, code: "E_VALID", message: "内置预设不能删除" };
  service.env.db.prepare("DELETE FROM persona_presets WHERE id = ?").run(id);
  addAudit(service.env, { actor, action: "preset.delete", target: id, before: r.label == null ? undefined : String(r.label) });
  service.scheduleMirror();
  return { ok: true };
}

export function savePreset(env: WeaveEnv, id: string, payload: PersonaConfig, label?: string): void {
  const ts = Date.now();
  env.db
    .prepare(
      "INSERT INTO persona_presets (id, spec, label, description, author, tags, payload, source, imported_at)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)" +
        " ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, label = excluded.label," +
        " imported_at = excluded.imported_at",
    )
    .run(
      id,
      "memweave-preset/1",
      label ?? null,
      null,
      null,
      null,
      JSON.stringify(sanitizePresetPayload(payload)),
      "local",
      ts,
    );
}
