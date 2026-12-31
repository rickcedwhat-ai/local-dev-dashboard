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
  now += 31 * 86400000;
  reviews.sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reviews.saved.size, 0);
});
