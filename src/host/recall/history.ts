import type { MemoryEntry } from "../../core/types";
import { historyAt } from "../../store/history";
import { openConflictIds } from "../govern";
import { sanitizeLine } from "../../core/render";
import { tokenize } from "../../core/tokenize";
import { bm25Scores } from "../../core/score";
import type { RenderHost } from "../render";
import { matchesQuestion, type QuestionContext } from "../identity";

export function temporalEvidence(host: RenderHost, query: string, q: QuestionContext, limit: number) {
  const focused = q.kinds.some(k => k !== "history");
  const accept = (e: MemoryEntry) => !focused || matchesQuestion(q, e, host.config.searchTerms.enabled);
  const past = historicalHits(host, query, q.project, q.asOf, limit, accept);
  if (!q.compareCurrent) return { past, current: undefined };
  const topic = query.replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?|历史版本|截至|截止到|以前|之前|当时|过去|现在|目前|当前|如今|as of|\bnow\b/gi, " ").trim();
  const scopes = q.project ? [q.project, ""] : [""];
  const current = host.paused || !topic ? [] : scopes.flatMap(project => host.recall(topic, { project, limit }))
    .filter(h => accept(h.entry))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(0, Math.min(limit, host.config.memory.hitTopK, host.config.budget.recallMaxItems)))
    .map(h => ({ id: h.id, level: h.entry.level, content: sanitizeLine(h.entry.content), at: q.now, routes: h.routes, score: h.score }));
  return { past, current };
}

function historicalHits(host: RenderHost, query: string, project: string, at: number | undefined, limit: number, accept: (entry: MemoryEntry) => boolean) {
  if (at === undefined || !Number.isSafeInteger(at) || at > Date.now() || host.paused || !host.redactForInject) return [];
  const terms = tokenize(query.replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?|历史版本|截至|当时|as of/gi, " "));
  if (!terms.length) return [];
  const frozen = openConflictIds(host.env);
  const visible = historyAt(host.env, at).filter(e => (!e.project || e.project === project) && !frozen.has(e.id));
  const entries = host.redactForInject(visible.filter(accept));
  const scores = bm25Scores(terms, entries.map(e => ({id: e.id, tokens: tokenize([e.content, ...e.keywords, ...(host.config.searchTerms.enabled ? e.searchTerms ?? [] : [])].join(" "))})));
  return entries.filter(e => (scores.get(e.id) ?? 0) > 0).sort((a,b) => scores.get(b.id)! - scores.get(a.id)!)
    .slice(0, Math.max(0, Math.min(limit, host.config.memory.hitTopK, host.config.budget.recallMaxItems)))
    .map(e => ({id:e.id, level:e.level, content:sanitizeLine(e.content), at, routes:["history"], score:scores.get(e.id)}));
}
