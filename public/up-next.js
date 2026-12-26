const storageKey = 'dev-dashboard-up-next-v1';
const pageSize = 50;

// Persist only stable references. Titles, assignees and labels stay in memory.
export function readQueue(raw) {
  try {
    const keys = JSON.parse(raw);
    return [...new Set(keys.filter(key => typeof key === 'string' &&
      /^[\w-]+\/(?!\.{1,2}#)[\w.-]+#[1-9]\d*$/.test(key)))];
  } catch { return []; }
}

export function move(keys, key, index) {
  if (!keys.includes(key)) return keys;
  const next = keys.filter(k => k !== key);
  next.splice(Math.max(0,index),0,key);
  return next;
}

export function moveRelative(keys, key, target, after) {
  if (!keys.includes(key) || key === target || !keys.includes(target)) return keys;
  const index = keys.filter(k=>k!==key).indexOf(target);
  return move(keys,key,index+Number(after));
}

// Apply an intent to the latest order under an origin-wide lock. Never replay
// the whole snapshot from a tab whose storage event may still be queued.
export function editQueue(locks, storage, change) {
  const commit = () => {
    const next = change(readQueue(storage.getItem(storageKey)));
    storage.setItem(storageKey,JSON.stringify(next));
    return next;
  };
  return locks ? locks.request(storageKey,commit) : commit();
}

export function currentProject(projects, repo) {
  return projects.find(p => p.id === repo.id && p.repoSlug === repo.slug);
}

export function filtersFor(repos) {
  const labels = new Map();
  let mine = 0;
  for (const {issues} of repos) for (const issue of issues) {
    if (issue.mine) mine++;
    for (const name of issue.labels) labels.set(name.toLowerCase(), name);
  }
  return [['','All open'], ['mine','Assigned to me ('+mine+')'],
    ...[...labels].sort(([a],[b])=>a.localeCompare(b)).map(([key,name])=>['label:'+key,name])];
}

export function issueLists(repos, keys, {search='', project='', filter=''}={}) {
  const bySlug = new Map(repos.map(repo => [repo.slug,repo]));
  const open = new Map();
  for (const repo of repos) {
    for (const issue of repo.issues) {
      const key = repo.slug+'#'+issue.number;
      open.set(key,{...issue,key,repo});
    }
  }
  const queue = keys.map(key => {
    const issue = open.get(key);
    open.delete(key);
    if (issue) return issue;
    const [slug,number] = key.split('#');
    const repo = bySlug.get(slug);
    // An incomplete fetch cannot establish closure. Even confirmed absences
    // stay removable so a transient outage or repo rename never loses order.
    const title = !repo || repo.problem ? 'Issue unavailable' : 'No longer listed as open';
    return {key,repo:repo || {slug,name:slug},number,title,labels:[],unavailable:true};
  });
  const needle = search.trim().toLowerCase();
  const available = [...open.values()].filter(issue => {
    if (project && issue.repo.slug !== project) return false;
    if (filter === 'mine' && !issue.mine) return false;
    if (filter.startsWith('label:') && !issue.labels.some(l => l.toLowerCase()===filter.slice(6))) return false;
    return [issue.title,issue.key,issue.repo.name,...issue.labels].join(' ').toLowerCase().includes(needle);
  }).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
  return {queue,available};
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

export function createUpNext({openIssue,selectProject,avatar,showToast,projects}) {
  const get = id => document.getElementById(id);
  const queue = get('next-queue'), pool = get('next-available');
  const search = get('next-search'), project = get('next-project'), filter = get('next-filter');
  const refreshButton = get('next-refresh'), updated = get('next-updated'), warning = get('next-warning');
  let repos = [], keys = [], loaded = false, failed = false, limit = pageSize;
  let states={}, saving=false, displayedVersion;
  const review=get('next-review');
  const state=()=>states[project.value];
  function repoFilters() {
    const selected=filter.value;
    const options=filtersFor(repos.filter(r=>r.slug===project.value));
    filter.replaceChildren(...options.map(([value,name])=>new Option(name,value)));
    if(options.some(([value])=>value===selected)) filter.value=selected;
  }
  function counts() {
    get('up-next-count').textContent=Object.values(states).reduce((n,q)=>n+q.keys.length,0)||'';
    get('queue-count').textContent=keys.length;
    const tabs=get('next-tabs');
    tabs.replaceChildren();
    for(const option of project.options) {
      const repo=repos.find(r=>r.slug===option.value);
      if(repo) option.textContent=repo.name+' ('+(states[repo.slug]?.keys.length||0)+')';
      if(repo && states[repo.slug]?.keys.length) {
        const tab=button(option.textContent,()=>{
          project.value=repo.slug;
          project.dispatchEvent(new Event('input'));
        });
        tab.setAttribute('aria-pressed',String(project.value===repo.slug));
        tabs.append(tab);
      }
    }
  }
  async function request(body) {
    const response=await fetch('/api/up-next',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    if(!response.ok) throw Error();
    return response.json();
  }
  async function sync() {
    let legacy=[];
    try { legacy=readQueue(localStorage.getItem(storageKey)); } catch {}
    const latest=await request({action:'dashboard',legacy});
    for(const [slug,q] of Object.entries(latest)) {
      if(!states[slug] || states[slug].version<q.version) states[slug]=q;
    }
  }
  const notice=get('next-change');
  let expiry;
  function clearNotice() {
    clearTimeout(expiry);
    notice.hidden=true;
    notice.replaceChildren();
  }
  function announce(slug,next,action,delta) {
    const redo=action==='undo';
    const label={undo:'Change undone',redo:'Change restored',apply:'Order applied',dismiss:'Suggestion dismissed'}[action]
      || (delta>0?'Issue queued':delta<0?'Issue removed':'Order updated');
    notice.dataset.version=String(next.version);
    notice.hidden=false;
    notice.replaceChildren(element('span','',label),button(redo?'Redo':'Undo',()=>{
      if(project.value===slug && displayedVersion===next.version) save(null,null,redo?'redo':'undo');
    }));
    expiry=setTimeout(clearNotice,8000);
  }
  async function save(change,focus,action='edit') {
    if(saving || !state()) return;
    const slug=project.value;
    const proposed=change?.(keys);
    if(proposed && proposed.join()===keys.join()) return;
    const count=keys.length;
    clearNotice();
    saving=true;
    try {
      const next=await request({slug,version:displayedVersion,action,keys:proposed});
      if(next.version>=states[slug].version) {
        states[slug]=next;
        if(project.value===slug) announce(slug,next,action,next.keys.length-count);
      }
    } catch {
      showToast('Queue changed or unavailable. Check the latest order before retrying.');
      await sync().catch(()=>{});
    } finally { saving=false; }
    render();
    if(focus && slug===project.value) queue.children[keys.indexOf(focus)]?.querySelector('.next-grip')?.focus();
  }
  function button(text,fn) {
    const el=element('button','',text);
    el.type='button';
    el.onclick=fn;
    return el;
  }
  function showProposal(items) {
    const q=state();
    review.replaceChildren();
    review.hidden=!q?.proposal;
    if(q?.proposal) {
      const details=element('details','');
      details.append(element('summary','','Codex suggestion · Review order'),element('p','',q.proposal.reason));
      q.proposal.keys.forEach((k,i)=>{
        const old=keys.indexOf(k);
        if(old!==i) details.append(element('p','', (old+1)+' → '+(i+1)+' · #'+items[old].number+' '+items[old].title));
      });
      details.append(button('Apply order',()=>save(null,null,'apply')),button('Keep mine',()=>save(null,null,'dismiss')));
      review.append(details);
    }
  }
  function handoff(issue) {
    const chats=currentProject(projects(),issue.repo)?.recentChats?.filter(c=>c.provider==='codex' && c.openUrl?.startsWith('codex://threads/'))||[];
    const select=element('select','');
    for(const c of chats) select.add(new Option(c.title+' · '+c.status,c.openUrl));
    const prompt='Work on https://github.com/'+issue.repo.slug+'/issues/'+issue.number+'. Read the issue, check existing work, implement and test the change, then open a PR for review.';
    review.hidden=false;
    review.replaceChildren(element('strong','','Start in Codex'),element('p','',prompt));
    if(chats.length) review.append(select);
    review.append(button(chats.length?'Copy & open chat':'Copy instructions',async()=>{
      try { await navigator.clipboard.writeText(prompt); }
      catch { return showToast('Could not copy instructions.'); }
      if(select.value) location.href=select.value;
      else showToast('Copied instructions');
    }),button('Back',()=>render()));
  }

  function row(issue, index) {
    const {key, repo, number, labels} = issue;
    const title = !loaded && !failed ? 'Loading issue…' : issue.title;
    const queued = index !== undefined;
    const li = element('li','next-row');
    li.dataset.key = key;
    const addButton = (parent, action, text, label, fn) => {
      const button = element('button',action,text);
      button.type = 'button';
      button.title = label;
      button.setAttribute('aria-label',label+' '+key);
      button.onclick = fn;
      parent.append(button);
      return button;
    };
    if (queued) {
      li.draggable = true;
      const grip = element('button','next-grip','⠿');
      grip.setAttribute('aria-label','Reorder '+key+' with up and down keys');
      grip.onkeydown=e=>{
        if(!['ArrowUp','ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const target=index+(e.key==='ArrowUp'?-1:1);
        if(keys[target]) save(list=>move(list,key,target),key);
      };
      li.append(grip,element('span','next-rank',index+1));
    }
    const badge = element('span','next-avatar');
    badge.innerHTML = avatar(currentProject(projects(),repo)?.id,repo.name);
    const body = element('div','next-body');
    const link = element('a','next-title',title);
    link.href = 'https://github.com/'+repo.slug+'/issues/'+number;
    link.target = '_blank';
    link.rel = 'noopener';
    link.draggable = false;
    function route(event, action) {
      if (currentProject(projects(),repo)) return action();
      event.preventDefault();
      showToast('Project mapping changed. Refresh issues before opening this item.');
    }
    if (repo.id) link.onclick = event => route(event,()=>openIssue(event,repo.id,link.href));
    if (issue.unavailable) li.classList.add('unavailable');
    const meta = element('div','next-meta');
    if (repo.id) addButton(meta,'next-jump',repo.name,'Show project',event=>route(event,()=>selectProject(repo.id)));
    else meta.append(element('span','',repo.name));
    meta.append(element('span','next-number','#'+number));
    if (issue.mine) meta.append(element('span','next-mine','Assigned to me'));
    for (const label of labels.slice(0,2)) meta.append(element('span','next-label',label));
    body.append(link,meta);
    li.append(badge,body);
    if (queued) {
      const actions = element('div','next-actions');
      if(!issue.unavailable) addButton(actions,'next-start','Codex','Prepare Codex task',()=>handoff(issue));
      addButton(actions,'remove','×','Remove from queue',()=>save(list=>list.filter(k=>k!==key)));
      li.append(actions);
    } else {
      addButton(li,'next-add','+ Queue','Add to queue',()=>save(list=>list.includes(key) ? list : [...list,key]));
    }
    return li;
  }

  function render(onlyPool=false) {
    if(!onlyPool) {
      keys=state()?.keys||[];
      displayedVersion=state()?.version;
      if(notice.dataset.version!==String(displayedVersion))clearNotice();
    }
    const lists = issueLists(repos,keys,{search:search.value, project:project.value, filter:filter.value});
    if (!onlyPool) {
      counts();
      showProposal(lists.queue);
      queue.replaceChildren(...lists.queue.map((item,index)=>row(item,index)));
      if (!keys.length) queue.append(element('li','next-empty','Choose + Queue on an issue to make it your next priority.'));
    }
    get('available-count').textContent = lists.available.length;
    pool.replaceChildren(...lists.available.slice(0,limit).map(item=>row(item)));
    if (lists.available.length > limit) {
      const more = element('li','next-empty');
      const button = element('button','','Show more');
      button.onclick = () => { limit += pageSize; render(true); };
      more.append(button);
      pool.append(more);
    }
    if (!lists.available.length) pool.append(element('li','next-empty',
      !loaded ? (failed ? 'Issues unavailable.' : 'Waiting for GitHub issues…') : !repos.length ? 'No GitHub repositories registered.'
      : search.value || project.value || filter.value ? 'No issues match these filters.' : 'No more issues available.'));
  }

  for(const input of [project,filter,search]) input.oninput=()=>{
    limit=pageSize;
    if(input===project) { clearNotice(); filter.value=''; search.value=''; repoFilters(); }
    render(input!==project);
    pool.scrollTop=0;
  };
  async function syncVisible(){
    if(!loaded || dragged || saving || get('up-next-view').hidden) return;

    try {
      await sync();
      if(saving||dragged)return;
      if(displayedVersion!==state()?.version) render();
      else counts();
    } catch { updated.textContent='Queue sync unavailable'; }
  }
  setInterval(syncVisible,15000);

  let dragged, marker;
  function clearDrag() {
    dragged?.classList.remove('dragging');
    marker?.classList.remove('before','after');
    dragged = marker = null;
  }
  queue.ondragstart = event => {
    dragged = event.target.closest('[data-key]');
    if (!dragged) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain',dragged.dataset.key);
    dragged.classList.add('dragging');
  };
  queue.ondragover = event => {
    if (!dragged) return;
    event.preventDefault();
    marker?.classList.remove('before','after');
    marker = event.target.closest('[data-key]') || queue.lastElementChild;
    const rect = marker.getBoundingClientRect();
    marker.classList.add(event.clientY < rect.top+rect.height/2 ? 'before':'after');
  };
  queue.ondragend = clearDrag;
  queue.ondrop = event => {
    if (!dragged || !marker) return;
    event.preventDefault();
    const key = dragged.dataset.key;
    const target = marker.dataset.key, after = marker.classList.contains('after');
    clearDrag();
    save(list=>moveRelative(list,key,target,after));
  };

  async function refresh(force=false) {
    if (refreshButton.disabled) return;
    refreshButton.disabled = true;
    failed = false;
    updated.textContent = 'Loading issues…';
    if (!loaded) render();
    try {
      const response = await fetch('/api/open-issues'+(force?'?refresh=1':''));
      if (!response.ok) throw Error();
      repos = (await response.json()).repos;
      await sync();
      loaded = true;
      const previous = project.value;
      project.replaceChildren();
      for (const repo of [...repos].sort((a,b)=>a.name.localeCompare(b.name))) {
        project.add(new Option(repo.name,repo.slug));
      }
      if (repos.some(r=>r.slug===previous)) project.value = previous;
      repoFilters();
      const times = repos.map(r=>r.checkedAt).filter(Boolean);
      const checked = times.length ? Math.min(...times) : null;
      updated.textContent = checked ? 'Checked '+new Date(checked).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}) : '';
      const missed = repos.filter(r=>['rate-limit','unavailable','paused'].includes(r.problem));
      const notices = [];
      const denied = repos.filter(r=>r.problem==='denied');
      if (denied.length) notices.push('Check GitHub access for '+denied.map(r=>r.name).join(', ')+'.');
      if (missed.length) {
        const reason = missed.some(r=>r.problem==='rate-limit') ? 'GitHub rate limit reached.' : 'Could not refresh issues.';
        notices.push(reason+' Results may be incomplete or stale for '+missed.map(r=>r.name).join(', ')+'.');
      }
      const limited = repos.filter(r=>r.problem==='limit');
      if (limited.length) notices.push('Showing the latest 1,000 issues for '+limited.map(r=>r.name).join(', ')+'.');
      warning.textContent = notices.join(' ');
      warning.hidden = !notices.length;
      render();
    } catch {
      failed = true;
      if (!loaded) render();
      updated.textContent = '';
      warning.hidden = false;
      warning.textContent = 'Could not load issues. Your queue is unchanged. Try refreshing again.';
    } finally {
      refreshButton.disabled = false;
    }
  }
  refreshButton.onclick = () => refresh(true);
  return {refresh,syncVisible};
}
