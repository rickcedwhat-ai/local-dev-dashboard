import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const MAX_OUTPUT = 64 * 1024;
const taskKey = (project, id) => JSON.stringify([project.id, project.directory, id]);
const invalid = (status, message) => Object.assign(new Error(message), {status});

function configured(project) {
  if (!Array.isArray(project?.taskScripts)) return [];
  // Only script identifiers, never options, shell fragments or command lines.
  return [...new Set(project.taskScripts.filter(id =>
    typeof id === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/.test(id)))];
}

function scripts(project) {
  try {
    if (!path.isAbsolute(project.directory)) return null;
    const {scripts} = JSON.parse(readFileSync(path.join(project.directory, 'package.json'), 'utf8'));
    return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts : {};
  } catch {
    return null;
  }
}

function summary(run) {
  const {id, runId, state, startedAt, durationMs, exitCode, signal} = run;
  return {id, runId, state, startedAt, durationMs, exitCode, signal};
}

export class ProjectTasks {
  constructor({launch = spawn, env = () => process.env, now = Date.now} = {}) {
    this.launch = launch;
    this.env = env;
    this.now = now;
    this.runs = new Map();
  }

  list(project) {
    const ids = configured(project);
    if (!ids.length) return [];
    const available = scripts(project);
    return ids.map(id => {
      const run = this.runs.get(taskKey(project, id));
      const unavailable = !available ? 'Cannot read package.json' :
        !Object.hasOwn(available, id) || typeof available[id] !== 'string' || !available[id].trim()
          ? 'Missing script' : null;
      return {...(run ? summary(run) : {id, state:'idle'}), unavailable};
    });
  }

  // Drop old results when a project or its allowlist changes. Keep the lock
  // on an in-flight task if it is removed and then added back during a run.
  prune(projects) {
    const keys = new Set(projects.flatMap(p => configured(p).map(id => taskKey(p,id))));
    for (const [key,run] of this.runs) {
      if (!keys.has(key) && run.state !== 'running') this.runs.delete(key);
    }
  }

  start(project, id) {
    // Re-read the manifest at the point of execution, even for a stale tab.
    const task = this.list(project).find(row => row.id === id);
    if (!task) throw invalid(404, 'Task is not configured for this project.');
    if (task.state === 'running') throw invalid(409, 'This task is already running.');
    if (task.unavailable) throw invalid(409, task.unavailable);
    const run = {id, runId:randomUUID(), state:'running', startedAt:this.now(),
      durationMs:null, exitCode:null, signal:null, output:'', truncated:false};
    this.runs.set(taskKey(project, id), run);
    const append = chunk => {
      const text = run.output + chunk;
      if (text.length > MAX_OUTPUT) run.truncated = true;
      run.output = text.slice(-MAX_OUTPUT);
    };
    const finish = (code, signal) => {
      if (run.state !== 'running') return;
      run.durationMs = Math.max(0, this.now() - run.startedAt);
      run.exitCode = code;
      run.signal = signal;
      run.state = code === 0 && !signal ? 'succeeded' : 'failed';
    };
    const failed = () => {
      append('Could not launch npm. Check the project directory and PATH.\n');
      finish(null, null);
    };
    try {
      // npm is a .cmd shim on Windows. Both arguments are fixed or restricted
      // to the validated script name, including on that platform.
      const child = this.launch('npm', ['run', task.id], {
        cwd:project.directory, env:this.env(), shell:process.platform === 'win32',
        windowsHide:true, stdio:['ignore','pipe','pipe']
      });
      child.once('error', failed);
      child.once('close', finish);
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', append);
      }
    } catch { failed(); }
    return summary(run);
  }

  logs(project, id, runId) {
    const run = configured(project).includes(id) && this.runs.get(taskKey(project,id));
    if (!run || run.runId !== runId) throw invalid(404, 'This run is no longer available.');
    return {...summary(run), output:stripVTControlCharacters(run.output), truncated:run.truncated};
  }
}

export async function serveTasks(req, res, url, tasks, findProject) {
  const send = (status, data) => {
    res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  };
  try {
    if (url.pathname === '/api/task-logs') {
      if (req.method !== 'GET') return send(405, {error:'GET required'});
      const params = url.searchParams;
      return send(200, tasks.logs(findProject(params.get('projectId')), params.get('taskId'), params.get('runId')));
    }
    if (req.method !== 'POST') return send(405, {error:'POST required'});
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return send(415, {error:'JSON required'});
    }
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return send(413, {error:'Task request too large.'});
    }
    const input = JSON.parse(body);
    if (typeof input?.projectId !== 'string' || typeof input.taskId !== 'string' ||
        Object.keys(input).length !== 2) return send(400, {error:'Expected projectId and taskId.'});
    return send(202, tasks.start(findProject(input.projectId), input.taskId));
  } catch (error) {
    if (error.status) return send(error.status, {error:error.message});
    return send(400, {error:'Invalid task request.'});
  }
}
