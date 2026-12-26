// No replay buffer. Every connection (including reconnects) reads current
// state over the existing endpoints. Never send project snapshots over SSE.
export function dashboardEvents({maxClients=32,heartbeatMs=25000}={}) {
  const clients = new Set();
  function write(res,frame) {
    try {
      if(!res.destroyed && res.write(frame)) return;
    } catch { /* a disconnected client cannot fail the originating operation */ }
    clients.delete(res);
    res.destroy();
  }
  function serve(req,res) {
    if(req.method!=='GET'){res.writeHead(405,{Allow:'GET'});res.end();return;}
    if(clients.size>=maxClients){res.writeHead(503);res.end();return;}
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform',
      'X-Accel-Buffering':'no'});
    clients.add(res);
    const heartbeat=setInterval(()=>write(res,': heartbeat\n\n'),heartbeatMs);
    heartbeat.unref();
    const cleanup=()=>{clearInterval(heartbeat);clients.delete(res);};
    res.once('close',cleanup);
    res.once('error',cleanup);
    write(res,'retry: 4000\n\n');
  }
  function publish({kind,projectId,event,entityId,status}) {
    if(!clients.size || !['agent','prs','queue','services','project'].includes(kind))return;
    const hint=kind==='project'?{kind,projectId,event,entityId,status}:{kind,projectId};
    const frame='event: change\ndata: '+JSON.stringify(hint)+'\n\n';
    for(const res of clients)write(res,frame);
  }
  return {serve,publish};
}

// Ignore observation timestamps and other bookkeeping on an unchanged check.
function prChanges(previous=[],next=[]) {
  const signature=rows=>JSON.stringify(rows.map(p=>[
    p.number,p.title,p.headSha,p.ci,p.draft,p.mergeBlock,p.changesRequested,
    p.unresolvedThreads,p.unresolvedCrThreads,p.cr?.state,p.cr?.actionable,
    p.cr?.autofix?.phase,p.cr?.limitedUntil,p.staleReason,p.partialReason
  ]));
  return signature(previous)!==signature(next);
}

export class PrSnapshots extends Map {
  constructor(onChange){
    super();
    this.onChange=onChange;
  }
  set(slug,cards){
    const previous=this.get(slug);
    super.set(slug,cards);
    if(prChanges(previous,cards))this.onChange(slug);
    return this;
  }
}
