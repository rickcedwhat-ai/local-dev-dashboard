// Local producers publish invalidation hints. Only the owning project knows the
// authoritative state. Never dispatch an event as a command.
const fields = new Set(['protocol','projectId','event','entityId','status']);
const completed = ['passed','failed','cancelled','needs-review'];
const statuses = new Map([
  ['trial.completed',completed],
  ['tests.completed',completed],
  ['deployment.completed',['succeeded','failed','cancelled']],
  ['environment.changed',['healthy','degraded','unavailable']],
  ['inbox.changed',['updated']],
  ['task.changed',['queued','running','waiting','completed','failed','cancelled']]
]);
const maxBytes = 2048;
const windowMs = 10_000;
const duplicateMs = 2_000;
const maxEvents = 30;

// Keep at most one rolling window of published hints per registered project.
// A different state of the same entity ends duplicate suppression immediately.
export function projectEventWindow(now=Date.now) {
  const history = new Map();
  return (hint,publish) => {
    const time = now();
    for (const [id,rows] of history) {
      while (rows.length && time-rows[0].at >= windowMs) rows.shift();
      if (!rows.length) history.delete(id);
    }
    const {projectId,event,entityId,status} = hint;
    const recent = history.get(projectId) || [];
    const last = recent.findLast(row=>row.event===event && row.entityId===entityId);
    if (last?.status===status && time-last.at<duplicateMs) return 'duplicate';
    if (recent.length>=maxEvents) return 'limited';
    publish(hint);
    recent.push({at:time,event,entityId,status});
    history.set(projectId,recent);
    return 'published';
  };
}
const dashboardWindow = projectEventWindow();

export async function serveProjectEvents(req,res,projects,publish,{protocol=2,deliver=dashboardWindow}={}) {
  const send = (code,body,headers={})=>{
    res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',...headers});
    res.end(JSON.stringify(body));
  };
  if (req.method!=='POST') return send(405,{error:'POST required'},{Allow:'POST'});
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']||'') ||
      req.headers['content-encoding']) return send(415,{error:'Expected UTF-8 JSON'});
  const tooLarge = ()=>send(413,{error:'Event too large'},{Connection:'close'});
  if (Number(req.headers['content-length'])>maxBytes) return tooLarge();
  let body;
  try {
    const chunks=[];
    let size=0;
    for await (const chunk of req) {
      size+=chunk.length;
      if (size>maxBytes) return tooLarge();
      chunks.push(chunk);
    }
    body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  } catch {
    return send(400,{error:'Invalid JSON'});
  }
  if (!body || typeof body!=='object' || Array.isArray(body) ||
      Object.keys(body).some(key=>!fields.has(key))) return send(400,{error:'Invalid event'});
  if (body.protocol!==protocol) return send(409,{stale:true,protocol,protocolUrl:'/api/agent-protocol'});
  const {projectId,event,entityId,status}=body;
  if (typeof projectId!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(projectId) ||
      typeof entityId!=='string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(entityId) ||
      !statuses.get(event)?.includes(status)) return send(400,{error:'Invalid event'});
  if (!projects.some(p=>p.id===projectId)) return send(404,{error:'Unknown project'});
  let result;
  try {
    result=deliver({kind:'project',projectId,event,entityId,status},publish);
  } catch {
    return send(503,{error:'Event stream unavailable'});
  }
  if (result==='limited') return send(429,{error:'Project event limit reached'},{'Retry-After':'10'});
  return send(200,{published:result==='published'});
}
