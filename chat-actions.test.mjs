import test from 'node:test';
import assert from 'node:assert/strict';
import {ChatActions} from './chat-actions.mjs';
import {CodexFixes} from './codex-feedback.mjs';

const target={projectId:'app',repository:'example/app',pr:90,headSha:'a'.repeat(40),fixKind:'review-codex'};
const scope='b'.repeat(64),other='c'.repeat(64);
function setup(){
  let now=1;
  const ledger=new ChatActions(()=>now);
  const call=(data,source='widget')=>ledger.handle('/api/chat-actions',{scope,...data},source);
  const confirm=action=>call({op:'confirm',action}).receipt;
  const consume=(receipt,id=scope)=>call({op:'consume',receipt,scope:id}).action;
  return {expire:()=>now+=300000,ledger,call,confirm,consume};
}
test('a PR preview cannot be redeemed, retargeted, upgraded or confirmed twice',()=>{
  const {ledger,confirm,consume}=setup();
  const prepared=ledger.prepare(target),action={kind:'pr',prepared,...target};
  assert.throws(()=>consume(prepared));
  for(const patch of [{pr:91},{headSha:'e'.repeat(40)},{fixKind:'cr'},{projectId:'another'},{repository:'another/app'},{prompt:'extra'}])
    assert.throws(()=>confirm({...action,...patch}));
  const receipt=confirm(action);
  assert.throws(()=>confirm(action));
  assert.throws(()=>consume(receipt,other));
  assert.deepEqual(consume(receipt),{kind:'pr',...target});
  assert.throws(()=>consume(receipt));
});
test('widget PR validation stages an action without review text',async()=>{
  const {ledger,confirm,consume}=setup();
  const service=new CodexFixes({project:()=>({repo:'https://github.com/example/app'}),activity:()=>null,
    chatActions:ledger,read:async()=>({number:90,headSha:target.headSha,state:'open',draft:false,
      url:'https://github.com/example/app/pull/90',ci:'failing',evidence:{checks:['untrusted']}})});
  const row=await service.handle('/api/codex-fix',{...target,mode:'widget',fixKind:'ci'});
  const action={kind:'pr',...target,fixKind:'ci'};
  assert.deepEqual(consume(confirm({...action,prepared:row.prepared})),action);
});
test('draft and issue receipts are bounded, typed, single use and expire along with previews',()=>{
  const {call,ledger,consume,confirm,expire}=setup();
  const draft={kind:'draft'};
  const issues={kind:'issues',keys:['a/app#1','a/lib#2']};
  assert.throws(()=>call({op:'confirm',action:draft},'dashboard'));
  for(const invalid of [{kind:'send'}, {...draft,text:'private'}, {...issues,keys:['a/app#1','a/app#1']},
    {...issues,keys:['../outside#2']},{...issues,keys:[]},null])assert.throws(()=>confirm(invalid));
  for(const action of [draft,issues]){
    const id=confirm(action);
    assert.deepEqual(consume(id),action);
    assert.throws(()=>consume(id));
  }
  const prepared=ledger.prepare(target),id=confirm(issues);
  expire();
  assert.throws(()=>consume(id));
  assert.throws(()=>confirm({kind:'pr',prepared,...target}));
});
