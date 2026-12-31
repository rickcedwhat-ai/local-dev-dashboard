import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Reviews, cacheKey, cardState, version } from './reviews.mjs';
import { Viewers } from './viewers.mjs';
import { ChatActions } from '../chat-actions.mjs';

const row = {
  repository: 'demo/project',
  pr: 1,
  projectId: 'demo',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  mergeBaseSha: 'c'.repeat(40),
  version,
};
test('revision, instructions and viewer lifetime are separate', () => {
  for (const k of ['repository', 'pr', 'headSha', 'baseSha', 'mergeBaseSha', 'version'])
    assert.notEqual(cacheKey(row), cacheKey({ ...row, [k]: 'other' }));
  for (const k of ['headSha', 'baseSha', 'version'])
    assert.equal(cardState({ ...row, [k]: 'old' }, row, true).state, 'stale');
  assert.equal(cardState(row, row, true).state, 'running');
  assert.equal(cardState(row, row, false).state, 'saved');
  assert.equal(cardState(row, row, false, null, 'failed').saved, true);
});
test('only foreground reading renews the idle lease, final close has grace', () => {
  let now = 0;
  const v = new Viewers({ now: () => now });
  v.stop = (id) => v.active.delete(id);
  const a = { tabs: new Map(), last: 0 },
    b = { tabs: new Map(), last: 0 };
  v.active.set('a', a);
  v.active.set('b', b);
  now = 899000;
  v.touch(a, { tab: 'a', status: 'reading' });
  v.touch(b, { tab: 'b', status: 'hidden' });
  now += 5000;
  v.sweep();
  assert.deepEqual([...v.active.keys()], ['a']);
  v.touch(a, { tab: 'a', status: 'gone' });
  v.sweep();
  assert.equal(v.active.size, 1);
  now += 60000;
  v.sweep();
  assert.equal(v.active.size, 0);
});
test('only a consumed receipt releases the job, duplicate requests fail, closed reviews expire', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stage-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = Date.now();
  const receipts = new ChatActions();
  const reviews = new Reviews({
    root,
    receipts,
    now: () => now,
    projects: () => [{ id: 'demo', repo: 'https://github.com/demo/project' }],
  });
  t.after(() => clearInterval(reviews.timer));
  const run = (op) => reviews.handle('/api/stage', { ...row, op }, 'widget');
  const { prepared, ...a } = await run('generate');
  delete a.ok;
  await assert.rejects(run('generate'));
  const send = (body) => receipts.handle('/api/chat-actions', { scope: 'b'.repeat(64), ...body }, 'widget');
  const reply = send({ op: 'confirm', action: { kind: 'pr', prepared, ...a } });
  assert.equal(reply.grant, undefined);
  const request = { op: 'consume', receipt: reply.receipt };
  const { grant } = send(request);
  assert.throws(() => send(request));
  await reviews.handle('/api/stage', { op: 'fail', ...grant }, 'widget');
  await assert.rejects(reviews.handle('/api/stage', { op: 'input', ...grant }, 'widget'));
  reviews.saved.set('demo/project#1', { ...row });
  reviews.closed(row.repository, 1, new Date(now));
  const closedAt = new Date(now).toISOString();
  now += 31 * 86400000;
  reviews.lookup = async () => ({ pr: { state: 'open' } });
  reviews.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviews.saved.size, 1);
  assert.equal(reviews.saved.get('demo/project#1').closedAt, undefined);
  now += 86400001;
  reviews.lookup = async () => ({ pr: { state: 'closed', closedAt } });
  reviews.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviews.saved.size, 0);
});

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { withIgnore, pinReview } from './reviews.mjs';
test('only the selected head ignore file is visible and saved revisions remain reachable', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'stage-git-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.email=test@example.org',
        '-c',
        'user.name=Test',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
  git('init', '-q');
  const path = join(repo, '.stageignore');
  function commit(rule) {
    writeFileSync(path, rule);
    git('add', '-f', '.stageignore');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  const baseSha = commit('private/**\n'),
    headSha = commit('secrets/**\n');
  rmSync(path);
  for (const [ref, rule] of [
    [headSha, 'secrets/**\n'],
    [baseSha, 'private/**\n'],
  ]) {
    await assert.rejects(
      withIgnore(repo, ref, () => {
        assert.equal(readFileSync(path, 'utf8'), rule);
        throw Error('fixture');
      }),
      /fixture/,
    );
    assert.equal(existsSync(path), false);
  }
  const saved = { baseSha, headSha, generation: 'example' };
  await pinReview(repo, saved);
  git('checkout', '-q', '--detach', baseSha);
  git('branch', '-D', git('for-each-ref', '--format=%(refname:short)', 'refs/heads'));
  git('reflog', 'expire', '--expire=now', '--all');
  git('gc', '--prune=now', '--quiet');
  assert.equal(git('rev-parse', 'refs/dashboard-stage/example/head'), headSha);
  assert.equal(git('cat-file', '-t', headSha), 'commit');
  await pinReview(repo, saved, true);
  assert.equal(git('for-each-ref', 'refs/dashboard-stage'), '');
});

import { mkdirSync, readdirSync, utimesSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
test('a lost final presence beacon starts grace only after all tabs expire', () => {
  let now = 0;
  const viewers = new Viewers({ now: () => now });
  const v = { tabs: new Map(), last: 0 };
  viewers.active.set('pr', v);
  viewers.stop = (id) => viewers.active.delete(id);
  viewers.touch(v, { tab: 'a', status: 'reading' });
  now = 60000;
  viewers.touch(v, { tab: 'b', status: 'reading' });
  now = 66000;
  viewers.sweep();
  assert.equal(v.closed, null);
  now = 126000;
  viewers.sweep();
  assert.equal(v.closed, now);
  now += 60000;
  viewers.sweep();
  assert.equal(viewers.active.size, 0);
});
test('receipt failures release reservations and cleanup skips active and recent jobs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stage-orphans-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reviews = new Reviews({
    root,
    receipts: {
      prepare() {
        throw Error('full');
      },
    },
  });
  t.after(() => clearInterval(reviews.timer));
  await assert.rejects(reviews.prepare(row), /full/);
  assert.equal(reviews.jobs.size, 0);
  const parent = join(root, 'jobs');
  assert.deepEqual(readdirSync(parent), []);
  reviews.receipts = new ChatActions();
  await reviews.prepare(row);
  const live = [...reviews.jobs.values()][0].dir;
  const orphan = join(parent, randomUUID()),
    recent = join(parent, randomUUID()),
    other = join(parent, randomUUID());
  for (const d of [orphan, recent, other]) mkdirSync(d);
  writeFileSync(join(other, 'owner.pid'), String(process.pid));
  for (const d of [live, orphan, other]) utimesSync(d, 1, 1);
  reviews.reapAbandoned();
  assert.equal(existsSync(orphan), false);
  for (const d of [live, recent, other]) assert.ok(existsSync(d));
});
