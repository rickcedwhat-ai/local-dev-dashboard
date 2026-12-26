// EventSource reconnects automatically. A fresh snapshot on open covers
// missed events, browser back/forward cache restores and server restarts.
export function watchDashboard({status,queue,host=window,delay=180}) {
  if(!host.EventSource)return ()=>{};
  let source,timer,running=false,wantStatus=false,wantQueue=false;
  function schedule(){
    if(!source||timer||running||(!wantStatus&&!wantQueue))return;
    timer=host.setTimeout(async()=>{
      timer=null;
      const jobs=[];
      if(wantStatus)jobs.push(status);
      if(wantQueue)jobs.push(queue);
      wantStatus=wantQueue=false;
      running=true;
      try{await Promise.allSettled(jobs.map(job=>Promise.resolve().then(job)));}
      finally{running=false;schedule();}
    },delay);
  }
  function connect(){
    if(source||host.document.hidden)return;
    try{source=new host.EventSource('/api/events');}catch{return;}
    const current=source;
    source.onopen=()=>{
      if(source!==current)return;
      wantStatus=wantQueue=true;schedule();
    };
    source.addEventListener('change',event=>{
      if(source!==current)return;
      let hint;
      try{hint=JSON.parse(event.data);}catch{return;}
      if(hint?.kind==='queue')wantQueue=true;
      else if(['agent','services','prs','project'].includes(hint?.kind))wantStatus=true;
      schedule();
    });
  }
  function disconnect(){
    source?.close();source=null;
    host.clearTimeout(timer);timer=null;
    wantStatus=wantQueue=false;
  }
  const visibility=()=>host.document.hidden?disconnect():connect();
  host.document.addEventListener('visibilitychange',visibility);
  host.addEventListener('pagehide',disconnect);
  host.addEventListener('pageshow',connect);
  connect();
  return ()=>{
    disconnect();
    host.document.removeEventListener('visibilitychange',visibility);
    host.removeEventListener('pagehide',disconnect);
    host.removeEventListener('pageshow',connect);
  };
}
