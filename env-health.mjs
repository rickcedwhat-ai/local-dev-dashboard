import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

const maxBytes = 256 * 1024;

// Scan assignment prefixes only. Skip entire quoted values so an assignment
// embedded in a multiline credential cannot become a key or reach the UI.
function keys(text) {
  text = text.replace(/\r\n?/g, '\n');
  const result = new Set();
  const prefix = /[^\S\n]*(?:export[^\S\n]+)?([A-Za-z_][A-Za-z0-9_.-]*)[^\S\n]*=[^\S\n]*/y;
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    prefix.lastIndex = pos;
    const match = prefix.exec(text);
    if (!match && !/^[^\S\n]*(?:#|\n|$)/.test(text.slice(pos))) throw Error('Unsupported assignment');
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
        if (!/^[^\S\n]*(?:#|\n|$)/.test(text.slice(pos))) throw Error('Unsupported quoting');
      }
    }
    const end = text.indexOf('\n', pos);
    if (end < 0) break;
    pos = end + 1;
  }
  return result;
}

async function readKeys(directory, name) {
  const file = path.join(directory, name);
  let stat;
  try {
    stat = await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > maxBytes) throw Error('Unsupported env file');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.size > maxBytes) throw Error('Unsupported env file');
    // Bound reads even when the file grows during inspection.
    const bytes = Buffer.alloc(current.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await handle.read(bytes,offset,bytes.length-offset,null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== current.size) throw Error('Changed env file');
    const data = new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0,offset));
    if (data.includes('\0')) throw Error('Unsupported env file');
    return keys(data);
  } finally {
    await handle.close();
  }
}

// Keep the existing file-only comparison for installations without Scaffold.
// Also verify that every name a doctor reports really belongs to this template.
export async function templateKeys(directory) {
  return readKeys(directory, '.env.example');
}

export async function localCoverage(directory) {
  try {
    if (!(await lstat(directory)).isDirectory()) return {state:'unavailable'};
    const expected = await templateKeys(directory);
    if (!expected) return {state:'no-template'};
    const [base, override] = await Promise.all(['.env','.env.local'].map(name => readKeys(directory,name)));
    const missing = [...expected].filter(name => !base?.has(name) && !override?.has(name)).sort();
    return {state:'compared', total:expected.size, present:expected.size-missing.length, missing};
  } catch {
    return {state:'unavailable'};
  }
}
