import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ServiceAutostart, startConfiguredServices} from './service-autostart.mjs';
import { isLocalDashboardRequest } from './local-request.mjs';

test('opt-in is off by default, persists across starts, and can be turned off', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-autostart-test-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const file = path.join(dir,'prefs.json');
  const settings = new ServiceAutostart(file);
  assert.equal(settings.enabled('dev'),false);
  assert.equal(fs.existsSync(file),false);
  settings.set('dev',true);
  assert.equal(new ServiceAutostart(file).enabled('dev'),true);
  assert.throws(() => settings.set('dev','false'),/invalid/i);
  settings.set('dev',false);
  assert.equal(new ServiceAutostart(file).enabled('dev'),false);
  fs.writeFileSync(file,'invalid');
  const corrupt = new ServiceAutostart(file);
  assert.equal(corrupt.enabled('dev'),false);
  assert.throws(() => corrupt.set('dev',true),/refusing/i);
  assert.equal(fs.readFileSync(file,'utf8'),'invalid');
});

test('only local, same-origin requests can change the setting', () => {
  const headers = {host:'localhost:4000',origin:'http://localhost:4000','sec-fetch-site':'same-origin'};
  const req = {headers,socket:{remoteAddress:'::ffff:127.0.0.1'}};
  assert.equal(isLocalDashboardRequest(req,4000),true);
  assert.equal(isLocalDashboardRequest({...req,headers:{...headers,origin:'http://invalid.test'}},4000),false);
  assert.equal(isLocalDashboardRequest({...req,headers:{...headers,host:'invalid.test:4000'}},4000),false);
  assert.equal(isLocalDashboardRequest({...req,headers:{...headers,'sec-fetch-site':'cross-site'}},4000),false);
  assert.equal(isLocalDashboardRequest({...req,socket:{remoteAddress:'10.0.0.2'}},4000),false);
});

test('startup skips disabled, occupied, duplicated and dashboard ports, and continues after failures',async () => {
  const calls = [];
  const logs = [];
  const services = [
    {id:'disabled',port:5000},{id:'self',port:4000},{id:'running',port:5001},
    {id:'occupied',port:5002},{id:'broken',port:5003},{id:'enabled',port:5004},
    {id:'same-port',port:5004},{id:'no-port'},
  ];
  await startConfiguredServices(services,{
    enabled:id => id !== 'disabled',
    selfPort:p => p === 4000,
    running:id => id === 'running',
    portOpen:async p => p === 5002,
    start:id => { calls.push(id); if(id === 'broken') throw new Error('missing directory'); },
    log:(id,message) => logs.push([id,message]),
  });
  assert.deepEqual(calls,['broken','enabled','no-port']);
  assert.ok(logs.some(([id,m]) => id === 'occupied' && m.includes('in use')));
  assert.ok(logs.some(([id,m]) => id === 'broken' && m.includes('missing directory')));
  assert.ok(logs.some(([id,m]) => id === 'same-port' && m.includes('in use')));
});
