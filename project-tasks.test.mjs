import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { ProjectTasks, serveTasks } from './project-tasks.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-tasks-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const manifest = path.join(directory, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({scripts:{
    'test:unit':'private script', build:'build', extra:'not allowed', '--version':'invalid'
  }}));
  const project = {id:'app', directory, taskScripts:['test:unit','build']};
  const children = [];
  let clock = 0;
  const tasks = new ProjectTasks({now:()=>clock, launch:(command,args,options)=>{
    const child = Object.assign(new EventEmitter(), {stdout:new PassThrough(), stderr:new PassThrough()});
    children.push({child,command,args,options});
    return child;
  }});
  const advance = ms => { clock += ms; };
  return {tasks,project,children,advance,manifest};
}

test('only allowed scripts in the current project manifest can run', t => {
  const {tasks,project,children,manifest} = fixture(t);
  assert.deepEqual(tasks.list({...project,taskScripts:undefined}), []);
  project.taskScripts.push('build','missing','--version','x;echo hi',{},null);
  assert.deepEqual(tasks.list(project).map(t=>t.id), ['test:unit','build','missing']);
  assert.equal(tasks.list(project)[2].unavailable, 'Missing script');
  for (const id of ['extra','missing','--version','x;echo hi','toString']) {
    assert.throws(()=>tasks.start(project,id));
  }
  fs.writeFileSync(manifest, JSON.stringify({scripts:{}}));
  assert.throws(()=>tasks.start(project,'build'), /Missing script/);
  fs.writeFileSync(manifest, 'bad json');
  assert.throws(()=>tasks.start(project,'build'), /Cannot read/);
  assert.equal(children.length, 0);
});

test('run lock, output and status are isolated by project and run, without exposing logs in status', t => {
  const {tasks,project,children,advance} = fixture(t);
  const other = {...project,id:'other'};
  const id = 'test:unit';
  const run = tasks.start(project,id);
  assert.equal(run.state,'running');
  assert.throws(()=>tasks.start(project,id), /already running/);
  tasks.start(other,id);
  const {command,args,options,child} = children[0];
  assert.deepEqual([command,args,options.cwd], ['npm',['run',id],project.directory]);
  assert.equal(options.shell,process.platform === 'win32');
  child.stdout.write('private output\n');
  child.stderr.write('\x1b[31mproblem\x1b[0m');
  advance(320);
  child.emit('close',2,null);
  const logs = tasks.logs(project,id,run.runId);
  assert.equal(logs.output,'private output\nproblem');
  assert.equal(logs.exitCode,2);
  assert.equal(logs.durationMs,320);
  assert.equal(tasks.list(project)[0].state,'failed');
  assert.equal(tasks.list(other)[0].state,'running');
  assert.doesNotMatch(JSON.stringify(tasks.list(project)), /private|problem/);
  assert.throws(()=>tasks.logs(other,id,run.runId));
  const next = tasks.start(project,id);
  assert.throws(()=>tasks.logs(project,id,run.runId));
  children.at(-1).child.stdout.write('a'.repeat(70000) + 'last');
  children.at(-1).child.emit('close',0,null);
  const done = tasks.logs(project,id,next.runId);
  assert.equal(done.state,'succeeded');
  assert.equal(done.truncated,true);
  assert.equal(done.output.length,65536);
  assert.match(done.output,/last$/);
  tasks.prune([other]);
  assert.equal(tasks.list(project)[0].state,'idle');
  assert.equal(tasks.list(other)[0].state,'running');
});

test('launch errors and signals are failures and release the run lock', t => {
  const {tasks,project,children} = fixture(t);
  const first = tasks.start(project,'build');
  children[0].child.emit('error', Error('private details'));
  children[0].child.emit('close',-2,null);
  const result = tasks.logs(project,'build',first.runId);
  assert.equal(result.state,'failed');
  assert.equal(result.exitCode,null);
  assert.doesNotMatch(result.output,/private/);
  tasks.start(project,'build');
  children[1].child.emit('close',null,'SIGTERM');
  assert.equal(tasks.list(project)[1].signal,'SIGTERM');
  tasks.launch = () => { throw Error('unable to spawn'); };
  assert.equal(tasks.start(project,'build').state,'failed');
});

test('task endpoints accept identifiers only and recheck configuration for logs',async t=>{
  const {tasks,project,children} = fixture(t);
  async function call(body, url='/api/task-run', type='application/json') {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    req.method = body ? 'POST' : 'GET';
    req.headers = {'content-type':type};
    const res = {writeHead(code,headers) {
      this.code=code;
      assert.equal(headers['Cache-Control'],'no-store');
    }, end(data){this.data=JSON.parse(data);}};
    await serveTasks(req,res,new URL(url,'http://localhost'),tasks,id=>id===project.id ? project : null);
    return res;
  }
  const input={projectId:'app',taskId:'build'};
  assert.equal((await call(null)).code,405);
  assert.equal((await call(input,undefined,'text/plain')).code,415);
  assert.equal((await call({...input,args:['--flag']})).code,400);
  assert.equal((await call({...input,projectId:'unknown'})).code,404);
  assert.equal((await call({...input,taskId:'extra'})).code,404);
  const response=await call(input);
  assert.equal(response.code,202);
  assert.equal((await call(input)).code,409);
  assert.equal(children.length,1);
  const url='/api/task-logs?'+new URLSearchParams({...input,runId:response.data.runId});
  assert.equal((await call(null,url)).code,200);
  project.taskScripts=[];
  assert.equal((await call(null,url)).code,404);
});

test('task tab is opt-in, follows saved preferences and recovers when removed',()=>{
  const html=fs.readFileSync(new URL('./public/index.html',import.meta.url),'utf8');
  const ctx=vm.createContext({localStorage:{getItem:()=>null,setItem(){}},escapeHtml:s=>s});
  vm.runInContext(html.slice(html.indexOf('const PROJECT_TAB_KEY'),html.indexOf('function chooseProjectTab')),ctx);
  vm.runInContext(html.slice(html.indexOf('function taskStatus('),html.indexOf("document.getElementById('main-body').addEventListener")),ctx);
  const project={id:'app',tasks:[{id:'build',state:'failed',exitCode:2,durationMs:2400,runId:'sample'}]};
  const counts={processes:0,chats:0,links:0,tasks:1};
  assert.equal(ctx.projectTab(project,counts),'tasks');
  assert.match(ctx.tasksPanelHtml(project),/Failed · Exit 2 · 2.4 s/);
  assert.equal(ctx.projectTab(project,{...counts,processes:2}),'tasks');
  assert.equal(ctx.projectTab({id:'app'},counts),'processes');
  assert.equal(vm.runInContext('visibleProjectTabs({}).length',ctx),3);
});
