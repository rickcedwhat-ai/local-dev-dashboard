import { isCrAppLabel } from './ci-classification.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {GithubPoll} from './github-poll.mjs';
import {GitHubBudget} from './github-budget.mjs';
import {PrCardLookup} from './pr-card-lookup.mjs';
import {ReviewQueue} from './cr-review-queue.mjs';
import {inspectReview} from './cr-review-check.mjs';
import './public/pr-card-shared.js';

const ref = {projectId:'demo', slug:'demo/app', prNumber:42, headSha:'commit-a'};
const start = Date.parse('2026-01-10T21:00:00Z');
const iso = n => new Date(n).toISOString();
const limited = {state:'limited', limitedSince:iso(start), limitedUntil:iso(start+60_000)};
const snapshot = {eligible:true, headSha:ref.headSha};
const server = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-cr-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const x = {
    file:path.join(dir,'queue.json'), time:start, posts:[], checks:[],
    inspect: async () => snapshot, post: async () => ({ok:true}),
    restart() {
      x.q = new ReviewQueue({file:x.file, now:()=>x.time,
        inspect: job => {x.checks.push(job); return x.inspect(job);},
        post: job => {x.posts.push(job); return x.post(job);}
      });
    },
    async advance(ms) { x.time+=ms; await x.q.tick(); },
    get job() { return x.q.get(ref); }
  };
  x.restart();
  return x;
}

test('background refresh schedules without a client and reads do not mutate the queue', async t => {
  const x = fixture(t);
  const context = vm.createContext({
    reviewQueue:x.q, config:{projects:[{id:ref.projectId, repo:ref.slug}]},
    ghUnavailable:false, ghRefreshInFlight:false, githubBudget:new GitHubBudget(),
    githubPoll:new GithubPoll(()=>x.time), prCardLookup:new PrCardLookup({}),
    parseRepoSlug:slug=>({slug}), refreshGithubLogin:async()=>{}, refreshOneRepoInsights:async()=>({ok:true}),
    prsBySlug:new Map([[ref.slug,[{number:42, headSha:ref.headSha, cr:limited}]]]),
    prPreviews:{getSoak:()=>null}, rebuildRateLimitBanner(){}, console
  });
  vm.runInContext(server.slice(server.indexOf('async function refreshGithubInsights'),server.indexOf('// Disk snapshot')),context);
  await context.refreshGithubInsights();
  assert.equal(x.job.fireAt, iso(start+120_000));
  const before = fs.readFileSync(x.file,'utf8');
  assert.equal(x.q.decorate(limited,ref).queuedReview.fireAt,x.job.fireAt);
  assert.equal(fs.readFileSync(x.file,'utf8'),before);
  x.restart();
  await x.advance(119_999);
  assert.equal(x.posts.length,0);
  await x.advance(1);
  assert.equal(x.posts.length,1);
  assert.equal(x.job.state,'posted');
});

test('manual review discovers a later limit after sleep, plus a second limit after retry', async t => {
  const x=fixture(t);
  await x.q.manual(ref);
  x.restart();
  x.inspect=async()=>({...snapshot,limit:limited});
  await x.advance(150_000);
  assert.equal(x.job.state,'queued');
  await x.advance(1);
  assert.equal(x.posts.length,2);
  const second = {...limited,limitedSince:iso(x.time+5000),limitedUntil:iso(x.time+70_000)};
  x.inspect=async()=>({...snapshot,limit:second,delivered:true});
  await x.advance(30_000);
  assert.equal(x.job.fireAt,iso(Date.parse(second.limitedUntil)+60_000));
  x.inspect=async()=>snapshot;
  await x.advance(100_000);
  assert.equal(x.posts.length,3);
});

test('cancel survives restart and alias projects for the same window only', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  x.q.cancel(ref);
  x.restart();
  x.q.observe({...ref,projectId:'alias'},limited);
  assert.equal(x.job.state,'canceled');
  assert.equal(x.q.decorate(limited,ref).queuedReview,null);
  await x.advance(120_000);
  assert.equal(x.posts.length,0);
  x.q.observe(ref,{...limited,limitedUntil:iso(x.time+1000)});
  assert.equal(x.job.state,'queued');
});

test('draft, soak, changed head, closed PR and existing review suppress writes', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited,false);
  assert.equal(x.job,undefined);
  for(const target of [{eligible:false},{headSha:'commit-b'},{reviewed:true}]) {
    x.q.schedule(ref,limited,true);
    x.inspect=async()=>({...snapshot,...target});
    await x.advance(120_000);
    assert.equal(x.job.state,'skipped');
  }
  assert.equal(x.posts.length,0);
});

test('overdue jobs keep actual same-repository spacing after sleep and restart', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  const other={...ref,prNumber:99};
  x.q.observe(other,limited);
  assert.equal(Date.parse(x.q.get(other).fireAt)-Date.parse(x.job.fireAt),180_000);
  await x.advance(3_600_000);
  assert.equal(x.posts.length,1);
  x.restart();
  await x.advance(179_999);
  assert.equal(x.posts.length,1);
  await x.advance(1);
  assert.equal(x.posts.length,2);
});

test('transient post failure backs off and verifies again before delivery', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  x.post=async()=>({ok:false,error:'network'});
  await x.advance(120_000);
  assert.equal(x.job.state,'retrying');
  x.restart();
  x.post=async()=>({ok:true});
  await x.advance(29_999);
  assert.equal(x.posts.length,1);
  await x.advance(1);
  assert.equal(x.checks.length,2);
  assert.equal(x.job.state,'posted');
  assert.equal(x.job.attempts,2);
});

test('lost post response or restart during submission does not duplicate a delivered request', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  let sending;
  x.post=async()=>{sending=fs.readFileSync(x.file); throw Error('timeout');};
  await x.advance(120_000);
  for(const state of [fs.readFileSync(x.file),sending]){
    fs.writeFileSync(x.file,state);
    x.restart();
    x.inspect=async()=>({...snapshot,delivered:true});
    await x.advance(60_000);
    assert.equal(x.job.state,'posted');
    assert.equal(x.posts.length,1);
  }
});

test('repeated verification errors fail visibly without firing blind or looping', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  x.inspect=async()=>{throw Error('offline');};
  for(const ms of [120000,30000,60000,120000]) await x.advance(ms);
  x.restart();
  await x.advance(3_600_000);
  assert.equal(x.job.state,'failed');
  assert.equal(x.checks.length,4);
  assert.equal(x.posts.length,0);
  assert.equal(x.q.decorate(limited,ref).reviewRetry.error,'offline');
});

test('cancel during inspection and concurrent ticks are safe', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  x.inspect=async()=>{await x.q.tick(); x.q.cancel(ref); return snapshot;};
  await x.advance(120_000);
  assert.equal(x.job.state,'canceled');
  assert.equal(x.posts.length,0);
});

test('a persistence error before sending prevents a GitHub post', async t => {
  const x=fixture(t);
  x.q.observe(ref,limited);
  fs.mkdirSync(x.file+'.tmp');
  await assert.rejects(x.advance(120_000), /EISDIR/);
  assert.equal(x.job.state,'queued');
  assert.equal(x.posts.length,0);
});

test('legacy records without a verified head require manual confirmation', async t => {
  const x=fixture(t);
  fs.writeFileSync(x.file,JSON.stringify({entries:[{...ref,headSha:undefined,fireAt:iso(start)}]}));
  x.restart();
  await x.advance(1);
  assert.equal(x.job.state,'failed');
  assert.equal(x.posts.length,0);
});

test('display uses actual scheduled local time, supports cancellation after expiry and shows failure', t => {
  const x=fixture(t);
  const ui = globalThis.DashboardPrUI;
  x.q.observe(ref,limited);
  const cr = x.q.decorate({state:'ready'},ref);
  const entries=ui.crMenuEntries({cr});
  const at=new Date(x.job.fireAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
  assert.ok(entries.some(e=>e.desc?.includes(at)));
  assert.ok(entries.some(e=>e.action==='cancel-queue-review'));
  x.q.stop(x.job,'failed','timeout');
  assert.equal(ui.crChip(x.q.decorate(limited,ref)).label,'CR retry failed');
});

function github(x) {
  const ctx=vm.createContext({
    isCrAppLabel, CR_AUTHOR:/^coderabbitai(\[bot\])?$/i,
    Date:class extends Date {static now(){return x.time;}}
  });
  vm.runInContext(server.slice(server.indexOf('function isCrAuthor'),server.indexOf('function thinCrForPr')),ctx);
  const commit={oid:ref.headSha,checkSuites:{nodes:[]},status:{contexts:[]}};
  const pr={number:42,headRefOid:ref.headSha,state:'OPEN',isDraft:false,
    comments:{nodes:[],pageInfo:{hasPreviousPage:false}},early:{nodes:[]},reviews:{nodes:[]},commits:{nodes:[{commit}]}};
  const hooks={...ctx,previews:{updateSoakFromComments(){},getSoak(){return null;}},
    ghApi:async args=>{
      assert.ok(args.includes('owner=demo')&&args.includes('repo=app')&&args.includes('number=42'));
      return {ok:true,data:{repository:{nameWithOwner:ref.slug,pullRequest:pr}}};
    }};
  x.inspect=job=>inspectReview(job,hooks);
  return {pr,commit,hooks};
}

test('edited limit notice after a click schedules one review, even when no status reads happen', async t=>{
  const x=fixture(t);
  const {pr}=github(x);
  await x.q.manual(ref);
  pr.comments.nodes.push({author:{login:'human'},body:'@coderabbitai review',createdAt:iso(start)});
  pr.early.nodes.push({author:{login:'coderabbitai'},body:'Review limit reached. Next included review available in 19 minutes.',
    createdAt:iso(start-300_000),updatedAt:iso(start+10_000)});
  await x.advance(30_000);
  assert.equal(x.job.fireAt,iso(start+10_000+20*60_000));
  x.restart();
  await x.advance(1_180_000);
  assert.equal(x.posts.length,2);
  assert.equal(x.job.state,'posted');
});

test('exact PR verification rejects partial data, new commits, draft, closed, soaking and already-reviewed PRs',async t=>{
  const x=fixture(t);
  const {pr,commit,hooks}=github(x);
  const job={...ref,queuedAt:iso(start)};
  for(const changed of [{isDraft:true},{state:'MERGED'},{state:'CLOSED'},{headRefOid:'other'}]){
    const orig={...pr};
    Object.assign(pr,changed);
    assert.equal((await x.inspect(job)).eligible,false);
    Object.assign(pr,orig);
  }
  hooks.previews.getSoak=()=>({state:'soaking'});
  assert.equal((await x.inspect(job)).eligible,false);
  hooks.previews.getSoak=()=>null;
  commit.status.contexts.push({context:'CodeRabbit',state:'PENDING'});
  assert.equal((await x.inspect(job)).reviewed,true);
  commit.status.contexts=[];
  pr.reviews.nodes.push({author:{login:'coderabbitai'},submittedAt:iso(start+60_000),body:'Complete'});
  assert.equal((await x.inspect(job)).reviewed,true);
  pr.comments.nodes.push({body:'@coderabbitai review',createdAt:iso(start+120_000)});
  assert.equal((await x.inspect({...job,lastAttemptAt:iso(start+120_005)})).delivered,true);
  pr.comments.pageInfo.hasPreviousPage=true;
  await assert.rejects(x.inspect(job),/duplicate/);
  hooks.ghApi=async()=>({ok:true,errors:[{}],data:{repository:{nameWithOwner:ref.slug,pullRequest:pr}}});
  await assert.rejects(x.inspect(job),/verify/);
});

test('checks before the limit do not suppress a retry, but a review before enqueue does', async t=>{
  const x=fixture(t);
  const {pr,commit}=github(x);
  const job={...ref,queuedAt:iso(start+60000),limitedSince:iso(start)};
  commit.status.contexts.push({context:'CodeRabbit',state:'PENDING',createdAt:iso(start-5000)});
  assert.equal((await x.inspect(job)).reviewed,false);
  pr.reviews.nodes.push({author:{login:'coderabbitai'},submittedAt:iso(start+30000),body:'Complete'});
  assert.equal((await x.inspect(job)).reviewed,true);
});

test('a manual request cannot migrate to a new head with an old notice', async t=>{
  const x=fixture(t);
  await x.q.manual(ref);
  const moved={...ref,headSha:'commit-b'};
  x.q.observe(moved,limited);
  x.q.observe(moved,limited);
  await x.advance(120000);
  assert.equal(x.job.state,'skipped');
  assert.equal(x.posts.length,1);
});

test('persistent post errors stop after three retries and stay visible after restart', async t=>{
  const x=fixture(t);
  x.q.observe(ref,limited);
  x.post=async()=>({ok:false,error:'unavailable'});
  for(const ms of [120000,30000,60000,120000]) await x.advance(ms);
  x.restart();
  await x.advance(3_600_000);
  assert.equal(x.job.state,'failed');
  assert.equal(x.job.attempts,4);
  assert.equal(x.posts.length,4);
});

test('clock reset notices anchor to the request even late in the quota window', async t=>{
  const x=fixture(t);
  const {pr}=github(x);
  await x.q.manual(ref);
  const reset=new Date(start+600000);
  const clock=reset.getHours()+':'+String(reset.getMinutes()).padStart(2,'0');
  pr.comments.nodes.push({author:{login:'coderabbitai'},body:'Review rate limited until '+clock,
    createdAt:iso(start+5000),updatedAt:iso(start+5000)});
  await x.advance(30000);
  assert.equal(x.job.fireAt,iso(start+660000));
});

test('a GitHub throttle during inspection preserves the due CR retry until the budget resets',async t=>{
  for (const fails of [true,false]) {
    const x=fixture(t);
    const budget=new GitHubBudget({now:()=>x.time});
    x.q.blocked=()=>budget.until(true)>x.time;
    x.q.observe(ref,limited,true);
    const before=x.job;
    x.inspect=async()=>{
      budget.observe(true,{'retry-after':'60'},{rateLimited:fails});
      if(fails)throw Error('GitHub HTTP 429');
      return snapshot;
    };
    await x.advance(120000);
    assert.equal(x.job,before);
    assert.equal(x.posts.length,0);
    await x.advance(59999);
    assert.equal(x.checks.length,1);
    x.inspect=async()=>snapshot;
    await x.advance(1);
    assert.equal(x.posts.length,1);
    assert.equal(x.job.state,'posted');
  }
});
