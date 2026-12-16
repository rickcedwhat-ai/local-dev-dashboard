import fs from 'node:fs';
import { parseAutofixStatus } from './cr-autofix.mjs';

const MAX_PRS = 128;
const MAX_EVENTS = 32;
const sources = new Set(['dashboard','widget','github','queue','agent']);
const kinds = new Set([
  'requested','posted','rejected','unconfirmed','queued','rescheduled','retrying',
  'skipped','failed','canceled','limited','reviewing','reviewed','feedback',
  'autofix-running','autofix-completed','autofix-failed','autofix-blocked',
  'started','waiting','finished','handoff','resolved','merged','closed'
]);
const actions = new Set(['review','autofix','queue','cancel','resolve','merge','rebase','codex']);
const providers = new Set(['codex','cursor','antigravity']);
const key = (slug,n) => typeof slug==='string' && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(slug) &&
  Number.isSafeInteger(n) && n>0 ? slug.toLowerCase()+'#'+n : null;

function time(value) {
  if (typeof value!=='number' && typeof value!=='string') return;
  const date=new Date(value);
  if (Number.isFinite(date.getTime())) return date.toISOString();
}

// Project only known metadata, including when reloading from disk. In particular,
// never copy a GitHub response, action body, queue error or agent report here.
function clean(input) {
  const at=time(input?.at);
  if (!at || !sources.has(input.source) || !kinds.has(input.kind)) return null;
  const event={at,source:input.source,kind:input.kind};
  if (typeof input.headSha==='string' && /^[a-f0-9]{40}$/i.test(input.headSha)) event.headSha=input.headSha;
  if (actions.has(input.action)) event.action=input.action;
  if (Number.isSafeInteger(input.count) && input.count>=0) event.count=input.count;
  if (time(input.until)) event.until=time(input.until);
  if (input.source==='agent') event.agent=providers.has(input.agent) ? input.agent : 'other';
  return event;
}
const chronological=(a,b)=>a.at.localeCompare(b.at);

function redundant(rows,event) {
  if (event.source!=='github') return false;
  if (event.kind==='reviewed' || event.kind.startsWith('autofix-')) {
    // A delayed poll can report an older update after a newer one arrived.
    return rows.some(e=>e.source==='github' && e.kind===event.kind &&
      e.headSha===event.headSha && e.at===event.at);
  }
  const last=rows.findLast(e=>e.source==='github' && e.kind===event.kind);
  if (!last || last.headSha!==event.headSha) return false;
  if (event.kind==='feedback') return last.count===event.count;
  if (event.kind==='limited') return last.until===event.until;
  if (event.kind==='reviewing') {
    return rows.findLast(e=>['reviewed','reviewing','limited'].includes(e.kind) ||
      (e.kind==='posted' && e.action==='review'))===last;
  }
  if (['merged','closed'].includes(event.kind)) return true;
  return event.kind!=='posted' && last.at===event.at;
}

// A command or a pending check can stop a retry, but only a submitted
// review for this exact head is evidence of completion here.
export function submittedReview(reviews,headSha,isRateLimitSignal) {
  const latest=reviews.findLast(r=>headSha && r.commit?.oid===headSha &&
    time(r.submittedAt) && !isRateLimitSignal(r.body));
  if (latest) return {source:'github',kind:'reviewed',at:latest.submittedAt};
}

export class PrActivity {
  constructor(file,{now=Date.now,warn=console.warn}={}) {
    this.file=file;
    this.now=now;
    this.warn=warn;
    this.rows=new Map();
    try {
      const entries=JSON.parse(fs.readFileSync(file,'utf8'));
      for (const [id,items] of entries.slice(-MAX_PRS)) {
        const [slug,n]=id.split('#');
        if (key(slug,Number(n))===id && Array.isArray(items)) {
          this.rows.set(id,items.map(clean).filter(Boolean).sort(chronological).slice(-MAX_EVENTS));
        }
      }
    } catch (error) {
      if (error.code!=='ENOENT') {
        this.file=null; // Don't overwrite a damaged file, or block review delivery.
        warn('PR history could not be read. New events will be kept in memory.');
      }
    }
  }

  recent(slug,number) {
    return (this.rows.get(key(slug,number)) || []).slice(-12);
  }

  record(ref,...events) {
    const id=key(ref.slug,ref.prNumber);
    if (!id) return;
    const rows=this.rows.get(id) || [];
    const next=rows.slice();
    for (const raw of events) {
      const event=clean({...raw,at:raw.at ?? this.now(),headSha:ref.headSha});
      if (!event || redundant(next,event)) continue;
      next.push(event);
    }
    if (next.length===rows.length) return;
    const retained=next.sort(chronological).slice(-MAX_EVENTS);
    if (retained.every((item,i)=>item===rows[i])) return;
    this.rows.delete(id);
    this.rows.set(id,retained);
    if (this.rows.size>MAX_PRS) this.rows.delete(this.rows.keys().next().value);
    if (!this.file) return;
    try {
      fs.writeFileSync(this.file+'.tmp',JSON.stringify([...this.rows]),{mode:0o600});
      fs.renameSync(this.file+'.tmp',this.file);
    } catch {
      this.warn('Could not persist PR history. Keeping events in memory.');
    }
  }

  // Queue state is durable before the callback runs. Ignore bookkeeping
  // changes such as polling an already posted command for a rate limit.
  queue(job,prior) {
    const step = (kind,until) => ({source:'queue',kind,action:'review',until});
    const events=[];
    if (job.state==='queued' && job.limitedUntil) {
      events.push({source:'github',kind:'limited',until:job.limitedUntil});
    }
    if (job.state==='queued' || job.state==='retrying') {
      if (job.fireAt!==prior?.fireAt || job.state!==prior?.state) {
        events.push(step(job.state==='queued' && prior?.state!=='queued' ? 'queued':'rescheduled',job.fireAt));
      }
    } else if (job.state==='sending') {
      events.push(step('retrying'));
    } else if (job.state==='posted' && ['sending','retrying','queued'].includes(prior?.state)) {
      events.push({source:'github',kind:'posted',action:'review'});
    } else if (['canceled','failed','skipped'].includes(job.state) && job.state!==prior?.state) {
      events.push(step(job.state));
    }
    if (events.length) this.record(job,...events);
  }

  // Only verified GitHub data enters this path, before optimistic overlays.
  observe(ref,pr,cr,{isCrAuthor,isRateLimitSignal,crFinishedClearFromText}) {
    const bot=r=>isCrAuthor(r.author?.login);
    const comments=[...pr.earlyComments.nodes,...pr.comments.nodes].filter(bot);
    const latest=submittedReview(pr.reviews.nodes.filter(bot),ref.headSha,isRateLimitSignal);
    const events=[];
    if (latest) {
      events.push(latest);
    } else if (cr.state==='clear') {
      const committed=Date.parse(pr.commits.nodes[0].commit.committedDate);
      const summary=comments.filter(c=>crFinishedClearFromText(c.body))
        .map(c=>Date.parse(c.updatedAt || c.createdAt)).filter(t=>t>=committed);
      if (summary.length) events.push({source:'github',kind:'reviewed',at:Math.max(...summary)});
    }
    if (cr.state==='limited') events.push({source:'github',kind:'limited',until:cr.limitedUntil});
    if (cr.state==='reviewing') events.push({source:'github',kind:'reviewing'});
    if (cr.state==='actionable' || cr.state==='clear') {
      events.push({source:'github',kind:'feedback',count:cr.actionable});
    }
    const fix=parseAutofixStatus(comments);
    if (fix && fix.at>=Date.parse(pr.commits.nodes[0].commit.committedDate)) {
      const phase=fix.phase==='delivery'?'blocked':fix.phase;
      events.push({source:'github',kind:'autofix-'+phase,at:fix.at});
    }
    if (events.length) this.record(ref,...events);
  }
}
