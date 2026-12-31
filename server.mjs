import { PrActivity } from './pr-activity.mjs';
import { GithubPoll } from './github-poll.mjs';
import {ReviewOptions} from './review-options.mjs';
import {serveProjectEvents} from './project-events.mjs';
import {dashboardEvents,PrSnapshots} from './dashboard-events.mjs';
import { Queues, serveQueues } from './queues.mjs';
import {widgetProject} from './widget-status.mjs';
import { OpenIssues } from './open-issues.mjs';
import { GitHubBudget, splitResponse } from './github-budget.mjs';
import {Reviews} from './stage/reviews.mjs';
import {ChatActions} from './chat-actions.mjs';
import {CommandReceipts, PrActions, isActionRoute, servePrAction} from './pr-actions.mjs';
import {threadSelection} from './cr-thread-selection.mjs';
import { ReviewQueue } from './cr-review-queue.mjs';
import { inspectReview } from './cr-review-check.mjs';
import { isActiveLimitedCr, reconcileCrCard, reconcileCrSummary } from './pr-cr-status.mjs';
import { aggregateCi, classifyCiFromRest, isCrAppLabel } from './ci-classification.mjs';
import {PrCardLookup, prFields, completeThreads, partialCard, readGraphPr, verifiedDetails} from './pr-card-lookup.mjs';
import {CodexFixes, fixEvidence, projectRepo, requestedReviews} from './codex-feedback.mjs';
import { PrMarks } from './pr-marks.mjs';
import { BoardStore } from './board-store.mjs';
import { RecentChats, discoverCodexChats } from './recent-chats.mjs';
import { EnvDoctor, serveEnvironment } from './env-doctor.mjs';
import { ProjectTasks, serveTasks } from './project-tasks.mjs';
import { ServiceAutostart, startConfiguredServices } from './service-autostart.mjs';
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import { localDashboardHandler } from './local-request.mjs';
import { fileURLToPath } from 'url';
import { spawn, exec, execSync, execFile } from 'child_process';
// --- CR Autofix (removable) ---
import * as crAutofix from './cr-autofix.mjs';
import * as prPreviews from './pr-previews.mjs';
// --- end CR Autofix ---

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4000;
const autostart = new ServiceAutostart(path.join(__dirname, 'service-autostart.json'));
if (autostart.readError) console.error('Autostart settings not loaded:', autostart.readError.message);
const CONFIG_PATH = path.join(__dirname, 'projects.json');
const EXAMPLE_CONFIG_PATH = path.join(__dirname, 'projects.example.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const history = new PrActivity(path.join(__dirname, 'pr-activity.json'));
const prMarks = new PrMarks(path.join(__dirname, 'pr-marks.json'));
const board = new BoardStore(process.env.BOARD_DATA_PATH || path.join(__dirname, 'board-cards.json'));
const IS_WIN = process.platform === 'win32';

function buildChildEnv(extra = {}) {
  const pathKey = IS_WIN && process.env.Path && !process.env.PATH ? 'Path' : 'PATH';
  const current = process.env[pathKey] || '';
  const extras = IS_WIN
    ? []
    : [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin'];
  const parts = [...extras, ...current.split(path.delimiter).filter(Boolean)];
  const seen = new Set();
  const merged = parts.filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    return true;
  }).join(path.delimiter);

  return {
    ...process.env,
    [pathKey]: merged,
    FORCE_COLOR: '1',
    ...extra
  };
}

// State
let config = { projects: [] };
const events=dashboardEvents();
function notifyRepo(kind,slug){
  for(const project of config.projects){
    if(parseRepoSlug(project.repo)?.slug.toLowerCase()===slug.toLowerCase())
      events.publish({kind,projectId:project.id});
  }
}
const tasks = new ProjectTasks({env: () => buildChildEnv({FORCE_COLOR:'0'})});
const serviceState = new Map();     // serviceId -> { child, pid, status, startTime, logs: [], sseClients: Set }
const portState = new Map();        // port -> boolean (isListening)
const portDetails = new Map();      // port -> { pid, processName, mem }
const httpHealthState = new Map();  // port -> { responsive: boolean, status: number|string }

function run(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// The dashboard is itself registered as a project on PORT; never let Stop /
// Restart / Stop all / Kill port signal our own pid, parent (npm), or group.
const SELF_PIDS = new Set([String(process.pid), String(process.ppid)]);
if (!IS_WIN) {
  try {
    const pgid = execSync(`ps -o pgid= -p ${process.pid}`, { encoding: 'utf8' }).trim();
    if (pgid) SELF_PIDS.add(pgid);
  } catch { /* ignore */ }
}
function isSelfPid(pid) {
  return SELF_PIDS.has(String(pid).trim());
}
function isSelfPort(port) {
  return Number(port) === Number(PORT);
}
const SELF_REFUSAL = { refused: true, message: 'That is the dashboard itself — not stopping it' };

const SHUTDOWN_LOG = path.join(__dirname, 'shutdown.log');
function logShutdown(reason) {
  const lines = [`\n=== ${new Date().toISOString()} ${reason} pid=${process.pid} ppid=${process.ppid}`];
  if (!IS_WIN) {
    try {
      lines.push(execSync('ps -axo pid,ppid,etime,command', { encoding: 'utf8', timeout: 2000 })
        .split('\n')
        .filter((l) => /\bkill\b|lsof|pkill|stop-all|kill-port|\/api\/(stop|restart)/.test(l))
        .join('\n') || '(no kill-like processes running)');
    } catch (e) {
      lines.push(`(ps failed: ${e.message})`);
    }
  }
  try { fs.appendFileSync(SHUTDOWN_LOG, lines.join('\n') + '\n'); } catch { /* ignore */ }
}
for (const [sig, num] of [['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.on(sig, () => {
    logShutdown(`received ${sig}`);
    saveGithubCache();
    console.log(`\n[dashboard] received ${sig} — see shutdown.log`);
    process.exit(128 + num);
  });
}

function logControl(req, what) {
  const from = req.headers['user-agent'] || '?';
  const ref = req.headers.referer || req.headers.origin || '-';
  console.log(`[control] ${new Date().toISOString()} ${what} (ua=${from.slice(0, 60)} ref=${ref})`);
}

function killPidTree(pid) {
  const id = String(pid);
  if (isSelfPid(id)) {
    console.warn(`[control] refused to kill dashboard pid/group ${id}`);
    return Promise.resolve({ err: null, stdout: '', stderr: 'refused: dashboard itself', refused: true });
  }
  if (IS_WIN) {
    return run(`taskkill /pid ${id} /T /F`);
  }
  // Prefer process-group kill (works when spawn used detached:true).
  return run(`kill -TERM -${id} 2>/dev/null || (pkill -TERM -P ${id}; kill -TERM ${id})`).then(async (first) => {
    await new Promise((r) => setTimeout(r, 250));
    await run(`kill -KILL -${id} 2>/dev/null || (pkill -KILL -P ${id}; kill -KILL ${id} 2>/dev/null || true)`);
    return first;
  });
}

function normalizeRepoUrl(raw) {
  if (!raw) return null;
  let url = String(raw).trim();
  if (!url) return null;

  const ssh = url.match(/^git@([^:]+):(.+)$/);
  if (ssh) {
    return `https://${ssh[1]}/${ssh[2].replace(/\.git$/, '')}`;
  }

  const sshUrl = url.match(/^ssh:\/\/git@([^/]+)\/(.+)$/);
  if (sshUrl) {
    return `https://${sshUrl[1]}/${sshUrl[2].replace(/\.git$/, '')}`;
  }

  if (/^https?:\/\//i.test(url)) {
    return url.replace(/\.git$/, '');
  }

  return url.replace(/\.git$/, '');
}

function detectRepoFromDirectory(directory) {
  try {
    if (!directory || !fs.existsSync(directory)) return null;
    const raw = execSync('git remote get-url origin', {
      cwd: directory,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000
    }).trim();
    return normalizeRepoUrl(raw);
  } catch {
    return null;
  }
}

const DEFAULT_MAIN_SPACE = 'Me';

/** Dashboard-wide shortcuts (billing, usage, consoles) — not tied to a project. */
const DEFAULT_GLOBAL_LINKS = [
  {
    label: 'Gemini usage',
    url: 'https://aistudio.google.com/usage',
    space: DEFAULT_MAIN_SPACE
  },
  {
    label: 'Gemini pricing',
    url: 'https://ai.google.dev/gemini-api/docs/pricing',
    space: DEFAULT_MAIN_SPACE
  },
  {
    label: 'Firebase',
    url: 'https://console.firebase.google.com/',
    space: DEFAULT_MAIN_SPACE
  },
  {
    label: 'GCP billing',
    url: 'https://console.cloud.google.com/billing',
    space: DEFAULT_MAIN_SPACE
  }
];

function sanitizeLink(raw) {
  if (!raw) return null;
  const url = String(raw.url || '').trim();
  if (!url) return null;
  const label = String(raw.label || '').trim() || labelFromUrl(url);
  const link = { label, url };
  const space = String(raw.space || '').trim();
  if (space) link.space = space;
  if (raw.pinned) link.pinned = true;
  return link;
}

function labelFromUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    const known = {
      'github.com': 'GitHub',
      'linear.app': 'Linear',
      'sentry.io': 'Sentry',
      'grafana.net': 'Grafana',
      'grafana.com': 'Grafana',
      'braintrust.dev': 'Braintrust',
      'supabase.com': 'Supabase',
      'vercel.com': 'Vercel',
      'console.firebase.google.com': 'Firebase',
      'console.cloud.google.com': 'Google Cloud'
    };
    if (known[host]) return known[host];
    for (const [domain, name] of Object.entries(known)) {
      if (host.endsWith(`.${domain}`)) return name;
    }
    const base = host.split('.')[0] || host;
    return base.charAt(0).toUpperCase() + base.slice(1);
  } catch {
    return 'Link';
  }
}

// repo/liveUrl stay on disk as aliases of the GitHub/Live entries so avatar
// derivation, register.mjs, and git auto-detection keep working unchanged.
function syncLegacyLinkFields(proj) {
  const gh = proj.links.find((l) => /github\.com/i.test(l.url));
  const live = proj.links.find((l) => l.label.toLowerCase() === 'live');
  if (gh) proj.repo = gh.url; else delete proj.repo;
  if (live) proj.liveUrl = live.url; else delete proj.liveUrl;
}

function enrichProjectLinks(proj) {
  const before = JSON.stringify([proj.links, proj.repo, proj.liveUrl, proj.defaultArcSpace]);

  // One-time migration: fold legacy repo/liveUrl into the links array. After
  // this runs, links is the source of truth and repo is never re-detected.
  if (!Array.isArray(proj.links)) {
    const repo = normalizeRepoUrl(proj.repo) || detectRepoFromDirectory(proj.directory);
    const links = [];
    if (repo) links.push({ label: 'GitHub', url: repo, pinned: true });
    if (proj.liveUrl) links.push({ label: 'Live', url: String(proj.liveUrl).trim(), pinned: true });
    proj.links = links;
  }

  proj.links = proj.links.map(sanitizeLink).filter(Boolean);
  for (const link of proj.links) {
    if (/github\.com/i.test(link.url)) link.url = normalizeRepoUrl(link.url) || link.url;
  }

  if (proj.arcSpace) {
    if (!proj.defaultArcSpace) proj.defaultArcSpace = proj.arcSpace;
    delete proj.arcSpace;
  }

  syncLegacyLinkFields(proj);
  return JSON.stringify([proj.links, proj.repo, proj.liveUrl, proj.defaultArcSpace]) !== before;
}

function enrichGlobalLinks() {
  if (!Array.isArray(config.globalLinks)) {
    config.globalLinks = DEFAULT_GLOBAL_LINKS.map((l) => ({ ...l }));
    return true;
  }
  const cleaned = config.globalLinks.map(sanitizeLink).filter(Boolean);
  const before = JSON.stringify(config.globalLinks);
  config.globalLinks = cleaned;
  return JSON.stringify(cleaned) !== before;
}

const envHealth = new EnvDoctor();
function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(EXAMPLE_CONFIG_PATH)) {
      fs.copyFileSync(EXAMPLE_CONFIG_PATH, CONFIG_PATH);
    }
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    config = JSON.parse(raw);
    tasks.prune(config.projects);
    void envHealth.sync(config.projects);
    let configChanged = false;
    if (typeof config.defaultArcSpace !== 'string') {
      config.defaultArcSpace = DEFAULT_MAIN_SPACE;
      configChanged = true;
    }
    if (enrichGlobalLinks()) configChanged = true;
    for (const proj of config.projects) {
      if (enrichProjectLinks(proj)) configChanged = true;
      for (const s of proj.services) {
        if (!serviceState.has(s.id)) {
          serviceState.set(s.id, {
            child: null,
            pid: null,
            status: 'stopped',
            startTime: null,
            logs: [],
            sseClients: new Set()
          });
        }
      }
    }
    if (configChanged) {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
    }
  } catch (err) {
    console.error('Failed to load projects.json:', err.message);
  }
}

loadConfig();
fs.watchFile(CONFIG_PATH, { interval: 1000 }, () => {
  loadConfig();
});

function appendLog(serviceId, text) {
  const state = serviceState.get(serviceId);
  if (!state) return;
  const lines = text.toString().split(/\r?\n/);
  for (const line of lines) {
    if (line.length === 0) continue;
    state.logs.push(line);
    if (state.logs.length > 500) {
      state.logs.shift();
    }
    for (const res of state.sseClients) {
      res.write(`data: ${JSON.stringify({ line })}\n\n`);
    }
  }
}

function probeHost(port, host) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(350);

    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });

    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });

    socket.on('error', () => {
      socket.destroy();
      resolve(false);
    });

    socket.connect(port, host);
  });
}

async function probePort(port) {
  if (await probeHost(port, '127.0.0.1')) return true;
  if (await probeHost(port, '::1')) return true;
  return false;
}

async function inspectPortProcess(port) {
  if (IS_WIN) {
    const { err, stdout } = await run(`netstat -ano | findstr LISTENING | findstr :${port}`);
    if (err || !stdout.trim()) {
      portDetails.delete(port);
      return null;
    }
    let foundPid = null;
    for (const line of stdout.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== '0' && !isNaN(pid)) {
        foundPid = pid;
        break;
      }
    }
    if (!foundPid) {
      portDetails.delete(port);
      return null;
    }

    const { err: tErr, stdout: tOut } = await run(`tasklist /FI "PID eq ${foundPid}" /FO CSV /NH`);
    if (tErr || !tOut.trim()) {
      const detail = { pid: foundPid, processName: 'node.exe', mem: '' };
      portDetails.set(port, detail);
      return detail;
    }
    const clean = tOut.trim().replace(/"/g, '');
    const fields = clean.split(',');
    const detail = {
      pid: foundPid,
      processName: fields[0] || 'node.exe',
      mem: fields[4] || ''
    };
    portDetails.set(port, detail);
    return detail;
  }

  const { err, stdout } = await run(`lsof -nP -iTCP:${port} -sTCP:LISTEN`);
  if (err || !stdout.trim()) {
    portDetails.delete(port);
    return null;
  }

  let foundPid = null;
  let processName = 'node';
  for (const line of stdout.trim().split('\n')) {
    if (line.startsWith('COMMAND')) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = parts[1];
    if (pid && pid !== '0' && !isNaN(pid)) {
      foundPid = pid;
      processName = parts[0] || 'node';
      break;
    }
  }

  if (!foundPid) {
    portDetails.delete(port);
    return null;
  }

  const { stdout: rssOut } = await run(`ps -o rss= -p ${foundPid}`);
  const rssKb = parseInt(String(rssOut).trim(), 10);
  const mem = Number.isFinite(rssKb) ? `${Math.round(rssKb / 1024)} K` : '';
  const detail = { pid: foundPid, processName, mem };
  portDetails.set(port, detail);
  return detail;
}

function checkHttpHealth(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}`, { timeout: 1000 }, (res) => {
      res.resume();
      const info = { responsive: true, status: res.statusCode };
      httpHealthState.set(port, info);
      resolve(info);
    });

    req.on('timeout', () => {
      req.destroy();
      const req6 = http.get(`http://[::1]:${port}`, { timeout: 1000 }, (res6) => {
        res6.resume();
        const info = { responsive: true, status: res6.statusCode };
        httpHealthState.set(port, info);
        resolve(info);
      });
      req6.on('timeout', () => {
        req6.destroy();
        const info = { responsive: false, status: 'TIMEOUT' };
        httpHealthState.set(port, info);
        resolve(info);
      });
      req6.on('error', (e) => {
        const info = { responsive: false, status: e.code || 'ERR' };
        httpHealthState.set(port, info);
        resolve(info);
      });
    });

    req.on('error', () => {
      const req6 = http.get(`http://[::1]:${port}`, { timeout: 1000 }, (res6) => {
        res6.resume();
        const info = { responsive: true, status: res6.statusCode };
        httpHealthState.set(port, info);
        resolve(info);
      });
      req6.on('timeout', () => {
        req6.destroy();
        const info = { responsive: false, status: 'TIMEOUT' };
        httpHealthState.set(port, info);
        resolve(info);
      });
      req6.on('error', (e) => {
        const info = { responsive: false, status: e.code || 'ERR' };
        httpHealthState.set(port, info);
        resolve(info);
      });
    });
  });
}

async function updatePortStatuses() {
  const portsToCheck = new Set();
  for (const proj of config.projects) {
    for (const s of proj.services) {
      if (s.port) portsToCheck.add(s.port);
    }
  }

  for (const p of portsToCheck) {
    const open = await probePort(p);
    const previous=portState.get(p);
    portState.set(p, open);
    if(previous!==undefined && previous!==open)events.publish({kind:'services'});
    if (open) {
      inspectPortProcess(p).catch(() => {});
      checkHttpHealth(p).catch(() => {});
    } else {
      portDetails.delete(p);
      httpHealthState.delete(p);
    }
  }
}

// Background port polling
setInterval(updatePortStatuses, 2500);
updatePortStatuses();

// Background discovery and exact refreshes share a single time slot.
const GH_STAGGER_MS = 4000;
const githubPoll = new GithubPoll();
const githubBudget = new GitHubBudget();
const openIssues = new OpenIssues({gh:ghApi, parseRepo:parseRepoSlug,
  paused:() => githubBudget.pollAt(true)>Date.now()});
const openPrCounts = new Map();
const ciStateBySlug = new Map(); // slug -> 'failing' | 'running' | 'passing'
const crBySlug = new Map(); // slug -> { state, actionable, openPrs, isPrivate, tip, limitedUntil, limitedSince, prUrl, prNumber }
/** Per open PR for the sidebar detail UI: [{ number, title, url, ci, cr }] */
const prsBySlug = new PrSnapshots(slug=>notifyRepo('prs',slug));
const rateLimitMemory = new Map(); // slug -> { until, since, isPrivate, prUrl }
let rateLimitBanner = { private: null, oss: null }; // { until, since } | null
let ghUnavailable = false;
let ghRefreshInFlight = false;
/** Cached `gh api user` login — used by the UI to scope notifications to “my” PRs. */
let githubLogin = null;
let githubLoginFetchedAt = 0;

const CR_AUTHOR = /^coderabbitai(\[bot\])?$/i;
const STATE_RANK = {
  // --- CR Autofix (removable): autofixing / delivery / leftover ---
  autofixing: 7,
  delivery: 7,
  leftover: 6,
  // --- end CR Autofix ---
  actionable: 6,
  // Active capacity limit must beat "reviewing" — otherwise a Review click
  // that gets rate-limited keeps showing the reviewing chip/banner mismatch.
  limited: 5.5,
  reviewing: 5,
  ready: 4,
  pending: 2,
  clear: 1,
  empty: 0
};

// Local git snapshot (branch / dirty / ahead / recent commits) per project.
const GIT_REFRESH_MS = 5000;
const gitStateByProject = new Map();

// Agent activity (LLM start/finish on a project/PR) + protocol handshake.
const AGENT_PROTOCOL_VERSION = 2;
const reviewOptions = new ReviewOptions(path.join(__dirname,'review-limits.json'),{protocol:AGENT_PROTOCOL_VERSION});
const AGENT_IDLE_MS = 45 * 60 * 1000;
const agentActivityByProject = new Map(); // project/chat key -> active session
const recentChats = new RecentChats(path.join(__dirname, 'recent-chats.json'));
let chatsRefreshPending = false;
let chatsRefreshAt = 0;
function refreshRecentChats() {
  if (chatsRefreshPending || Date.now() - chatsRefreshAt < 30000) return;
  chatsRefreshPending = true;
  chatsRefreshAt = Date.now();
  discoverCodexChats(config.projects).then(rows => {
    recentChats.discovered = rows;
    recentChats.discovery = { state: 'ready', updatedAt: new Date().toISOString() };
  }).catch(error => {
    recentChats.discovery = { ...recentChats.discovery, state: 'unavailable' };
    console.warn('[recent chats]', error.message);
  }).finally(() => { chatsRefreshPending = false; });
}

function readAgentInstructions() {
  try {
    return fs.readFileSync(path.join(__dirname, 'AGENT_INSTRUCTIONS.md'), 'utf8');
  } catch {
    return '';
  }
}

function protocolPayload(clientProtocol) {
  const current = AGENT_PROTOCOL_VERSION;
  const client = Number(clientProtocol);
  const stale = !Number.isFinite(client) || client < current;
  const protocolUrl = 'http://localhost:4000/api/agent-protocol';
  const payload = {
    protocol: current,
    stale,
    protocolUrl
  };
  if (stale) {
    payload.message = `Dashboard protocol is v${current}; client sent ${clientProtocol ?? 'none'}. GET ${protocolUrl}, save instructions to AGENTS.md, then retry with "protocol": ${current}.`;
  }
  return payload;
}

function resolveProjectForAgent(body = {}) {
  const { projectId, directory, repo, name } = body;
  if (projectId) {
    const byId = config.projects.find((p) => p.id === projectId);
    if (byId) return byId;
  }
  if (directory) {
    const dir = path.resolve(String(directory));
    const byDir = config.projects.find((p) => p.directory && path.resolve(p.directory) === dir);
    if (byDir) return byDir;
  }
  if (repo) {
    const slug = parseRepoSlug(normalizeRepoUrl(repo) || repo);
    if (slug) {
      const byRepo = config.projects.find((p) => {
        const s = parseRepoSlug(p.repo);
        return s && s.slug === slug.slug;
      });
      if (byRepo) return byRepo;
    }
  }
  if (name) {
    const needle = String(name).toLowerCase();
    const byName = config.projects.find((p) =>
      p.name?.toLowerCase() === needle || p.id === needle
    );
    if (byName) return byName;
  }
  return null;
}

function getAgentActivity(projectId) {
  const activity = [...agentActivityByProject.values()].filter(a => a.projectId === projectId && Date.now() - a.updatedAt <= AGENT_IDLE_MS).sort((a,b) => b.updatedAt - a.updatedAt)[0];
  if (!activity) return null;
  if (activity.phase !== 'start') return null;
  return {
    working: true,
    summary: activity.summary || null,
    pr: activity.pr || null,
    agent: activity.agent || null,
    chatLinked: activity.chatLinked,
    startedAt: new Date(activity.startedAt).toISOString(),
    updatedAt: new Date(activity.updatedAt).toISOString()
  };
}

function setAgentActivity(projectId, body, track) {
  const phase = String(body.phase || '').toLowerCase();
  if (phase !== 'start' && phase !== 'finish') {
    throw new Error('phase must be "start" or "finish"');
  }
  const now = Date.now();
  const activityKey = JSON.stringify(body.chatId ? [projectId, body.agent || 'other', body.chatId] : [projectId, 'legacy']);
  const prev = agentActivityByProject.get(activityKey);
  const chat = recentChats.record(projectId, body, now);
  const previous = chat?.previous || prev;
  const continuing = chat ? chat.continuing : prev && now-prev.updatedAt<=AGENT_IDLE_MS;
  const number = Number(body.pr ?? (continuing ? previous?.pr : null));
  const same = Number(previous?.pr)===number;
  const waiting = phase==='start' && body.chatStatus==='waiting';
  const repeated = same && (phase==='finish' ? previous.phase==='finish' :
    continuing && (previous.chatStatus==='waiting')===waiting);
  if (Number.isSafeInteger(number) && number>0 && !repeated) {
    track?.(number, phase==='finish'?'finished':waiting?'waiting':'started', chat?.row.provider || body.agent || prev?.agent);
  }
  if (phase === 'finish') {
    agentActivityByProject.delete(activityKey);
    return getAgentActivity(projectId) || { working: false };
  }
  agentActivityByProject.set(activityKey, {
    chatStatus:body.chatStatus,
    projectId,
    phase: 'start',
    chatLinked: !!body.chatId,
    summary: body.summary ? String(body.summary).slice(0, 200) : (prev?.summary || null),
    pr: body.pr != null ? (Number(body.pr) || String(body.pr)) : (prev?.pr || null),
    agent: body.agent ? String(body.agent).slice(0, 80) : (prev?.agent || null),
    startedAt: prev?.phase === 'start' ? prev.startedAt : now,
    updatedAt: now,
    protocol: Number(body.protocol) || AGENT_PROTOCOL_VERSION
  });
  return getAgentActivity(projectId);
}

setInterval(() => {
  const now = Date.now();
  for (const [id, activity] of agentActivityByProject) {
    if (activity.phase === 'start' && now - activity.updatedAt > AGENT_IDLE_MS) {
      agentActivityByProject.delete(id);
      events.publish({kind:'agent',projectId:activity.projectId});
    }
  }
}, 60000);

function parseRepoSlug(repoUrl) {
  const match = /github\.com\/([^/]+)\/([^/#?]+)/i.exec(String(repoUrl || ''));
  if (!match) return null;
  const owner = match[1];
  const name = match[2].replace(/\.git$/, '');
  // Guard against anything odd in projects.json reaching the GraphQL document.
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) return null;
  return { owner, name, slug: `${owner}/${name}` };
}

function isCrAuthor(login) {
  return CR_AUTHOR.test(String(login || ''));
}

/** CR sometimes finishes with 0 findings only in the evergreen summarize comment
 *  (no Pull Request Review, no reviewThreads). Treat that as clear. */
function crFinishedClearFromText(body) {
  const text = String(body || '');
  if (/No actionable comments were generated in the recent review/i.test(text)) return true;
  const m = text.match(/Actionable comments posted:\s*(\d+)/i);
  return !!(m && parseInt(m[1], 10) === 0);
}

function isRateLimitSignal(text) {
  const body = String(text || '');
  // Do NOT treat CodeRabbit's success footer
  // "…up to N included reviews per hour; 0 remain after this review" as a block —
  // that is quota accounting after a completed review, not an active rate limit.
  return /rate\s*limit/i.test(body)
    || /review\s+limit\s+reached/i.test(body)
    || /next\s+included\s+review\s+available/i.test(body)
    || /(?:no|out\s+of)\s+free\s+(?:OSS\s+)?reviews?/i.test(body)
    || /free\s+(?:OSS\s+)?reviews?\s+for\s+now/i.test(body)
    || /(?:available|ready|resets?|try\s+again)\s+in\s+\d+\s*(?:minutes?|mins?|hours?|hrs?)/i.test(body)
    // "0 reviews remaining" (blocked) — not "0 remain after this review" (success footer).
    || /(?:^|[^\d])0\s+reviews?\s+remaining\b/i.test(body);
}

/**
 * A rate-limit signal is obsolete once CodeRabbit successfully reviews after it
 * (actionable threads, "Actionable comments posted", "✅ Action performed", etc.).
 * Without this, a stale "Review rate limited" reply keeps fallback+1h and hides Autofix.
 */
function crActivityClearsRateLimit({ comments = [], reviews = [], threads = [], afterMs }) {
  const after = Number(afterMs);
  if (!Number.isFinite(after)) return false;

  for (const t of threads) {
    if (t.isResolved) continue;
    const c0 = t.comments?.nodes?.[0];
    if (!isCrAuthor(c0?.author?.login)) continue;
    const at = new Date(c0.createdAt || c0.created_at || 0).getTime();
    if (Number.isFinite(at) && at > after) return true;
  }

  for (const x of [...comments, ...reviews]) {
    if (!isCrAuthor(x.author?.login)) continue;
    const at = new Date(
      x.submittedAt || x.submitted_at || x.createdAt || x.created_at || 0
    ).getTime();
    if (!Number.isFinite(at) || at <= after) continue;
    const body = String(x.body || '');
    // Ignore later rate-limit replies; they reinforce the block.
    if (isRateLimitSignal(body) && !/Actionable comments posted/i.test(body)) continue;
    if (
      /Actionable comments posted/i.test(body)
      || /No actionable comments were generated/i.test(body)
      || crFinishedClearFromText(body)
      || /Action performed/i.test(body)
      || (/✅/.test(body) && /action/i.test(body))
    ) {
      return true;
    }
  }
  return false;
}

/** Prefer explicit relative countdowns over clock times over +1h fallback. */
function pickBestRateWindow(candidates) {
  const rank = { relative: 3, clock: 2, hourly: 1, fallback: 0 };
  // An expired countdown must not outrank a newer still-active signal (e.g. a
  // retry rejected with "Review rate limited" and no refreshed countdown).
  // A countdown (re)started at/after a vague signal supersedes it.
  const relativeSince = candidates
    .filter((w) => w?.quality === 'relative')
    .map((w) => new Date(w.since).getTime());
  candidates = candidates.filter((w) => {
    if (!w || (w.quality !== 'fallback' && w.quality !== 'hourly')) return true;
    const s = new Date(w.since).getTime();
    return !relativeSince.some((r) => r >= s - 30000);
  });
  const now = Date.now();
  const active = candidates.filter((w) => w?.until && new Date(w.until).getTime() > now);
  if (active.length) candidates = active;
  let best = null;
  for (const w of candidates) {
    if (!w?.until) continue;
    if (!best) {
      best = w;
      continue;
    }
    const ra = rank[w.quality] ?? 0;
    const rb = rank[best.quality] ?? 0;
    if (ra > rb) {
      best = w;
      continue;
    }
    if (ra === rb && new Date(w.until).getTime() < new Date(best.until).getTime()) {
      // Same quality: earlier unlock is usually the fresher countdown.
      best = w;
    }
  }
  return best;
}

const RELATIVE_COUNTDOWN_RES = [
  /(?:available|ready|resets?|try\s+again)\s+in\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)/i,
  /\bin\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\b/i
];

function matchRelativeCountdown(body) {
  for (const re of RELATIVE_COUNTDOWN_RES) {
    const m = String(body || '').match(re);
    if (m) return m;
  }
  return null;
}

/**
 * When a relative countdown ("available in 19 minutes") started counting.
 * CodeRabbit sometimes edits the limit comment without touching the countdown
 * (anchor stays put) and sometimes rewrites it after a rejected retry (anchor
 * moves to that edit). Remember the anchor per comment + countdown text; for
 * a countdown we haven't seen before, use the edit time (later = never early).
 */
const countdownAnchors = new Map(); // `${login}|${createdAt}` -> { text, anchor }

function relativeCountdownAnchor(c, countdownText) {
  const created = c.createdAt || c.created_at;
  const updated = c.updatedAt || c.updated_at || created;
  const login = String(c.author?.login || c.user?.login || '').replace(/\[bot\]$/i, '').toLowerCase();
  const key = `${login}|${created}`;
  const prev = countdownAnchors.get(key);
  if (prev && prev.text === countdownText) return prev.anchor;
  countdownAnchors.set(key, { text: countdownText, anchor: updated });
  if (countdownAnchors.size > 500) countdownAnchors.delete(countdownAnchors.keys().next().value);
  return updated;
}

function parseRateLimitWindow(text, at, opts = {}) {
  const body = String(text || '');
  if (!isRateLimitSignal(body)) return null;
  const touch = at ? new Date(at) : new Date();
  if (Number.isNaN(touch.getTime())) return null;
  // Relative "in N minutes" counts from opts.relativeAnchor (see relativeCountdownAnchor).
  const anchor = opts.relativeAnchor ? new Date(opts.relativeAnchor) : touch;
  const sinceRel = Number.isNaN(anchor.getTime()) ? touch : anchor;

  // Prefer "available in 49 minutes" (CodeRabbit summarize edit) over a bare "in N …".
  const availableIn = matchRelativeCountdown(body);
  if (availableIn) {
    const n = parseInt(availableIn[1], 10);
    const unit = availableIn[2].toLowerCase();
    const ms = /hour|hr/.test(unit) ? n * 3600000 : n * 60000;
    return {
      quality: 'relative',
      since: sinceRel.toISOString(),
      until: new Date(sinceRel.getTime() + ms).toISOString()
    };
  }

  const untilAt = body.match(/(?:until|again\s+at|available\s+at|after)\s+(\d{1,2}:\d{2}\s*(?:AM|PM)?)/i);
  if (untilAt) {
    const until = parseLooseTimeOnDay(untilAt[1], touch);
    if (until) {
      // A clock reset can be minutes away. Use the actual notice as evidence
      // of a rejected request, even for a partially elapsed quota window.
      return {
        quality: 'clock',
        since: touch.toISOString(),
        until: until.toISOString()
      };
    }
  }

  // "up to 1 included review per hour; 0 remain" — only when not the success
  // footer ("0 remain after this review"), which is quota accounting.
  const perHour = body.match(
    /up\s+to\s+(\d+)\s+included\s+reviews?\s+per\s+hour[^;]*;\s*0\s+remain(?!\s+after\s+this\s+review)/i
  );
  if (perHour) {
    const n = Math.max(1, parseInt(perHour[1], 10) || 1);
    return {
      quality: 'hourly',
      since: touch.toISOString(),
      until: new Date(touch.getTime() + n * 3600000).toISOString()
    };
  }

  // Last resort: rolling ~1h window from this signal (often a short "rate limited" reply).
  return {
    quality: 'fallback',
    since: touch.toISOString(),
    until: new Date(touch.getTime() + 3600000).toISOString()
  };
}

function collectRateLimitWindows({ comments = [], reviews = [] }) {
  const candidates = [];
  for (const c of comments) {
    const created = c.createdAt || c.created_at;
    const updated = c.updatedAt || c.updated_at || created;
    if (!isRateLimitSignal(c.body)) continue;
    const countdown = matchRelativeCountdown(c.body);
    const relativeAnchor = countdown ? relativeCountdownAnchor(c, countdown[0]) : created;
    const w = parseRateLimitWindow(c.body, updated, { relativeAnchor });
    if (w) candidates.push(w);
  }
  for (const r of reviews) {
    const at = r.submittedAt || r.submitted_at;
    const w = parseRateLimitWindow(r.body, at, { relativeAnchor: at });
    if (w) candidates.push(w);
  }
  return pickBestRateWindow(candidates);
}

function parseLooseTimeOnDay(raw, relativeTo) {
  const m = String(raw).trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  const ampm = m[3] ? m[3].toUpperCase() : null;
  if (ampm === 'PM' && hour < 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;
  const d = new Date(relativeTo);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() < relativeTo.getTime() - 60000) d.setDate(d.getDate() + 1);
  return d;
}

/** Pending CodeRabbit commit status set before CodeRabbit's latest review landed. */
function isStaleCrPendingStatus(s, lastCrReviewAt) {
  if (!isCrAppLabel(s.context)) return false;
  const state = String(s.state || '').toLowerCase();
  if (state !== 'pending' && state !== 'expected') return false;
  const setAt = new Date(s.updated_at || s.updatedAt || s.created_at || s.createdAt || 0).getTime();
  return !!(lastCrReviewAt && setAt && lastCrReviewAt > setAt);
}

/**
 * Live "Review in progress" signal matching the GitHub Checks UI.
 * Prefer commit status context ("CodeRabbit" / pending) over bare queued suites
 * (those can linger after the review finishes).
 */
function crLiveReviewing({
  suites = [],
  checkRuns = [],
  statuses = [],
  comments = [],
  reviews = []
} = {}) {
  const now = Date.now();
  const lastCrReviewAt = Math.max(0, ...reviews
    .filter((r) => isCrAuthor(r.author?.login || r.user?.login))
    .map((r) => new Date(r.submittedAt || r.submitted_at || 0).getTime() || 0));

  let crStatusCompleted = false;
  for (const s of statuses) {
    const ctx = s.context || '';
    if (!isCrAppLabel(ctx)) continue;
    const state = String(s.state || '').toLowerCase();
    const desc = String(s.description || '');
    // Terminal CodeRabbit statuses (completed, skipped, failed, …) — never
    // “reviewing”, even if a queued check-suite shell is still hanging around.
    if (state === 'success' || state === 'failure' || state === 'error') {
      crStatusCompleted = true;
      continue;
    }
    // CodeRabbit sometimes never flips its status off "Review in progress" after posting.
    if (isStaleCrPendingStatus(s, lastCrReviewAt)) {
      crStatusCompleted = true;
      continue;
    }
    if (state === 'pending' || state === 'expected') {
      // Pending with an explicit skip/complete message is still odd; prefer text.
      if (/skipped|manual review required|completed|finished/i.test(desc)) {
        crStatusCompleted = true;
        continue;
      }
      return true;
    }
    if (/review in progress|waiting for status|generating review/i.test(desc)) return true;
  }

  for (const run of checkRuns) {
    const label = `${run.app?.slug || ''} ${run.app?.name || ''} ${run.name || ''} ${run.title || ''} ${run.output?.title || ''}`;
    if (!isCrAppLabel(label) && !/review in progress/i.test(label)) continue;
    const st = String(run.status || '').toUpperCase();
    if (st === 'IN_PROGRESS' || st === 'QUEUED' || st === 'WAITING' || st === 'PENDING' || st === 'REQUESTED') {
      return true;
    }
    if (/review in progress|waiting for status/i.test(label)) return true;
  }

  for (const suite of suites) {
    const app = suite.app?.slug || suite.app?.name || '';
    if (!isCrAppLabel(app)) continue;
    const st = String(suite.status || '').toUpperCase().replace(/-/g, '_');
    if (st === 'IN_PROGRESS') return true;

    // QUEUED alone is weak (shells linger). Use it only while fresh and when
    // CodeRabbit has not already posted a completed status context.
    if (!crStatusCompleted && !suite.conclusion && (st === 'QUEUED' || st === 'REQUESTED' || st === 'WAITING' || st === 'PENDING')) {
      const updated = new Date(
        suite.updated_at || suite.updatedAt || suite.created_at || suite.createdAt || 0
      ).getTime();
      if (updated && now - updated < 45 * 60 * 1000) return true;
    }

    for (const run of suite.checkRuns?.nodes || suite.check_runs || []) {
      const rst = String(run.status || '').toUpperCase();
      const title = `${run.name || ''} ${run.title || ''}`;
      if (rst === 'IN_PROGRESS' || rst === 'QUEUED' || rst === 'WAITING' || rst === 'PENDING') return true;
      if (/review in progress|waiting for status/i.test(title)) return true;
    }
  }

  // Explicit in-progress issue comments (ignore evergreen summarize widgets).
  for (const c of comments) {
    const body = c.body || '';
    if (!/review in progress by coderabbit/i.test(body)) continue;
    if (/summarize by coderabbit\.ai/i.test(body)) continue;
    const at = new Date(c.updatedAt || c.updated_at || c.createdAt || c.created_at || 0).getTime();
    const reviewAfter = reviews.some((r) => {
      const submitted = new Date(r.submittedAt || r.submitted_at || 0).getTime();
      return submitted >= at - 2000;
    });
    if (!reviewAfter) return true;
  }

  return false;
}

/** CR reply to a command that did not run ("Action not completed", rate-limited). */
function isRejectedCrCommand(body) {
  const b = String(body || '');
  return /Action not completed/i.test(b) || isRateLimitSignal(b);
}

function reviewingCrResult(prUrl, prNumber, isPrivate) {
  return {
    state: 'reviewing',
    actionable: 0,
    tip: 'CodeRabbit review in progress',
    detail: 'Results will land on the PR shortly',
    limitedUntil: null,
    limitedSince: null,
    isPrivate,
    prUrl,
    prNumber
  };
}

function classifyPullRequestCr(pr, isPrivate) {
  const threads = pr.reviewThreads?.nodes || [];
  let actionable = 0;
  for (const t of threads) {
    if (t.isResolved) continue;
    const author = t.comments?.nodes?.[0]?.author?.login;
    if (isCrAuthor(author)) actionable++;
  }

  const reviews = (pr.reviews?.nodes || []).filter((r) => isCrAuthor(r.author?.login));
  // The rate-limit notice is usually CR's first comment (edited in place), so
  // include earlyComments — it can fall out of comments(last: N) on busy PRs.
  const seenComment = new Set();
  const comments = [...(pr.earlyComments?.nodes || []), ...(pr.comments?.nodes || [])]
    .filter((c) => isCrAuthor(c.author?.login))
    .filter((c) => {
      const k = `${c.author?.login}|${c.createdAt}`;
      if (seenComment.has(k)) return false;
      seenComment.add(k);
      return true;
    })
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  // reviews(last: N) / comments(last: N) return chronological order; take newest.
  const newestReview = reviews.length ? reviews[reviews.length - 1] : null;
  const newestComment = comments.length ? comments[comments.length - 1] : null;

  const commit = pr.commits?.nodes?.[0]?.commit;
  const checkSuites = commit?.checkSuites?.nodes || [];
  const statuses = commit?.status?.contexts || [];

  // Rate limit: check runs + CR comments/reviews (prefer explicit countdowns).
  let rateWindow = collectRateLimitWindows({ comments, reviews });
  for (const suite of checkSuites) {
    for (const run of suite.checkRuns?.nodes || []) {
      const label = `${run.name || ''} ${run.title || ''}`;
      if (/rate\s*limit/i.test(label)) {
        rateWindow = pickBestRateWindow([
          rateWindow,
          parseRateLimitWindow(label, new Date().toISOString())
            || {
              quality: 'fallback',
              since: new Date(Date.now() - 3600000).toISOString(),
              until: new Date(Date.now() + 900000).toISOString()
            }
        ].filter(Boolean));
      }
    }
  }

  const now = Date.now();
  if (rateWindow) {
    const untilMs = new Date(rateWindow.until).getTime();
    if (untilMs > now) {
      const limitSinceMs = new Date(rateWindow.since).getTime();
      const cleared = crActivityClearsRateLimit({
        comments,
        reviews,
        threads,
        afterMs: limitSinceMs
      });
      if (!cleared) {
        return {
          state: 'limited',
          actionable: 0,
          tip: 'Review rate-limited',
          detail: `Capacity returns at ${formatClock(rateWindow.until)}`,
          limitedUntil: rateWindow.until,
          limitedSince: rateWindow.since,
          limitQuality: rateWindow.quality || 'fallback',
          isPrivate,
          prUrl: pr.url,
          prNumber: pr.number
        };
      }
      // Successful review after the limit signal — fall through to actionable/clear.
    }
  }

  // Live check/status beats stale clear/actionable from an earlier review cycle.
  if (crLiveReviewing({ suites: checkSuites, statuses, comments, reviews })) {
    return reviewingCrResult(pr.url, pr.number, isPrivate);
  }

  if (actionable > 0) {
    return {
      state: 'actionable',
      actionable,
      tip: `${actionable} actionable comment${actionable > 1 ? 's' : ''}`,
      detail: 'CodeRabbit left feedback to address',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl: pr.url,
      prNumber: pr.number
    };
  }

  // Finished cleanly with no formal review / threads (summarize widget only).
  if (
    [...comments, ...reviews].some((x) => crFinishedClearFromText(x.body))
  ) {
    return {
      state: 'clear',
      actionable: 0,
      tip: 'Good to go',
      detail: 'No unresolved CodeRabbit comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl: pr.url,
      prNumber: pr.number
    };
  }

  // Soft in-progress from recent invocation without a finished review yet.
  const crThreadCount = threads.filter((t) =>
    isCrAuthor(t.comments?.nodes?.[0]?.author?.login)
  ).length;
  const threadsSettled = crThreadCount > 0 && actionable === 0;

  let reviewing = false;
  if (!threadsSettled) {
    const recentCr = newestComment || newestReview;
    if (recentCr) {
      const body = newestComment?.body || newestReview?.body || '';
      const at = new Date(
        newestComment?.updatedAt || newestComment?.createdAt || newestReview?.submittedAt || 0
      ).getTime();
      const age = now - at;
      const finished = /Actionable comments posted/i.test(newestReview?.body || '')
        || /Review finished/i.test(body)
        || /No actionable comments were generated in the recent review/i.test(body);
      const reviewAfter = newestReview && new Date(newestReview.submittedAt).getTime() >= at - 2000;
      if (
        !finished
        && !reviewAfter
        && age < 45 * 60 * 1000
        && /review command invocation|review_stack_entry_start|generating review|on it/i.test(body)
        && !/summarize by coderabbit\.ai/i.test(body)
        && !isRejectedCrCommand(body)
      ) {
        reviewing = true;
      }
    }
  }

  if (reviewing) {
    return reviewingCrResult(pr.url, pr.number, isPrivate);
  }

  // reviews(last: N) can be all human replies after a busy thread — still treat
  // resolved CR reviewThreads as "clear" even when no CR review is in that window.
  if (newestReview || reviews.length || crThreadCount > 0) {
    return {
      state: 'clear',
      actionable: 0,
      tip: 'Good to go',
      detail: 'No unresolved CodeRabbit comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl: pr.url,
      prNumber: pr.number
    };
  }

  return {
    state: 'pending',
    actionable: 0,
    tip: 'Waiting on CodeRabbit',
    detail: 'Review hasn’t started yet',
    limitedUntil: null,
    limitedSince: null,
    isPrivate,
    prUrl: pr.url,
    prNumber: pr.number
  };
}

function formatClock(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return iso;
  }
}

function thinCrForPr(cr) {
  if (!cr) return { state: 'pending', actionable: 0 };
  return {
    state: cr.state || 'pending',
    actionable: Number(cr.actionable) || 0,
    tip: cr.tip || null,
    detail: cr.detail || null,
    limitedUntil: cr.limitedUntil || null,
    limitedSince: cr.limitedSince || null,
    limitQuality: cr.limitQuality || null,
    prUrl: cr.prUrl || null,
    prNumber: cr.prNumber || null,
    fill: cr.fill ?? null,
    autofix: cr.autofix || null,
    taskUrl: cr.taskUrl || null,
    freshAfterReview: !!cr.freshAfterReview,
    newCount: Number.isFinite(Number(cr.newCount)) ? Number(cr.newCount) : null,
    leftoverCount: Number.isFinite(Number(cr.leftoverCount)) ? Number(cr.leftoverCount) : null
  };
}

/** `${slug}#${n}` -> { state: mergeStateStatus, reviewDecision, headSha } from GraphQL. */
const mergeInfoByPr = new Map();
/** slug -> viewerDefaultMergeMethod (MERGE | SQUASH | REBASE). */
const mergeMethodBySlug = new Map();

/** GitHub says it can merge right now (approved, checks green, no conflicts) for this head. */
function isPrMergeable(slug, p) {
  const info = mergeInfoByPr.get(`${slug}#${p.number}`);
  if (!info || info.state !== 'CLEAN') return false;
  if (p.draft ?? p.isDraft) return false;
  const headSha = p.head?.sha || p.headRefOid || null;
  return !headSha || !info.headSha || headSha === info.headSha;
}

/**
 * Why GitHub won't merge this PR yet, when a human has to act:
 * review | changes | behind | conflicts | blocked. Null when clean, unknown, or stale.
 */
function prMergeBlock(slug, p) {
  const info = mergeInfoByPr.get(`${slug}#${p.number}`);
  if (!info || !info.state) return null;
  if (p.draft ?? p.isDraft) return null;
  const headSha = p.head?.sha || p.headRefOid || null;
  if (headSha && info.headSha && headSha !== info.headSha) return null;
  if (info.state === 'DIRTY') return 'conflicts';
  if (info.state === 'BEHIND') return 'behind';
  if (info.state !== 'BLOCKED') return null;
  if (info.reviewDecision === 'CHANGES_REQUESTED') return 'changes';
  if (info.reviewDecision === 'REVIEW_REQUIRED') return 'review';
  return 'blocked';
}

function buildPrsList(pulls, { ciByNumber, crByNumber, slug } = {}) {
  return (pulls || []).slice(0, 10).map((p) => {
    const n = p.number;
    const cr = crByNumber?.get?.(n) || null;
    const user = p.user || p.author || null;
    const login = user?.login || user?.name || null;
    return {
      number: n,
      baseSha:p.base?.sha||p.baseRefOid||null,
      headSha: p.head?.sha || p.headRefOid || null,
      title: p.title || `PR #${n}`,
      url: p.html_url || p.url || null,
      draft: !!(p.draft ?? p.isDraft),
      mergeable: slug ? isPrMergeable(slug, p) : false,
      mergeBlock: slug ? prMergeBlock(slug, p) : null,
      ci: ciByNumber?.get?.(n) ?? null,
      cr: thinCrForPr(cr),
      author: login
        ? {
            login,
            avatarUrl: user.avatar_url || user.avatarUrl
              || `https://github.com/${login}.png?size=64`
          }
        : null
    };
  });
}

function mergeCrStates(perPr, openCount, isPrivate, slug) {
  if (!openCount) {
    rateLimitMemory.delete(slug);
    return {
      state: 'empty',
      actionable: 0,
      openPrs: 0,
      isPrivate,
      tip: null,
      detail: null,
      limitedUntil: null,
      limitedSince: null,
      prUrl: null,
      prNumber: null,
      fill: null
    };
  }

  let best = null;
  let actionableTotal = 0;
  for (const s of perPr) {
    actionableTotal += s.actionable || 0;
    if (!best || STATE_RANK[s.state] > STATE_RANK[best.state]) best = s;
    if (s.state === 'limited' && s.limitedUntil) {
      rateLimitMemory.set(slug, {
        until: s.limitedUntil,
        since: s.limitedSince,
        quality: s.limitQuality || 'fallback',
        isPrivate,
        prUrl: s.prUrl
      });
    }
  }

  // Capacity memory: keep showing limited while the window is open; nudge ready after.
  const mem = rateLimitMemory.get(slug);
  if (mem && best && best.state !== 'limited') {
    const untilMs = new Date(mem.until).getTime();
    if (
      untilMs > Date.now()
      && (best.state === 'reviewing' || best.state === 'pending' || best.state === 'ready' || best.state === 'empty')
    ) {
      best = {
        state: 'limited',
        actionable: 0,
        tip: 'Review rate-limited',
        detail: `Capacity returns at ${formatClock(mem.until)}`,
        limitedUntil: mem.until,
        limitedSince: mem.since,
        limitQuality: mem.quality || 'fallback',
        isPrivate,
        prUrl: mem.prUrl || best.prUrl,
        prNumber: best.prNumber
      };
    } else if (
      untilMs <= Date.now()
      && best.state !== 'actionable'
      && best.state !== 'reviewing'
      && best.state !== 'clear'
      && best.state !== 'leftover'
      && best.state !== 'delivery'
      && best.state !== 'autofixing'
    ) {
      best = {
        state: 'ready',
        actionable: 0,
        tip: 'Capacity restored',
        detail: 'Trigger a CodeRabbit review on the PR',
        limitedUntil: mem.until,
        limitedSince: mem.since,
        isPrivate,
        prUrl: mem.prUrl || best.prUrl,
        prNumber: best.prNumber
      };
    }
  }
  if (best?.state === 'clear' || best?.state === 'actionable' || best?.state === 'leftover') {
    rateLimitMemory.delete(slug);
  }
  if (best?.state === 'reviewing' || best?.state === 'autofixing') {
    const openMem = rateLimitMemory.get(slug);
    if (!openMem || new Date(openMem.until).getTime() <= Date.now()) {
      rateLimitMemory.delete(slug);
    }
  }

  if (!best) {
    best = {
      state: 'pending',
      actionable: 0,
      tip: 'Waiting on CodeRabbit',
      detail: 'Review hasn’t started yet',
      isPrivate,
      prUrl: null,
      prNumber: null
    };
  }

  let fill = null;
  if (best.state === 'limited' && best.limitedUntil && best.limitedSince) {
    const a = new Date(best.limitedSince).getTime();
    const b = new Date(best.limitedUntil).getTime();
    fill = Math.max(0, Math.min(1, (Date.now() - a) / Math.max(1, b - a)));
  }

  return {
    state: best.state,
    actionable: (best.state === 'autofixing' || best.state === 'reviewing') ? 0 : actionableTotal,
    openPrs: openCount,
    isPrivate,
    tip: best.tip,
    detail: best.detail,
    limitedUntil: best.limitedUntil || null,
    limitedSince: best.limitedSince || null,
    limitQuality: best.limitQuality || null,
    prUrl: best.prUrl || null,
    prNumber: best.prNumber || null,
    fill,
    // --- CR Autofix (removable) ---
    autofix: best.autofix || null,
    taskUrl: best.taskUrl || null,
    freshAfterReview: !!best.freshAfterReview,
    newCount: Number.isFinite(Number(best.newCount)) ? Number(best.newCount) : null,
    leftoverCount: Number.isFinite(Number(best.leftoverCount)) ? Number(best.leftoverCount) : null
    // --- end CR Autofix ---
  };
}

function rebuildRateLimitBanner() {
  let privateWin = null;
  let ossWin = null;
  const rank = { relative: 3, clock: 2, hourly: 1, fallback: 0 };
  const consider = (bucket, next) => {
    if (!next?.until) return;
    const untilMs = new Date(next.until).getTime();
    if (untilMs <= Date.now()) return;
    const cur = bucket === 'private' ? privateWin : ossWin;
    if (!cur) {
      if (bucket === 'private') privateWin = next;
      else ossWin = next;
      return;
    }
    const rc = rank[cur.quality] ?? 0;
    const rn = rank[next.quality] ?? 0;
    // Prefer explicit countdowns over +1h guesses; same quality → later unlock.
    let take = false;
    if (rn > rc) take = true;
    else if (rn === rc && untilMs > new Date(cur.until).getTime()) take = true;
    if (take) {
      if (bucket === 'private') privateWin = next;
      else ossWin = next;
    }
  };

  for (const [, mem] of rateLimitMemory) {
    consider(mem.isPrivate ? 'private' : 'oss', {
      until: mem.until,
      since: mem.since,
      quality: mem.quality || 'fallback'
    });
  }
  for (const [, cr] of crBySlug) {
    if (cr.state !== 'limited' || !cr.limitedUntil) continue;
    consider(cr.isPrivate ? 'private' : 'oss', {
      until: cr.limitedUntil,
      since: cr.limitedSince,
      quality: cr.limitQuality || 'fallback'
    });
  }
  rateLimitBanner = { private: privateWin, oss: ossWin };
}

function gitExec(dir, args) {
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: dir,
      timeout: 4000,
      env: buildChildEnv(),
      maxBuffer: 512 * 1024
    }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(String(stdout || '').trim());
    });
  });
}

async function refreshGitStateForProject(proj) {
  const dir = proj.directory;
  if (!dir || !fs.existsSync(path.join(dir, '.git'))) {
    gitStateByProject.delete(proj.id);
    return;
  }

  const [branch, porcelain, aheadBehind, log] = await Promise.all([
    gitExec(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitExec(dir, ['status', '--porcelain']),
    gitExec(dir, ['rev-list', '--left-right', '--count', '@{u}...HEAD']),
    gitExec(dir, ['log', '-3', '--format=%cr\t%s'])
  ]);

  if (!branch) {
    gitStateByProject.delete(proj.id);
    return;
  }

  const dirty = porcelain ? porcelain.split('\n').filter(Boolean).length : 0;
  let behind = 0;
  let ahead = 0;
  if (aheadBehind) {
    const parts = aheadBehind.split(/\s+/);
    behind = parseInt(parts[0], 10) || 0;
    ahead = parseInt(parts[1], 10) || 0;
  }

  const commits = [];
  if (log) {
    for (const line of log.split('\n')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab === -1) {
        commits.push({ age: '', subject: line });
      } else {
        commits.push({ age: line.slice(0, tab), subject: line.slice(tab + 1) });
      }
    }
  }

  gitStateByProject.set(proj.id, {
    branch,
    dirty,
    ahead,
    behind,
    lastCommitAge: commits[0] ? commits[0].age : null,
    commits
  });
}

async function refreshGitStates() {
  const projects = config.projects || [];
  await Promise.all(projects.map((proj) => refreshGitStateForProject(proj)));
}

async function ghApi(args) {
  const graph=args[1]==='graphql';
  if (githubBudget.until(graph)>Date.now()) return {ok:false,rateLimited:true,data:null};
  return new Promise((resolve) => {
    execFile('gh', [...args, '--include'], {
      timeout: 30000,
      env: buildChildEnv(),
      maxBuffer: 4 * 1024 * 1024
    }, (err, stdout, stderr) => {
      const {body:raw,headers,status} = splitResponse(String(stdout || ''));
      const done = result => {
        if (graph && !result.rateLimited && ([401,403,404].includes(status) ||
            (err && /bad credentials|not logged in|gh auth login|HTTP (401|403|404)\b/i.test(String(stderr))))) {
          result.accessDenied = true;
        }
        githubBudget.observe(graph,headers,result);
        resolve(result);
      };
      // gh can emit only a diagnostic, without a JSON response body.
      if (err && /rate limit|HTTP 429/i.test(String(stderr || ''))) {
        done({ok:false,rateLimited:true,data:null});
        return;
      }
      if (!raw) {
        if (err?.code === 'ENOENT') ghUnavailable = true;
        done({ ok: false, err, stderr: String(stderr || ''), data: null });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        const errors = parsed.errors || [];
        const rateLimited = errors.some((e) =>
          e.type === 'RATE_LIMITED'
          || e.type === 'RATE_LIMIT'
          || /rate limit/i.test(e.message || '')
          || /rate limit/i.test(parsed.message || '')
        ) || /rate limit/i.test(parsed.message || '');
        if (rateLimited) {
          done({ ok: false, rateLimited: true, data: parsed.data || null, errors });
          return;
        }
        if (err && parsed.data === undefined && parsed.message) {
          done({ ok: false, err, data: null, message: parsed.message });
          return;
        }
        done({ ok: true, data: parsed.data !== undefined ? parsed.data : parsed, errors, err });
      } catch (e) {
        done({ ok: false, err: e, stderr: raw.slice(0, 200) });
      }
    });
  });
}

/** REST comments/reviews → active `limited` CR state, or null. */
function restRateLimitedCr({ pull, crComments, crReviews, isPrivate }) {
  const rateWindow = collectRateLimitWindows({ comments: crComments, reviews: crReviews });
  if (rateWindow && new Date(rateWindow.until).getTime() > Date.now()) {
    const limitSinceMs = new Date(rateWindow.since).getTime();
    const normComments = crComments.map((c) => ({
      ...c,
      author: { login: c.user?.login },
      createdAt: c.created_at || c.createdAt
    }));
    const normReviews = crReviews.map((r) => ({
      ...r,
      author: { login: r.user?.login },
      submittedAt: r.submitted_at || r.submittedAt
    }));
    const cleared = crActivityClearsRateLimit({
      comments: normComments,
      reviews: normReviews,
      threads: [],
      afterMs: limitSinceMs
    });
    if (!cleared) {
      return {
        state: 'limited',
        actionable: 0,
        tip: 'Review rate-limited',
        detail: `Capacity returns at ${formatClock(rateWindow.until)}`,
        limitedUntil: rateWindow.until,
        limitedSince: rateWindow.since,
        limitQuality: rateWindow.quality || 'fallback',
        isPrivate,
        prUrl: pull.html_url,
        prNumber: pull.number
      };
    }
  }
  return null;
}

function classifyCrFromRest({ pull, comments, reviews, reviewComments, suites, statuses, isPrivate }) {
  const prUrl = pull.html_url;
  const prNumber = pull.number;
  const crComments = (comments || []).filter((c) => isCrAuthor(c.user?.login));
  const crReviews = (reviews || []).filter((r) => isCrAuthor(r.user?.login));
  const now = Date.now();

  const limited = restRateLimitedCr({ pull, crComments, crReviews, isPrivate });
  if (limited) return limited;

  // Live check/status beats stale clear from an earlier review cycle.
  if (crLiveReviewing({
    suites: suites || [],
    statuses: statuses || [],
    comments: crComments,
    reviews: crReviews
  })) {
    return reviewingCrResult(prUrl, prNumber, isPrivate);
  }

  const newestReview = crReviews.length ? crReviews[crReviews.length - 1] : null;
  const newestComment = crComments.length ? crComments[crComments.length - 1] : null;

  // "Actionable comments posted: N" is a point-in-time review summary — it stays
  // N even after threads are resolved. Only trust an explicit 0; live counts
  // come from GraphQL reviewThreads.
  let postedCount = null;
  for (const r of [...crReviews].reverse()) {
    const m = r.body?.match(/Actionable comments posted:\s*(\d+)/i);
    if (m) {
      postedCount = parseInt(m[1], 10) || 0;
      break;
    }
  }
  if (postedCount === 0) {
    return {
      state: 'clear',
      actionable: 0,
      tip: 'Good to go',
      detail: 'No unresolved CodeRabbit comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl,
      prNumber
    };
  }

  // Same clear signal can live only on the summarize issue comment (no review).
  if (crComments.some((c) => crFinishedClearFromText(c.body))) {
    return {
      state: 'clear',
      actionable: 0,
      tip: 'Good to go',
      detail: 'No unresolved CodeRabbit comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl,
      prNumber
    };
  }

  // Soft in-progress from recent invocation without a finished review yet.
  let reviewing = false;
  const recent = newestComment || newestReview;
  if (recent) {
    const body = recent.body || '';
    const at = new Date(recent.created_at || recent.submitted_at || 0).getTime();
    const age = now - at;
    const finished = /Actionable comments posted/i.test(newestReview?.body || '')
      || /Review finished/i.test(body)
      || /No actionable comments were generated in the recent review/i.test(body);
    if (
      !finished
      && age < 20 * 60 * 1000
      && !/summarize by coderabbit\.ai/i.test(body)
      && /review command invocation|review_stack_entry_start|generating review|on it/i.test(body)
      && !isRejectedCrCommand(body)
    ) {
      reviewing = true;
    }
    if (
      !finished
      && /review command invocation|review_stack_entry_start/i.test(body)
      && age < 20 * 60 * 1000
      && !isRejectedCrCommand(body)
    ) {
      const reviewAfter = newestReview && new Date(newestReview.submitted_at).getTime() > at;
      if (!reviewAfter && !/summarize by coderabbit\.ai/i.test(body)) reviewing = true;
    }
  }

  if (reviewing) {
    return reviewingCrResult(prUrl, prNumber, isPrivate);
  }

  // REST cannot see isResolved. If a review reported findings, stay neutral
  // until GraphQL reviewThreads confirm clear vs actionable (avoids stale badges).
  if (postedCount != null && postedCount > 0) {
    return {
      state: 'pending',
      actionable: 0,
      tip: 'Checking CodeRabbit threads',
      detail: 'Confirming unresolved comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl,
      prNumber
    };
  }

  if (newestReview || crReviews.length) {
    return {
      state: 'clear',
      actionable: 0,
      tip: 'Good to go',
      detail: 'No unresolved CodeRabbit comments',
      limitedUntil: null,
      limitedSince: null,
      isPrivate,
      prUrl,
      prNumber
    };
  }

  return {
    state: 'pending',
    actionable: 0,
    tip: 'Waiting on CodeRabbit',
    detail: 'Review hasn’t started yet',
    limitedUntil: null,
    limitedSince: null,
    isPrivate,
    prUrl,
    prNumber
  };
}

async function enrichCrViaRest(s, pulls, status) {
  const pull = pulls[0];
  const n = pull.number;
  const sha = pull.head?.sha;
  const [comments, reviews, reviewComments, suites] = await Promise.all([
    ghApi(['api', `repos/${s.owner}/${s.name}/issues/${n}/comments?per_page=40`]),
    ghApi(['api', `repos/${s.owner}/${s.name}/pulls/${n}/reviews?per_page=30`]),
    ghApi(['api', `repos/${s.owner}/${s.name}/pulls/${n}/comments?per_page=50`]),
    sha
      ? ghApi(['api', `repos/${s.owner}/${s.name}/commits/${sha}/check-suites`])
      : Promise.resolve({ ok: false, data: null })
  ]);
  if (
    comments.rateLimited
    || reviews.rateLimited
    || reviewComments.rateLimited
    || suites.rateLimited
    || status.rateLimited
  ) {
    return { rateLimited: true };
  }
  const issueComments = comments.ok ? comments.data : [];
  prPreviews.updatePreviewFromComments(s.slug, n, issueComments);
  prPreviews.updateSoakFromComments(s.slug, n, issueComments);
  let classified = classifyCrFromRest({
    pull,
    comments: issueComments,
    reviews: reviews.ok ? reviews.data : [],
    reviewComments: reviewComments.ok ? reviewComments.data : [],
    suites: suites.ok ? (suites.data?.check_suites || []) : [],
    statuses: status.ok ? (status.data?.statuses || []) : [],
    isPrivate: false
  });
  // --- CR Autofix (removable) ---
  classified = crAutofix.overlayAutofix(classified, {
    slug: s.slug,
    comments: issueComments,
    reviews: reviews.ok ? reviews.data : []
  });
  // --- end CR Autofix ---
  // Older open PRs: one issue-comments call each, enough to catch a rate limit
  // (CR's limit notice is an issue comment). Otherwise keep the last known
  // per-PR state (usually from GraphQL) instead of a blank placeholder.
  const prevPrs = new Map((prsBySlug.get(s.slug) || []).map((p) => [p.number, p]));
  const others = await Promise.all(pulls.slice(1).map(async (p, i) => {
    const previous = prevPrs.get(p.number);
    const fallback = (p.head?.sha && previous?.headSha === p.head.sha && previous.cr) || {
      state: 'pending',
      actionable: 0,
      tip: null,
      detail: null,
      limitedUntil: null,
      limitedSince: null,
      isPrivate: false
    };
    const keep = { ...fallback, prUrl: p.html_url, prNumber: p.number };
    if (i >= REST_EXTRA_PR_LIMIT) return keep;
    const res = await ghApi(['api', `repos/${s.owner}/${s.name}/issues/${p.number}/comments?per_page=40`]);
    if (!res.ok) return keep;
    prPreviews.updatePreviewFromComments(s.slug, p.number, res.data);
    prPreviews.updateSoakFromComments(s.slug, p.number, res.data);
    const crComments = res.data.filter((c) => isCrAuthor(c.user?.login));
    const limited = restRateLimitedCr({ pull: p, crComments, crReviews: [], isPrivate: false });
    if (limited) return limited;
    // A limit we showed earlier that has now lapsed or been cleared → neutral.
    if (keep.state === 'limited') {
      return { ...keep, state: 'pending', limitedUntil: null, limitedSince: null, tip: null, detail: null };
    }
    return keep;
  }));
  const perPr = [classified, ...others];
  crBySlug.set(s.slug, mergeCrStates(perPr, pulls.length, false, s.slug));
  return { ok: true, perPr };
}

function updateThreadCounts(slug, {prNumber,headSha}, leftovers, remainingNew) {
  if (prsBySlug.get(slug.slug)?.some(p=>p.number===prNumber && p.headSha!==headSha)) return;
  // Reflect immediately; the next GraphQL refresh confirms.
  const patch = (cr) => {
    if (!cr || cr.prNumber !== prNumber) return cr;
    const left = leftovers + remainingNew;
    return left > 0
      ? {
          ...cr,
          state: remainingNew ? 'actionable' : 'leftover',
          actionable: left,
          newCount: remainingNew,
          leftoverCount: leftovers,
          tip: crAutofix.formatNewLeftoverChip(remainingNew, leftovers) || `${left} actionable`,
          autofix: null,
          freshAfterReview: remainingNew > 0
        }
      : {
          ...cr,
          state: 'clear',
          actionable: 0,
          newCount: 0,
          leftoverCount: 0,
          tip: 'Good to go',
          detail: 'Leftover Autofix threads resolved',
          autofix: null,
          freshAfterReview: false
        };
  };
  crBySlug.set(slug.slug, patch(crBySlug.get(slug.slug)));
  const prs = prsBySlug.get(slug.slug);
  if (prs) prsBySlug.set(slug.slug, prs.map(p => p.number === prNumber
    ? {...p,cr:patch({...p.cr,prNumber})} : p));
}

/**
 * Merge a PR only if GitHub reports it CLEAN at call time, pinned to that head
 * commit. Uses the repo's default merge method for the gh account.
 */
async function mergePullRequest(slug, prNumber, headSha) {
  const query = `query {
    repository(owner: "${slug.owner}", name: "${slug.name}") {
      nameWithOwner viewerDefaultMergeMethod
      pullRequest(number: ${prNumber}) { number state isDraft mergeStateStatus headRefOid }
    }
  }`;
  const gq = await ghApi(['api', 'graphql', '-f', `query=${query}`]);
  if (gq.rateLimited) return { ok: false, status: 429, error: 'GitHub GraphQL is rate-limited — try again shortly' };
  const repo = gq.data?.repository;
  const pr = repo?.pullRequest;
  if (!gq.ok || gq.err || gq.errors?.length || pr?.number !== prNumber || pr.headRefOid !== headSha ||
      repo?.nameWithOwner?.toLowerCase() !== slug.slug.toLowerCase()) {
    return {ok:false,status:409,error:'PR changed or unavailable. Refresh before merging.'};
  }
  if (pr.state !== 'OPEN') return { ok: false, status: 409, error: `PR is ${String(pr.state).toLowerCase()}` };
  if (pr.isDraft !== false || pr.mergeStateStatus !== 'CLEAN') {
    mergeInfoByPr.set(`${slug.slug}#${prNumber}`, { state: pr.mergeStateStatus, headSha: pr.headRefOid });
    return { ok: false, status: 409, error: `Not mergeable right now (${String(pr.mergeStateStatus || 'unknown').toLowerCase()})` };
  }
  const method = String(repo.viewerDefaultMergeMethod || mergeMethodBySlug.get(slug.slug) || 'MERGE').toLowerCase();
  const flag = method === 'squash' ? '--squash' : method === 'rebase' ? '--rebase' : '--merge';
  const out = await new Promise((resolve) => {
    execFile('gh', [
      'pr', 'merge', String(prNumber),
      '-R', slug.slug,
      flag,
      '--match-head-commit', pr.headRefOid
    ], { timeout: 60000, env: buildChildEnv() }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
  if (out.err) {
    return { ok: false, error: (out.stderr || out.err.message || 'Merge failed').trim().split('\n').pop() };
  }
  mergeInfoByPr.delete(`${slug.slug}#${prNumber}`);
  const prs = prsBySlug.get(slug.slug);
  if (prs) prsBySlug.set(slug.slug, prs.filter((p) => p.number !== prNumber));
  if (openPrCounts.has(slug.slug)) {
    openPrCounts.set(slug.slug, Math.max(0, (openPrCounts.get(slug.slug) || 1) - 1));
  }
  return { ok: true, method, prNumber };
}

const REST_EXTRA_PR_LIMIT = 5;

async function readPrApi(args) {
  const graph = args[1] === 'graphql';
  const until = () => githubBudget.until(graph);
  const throttled = () => Object.assign(Error('GitHub rate limit'), {retryAt:new Date(until()).toISOString()});
  if (until() > Date.now()) throw throttled();
  const result = await ghApi(args);
  if (result.rateLimited) throw throttled();
  if (!result.ok || result.err || result.errors?.length) throw Error('GitHub refresh failed');
  return result;
}

async function prDetails(slug, raw, isPrivate, includeEvidence=false) {
  const pr = await completeThreads(raw, async cursor =>
    (await readGraphPr(readPrApi,slug,raw.number,cursor)).pullRequest);
  const details = verifiedDetails(pr, isCrAuthor);
  const commit = pr.commits.nodes[0].commit;
  const comments = [...pr.earlyComments.nodes, ...pr.comments.nodes];
  prPreviews.updatePreviewFromComments(slug, pr.number, comments, commit.committedDate);
  prPreviews.updateSoakFromComments(slug, pr.number, comments, commit.committedDate);
  mergeInfoByPr.set(slug+'#'+pr.number,{
    state:pr.mergeStateStatus, reviewDecision:pr.reviewDecision, headSha:pr.headRefOid
  });
  const observed = classifyPullRequestCr(pr,isPrivate);
  history.observe({slug,prNumber:pr.number,headSha:pr.headRefOid},pr,observed,
    {isCrAuthor,isRateLimitSignal,crFinishedClearFromText});
  const cr = crAutofix.overlayAutofix(observed, {
    slug, comments:pr.comments.nodes, reviews:pr.reviews.nodes, threads:pr.reviewThreads.nodes
  });
  return {...details,cr,mergeable:isPrMergeable(slug,pr),mergeBlock:prMergeBlock(slug,pr),
    changesRequested:requestedReviews(pr,isCrAuthor).length>0,
    ...(includeEvidence ? {evidence:fixEvidence(pr,isCrAuthor)} : {})};
}

function replaceCards(slug, cards) {
  prsBySlug.set(slug,cards);
  openPrCounts.set(slug,cards.length);
  ciStateBySlug.set(slug,aggregateCi(cards.map(p=>p.ci)));
  const perPr = cards.map(p=>({...p.cr,prNumber:p.number,prUrl:p.url}));
  crBySlug.set(slug,mergeCrStates(perPr,cards.length,crBySlug.get(slug)?.isPrivate,slug));
}

function registeredSlug(repo) {
  return parseRepoSlug(config.projects.find(p=>parseRepoSlug(p.repo)?.slug.toLowerCase()===repo)?.repo)?.slug || repo;
}

const prCardLookup = new PrCardLookup({
  fetchPull: async (slug,number) => (await readPrApi(['api','repos/'+slug+'/pulls/'+number])).data,
  fetchDetails: async (slug,base) => {
    const repo = await readGraphPr(readPrApi, slug, base.number);
    const pr = repo.pullRequest;
    if (pr.headRefOid !== base.headSha || pr.state !== 'OPEN') throw Error('PR changed during refresh');
    const details = await prDetails(registeredSlug(slug),pr,repo.isPrivate);
    return {...details,cr:thinCrForPr(details.cr)};
  },
  snapshot: (repo,number) => prsBySlug.get(registeredSlug(repo))?.find(p=>p.number===number),
  publish: (repo,pr) => {
    const slug = registeredSlug(repo);
    if (pr.state==='merged' || pr.state==='closed') {
      stage.closed(slug,pr.number,pr.mergedAt||pr.closedAt);
      history.record({slug,prNumber:pr.number,headSha:pr.headSha},
        {source:'github',kind:pr.state,at:pr.mergedAt || pr.closedAt});
    }
    const cards = prsBySlug.get(slug);
    if (!cards?.some(p=>p.number===pr.number)) return;
    githubPoll.observe(slug,cards,[pr]);
    replaceCards(slug,cards.map(p=>p.number===pr.number ? pr : p).filter(p=>!['closed','merged'].includes(p.state)));
  }
});

// REST is the durable path (core API). GraphQL is optional enrichment for
// CodeRabbit details — secondary GraphQL throttles were leaving cards stuck.
async function refreshOneRepoInsights(s, joined) {
  const rest = await ghApi([
    'api',
    `repos/${s.owner}/${s.name}/pulls?state=open&per_page=10`
  ]);
  const failed = limited => {
    const cards = prsBySlug.get(s.slug);
    const retryAt = limited ? new Date(githubBudget.until(false)).toISOString() : null;
    if (cards) prsBySlug.set(s.slug,cards.map(p =>
      joined.get(p.number)===p ? p :
        {...p, staleReason:limited ? 'GitHub rate limit' : 'GitHub refresh failed', retryAt}));
    return limited ? {rateLimited:true,via:'rest'} : {ok:false};
  };
  if (rest.rateLimited || !rest.ok || !Array.isArray(rest.data)) return failed(rest.rateLimited);
  const pulls = rest.data;
  openPrCounts.set(s.slug, pulls.length);

  const ciByNumber = new Map();
  let status = {ok:false,data:null};
  // REST CI for the primary (newest) open PR; GraphQL fills siblings from commit checks.
  if (pulls[0]?.head?.sha) {
    const sha = pulls[0].head.sha;
    const [st, checks] = await Promise.all([
      ghApi(['api', `repos/${s.owner}/${s.name}/commits/${sha}/status`]),
      ghApi(['api', `repos/${s.owner}/${s.name}/commits/${sha}/check-runs?per_page=50`])
    ]);
    if (st.rateLimited || checks.rateLimited) return failed(true);
    status = st;
    const one = classifyCiFromRest(st.ok ? st.data : null, checks.ok ? checks.data : null);
    if (one) ciByNumber.set(pulls[0].number, one);
  }
  const ci = aggregateCi(ciByNumber.values());
  if (ci) ciStateBySlug.set(s.slug, ci);
  else ciStateBySlug.delete(s.slug);

  if (!pulls.length) {
    rateLimitMemory.delete(s.slug);
    crBySlug.set(s.slug, mergeCrStates([], 0, false, s.slug));
    prsBySlug.set(s.slug, []);
    liveSlugs.add(s.slug);
    return { ok: true };
  }

  // Prefer REST CR classification — works while GraphQL is throttled.
  const prevCr = crBySlug.get(s.slug);
  const restCr = await enrichCrViaRest(s, pulls, status);
  if (restCr.rateLimited) return failed(true);

  const restCrByNumber = new Map((restCr.perPr || []).map((c) => [c.prNumber, c]));
  const previous = prsBySlug.get(s.slug) || [];
  const observedAt = new Date().toISOString();
  const rows = buildPrsList(pulls,{ciByNumber,crByNumber:restCrByNumber,slug:s.slug});
  const fallback = (row,reason,retryAt) => {
    const prior = previous.find(p=>p.number===row.number);
    const card = partialCard({...row,observedAt,state:'open'},prior,reason,retryAt);
    if (['limited','reviewing','autofixing','delivery'].includes(row.cr.state)) card.cr = row.cr;
    return card;
  };
  const shared = row => {
    const card=joined.get(row.number);
    return card && card.headSha===row.headSha && card.draft===row.draft ? card : null;
  };
  const publish = cards => {
    prsBySlug.set(s.slug,cards);
    liveSlugs.add(s.slug);
  };

  // Sticky-preserve clear/actionable across REST's "pending" placeholder.
  // REST cannot see isResolved, so it returns pending when a review posted
  // findings — without this, the UI (and CR notifications) flap every refresh
  // until GraphQL enrichment re-confirms. GraphQL below still overrides to
  // clear once threads are actually resolved.
  {
    const restState = crBySlug.get(s.slug);
    if (
      prevCr
      && restState
      && prevCr.prNumber === restState.prNumber
      && (prevCr.state === 'clear' || prevCr.state === 'actionable')
      && (restState.state === 'pending' || restState.state === 'empty')
    ) {
      crBySlug.set(s.slug, {
        ...prevCr,
        openPrs: restState.openPrs ?? prevCr.openPrs,
        isPrivate: restState.isPrivate ?? prevCr.isPrivate
      });
    }
  }

  // Optional GraphQL enrichment for unresolved reviewThreads (more accurate
  // actionable counts) when not throttled.
  if (Date.now() >= githubBudget.pollAt(true)) {
    const numbers = rows.filter(row=>!shared(row)).slice(0,5).map(p=>p.number);
    if (!numbers.length) {
      replaceCards(s.slug,rows.map(shared));
      liveSlugs.add(s.slug);
      return {ok:true,enriched:true};
    }
    const requested = numbers.map((n, i) => 'p'+i+': pullRequest(number: '+n+') { '+prFields+' }').join('\n');
    const query = `query {
      repository(owner: "${s.owner}", name: "${s.name}") {
        isPrivate
        viewerDefaultMergeMethod
        ${requested}
      }
    }`;
    const gq = await ghApi(['api', 'graphql', '-f', 'query='+query]);
    if (gq.ok && !gq.err && !gq.errors?.length && gq.data?.repository) {
      const repo = gq.data.repository;
      const isPrivate = !!repo.isPrivate;
      const nodes = numbers.map((_, i) => repo[`p${i}`]).filter(Boolean);
      if (repo.viewerDefaultMergeMethod) mergeMethodBySlug.set(s.slug, repo.viewerDefaultMergeMethod);
      const cards = await Promise.all(rows.map(async row => {
        if (shared(row)) return shared(row);
        const pr = nodes.find(p=>p.number===row.number);
        if (!pr) return fallback(row, numbers.includes(row.number) ? 'GitHub omitted PR details' : 'Outside background review window');
        if (pr.state === 'MERGED' || pr.state === 'CLOSED') {
          stage.closed(s.slug,pr.number,pr.mergedAt||pr.closedAt);
          history.record({slug:s.slug,prNumber:pr.number,headSha:pr.headRefOid},
            {source:'github',kind:pr.state.toLowerCase(),at:pr.mergedAt || pr.closedAt});
          return null;
        }
        if (pr.state !== 'OPEN') return fallback(row,'Missing PR state');
        try {
          const details = await prDetails(s.slug,pr,isPrivate);
          if (!details.ci && row.headSha === pr.headRefOid) details.ci = row.ci;
          if (details.partialReason && !details.ci) {
            details.ci = previous.find(p=>p.number===row.number && p.headSha===pr.headRefOid)?.ci ?? null;
          }
          const cr = reconcileCrCard(row.headSha === pr.headRefOid ? restCrByNumber.get(pr.number) : null,
            details.cr,pr.number===pulls[0].number);
          return {...row,...details,cr:thinCrForPr(cr),state:'open',headSha:pr.headRefOid,baseSha:pr.baseRefOid||row.baseSha,
            title:pr.title || row.title,draft:pr.isDraft,observedAt,checkedAt:new Date().toISOString()};
        } catch (error) {
          return fallback(row,error.message,error.retryAt);
        }
      }));
      const open = cards.filter(Boolean);
      const perPr = open.map(p=>({...p.cr,prNumber:p.number,prUrl:p.url}));
      ciStateBySlug.set(s.slug, aggregateCi(open.map(p=>p.ci)));
      openPrCounts.set(s.slug,open.length);

      const fromGq = mergeCrStates(perPr, open.length, isPrivate, s.slug);
      const fromRest = reconcileCrSummary(crBySlug.get(s.slug), perPr, pulls[0].number);
      // GraphQL is better for unresolved threads; don't let it regress a live
      // REST "reviewing" signal back to pending.
      let merged = preferCrState(fromRest, fromGq);
      // --- CR Autofix (removable) ---
      // Prefer live autofixing over a thin GraphQL actionable/clear flip mid-run.
      // Delivery / leftover are sticky outcomes from Autofix status comments.
      if (fromGq?.state === 'delivery') {
        merged = fromGq;
      } else if (fromRest?.state === 'autofixing' && merged?.state !== 'autofixing' && merged?.state !== 'delivery') {
        merged = {
          ...merged,
          state: 'autofixing',
          actionable: 0,
          tip: fromRest.tip,
          detail: fromRest.detail,
          autofix: fromRest.autofix,
          taskUrl: fromRest.taskUrl || merged.taskUrl
        };
      } else if (fromRest?.state === 'delivery' && merged?.state !== 'delivery') {
        merged = {
          ...merged,
          state: 'delivery',
          tip: fromRest.tip,
          detail: fromRest.detail,
          autofix: fromRest.autofix,
          actionable: merged.actionable ?? fromRest.actionable,
          taskUrl: fromRest.taskUrl || merged.taskUrl
        };
      } else if (
        fromRest?.state === 'leftover'
        && merged?.state === 'actionable'
        && !merged.freshAfterReview
      ) {
        merged = {
          ...merged,
          state: 'leftover',
          tip: fromRest.tip,
          detail: fromRest.detail,
          autofix: fromRest.autofix,
          taskUrl: fromRest.taskUrl || merged.taskUrl,
          freshAfterReview: false
        };
      } else if (merged?.freshAfterReview && merged?.state === 'actionable') {
        // Keep fresh-after-re-review messaging; don't let older leftover rest win.
        merged = {
          ...merged,
          autofix: null,
          tip: merged.tip,
          detail: merged.detail || 'Not stale leftovers — Autofix is the usual next step'
        };
      } else if (
        fromRest?.state === 'reviewing'
        && fromRest?.autofix?.phase === 'reviewing'
        && (merged?.state === 'pending' || merged?.state === 'ready' || merged?.state === 'empty')
      ) {
        merged = {
          ...merged,
          state: 'reviewing',
          actionable: 0,
          tip: fromRest.tip,
          detail: fromRest.detail,
          autofix: fromRest.autofix,
          taskUrl: fromRest.taskUrl || merged.taskUrl
        };
      }
      // --- end CR Autofix ---
      crBySlug.set(s.slug, merged);
      if (open.length !== rows.length) replaceCards(s.slug,open);
      publish(open);
      return { ok: true, enriched: true };
    }
  }

  const ghGraphqlNextAt=githubBudget.until(true);
  const limited = Date.now() < ghGraphqlNextAt;
  publish(rows.map(row=>shared(row) || fallback(row,limited ? 'GitHub rate limit' : 'Review details unavailable',
    limited ? new Date(ghGraphqlNextAt).toISOString() : null)));
  return { ok: true };
}

function preferCrState(rest, gq) {
  if (!gq) return rest || null;
  if (!rest) return gq;
  // Active rate-limit beats reviewing/pending from the other path.
  if (isActiveLimitedCr(gq) && !isActiveLimitedCr(rest) && rest.state !== 'actionable' && rest.state !== 'leftover' && rest.state !== 'delivery' && rest.state !== 'autofixing') {
    return {
      ...gq,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs
    };
  }
  if (isActiveLimitedCr(rest) && !isActiveLimitedCr(gq) && gq.state !== 'actionable' && gq.state !== 'leftover' && gq.state !== 'delivery' && gq.state !== 'autofixing') {
    return {
      ...rest,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs
    };
  }
  // --- CR Autofix (removable) ---
  if (rest.state === 'autofixing' && gq.state !== 'autofixing') {
    if (gq.state === 'delivery' || gq.state === 'leftover' || gq.autofix?.phase === 'completed' || gq.autofix?.phase === 'failed' || gq.autofix?.phase === 'delivery') {
      return {
        ...gq,
        isPrivate: gq.isPrivate ?? rest.isPrivate,
        openPrs: gq.openPrs ?? rest.openPrs
      };
    }
    return {
      ...rest,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs,
      // A pending sibling can lead the GraphQL summary during an autofix.
      prUrl: rest.prUrl || (rest.prNumber === gq.prNumber ? gq.prUrl : null)
    };
  }
  if (gq.state === 'delivery' || rest.state === 'delivery') {
    const src = gq.state === 'delivery' ? gq : rest;
    return {
      ...src,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs,
      actionable: gq.actionable || rest.actionable || src.actionable || 0,
      taskUrl: src.taskUrl || gq.taskUrl || rest.taskUrl || null
    };
  }
  if (gq.state === 'leftover' || rest.state === 'leftover') {
    // Fresh actionable/clear from GraphQL after a re-review must not stay stuck
    // on sticky leftover (Autofix Completed comment is permanent on the PR).
    if (rest.state === 'leftover' && gq.freshAfterReview && (gq.state === 'actionable' || gq.state === 'clear')) {
      return {
        ...gq,
        isPrivate: gq.isPrivate ?? rest.isPrivate,
        openPrs: gq.openPrs ?? rest.openPrs,
        taskUrl: gq.taskUrl || rest.taskUrl || null,
        autofix: null
      };
    }
    if (gq.state === 'actionable' && gq.freshAfterReview) {
      return {
        ...gq,
        isPrivate: gq.isPrivate ?? rest.isPrivate,
        openPrs: gq.openPrs ?? rest.openPrs,
        taskUrl: gq.taskUrl || rest.taskUrl || null,
        autofix: null
      };
    }
    const src = gq.state === 'leftover' ? gq : rest;
    // Prefer GraphQL actionable count under leftover.
    return {
      ...src,
      actionable: gq.actionable || rest.actionable || src.actionable || 0,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs,
      taskUrl: src.taskUrl || gq.taskUrl || rest.taskUrl || null
    };
  }
  // --- end CR Autofix ---
  // Live reviewing beats stale clear/actionable from a prior review cycle.
  if (
    rest.state === 'reviewing'
    && (gq.state === 'clear' || gq.state === 'actionable' || gq.state === 'pending' || gq.state === 'ready' || gq.state === 'empty')
  ) {
    return {
      ...rest,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs
    };
  }
  if (
    gq.state === 'reviewing'
    && (rest.state === 'clear' || rest.state === 'actionable' || rest.state === 'pending' || rest.state === 'ready' || rest.state === 'empty')
  ) {
    return {
      ...gq,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs
    };
  }
  // GraphQL reviewThreads are the source of truth for actionable vs clear
  // (REST "Actionable comments posted: N" and comment totals stay stale after
  // threads are resolved).
  if (gq.state === 'clear' || gq.state === 'actionable') {
    return {
      ...gq,
      isPrivate: gq.isPrivate ?? rest.isPrivate,
      openPrs: gq.openPrs ?? rest.openPrs
    };
  }
  // Don't let a thin GraphQL pass wipe a live REST "reviewing" signal.
  if (rest.state === 'reviewing' && (gq.state === 'pending' || gq.state === 'empty')) {
    return { ...rest, isPrivate: gq.isPrivate ?? rest.isPrivate, openPrs: gq.openPrs ?? rest.openPrs };
  }
  if ((STATE_RANK[gq.state] || 0) >= (STATE_RANK[rest.state] || 0)) return gq;
  return rest;
}

async function refreshGithubLogin() {
  if (ghUnavailable) return;
  if (githubLogin && Date.now() - githubLoginFetchedAt < 30 * 60 * 1000) return;
  const res = await ghApi(['api', 'user']);
  const login = res.data?.login || null;
  if (res.ok && login) {
    githubLogin = String(login).trim() || null;
    githubLoginFetchedAt = Date.now();
  }
}

async function refreshGithubInsights() {
  if (ghUnavailable || ghRefreshInFlight || githubBudget.pollAt(false)>Date.now()) return;
  ghRefreshInFlight = true;
  try {
    await refreshGithubLogin();
    if (githubBudget.pollAt(false)>Date.now()) return;
    const repos = config.projects.map(p=>parseRepoSlug(p.repo)).filter(Boolean);
    const task = githubPoll.next(repos, slug=>prsBySlug.get(slug), {
      canReadDetails: githubBudget.pollAt(true)<=Date.now()
    });
    if (!task) return;
    const {repo,number} = task;
    const before = prsBySlug.get(repo.slug);
    if (number) {
      // Share the same in-flight request as a card refresh in either client.
      const {pr}=await prCardLookup.get(repo.slug,number,config.projects,{fresh:true});
      if (pr.staleReason || pr.partialReason) return;
    } else {
      const result = await prCardLookup.sweep(repo.slug,joined=>refreshOneRepoInsights(repo,joined));
      if (!result?.ok) return;
      githubPoll.observe(repo.slug,before,prsBySlug.get(repo.slug) || []);
    }
    const project = config.projects.find(p=>parseRepoSlug(p.repo)?.slug===repo.slug);
    if (reviewQueue && project) {
      for (const pr of prsBySlug.get(repo.slug) || []) {
        if (number && pr.number!==number) continue;
        const ref = {projectId:project.id, slug:repo.slug, prNumber:pr.number, headSha:pr.headSha};
        reviewQueue.observe(ref, pr.cr, !pr.draft && !prPreviews.getSoak(repo.slug, pr.number));
      }
    }
    rebuildRateLimitBanner();
  } catch (e) {
    console.log('GitHub insights refresh failed:', e.message);
  } finally {
    ghRefreshInFlight = false;
  }
}

// Disk snapshot of GitHub-derived state so a restart shows the last known PRs /
// CI / CR immediately; the staggered refresh then overwrites repo by repo.
const GH_CACHE_PATH = path.join(__dirname, 'github-cache.json');
const GH_CACHE_VERSION = 1;
const GH_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const GH_CACHE_SAVE_MS = 20000;
/** Slugs refreshed live this process (vs restored from disk). */
const liveSlugs = new Set();
let ghCacheLastJson = '';

function githubCacheSnapshot() {
  return {
    version: GH_CACHE_VERSION,
    openPrCounts: Object.fromEntries(openPrCounts),
    ciStateBySlug: Object.fromEntries(ciStateBySlug),
    crBySlug: Object.fromEntries(crBySlug),
    prsBySlug: Object.fromEntries(prsBySlug),
    rateLimitMemory: Object.fromEntries(rateLimitMemory),
    rateLimitBanner,
    githubLogin,
    previews: prPreviews.exportPreviewCache(),
    soak: prPreviews.exportSoakCache()
  };
}

function saveGithubCache() {
  try {
    const json = JSON.stringify(githubCacheSnapshot());
    if (json === ghCacheLastJson) return;
    const tmp = `${GH_CACHE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), ...JSON.parse(json) }));
    fs.renameSync(tmp, GH_CACHE_PATH);
    ghCacheLastJson = json;
  } catch (e) {
    console.log('GitHub cache save failed:', e.message);
  }
}

function loadGithubCache() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(GH_CACHE_PATH, 'utf8'));
  } catch {
    return;
  }
  if (data?.version !== GH_CACHE_VERSION) return;
  const age = Date.now() - new Date(data.savedAt || 0).getTime();
  if (!(age >= 0 && age < GH_CACHE_MAX_AGE_MS)) return;
  const restore = (map, obj) => {
    for (const [k, v] of Object.entries(obj || {})) if (!map.has(k)) map.set(k, v);
  };
  restore(openPrCounts, data.openPrCounts);
  restore(ciStateBySlug, data.ciStateBySlug);
  restore(crBySlug, data.crBySlug);
  restore(prsBySlug, data.prsBySlug);
  restore(rateLimitMemory, data.rateLimitMemory);
  if (data.rateLimitBanner) rateLimitBanner = data.rateLimitBanner;
  if (!githubLogin && data.githubLogin) githubLogin = data.githubLogin;
  prPreviews.importPreviewCache(data.previews);
  prPreviews.importSoakCache(data.soak);
  console.log(`Restored GitHub cache from ${Math.round(age / 1000)}s ago (${prsBySlug.size} repos)`);
}

loadGithubCache();
setInterval(saveGithubCache, GH_CACHE_SAVE_MS);
process.on('SIGINT', () => {
  saveGithubCache();
  process.exit(130);
});

setInterval(() => { refreshGithubInsights().catch(() => {}); }, GH_STAGGER_MS);
refreshGithubInsights().catch(() => {});
setInterval(() => { void envHealth.sync(config.projects); }, 5000);
setInterval(() => { refreshGitStates().catch(() => {}); }, GIT_REFRESH_MS);
refreshGitStates().catch(() => {});

function createReviewQueue() {
  if (!crAutofix.CR_AUTOFIX_ENABLED) return null;
  try {
    return new ReviewQueue({
      history,
      file: path.join(__dirname, 'cr-review-queue.json'),
      inspect: job => {
        const project = findProject(job.projectId);
        if (parseRepoSlug(project?.repo)?.slug !== job.slug) return {eligible:false};
        return inspectReview(job, {history, ghApi, isCrAuthor, isRateLimitSignal, collectRateLimitWindows,
          crLiveReviewing, crFinishedClearFromText, previews:prPreviews});
      },
      blocked: job => prActions.busy(job) || githubBudget.until(true)>Date.now() || githubBudget.until(false)>Date.now(),
      post: job => sendCommand(job,'review')
    });
  } catch (err) {
    console.error('Review queue disabled. Check cr-review-queue.json:', err.message);
    return null;
  }
}

// Do not let a second dashboard process fire jobs before it owns the port.
const reviewQueue = createReviewQueue();
function startReviewWorker() {
  if (!reviewQueue) return;
  const tick = () => reviewQueue.tick().catch(err => console.warn('CR queue:', err.message));
  setInterval(tick, 15_000);
  tick();
}

let receipts;
try { receipts = new CommandReceipts(path.join(__dirname,'pr-command-receipts.json'),ghApi); }
catch (error) { console.error('PR comments disabled. Check the receipt file.',error.message); }

async function sendCommand(ref, action) {
  if (!receipts) throw Error('PR delivery history unavailable');
  const [owner,name] = ref.slug.split('/');
  return receipts.send(ref,action,()=>action==='rebase'
    ? ghApi(['api','repos/'+ref.slug+'/issues/'+ref.prNumber+'/comments','-f','body=@dependabot rebase'])
    : crAutofix.postCrActionComment({owner,name,prNumber:ref.prNumber,action,env:buildChildEnv()}));
}

const prActions = new PrActions({
  history,
  repository: id => parseRepoSlug(findProject(id)?.repo),
  queue: reviewQueue, gh: ghApi, enabled: crAutofix.CR_AUTOFIX_ENABLED,
  soak: ref => prPreviews.getSoak(ref.slug,ref.prNumber),
  snapshot: ref => prsBySlug.get(ref.slug)?.find(p=>p.number===ref.prNumber),
  threads: threadSelection({gh:ghApi,isCrAuthor,update:updateThreadCounts}),
  merge: mergePullRequest, send: sendCommand
});

// Include every registered alias and active session, not just the most recent
// project-level agent. Scope the lookup to this exact repository and PR.
function codexActivity(repo, number, chatSnapshot) {
  const ref={slug:repo,prNumber:number};
  if (prActions.busy(ref) || reviewQueue?.isBusy(ref)) return 'Another PR action is in progress';
  for (const project of config.projects) {
    if (projectRepo(project)!==repo) continue;
    const recent=chatSnapshot?.get(project.id) ?? recentChats.list(project.id);
    const linked=recentChats.forPullRequests(project.id,[{number}],recent);
    const chat=linked.find(c=>c.status.state==='waiting') || linked[0];
    if (chat) {
      const action=chat.status.state==='waiting' ? 'Waiting for input' : 'Agent working';
      return action+' · '+chat.provider+' · PR #'+number;
    }
    for (const session of agentActivityByProject.values()) {
      if (!session.chatLinked && session.projectId===project.id && Number(session.pr)===number &&
          Date.now()-session.updatedAt<=AGENT_IDLE_MS) return 'Agent working on PR #'+number;
    }
  }
  return null;
}

const chatActions = new ChatActions();
const stage=new Reviews({projects:()=>config.projects,receipts:chatActions,lookup:(slug,n)=>prCardLookup.get(slug,n,config.projects,{fresh:true})});
const codexFixes = new CodexFixes({
  chatActions,
  reviewOptions:()=>reviewOptions.status(),
  history,
  project:findProject, chats:recentChats, activity:codexActivity,
  read:async (repo,number)=>{
    if (!crAutofix.CR_AUTOFIX_ENABLED) throw Error('PR actions disabled');
    // Fetch directly, bypassing cached exact cards and list observations.
    const {pullRequest:pr,isPrivate}=await readGraphPr(readPrApi,repo,number);
    if (pr.state!=='OPEN' || pr.isDraft!==false) throw Error('This PR is no longer open for fixes.');
    const slug=registeredSlug(repo);
    const details=await prDetails(slug,pr,isPrivate,true);
    return {...details,number:pr.number,url:pr.url,headSha:pr.headRefOid,state:'open',
      draft:pr.isDraft,soak:prPreviews.getSoak(slug,number)};
  }
});

function applyPortToService(service, portNum) {
  service.port = portNum;
  service.url = `http://localhost:${portNum}`;

  if (!Array.isArray(service.args)) return;

  const portIdx = service.args.indexOf('--port');
  if (portIdx !== -1 && portIdx + 1 < service.args.length) {
    service.args[portIdx + 1] = String(portNum);
    return;
  }

  if (service.args.indexOf('-p') !== -1) {
    const pIdx = service.args.indexOf('-p');
    service.args[pIdx + 1] = String(portNum);
    return;
  }

  if (service.command === 'npm' && service.args[0] === 'run') {
    if (!service.args.includes('--')) {
      service.args.push('--');
    }
    service.args.push('--port', String(portNum));
  }
}

function findProject(projectId) {
  return config.projects.find((p) => p.id === projectId) || null;
}

function findService(serviceId) {
  for (const proj of config.projects) {
    for (const s of proj.services) {
      if (s.id === serviceId) {
        return { service: s, project: proj };
      }
    }
  }
  return null;
}

function startService(serviceId) {
  const item = findService(serviceId);
  if (!item) throw new Error(`Service ${serviceId} not found`);

  const { service, project } = item;
  const state = serviceState.get(serviceId);

  if (state.status === 'running' && state.child) {
    throw new Error(`Service ${serviceId} is already running (PID ${state.pid})`);
  }

  const cwd = service.cwd || project.directory;
  if (!fs.existsSync(cwd)) {
    throw new Error(`Directory does not exist: ${cwd}`);
  }

  appendLog(serviceId, `>>> [DASHBOARD] Spawning: ${service.command} ${service.args.join(' ')} in ${cwd}`);

  const child = spawn(service.command, service.args, {
    cwd,
    shell: true,
    // New process group on Unix so stop/kill can terminate the whole tree.
    detached: !IS_WIN,
    env: buildChildEnv({
      PORT: String(service.port || '')
    })
  });

  state.child = child;
  state.pid = child.pid;
  state.status = 'running';
  state.startTime = Date.now();

  child.stdout.on('data', (data) => appendLog(serviceId, data));
  child.stderr.on('data', (data) => appendLog(serviceId, data));

  child.on('error', (err) => {
    appendLog(serviceId, `>>> [DASHBOARD ERROR] ${err.message}`);
    state.status = 'error';
  });

  child.on('exit', (code, signal) => {
    appendLog(serviceId, `>>> [DASHBOARD] Process exited with code ${code}, signal ${signal}`);
    state.child = null;
    state.pid = null;
    state.status = 'stopped';
    state.startTime = null;
  });

  return { success: true, pid: child.pid };
}

async function stopService(serviceId) {
  if (isSelfPort(findService(serviceId)?.service?.port)) return SELF_REFUSAL;
  const state = serviceState.get(serviceId);
  if (!state || !state.child || !state.pid) {
    const item = findService(serviceId);
    if (item && item.service.port && portState.get(item.service.port)) {
      return killPort(item.service.port);
    }
    return { message: 'Service not actively running in dashboard' };
  }

  appendLog(serviceId, `>>> [DASHBOARD] Terminating PID ${state.pid} tree...`);
  const { err, stderr } = await killPidTree(state.pid);
  state.child = null;
  state.pid = null;
  state.status = 'stopped';
  state.startTime = null;
  if (err) {
    appendLog(serviceId, `>>> [DASHBOARD] Kill result: ${stderr || err.message}`);
  } else {
    appendLog(serviceId, `>>> [DASHBOARD] Stopped successfully`);
  }
  return { success: true };
}

async function killPort(port) {
  if (isSelfPort(port)) return SELF_REFUSAL;
  let pids = new Set();

  if (IS_WIN) {
    const { err, stdout } = await run(`netstat -ano | findstr :${port}`);
    if (err || !stdout.trim()) {
      return { message: `No process found listening on port ${port}` };
    }
    for (const line of stdout.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== '0' && !isNaN(pid)) pids.add(pid);
    }
  } else {
    const { err, stdout } = await run(`lsof -tiTCP:${port} -sTCP:LISTEN`);
    if (err || !stdout.trim()) {
      return { message: `No process found listening on port ${port}` };
    }
    for (const pid of stdout.trim().split(/\n+/)) {
      if (pid && pid !== '0' && !isNaN(pid)) pids.add(pid);
    }
  }

  const hadPids = pids.size > 0;
  pids = new Set([...pids].filter((pid) => !isSelfPid(pid)));
  if (hadPids && pids.size === 0) return SELF_REFUSAL;
  if (pids.size === 0) {
    return { message: `No valid PID found for port ${port}` };
  }

  await Promise.all(Array.from(pids).map((pid) => killPidTree(pid)));
  portState.set(port, false);
  events.publish({kind:'services'});
  portDetails.delete(port);
  httpHealthState.delete(port);
  return { success: true, killedPids: Array.from(pids) };
}

// Dia profiles are scriptable (AppleScript calls them "a space of tabs"). Config
// still uses the legacy defaultArcSpace / link.space keys — the names match the
// Dia profile titles.
const DIA_APP = '/Applications/Dia.app';

const DIA_LIST_PROFILES = `
tell application "Dia"
  set _out to ""
  repeat with _p in profiles of front window
    set _out to _out & (get name of _p) & linefeed
  end repeat
  return _out
end tell
`;

const DIA_OPEN_IN_PROFILE = `
on run argv
  set theURL to item 1 of argv
  set theProfile to item 2 of argv
  set shouldFocus to (item 3 of argv is "focus")
  tell application "Dia"
    if (count of windows) is 0 then make new window
    tell front window
      tell profile theProfile
        make new tab with properties {URL:theURL}
        if shouldFocus then focus
      end tell
    end tell
    if shouldFocus then activate
  end tell
  return "ok"
end run
`;

// Script body goes over stdin and values over argv, so URLs and profile names
// are never interpolated into the AppleScript source.
function osascriptWithStdin(script, args = []) {
  return new Promise((resolve, reject) => {
    const child = execFile('osascript', ['-', ...args], { timeout: 8000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      resolve(String(stdout));
    });
    child.stdin.end(script);
  });
}

async function listBrowserSpaces() {
  if (process.platform !== 'darwin') return [];
  if (!fs.existsSync(DIA_APP)) return [];
  try {
    const out = await osascriptWithStdin(DIA_LIST_PROFILES);
    return out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function isSafeExternalUrl(raw) {
  try {
    const parsed = new URL(String(raw));
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function openUrl(rawUrl, space, focus = true) {
  if (!isSafeExternalUrl(rawUrl)) {
    throw new Error('Only http(s) URLs can be opened');
  }

  if (space && process.platform === 'darwin' && fs.existsSync(DIA_APP)) {
    await osascriptWithStdin(DIA_OPEN_IN_PROFILE, [String(rawUrl), String(space), focus ? 'focus' : 'background']);
    return { success: true, openedIn: space };
  }

  const opener = process.platform === 'darwin' ? 'open' : (IS_WIN ? 'start' : 'xdg-open');
  await new Promise((resolve, reject) => {
    execFile(opener, [String(rawUrl)], { timeout: 8000 }, (err) => (err ? reject(err) : resolve()));
  });
  return { success: true, openedIn: 'default browser' };
}

async function restartService(serviceId) {
  const item = findService(serviceId);
  if (!item) throw new Error(`Service ${serviceId} not found`);
  if (isSelfPort(item.service.port)) return SELF_REFUSAL;

  // Kill port or stop child
  if (item.service.port) {
    await killPort(item.service.port);
  }
  await stopService(serviceId);

  // Wait a short beat for port release
  await new Promise(r => setTimeout(r, 600));

  return startService(serviceId);
}

const queues = new Queues(path.join(__dirname,'up-next.json'),slug=>notifyRepo('queue',slug));
// HTTP Server
const server = http.createServer(localDashboardHandler(PORT, async (req, res, url) => {
  if (url.pathname === '/api/project-events') {
    return serveProjectEvents(req,res,config.projects,events.publish,{protocol:AGENT_PROTOCOL_VERSION});
  }
  if (url.pathname === '/api/events') return events.serve(req,res);
  if (url.pathname === '/api/up-next') return serveQueues(req,res,queues,config.projects,openIssues,recentChats);
  if (url.pathname === '/api/env-health') {
    return serveEnvironment(req,res,url,config.projects,envHealth);
  }
  if (url.pathname === '/api/task-run' || url.pathname === '/api/task-logs') {
    return serveTasks(req, res, url, tasks, findProject);
  }
  if (url.pathname==='/api/review-limits') {
    res.setHeader('Cache-Control','no-store');
    if (req.method==='GET') {
      res.writeHead(200,{'Content-Type':'application/json'});
      return res.end(JSON.stringify(reviewOptions.status()));
    }
    return servePrAction(req,res,url.pathname,reviewOptions);
  }
  if (url.pathname==='/api/stage') {
    res.setHeader('Cache-Control','no-store');
    return servePrAction(req,res,url.pathname,stage);
  }
  if (url.pathname==='/api/chat-actions') {
    res.setHeader('Cache-Control','no-store');
    return servePrAction(req,res,url.pathname,chatActions);
  }
  if (url.pathname==='/api/codex-fix') {
    res.setHeader('Cache-Control','no-store');
    return servePrAction(req,res,url.pathname,codexFixes);
  }
  if (isActionRoute(url.pathname)) return servePrAction(req,res,url.pathname,prActions);

  if (url.pathname === '/api/open-issues' && req.method === 'GET') {
    try {
      const repos = await openIssues.read(config.projects, url.searchParams.get('refresh') === '1');
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({repos}));
    } catch {
      res.writeHead(503);
      res.end('Could not load issues');
    }
    return;
  }

  if (url.pathname === '/api/board' && req.method === 'GET') {
    try {
      const state = board.refresh().state();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Could not load the board.' }));
    }
    return;
  }
  if (url.pathname === '/api/board' && req.method === 'POST') {
    let body = '', tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body) > 16384) { tooLarge = true; res.writeHead(413); res.end('Request too large'); }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const payload = JSON.parse(body || '{}');
        const ids = config.projects.map(project => project.id);
        const requestId = payload.requestId;
        if (payload.action !== 'delete' && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 100)) throw Error('requestId required');
        if (payload.action === 'save') board.change(payload.card, ids, requestId);
        else if (payload.action === 'move') board.move(payload.id, payload.column, requestId);
        else if (payload.action === 'archive') board.archive(payload.id, true, requestId);
        else if (payload.action === 'restore') board.archive(payload.id, false, requestId);
        else if (payload.action === 'log-play') board.logPlay(payload.games, requestId);
        else if (payload.action === 'undo-play') board.undoPlay(payload.playId, requestId);
        else if (payload.action === 'settings') board.updateSettings(payload.settings, requestId);
        else if (payload.action === 'delete') board.remove(payload.id);
        else throw Error('Invalid board action');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok:true, ...board.state() }));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok:false, error:error.message }));
      }
    });
    return;
  }

  // API Endpoints
  if (url.pathname === '/api/meta') {
    const dashboardPath = __dirname;
    const registerCurl = `curl -sS -X POST http://localhost:4000/api/register -H 'Content-Type: application/json' -d '{"protocol":${AGENT_PROTOCOL_VERSION},"name":"Project Name","directory":"/absolute/path","port":5180}'`;
    const registerCmd = `export LOCAL_DEV_DASHBOARD=${dashboardPath}; node "$LOCAL_DEV_DASHBOARD/register.mjs" "<Project Name>" "<absolute-directory>" <port>`;
    const prompt = [
      'Add this project to my local Dev Dashboard.',
      '',
      `Dashboard: ${dashboardPath}`,
      `Agent protocol: v${AGENT_PROTOCOL_VERSION}`,
      '',
      '1. Detect this project\'s display name, absolute directory path, and default/configured dev server port (e.g. Vite server.port).',
      '2. Prefer portable register (dashboard must be running):',
      `   ${registerCurl}`,
      `   Optional local helper: ${registerCmd}`,
      '3. At session start (and whenever a dashboard response has stale:true), GET http://localhost:4000/api/agent-protocol and save `instructions` to AGENTS.md in this project (optional editor-specific mirrors OK).',
      '4. When starting or finishing work on a PR, POST http://localhost:4000/api/agent-activity with { "protocol": ' + AGENT_PROTOCOL_VERSION + ', "phase": "start"|"finish", "directory": "<abs path>", "pr": <PR_NUMBER>, "summary": "<short>", "agent": "<cursor|antigravity|other>" }. Use the active PR number — do not copy a stale example.',
      '5. Confirm the name, path, and port after registering.',
    ].join('\n');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      dashboardPath,
      registerScript: path.join(dashboardPath, 'register.mjs'),
      registerCommand: registerCmd,
      registerCurl,
      agentPrompt: prompt,
      protocol: AGENT_PROTOCOL_VERSION,
    }));
    return;
  }

  if (url.pathname === '/api/agent-protocol') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      protocol: AGENT_PROTOCOL_VERSION,
      stale: false,
      instructions: readAgentInstructions(),
      instructionsPath: 'AGENTS.md',
      protocolUrl: 'http://localhost:4000/api/agent-protocol',
      endpoints: {
        activity: 'POST /api/agent-activity',
        projectEvents: 'POST /api/project-events',
        changes: 'GET /api/events',
        reviewLimits: 'GET or POST /api/review-limits',
        protocol: 'GET /api/agent-protocol',
        register: 'POST /api/register',
      }
    }));
    return;
  }

  if (url.pathname === '/api/agent-activity' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const proto = protocolPayload(payload.protocol);
        const project = resolveProjectForAgent(payload);
        if (!project) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'Project not found. Pass projectId, directory, or repo of a registered dashboard project.',
            ...proto
          }));
          return;
        }
        const agent = setAgentActivity(project.id, payload, (prNumber,kind,provider)=>{
          const slug = parseRepoSlug(project.repo)?.slug;
          if (!slug) return;
          const headSha = prsBySlug.get(registeredSlug(slug.toLowerCase()))?.find(p=>p.number===prNumber)?.headSha;
          history.record({slug,prNumber,headSha},{source:'agent',agent:provider,kind});
        });
        events.publish({kind:'agent',projectId:project.id});
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          projectId: project.id,
          name: project.name,
          agent,
          ...proto
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message, protocol: AGENT_PROTOCOL_VERSION }));
      }
    });
    return;
  }

  if (url.pathname === '/api/pr-marks' && req.method === 'POST') {
    let body = '', tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', chunk => { if (tooLarge) return; body += chunk; if (Buffer.byteLength(body) > 65536) { tooLarge = true; res.writeHead(413); res.end('Request too large'); } });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const data = JSON.parse(body || '{}');
        if (data.import) {
          if (typeof data.import !== 'object' || Array.isArray(data.import)) throw Error('Invalid marks import');
          for (const [key, mark] of Object.entries(data.import)) {
            const index = key.lastIndexOf('#'), id = key.slice(0,index), pr = Number(key.slice(index+1));
            if (!config.projects.some(p => p.id === id)) continue;
            const patch = Object.fromEntries(['waiting','quietCi','quietCr'].filter(k => mark?.[k] != null).map(k => [k,mark[k]]));
            prMarks.patch(id, pr, patch, {importOnly:true});
          }
        } else {
          if (!config.projects.some(p => p.id === data.projectId)) throw Error('Unknown project');
          prMarks.patch(data.projectId, Number(data.pr), data.patch);
        }
        res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true,marks:prMarks.snapshot()}));
      } catch (error) { res.writeHead(400, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:false,error:error.message})); }
    });
    return;
  }

  if (url.pathname === '/api/status') {
    githubPoll.widgetFocus(req.headers['x-dashboard-prs'],prsBySlug);
    const visible = url.searchParams.get('visibleProject');
    if (visible) {
      const project = config.projects.find(p=>p.id===visible);
      const repo = parseRepoSlug(project?.repo);
      const slug = repo && registeredSlug(repo.slug.toLowerCase());
      const pr = Number(url.searchParams.get('visiblePr'));
      if (slug && prsBySlug.get(slug)?.some(p=>p.number===pr)) githubPoll.focus(slug,pr);
    }
    const ghRestNextAt = githubBudget.until(false);
    const ghGraphqlNextAt = githubBudget.until(true);
    res.setHeader('Cache-Control','no-store');
    refreshRecentChats();
    // Read each project's session tails once per status response, including aliases.
    const chatSnapshot = new Map(config.projects.map(p=>[p.id,recentChats.list(p.id)]));
    const projects = config.projects.map(proj => {
      const slug = parseRepoSlug(proj.repo);
      if (slug) slug.slug=registeredSlug(slug.slug.toLowerCase());
      let cr = slug ? crBySlug.get(slug.slug) : null;
      // --- CR Autofix (removable) ---
      cr = crAutofix.finalizeAutofixForStatus(cr, slug?.slug);
      // --- end CR Autofix ---
      let prs = slug ? (prsBySlug.get(slug.slug) || []) : [];
      // Apply optimistic actions to each PR independently. A repository summary
      // contains totals across PRs and must never replace an individual count.
      if (slug) prs = prs.map(p => ({...p,
        cr: thinCrForPr(crAutofix.finalizeAutofixForStatus(p.cr, slug.slug))
      }));
      // Reading any card must never schedule or cancel work.
      if (reviewQueue && slug) {
        cr = reviewQueue.decorate(cr, {slug:slug.slug, prNumber:cr?.prNumber});
        prs = prs.map(p => ({...p, cr:reviewQueue.decorate(p.cr, {
          slug:slug.slug, prNumber:p.number, headSha:p.headSha
        })}));
      }
      // --- end CR Autofix ---
      if (slug) {
        prs = prs.map((p) => ({
          ...p,
          stage:stage.state(slug.slug,p),
          activity: history.recent(slug.slug,p.number),
          reviewOptions: reviewOptions.status(),
          codexBusy: codexFixes.busy(slug.slug.toLowerCase(),p.number,chatSnapshot),
          preview: prPreviews.getPreview(slug.slug, p.number),
          soak: prPreviews.getSoak(slug.slug, p.number)
        }));
      }
      const chats = chatSnapshot.get(proj.id);
      const visibleChat=req.headers['x-dashboard-thread'];
      if(slug && visibleChat && req.headers['x-dashboard-view']==='workspace' &&
          chats?.some(chat=>chat.provider==='codex' && chat.id===visibleChat)){
        for(const pr of prs)githubPoll.focus(slug.slug,pr.number);
      }
      const compact=widgetProject(req.headers['x-dashboard-view'],proj,slug?.slug.toLowerCase()||null,
        prs,chats,recentChats,getAgentActivity);
      if(compact)return compact;
      return {
        ...proj,
        repoSlug: slug?.slug.toLowerCase() || null,
        openPrs: slug && openPrCounts.has(slug.slug) ? openPrCounts.get(slug.slug) : null,
        ci: slug ? (ciStateBySlug.get(slug.slug) || null) : null,
        cr: cr || { state: 'empty', actionable: 0, openPrs: 0 },
        prs,
        git: gitStateByProject.get(proj.id) || null,
        envHealth: envHealth.get(proj),
        agent: getAgentActivity(proj.id),
        tasks: tasks.list(proj),
        recentChats: chats,
        prChats: recentChats.forPullRequests(proj.id, prs, chats),
        chatDiscovery: recentChats.discovery,
        services: proj.services.map(s => {
          const state = serviceState.get(s.id) || { status: 'stopped', logs: [], pid: null, startTime: null };
          const isPortOpen = portState.get(s.port) || false;
          const extInfo = portDetails.get(s.port) || null;
          const health = httpHealthState.get(s.port) || null;

          const isStarting = state.status === 'running' && !isPortOpen;
          return {
            ...s,
            autostart: !isSelfPort(s.port) && autostart.enabled(s.id),
            canAutostart: !isSelfPort(s.port),
            isPortOpen,
            dashboardRunning: state.status === 'running',
            isStarting,
            isExternal: isPortOpen && state.status !== 'running',
            pid: state.pid || (extInfo ? extInfo.pid : null),
            externalProcess: extInfo ? extInfo.processName : null,
            externalMem: extInfo ? extInfo.mem : null,
            httpHealth: health,
            uptimeSeconds: state.startTime ? Math.floor((Date.now() - state.startTime) / 1000) : 0,
            recentLogs: state.logs.slice(-5),
            lastLog: state.logs.length > 0 ? state.logs[state.logs.length - 1] : null
          };
        })
      };
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      projects,
      groups: Array.isArray(config.groups) ? config.groups : [],
      globalLinks: Array.isArray(config.globalLinks) ? config.globalLinks : [],
      github: { login: githubLogin },
      prMarks: prMarks.snapshot(),
      rateLimit: rateLimitBanner,
      apiLimit: {
        restUntil: ghRestNextAt > Date.now() ? new Date(ghRestNextAt).toISOString() : null,
        graphqlUntil: ghGraphqlNextAt > Date.now() ? new Date(ghGraphqlNextAt).toISOString() : null
      },
      // --- CR Autofix (removable) ---
      features: { localPrSnapshots:true, crAutofix: crAutofix.CR_AUTOFIX_ENABLED, prActionVersion: 2, codexFixVersion: 1 },
      crQueueFire: reviewQueue?.lastFire || null
      // --- end CR Autofix ---
    }));
    return;
  }

  if (url.pathname === '/api/pr-card' && req.method === 'GET') {
    try {
      res.setHeader('Cache-Control','no-store');
      const repo = (url.searchParams.get('repository') || '').toLowerCase();
      const number=Number(url.searchParams.get('number'));
      const data = url.searchParams.has('snapshot')
        ? prCardLookup.peek(repo,number,config.projects,url.searchParams.get('snapshot')==='visible')
        : await prCardLookup.get(repo,number,config.projects,
        {fresh:url.searchParams.get('fresh')==='1'});
      if(!data){
        res.writeHead(202,{'Content-Type':'application/json'});
        res.end(JSON.stringify({pending:true}));
        return;
      }
      const slug = registeredSlug(repo);
      const pr = {...data.pr,stage:stage.state(slug,data.pr),activity:history.recent(slug,data.pr.number)};
      if (pr.state==='open' && url.searchParams.get('snapshot')!=='cached') githubPoll.focus(slug,pr.number);
      if (pr.state === 'open') {
        pr.reviewOptions = reviewOptions.status();
        pr.codexBusy = codexFixes.busy(repo,pr.number);
        pr.preview = prPreviews.getPreview(slug,pr.number);
        pr.soak = prPreviews.getSoak(slug,pr.number);
        if (reviewQueue && !pr.draft) pr.cr = reviewQueue.decorate(pr.cr,{slug,prNumber:pr.number,headSha:pr.headSha});
      }
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({...data,pr}));
    } catch (error) {
      res.writeHead(error.retryAt ? 429 : 502,{'Content-Type':'application/json'});
      res.end(JSON.stringify({error:error.message, retryAt:error.retryAt || null}));
    }
    return;
  }

  if (url.pathname === '/api/service-autostart' && req.method === 'POST') {
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      send(415, {error: 'Expected JSON'});
      return;
    }
    let body = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (tooLarge) return;
      body += chunk;
      if (body.length > 4096) {
        tooLarge = true;
        body = '';
        send(413, {error: 'Request too large'});
      }
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const {serviceId, enabled} = JSON.parse(body);
        const item = typeof serviceId === 'string' ? findService(serviceId) : null;
        if (!item || isSelfPort(item.service.port) || typeof enabled !== 'boolean') {
          send(400, {error: 'Select a registered process and a valid setting.'});
          return;
        }
        autostart.set(serviceId, enabled);
        send(200, {success: true, enabled: autostart.enabled(serviceId)});
      } catch (err) {
        send(400, {error: err.message});
      }
    });
    return;
  }

  if (url.pathname === '/api/start' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { serviceId } = JSON.parse(body || '{}');
        const result = startService(serviceId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { serviceId } = JSON.parse(body || '{}');
        logControl(req, `stop ${serviceId}`);
        const result = await stopService(serviceId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/restart' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { serviceId } = JSON.parse(body || '{}');
        logControl(req, `restart ${serviceId}`);
        const result = await restartService(serviceId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/restart-all' && req.method === 'POST') {
    logControl(req, 'restart-all');
    const results = [];
    for (const proj of config.projects) {
      for (const s of proj.services) {
        try {
          const r = await restartService(s.id);
          results.push({ id: s.id, success: true, pid: r.pid });
        } catch (e) {
          results.push({ id: s.id, success: false, error: e.message });
        }
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, results }));
    return;
  }

  if (url.pathname === '/api/stop-all' && req.method === 'POST') {
    logControl(req, 'stop-all');
    for (const proj of config.projects) {
      for (const s of proj.services) {
        await stopService(s.id);
        if (s.port) await killPort(s.port);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
    return;
  }

  if (url.pathname === '/api/register' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { id, name, directory, description, command, args, port, url: serviceUrl, repo, liveUrl, protocol, group } = payload;
        if (!name || !directory || !port) {
          throw new Error('name, directory, and port are required fields');
        }
        const projId = id || name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const serviceId = `${projId}-dev`;

        let project = config.projects.find(p => p.id === projId || p.directory?.toLowerCase() === directory.toLowerCase());
        if (!project) {
          project = {
            id: projId,
            name,
            directory,
            description: description || '',
            services: []
          };
          config.projects.push(project);
        }

        if (description) project.description = description;
        if (typeof group === 'string' && group.trim()) project.group = group.trim();
        if (repo) project.repo = normalizeRepoUrl(repo);
        if (liveUrl) project.liveUrl = String(liveUrl).trim();
        enrichProjectLinks(project);

        let service = project.services.find(s => s.id === serviceId);
        if (!service) {
          service = {
            id: serviceId,
            name: 'Dev Server',
            command: command || 'npm',
            args: args || ['run', 'dev', '--', '--port', String(port)],
            port: Number(port),
            url: serviceUrl || `http://localhost:${port}`
          };
          project.services.push(service);
        } else {
          service.port = Number(port);
          service.url = serviceUrl || `http://localhost:${port}`;
          if (command) service.command = command;
          if (args) service.args = args;
        }

        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
        loadConfig();
        updatePortStatuses();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, project, ...protocolPayload(protocol) }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message, protocol: AGENT_PROTOCOL_VERSION }));
      }
    });
    return;
  }

  if (url.pathname === '/api/link-icons') {
    const iconsPath = path.join(__dirname, 'public', 'link-icons.json');
    if (req.method === 'GET') {
      try {
        const raw = fs.readFileSync(iconsPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(raw);
      } catch {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      }
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Expected an object of label → url' }));
            return;
          }
          const cleaned = {};
          for (const [key, val] of Object.entries(payload)) {
            const k = String(key || '').trim().toLowerCase();
            if (!k) continue;
            if (val == null || val === '') continue;
            cleaned[k] = String(val).trim();
          }
          fs.writeFileSync(iconsPath, `${JSON.stringify(cleaned, null, 2)}\n`, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, icons: cleaned }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (url.pathname === '/api/global-links' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const rawLinks = Array.isArray(payload)
          ? payload
          : (Array.isArray(payload.links) ? payload.links : null);
        if (!rawLinks) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Expected { links: [...] }' }));
          return;
        }
        config.globalLinks = rawLinks.map(sanitizeLink).filter(Boolean);
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
        loadConfig();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, globalLinks: config.globalLinks || [] }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // /api/arc-spaces kept as the stable path; values are Dia profile names.
  if (url.pathname === '/api/arc-spaces' || url.pathname === '/api/browser-spaces') {
    const spaces = await listBrowserSpaces();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ spaces, defaultSpace: config.defaultArcSpace || DEFAULT_MAIN_SPACE }));
    return;
  }

  if (url.pathname === '/api/open' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { url: target, space, focus } = JSON.parse(body || '{}');
        const result = await openUrl(target, space, focus !== false);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/kill-port' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { port } = JSON.parse(body || '{}');
        logControl(req, `kill-port ${port}`);
        const result = await killPort(Number(port));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/update-port' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { serviceId, newPort } = JSON.parse(body || '{}');
        const portNum = parseInt(newPort, 10);
        if (!portNum || isNaN(portNum)) {
          throw new Error('Valid port number is required');
        }

        const found = findService(serviceId);
        if (!found) throw new Error(`Service ${serviceId} not found`);

        applyPortToService(found.service, portNum);
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
        updatePortStatuses();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, service: found.service }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/api/update-project' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { projectId } = payload;
        if (!projectId) throw new Error('projectId is required');

        const project = findProject(projectId);
        if (!project) throw new Error(`Project ${projectId} not found`);

        if (typeof payload.name === 'string' && payload.name.trim()) {
          project.name = payload.name.trim();
        }
        if (typeof payload.description === 'string') {
          project.description = payload.description.trim();
        }
        if (typeof payload.avatar === 'string') {
          const avatar = payload.avatar.trim();
          if (avatar) project.avatar = avatar;
          else delete project.avatar;
        }
        if (typeof payload.repo === 'string') {
          const repo = normalizeRepoUrl(payload.repo.trim());
          if (repo) project.repo = repo;
          else delete project.repo;
        }
        if (typeof payload.liveUrl === 'string') {
          const liveUrl = payload.liveUrl.trim();
          if (liveUrl) project.liveUrl = liveUrl;
          else delete project.liveUrl;
        }
        if (typeof payload.defaultArcSpace === 'string') {
          const space = payload.defaultArcSpace.trim();
          if (space) project.defaultArcSpace = space;
          else delete project.defaultArcSpace;
        }
        if (typeof payload.group === 'string') {
          const group = payload.group.trim();
          if (group) project.group = group;
          else delete project.group;
        }
        if (Array.isArray(payload.links)) {
          const links = [];
          for (const item of payload.links) {
            const link = sanitizeLink(item);
            if (!link) continue;
            if (!isSafeExternalUrl(link.url)) {
              throw new Error(`"${link.label}" must be an http(s) URL`);
            }
            links.push(link);
          }
          project.links = links;
        }

        if (Array.isArray(payload.services)) {
          for (const item of payload.services) {
            if (!item || !item.id) continue;
            const service = project.services.find((s) => s.id === item.id);
            if (!service) continue;

            if (typeof item.name === 'string' && item.name.trim()) {
              service.name = item.name.trim();
            }
            if (item.port !== undefined && item.port !== null && item.port !== '') {
              const portNum = parseInt(item.port, 10);
              if (!portNum || isNaN(portNum) || portNum < 1 || portNum > 65535) {
                throw new Error(`Invalid port for service ${item.id}`);
              }
              applyPortToService(service, portNum);
            }
          }
        }

        enrichProjectLinks(project);
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
        loadConfig();
        updatePortStatuses();

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, project }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (url.pathname.startsWith('/api/logs/')) {
    const serviceId = url.pathname.replace('/api/logs/', '');
    const state = serviceState.get(serviceId);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ logs: state ? state.logs : [] }));
    return;
  }

  if (url.pathname.startsWith('/api/stream/')) {
    const serviceId = url.pathname.replace('/api/stream/', '');
    const state = serviceState.get(serviceId);
    if (!state) {
      res.writeHead(404);
      res.end('Service not found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive'
    });

    state.sseClients.add(res);

    for (const line of state.logs) {
      res.write(`data: ${JSON.stringify({ line })}\n\n`);
    }

    req.on('close', () => {
      state.sseClients.delete(res);
    });
    return;
  }

  // Static File Serving
  let filePath = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404);
        res.end('Not Found');
      } else {
        res.writeHead(500);
        res.end(err.message);
      }
      return;
    }

    const ext = path.extname(filePath);
    let contentType = 'text/html';
    if (ext === '.js' || ext === '.mjs') contentType = 'application/javascript';
    if (ext === '.css') contentType = 'text/css';
    if (ext === '.json') contentType = 'application/json';
    if (ext === '.svg') contentType = 'image/svg+xml';
    if (ext === '.png') contentType = 'image/png';
    if (ext === '.ico') contentType = 'image/x-icon';
    if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
    if (ext === '.webp') contentType = 'image/webp';

    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
}));

const listenOptions = { port: Number(PORT), host: '127.0.0.1' };
server.listen(listenOptions, () => {
  startReviewWorker();
  console.log(`\n Project Dashboard running at: http://localhost:${PORT}\n`);
  startConfiguredServices(config.projects.flatMap(project => project.services), {
    enabled: id => autostart.enabled(id),
    selfPort: isSelfPort,
    running: id => Boolean(serviceState.get(id)?.child),
    portOpen: probePort,
    start: startService,
    log: appendLog,
  }).catch(err => console.error('Autostart:', err.message));
});
