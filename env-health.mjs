import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

const maxBytes = 256 * 1024;
const unreadable = {state:'unavailable'};

// Scan assignment prefixes only. Skip entire quoted values so an assignment
// embedded in a multiline credential cannot become a key or reach the UI.
function keys(text) {
  const result = new Set();
  const prefix = /[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=[ \t]*/y;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    prefix.lastIndex = pos;
    const match = prefix.exec(text);
    if (match) {
      // Detach the identifier from the input. A substring can otherwise
      // retain the entire template in the cached list of missing names.
      result.add(Buffer.from(match[1], 'ascii').toString('ascii'));
      pos = prefix.lastIndex;
      const quote = text[pos];
      if (quote === '"' || quote === "'" || quote === '`') {
        pos++;
        while (pos < text.length && text[pos] !== quote) {
          pos += text[pos] === '\\' ? 2 : 1;
        }
        if (pos >= text.length) throw Error('Incomplete quoted assignment');
        pos++;
      }
    }
    const end = text.indexOf('\n', pos);
    if (end < 0) break;
    pos = end + 1;
  }
  return result;
}

async function metadata(directory, name) {
  const file = path.join(directory, name);
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) throw Error('Unsupported env file');
    return {file, stamp:[stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]};
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readKeys(info) {
  if (!info) return new Set();
  const handle = await open(info.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Error('Unsupported env file');
    const data = await handle.readFile('utf8');
    if (data.includes('\0')) throw Error('Unsupported env file');
    return keys(data);
  } finally {
    await handle.close();
  }
}

// Use the configuration object's lifetime. Re-registering an id with a new
// directory never inherits an old result. No file contents or local keys
// are kept between checks, and a status request never touches these files.
export class EnvHealth {
  #results = new WeakMap();
  #pending = new WeakSet();

  get(project) {
    return this.#results.get(project)?.summary ?? null;
  }

  async refresh(project) {
    const {directory} = project;
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || this.#pending.has(project)) return;
    this.#pending.add(project);
    try {
      const example = await metadata(directory, '.env.example');
      if (!example) {
        this.#results.delete(project);
        return;
      }
      const local = await Promise.all(['.env','.env.local'].map(name => metadata(directory,name)));
      const stamp = JSON.stringify([example,...local].map(info => info?.stamp));
      if (stamp === this.#results.get(project)?.stamp) return;

      const expected = await readKeys(example);
      let summary = null;
      if (expected.size) {
        const [base, override] = await Promise.all(local.map(readKeys));
        const missing = [...expected].filter(name => !base.has(name) && !override.has(name));
        summary = {state:missing.length ? 'missing' : 'ok', total:expected.size, missing};
      }
      this.#results.set(project, {stamp,summary});
    } catch {
      // An unreadable input is not evidence that a project is missing keys.
      this.#results.set(project, {summary:unreadable});
    } finally {
      this.#pending.delete(project);
    }
  }
}
