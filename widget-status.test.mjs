import test from 'node:test';
import assert from 'node:assert/strict';
import {widgetProject} from './widget-status.mjs';

test('widget reads reuse decorated PRs and limit chat work to Workspace',()=>{
  const project={id:'p',name:'Project',repo:'repo',services:[{recentLogs:['log']}],directory:'private'};
  const prs=[{number:2,cr:{state:'reviewing'},codexBusy:true}],chats=[{id:'thread'}];
  const args=[project,'o/p',prs,chats];
  const card=widgetProject('cards',...args);
  assert.deepEqual(card,{id:'p',name:'Project',repo:'repo',repoSlug:'o/p',prs});
  const workspace=widgetProject('workspace',...args,{
    forPullRequests(id,rows,recent){
      assert.equal(id,'p');assert.equal(rows,prs);assert.equal(recent,chats);
      return ['linked'];
    }
  },id=>({id}));
  assert.deepEqual(workspace,{...card,agent:{id:'p'},recentChats:chats,prChats:['linked']});
  for(const view of [undefined,'other'])assert.equal(widgetProject(view,...args),null);
});
