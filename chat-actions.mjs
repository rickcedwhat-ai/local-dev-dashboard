import {createHash,randomBytes} from 'node:crypto';

const ttl=5*60_000;
const token=()=>randomBytes(32).toString('hex');
const valid=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const digest=s=>createHash('sha256').update(s).digest('hex');
const exact=(obj,fields)=>Object.keys(obj).sort().join(' ')===fields.split(' ').sort().join(' ')&&fields.split(' ').every(k=>Object.hasOwn(obj,k));
function check(ok){
  if(!ok)throw Object.assign(Error('Chat action unavailable. Choose the action again.'),{status:409});
}

// Only the final UI click promotes a prepared PR to a usable receipt.
// No list endpoint, message bodies, chat IDs, draft text or persistent history.
export class ChatActions {
  #records=new Map();
  constructor(now=Date.now){this.now=now;}
  #store(record){
    const now=this.now();
    for(const [key,row] of this.#records)if(row.expires<=now)this.#records.delete(key);
    check(this.#records.size<512);
    const id=token();
    this.#records.set(id,{...record,expires:now+ttl});
    return id;
  }
  prepare({projectId,repository,pr,headSha,fixKind},grant){
    return this.#store({grant,action:{kind:'pr',projectId,repository,pr,headSha,fixKind}});
  }
  handle(path,body,source){
    check(path==='/api/chat-actions'&&source==='widget'&&valid(body?.scope));
    const scopeHash=digest(body.scope);
    if(body.op==='consume'){
      check(exact(body,'op scope receipt')&&valid(body.receipt));
      const row=this.#records.get(body.receipt);
      check(row?.scopeHash===scopeHash&&row.expires>this.now());
      this.#records.delete(body.receipt);
      return {ok:true,action:row.action,...(row.grant?{grant:row.grant}:{})};
    }
    check(body.op==='confirm'&&exact(body,'op scope action'));
    const action=body.action;
    if(action?.kind==='pr'){
      check(exact(action,'kind prepared projectId repository pr headSha fixKind')&&valid(action.prepared));
      const row=this.#records.get(action.prepared);
      check(row&&!row.scopeHash&&row.expires>this.now()&&row.action.kind==='pr'&&
        Object.entries(row.action).every(([key,value])=>action[key]===value));
      this.#records.delete(action.prepared);
      return {ok:true,receipt:this.#store({scopeHash,action:row.action,grant:row.grant})};
    }
    if(action?.kind==='issues'){
      const keys=action.keys;
      check(exact(action,'kind keys')&&Array.isArray(keys)&&keys.length>0&&keys.length<=12&&
        new Set(keys).size===keys.length&&keys.every(k=>typeof k==='string'&&
          /^[\w-]+\/[\w-][\w.-]{0,99}#[1-9]\d{0,14}$/.test(k)));
    }else check(action?.kind==='draft'&&exact(action,'kind'));
    return {ok:true,receipt:this.#store({scopeHash,action:structuredClone(action)})};
  }
}
