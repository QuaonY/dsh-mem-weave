import { createHash } from "node:crypto";
import type { WeaveEnv } from "../store/db";
import { getMemory, getCandidate } from "../store/dao";

export function conflictStamp(env: WeaveEnv, id: string, created?: string | null): string {
  const row = env.db.prepare("SELECT * FROM conflicts WHERE id=? AND status='resolved'").get(id);
  if (!row) return "";
  const members = JSON.parse(String(row.contenders)) as { id: string }[];
  const ids = members.map(m => m.id);
  if (created) ids.push(created);
  const state = ids.map(key => {
    const entry = getMemory(env, key);
    if (!entry) return getCandidate(env, key);
    const { accessCount, ...rest } = entry;
    return rest;
  });
  return createHash("sha256").update(JSON.stringify([row, state])).digest("hex");
}
