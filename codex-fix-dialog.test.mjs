import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import './public/pr-card-shared.js';

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const block = (start,end) => {
  const a=html.indexOf(start), b=html.indexOf(end,a);
  assert.ok(a>=0 && b>a,start);
  return html.slice(a,b);
};
const dialogSource=block('    async function codexFixRequest(', '    async function triggerCrAction(');
const headSha='a'.repeat(40);
const target={projectId:'app',repository:'demo/app',pr:42,headSha,fixKind:'ci'};
const chat=(id,matchesPr)=>({id,title:'Chat '+id,matchesPr,openUrl:'codex://threads/'+encodeURIComponent(id)});
const candidates=[chat('new',false),chat('owner',true)];

// Exercise the actual browser handlers. No clipboard, real navigation or API access.
function harness({choices=candidates,preview={},confirm={},refuseClipboard=false}={}) {
  const requests=[], writes=[], launches=[], toasts=[];
  const select={value:'',options:[],append(o){this.options.push(o);},focus(){}};
  const status={classList:{add(){}}}, open={disabled:true}, note={value:''}, cancel={};
  const fields={select,textarea:note,'.btn-primary':open,'#codex-fix-status':status,
    '#codex-fix-cancel':cancel,'#codex-fix-prompt':{},'#codex-fix-target':{},'#codex-fix-title':{},'#codex-fix-fields':{}};
  let mounted=false;
  const dialog={
    querySelector:selector=>fields[selector],
    showModal(){this.open=true;},close(){this.open=false;this.onClose();},
    addEventListener(name,handler){assert.equal(name,'close');this.onClose=handler;},
    remove(){mounted=false;}
  };
  const template={content:{firstElementChild:{cloneNode:()=>dialog}}};
  const document={body:{append(){mounted=true;}},getElementById:id=>id==='codex-fix-template'?template:mounted?dialog:null};
  const event={preventDefault(){},stopPropagation(){},currentTarget:{
    dataset:{project:'app',head:headSha,pr:'42',url:'https://github.com/Demo/App/pull/42',fixKind:'ci'},
    querySelector:()=>({textContent:'Fix failing CI'})
  }};
  const ctx=vm.createContext({
    AbortController,document,Option:class{constructor(text,value){this.text=text;this.value=value;}},
    window:{location:{set href(value){launches.push(value);}}},
    navigator:{clipboard:{async writeText(text){if(refuseClipboard)throw Error('Clipboard denied');writes.push(text);}}},
    showToast:msg=>toasts.push(msg),closeCrMenus(){},
    async fetch(url,options){
      assert.equal(url,'/api/codex-fix');
      assert.equal(options.method,'POST');
      const body=JSON.parse(options.body);
      requests.push(body);
      const overrides=body.mode==='preview'?preview:confirm;
      const data={ok:true,...target,prompt:'Check the failing build.',candidates:choices,
        chatId:body.chatId,openUrl:chat(body.chatId).openUrl,...overrides};
      return {ok:data.ok,json:async()=>data};
    }
  });
  vm.runInContext(dialogSource,ctx);
  return {start:()=>ctx.prepareCodexFix(event),event,requests,writes,launches,toasts,fields,select,status,open,note,cancel};
}

test('multiple fixes pin the displayed URL, head and kind while busy actions stay disabled',()=>{
  const ctx=vm.createContext({DashboardPrUI:globalThis.DashboardPrUI,crAutofixEnabled:true,
    isMyPr:()=>true,getPrMark:()=>({}),escapeHtml:String,openCrMenuId:null});
  vm.runInContext(block('    function crMenuHtml(', '    function toggleCrMenu('),ctx);
  const pr={url:'https://github.com/demo/app/pull/42',number:42,headSha,ci:'failing',mergeBlock:'conflicts',
    cr:{state:'actionable',actionable:2}};
  const menu=()=>ctx.crMenuHtml({id:'app'},pr,'',{});
  const buttons=menu().match(/<button[^>]*prepareCodexFix[^>]*>/g);
  assert.equal(buttons.length,3);
  for(const kind of ['ci','conflicts','cr']){
    const button=buttons.find(b=>b.includes('data-fix-kind="'+kind+'"'));
    assert.ok(button.includes('data-head="'+headSha+'"') && button.includes('data-url="'+pr.url+'"'));
  }
  pr.codexBusy='An agent is working on this PR';
  assert.doesNotMatch(menu(),/prepareCodexFix/);
  assert.match(menu(),/An agent is working/);
});

test('preview selects the only associated chat and copies just once after rechecking it',async()=>{
  const h=harness();
  await Promise.all([h.start(),h.start()]);
  assert.deepEqual(h.requests,[{...target,mode:'preview'}]);
  assert.equal(h.select.value,'owner');
  assert.match(h.fields['#codex-fix-title'].textContent,/Fix failing CI/);
  assert.equal(h.fields['#codex-fix-target'].textContent,'demo/app #42 · aaaaaaaa');
  assert.equal(h.writes.length+h.launches.length,0);
  h.note.value='  Check Safari  ';
  await Promise.all([h.open.onclick(),h.open.onclick()]);
  assert.deepEqual(h.requests[1],{...target,mode:'copy',chatId:'owner'});
  assert.equal(h.requests.length,2);
  assert.deepEqual(h.writes,['Check the failing build.\n\nAdditional guidance\nCheck Safari']);
  assert.deepEqual(h.launches,['codex://threads/owner']);
});

test('ambiguous or missing associations always require a choice',async()=>{
  for(const associated of [false,true]){
    const h=harness({choices:[chat('first',associated),chat('other',associated)]});
    await h.start();
    assert.equal(h.open.disabled,true);
    assert.equal(h.select.value,'');
    h.select.value='other';h.select.onchange();
    await h.open.onclick();
    assert.deepEqual(h.launches,['codex://threads/other']);
  }
  const empty=harness({choices:[]});
  await empty.start();
  assert.ok(empty.open.disabled);
  assert.match(empty.status.textContent,/No Codex chats/);
});

test('wrong PR, stale preview or busy agent cannot trigger a handoff',async()=>{
  const invalid=harness();
  invalid.event.currentTarget.dataset.url='https://github.com/demo/app/pull/43';
  await invalid.start();
  assert.equal(invalid.requests.length,0);
  const stale=harness({preview:{repository:'demo/other'}});
  await stale.start();
  assert.ok(stale.open.disabled);
  assert.match(stale.status.textContent,/PR changed/);
  for (const confirm of [{projectId:'another'},{repository:'other/project'},{pr:43},{headSha:'b'.repeat(40)},
    {fixKind:'cr'},{chatId:'another'},{openUrl:'codex://threads/other'},{prompt:'Different task'},
    {ok:false,error:'Agent already working'}]){
    const h=harness({confirm});
    await h.start();await h.open.onclick();
    assert.equal(h.writes.length+h.launches.length,0);
    assert.ok(h.open.disabled);
    assert.match(h.status.textContent,/changed|already working/);
  }
});

test('cancel during revalidation or clipboard rejection never opens a chat',async()=>{
  const h=harness();
  await h.start();
  const copying=h.open.onclick();
  h.cancel.onclick();
  await copying;
  assert.equal(h.writes.length+h.launches.length,0);
  const denied=harness({refuseClipboard:true});
  await denied.start();await denied.open.onclick();
  assert.equal(denied.launches.length,0);
  assert.match(denied.status.textContent,/Clipboard denied/);
});

test('legacy fixCr links only focus an existing PR',async()=>{
  const focused=[];
  const source=block('    fetchStatus().then(() => {','    schedulePoll();\n  </script>');
  for (const query of ['?fixCr=app:42','?fixCr=wrong:42','?fixCr=app:43']) {
    await vm.runInNewContext(source,{fetchStatus:async()=>{}, location:{search:query},URLSearchParams,
      lastProjects:[{id:'app',prs:[{number:42}]}],focusNotifyTarget:(...args)=>focused.push(args)});
  }
  assert.deepEqual(focused,[['app',42]]);
});
