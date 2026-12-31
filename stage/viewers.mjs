import { buildChildEnv } from '../child-env.mjs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { mkdirSync, realpathSync, readFileSync } from 'node:fs';

export const cli = () => realpathSync(process.env.STAGE_CLI || resolve(homedir(), '.local/bin/stagereview'));
export class Viewers {
  constructor({
    idle = Number(process.env.STAGE_IDLE_MINUTES || 15) * 60000,
    grace = 60000,
    now = Date.now,
  } = {}) {
    this.now = now;
    this.idle = idle > 0 && Number.isFinite(idle) ? idle : 900000;
    this.grace = grace;
    this.active = new Map();
  }
  touch(v, { tab, status }) {
    if (!tab) return;
    if (status === 'gone') {
      v.tabs.delete(tab);
      if (!v.tabs.size) v.closed = this.now();
    } else {
      v.tabs.set(tab, this.now());
      v.closed = null;
      if (status === 'reading') v.last = this.now();
    }
  }
  sweep() {
    for (const [key, v] of this.active) {
      const now = this.now();
      const hadTabs = v.tabs.size > 0;
      for (const [tab, at] of v.tabs) if (now - at > 65000) v.tabs.delete(tab);
      if (hadTabs && !v.tabs.size) v.closed = now;
      if (now - v.last >= this.idle || (v.closed != null && now - v.closed >= this.grace))
        void this.stop(key);
    }
  }
  async stop(key) {
    const v = this.active.get(key);
    if (!v) return;
    if (v.stopping) return v.stopping;
    v.stopping = (async () => {
      const child = v.child;
      const done = once(child, 'exit').catch(() => {});
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
      try {
        await done;
      } finally {
        clearTimeout(timer);
      }
    })();
    return v.stopping;
  }
  async start(key, { repo, home, input, number }) {
    const found = this.active.get(key);
    if (found?.stopping) {
      await found.stopping;
      return this.start(key, { repo, home, input, number });
    }
    if (found) {
      found.last = this.now();
      found.closed = null;
      return found.ready;
    }
    const entry = cli();
    if (JSON.parse(readFileSync(resolve(entry, '../../package.json'), 'utf8')).version !== '0.1.7')
      throw Error('Verify the Stage viewer adapter before changing CLI versions.');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const child = fork(entry, ['show', input, '--pr', String(number)], {
      execArgv: ['--import', fileURLToPath(new URL('./viewer-hook.mjs', import.meta.url))],
      cwd: repo,
      silent: true,
      env: {
        ...buildChildEnv({ FORCE_COLOR: '0' }),
        STAGE_VIEWER_HOME: home,
        GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || resolve(homedir(), '.config/gh'),
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL || resolve(homedir(), '.gitconfig'),
      },
    });
    const v = { child, tabs: new Map(), last: this.now() };
    this.active.set(key, v);
    child.on('message', (msg) => this.touch(v, msg));
    child.stderr.resume();
    v.ready = new Promise((ok, fail) => {
      const timeout = setTimeout(() => {
        fail(Error('Stage viewer timed out.'));
        void this.stop(key);
      }, 90000);
      const ended = () => {
        clearTimeout(timeout);
        if (this.active.get(key) === v) this.active.delete(key);
        fail(
          Error(
            'Stage rejected the review or could not start. Check chapter coverage and the installed CLI.',
          ),
        );
      };
      child.once('error', ended);
      child.once('exit', ended);
      let log = '';
      child.stdout.on('data', (chunk) => {
        log = (log + chunk).slice(-4096);
        const match = log.match(/^Listening on (http:\/\/127\.0\.0\.1:\d+\/runs\/[a-f0-9-]{36})\r?$/m);
        if (match) {
          clearTimeout(timeout);
          v.url = match[1];
          ok(v.url);
        }
      });
    });
    return v.ready;
  }
}
