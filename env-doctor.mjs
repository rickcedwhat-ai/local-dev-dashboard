import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localCoverage, templateKeys } from './env-health.mjs';

const execute = promisify(execFile);
const inputs = ['.env.example','.env','.env.local','.infisical.json','.infisical.yaml','package.json'];
const ttl = 15 * 60_000;
const retry = 60_000;
const defaultCli = process.env.SCAFFOLD_CLI ?? fileURLToPath(new URL('../scaffold/packages/cli/bin/scaffold.mjs',import.meta.url));

export async function runDoctor(directory, cli = defaultCli, timeout = 5000) {
  if (!path.isAbsolute(cli) || !path.isAbsolute(directory)) throw Error('Invalid location');
  if (!(await stat(cli)).isFile()) throw Error('CLI unavailable');
  const {stdout} = await execute(process.execPath, [cli,'env','doctor',directory,'--json'], {
    cwd:path.dirname(cli), shell:false, windowsHide:true, timeout, killSignal:'SIGKILL',
    maxBuffer:1024*1024, env:process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot} : {}
  });
  return JSON.parse(stdout);
}

// Reconstruct the result from known fields only. In particular never retain
// arbitrary diagnostics, plugin metadata, folder paths or CLI stderr.
export async function sanitizedReport(raw, directory) {
  if (raw?.version !== 1 || raw.runtime !== 'unknown') throw Error('Unsupported report');
  const {local,provider} = raw;
  const {kind, path:folder, verification} = provider;
  if (!['infisical','none','unknown','unavailable'].includes(kind) ||
      !(folder === 'unknown' || (folder === 'explicit' && kind === 'infisical')) ||
      verification !== (kind === 'none' ? 'not-applicable' : 'unverified')) throw Error('Invalid provider');
  const {state,total,present,missing} = local;
  const coverage = {state};
  if (state === 'compared') {
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(present) || present < 0 ||
        !Array.isArray(missing) || total-present !== missing.length ||
        !missing.every((name,i) => typeof name === 'string' && (!i || name > missing[i-1]))) {
      throw Error('Invalid coverage');
    }
    const expected = await templateKeys(directory);
    if (!expected || expected.size !== total || missing.some(name => !expected.has(name))) {
      throw Error('Template mismatch');
    }
    Object.assign(coverage,{total,present,missing:[...missing]});
  } else if (state !== 'no-template' && state !== 'unavailable') throw Error('Invalid local state');
  return {version:1,local:coverage,provider:{kind,path:folder,verification},runtime:'unknown'};
}

async function fingerprint(directory) {
  if (!(await stat(directory)).isDirectory()) throw Error('Unavailable project');
  const parts = await Promise.all(inputs.map(async name => {
    try {
      const s = await lstat(path.join(directory,name));
      return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs];
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }));
  return JSON.stringify(parts);
}

export class EnvDoctor {
  #entries = new Map();
  #queue = [];
  #active = 0;

  constructor({run=runDoctor, now=Date.now} = {}) {
    this.run = run;
    this.now = now;
  }

  // Reuse results across config reloads only for the same project and directory.
  sync(projects) {
    const ids = new Set(projects.map(p=>p.id));
    for (const id of this.#entries.keys()) if (!ids.has(id)) this.#entries.delete(id);
    return Promise.all(projects.map(project=>this.refresh(project,false)));
  }

  get(project) {
    const entry = this.#entries.get(project.id);
    if (!entry || entry.directory !== project.directory) return null;
    const {result} = entry;
    if (!result) return null;
    return {...result, stale:!!entry.dirty || this.now()-result.checkedAt >= ttl};
  }

  refresh(project, force=true) {
    const {id,directory} = project;
    let entry = this.#entries.get(id);
    if (!entry || entry.directory !== directory) {
      entry = {directory};
      this.#entries.set(id,entry);
    }
    if (force) entry.force = true;
    entry.pending ??= this.#drain(id,entry);
    return entry.pending;
  }

  async #drain(id,entry) {
    // Requests before the read share it. Clicks during a read may follow an
    // edit, so wait for one more pass without racing two writers to the cache.
    try {
      do {
        await this.#update(entry);
      } while (entry.force && this.#entries.get(id) === entry);
    } finally {
      entry.pending = null;
    }
  }

  async #update(entry) {
    const {directory} = entry;
    let stamp;
    try {
      if (!path.isAbsolute(directory)) throw Error();
      stamp = await fingerprint(directory);
    } catch {
      stamp = null;
    }
    const force = entry.force;
    entry.force = false;
    if (!force && entry.result) {
      if (entry.stamp !== stamp) {
        // Wait for two stable samples before inspecting an edited file.
        if (entry.candidate !== stamp) {
          entry.candidate = stamp;
          entry.dirty = true;
          return;
        }
      } else {
        entry.candidate = undefined;
        entry.dirty = entry.failed && entry.result.source === 'scaffold';
        if (this.now()-entry.attempted < (entry.failed ? retry : ttl)) return;
      }
    }
    entry.candidate = undefined;
    entry.dirty = true;
    entry.stamp = stamp;
    try {
      if (!stamp) throw Error('Unavailable project');
      const report = await this.#limited(async () => {
        entry.force = false; // Include clicks while waiting for a worker.
        return sanitizedReport(await this.run(directory),directory);
      });
      entry.result = {source:'scaffold',checkedAt:this.now(),report};
      entry.dirty = entry.failed = false;
    } catch {
      entry.failed = true;
      if (entry.result?.source !== 'scaffold') {
        const local = stamp ? await localCoverage(directory) : {state:'unavailable'};
        entry.result = {source:'local',checkedAt:this.now(),report:{local,runtime:'unknown'}};
        entry.dirty = false;
      }
    } finally {
      entry.attempted = this.now();
    }
  }

  async #limited(work) {
    if (this.#active >= 2) await new Promise(resolve=>this.#queue.push(resolve));
    else this.#active++;
    try { return await work(); }
    finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

// The widget gets a separate count-only view. Its requests cannot supply a
// new inspection path, command, or CLI location.
export async function serveEnvironment(req,res,url,projects,doctor) {
  const send = (code,body) => {
    res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(JSON.stringify(body));
  };
  const refresh = req.method === 'POST';
  if (!refresh && req.method !== 'GET') return send(405,{error:'GET or POST required'});
  if (refresh && req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    return send(415,{error:'JSON required'});
  }
  const id = url.searchParams.get('projectId');
  const directory = url.searchParams.get('projectDirectory');
  if (refresh && !id) return send(400,{error:'Project ID required'});
  const matches = projects.filter(p=>id ? p.id === id : directory && p.directory === directory);
  if (matches.length !== 1) return send(404,{error:'Unknown project'});
  const project = matches[0];
  if (refresh) await doctor.refresh(project);
  const health = doctor.get(project);
  if (health) {
    const {local} = health.report;
    const {state,total,present} = local;
    health.report = {...health.report,local:{state,total,present}};
  }
  return send(200,{id:project.id,name:project.name,envHealth:health});
}
