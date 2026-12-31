import os from 'node:os';
import path from 'node:path';
const IS_WIN = process.platform === 'win32';

export function buildChildEnv(extra = {}) {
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
