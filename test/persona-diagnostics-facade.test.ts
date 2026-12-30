import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultConfig, serviceStatus, WeaveService } from "../src/host/service";
import { openWeaveDb } from "../src/store/db";
import { createLeaseGuard } from "../src/store/lease";
import { ensureSchema } from "../src/store/migrate";

let dir: string;
let service: WeaveService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memweave-facade-"));
  const env = openWeaveDb(join(dir, "db"));
  ensureSchema(env);
  service = new WeaveService(env, defaultConfig(dir));
});

afterEach(() => {
  service.stopMirror(true);
  service.env.close();
  rmSync(dir, { recursive: true, force: true });
});

it("会话覆盖随开关即时生效，停用不删除历史，也不污染全局", () => {
  const global = service.persona().config;
  const toggle = (enabled: boolean) => {
    service.config.multiPersona = { enabled, defaultTTL: 3600 };
    service.syncMultiPersona();
  };
  toggle(true);
  service.setSessionPersona("a", { stance: "session-only" });
  expect(service.getPersonaForSession("a").stance).toBe("session-only");
  expect(service.getPersonaForSession("b")).toEqual(global);
  toggle(false);
  service.clearSessionPersona("a");
  expect(service.getSessionPersona("a")).toBeNull();
  expect(service.getPersonaForSession("a")).toEqual(global);
  toggle(true);
  expect(service.getSessionPersona("a")?.overrides.stance).toBe("session-only");
  service.clearSessionPersona("a");
  expect(service.getPersonaForSession("a")).toEqual(global);
});

it("应用预设前留存原人格，状态跟随人格版本和宿主段位更新", async () => {
  const before = service.persona();
  service.savePreset("local", { ...before.config, stance: "preset-only" });
  expect(await service.applyPreset("local")).toEqual({ ok: true });
  expect(service.getPreset("autosave")?.payload).toEqual(before.config);
  expect(service.persona().config.stance).toBe("preset-only");
  service.sectionNames = ["S1"];
  expect(serviceStatus(service)).toMatchObject({ personaVersion: before.version + 1, sectionRegistered: true, sectionNames: ["S1"] });
  expect(service.deletePreset("local", "human")).toEqual({ ok: true });
  expect(service.getPreset("local")).toBeNull();
});

it("租约诊断不续期，也不暴露 owner", () => {
  expect(service.backgroundLeaseStatus()).toEqual({ shared: false, owned: true, holder: null });
  service.backgroundLease = createLeaseGuard(service.env, { owner: "a", pid: 11, host: "local", ttlMs: 60000 });
  const now = Date.now();
  expect(service.canRunBackground(now)).toBe(true);
  expect(service.backgroundLeaseStatus()).toEqual({
    shared: true, owned: true, holder: { pid: 11, host: "local", heartbeatAt: now, expiresAt: now + 60000 },
  });
  const other = createLeaseGuard(service.env, { owner: "b", ttlMs: 60000 });
  expect(other.hold(now + 60000)).toBe(true);
  expect(service.backgroundLeaseStatus().owned).toBe(false);
});
