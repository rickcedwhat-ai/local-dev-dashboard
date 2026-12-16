import {test} from 'node:test';
import assert from 'node:assert/strict';
import './public/pr-card-shared.js';

const {activityRows,activityEvents}=globalThis.DashboardPrUI;
const at='2026-12-16T19:58:42.000Z';
const until='2026-12-16T20:58:42.000Z';
const clock=iso=>new Date(iso).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});

test('activity separates a local request, command delivery, queue timing, review and agent in local time',()=>{
  const events=[
    {kind:'requested',action:'review',source:'widget'},
    {kind:'posted',action:'review',source:'github'},
    {kind:'limited',source:'github',until},
    {kind:'queued',source:'queue',until},
    {kind:'retrying',source:'queue'},
    {kind:'reviewed',source:'github'},
    {kind:'feedback',count:0,source:'github'},
    {kind:'handoff',source:'dashboard'},
    {kind:'waiting',source:'agent',agent:'codex'}
  ].map(event=>({...event,at,headSha:'abc1234'.padEnd(40,'0')}));
  const rows=activityRows(events);
  assert.deepEqual(rows.map(r=>[r.who,r.label]),[
    ['Codex','Waiting for input'],
    ['Dashboard','Codex instructions prepared'],
    ['GitHub','0 threads open'],
    ['GitHub','Review completed'],
    ['Retry queue','Retry started'],
    ['Retry queue','Review queued · scheduled for '+clock(until)],
    ['GitHub','CodeRabbit rate limit until '+clock(until)],
    ['GitHub','Review command posted to GitHub'],
    ['Widget','Review requested']
  ]);
  assert.equal(rows[0].time,clock(at));
  assert.equal(rows[0].commit,'abc1234');
  assert.equal(rows[0].at,at);
  assert.equal(events[0].kind,'requested');
});

test('activity accepts at most twelve allowlisted events and never includes free-form text',()=>{
  const event={source:'github',kind:'reviewed',at};
  const dirty={...event,body:'private',prompt:'private',error:'private',headSha:'private',agent:'private',action:'constructor',count:-1};
  assert.deepEqual(activityEvents([null,dirty,{...event,kind:'__proto__'},{...event,source:'toString'},{...event,at:'invalid'}]),[event]);
  assert.deepEqual(activityRows(null),[]);
  const history=Array.from({length:16},(_,count)=>({...event,count}));
  assert.deepEqual(activityEvents(history),history.slice(-12));
});
