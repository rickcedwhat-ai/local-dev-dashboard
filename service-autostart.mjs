import fs from 'node:fs';

export class ServiceAutostart {
  constructor(file) {
    this.file = file;
    this.ids = new Set();
    this.readError = null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data) || data.some(id => typeof id !== 'string')) {
        throw new Error('Expected an array of service IDs');
      }
      this.ids = new Set(data);
    } catch (err) {
      if (err.code !== 'ENOENT') this.readError = err;
    }
  }
  enabled(id) {
    return this.ids.has(id);
  }
  set(id, enabled) {
    if (this.readError) throw new Error('Could not read saved autostart settings; refusing to overwrite them');
    if (typeof id !== 'string' || !id || typeof enabled !== 'boolean') throw new Error('Invalid autostart setting');
    if (this.enabled(id) === enabled) return;
    const next = new Set(this.ids);
    if (enabled) next.add(id);
    else next.delete(id);
    const temporary = this.file + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify([...next].sort(), null, 2) + '\n', {mode: 0o600});
      fs.renameSync(temporary, this.file);
      this.ids = next;
    } finally {
      fs.rmSync(temporary, {force: true});
    }
  }
}

export async function startConfiguredServices(services, {enabled, selfPort, running, portOpen, start, log}) {
  const startedPorts = new Set();
  for (const service of services) {
    if (!enabled(service.id) || running(service.id) || selfPort(service.port)) continue;
    const port = Number(service.port);
    try {
      if (port && (startedPorts.has(port) || await portOpen(port))) {
        log(service.id, 'Autostart skipped: port ' + port + ' is in use.');
        continue;
      }
      if (!enabled(service.id) || running(service.id)) continue;
      log(service.id, 'Starting automatically when the dashboard starts.');
      await start(service.id);
      if (port) startedPorts.add(port);
    } catch (err) {
      log(service.id, 'Autostart failed: ' + err.message);
    }
  }
}
