export function isActiveLimitedCr(cr) {
  if (cr?.state !== 'limited' || !cr.limitedUntil) return false;
  const untilMs = new Date(cr.limitedUntil).getTime();
  return Number.isFinite(untilMs) && untilMs > Date.now();
}

// A placeholder cannot end a live review. Only the primary PR has fresh REST
// activity. Siblings can have a current capacity window but cached activity.
export function reconcileCrCard(rest, graph, primary) {
  if (!rest || rest.prNumber !== graph.prNumber) return graph;
  if (graph.state !== 'pending' && graph.state !== 'empty') return graph;
  if (isActiveLimitedCr(rest)) return rest;
  if (!primary || !['reviewing', 'autofixing'].includes(rest.state)) return graph;
  if (['completed', 'failed', 'delivery'].includes(graph.autofix?.phase)) return graph;
  return rest;
}

// Correct the selected PR's stale count before ranking it against siblings.
// Never copy a repository total back onto an individual card.
export function reconcileCrSummary(summary, perPr, primaryNumber = summary?.prNumber) {
  const fresh = summary?.prNumber && perPr.find(pr => pr.prNumber === summary.prNumber);
  if (!fresh) return summary;
  return { ...summary, ...reconcileCrCard(summary, fresh, summary.prNumber === primaryNumber) };
}
