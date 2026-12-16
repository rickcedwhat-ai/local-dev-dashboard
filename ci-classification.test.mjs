import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateCi, classifyChecks, classifyCiFromCommit, classifyCiFromRest } from './ci-classification.mjs';

const gate = {name: 'enable-automerge', status: 'completed', conclusion: 'failure'};
const tests = {name: 'Tests', status: 'completed', conclusion: 'success'};
const review = {context: 'CodeRabbit', state: 'pending'};
const external = {context: 'Deploy preview', state: 'pending'};

// REST puts the app on each run. GraphQL puts it on the enclosing suite.
function checkBoth({statuses = [], runs = [], rollup, expected}) {
  const rest = classifyCiFromRest({statuses, state: rollup.toLowerCase()}, {check_runs: runs});
  const commit = {
    status: {contexts: statuses.map(c => ({...c, state: c.state.toUpperCase()}))},
    statusCheckRollup: {state: rollup},
    checkSuites: {nodes: runs.map(({app, name, status, conclusion}) => ({
      app, checkRuns: {nodes: [{name, status: status?.toUpperCase(), conclusion: conclusion?.toUpperCase()}]}
    }))}
  };
  assert.equal(rest, expected, 'REST');
  assert.equal(classifyCiFromCommit(commit), expected, 'GraphQL');
}

test('successful checks cannot turn a pending or expected external status green', () => {
  assert.equal(classifyChecks('pending', [tests], 'PENDING'), 'running');
  for (const state of ['pending', 'expected']) {
    const statuses = [{context: 'Build', state: 'success'}, {...external, state}];
    checkBoth({statuses, runs: [tests], rollup: 'PENDING', expected: 'running'});
    checkBoth({statuses, runs: [gate], rollup: 'FAILURE', expected: 'running'});
  }
  checkBoth({statuses: [{...external, state: 'success'}], runs: [tests], rollup: 'SUCCESS', expected: 'passing'});
});

test('CodeRabbit contexts and checks are independent of CI, even with a conflicting rollup', () => {
  const pending = {app: {slug: 'coderabbitai'}, name: 'Review', status: 'in_progress'};
  const failed = {app: {name: 'CodeRabbit'}, name: 'Review', conclusion: 'failure'};
  checkBoth({statuses: [review], rollup: 'PENDING', expected: null});
  checkBoth({runs: [pending], rollup: 'PENDING', expected: null});
  checkBoth({statuses: [review], runs: [tests, pending], rollup: 'PENDING', expected: 'passing'});
  checkBoth({statuses: [{...review, state: 'error'}], runs: [failed, tests], rollup: 'FAILURE', expected: 'passing'});
  checkBoth({statuses: [review, external], runs: [tests, failed], rollup: 'FAILURE', expected: 'running'});
  assert.equal(classifyCiFromCommit({
    checkSuites: {nodes: [{app: pending.app, checkRuns: {nodes: []}}]}, statusCheckRollup: {state: 'PENDING'}
  }), null);
});

test('canceled-only checks and empty REST status do not invent a CI result', () => {
  checkBoth({runs: [{...tests, conclusion: 'cancelled'}], rollup: 'FAILURE', expected: null});
  assert.equal(classifyCiFromRest({statuses: [], state: 'pending'}), null);
});

test('isolated automerge failure stays distinct, and unfinished work stays running', () => {
  checkBoth({runs: [gate, tests], rollup: 'FAILURE', expected: 'automerge-blocked'});
  checkBoth({runs: [gate, {name: 'Tests', status: 'in_progress'}], rollup: 'FAILURE', expected: 'running'});
  assert.equal(classifyChecks('success', [gate, tests]), 'automerge-blocked');
});

test('failures, errors and timeouts beat a pending status and automerge policy', () => {
  checkBoth({statuses: [external, {context: 'Build', state: 'error'}], runs: [gate], rollup: 'ERROR', expected: 'failing'});
  for (const conclusion of ['failure', 'timed_out', 'startup_failure', 'action_required']) {
    checkBoth({statuses: [external], runs: [gate, {...tests, conclusion}], rollup: 'FAILURE', expected: 'failing'});
  }
});

test('use the aggregate when individual results are unavailable', () => {
  assert.equal(classifyChecks(null, [], 'FAILURE'), 'failing');
  assert.equal(classifyCiFromCommit({statusCheckRollup: {state: 'EXPECTED'}}), 'running');
  assert.equal(classifyCiFromRest({state: 'success'}, {check_runs: []}), 'passing');
  assert.equal(classifyCiFromCommit(null), null);
});

test('repository priority preserves real failures', () => {
  assert.equal(aggregateCi(['passing', 'automerge-blocked']), 'automerge-blocked');
  assert.equal(aggregateCi(['running', 'automerge-blocked']), 'running');
  assert.equal(aggregateCi(['failing', 'running', 'automerge-blocked']), 'failing');
});

test('a partial page of successes never proves the whole commit passed', () => {
  const checks = {check_runs: [tests], total_count: 2};
  assert.equal(classifyCiFromRest({statuses: []}, checks), null);
  assert.equal(classifyCiFromRest({statuses: [external]}, checks), 'running');
  assert.equal(classifyCiFromRest(null, {check_runs: [tests]}), null);
  const suite = {checkRuns: {nodes: [tests], pageInfo: {hasNextPage: true}}};
  const commit = {checkSuites: {nodes: [suite]}, statusCheckRollup: {state: 'PENDING'}};
  assert.equal(classifyCiFromCommit(commit), null);
  suite.checkRuns.nodes.push({...tests, conclusion: 'FAILURE'});
  assert.equal(classifyCiFromCommit(commit), 'failing');
});
