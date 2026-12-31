// Only queried on demand, independently of the status and PR polling loops.
const cacheMs = 5 * 60_000;
const retryMs = 30_000;
const batchSize = 6;
const maxBatches = 20;
const staleMs = 15 * 60_000;
const denied = error => ['NOT_FOUND','FORBIDDEN','UNAUTHORIZED'].includes(error.type);
const maxPages = 10;

function registered(projects, parseRepo) {
  const repos = new Map();
  for (const project of projects) {
    const repo = parseRepo(project.repo);
    if (!repo) continue;
    const slug = repo.slug.toLowerCase();
    if (!repos.has(slug)) repos.set(slug, {slug, id:project.id, name:project.name});
  }
  return [...repos.values()];
}

// GraphQL's issues connection excludes pull requests. Alias repositories so
// one inaccessible project doesn't prevent using the other results.
function query(batch) {
  const fields = batch.map(({slug, cursor, labels}, i) => {
    const [owner,name] = slug.split('/').map(s => JSON.stringify(s));
    const repo = `r${i}: repository(owner:${owner},name:${name})`;
    if (labels.length) {
      const {number,after} = labels[0];
      return `${repo} { issue(number:${number}) {
        labels(first:100,after:${JSON.stringify(after)}) { nodes{name} pageInfo{hasNextPage endCursor} }
      } }`;
    }
    return `${repo} {
      issues(states:[OPEN],first:100,after:${JSON.stringify(cursor)},orderBy:{field:CREATED_AT,direction:DESC}) {
        nodes { number title updatedAt labels(first:20){nodes{name} pageInfo{hasNextPage endCursor}} assignees(first:10){nodes{login}} }
        pageInfo { hasNextPage endCursor }
      }
    }`;
  });
  return 'query { viewer { login } ' + fields.join('\n') + ' }';
}

function appendLabels(job, item, connection, previous=null) {
  const {hasNextPage,endCursor} = connection.pageInfo;
  if (typeof hasNextPage !== 'boolean' || !Array.isArray(connection.nodes)) throw Error('Invalid labels');
  for (const label of connection.nodes) {
    if (typeof label.name !== 'string') throw Error('Invalid label');
    item.labels.push(label.name);
  }
  if (hasNextPage) {
    if (typeof endCursor !== 'string' || !endCursor || previous === endCursor) throw Error('Invalid label cursor');
    job.labels.push({number:item.number, after:endCursor});
  }
}

function issue(node, login) {
  if (!Number.isSafeInteger(node.number) || node.number <= 0 || typeof node.title !== 'string' ||
      !Number.isFinite(Date.parse(node.updatedAt))) throw Error('Invalid issue');
  return {
    number:node.number, title:node.title, updatedAt:node.updatedAt,
    mine:node.assignees.nodes.some(a => a.login === login),
    labels:[]
  };
}

export class OpenIssues {
  constructor({gh, parseRepo, now=Date.now, paused=()=>false}) {
    this.gh = gh;
    this.paused = paused;
    this.parseRepo = parseRepo;
    this.now = now;
    this.cache = new Map();
    this.completionChecks = new WeakMap();
    this.completionOffsets = new Map();
  }

  // An absent row alone cannot distinguish completion from revoked access,
  // transfer, pagination or another closure reason. Verify exact issue IDs.
  async completed(slug, keys) {
    const page=this.cache.get(slug);
    if (!keys.length || !page || page.problem || !this.login ||
        page.expires<=this.now() || this.paused()) return [];
    const open=new Set(page.issues.map(issue=>slug+'#'+issue.number));
    const missing=keys.filter(key=>!open.has(key) && key.startsWith(slug+'#') &&
      /^[1-9]\d*$/.test(key.split('#')[1]) && Number(key.split('#')[1])<=2147483647);
    if (!missing.length) return [];

    // Share one bounded check per fresh repository snapshot, including
    // concurrent widget/dashboard reads. Rotate large sets on later loads.
    if (!this.completionChecks.has(page)) {
      const offset=(this.completionOffsets.get(slug)||0)%missing.length;
      const batch=missing.slice(offset,offset+40);
      this.completionOffsets.set(slug,offset+batch.length);
      this.completionChecks.set(page,this.verifyCompleted(slug,batch,this.login).catch(()=>[]));
    }
    const confirmed=await this.completionChecks.get(page);
    return this.cache.get(slug)===page ? confirmed : [];
  }

  async verifyCompleted(slug,batch,login) {
    const [owner,name]=slug.split('/').map(s=>JSON.stringify(s));
    const fields=batch.map((key,i)=>
      'i'+i+':issue(number:'+key.split('#')[1]+'){number state stateReason repository{nameWithOwner}}');
    const query='query {viewer{login} repository(owner:'+owner+',name:'+name+') {'+fields.join(' ')+'}}';
    const result=await this.gh(['api','graphql','-f','query='+query]);
    if (!result.ok || result.err || result.errors?.length || result.accessDenied || result.rateLimited ||
        result.data?.viewer?.login!==login || this.login!==login) return [];
    return batch.filter((key,i)=>{
      const issue=result.data.repository?.['i'+i];
      return issue?.state==='CLOSED' && issue.stateReason==='COMPLETED' &&
        issue.repository?.nameWithOwner?.toLowerCase()===slug &&
        issue.number===Number(key.split('#')[1]);
    });
  }

  async read(projects, force=false) {
    const repos = registered(projects,this.parseRepo);
    // Join an in-flight load even for explicit refreshes. A registration
    // change during that load may still need another batch.
    while (this.pending) {
      await this.pending;
      force = false;
    }
    const due = repos.filter(({slug}) => {
      const cached = this.cache.get(slug);
      return !cached || this.now() >= (force ? cached.retryAt : cached.expires);
    });
    if (due.length) {
      this.pending = this.load(due).finally(() => { this.pending = null; });
      await this.pending;
    }
    return this.snapshot(projects);
  }

  snapshot(projects) {
    return registered(projects,this.parseRepo).map(repo => {
      const {checkedAt=null, issues=[], problem=null} = this.cache.get(repo.slug) || {};
      if (problem && checkedAt != null && this.now()-checkedAt >= staleMs) {
        this.cache.delete(repo.slug);
        return {...repo, checkedAt:null, issues:[], problem};
      }
      return {...repo, checkedAt, issues, problem};
    });
  }

  async load(repos) {
    const work = repos.map(repo => ({slug:repo.slug, cursor:null, issues:new Map(), labels:[], pages:0}));
    const fail = (slug, problem) => {
      const retryAt = this.now()+retryMs;
      const old = this.cache.get(slug);
      const retain = problem !== 'denied' && old?.checkedAt != null && this.now()-old.checkedAt < staleMs;
      this.cache.set(slug, {...(retain ? old : {}), problem, expires:retryAt, retryAt});
    };
    let batches = 0;
    while (work.length) {
      if (this.paused() || ++batches > maxBatches) {
        for (const {slug} of work) fail(slug,'paused');
        break;
      }
      const batch = work.splice(0,batchSize);
      const result = await this.gh(['api','graphql','-f','query='+query(batch)]);
      const login = result.data?.viewer?.login;
      if (result.accessDenied || result.errors?.some(e=>denied(e) && (!login || !e.path?.length)) ||
          (login && this.login && this.login !== login)) {
        this.login = login;
        this.cache.clear();
        for (const {slug} of repos) fail(slug,'denied');
        break;
      }
      if (!result.ok || !login) {
        for (const {slug} of [...batch,...work]) fail(slug, result.rateLimited ? 'rate-limit' : 'unavailable');
        break;
      }
      this.login = login;
      batch.forEach((job,i) => {
        const alias = 'r'+i;
        const {slug,issues} = job;
        const errors = result.errors?.filter(e => !e.path?.length || e.path[0] === alias) || [];
        if (errors.some(denied)) return fail(slug,'denied');
        if (errors.length) return fail(slug,'unavailable');
        const repo = result.data[alias];
        try {
          if (job.labels.length) {
            const {number,after} = job.labels.shift();
            appendLabels(job,issues.get(number),repo.issue.labels,after);
          } else {
            const {nodes,pageInfo} = repo.issues;
            if (!Array.isArray(nodes) || typeof pageInfo.hasNextPage !== 'boolean') throw Error('Invalid page');
            for (const node of nodes) {
              const item = issue(node,login);
              issues.set(item.number,item);
              appendLabels(job,item,node.labels);
            }
            const {hasNextPage,endCursor} = pageInfo;
            if (hasNextPage && (!endCursor || typeof endCursor !== 'string' || job.cursor === endCursor)) {
              throw Error('Invalid issue cursor');
            }
            job.pages++;
            job.cursor = hasNextPage ? endCursor : null;
          }
        } catch {
          return fail(slug,'unavailable');
        }
        if (job.labels.length || (job.cursor && job.pages < maxPages)) {
          work.push(job);
          return;
        }
        const checkedAt = this.now();
        this.cache.set(slug, {checkedAt, issues:[...issues.values()], expires:checkedAt+cacheMs,
          retryAt:checkedAt+retryMs, problem:job.cursor ? 'limit' : null});
      });
    }
  }
}
