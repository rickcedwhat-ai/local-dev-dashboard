// Only queried on demand, independently of the status and PR polling loops.
const cacheMs = 5 * 60_000;
const batchSize = 6;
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
  const fields = batch.map(({slug, cursor}, i) => {
    const [owner,name] = slug.split('/').map(s => JSON.stringify(s));
    return `r${i}: repository(owner:${owner},name:${name}) {
      issues(states:[OPEN],first:100,after:${JSON.stringify(cursor)},orderBy:{field:CREATED_AT,direction:DESC}) {
        nodes { number title updatedAt labels(first:20){nodes{name}} assignees(first:10){nodes{login}} }
        pageInfo { hasNextPage endCursor }
      }
    }`;
  });
  return 'query { viewer { login } ' + fields.join('\n') + ' }';
}

function issue(node, login) {
  if (!Number.isSafeInteger(node.number) || node.number <= 0 || typeof node.title !== 'string' ||
      !Number.isFinite(Date.parse(node.updatedAt))) throw Error('Invalid issue');
  return {
    number:node.number, title:node.title, updatedAt:node.updatedAt,
    mine:node.assignees.nodes.some(a => a.login === login),
    labels:node.labels.nodes.map(label => label.name).filter(name => typeof name === 'string')
  };
}

export class OpenIssues {
  constructor({gh, parseRepo, now=Date.now}) {
    this.gh = gh;
    this.parseRepo = parseRepo;
    this.now = now;
    this.cache = new Map();
  }

  async read(projects, force=false) {
    const repos = registered(projects,this.parseRepo);
    // Join an in-flight load even for explicit refreshes. A registration
    // change during that load may still need another batch.
    while (this.pending) {
      await this.pending;
      force = false;
    }
    const due = repos.filter(({slug}) => force || !(this.cache.get(slug)?.expires > this.now()));
    if (due.length) {
      this.pending = this.load(due).finally(() => { this.pending = null; });
      await this.pending;
    }
    return repos.map(repo => {
      const {checkedAt=null, issues=[], problem=null} = this.cache.get(repo.slug) || {};
      return {...repo, checkedAt, issues, problem};
    });
  }

  async load(repos) {
    const work = repos.map(repo => ({slug:repo.slug, cursor:null, issues:new Map(), pages:0}));
    const fail = (slug, problem) => {
      this.cache.set(slug, {...this.cache.get(slug), problem, expires:this.now()+30_000});
    };
    while (work.length) {
      const batch = work.splice(0,batchSize);
      const result = await this.gh(['api','graphql','-f','query='+query(batch)]);
      if (!result.ok || !result.data?.viewer?.login) {
        for (const {slug} of [...batch,...work]) fail(slug, result.rateLimited ? 'rate-limit' : 'unavailable');
        break;
      }
      batch.forEach((job,i) => {
        const alias = 'r'+i;
        const {slug,issues} = job;
        const page = result.data[alias]?.issues;
        if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean' ||
            result.errors?.some(error => !error.path || error.path[0] === alias)) {
          return fail(slug,'unavailable');
        }
        try {
          for (const node of page.nodes) issues.set(node.number,issue(node,result.data.viewer.login));
        } catch {
          return fail(slug,'unavailable');
        }
        const {hasNextPage,endCursor} = page.pageInfo;
        if (hasNextPage && ++job.pages < maxPages) {
          if (!endCursor || typeof endCursor !== 'string' || job.cursor === endCursor) return fail(slug,'unavailable');
          job.cursor = endCursor;
          work.push(job);
          return;
        }
        const checkedAt = this.now();
        this.cache.set(slug, {checkedAt, issues:[...issues.values()], expires:checkedAt+cacheMs,
          problem:hasNextPage ? 'limit' : null});
      });
    }
  }
}
