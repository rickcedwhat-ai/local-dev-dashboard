import fs from 'node:fs';
import {readQueue} from './public/up-next.js';

function check(ok, status=400) {
  if (!ok) throw Object.assign(Error('Invalid queue request'), {status});
}

export function update(state, request) {
  const {action,slug,version,keys,reason} = request;
  check(version === state.version,409);
  const next = {version:version+1, keys:state.keys};
  // Capture data only. Repeated undo/redo must never nest history.
  const snapshot = {keys:state.keys};
  if (state.proposal) snapshot.proposal = state.proposal;
  if (state.dismissed) snapshot.dismissed = state.dismissed;
  if (action === 'undo' || action === 'redo') {
    check(state[action]);
    const inverse = action === 'undo' ? 'redo' : 'undo';
    return {...next,...state[action],[inverse]:snapshot};
  }
  if (['apply','dismiss','edit'].includes(action)) {
    // Store only one undo level, scoped to this version and repository.
    next.undo = snapshot;
  }
  if (action === 'apply' || action === 'dismiss') {
    check(state.proposal);
    if (action === 'apply') next.keys = state.proposal.keys;
    else next.dismissed = state.proposal.keys;
    return next;
  }
  check(Array.isArray(keys) && keys.length <= 2000 &&
    readQueue(JSON.stringify(keys)).length === keys.length &&
    keys.every(key=>key.startsWith(slug+'#')));
  if (action === 'edit') return {...next,keys};
  check(action === 'suggest' && typeof reason === 'string' && reason.trim() && reason.length<=600);
  const existing = new Set(state.keys);
  check(keys.length === existing.size && keys.every(key=>existing.has(key)) &&
    keys.some((key,i)=>key!==state.keys[i]) && keys.join()!==state.dismissed?.join());
  return {version:next.version,keys:state.keys,proposal:{keys,reason:reason.trim()}};
}

export class Queues {
  constructor(file,onChange=()=>{}) {
    this.onChange=onChange;
    this.file = file;
    this.data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {};
  }
  save(changes) {
    const data={...this.data,...changes};
    fs.writeFileSync(this.file+'.tmp',JSON.stringify(data),{mode:0o600});
    fs.renameSync(this.file+'.tmp',this.file);
    this.data=data;
    for(const slug of Object.keys(changes))this.onChange(slug);
  }
  get(slug) { return this.data[slug] || {version:0,keys:[]}; }

  async reconcile(slugs,issues) {
    // Serialize checks to respect the existing GitHub budget. Never apply
    // results to a queue edited while the verification was in flight.
    for(const slug of slugs) {
      const current=this.get(slug);
      if(!current.keys.length || !issues.completed) continue;
      const completed=new Set(await issues.completed(slug,current.keys));
      if(!completed.size || this.get(slug)!==current) continue;
      const keys=current.keys.filter(key=>!completed.has(key));
      if(keys.length!==current.keys.length) {
        // Old review decisions and undo snapshots may contain completed keys.
        this.save({[slug]:{version:current.version+1,keys}});
      }
    }
  }

  async run(body,projects,issues,chats,snapshot=false) {
    const {action,slug,projectIds,chatId}=body;
    const registered = projects.filter(p=>issues.parseRepo(p.repo));
    if(action==='read') {
      check((Array.isArray(projectIds) && projectIds.length>0 && projectIds.length<=12) ||
        (projectIds===undefined && typeof chatId==='string' && chatId.length>0));
      const selected=registered.filter(p=>projectIds ? projectIds.includes(p.id) :
        [...chats.rows,...(chats.discovered.get(p.id)||[])].some(c=>
          c.projectId===p.id && c.provider==='codex' && c.id===chatId));
      check(selected.length && (!projectIds || selected.length===new Set(projectIds).size),404);
      const load=async()=>{
        const repos=await issues.read(selected);
        await this.reconcile(repos.map(repo=>repo.slug),issues);
        return repos;
      };
      // Only display reads may return cached titles. Every edit and issue
      // handoff still goes through the existing revalidation path.
      const repos=snapshot ? issues.snapshot(selected) : await load();
      if(snapshot){
        // OpenIssues.read joins the global batch and checks this scope after it.
        this.warming??=new Set();
        const scope=JSON.stringify(selected.map(p=>[p.id,p.repo]));
        if(!this.warming.has(scope)){
          this.warming.add(scope);
          void load().catch(()=>{}).finally(()=>this.warming.delete(scope));
        }
      }
      return {queues:repos.map(({id,slug,name,issues,problem})=>{
        const state=this.get(slug);
        const titles=new Map(issues.map(i=>[slug+'#'+i.number,i.title]));
        return {id,slug,name,...state,problem,titles:Object.fromEntries(state.keys.map(k=>[k,titles.get(k)||null]))};
      })};
    }
    const slugs=new Set(registered.map(p=>issues.parseRepo(p.repo).slug.toLowerCase()));
    if(action==='dashboard') {
      const legacy=readQueue(JSON.stringify(body.legacy));
      const imports={};
      for(const s of slugs) {
        const keys=legacy.filter(k=>k.startsWith(s+'#'));
        if(keys.length && !this.data[s]) imports[s]={version:1,keys};
      }
      if(Object.keys(imports).length) this.save(imports);
      await this.reconcile(slugs,issues);
      return Object.fromEntries([...slugs].map(s=>[s,this.get(s)]));
    }
    check(slugs.has(slug),404);
    const current=this.get(slug);
    const next=update(current,body);
    if(action==='edit') {
      const available=new Set((issues.cache.get(slug)?.issues||[]).map(i=>slug+'#'+i.number));
      check(next.keys.every(k=>current.keys.includes(k)||available.has(k)));
    }
    this.save({[slug]:next});
    return next;
  }
}

export async function serveQueues(req,res,...args) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Type','application/json');
  try {
    check(req.method==='POST' && req.headers['content-type']?.split(';')[0]==='application/json');
    let raw='';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw+=chunk;
      check(raw.length<=512000,413);
    }
    const [store,...deps]=args;
    res.end(JSON.stringify(await store.run(JSON.parse(raw),...deps,req.headers['x-dashboard-snapshot']==='1')));
  } catch(error) {
    res.statusCode=error.status || (error instanceof SyntaxError ? 400 : 503);
    res.end('{}');
  }
}
