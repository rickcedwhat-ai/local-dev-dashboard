import {test} from 'node:test';
import assert from 'node:assert/strict';
import {GitHubBudget, splitResponse} from './github-budget.mjs';

const start = Date.parse('2026-12-16T18:00:00Z');
function clock() {
  let now = start;
  const budget = new GitHubBudget({now: () => now});
  return {budget, advance: ms => { now += ms; }};
}

test('only the final response headers govern polling, never a review comment or redirect', () => {
  const body = JSON.stringify([{body:'CodeRabbit rate limit\nRetry-After: 3600'}]);
  const redirect = 'HTTP/1.1 301 Moved Permanently\r\nRetry-After: 60\r\n\r\n';
  const final = 'HTTP/2.0 200 OK\nX-RateLimit-Remaining: 1000\nDate: Wed, 16 Dec 2026 18:00:00 GMT\n\n';
  assert.deepEqual(splitResponse(body), {body, headers:{}, status:null});
  const response = splitResponse(redirect + final + body);
  assert.deepEqual(response, {body, status:200, headers:{
    'x-ratelimit-remaining':'1000', 'date':'Wed, 16 Dec 2026 18:00:00 GMT'
  }});
  const {budget} = clock();
  budget.observe(false, response.headers);
  assert.equal(budget.pollAt(false), 0);
  assert.deepEqual(splitResponse('HTTP/2 204 No Content\r\n\r\n'), {body:'', headers:{}, status:204});
});

test('REST exhaustion pauses through the later of reset and retry without blocking GraphQL', () => {
  const {budget, advance} = clock();
  budget.observe(false, {
    'x-ratelimit-remaining':'0', 'x-ratelimit-reset':String(start/1000+600), 'retry-after':'30'
  });
  budget.observe(false, {'retry-after':'5'}, {rateLimited:true});
  budget.observe(false, {'x-ratelimit-remaining':'500'});
  assert.equal(budget.until(false), start + 600000);
  assert.equal(budget.pollAt(false), start + 600000);
  assert.equal(budget.pollAt(true), 0);
  advance(600000);
  assert.equal(budget.until(false), 0);
  assert.equal(budget.pollAt(false), 0);
});

test('secondary limits respect Retry-After seconds and HTTP dates independent of primary reset', () => {
  const {budget, advance} = clock();
  budget.observe(true, {
    'retry-after':'15', 'x-ratelimit-remaining':'3000', 'x-ratelimit-reset':String(start/1000+900)
  }, {rateLimited:true});
  assert.equal(budget.until(true), start + 15000);
  assert.equal(budget.until(false), 0);
  budget.observe(true, {'retry-after':new Date(start+45000).toUTCString()});
  assert.equal(budget.until(true), start + 45000);
  advance(45000);
  assert.equal(budget.pollAt(true), 0);
});

test('invalid or missing retry hints fall back only for confirmed throttles', () => {
  const {budget} = clock();
  for (const invalid of ['-1', '', 'soon', '999999999999', '1e9']) {
    budget.observe(false, {'retry-after':invalid, 'x-ratelimit-remaining':invalid});
  }
  assert.equal(budget.pollAt(false), 0);
  budget.observe(false, {'x-ratelimit-remaining':'0','x-ratelimit-reset':String(start)});
  budget.observe(true, {}, {rateLimited:true});
  assert.equal(budget.until(false), start + 120000);
  assert.equal(budget.until(true), start + 300000);
});

test('low remaining quota spaces background polls without delaying explicit refreshes', () => {
  const {budget, advance} = clock();
  const headers = {'x-ratelimit-reset':String(start/1000+100), 'x-ratelimit-limit':'100'};
  budget.observe(false, {...headers,'x-ratelimit-remaining':'11'});
  assert.equal(budget.pollAt(false), 0);
  for (const graph of [false,true]) {
    budget.observe(graph, {...headers,'x-ratelimit-remaining':'10'});
    assert.equal(budget.until(graph), 0);
  }
  assert.equal(budget.pollAt(false), start + 80000);
  assert.equal(budget.pollAt(true), start + 10000);
  advance(10000);
  assert.equal(budget.pollAt(true), 0);
  budget.observe(false, {...headers,'x-ratelimit-remaining':'1'});
  assert.equal(budget.pollAt(false), start + 100000);
  advance(90000);
  assert.equal(budget.pollAt(false), 0);
});
