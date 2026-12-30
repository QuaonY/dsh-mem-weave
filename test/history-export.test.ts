import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { invokeRpc } from "../src/host/rpc";
import { defaultConfig, WeaveService } from "../src/host/service";
import { buildTools } from "../src/host/tools";
import { openWeaveDb, type WeaveEnv } from "../src/store/db";
import { enableHistory } from "../src/store/history";
import { WINDOW_MS } from "../src/store/history-schema";
import { ensureSchema } from "../src/store/migrate";

let dir: string;
let env: WeaveEnv;
let service: WeaveService;
let now: number;
const rpc = "memweave.data/exportHistory";
const confirm = { confirm: "EXPORT_HISTORY" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weave-history-export-"));
  env = openWeaveDb(dir);
  ensureSchema(env);
  now = 1800000000000;
  env.db.function("unixepoch", (_mode) => now / 1000);
  const config = defaultConfig(dir);
  config.governance.sensitivePatterns = ["private-term"];
  service = new WeaveService(env, config);
});
afterEach(() => {
  service.stopMirror(true);
  env.close();
  rmSync(dir, { recursive: true, force: true });
});

it("requires human and explicit confirmation; never enables history or adds a tool", async () => {
  expect(buildTools(service)).toHaveLength(22);
  expect(await invokeRpc(service, rpc, { ...confirm, actor: "human" }, "agent")).toMatchObject({ code: "E_PERM", status: 403 });
  expect(await invokeRpc(service, rpc, {}, "human")).toMatchObject({ code: "E_VALID" });
  expect(await invokeRpc(service, rpc, confirm, "human")).toMatchObject({ code: "E_HISTORY_DISABLED" });
  expect(env.db.prepare("SELECT name FROM sqlite_schema WHERE name='fact_versions'").get()).toBeUndefined();
});

it('撤销后导出当前补偿版本，且继续过滤敏感正文', async () => {
  enableHistory(env);
  const a = await service.remember({ level: 'fact', content: 'alpha value' }, 'human');
  await service.revise(a.id!, { content: 'beta value' }, 'human');
  const edit = service.undoList().find(row => row.action === 'memory.update')!;
  expect((await service.undo(edit.id, 'human')).ok).toBe(true);
  const current = service.exportHistory()!.versions.filter(v => v.factId === a.id && v.closedAt === null);
  expect(current).toMatchObject([{ content: 'alpha value', kind: 'compensation' }]);
  env.db.prepare('UPDATE fact SET is_sensitive=1 WHERE id=?').run(a.id!);
  expect(service.exportHistory()!.versions.some(v => v.factId === a.id)).toBe(false);
});

it("exports retained versions with projected references only, independently of the legacy payload", async () => {
  env.db.prepare(`INSERT INTO fact(id,content,source,session_id,evidence) VALUES ('a','before','human','chat',?)`)
    .run(JSON.stringify([{ sessionId: "chat", seq: 3, quote: "raw evidence" }]));
  enableHistory(env);
  now += 10;
  env.db.exec(`UPDATE fact SET content='after',source='password=hidden',session_id='sk-abcdefghijklmnopqrst',evidence='[]';
    UPDATE fact_sources SET evidence_refs='[{"sessionId":"chat","seq":3,"quote":"raw evidence"},{"sessionId":"token=bad","seq":2}]' WHERE source='human'`);
  const legacy = await invokeRpc(service, "data/export", { ...confirm, includeHistory: true }, "agent");
  expect(legacy).toMatchObject({ ok: true, payload: { spec: "memweave-export/1", memories: [{ content: "after" }] } });
  expect(JSON.stringify(legacy)).not.toContain("before");
  expect(service.importScan(service.exportAll())).toMatchObject({ ok: true });
  expect(service.importScan(service.exportHistory()!)).toMatchObject({ ok: false, code: "E_VALID" });
  const result = await invokeRpc(service, rpc, confirm, "human");
  expect(result).toMatchObject({ ok: true, payload: { spec: "memweave-history/1", versions: [
    { factId: "a", version: 1, content: "before", source: "human", sessionId: "chat", evidenceRefs: [{ sessionId: "chat", seq: 3 }] },
    { factId: "a", version: 2, content: "after", source: null, sessionId: null, evidenceRefs: [] },
  ] } });
  expect(JSON.stringify(result)).not.toMatch(/quote|raw evidence|password|sk-|token=|snapshot|memories|mirror/);
  now += WINDOW_MS;
  expect(service.exportHistory()?.versions.map(v => v.content)).toEqual(["after"]);
  expect(env.db.prepare("SELECT count(*) AS n FROM fact_versions").get()?.n).toBe(2);
});

it("rejects sensitive, forgotten, expired and credential-bearing data even in stale snapshots", () => {
  enableHistory(env);
  env.db.exec(`INSERT INTO fact(id,content) VALUES ('a','sensitive'),('b','forgotten'),('c','expired'),
    ('d','password=hidden'),('e','private-term'),('f','person@example.com'),('g','sensitive snapshot');
    UPDATE fact SET content='visible' WHERE id='g';
    UPDATE fact_versions SET snapshot=json_set(snapshot,'$.is_sensitive',1) WHERE fact_id='g' AND closed_at IS NOT NULL;
    UPDATE fact SET is_sensitive=1 WHERE id='a';
    DELETE FROM fact WHERE id='b';
    UPDATE fact SET valid_to=${now} WHERE id='c';
    UPDATE fact SET content='safe revision' WHERE id='d'`);
  expect(service.exportHistory()?.versions.map(v => v.content)).toEqual(["safe revision", "visible"]);
});
