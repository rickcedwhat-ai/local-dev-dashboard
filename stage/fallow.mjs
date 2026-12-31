import { execFile } from 'node:child_process';
import { mkdtemp, rm, realpath, writeFile } from 'node:fs/promises';
import { join, dirname, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';

const exec = promisify(execFile);
const modes = {
  audit: ['--gate', 'new-only', '--fail-on-weakening=all'],
  brief: ['--brief'],
  decisions: ['--decisions'],
};
export function supported(pkg) {
  return (
    pkg?.devDependencies?.fallow === '4.2.0' &&
    Object.entries(modes).every(
      ([key, args]) => pkg.scripts?.['fallow:' + key] === 'fallow audit ' + args.join(' '),
    )
  );
}
export async function analyze(
  repo,
  row,
  dir,
  bin = process.env.STAGE_FALLOW_BIN || join(homedir(), '.local/bin/fallow'),
) {
  const { headSha, baseSha } = row;
  if (![headSha, baseSha].every((x) => /^[a-f0-9]{40}$/.test(x))) throw Error('Bad revision');
  const pkg = await exec('git', ['show', headSha + ':package.json'], { cwd: repo })
    .then((r) => JSON.parse(r.stdout))
    .catch(() => null);
  if (!supported(pkg)) return null;
  if (process.platform !== 'darwin' || !isAbsolute(bin)) throw Error('Missing isolation');
  const binary = await realpath(bin);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stage-fallow-')));
  try {
    const git = (await exec('/usr/bin/xcrun', ['--find', 'git'])).stdout.trim();
    const env = {
      HOME: root,
      TMPDIR: root,
      PATH: dirname(git) + ':/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      NO_COLOR: '1',
    };
    const cwd = join(root, 'src');
    const run = (cwd, ...args) =>
      exec(git, ['-c', 'core.hooksPath=/dev/null', ...args], { env, cwd, timeout: 20000 });
    await run(root, 'init', '-q', cwd);
    await run(cwd, 'fetch', '-q', '--no-tags', repo, baseSha, headSha);
    await run(cwd, 'checkout', '-q', '--detach', headSha);
    if ((await run(cwd, 'rev-parse', 'HEAD')).stdout.trim() !== headSha)
      throw Error('Detached review changed');
    // Disable shell, network, credentials and access to other checkouts, even
    // if the analyzer discovers a configuration file or follows a symlink.
    const literal = JSON.stringify;
    const policy = `(version 1)(deny default)(import "dyld-support.sb")(allow file-map-executable)
      (allow process-fork sysctl-read)(allow file-read-metadata)
      (allow process-exec (literal ${literal(binary)}) (literal ${literal(git)}))
      (allow file-read* (subpath "/System") (subpath "/usr") (subpath "/Library/Developer")
       (subpath "/Applications/Xcode.app") (literal ${literal(binary)}) (subpath ${literal(root)}) (literal "/dev/null"))
      (allow file-write* (subpath ${literal(root)}) (literal "/dev/null"))`;
    const invoke = (...args) =>
      exec('/usr/bin/sandbox-exec', ['-p', policy, binary, ...args], {
        env,
        cwd,
        timeout: 18000,
        maxBuffer: 8e6,
      });
    if (!/^fallow 4\.2\.0\s*$/.test((await invoke('--version')).stdout)) throw Error('Unsupported Fallow');
    const reports = {};
    for (const [mode, args] of Object.entries(modes)) {
      const out = await invoke('audit', ...args, '--base', baseSha, '--format', 'json').catch((e) => {
        if (e.code === 1 && e.stdout) return e;
        throw e;
      });
      reports[mode] = JSON.parse(out.stdout);
      if (reports[mode].exit_code !== (out.code ?? 0)) throw Error('Unexpected Fallow exit status');
    }
    const summary = summarize(reports, row);
    await writeFile(join(dir, 'reports.json'), JSON.stringify(reports), { mode: 0o600 });
    return summary;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function summarize({ audit, brief, decisions }, row) {
  const verdict = audit.gate_outcomes?.['audit-verdict'];
  const guard = audit.gate_outcomes?.['guardrail-weakening'];
  const count = (n) => Number.isSafeInteger(n) && n >= 0;
  const counts = [
    'dead_code_introduced',
    'dead_code_inherited',
    'complexity_introduced',
    'complexity_inherited',
    'complexity_worsened',
    'duplication_introduced',
    'duplication_inherited',
  ];
  if (
    !['pass', 'fail', 'warn'].includes(audit.verdict) ||
    ![verdict, guard].every((g) => g?.enforced === true && ['pass', 'fail', 'warn'].includes(g.status)) ||
    verdict.status !== audit.verdict ||
    guard.threshold !== 0 ||
    guard.threshold_label !== 'all' ||
    !count(guard.observed) ||
    (guard.status === 'fail') !== guard.observed > 0 ||
    audit.exit_code !== ([verdict, guard].some((g) => g.status === 'fail') ? 1 : 0) ||
    !counts.every((k) => count(audit.attribution?.[k])) ||
    !audit.attribution ||
    audit.attribution.gate !== 'new-only' ||
    !Array.isArray(decisions.decisions) ||
    [audit, brief].some(
      (r) =>
        r.base_ref !== row.baseSha ||
        !/^[a-f0-9]{7,40}$/.test(r.head_sha) ||
        !row.headSha.startsWith(r.head_sha),
    ) ||
    [audit, brief, decisions].some(
      (r, i) =>
        r.error || r.version !== '4.2.0' || r.kind !== ['audit', 'audit-brief', 'decision-surface'][i],
    )
  )
    throw Error('Incomplete Fallow analysis');
  const groups = {};
  for (const kind of ['introduced', 'worsened', 'inherited']) {
    groups[kind] = Object.fromEntries(
      Object.entries(audit.attribution)
        .filter(([k, n]) => k.endsWith('_' + kind) && Number.isInteger(n) && n > 0)
        .map(([k, n]) => [k.slice(0, -kind.length - 1), n]),
    );
  }
  let omitted = false;
  const take = (v) => {
    if (!Array.isArray(v)) return [];
    const examples = [];
    for (const entry of v) {
      if (examples.length >= 5 || JSON.stringify([...examples, entry]).length > 1250) {
        omitted = true;
        continue;
      }
      examples.push(entry);
    }
    return examples;
  };
  const skipped = Array.isArray(audit.skipped) ? audit.skipped : audit.skipped == null ? [] : [audit.skipped];
  const complexitySkipped = audit.summary?.complexity_skipped === true;
  const summary = {
    source: 'Fallow 4.2.0',
    verdict: audit.verdict,
    gateFailed: audit.exit_code === 1,
    complexitySkipped,
    skipped: take(skipped),
    ...(complexitySkipped || skipped.length
      ? {
          coverageWarning: 'Skipped checks provide no evidence of a clean result, even when the gate passes.',
        }
      : {}),
    groups,
    weakening: take(brief.weakening),
    guardrails: { status: guard.status, observed: guard.observed },
    dependencies: take(brief.deltas?.dependency_added),
    cycles: take(brief.deltas?.cycle_introduced),
    boundaries: take(brief.deltas?.boundary_introduced),
    focus: take(brief.focus?.review_here),
    units: take(brief.partition?.units),
    questions: take(
      decisions.decisions.map(({ anchor_file, anchor_line, question }) => ({
        anchor_file,
        anchor_line,
        question,
      })),
    ),
    caveats: take(audit.workspace_diagnostics?.map((d) => d.kind)),
  };
  summary.omitted = omitted;
  if (JSON.stringify(summary).length > 12000) throw Error('Oversized Fallow summary');
  return summary;
}
