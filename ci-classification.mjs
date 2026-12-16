export function isCrAppLabel(value) {
  return /coderabbit/i.test(String(value || ''));
}

function isReviewApp(app) {
  return isCrAppLabel(app?.slug) || isCrAppLabel(app?.name);
}

export function aggregateCi(values) {
  const states = new Set(values);
  return ['failing', 'running', 'automerge-blocked', 'passing'].find(state => states.has(state)) || null;
}

function statusCi(state) {
  switch (state?.toLowerCase()) {
    case 'failure':
    case 'error': return 'failing';
    case 'pending':
    case 'expected': return 'running';
    case 'success': return 'passing';
    default: return null;
  }
}

function runCi(run) {
  const conclusion = run.conclusion?.toLowerCase();
  if (conclusion === 'failure' && /(?:^|\/)\s*enable[-_]automerge\s*$/i.test(run.name || '')) {
    return 'automerge-blocked';
  }
  if (['failure', 'timed_out', 'startup_failure', 'action_required'].includes(conclusion)) return 'failing';
  if (['success', 'neutral', 'skipped'].includes(conclusion)) return 'passing';
  if (!conclusion && ['queued', 'in_progress', 'waiting', 'pending', 'requested', 'expected'].includes(run.status?.toLowerCase())) {
    return 'running';
  }
  return null;
}

// REST and GraphQL both expose individual status contexts and check runs.
// Filter before ranking them. GitHub's combined result includes CodeRabbit
// and treats canceled runs and automation policy checks as ordinary CI.
export function classifyChecks(status, runs = [], rollup = null) {
  const contexts = Array.isArray(status) ? status : status ? [{state: status}] : [];
  if (!contexts.length && !runs.length) return statusCi(rollup);
  return aggregateCi([
    ...contexts.filter(c => !isCrAppLabel(c.context)).map(c => statusCi(c.state)),
    ...runs.filter(run => !isReviewApp(run.app)).map(runCi)
  ]);
}

// A page of successful checks cannot establish that the entire PR passed.
function verifiedResult(result, incomplete) {
  return incomplete && result === 'passing' ? null : result;
}

export function classifyCiFromRest(status, checks) {
  // GitHub can report pending for an empty combined status.
  const runs = checks?.check_runs || [];
  const result = classifyChecks(status?.statuses ?? status?.state, runs);
  const incomplete = !status || !checks || status.total_count > status.statuses?.length ||
    checks.total_count > runs.length;
  return verifiedResult(result, incomplete);
}

export function classifyCiFromCommit(commit) {
  const suites = commit?.checkSuites?.nodes || [];
  const runs = suites.flatMap(suite => (suite.checkRuns?.nodes || []).map(run => ({...run, app: suite.app})));
  const contexts = commit?.status?.contexts;
  // A review suite can exist before its first check run appears.
  const rollup = suites.some(s => isReviewApp(s.app)) ? null : commit?.statusCheckRollup?.state;
  const incomplete = commit?.checkSuites?.pageInfo?.hasNextPage ||
    suites.some(s => !isReviewApp(s.app) && s.checkRuns?.pageInfo?.hasNextPage);
  return verifiedResult(classifyChecks(contexts, runs, rollup), incomplete);
}
