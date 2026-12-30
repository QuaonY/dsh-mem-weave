type Result = boolean | "pending" | "checked";
class Progress {
  running = 0;
  revision = 0;
  failed = false;
  finished = 0;
  outcome: "pending" | "checked" | "done" = "checked";

  begin() {
    if (!this.running++) {
      this.failed = false;
      this.outcome = "checked";
    }
  }

  finish(result: Result) {
    this.failed ||= result === false;
    if (result === "pending") this.outcome = "pending";
    if (result === true && this.outcome !== "pending") this.outcome = "done";
    if (!--this.running) this.finished = Date.now();
  }
}

export class MemoryActivity {
  // 省略会话的内部诊断保留聚合视图；徽章显式传空串时只看全局任务。
  private all = new Progress();
  private global = new Progress();
  private sessions = new Map<string, Progress>();
  private listeners = new Set<() => void>();

  private publish(scope: Progress) {
    scope.revision = ++this.all.revision;
    for (const notify of this.listeners) notify();
  }

  begin(sessionId = "") {
    const scope = sessionId ? this.sessions.get(sessionId) ?? new Progress() : this.global;
    if (sessionId) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, scope);
    }
    this.all.begin();
    scope.begin();
    this.publish(scope);
    let done = false;
    return (result: Result) => {
      if (done) return;
      done = true;
      this.all.finish(result);
      scope.finish(result);
      this.publish(scope);
      for (const [id, state] of this.sessions) {
        if (this.sessions.size <= 500) break;
        if (!state.running) this.sessions.delete(id);
      }
    };
  }

  completed(success: boolean, sessionId = "") {
    this.begin(sessionId)(success);
  }

  snapshot(sessionId?: string) {
    const local = sessionId && this.sessions.get(sessionId);
    const state = sessionId === undefined ? this.all : local && local.revision > this.global.revision ? local : this.global;
    return { ok: true, revision: state.revision,
      running: sessionId === undefined ? !!state.running : !!(this.global.running || (local && local.running)),
      failed: state.failed, outcome: state.outcome,
      recent: state.finished > 0 && Date.now() - state.finished < 3500 };
  }

  wait(revision: unknown, sessionId?: string) {
    const current = this.snapshot(sessionId);
    if (revision !== current.revision || this.listeners.size >= 32) return current;
    return new Promise<ReturnType<MemoryActivity['snapshot']>>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.listeners.delete(notify);
        resolve(this.snapshot(sessionId));
      };
      const notify = () => {
        if (revision !== this.snapshot(sessionId).revision) finish();
      };
      const timer = setTimeout(finish, 15000);
      timer.unref();
      this.listeners.add(notify);
    });
  }

  dispose() {
    this.sessions.clear();
    this.publish(this.global);
    this.listeners.clear();
  }
}
