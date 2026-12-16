// One slot per tick. Exact reads are cheaper than reloading every PR in a
// repository. Reserve at least every other due slot for discovering new PRs.
const SWEEP = 120_000;
const ACTIVE = 20_000;
const RECENT = 90_000;
const VISIBLE = 35_000;
const key = (slug, number) => slug.toLowerCase()+'#'+number;

export class GithubPoll {
  constructor(now = Date.now) {
    this.now = now;
    this.swept = new Map();
    this.exact = new Map();
    this.visible = new Map();
    this.changed = new Map();
    this.lastWasExact = false;
  }

  focus(slug, number) {
    this.visible.set(key(slug,number),this.now()+VISIBLE);
  }

  // Hints can prioritize known cards only. Never fetch a supplied repository.
  widgetFocus(header, cards) {
    if (!header || typeof header!=='string' || header.length>1500) return;
    const wanted=new Set(header.toLowerCase().split(',',8));
    for (const [slug,rows] of cards) {
      for (const {number} of rows) if (wanted.has(key(slug,number))) this.focus(slug,number);
    }
  }

  // Observation timestamps change on every poll. Only actual changes to
  // GitHub state should keep a settled PR in the faster rotation.
  observe(slug, previous, cards) {
    const fields = p => [p.headSha,p.ci,p.mergeBlock,p.changesRequested,p.cr?.state,
      p.cr?.actionable,p.unresolvedThreads,p.cr?.autofix?.phase];
    for (const card of cards) {
      const id = key(slug,card.number);
      const prior = previous?.find(p=>p.number===card.number);
      if (previous && (!prior || JSON.stringify(fields(prior))!==JSON.stringify(fields(card)))) {
        this.changed.set(id,this.now()+RECENT);
      }
    }
  }

  next(repos, cards, {canReadDetails = true} = {}) {
    const now = this.now();
    const ids = new Set();
    const slugs = new Set();
    let sweep, fast;
    for (const repo of repos) {
      const slug = repo.slug.toLowerCase();
      if (slugs.has(slug)) continue;
      slugs.add(slug);
      const at = this.swept.get(slug) ?? -Infinity;
      if (now-at>=SWEEP && (!sweep || at<sweep.at)) sweep={repo,at};
      for (const p of cards(repo.slug) || []) {
        const id = key(slug,p.number);
        ids.add(id);
        if (!canReadDetails || !p.headSha || Date.parse(p.retryAt)>now) continue;
        const active = p.ci==='running' || ['reviewing','autofixing'].includes(p.cr?.state);
        if (!active && !(this.visible.get(id)>now) && !(this.changed.get(id)>now)) continue;
        const last = this.exact.get(id);
        const checked = Date.parse(p.checkedAt);
        const seen = Math.max(last?.head===p.headSha ? last.at : -Infinity,
          Number.isFinite(checked) ? Math.min(checked,now) : -Infinity);
        if (now-seen>=ACTIVE && (!fast || seen<fast.seen)) fast={repo,pr:p,id,seen};
      }
    }
    for (const [id,until] of this.visible) if (!ids.has(id) || until<=now) this.visible.delete(id);
    for (const [id,until] of this.changed) if (!ids.has(id) || until<=now) this.changed.delete(id);
    for (const id of this.exact.keys()) if (!ids.has(id)) this.exact.delete(id);
    for (const slug of this.swept.keys()) if (!slugs.has(slug)) this.swept.delete(slug);

    if (fast && (!sweep || (!this.lastWasExact && sweep.repo!==fast.repo))) {
      this.lastWasExact=true;
      this.exact.set(fast.id,{head:fast.pr.headSha,at:now});
      return {repo:fast.repo,number:fast.pr.number};
    }
    if (!sweep) return null;
    this.lastWasExact=false;
    this.swept.set(sweep.repo.slug.toLowerCase(),now);
    return {repo:sweep.repo};
  }
}
