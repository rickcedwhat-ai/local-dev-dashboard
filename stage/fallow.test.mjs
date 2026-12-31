import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supported, summarize } from './fallow.mjs';
const row = { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };
test('no scripts execute and only the supported pinned audit contract opts in', () => {
  const pkg = {
    devDependencies: { fallow: '4.2.0' },
    scripts: {
      'fallow:audit': 'fallow audit --gate new-only --fail-on-weakening=all',
      'fallow:brief': 'fallow audit --brief',
      'fallow:decisions': 'fallow audit --decisions',
    },
  };
  assert.ok(supported(pkg));
  assert.equal(supported(null), false);
  assert.equal(supported({ ...pkg, devDependencies: { fallow: 'latest' } }), false);
  pkg.scripts['fallow:audit'] += ' && echo nope';
  assert.equal(supported(pkg), false);
});
test('separate inherited debt, worsened complexity and introduced findings even on a passing gate', () => {
  const base = { head_sha: 'aaaaaaa', base_ref: row.baseSha, version: '4.2.0' };
  const reports = {
    audit: {
      ...base,
      kind: 'audit',
      verdict: 'pass',
      attribution: {
        gate: 'new-only',
        dead_code_inherited: 1,
        complexity_worsened: 2,
        complexity_introduced: 3,
      },
    },
    brief: {
      ...base,
      kind: 'audit-brief',
      weakening: [{ file: 'tests.js' }],
      deltas: { dependency_added: ['package.json::fallow'] },
    },
    decisions: { ...base, kind: 'decision-surface', decisions: [{ question: 'Is this dependency needed?' }] },
  };
  const summary = summarize(reports, row);
  assert.deepEqual(summary.groups, {
    introduced: { complexity: 3 },
    worsened: { complexity: 2 },
    inherited: { dead_code: 1 },
  });
  assert.equal(summary.weakening.length, 1);
  assert.equal(summary.questions.length, 1);
  assert.throws(() => summarize(reports, { ...row, headSha: row.baseSha }));
  assert.throws(() => summarize(reports, { ...row, baseSha: row.headSha }));
});
