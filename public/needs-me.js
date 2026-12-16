// Rebuild from the current dashboard snapshot. No extra polling or PR mutations.
(function(root) {
  function repository(value) {
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/i.exec(value || '');
    return match?.[1].replace(/\.git$/i,'').toLowerCase();
  }

  function chatHref(chat) {
    if (chat.provider === 'codex' && chat.id) return 'codex://threads/' + encodeURIComponent(chat.id);
    try {
      const url = new URL(chat.openUrl);
      if (['cursor','antigravity'].includes(chat.provider) && url.protocol === chat.provider + ':') return url.href;
    } catch { /* Some editors don't provide deep links. */ }
    return null;
  }

  // Combine quiet flags and explicit chat links before ranking so a second
  // project for the same repo cannot unmute a PR or hide a request.
  function collect(projects, markFor) {
    const groups = new Map();
    for (const project of projects) {
      const repo = repository(project.repo);
      if (!repo) continue;
      for (const pr of project.prs || []) {
        if (!Number.isSafeInteger(pr.number) || pr.number < 1) continue;
        const url = 'https://github.com/' + repo + '/pull/' + pr.number;
        if (pr.url && pr.url.toLowerCase().replace(/\/$/,'') !== url) continue;
        if (!groups.has(url)) groups.set(url, {url, pr, project, marks:{}, chats:new Map()});
        const group = groups.get(url);
        if (['merged','closed'].includes(pr.state)) group.closed = true;
        const marks = markFor(project.id,pr.number);
        const active = root.DashboardPrUI.quietMarks(pr, marks);
        group.marks.quietCi ||= active.quietCi;
        group.marks.quietCr ||= active.quietCr;
        group.marks.waiting ||= marks.waiting;
        if (project.agent?.working && !project.agent.chatLinked && Number(project.agent.pr) === pr.number) group.working = true;
        for (const chat of project.prChats || project.recentChats || []) {
          if (Number(chat.pr) !== pr.number || !chat.id) continue;
          const key = chat.provider + ':' + chat.id;
          const previous = group.chats.get(key);
          if (!previous || Date.parse(chat.updatedAt) > Date.parse(previous.updatedAt)) {
            group.chats.set(key, {...chat, project});
          }
        }
      }
    }
    return groups.values();
  }

  function classify(group, crEnabled) {
    const {pr,project,url,marks} = group;
    const view = root.DashboardPrUI.prPresentation(pr,marks,{crEnabled});
    if (group.closed || view.terminal) return;
    const chats = [...group.chats.values()];
    const row = {projectId:project.id, project:project.name, number:pr.number, title:pr.title, url};
    const action = (rank, reason, label, path='') => ({...row, rank, reason, label, href:url+path});
    const progress = reason => ({...action(100,reason,'Open PR'), quiet:true});
    const waiting = chats.filter(c => c.status?.state === 'waiting');
    if (waiting.length) {
      const links = waiting.map(chat=>({href:chatHref(chat), title:chat.title || chat.provider}));
      return {...action(0,waiting.some(c=>c.status.reason==='approval')?'Approval requested':'Input requested','Open chat'),
        chats:links, projectId:waiting[0].project.id, project:waiting[0].project.name};
    }
    if (group.working || chats.some(c=>c.status?.state === 'working')) return progress('Agent working');
    if (pr.draft || pr.soak) return progress(view.ciLabel);
    if (marks.waiting) return progress('Waiting on author');
    if (pr.partialReason) return progress('Partial status');
    if (view.stale) return progress(pr.staleReason ? 'Updates paused' : 'Stale status');

    const block = view.mergeBlock;
    const cr = pr.cr || {};
    const showReview = view.showCr && !view.quietCr;
    if (showReview && cr.state === 'autofixing') return progress('Autofix running');
    if (block?.kind === 'conflicts') return action(1,block.label,'View conflicts',block.path);
    if (showReview && ['actionable','leftover','delivery'].includes(cr.state)) {
      if (cr.state === 'delivery') return action(2,view.strip,'Inspect fix');
      return action(2,'CodeRabbit feedback','Read feedback');
    }
    if (view.ci === 'failing') return action(3,view.ciLabel,'View checks','/checks');
    if (view.ci === 'automerge-blocked') return action(4,view.ciLabel,'View checks','/checks');
    if (showReview && view.retry?.active) return progress(view.retry.text);
    if (showReview && view.retry && cr.reviewRetry?.state === 'failed') return action(5,'Review retry failed','Inspect PR');
    if (showReview && cr.state === 'reviewing') return progress('Review running');
    if (view.ci === 'running') return progress(view.ciLabel);
    if (block) {
      const label = {review:'Review diff', changes:'Read requests', behind:'Inspect branch', blocked:'Inspect rules'};
      return action(6,block.label,label[block.kind],block.path);
    }
    if (showReview && cr.state === 'limited') return progress('Review rate limited');
    if (view.quietCi || view.quietCr) return progress('Quieted');
    if (view.canMerge) return action(7,'Ready to merge','Inspect PR');
    return progress('Open');
  }

  function build(projects, markFor=()=>({}), crEnabled=true) {
    const rows = [...collect(projects,markFor)].map(group=>classify(group,crEnabled)).filter(Boolean);
    rows.sort((a,b)=>a.rank-b.rank || a.project.localeCompare(b.project) || b.number-a.number);
    return {needs:rows.filter(row=>!row.quiet), other:rows.filter(row=>row.quiet)};
  }

  function markup(inbox, escape, avatarFor = () => '') {
    const card = row => {
      const project = escape(row.projectId);
      const link = (href,label) => `<a href="${escape(href)}" data-github="${project}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>`;
      const actions = row.chats ? row.chats.map(chat=>chat.href
        ? `<a href="${escape(chat.href)}" title="${escape(chat.title)}">${escape(row.chats.length>1?chat.title:row.label)}</a>`
        : `<span>${escape(chat.title)} · Link unavailable</span>`).join('') : link(row.href,row.label);
      return `<li class="inbox-row">
        <div class="inbox-pr">
          <div class="inbox-avatar" aria-hidden="true">${avatarFor(row.projectId)}</div>
          <button type="button" data-project="${project}" data-number="${row.number}" title="Show PR in project">${escape(row.project)} · #${row.number}</button>
          ${link(row.url,row.title || 'Untitled pull request')}
        </div>
        <span class="inbox-reason">${escape(row.reason)}</span>
        <div class="inbox-next">${actions}</div>
      </li>`;
    };
    const list = rows => `<ul>${rows.map(card).join('')}</ul>`;
    return `<section><h2>Needs me <span>${inbox.needs.length}</span></h2>
      ${inbox.needs.length ? list(inbox.needs) : '<p>No pull requests need your attention.</p>'}</section>
      ${inbox.other.length ? `<section class="inbox-other"><h2>In progress &amp; quiet <span>${inbox.other.length}</span></h2>${list(inbox.other)}</section>` : ''}`;
  }

  root.PrInbox = {build,markup};
})(globalThis);
