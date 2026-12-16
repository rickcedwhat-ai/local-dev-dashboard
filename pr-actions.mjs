import fs from 'node:fs';
import { isActiveLimitedCr } from './pr-cr-status.mjs';

const routes = new Map([
  ['/api/cr-action', ['review','autofix']],
  ['/api/cr-autofix', ['autofix']],
  ['/api/cr-queue-review', ['queue','cancel']],
  ['/api/cr-preview-leftovers', ['preview']],
  ['/api/cr-resolve-leftovers', ['resolve']],
  ['/api/pr-merge', ['merge']],
  ['/api/pr-dependabot-rebase', ['rebase']]
]);
export const isActionRoute = path => routes.has(path);
const key = ref => ref.slug.toLowerCase() + '#' + ref.prNumber;
const commands = {review:'@coderabbitai review', autofix:'@coderabbitai autofix', rebase:'@dependabot rebase'};
const cooldown = 30_000;
const conflict = message => Object.assign(Error(message), {status:409});
const unconfirmed = message => Object.assign(conflict(message), {unconfirmed:true});

export function parseAction(path, body, repository) {
  if (!routes.get(path)?.includes(body?.action)) throw Error('Missing or invalid PR action');
  const {projectId, pr, headSha, action} = body;
  if (typeof projectId !== 'string' || !projectId || !Number.isSafeInteger(pr) || pr < 1 ||
      !/^[a-f0-9]{40}$/.test(typeof headSha === 'string' ? headSha : '')) {
    throw Error('Refresh the card to provide the project, PR and commit.');
  }
  const repo = repository(projectId);
  if (!repo) throw Error('Unknown project or repository');
  const allowed = ['projectId','pr','headSha','action'];
  if (action === 'resolve') allowed.push('threadIds','previewId');
  if (['queue','cancel'].includes(action)) allowed.push('limitedUntil');
  if (Object.keys(body).some(field => !allowed.includes(field))) throw Error('Unexpected PR action field');
  return {repo, ref:{projectId, slug:repo.slug, prNumber:pr, headSha}};
}

// The queue and interactive requests share one writer. Store only the
// command identity and time so a lost response survives a dashboard restart.
export class CommandReceipts {
  constructor(file, gh, now = Date.now) {
    this.file = file;
    this.gh = gh;
    this.now = now;
    try {
      const records = JSON.parse(fs.readFileSync(file,'utf8'));
      this.records = new Map(records);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.records = new Map();
    }
  }

  remember(id, pending) {
    const next = new Map(this.records);
    for (const [k,r] of next) if (!r.pending && this.now()-r.at >= cooldown) next.delete(k);
    next.set(id,{at:this.now(),pending});
    fs.writeFileSync(this.file+'.tmp',JSON.stringify([...next]),{mode:0o600});
    fs.renameSync(this.file+'.tmp',this.file);
    this.records = next;
  }

  confirm(id) {
    try { this.remember(id,false); }
    catch { throw Object.assign(Error('Command was posted but tracking failed. Check GitHub before trying again.'),{posted:true}); }
  }

  async send(ref, action, post) {
    if (!Object.hasOwn(commands,action)) throw Error('Unsupported comment');
    const id = [key(ref),ref.headSha,action].join('/');
    const prior = this.records.get(id);
    if (prior?.pending) {
      const since = new Date(prior.at - 1000).toISOString();
      const result = await this.gh(['api','repos/'+ref.slug+'/issues/'+ref.prNumber+
        '/comments?per_page=100&since='+encodeURIComponent(since)]);
      const comments = result.data;
      if (!result.ok || result.err || result.errors?.length || !Array.isArray(comments)) throw unconfirmed('Could not verify the previous request. Check GitHub before retrying.');
      const delivered = comments.find(c => c.body?.trim() === commands[action] && Date.parse(c.created_at) >= prior.at-1000);
      if (delivered) {
        this.confirm(id);
        return {ok:true, action, prNumber:ref.prNumber, reconciled:true, sentAt:delivered.created_at};
      }
      if (comments.length >= 100 || this.now()-prior.at < cooldown) {
        throw unconfirmed('Previous delivery is still uncertain. Check GitHub before retrying.');
      }
    } else if (prior && this.now()-prior.at < cooldown) {
      throw conflict('This request was already sent. Refresh the PR.');
    }
    this.remember(id,true);
    let result;
    try { result = await post(); }
    catch { throw unconfirmed('Delivery unconfirmed. The next attempt will check GitHub first.'); }
    if (!result.ok || result.err) throw unconfirmed('Delivery unconfirmed. The next attempt will check GitHub first.');
    this.confirm(id);
    return {ok:true, action, prNumber:ref.prNumber};
  }
}

export class PrActions {
  constructor(deps) {
    this.deps = deps;
    this.active = new Set();
  }

  busy(ref) { return this.active.has(key(ref)); }

  async handle(path, body, source='dashboard') {
    const {repo,ref} = parseAction(path,body,this.deps.repository);
    const {action}=body;
    const {history}=this.deps;
    if (!history || action==='preview') return this.perform(path,body,repo,ref);
    history.record(ref,{source,kind:'requested',action});
    try {
      const result=await this.perform(path,body,repo,ref);
      if (!result.ok) history.record(ref,{source,kind:'rejected',action});
      else if (['review','autofix','rebase'].includes(action)) {
        history.record(ref,{source:'github',kind:'posted',action});
      } else if (action==='merge' || action==='resolve') {
        history.record(ref,{source:'github',kind:action==='merge'?'merged':'resolved',action,count:result.resolved});
      }
      return result;
    } catch (error) {
      if (error.posted) history.record(ref,{source:'github',kind:'posted',action});
      else history.record(ref,{source,kind:error.unconfirmed?'unconfirmed':'rejected',action});
      throw error;
    }
  }

  async perform(path,body,repo,ref) {
    const {queue, gh, soak, snapshot, threads, merge, send, enabled} = this.deps;
    const {action} = body;
    const {slug,prNumber,headSha} = ref;
    if (path.startsWith('/api/cr-') && !enabled) throw Error('CR actions disabled');
    if (action === 'cancel') {
      const queued = queue?.get(ref);
      if (queued?.headSha !== headSha || body.limitedUntil !== queued.limitedUntil) throw conflict('Queue changed. Refresh first.');
      return {ok:true,entry:queue.cancel(ref)};
    }
    if (this.busy(ref) || queue?.isBusy(ref)) throw conflict('Another action is in progress on this PR.');
    this.active.add(key(ref));
    try {
      if (action === 'merge') return await merge(repo,prNumber,headSha);
      if (action === 'preview' || action === 'resolve') {
        if (soak(ref)) throw conflict('PR is soaking.');
        return await threads(repo,ref,body);
      }
      const live = await gh(['api','repos/'+slug+'/pulls/'+prNumber]);
      const pr = live.data;
      if (!live.ok || live.err || pr?.number !== prNumber || pr.state !== 'open' || pr.draft !== false ||
          pr.head?.sha !== headSha || pr.base?.repo?.full_name?.toLowerCase() !== slug.toLowerCase()) {
        throw conflict('PR changed or could not be verified. Refresh before continuing.');
      }
      if (action === 'rebase') {
        if (!/^dependabot(\[bot\])?$/i.test(pr.user?.login) || soak(ref)?.state === 'soaking') {
          throw conflict('Expected an eligible Dependabot PR.');
        }
        return await send(ref,action);
      }
      if (soak(ref)) throw conflict('PR is soaking.');
      if (action === 'autofix') return await send(ref,action);
      if (!queue) throw Error('Review queue unavailable');
      if (action === 'review') return await queue.manual(ref);
      if (action === 'queue') {
        const card = snapshot(ref);
        if (card?.headSha !== headSha || !isActiveLimitedCr(card.cr) || card.cr.limitedUntil !== body.limitedUntil) {
          throw conflict('Limit changed. Refresh the PR first.');
        }
        return {ok:true,entry:queue.schedule(ref,card.cr,true)};
      }
      throw Error('Unknown action');
    } finally { this.active.delete(key(ref)); }
  }
}

export async function servePrAction(req, res, path, prActions) {
  const send = (status,result) => {
    res.writeHead(status,{'Content-Type':'application/json'});
    res.end(JSON.stringify(result));
  };
  if (req.method !== 'POST') return send(405,{error:'POST required'});
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return send(415,{error:'JSON required'});
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 32768) return send(413,{error:'PR request too large'});
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const source = req.headers['x-dashboard-client']==='widget' ? 'widget' : 'dashboard';
    const result = await prActions.handle(path,payload,source);
    send(result.ok ? 200 : (result.status || 502),result);
  } catch (error) {
    send(error.status || 400,{ok:false,error:error.message});
  }
  return;
}
