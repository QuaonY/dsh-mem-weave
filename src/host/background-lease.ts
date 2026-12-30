import type { LeaseGuard } from "../store/lease";

export function canRunBackground(guard: LeaseGuard | null, now: number): boolean {
  return guard === null || guard.hold(now);
}

export interface BackgroundLeaseStatus {
  shared: boolean;
  owned: boolean;
  holder: { pid: number | null; host: string | null; heartbeatAt: number; expiresAt: number } | null;
}

export function backgroundLeaseStatus(guard: LeaseGuard | null): BackgroundLeaseStatus {
  if (!guard) return { shared: false, owned: true, holder: null };
  const info = guard.info();
  return {
    shared: true,
    owned: info?.owner === guard.owner,
    holder: info ? { pid: info.pid, host: info.host, heartbeatAt: info.heartbeatAt, expiresAt: info.expiresAt } : null,
  };
}
