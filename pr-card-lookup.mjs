import { commitChecks } from './ci-classification.mjs';

const threadFields = `
  totalCount
  pageInfo { hasNextPage endCursor }
  nodes { id isResolved path line comments(first: 1) { nodes { url author { login } createdAt } } }
`;

// Keep the list and the single-card query on the same evidence.
const cardFields = suiteLimit => `
  number title url state isDraft headRefOid baseRefOid mergedAt closedAt
  mergeStateStatus reviewDecision
  latestOpinionatedReviews(first: 100) { nodes { url state author { __typename login } } }
  reviews(last: 8) { nodes { author { login } state body submittedAt commit { oid } } }
  comments(last: 12) { nodes { author { login } body createdAt updatedAt } }
  earlyComments: comments(first: 8) { nodes { author { login } body createdAt updatedAt } }
  reviewThreads(first: 50) { ${threadFields} }
  commits(last: 1) {
    nodes { commit {
      oid committedDate
      statusCheckRollup { state }
      status { contexts { context state description createdAt } }
      checkSuites(first: ${suiteLimit}) {
        pageInfo { hasNextPage }
        nodes {
          app { name slug }
          status conclusion updatedAt createdAt
          checkRuns(first: 100) {
            pageInfo { hasNextPage }
            nodes { name title status conclusion }
          }
        }
      }
    } }
  }
`;

export const prFields = cardFields(30);

export async function readGraphPr(gh, slug, number, cursor = null) {
  const [owner, repo] = slug.split('/');
  const fields = cursor
    ? `number state headRefOid reviewThreads(first: 100, after: $cursor) { ${threadFields} }`
    : cardFields(100);
  const query = `query($owner:String!, $repo:String!, $number:Int!${cursor ? ', $cursor:String!' : ''}) {
    repository(owner:$owner, name:$repo) {
      nameWithOwner isPrivate pullRequest(number:$number) { ${fields} }
    }
  }`;
  const result = await gh(['api','graphql','-f','query='+query,'-f','owner='+owner,
    '-f','repo='+repo,'-F','number='+number,...(cursor ? ['-f','cursor='+cursor] : [])]);
  const repository = result.data?.repository;
  if (!result.ok || result.err || result.errors?.length ||
      repository?.nameWithOwner?.toLowerCase() !== slug.toLowerCase() || repository.pullRequest?.number !== number) {
    throw Error('Incomplete GitHub PR data');
  }
  return repository;
}

export async function completeThreads(pr, nextPage) {
  const threads = new Map();
  const seen = new Set();
  let page = pr.reviewThreads;
  const count = page?.totalCount;
  while (true) {
    if (!Number.isSafeInteger(count) || page?.totalCount !== count || !Array.isArray(page.nodes) ||
        typeof page.pageInfo?.hasNextPage !== 'boolean') throw Error('Incomplete review threads');
    for (const thread of page.nodes) {
      if (!thread?.id || threads.has(thread.id) || typeof thread.isResolved !== 'boolean' ||
          (!thread.isResolved && !thread.comments?.nodes?.[0]?.author?.login)) {
        throw Error('Incomplete review threads');
      }
      threads.set(thread.id, thread);
    }
    if (!page.pageInfo.hasNextPage) break;
    const cursor = page.pageInfo.endCursor;
    if (!cursor || seen.has(cursor) || !page.nodes.length || threads.size >= count) throw Error('Incomplete review threads');
    seen.add(cursor);
    const next = await nextPage(cursor);
    if (next.number !== pr.number || next.headRefOid !== pr.headRefOid || next.state !== pr.state) {
      throw Error('PR changed while checking threads');
    }
    page = next.reviewThreads;
  }
  if (threads.size !== count) throw Error('Review threads changed during refresh');
  return {...pr, reviewThreads:{...page, nodes:[...threads.values()]}};
}

export function verifiedDetails(pr, isCrAuthor) {
  const commit = pr.commits?.nodes?.[0]?.commit;
  if (!pr.headRefOid || commit?.oid !== pr.headRefOid || !commit.checkSuites?.nodes ||
      !pr.reviews?.nodes || !pr.comments?.nodes || !pr.earlyComments?.nodes) throw Error('Incomplete GitHub checks or reviews');
  const truncated = commit.checkSuites.pageInfo?.hasNextPage !== false ||
    commit.checkSuites.nodes.some(s => !s.checkRuns?.nodes || s.checkRuns.pageInfo?.hasNextPage !== false);
  const {ci,checkSummary} = commitChecks(commit);
  const open = pr.reviewThreads.nodes.filter(t => !t.isResolved);
  const crThreads=open.filter(t => isCrAuthor(t.comments.nodes[0].author.login));
  const first=crThreads.find(t=>typeof t.path==='string' && t.path);
  const location=first && first.path.slice(-160)+(Number.isSafeInteger(first.line)?':'+first.line:'');
  return {
    ...(checkSummary ? {checkSummary} : {}),
    ...(location ? {reviewLocation:location} : {}),
    ci: truncated && ci === 'passing' ? null : ci,
    unresolvedThreads: open.length,
    unresolvedCrThreads: crThreads.length,
    partialReason: truncated ? 'Incomplete CI checks' : null
  };
}

const iso = ms => new Date(ms).toISOString();

// Keep evidence from the same head only. A failed read is never a new
// observation, and an unavailable thread count is distinct from zero.
export function partialCard(base, previous, reason, retryAt = null) {
  const prior = base.headSha && previous?.headSha === base.headSha ? previous : null;
  return {...base, ci:base.ci ?? prior?.ci ?? null, cr:prior?.cr ?? base.cr ?? {state:'pending'},
    unresolvedThreads:prior?.unresolvedThreads ?? null, unresolvedCrThreads:prior?.unresolvedCrThreads ?? null,
    checkedAt:prior?.checkedAt ?? null, partialReason:reason, retryAt};
}

export class PrCardLookup {
  constructor({fetchPull, fetchDetails, snapshot = () => null, publish = () => {}, now = Date.now, ttl = 30000}) {
    Object.assign(this, {fetchPull, fetchDetails, snapshot, publish, now, ttl});
    this.cache = new Map();
    this.pending = new Map();
    this.sweeps = new Map();
  }

  // A batch already fetching the first five cards can satisfy an individual
  // refresh. Never join a partial response or infer a merge from a missing row.
  async sweep(repository, run) {
    const slug=repository.toLowerCase();
    if (this.sweeps.has(slug)) return this.sweeps.get(slug);
    // Finish exact reads already in flight before listing heads. Otherwise an
    // older exact read could complete during a sweep and win on timestamp alone.
    const outstanding=[...this.pending].filter(([key])=>key.startsWith(slug+'#'));
    const task=Promise.allSettled(outstanding.map(([,p])=>p.request)).then(async results=>{
      const joined=new Map();
      for (const result of results) {
        const pr=result.value?.pr;
        if (pr?.state==='open' && pr.checkedAt && !pr.partialReason && !pr.staleReason) joined.set(pr.number,pr);
      }
      const result=await run(joined);
      if (result?.ok) {
        for (const [key,entry] of this.cache) {
          const pr=entry.value.pr;
          if (!key.startsWith(slug+'#')) continue;
          const current=this.snapshot(slug,pr.number);
          if ((pr.state==='open' || current) && current!==pr) {
            this.cache.delete(key);
          }
        }
      }
      return result;
    });
    this.sweeps.set(slug,task);
    try { return await task; } finally { this.sweeps.delete(slug); }
  }

  // Missing list rows may be closed or outside the first page. Never block
  // a widget snapshot on GitHub or turn a cache miss into a merge.
  peek(repository,number,projects,visible=false) {
    const slug=repository.toLowerCase();
    const project=projects.find(p=>String(p.repo||'').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase()==='https://github.com/'+slug);
    if(!/^[\w.-]+\/[\w.-]+$/.test(slug)||!Number.isSafeInteger(number)||number<1||!project)
      throw Error('Unknown PR target');
    // The list may have advanced during a joined sweep, including a reopen.
    const pr=this.snapshot(slug,number);
    if(pr)return {projectId:project.id,checkedAt:pr.checkedAt,pr};
    const key=slug+'#'+number, cached=this.cache.get(key);
    this.attempts??=new Map();
    if(visible && (!cached||this.now()-cached.at>=this.ttl) &&
      (!this.attempts.has(key)||this.now()-this.attempts.get(key)>=this.ttl)){
      this.attempts.set(key,this.now());
      if(this.attempts.size>256)this.attempts.delete(this.attempts.keys().next().value);
      void this.get(slug,number,projects).catch(()=>{});
    }
    return cached?.value;
  }

  async get(repository, number, projects, {fresh = false} = {}) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(number) || number < 1) throw Error('Invalid PR reference.');
    const slug = repository.toLowerCase();
    const project = projects.find(p => String(p.repo || '').replace(/\.git\/?$/,'').replace(/\/$/,'').toLowerCase() === 'https://github.com/'+slug);
    if (!project) throw Error('Repository is not registered in the dashboard.');
    const key = slug+'#'+number;
    const sweep=this.sweeps.get(slug);
    if (sweep) {
      const before=this.snapshot(slug,number);
      const result=await sweep.catch(()=>null);
      const row=this.snapshot(slug,number);
      if (result?.enriched && row && row!==before && row.checkedAt && !row.partialReason && !row.staleReason) {
        return {projectId:project.id,checkedAt:row.checkedAt,pr:row};
      }
    }
    const cached = this.cache.get(key);
    const listed = this.snapshot(slug,number);
    const previous = listed || cached?.value.pr;
    const head=previous?.headSha;
    const pending=this.pending.get(key);
    if (pending && pending.head===head) return pending.request;
    const reuse = !fresh && cached && cached.value.pr.headSha===head && this.now()-cached.at < this.ttl;
    if (previous && (reuse || Date.parse(previous.retryAt) > this.now())) {
      return {projectId:project.id,checkedAt:previous.checkedAt,pr:previous};
    }
    const request = this.load(slug,number,previous).then(pr => {
      // A failed request must not put an older head back after a successful poll.
      const current = this.snapshot(slug,number);
      if (current && current!==listed && (pr.staleReason ||
          (current.headSha!==head && (pr.partialReason || current.headSha!==pr.headSha)))) {
        return {projectId:project.id,checkedAt:current.checkedAt,pr:current};
      }
      const value = {projectId:project.id, checkedAt:pr.checkedAt, pr};
      this.cache.set(key, {at:this.now(),value});
      if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value);
      this.publish(slug,pr);
      return value;
    });
    this.pending.set(key,{head,request});
    try { return await request; } finally {
      if (this.pending.get(key)?.request===request) this.pending.delete(key);
    }
  }

  async load(slug,number,previous) {
    let raw;
    try {
      raw = await this.fetchPull(slug,number);
      if (raw?.number !== number || raw.html_url?.toLowerCase() !== 'https://github.com/'+slug+'/pull/'+number ||
          !['open','closed'].includes(raw.state)) throw Error('GitHub returned a different PR.');
    } catch (error) {
      if (!previous) throw error;
      return {...previous, staleReason:error.message, retryAt:error.retryAt || null};
    }
    const state = raw.merged_at || raw.merged ? 'merged' : raw.state;
    const observedAt = iso(this.now());
    const base = {number, baseSha:raw.base?.sha || null,headSha:raw.head?.sha || null, url:raw.html_url, title:raw.title, state,
      mergedAt:raw.merged_at || null, closedAt:raw.closed_at || null, draft:!!raw.draft, observedAt,
      author:{login:raw.user?.login || null, avatarUrl:raw.user?.avatar_url || null}};
    if (state !== 'open') return {...base,checkedAt:observedAt,cr:{state:'empty'}};
    try {
      if (!this.fetchDetails || !base.headSha) throw Error('GitHub details unavailable');
      const details = await this.fetchDetails(slug,base);
      const priorCi = previous?.headSha === base.headSha && details.partialReason ? previous.ci : null;
      return {...base,...details,ci:details.ci ?? priorCi ?? null,checkedAt:iso(this.now())};
    } catch (error) {
      return partialCard(base,previous,error.message,error.retryAt);
    }
  }
}
