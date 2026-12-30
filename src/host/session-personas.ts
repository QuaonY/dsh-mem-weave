import type { PersonaConfig } from "../core/types";
import {
  PersonaManager,
  clearSessionPersona as clearSessionPersonaStorage,
  setSessionPersona as setSessionPersonaStorage,
  type SessionPersonaOverrides,
} from "../persona";
import type { WeaveService } from "./service";

type SessionHost = Pick<WeaveService, "config" | "env" | "logger" | "persona">;

// systemPrompt 是全局冻结的；只下发合并后真正变化的会话字段，不重放契约、导引等 S1 公共块。
export function sessionPersonaDelta(base: PersonaConfig, local: PersonaConfig): string | undefined {
  if (!local.enabled || base === local) return undefined;
  const changes: Record<string, string> = {};
  for (const key of ["stance", "character", "userName", "thinkingLanguage", "suffix"] as const) {
    const value = local[key];
    if (typeof value === "string" && value !== base[key]) changes[key] = value;
  }
  if (local.selfNamePro !== base.selfNamePro || local.selfNameFlash !== base.selfNameFlash) {
    changes.selfName = local.selfNamePro;
  }
  for (const key of ["appearance", "tone"] as const) {
    if (local[key].enabled && local[key].text !== base[key].text) changes[key] = local[key].text;
  }
  if (!Object.keys(changes).length) return undefined;
  return "For this session only, replace the corresponding global persona defaults with: " + JSON.stringify(changes);
}

export class SessionPersonas {
  private personaManager: PersonaManager | null = null;

  getPersonaForSession(host: SessionHost, sessionId?: string, global = host.persona().config): PersonaConfig {
    if (!sessionId || !host.config.multiPersona?.enabled || !this.personaManager) {
      return global;
    }

    return this.personaManager.mergePersona(host.env, sessionId, global);
  }

  syncMultiPersona(host: SessionHost): void {
    const cfg = host.config.multiPersona;
    this.personaManager = cfg?.enabled ? new PersonaManager(cfg) : null;
  }

  setSessionPersona(host: SessionHost, sessionId: string, overrides: SessionPersonaOverrides): void {
    if (!this.personaManager) {
      host.logger?.warn("[Persona] multiPersona not enabled");
      return;
    }
    try {
      setSessionPersonaStorage(host.env, sessionId, overrides);
    } catch (err) {
      host.logger?.warn("[Persona] setSessionPersona failed:", { error: String(err) });
    }
  }

  clearSessionPersona(host: SessionHost, sessionId: string): void {
    if (!this.personaManager) return;
    try {
      clearSessionPersonaStorage(host.env, sessionId);
    } catch (err) {
      host.logger?.warn("[Persona] clearSessionPersona failed:", { error: String(err) });
    }
  }

  resolveSessionPersona(host: SessionHost, sessionId: string) {
    try {
      if (this.personaManager) return this.personaManager.resolve(host.env, sessionId);
    } catch (err) {
      host.logger?.warn("[Persona] getSessionPersona failed:", { error: String(err) });
    }
    return { sessionPersona: null, expired: false };
  }
}
