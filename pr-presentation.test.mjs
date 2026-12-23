import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import './public/pr-card-shared.js';

const read = file => readFileSync(new URL(file, import.meta.url),'utf8');
const fixtures = JSON.parse(read('./pr-presentation-fixtures.json'));
const html = read('./public/index.html');
const ui = globalThis.DashboardPrUI;

// Exercise the actual card renderer in isolation from polling, notifications and writes.
const functions = [
  'panelPrsHtml', 'projectPrs', 'selectedPrFor', 'cardPresentation', 'prMarkKey', 'getPrMark',
  'isWaitingOnAuthor', 'escapeHtml', 'agentWorkingOnPr', 'agentWorkingStripHtml',
  'prStatusStripHtml', 'crStatusStripHtml', 'prRefreshButton', 'prSoakChipHtml',
  'prMergeButtonHtml', 'prMergeBlockHtml', 'prCrChipHtml', 'crFillPct', 'crMenuHtml',
  'isMyPr', 'prAuthorLogin', 'repoOwnerLogin'
].map(name=>{
  const start = html.indexOf('    function '+name+'(');
  const end = html.indexOf('\n    }',start);
  assert.ok(start>=0 && end>start,name);
  return html.slice(start,end+6);
}).join('\n');

function render(pr, marks={}, options={}) {
  const context = vm.createContext({
    DashboardPrUI:ui, crAutofixEnabled:true, githubLogin:'dev', prMarks:{'app#42':marks},
    selectedPrByProject:{}, refreshingPrs:new Set(), openCrMenuId:null, pendingCrAction:new Set(),
    rebasePending:new Set(), rebaseArmedAt:new Map(), mergePending:new Set(), mergeArmedAt:new Map(),
    MERGE_ARM_MS:3000, ...options
  });
  vm.runInContext(functions,context);
  const row = {number:42, url:'https://github.com/demo/app/pull/42',headSha:'a'.repeat(40),author:{login:'dev'},...pr};
  // Neither the sibling nor the aggregate is evidence for this PR.
  const sibling = {number:43, cr:{state:'pending'}};
  const markup = context.panelPrsHtml({id:'app',repo:'https://github.com/demo/app',prs:[row,sibling],
    cr:{state:'actionable',actionable:7,prNumber:43}});
  return markup.split('<div class="pr-card ')[1];
}

for(const {name,pr,marks,expected} of fixtures) {
  test('dashboard card / '+name,()=>{
    const rendered=render(pr,marks);
    const view=ui.prPresentation(pr,marks);
    assert.equal(view.ciLabel,expected.ciLabel);
    assert.ok(rendered.includes(expected.ciLabel),rendered);
    assert.equal(rendered.includes('class="gh '),expected.showCr);
    assert.equal(rendered.includes('class="cr-menu'),expected.canAct);
    assert.equal(rendered.match(/class="summary">([^<]*)</)?.[1] || '',expected.strip);
    assert.equal(rendered.includes('class="pr-block-chip '),!!expected.mergeLabel);
    if(expected.mergeLabel)assert.ok(rendered.includes('>'+expected.mergeLabel+'</a>'));
    if(expected.badge!==undefined)assert.equal(rendered.match(/class="badge">([^<]*)</)?.[1] || '',expected.badge);
    if(expected.chipLabel)assert.ok(rendered.includes('>'+expected.chipLabel+'</span>'));
    for(const key of ['quietCi','quietCr'])if(key in expected)assert.equal(view[key],expected[key]);
    if(view.quietCi || pr.staleReason)assert.doesNotMatch(rendered,/ci-failing|ci-running/);
    if(view.autoQuiet)assert.doesNotMatch(rendered,/CI failing|class="pr-merge-btn/);
  });
}

test('only the dashboard offers a confirmed rebase, and stale data cannot arm a merge',()=>{
  const pr={ci:'passing',mergeable:true,cr:{state:'clear'}};
  assert.match(render(pr),/class="pr-merge-btn"/);
  assert.doesNotMatch(render({...pr,staleReason:'Offline'}),/class="pr-merge-btn"/);
  assert.doesNotMatch(render({...pr,partialReason:'Incomplete CI checks'}),/class="pr-merge-btn"/);
  const ready={...pr,soak:{state:'ready'}};
  assert.match(render(ready),/Soak done · rebase/);
  assert.doesNotMatch(render({...ready,staleReason:'Offline'}),/dependabotRebase/);
});

test('dashboard handoff, feature flag, and pending command guards survive refresh',()=>{
  const pr={cr:{state:'actionable',actionable:2}};
  assert.match(render(pr),/Copy instructions and open the right chat/);
  assert.doesNotMatch(render(pr,{},{crAutofixEnabled:false}),/class="gh |prepareCodexFix/);
  assert.doesNotMatch(render(pr,{},{pendingCrAction:new Set(['app:42'])}),/prepareCodexFix/);
  assert.doesNotMatch(render({}),/class="badge">7|prepareCodexFix/);
});

test('a queued review uses local time and its active job can be canceled',()=>{
  const fireAt='2026-12-16T14:30:00Z';
  const pr={cr:{state:'limited',queuedReview:{fireAt}}};
  const local=new Date(fireAt).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});
  const rendered=render(pr);
  assert.ok(rendered.includes('Review queued · Scheduled for '+local));
  assert.match(rendered,/cancelQueuedCrReview/);
  assert.equal(ui.prPresentation(pr,{quietCr:true}).strip,'');
});

test('soak date and review tip are rendered as local time and escaped text',()=>{
  const now=Date.parse('2026-12-16T10:30:00Z');
  const soak={state:'soaking',until:new Date(now+60000).toISOString()};
  assert.match(ui.prPresentation({soak},{},{now}).ciLabel,/Soak · until today/);
  assert.match(render({cr:{state:'leftover',tip:'<img src=x>'}}),/&lt;img src=x&gt;/);
});

test('a stale PR can only cancel an identified local retry that has not started sending',()=>{
  const job={state:'queued',fireAt:'2030-01-01T03:00:00Z',limitedUntil:'2030-01-01T02:59:00Z'};
  const pr={staleReason:'GitHub rate limit',cr:{state:'limited',queuedReview:job,reviewRetry:job}};
  const card=render(pr);
  assert.match(card,/cancelQueuedCrReview/);
  assert.doesNotMatch(card,/triggerCrAction|queueCrReview\(|markPrWaiting|prepareCodexFix/);
  assert.doesNotMatch(render({...pr,headSha:null}),/cancelQueuedCrReview/);
  job.state='sending';
  assert.doesNotMatch(render(pr),/cancelQueuedCrReview/);
});

test('compact PR menu drills into only available review methods and keeps cooldowns visible',()=>{
  const pr={ci:'passing',cr:{state:'clear'},reviewOptions:{version:1,cliDetected:true,
    cliLimit:{until:Date.now()+600000,estimated:true}}};
  const opts={openCrMenuId:'app:42',reviewPageKey:null};
  const main=render(pr,{},opts);
  assert.match(main,/>Code review</);
  assert.doesNotMatch(main,/CodeRabbit CLI|class="desc"/);
  const sub=render(pr,{}, {...opts,reviewPageKey:'app:42'});
  assert.match(sub,/>Back</);
  assert.match(sub,/>CodeRabbit bot</);
  assert.match(sub,/disabled><span class="title">CodeRabbit CLI<\/span><span class="cr-status">Limited until ~/);
  assert.match(sub,/>Codex Review</);
  assert.doesNotMatch(sub,/Open on GitHub|Autofix/);
  const limited=render({...pr,cr:{state:'limited',limitedUntil:new Date(Date.now()+600000).toISOString()}},{},opts);
  assert.match(limited,/>Queue review</);
  assert.match(limited,/>Code review</);
  assert.doesNotMatch(render({...pr,reviewOptions:undefined},{},opts),/>Code review</);
});

test('shared details escape check names and paths and respect quiet and freshness guards',()=>{
  const pr={ci:'failing',checkSummary:'<test>',cr:{state:'actionable',actionable:1},
    unresolvedCrThreads:1,reviewLocation:'src/<file>:42',preview:{provider:'Vercel',state:'live'}};
  assert.match(render(pr),/src\/&lt;file&gt;:42/);
  assert.match(render(pr),/&lt;test&gt;/);
  assert.doesNotMatch(render(pr),/Vercel/);
  for(const patch of [{draft:true},{staleReason:'Offline'},{partialReason:'Incomplete'},{state:'merged'}])
    assert.doesNotMatch(render({...pr,...patch}),/class="pr-insights"/);
  const quiet=render(pr,{quietCi:{},quietCr:{}});
  assert.doesNotMatch(quiet,/&lt;test&gt;|&lt;file&gt;/);
  assert.match(quiet,/Vercel · Live/);
});
