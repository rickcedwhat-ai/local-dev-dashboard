import { submittedReview } from './pr-activity.mjs';

// The rotating dashboard snapshot is incomplete and can be hours old after
// sleep. Verify the exact target and recent activity before any queued write.
const query = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefOid
      early: comments(first:8) { nodes {author{login} body createdAt updatedAt} }
      comments(last:60) { pageInfo {hasPreviousPage} nodes {author{login} body createdAt updatedAt} }
      reviews(last:25) { nodes {author{login} body submittedAt commit{oid}} }
      commits(last:1) { nodes {commit {
        oid committedDate
        status {contexts {context state description createdAt}}
        checkSuites(first:30) {nodes {app{slug name} status conclusion updatedAt createdAt}}
      }}}
    }
  }
}`;

export async function inspectReview(job, {ghApi, isCrAuthor, isRateLimitSignal, collectRateLimitWindows,
    crLiveReviewing, crFinishedClearFromText, previews, history}) {
  const [owner, repo] = job.slug.split('/');
  const result = await ghApi(['api', 'graphql', '-f', 'query=' + query, '-f', 'owner=' + owner,
    '-f', 'repo=' + repo, '-F', 'number=' + job.prNumber]);
  const pr = result.data?.repository?.pullRequest;
  if (!result.ok || result.err || result.errors?.length || !pr || pr.number !== job.prNumber ||
      result.data.repository.nameWithOwner?.toLowerCase() !== job.slug.toLowerCase()) {
    throw Error('Could not verify the current PR on GitHub');
  }
  if (pr.state !== 'OPEN' || pr.isDraft !== false || (job.headSha && pr.headRefOid !== job.headSha)) return {eligible:false};
  const commit = pr.commits?.nodes?.[0]?.commit;
  if (!pr.headRefOid || commit?.oid !== pr.headRefOid || !pr.comments?.nodes || !pr.reviews?.nodes) {
    throw Error('Incomplete GitHub response');
  }
  const recent = pr.comments.nodes;
  const all = [...pr.early.nodes, ...recent];
  previews.updateSoakFromComments(job.slug, job.prNumber, all, commit.committedDate);
  if (previews.getSoak(job.slug, job.prNumber)) return {eligible:false};

  const after = Date.parse(job.queuedAt || job.lastAttemptAt);
  const attempted = Date.parse(job.lastAttemptAt);
  // When a response was lost, the request itself is evidence of delivery.
  // GitHub timestamps have second precision. Do not mistake the original
  // rate-limited command for a retry.
  const command = c => /^@coderabbitai\s+(?:full\s+)?review\s*$/i.test(c.body.trim());
  const delivered = recent.some(c => command(c) && Date.parse(c.createdAt) >= attempted - 1000);
  if (!delivered && pr.comments.pageInfo.hasPreviousPage && Date.parse(recent[0]?.createdAt) > after) {
    throw Error('Comment history too short to rule out a duplicate');
  }
  const comments = all.filter(c => isCrAuthor(c.author?.login));
  const reviews = pr.reviews.nodes.filter(r => isCrAuthor(r.author?.login) &&
    (!r.commit || r.commit.oid === pr.headRefOid));
  const completed=submittedReview(reviews,pr.headRefOid,isRateLimitSignal);
  if (completed) history?.record({...job,headSha:pr.headRefOid},completed);
  const window = collectRateLimitWindows({comments, reviews});
  const limit = window && {limitedUntil: window.until, limitedSince: window.since};
  // A review can land between the notice and our next background refresh.
  // Pending checks older than the notice belong to the limited attempt.
  const notice = Date.parse(window?.since) || Date.parse(job.limitedSince);
  const since = notice || after || 0;
  const current = check => !notice || !(Date.parse(check.updatedAt || check.createdAt) < notice);
  const reviewed = recent.some(c => command(c) && Date.parse(c.createdAt) > Math.max(since, after || 0))
    || reviews.some(r => Date.parse(r.submittedAt) > since && !isRateLimitSignal(r.body))
    || comments.some(c => Date.parse(c.updatedAt) > since && !isRateLimitSignal(c.body)
      && (crFinishedClearFromText(c.body) || /review finished|actionable comments posted|review in progress by coderabbit/i.test(c.body)))
    || crLiveReviewing({statuses: (commit.status?.contexts || []).filter(current),
      suites: commit.checkSuites.nodes.filter(current), reviews});
  return {eligible:true, headSha:pr.headRefOid, delivered, reviewed, limit};
}
