// Shared by the dashboard and the Arc PR widget. No browser or network side effects.
(function(root){
const mergeBlockUI = {
      review: { label: 'Needs your review', tip: 'Checks and CodeRabbit are done — GitHub is waiting on an approving review', path: '/files' },
      changes: { label: 'Changes requested', tip: 'A reviewer requested changes — re-review or dismiss to unblock merge', path: '' },
      behind: { label: 'Behind base', tip: 'Branch must be up to date with the base branch before merging', path: '' },
      conflicts: { label: 'Conflicts', tip: 'Merge conflicts with the base branch', path: '/conflicts' },
      blocked: { label: 'Blocked', tip: 'GitHub is blocking merge (ruleset or required check) — open the PR for details', path: '' }
    };
function autoQuiet(pr) {
  return !!(pr.draft || pr.soak || ['merged','closed'].includes(pr.state));
}

// Quiet marks survive transient missing checks and pending/reviewing flaps.
// Evaluate locally too: the dashboard tab that persists cleared marks may be closed.
function quietMarks(pr, marks={}) {
  const cr=pr.cr || pr.review || {};
  const ciMark=marks.quietCi, crMark=marks.quietCr;
  const [priorState, priorCount]=String(crMark?.fp || '').split(':');
  const newFeedback = !!crMark?.fp && (
    Number(cr.actionable) > (Number(priorCount) || 0) ||
    (cr.state==='actionable' && priorState!=='actionable') ||
    (['leftover','delivery'].includes(cr.state) && !['actionable','leftover','delivery'].includes(priorState))
  );
  return {
    quietCi: !!ciMark && !(ciMark.fp && pr.ci==='passing' && ciMark.fp!=='passing'),
    quietCr: !!crMark && !newFeedback
  };
}

function mergeBlockKind(pr,marks={}) {
  const kind=pr?.mergeBlock;
  if(!kind || !Object.hasOwn(mergeBlockUI,kind) || autoQuiet(pr) || pr.mergeable) return null;
  if(kind==='conflicts')return kind;
  const {quietCi,quietCr}=quietMarks(pr,marks);
  const ciOk=quietCi || !pr.ci || pr.ci==='unknown' || pr.ci==='passing';
  const crState=pr.cr?.state || pr.review?.state || 'empty';
  return ciOk && (quietCr || crState==='clear' || crState==='empty') ? kind : null;
}

function soakLabel(soak,now) {
  if (soak.state==='ready') return 'Soak done';
  const date=new Date(soak.until);
  if (!soak.until || !Number.isFinite(date.getTime())) return 'Soaking';
  const day = date.toDateString()===new Date(now).toDateString() ? 'today'
    : date.toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'});
  return 'Soak · until '+day+' ~'+formatClock(soak.until);
}

function reviewStrip(cr,retry) {
  if (retry) return [retry.text,retry.detail].filter(Boolean).join(' · ');
  switch(cr.state) {
    case 'reviewing': return 'Review running…';
    case 'autofixing': return 'Autofix running…';
    case 'delivery': return 'Autofix delivery blocked';
    case 'leftover': return cr.tip || 'Autofix done · threads left';
    case 'error': return 'Review status needs attention';
    default: return '';
  }
}

// Both clients consume the same decisions. Keep browser actions and markup in the host.
// Both hosts use the same status rules. Never revive quiet or stale findings.
function prInsights(pr,view) {
  if(view.terminal || view.autoQuiet || view.stale || pr.partialReason || pr.available===false)return [];
  const rows=[];
  if(!view.quietCi && pr.checkSummary && ['running','failing','automerge-blocked'].includes(pr.ci)) {
    rows.push({kind:pr.ci==='running'?'running':'failure',label:view.ciLabel,detail:pr.checkSummary});
  }
  const review=pr.cr || pr.review;
  if(view.showCr && !view.quietCr && ['actionable','leftover'].includes(review?.state) &&
     pr.unresolvedCrThreads>0 && pr.reviewLocation) {
    const n=pr.unresolvedCrThreads;
    rows.push({kind:'feedback',label:n+(n===1?' finding':' findings'),detail:pr.reviewLocation});
  }
  if(rows.length<2 && pr.preview && ['live','building','stale'].includes(pr.preview.state)) {
    const state={live:'Live',building:'Building',stale:'Out of date'}[pr.preview.state];
    rows.push({kind:'preview',label:'Preview',detail:[pr.preview.provider,state].filter(Boolean).join(' · ')});
  }
  return rows;
}

function prPresentation(pr,marks={}, {crEnabled=true,now=Date.now()}={}) {
  const state=pr.state || 'open';
  const lifecycle=state==='merged' ? 'Merged' : state==='closed' ? 'Closed' : null;
  const terminal=!!lifecycle;
  const automatic=autoQuiet(pr);
  const manual=quietMarks(pr,marks);
  const quietCi=automatic || manual.quietCi;
  const quietCr=automatic || manual.quietCr;
  const timing=freshness(pr,now);
  const stale=timing.stale;
  const available=pr.available!==false;
  const cr=pr.cr || pr.review || {};
  const chip=crChip(cr);
  const showCr=available && !automatic && crEnabled;
  const retry=showCr ? retryDisplay(cr) : null;
  // GitHub may be offline while the dashboard's local retry job is still live.
  // Cancellation is pinned to the displayed head and window and checked again by the queue.
  const cancelOnly=!!(stale && retry?.active && pr.headSha && cr.queuedReview?.limitedUntil &&
    ['queued','retrying'].includes(cr.queuedReview.state));
  const canAct=showCr && (!stale || cancelOnly) && !chip.busy;
  const strip=showCr && !quietCr && !stale ? reviewStrip(cr,retry) : '';
  const kind=available && !stale ? mergeBlockKind(pr,marks) : null;
  let label=ciLabel(pr.ci);
  if (lifecycle) label=lifecycle;
  else if (!available) label=pr.message || 'No current PR status';
  else if (pr.draft) label='Draft';
  else if (pr.soak) label=soakLabel(pr.soak,now);
  else if (stale) label+=' (last known)';
  else if (quietCi) label+=' (quiet)';
  return {
    state,terminal,lifecycle,autoQuiet:automatic,quietCi,quietCr,ciLabel:label,
    ci:available && !quietCi && !stale ? pr.ci || null : null,
    showCr,canAct,cancelOnly,chip,retry,strip,stale,freshness:timing,
    canMerge:!!(available && pr.mergeable && !automatic && !stale),
    mergeBlock:kind ? {kind,...mergeBlockUI[kind]} : null
  };
}
function ciLabel(state) {
 return {running:'CI running',failing:'CI failing',passing:'CI passing','automerge-blocked':'Automerge blocked'}[state]||'No CI signal';
}
function formatClock(value) { return new Date(value).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}); }
function retryDisplay(cr) {
 const job = cr.reviewRetry || cr.queuedReview;
 if (!job || !['limited','ready','pending','empty'].includes(cr.state)) return null;
 const attempts = job.attempts ? ' · ' + job.attempts + (job.attempts === 1 ? ' attempt' : ' attempts') : '';
 const at = job.fireAt ? formatClock(job.fireAt) : '';
 switch(job.state) {
   case 'failed': return {label:'CR retry failed', text:'Review retry failed'+attempts, detail:job.error || 'Check GitHub before retrying'};
   case 'canceled': return cr.state==='limited' ? {label:'CR canceled', text:'Automatic retry canceled', detail:'For this rate-limit window'} : null;
   case 'posted': return {text:'Review requested', detail:formatClock(job.lastAttemptAt)+attempts};
   case 'skipped': return {text:'Review retry skipped', detail:job.error};
   case 'sending': return {active:true,label:'CR sending', text:'Checking delivery', detail:'Confirming with GitHub'+attempts};
   case 'retrying': return {active:true,label:'CR retry', text:'Retry at '+at, detail:'Checking GitHub first'+attempts};
   default: return at ? {active:true,label:'CR queued', text:'Review queued', detail:'Scheduled for '+at} : null;
 }
}
// Use the raw blockers here. The badge can show just one even when two need work.
function canHandoff(pr,cr) {
  return !!pr && /^[a-f0-9]{40}$/.test(pr.headSha || '') && (!pr.state || pr.state==='open') &&
    pr.available!==false && !autoQuiet(pr) && !freshness(pr).stale && !crChip(cr).busy;
}

function isReview(kind) {
  return kind==='review-cli' || kind==='review-codex';
}

function reviewChoices(pr,cr=pr?.cr || pr?.review || {}) {
  const options=pr?.reviewOptions;
  if (options?.version!==1 || !canHandoff(pr,cr)) return [];
  const limit=options.cliLimit;
  const cooldown=limit?.until>Date.now() ? 'Limited until '+(limit.estimated?'~':'')+formatClock(limit.until) : null;
  return [
    {fixKind:'review-cli',title:'CodeRabbit CLI',reason:cooldown || pr.codexBusy},
    {fixKind:'review-codex',title:'Codex Review',reason:pr.codexBusy}
  ];
}

function codexFixKinds(pr,cr=pr?.cr || pr?.review || {}) {
  if (!canHandoff(pr,cr)) return [];
  const kinds=[];
  if (pr.mergeBlock==='conflicts') kinds.push('conflicts');
  if (['actionable','leftover'].includes(cr.state) && (pr.unresolvedCrThreads ?? cr.actionable)>0) kinds.push('cr');
  if (pr.ci==='failing') kinds.push('ci');
  if (pr.changesRequested) kinds.push('changes');
  if (pr.mergeBlock==='behind') kinds.push('behind');
  if (cr.state==='delivery' || cr.autofix?.phase==='completed' && ['leftover','clear'].includes(cr.state)) kinds.push('delivery');
  return kinds;
}

function crMenuEntries({pr,cr=pr?.cr || pr?.review || {},mine=false,marks={},busy=false,cancelOnly=false,host='dashboard'}) {
 const state=cr.state||'empty';
 if(busy || state==='autofixing' || (state==='reviewing' && cr.autofix?.phase==='reviewing'))return [];
 const cancel={kind:'action',action:'cancel-queue-review',title:'Cancel queued review',desc:'Skip this retry window'};
 if(cancelOnly)return [cancel];
 const items=[];
 const pushItem = item => items.push({kind:'action',...item});
 const titles={
   cr:'Address CR feedback', ci:'Fix failing CI', conflicts:'Resolve conflicts',
   behind:'Update branch', changes:'Address requested changes',
   delivery:state==='delivery' ? 'Recover blocked Autofix' : 'Verify Autofix'
 };
 const kinds=codexFixKinds(pr,cr);
 if (kinds.length) {
   items.push({kind:'hint',text:'Fix with Codex'});
   const desc=host==='widget' ? 'Send to this chat · PR #'+pr.number : 'Copy instructions and open the right chat';
   for (const fixKind of kinds) {
     pushItem({action:'fix-codex',fixKind,title:titles[fixKind],desc:pr.codexBusy || desc,disabled:!!pr.codexBusy});
   }
   items.push({kind:'separator'});
 }


      const retry = retryDisplay(cr);
      if (retry) {
        pushItem({action:'queue-review',title:retry.text,desc:retry.detail,disabled:true});
      }
      if (retry?.active) {
        if (cr.reviewRetry?.state !== 'sending') {
          pushItem(cancel);
          if (cr.queuedReview && !cr.queuedReview.attempts) {
            pushItem({action:'review',title:'Review now',desc:'May hit the rate limit again',nested:true});
          }
        }
      } else if (state === 'pending' || state === 'ready') {
        items.push({kind:'hint', text:'Suggested'});
        if (mine) {
          pushItem({ action: 'review', title: 'Review', desc: '@coderabbitai review — start a review on HEAD', primary: true });
          items.push({kind:'separator'});
          pushItem({ action: 'autofix', title: 'Autofix', desc: 'No actionable threads yet', disabled: true });
        } else {
          pushItem({ action: 'open-pr', title: 'Open on GitHub', desc: 'Collaborator PR — review there', primary: true });
          pushItem({ action: 'review', title: 'CR Review', desc: '@coderabbitai review on HEAD' });
        }
      } else if (state === 'actionable') {
        items.push({kind:'hint',text:cr.freshAfterReview?'New findings after re-review':'Suggested'});
        if (mine) {
          pushItem({
            action: 'autofix',
            title: 'Autofix',
            desc: cr.freshAfterReview
              ? '@coderabbitai autofix — new threads from re-review (not stale leftovers)'
              : '@coderabbitai autofix — let CR patch threads',
            primary: true
          });
          if ((Number(cr.leftoverCount) || 0) > 0) {
            pushItem({
              action: 'resolve-leftovers',
              title: `Choose threads (${cr.leftoverCount})`,
              desc: 'Preview and select threads you verified'
            });
          }
          pushItem({ action: 'review', title: 'Review', desc: 'Re-review HEAD (no autofix)' });
        } else if (!!marks.waiting) {
          pushItem({
            action: 'clear-waiting',
            title: 'Clear waiting on author',
            desc: 'Dashboard only — ball is back with you',
            primary: true
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-review HEAD (no autofix)' });
          items.push({kind:'separator'});
          pushItem({
            action: 'autofix',
            title: 'Autofix',
            desc: cr.freshAfterReview
              ? 'New threads from re-review — Autofix if you want CR patching'
              : 'Only if you want CR patching their branch'
          });
        } else {
          pushItem({
            action: 'mark-waiting',
            title: 'Waiting on author',
            desc: 'Dashboard only — ball is in their court',
            primary: true
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-review HEAD (no autofix)' });
          items.push({kind:'separator'});
          pushItem({
            action: 'autofix',
            title: 'Autofix',
            desc: cr.freshAfterReview
              ? 'New threads from re-review — Autofix if you want CR patching'
              : 'Only if you want CR patching their branch'
          });
        }
      } else if (state === 'leftover') {
        items.push({kind:'hint', text:'Suggested'});
        if (mine) {
          const n = Number(cr.leftoverCount) || Number(cr.actionable) || 0;
          pushItem({
            action: 'resolve-leftovers',
            title: n > 0 ? `Choose threads (${n})` : 'Choose threads',
            desc: 'Preview and select threads you verified',
            primary: true
          });
          pushItem({ action: 'review', title: 'Review', desc: 'Re-check HEAD instead' });
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Retry autofix if the leftover is still real' });
        } else if (!!marks.waiting) {
          pushItem({
            action: 'clear-waiting',
            title: 'Clear waiting on author',
            desc: 'Dashboard only — ball is back with you',
            primary: true
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-check HEAD' });
          items.push({kind:'separator'});
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Only if you want CR patching their branch' });
        } else {
          pushItem({
            action: 'mark-waiting',
            title: 'Waiting on author',
            desc: 'Dashboard only — ball is in their court',
            primary: true
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-check HEAD' });
          items.push({kind:'separator'});
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Only if you want CR patching their branch' });
        }
      } else if (state === 'delivery') {
        items.push({kind:'hint', text:'Suggested'});
        if (cr.taskUrl) {
          pushItem({ action: 'open-task', title: 'Open CR task', desc: 'Push failed — finish or retry in CodeRabbit', primary: true, danger: true });
          items.push({kind:'separator'});
        }
        if (mine) {
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Retry only if the delivery issue is fixed', primary: !cr.taskUrl });
          pushItem({ action: 'review', title: 'Review', desc: 'Re-review current HEAD' });
        } else if (!!marks.waiting) {
          pushItem({
            action: 'clear-waiting',
            title: 'Clear waiting on author',
            desc: 'Dashboard only — ball is back with you',
            primary: !cr.taskUrl
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-review current HEAD' });
          items.push({kind:'separator'});
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Only if you want CR patching their branch' });
        } else {
          pushItem({
            action: 'mark-waiting',
            title: 'Waiting on author',
            desc: 'Dashboard only — ball is in their court',
            primary: !cr.taskUrl
          });
          pushItem({ action: 'review', title: 'CR Review', desc: 'Re-review current HEAD' });
          items.push({kind:'separator'});
          pushItem({ action: 'autofix', title: 'Autofix again', desc: 'Only if you want CR patching their branch' });
        }
      } else if (state === 'clear') {
        items.push({kind:'hint', text:'Optional'});
        pushItem({ action: 'review', title: 'Review again', desc: '@coderabbitai review on latest HEAD' });
        items.push({kind:'separator'});
        pushItem({ action: 'autofix', title: 'Autofix', desc: 'Nothing actionable', disabled: true });
      } else if (state === 'limited') {
        items.push({kind:'hint', text:'Rate limited'});
        if (Date.parse(cr.limitedUntil) > Date.now()) {
          pushItem({action:'queue-review',title:'Queue review',desc:'After capacity returns',primary:true});
        }
        pushItem({action:'review',title:'Review now',desc:'May hit the rate limit again'});
      } else if (!busy) {
        // other — still allow review nudge
        items.push({kind:'hint', text:'Optional'});
        pushItem({ action: 'review', title: 'Review', desc: '@coderabbitai review on HEAD' });
      }

      const choices=reviewChoices(pr,cr);
      if (choices.length) {
        const bot=items.find(item=>item.action==='review');
        const entries=choices.map(({title,fixKind,reason})=>({
          kind:'action',action:'fix-codex',fixKind,title,disabled:!!reason,
          desc:reason || (fixKind==='review-cli' && !pr.reviewOptions.cliDetected
            ? 'CLI not detected · Check in chat'
            : host==='widget' ? 'Review only · Send to this chat' : 'Review only · Choose a Codex chat')
        }));
        if (bot) {
          bot.title='CodeRabbit bot';
          const index=items.indexOf(bot);
          const prior=items[index-1];
          if (prior?.kind==='hint' && prior.text==='Optional') prior.text='Review with';
          else if (prior?.kind!=='hint') items.splice(index,0,{kind:'hint',text:'Review with'});
          items.splice(items.indexOf(bot)+1,0,...entries);
        } else {
          items.push({kind:'separator'},{kind:'hint',text:'Review in chat'},...entries);
        }
      }

      // Open on GitHub always available (skip duplicate if already primary above)
      const hasOpenPr = items.some(item => item.action === 'open-pr');
      if (!hasOpenPr) {
        if (items.length) items.push({kind:'separator'});
        pushItem({ action: 'open-pr', title: 'Open on GitHub', desc: 'Focus this PR' });
      }

      // Waiting on author stays on CR menu for collaborator PRs (workflow, not quiet).
      if (!mine) {
        const hasWaiting = items.some(item => ['mark-waiting','clear-waiting'].includes(item.action));
        if (!hasWaiting) {
          items.push({kind:'separator'});
          if (!!marks.waiting) {
            pushItem({
              action: 'clear-waiting',
              title: 'Clear waiting on author',
              desc: 'Ball is back with you'
            });
          } else if (state === 'actionable' || state === 'leftover' || state === 'reviewing' || state === 'autofixing' || state === 'delivery' || state === 'pending') {
            pushItem({
              action: 'mark-waiting',
              title: 'Waiting on author',
              desc: 'Ball is in their court'
            });
          }
        }
      }


 return items;
}
// Keep the action list flat for authorization and saved cards. Navigation
// is a presentation concern and never adds an unavailable review method.
function compactMenu(entries, reviewing=false) {
  const review = e => e.action==='review' || (e.action==='fix-codex' && isReview(e.fixKind));
  const methods=entries.filter(review);
  if(reviewing && methods.length>1) {
    return [{kind:'page',back:true,title:'Back'},...methods.map(e=>({...e,nested:false}))];
  }
  const rows=[];
  for(const entry of entries) {
    if(entry.kind==='hint' && ['Optional','Suggested','Review with','Review in chat'].includes(entry.text))continue;
    if(entry.kind==='separator' && (!rows.length || rows.at(-1).kind==='separator'))continue;
    if(methods.length>1 && review(entry)) {
      if(entry===methods[0])rows.push({kind:'page',title:'Code review',primary:entry.primary});
    } else rows.push(entry);
  }
  if(rows.at(-1)?.kind==='separator')rows.pop();
  return rows;
}

function menuStatus(entry) {
  if(entry.disabled && ['fix-codex','queue-review'].includes(entry.action))return entry.desc;
  if(entry.fixKind==='review-cli' && entry.desc?.startsWith('CLI not detected'))return 'CLI not detected';
  if(entry.action==='review' && entry.desc?.includes('rate limit'))return 'Rate limited';
  return '';
}

function crChip(cr={}) {
 const state=cr.state||'empty', actionable=Number(cr.actionable)||0;
 let label='CR',badge='';
 const fresh=cr.freshAfterReview ? [Number(cr.newCount)>0?`${cr.newCount} new`:'',Number(cr.leftoverCount)>0?`${cr.leftoverCount} leftover`:''].filter(Boolean).join(' - ') : '';
 if(state==='leftover')label='CR leftover';else if(fresh)label=fresh;else if(state==='ready')label='CR ready';else if(state==='limited')label=cr.queuedReview?'CR queued':'CR limited';else if(state==='autofixing')label='CR autofix';else if(state==='delivery')label='CR delivery';
 label=retryDisplay(cr)?.label || label;
 if(!fresh){if(['actionable','leftover','delivery'].includes(state)&&actionable>0)badge=String(actionable);else if(['reviewing','autofixing'].includes(state))badge='…';else if(state==='clear')badge='✓';}
 return {state,label,badge,busy:state==='autofixing'||(state==='reviewing'&&cr.autofix?.phase==='reviewing')};
}
    const CI_COMET_LAP_MS = 3500;
    const CI_COMET_TRAIL = 0.26;
    const CI_COMET_PALETTES = {
      failing: {
        head: '#ffc8c3',
        mid: '#f85149',
        soft: 'rgba(248,81,73,0.55)',
        faint: 'rgba(248,81,73,0.22)',
        base: '#30363d',
        reduced: 'rgba(248,81,73,0.75)'
      },
      running: {
        head: '#ffe8a3',
        mid: '#e3b341',
        soft: 'rgba(227,179,65,0.55)',
        faint: 'rgba(210,153,34,0.28)',
        base: '#30363d',
        reduced: 'rgba(227,179,65,0.75)'
      }
    };

    function pointOnPerimeter(t, w, h) {
      const hw = w / 2;
      const hh = h / 2;
      const perim = 2 * (w + h);
      let s = ((t % 1) + 1) % 1 * perim;
      if (s < hw) return { x: s, y: -hh };
      s -= hw;
      if (s < h) return { x: hw, y: -hh + s };
      s -= h;
      if (s < w) return { x: hw - s, y: hh };
      s -= w;
      if (s < h) return { x: -hw, y: hh - s };
      s -= h;
      return { x: -hw + s, y: -hh };
    }

    function angleFromTop(x, y) {
      let deg = Math.atan2(x, -y) * (180 / Math.PI);
      if (deg < 0) deg += 360;
      return deg;
    }

    function ccwFrom(headDeg, pointDeg) {
      return (headDeg - pointDeg + 360) % 360;
    }

    function paintCiComet(card, t) {
      const kind = card.classList.contains('ci-running') ? 'running' : 'failing';
      const pal = CI_COMET_PALETTES[kind];
      const fill = card.dataset?.widget ? 'var(--pr-bg, #0d1117)' : card.classList.contains('side-item') && card.classList.contains('active')
        ? '#1c2b3f'
        : '#0d1117';
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        card.style.background =
          `linear-gradient(${fill}, ${fill}) padding-box,` +
          `linear-gradient(${pal.reduced}, ${pal.reduced}) border-box`;
        return;
      }
      const w = card.offsetWidth;
      const h = card.offsetHeight;
      if (w < 2 || h < 2) return;

      const head = pointOnPerimeter(t, w, h);
      const headDeg = angleFromTop(head.x, head.y);
      const trailFrac = CI_COMET_TRAIL;
      const samples = [
        { d: 0, color: pal.head },
        { d: trailFrac * 0.08, color: pal.mid },
        { d: trailFrac * 0.28, color: pal.soft },
        { d: trailFrac * 0.58, color: pal.faint },
        { d: trailFrac, color: pal.base }
      ].map((s) => {
        const p = pointOnPerimeter(t - s.d, w, h);
        return { ang: ccwFrom(headDeg, angleFromTop(p.x, p.y)), color: s.color };
      });

      const stops = [`${pal.base} 0deg`];
      const farthest = samples[samples.length - 1].ang;
      stops.push(`${pal.base} ${Math.max(0, 360 - farthest - 0.01)}deg`);
      for (let i = samples.length - 1; i >= 0; i--) {
        stops.push(`${samples[i].color} ${360 - samples[i].ang}deg`);
      }

      card.style.background =
        `linear-gradient(${fill}, ${fill}) padding-box,` +
        `conic-gradient(from ${headDeg}deg, ${stops.join(', ')}) border-box`;
    }


    function paintReviewComet(el, t) {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        el.style.border = '1.5px solid transparent';
        el.style.background =
          'linear-gradient(#2a2416, #2a2416) padding-box,' +
          'linear-gradient(#5a4a22, #5a4a22) border-box';
        return;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w < 2 || h < 2) return;
      const trail = 0.14;
      const head = pointOnPerimeter(t, w, h);
      const headDeg = angleFromTop(head.x, head.y);
      const samples = [
        { d: 0, color: '#ffe8a3' },
        { d: trail * 0.08, color: '#e3b341' },
        { d: trail * 0.28, color: 'rgba(227,179,65,0.55)' },
        { d: trail * 0.58, color: 'rgba(210,153,34,0.28)' },
        { d: trail, color: 'rgba(210,153,34,0.22)' }
      ].map((s) => {
        const p = pointOnPerimeter(t - s.d, w, h);
        return { ang: ccwFrom(headDeg, angleFromTop(p.x, p.y)), color: s.color };
      });
      const stops = ['rgba(210,153,34,0.22) 0deg'];
      const far = samples[samples.length - 1].ang;
      stops.push(`rgba(210,153,34,0.22) ${Math.max(0, 360 - far - 0.01)}deg`);
      for (let i = samples.length - 1; i >= 0; i--) {
        stops.push(`${samples[i].color} ${360 - samples[i].ang}deg`);
      }
      el.style.border = '1.5px solid transparent';
      el.style.background =
        `linear-gradient(#2a2416, #2a2416) padding-box,` +
        `conic-gradient(from ${headDeg}deg, ${stops.join(', ')}) border-box`;
    }


// Render untrusted GitHub text as text in both the dashboard and the widget.
function threadPicker(number, threads, onConfirm, onCancel) {
  const node = (tag,text) => {
    const child = document.createElement(tag);
    if (text) child.textContent = text;
    return child;
  };
  const panel = node('section');
  panel.className = 'thread-picker';
  const title = node('strong','PR #'+number+' · Review threads');
  const help = node('p',threads.length ? 'Select only findings you verified as fixed.' : 'No eligible threads remain.');
  const list = node('div');
  const selected = new Set();
  const cancel = node('button','Cancel');
  const confirm = node('button','Resolve selected');
  confirm.type = cancel.type = 'button';
  confirm.disabled = true;
  cancel.addEventListener('click',onCancel);
  confirm.addEventListener('click',()=>{
    if (!selected.size || confirm.disabled) return;
    confirm.disabled = true;
    onConfirm([...selected]);
  });
  for (const thread of threads) {
    const label = node('label');
    const input = node('input');
    input.type = 'checkbox';
    input.checked = false;
    input.addEventListener('change',()=>{
      if (input.checked) selected.add(thread.id);
      else selected.delete(thread.id);
      confirm.disabled = !selected.size;
      confirm.textContent = selected.size ? 'Resolve selected ('+selected.size+')' : 'Resolve selected';
    });
    const line = thread.line ? ' · L'+thread.line : '';
    const replies = thread.replies ? ' · '+thread.replies+(thread.replies===1?' reply':' replies') : '';
    const detail = node('span');
    detail.append(node('b',(thread.path||'Review')+line+replies),node('span',thread.excerpt));
    label.append(input,detail);
    list.append(label);
  }
  const footer = node('footer');
  footer.append(cancel,confirm);
  panel.append(title,help,list,footer);
  return panel;
}

function freshness(pr, now = Date.now()) {
  const terminal = ['closed','merged'].includes(pr.state);
  const reason = pr.staleReason || pr.partialReason;
  const time = pr.checkedAt || pr.observedAt;
  const elapsed = now - Date.parse(time);
  const minutes = Math.floor(elapsed / 60000);
  const age = !Number.isFinite(elapsed) ? 'Age unknown' : minutes < 1 ? 'Just now'
    : minutes < 60 ? minutes+'m ago' : minutes < 1440 ? Math.floor(minutes/60)+'h ago' : Math.floor(minutes/1440)+'d ago';
  const retry = Date.parse(pr.retryAt) > now;
  const expired = !terminal && minutes >= 5;
  const stale = !!(pr.stale || reason || expired);
  const prefix = pr.stale || pr.staleReason ? 'Updates paused' : pr.partialReason ? 'Partial'
    : terminal ? 'Final status' : expired ? 'Stale' : '';
  const label = [prefix,age,retry ? 'Retry at '+formatClock(pr.retryAt) : ''].filter(Boolean).join(' · ');
  const detail = [reason, time && (pr.checkedAt ? 'GitHub checked ' : 'PR observed ')+new Date(time).toLocaleString(),
    Number.isInteger(pr.unresolvedThreads) ? pr.unresolvedThreads+' unresolved threads' : ''].filter(Boolean).join(' · ');
  return {label,detail,retry,stale,button:reason || pr.stale ? 'Retry' : 'Refresh'};
}

// Only these fields cross into the widget. Never forward arbitrary event text.
const sources = {dashboard:'Dashboard', widget:'Widget', queue:'Retry queue', github:'GitHub', agent:'Agent'};
const agents = {codex:'Codex', cursor:'Cursor', antigravity:'Antigravity', other:'Agent'};
const actions = {review:'Review', autofix:'Autofix', queue:'Review scheduling', cancel:'Retry cancellation',
  resolve:'Thread resolution', merge:'Merge', rebase:'Rebase', codex:'Codex handoff'};
const eventNames = {
  requested:'requested', posted:'command posted to GitHub', unconfirmed:'delivery unconfirmed', rejected:'request rejected',
  limited:'CodeRabbit rate limit', queued:'Review queued', rescheduled:'Retry rescheduled',
  retrying:'Retry started', canceled:'Retry canceled', skipped:'Retry skipped', failed:'Retry failed',
  reviewing:'Review in progress', reviewed:'Review completed', resolved:'Threads resolved', feedback:'Review feedback',
  handoff:'Codex instructions prepared', started:'Work started', waiting:'Waiting for input', finished:'Work finished',
  merged:'PR merged', closed:'PR closed', 'autofix-running':'Autofix in progress', 'autofix-completed':'Autofix completed',
  'autofix-failed':'Autofix failed', 'autofix-blocked':'Autofix delivery blocked'
};
const known = (table,key) => typeof key==='string' && Object.hasOwn(table,key);
const timestamp = value => typeof value==='string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

function activityEvents(events) {
  if (!Array.isArray(events)) return [];
  const clean=[];
  for (const event of events.slice(-12)) {
    const at=timestamp(event?.at);
    if (!at || !known(eventNames,event.kind) || !known(sources,event.source)) continue;
    const row={at,source:event.source,kind:event.kind};
    if (known(actions,event.action)) row.action=event.action;
    if (known(agents,event.agent)) row.agent=event.agent;
    if (Number.isSafeInteger(event.count) && event.count>=0) row.count=event.count;
    if (typeof event.headSha==='string' && /^[a-f0-9]{7,40}$/i.test(event.headSha)) row.headSha=event.headSha;
    if (timestamp(event.until)) row.until=timestamp(event.until);
    clean.push(row);
  }
  return clean;
}

function activityRows(events) {
  const clock = iso => new Date(iso).toLocaleString(undefined,{
    month:'short', day:'numeric', hour:'numeric', minute:'2-digit'
  });
  return activityEvents(events).reverse().map(({at,kind,source,agent,action,headSha,count,until})=>{
    const who=source==='agent' && agent ? agents[agent] : sources[source];
    let label=eventNames[kind];
    if (['requested','posted','unconfirmed','rejected'].includes(kind)) label=(actions[action] || 'Command')+' '+label;
    if (count!=null && ['feedback','reviewed','resolved'].includes(kind)) {
      const state=kind==='resolved' ? 'resolved' : 'open';
      label=(kind==='reviewed'?'Review completed · ':'')+count+' '+(count===1?'thread':'threads')+' '+state;
    }
    if (until) label+=(kind==='limited'?' until ':' · scheduled for ')+clock(until);
    return {at,time:clock(at),who,label,commit:headSha?.slice(0,7)};
  });
}

// Both hosts replace card DOM on refresh. Keep only which disclosures are
// expanded, keyed by PR identity, and rebuild rows from the latest snapshot.
const expandedActivity=new Map();
function mountActivity(card, slot, pr, key, onResize=()=>{}) {
  if (!Array.isArray(pr.activity) && !card._activity) return;
  const signature=JSON.stringify([key,pr.activity]);
  if (card._activity?.signature===signature) return;
  card._activity?.button.remove();
  card._activity?.list.remove();
  delete card._activity;
  const events=activityEvents(pr.activity);
  if (!events.length) return;
  function element(tag,cls,text) {
    const el=document.createElement(tag);
    el.className=cls;
    if (text!=null) el.textContent=text;
    return el;
  }
  const button=element('button','pr-activity-toggle');
  button.type='button';
  button.dataset.activityKey=key;
  button.append(element('span','pr-activity-label','Activity'));
  button.setAttribute('aria-label','Activity for PR #'+pr.number);
  button.title='PR activity';
  const list=element('ol','pr-activity');
  list.tabIndex=0;
  list.addEventListener('scroll',()=>{
    if (!list.hidden && list.isConnected) expandedActivity.set(key,list.scrollTop);
  });
  list.setAttribute('aria-label','Recent activity for PR #'+pr.number);
  list.addEventListener('click',event=>event.stopPropagation());
  function display() {
    const open=expandedActivity.has(key);
    button.setAttribute('aria-expanded',String(open));
    list.hidden=!open;
    if (!open || list.children.length) return;
    for (const row of activityRows(events)) {
      const item=element('li','pr-event');
      const time=element('time','pr-event-time',row.time);
      time.setAttribute('datetime',row.at);
      time.title=new Date(row.at).toLocaleString();
      const meta=element('div','pr-event-meta');
      meta.append(element('span','pr-event-source',row.who),time);
      if (row.commit) meta.append(element('code','pr-event-sha',row.commit));
      item.append(element('div','pr-event-title',row.label),meta);
      list.append(item);
    }
  }
  button.addEventListener('click',event=>{
    event.stopPropagation();
    if (expandedActivity.has(key)) expandedActivity.delete(key);
    else expandedActivity.set(key,0);
    display();
    onResize();
  });
  display();
  slot.append(button);
  card.append(list);
  const previousScroll=expandedActivity.get(key);
  if (previousScroll) requestAnimationFrame(()=>{list.scrollTop=previousScroll;});
  card._activity={button,list,signature};
}

root.DashboardPrUI=Object.freeze({activityEvents,activityRows,mountActivity,prInsights,compactMenu,menuStatus,isReview,reviewChoices,codexFixKinds,autoQuiet,quietMarks,freshness,threadPicker,retryDisplay,ciLabel,mergeBlockUI,mergeBlockKind,prPresentation,crMenuEntries,crChip,pointOnPerimeter,angleFromTop,ccwFrom,paintCiComet,paintReviewComet});
})(globalThis);
