import fs from 'node:fs';

const BUFFER = 60_000;
const SPACING = 180_000;
const BACKOFF = [30_000, 60_000, 120_000];
const active = job => ['queued', 'retrying', 'sending'].includes(job?.state);
const iso = ms => new Date(ms).toISOString();
const key = ({slug, prNumber}) => slug.toLowerCase() + '#' + prNumber;

// One writer (the local dashboard) owns the file. Persist before exposing a
// transition in memory, especially the intent immediately before a GitHub POST.
export class ReviewQueue {
  constructor({file, inspect, post, now = Date.now, blocked = () => false, history}) {
    this.history = history;
    this.blocked = blocked;
    this.file = file;
    this.inspect = inspect;
    this.post = post;
    this.now = now;
    this.jobs = new Map();
    this.busy = new Set();
    this.lastFire = null;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!Array.isArray(data?.entries)) throw Error('Invalid review queue');
    for (const entry of data.entries) {
      // Older queues did not record a head. Never replay one against an unknown commit.
      const job = entry.state ? entry : {
        ...entry, state: 'failed', fireAt: null, attempts: 0,
        error: 'Legacy job has no saved commit. Queue again to confirm the current head.'
      };
      this.jobs.set(key(job), job);
    }
  }

  isBusy(ref) { return this.busy.has(key(ref)); }
  get(ref) { return this.jobs.get(key(ref)); }

  save(job, track=true) {
    const next = new Map(this.jobs);
    next.set(key(job), job);
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({entries: [...next.values()]}, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(tmp, this.file);
    const previous = this.get(job);
    this.jobs = next;
    if (track) this.history?.queue(job,previous);
    return job;
  }

  stop(job, state, reason) {
    return this.save({...job, state, error: reason, fireAt: null, checkAt: null});
  }

  cancel(ref) {
    const job = this.get(ref);
    if (!active(job)) throw Error('Nothing queued');
    if (job.state === 'sending' && this.busy.has(key(ref))) throw Error('Review submission already in progress');
    return this.stop(job, 'canceled', null);
  }

  // Reserve distinct due times even before the first sibling has fired.
  slot(ref, due) {
    const others = [...this.jobs.values()].filter(j =>
      j.slug.toLowerCase() === ref.slug.toLowerCase() && j.prNumber !== ref.prNumber);
    const slots = others.flatMap(j => [j.fireAt, j.lastAttemptAt || j.previousAttemptAt])
      .map(Date.parse).filter(Number.isFinite).sort((a,b) => a-b);
    for (const at of slots) if (Math.abs(due - at) < SPACING) due = at + SPACING;
    return iso(due);
  }

  schedule(ref, cr, force = false) {
    const until = Date.parse(cr.limitedUntil);
    if (!ref.headSha || !Number.isFinite(until)) throw Error('Missing review head or reset time');
    const old = this.get(ref);
    if (force && (this.busy.has(key(ref)) || active(old))) throw Error('A review is already queued or in progress');
    if (!force && old?.limitedUntil === iso(until)) return old;
    return this.save({...ref, state: 'queued', attempts: 0, failures: 0,
      previousAttemptAt: old?.lastAttemptAt || old?.previousAttemptAt || null,
      queuedAt: iso(this.now()), limitedUntil: iso(until), limitedSince: cr.limitedSince || null,
      fireAt: this.slot(ref, Math.max(this.now(), until + BUFFER))});
  }

  // Called only by the background refresh, never by status consumers.
  observe(ref, cr, eligible = true) {
    if (this.busy.has(key(ref)) || !ref.headSha) return;
    const job = this.get(ref);
    if ((active(job) || job?.state === 'posted') && (!eligible || job.headSha !== ref.headSha)) {
      return this.stop(job, 'skipped', 'PR no longer eligible or head changed');
    }
    if (!eligible || cr?.state !== 'limited') return;
    if (job?.state === 'skipped' && job.headSha !== ref.headSha &&
        !(Date.parse(cr.limitedSince) > Date.parse(job.lastAttemptAt || job.queuedAt))) return;
    const until = Date.parse(cr.limitedUntil);
    if (!Number.isFinite(until) || until <= this.now()) return;
    if (job?.limitedUntil && until <= Date.parse(job.limitedUntil)) return;
    if (job?.state === 'posted' && Date.parse(cr.limitedSince) < Date.parse(job.lastAttemptAt) - 1000) return;
    if (job?.state === 'sending' || job?.state === 'retrying') return;
    return this.schedule(ref, cr);
  }

  decorate(cr, ref) {
    if (!cr) return cr;
    const job = this.get(ref);
    const {queuedReview, reviewRetry, ...base} = cr;
    if (!job || (ref.headSha && job.headSha && job.headSha !== ref.headSha)) return base;
    const {state, fireAt, limitedUntil, queuedAt, lastAttemptAt, attempts, error} = job;
    const info = {state, fireAt, limitedUntil, queuedAt, lastAttemptAt, attempts, error};
    return {...base, reviewRetry: info, queuedReview: active(job) ? info : null};
  }

  // A successful manual action is observed for a limit even for PRs outside
  // the rotating list. Monitoring a success never resends the original post.
  async manual(ref) {
    const id = key(ref);
    if (this.busy.has(id)) throw Error('Review already in progress');
    this.busy.add(id);
    try {
      const at = this.now();
      const result = await this.post(ref);
      if (result.ok) {
        try { this.recordPost({...ref, lastAttemptAt: result.sentAt || iso(at), attempts: 1}, false); }
        catch { throw Object.assign(Error('Review was posted but tracking failed. Check GitHub before trying again.'),{posted:true}); }
      }
      return result;
    } finally { this.busy.delete(id); }
  }

  recordPost(job, notify = true) {
    const saved = this.save({...job, state: 'posted', fireAt: null, checkAt: iso(this.now() + 30_000), error: null},notify);
    if (notify) this.lastFire = {projectId: job.projectId, prNumber: job.prNumber, at: iso(this.now()), ok: true};
    return saved;
  }

  retry(job, error) {
    const failures = job.failures || 0;
    const message = String(error?.message || error || 'GitHub unavailable').slice(0, 240);
    if (failures >= BACKOFF.length) {
      this.stop(job, 'failed', message);
      this.lastFire = {projectId: job.projectId, prNumber: job.prNumber, at: iso(this.now()), ok:false, error:message};
      return;
    }
    return this.save({...job, state: 'retrying', error: message, failures: failures + 1,
      fireAt: this.slot(job, this.now() + BACKOFF[failures])});
  }

  async run(job) {
    const watching = job.state === 'posted';
    let snapshot;
    try {
      snapshot = await this.inspect(job);
    } catch (error) {
      // A GitHub API throttle is independent of CodeRabbit's review window.
      // Keep this job due without spending one of its delivery attempts.
      if (this.get(job) !== job || this.blocked(job)) return;
      if (!watching) return this.retry(job, error);
      return this.save({...job, checkAt: this.nextCheck(job)});
    }
    if (this.get(job) !== job) return; // canceled while checking GitHub
    if (!snapshot.eligible || !job.headSha || snapshot.headSha !== job.headSha) {
      return this.stop(job, 'skipped', 'Closed, draft, soaking or superseded PR');
    }
    const {limit, reviewed, delivered} = snapshot;
    if (!reviewed && limit && Date.parse(limit.limitedUntil) > (Date.parse(job.limitedUntil) || 0)
        && (!job.lastAttemptAt || Date.parse(limit.limitedSince) >= Date.parse(job.lastAttemptAt) - 1000)) {
      return this.schedule(jobRef(job), limit);
    }
    if (watching) return this.save({...job, checkAt: reviewed ? null : this.nextCheck(job)});
    if (delivered && job.lastAttemptAt) return this.recordPost(job);
    if (reviewed) return this.stop(job, 'skipped', 'Review already started');

    if (this.blocked(job)) return;

    // Persist the in-flight state. A restart must inspect delivery before
    // retrying, even if the process died just after GitHub accepted the post.
    const sending = this.save({...job, state: 'sending', attempts: job.attempts + 1,
      lastAttemptAt: iso(this.now()), fireAt: iso(this.now() + 60_000)});
    let result;
    try { result = await this.post(sending); }
    catch (error) {
      if (error.unconfirmed) this.history?.record(job,{source:'queue',kind:'unconfirmed',action:'review'});
      return this.retry(sending, error);
    }
    if (!result.ok) return this.retry(sending, result.error);
    return this.recordPost(sending);
  }

  nextCheck(job) {
    return this.now() - Date.parse(job.lastAttemptAt) < 300_000 ? iso(this.now() + 60_000) : null;
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const time = j => Date.parse(j.state === 'posted' ? j.checkAt : active(j) ? j.fireAt : null);
      const due = [...this.jobs.values()].filter(j => time(j) <= this.now()).sort((a,b) => time(a)-time(b));
      for (const job of due) {
        const id = key(job);
        if (this.get(job) !== job || this.busy.has(id) || this.blocked(job)) continue;
        // Several timers can expire together while the machine is asleep.
        if (active(job)) {
          const last = Math.max(0, ...[...this.jobs.values()].filter(j =>
            j.slug.toLowerCase() === job.slug.toLowerCase() && j.prNumber !== job.prNumber).map(j => Date.parse(j.lastAttemptAt || j.previousAttemptAt) || 0));
          if (last && last + SPACING > this.now()) {
            this.save({...job, fireAt: this.slot(job, last + SPACING)});
            continue;
          }
        }
        this.busy.add(id);
        try { await this.run(job); } finally { this.busy.delete(id); }
      }
    } finally { this.ticking = false; }
  }
}

function jobRef({projectId, slug, prNumber, headSha}) {
  return {projectId, slug, prNumber, headSha};
}
