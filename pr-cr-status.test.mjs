import { isCrAppLabel } from './ci-classification.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { isActiveLimitedCr, reconcileCrCard, reconcileCrSummary } from './pr-cr-status.mjs';

// Exercise the server's actual classification and ranking without starting its
// HTTP listener, GitHub polling or review queue.
const source = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const context = vm.createContext({
  isCrAppLabel, CR_AUTHOR: /^coderabbitai(\[bot\])?$/i,
  rateLimitMemory: new Map(),
  isActiveLimitedCr,
});
function load(start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, 'Missing server block ' + start);
  vm.runInContext(source.slice(first, last), context);
}
load('const STATE_RANK =', '\n\n');
load('function isCrAuthor', 'function thinCrForPr');
load('function mergeCrStates', 'function rebuildRateLimitBanner');
load('function preferCrState', 'async function refreshGithubLogin');

function classify(number, resolutions) {
  const nodes = resolutions.map(isResolved => ({
    isResolved,
    comments: { nodes: [{ author: { login: 'coderabbitai' } }] },
  }));
  return context.classifyPullRequestCr({ number, url: 'https://example.test/pr/' + number, reviewThreads: { nodes } }, false);
}

function combine(summary, perPr) {
  context.rateLimitMemory.clear();
  const graph = context.mergeCrStates(perPr, perPr.length, false, 'o/r');
  return context.preferCrState(reconcileCrSummary(summary, perPr), graph);
}

const stale = { prNumber: 529, state: 'actionable', actionable: 2, openPrs: 2 };
const sibling = classify(157, []);
test('resolved #529 threads cannot reappear when a pending sibling ranks above clear', () => {
  const fresh = classify(529, [true, true]);
  assert.equal(fresh.state, 'clear');
  const result = combine(stale, [fresh, sibling]);
  assert.equal(result.state, 'pending');
  assert.equal(result.prNumber, 157);
  assert.equal(result.actionable, 0);
  assert.equal(result.openPrs, 2);
  assert.equal(fresh.actionable, 0);
});

test('partial resolution stays per PR, and missing PR data preserves the summary', () => {
  const fresh = classify(529, [true, false]);
  const another = classify(157, [false, false]);
  assert.equal(reconcileCrSummary(stale, [sibling]), stale);
  assert.equal(reconcileCrSummary(stale, [fresh]).actionable, 1);
  assert.equal(combine(stale, [fresh, another]).actionable, 3);
  assert.equal(fresh.actionable, 1);
  assert.equal(another.actionable, 2);
});

for (const live of [
  { state: 'reviewing', autofix: { phase: 'reviewing', at: 123 } },
  { state: 'limited', limitedUntil: new Date(Date.now() + 600_000).toISOString(), limitQuality: 'exact' },
  { state: 'autofixing', autofix: { phase: 'running', at: 456 }, taskUrl: 'https://example.test/task' },
]) {
  test('pending GraphQL preserves live REST ' + live.state + ' and its metadata', () => {
    const rest = { prNumber: 529, prUrl: 'https://example.test/pr/529', actionable: 0, ...live };
    const pending = classify(529, []);
    const result = combine(rest, [sibling, pending]);
    assert.equal(result.prNumber, 529);
    assert.equal(result.prUrl, rest.prUrl);
    for (const [key, value] of Object.entries(live)) assert.deepEqual(result[key], value);
  });
}

test('cards keep fresh activity for the same PR without reviving cached sibling activity', () => {
  const pending = classify(529, []);
  const live = { prNumber: 529, state: 'reviewing', prUrl: 'https://example.test/pr/529' };
  const fix = { ...live, state: 'autofixing', autofix: { phase: 'running' } };
  const limit = { ...live, state: 'limited', limitedUntil: new Date(Date.now() + 600_000).toISOString() };
  assert.equal(reconcileCrCard(live, pending, true).state, 'reviewing');
  assert.equal(reconcileCrCard(fix, pending, true).autofix, fix.autofix);
  assert.equal(reconcileCrCard(limit, pending, false).limitedUntil, limit.limitedUntil);
  assert.equal(reconcileCrCard({ ...limit, limitedUntil: '2000-01-01' }, pending, false), pending);
  assert.equal(reconcileCrCard(live, pending, false), pending);
  assert.equal(reconcileCrSummary(live, [sibling, pending], 157).state, 'pending');
  assert.equal(reconcileCrCard(live, sibling, true), sibling);
  const finished = { ...pending, autofix: { phase: 'completed' } };
  assert.equal(reconcileCrCard(fix, finished, true), finished);
  assert.equal(reconcileCrSummary(fix, [finished]).state, 'pending');
  assert.equal(reconcileCrCard(stale, pending, true), pending);
  const resolved = classify(529, [true]);
  assert.equal(reconcileCrCard(live, resolved, true), resolved);
});

test('a pending sibling cannot restore resolved feedback after the last thread page',async()=>{
  const {completeThreads}=await import('./pr-card-lookup.mjs');
  const page=(start,count,resolved,more)=>({
    number:529,state:'OPEN',headRefOid:'sha',url:'https://example.test/pr/529',
    reviewThreads:{
      totalCount:51,pageInfo:{hasNextPage:more,endCursor:more?'next':null},
      nodes:Array.from({length:count},(_,i)=>({id:String(start+i),isResolved:resolved,
        comments:{nodes:[{author:{login:'coderabbitai'}}]}}))
    }
  });
  const read=async resolved=>context.classifyPullRequestCr(
    await completeThreads(page(0,50,true,true),async()=>page(50,1,resolved,false)),false);
  const before=await read(false);
  assert.equal(before.actionable,1);
  const after=await read(true);
  assert.equal(after.state,'clear');
  const summary=combine(before,[after,sibling]);
  assert.equal(summary.prNumber,157);
  assert.equal(summary.actionable,0);
});
