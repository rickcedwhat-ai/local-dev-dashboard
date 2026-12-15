import { boardMeterView } from './board-meter.mjs';

(() => {
  const columns = ['now', 'next', 'waiting', 'done'];
  const personalFilter = '__personal__';
  const labels = { now: 'Now', next: 'Next', waiting: 'Waiting', done: 'Done' };
  const palette = ['#79c0ff', '#f2cc60', '#d2a8ff', '#7ee787', '#ffa657', '#ff7b72', '#a5d6ff', '#56d4dd'];
  let cards = [];
  let ledger = [];
  let settings = { dailyCap:20, weeklyCap:100, rollover:'carryover' };
  let stats = { balance:0, available:0, dayPlays:0, weekPlays:0 };
  let pendingPlay = null;
  let loadError = null;
  let projectFilter = '';
  let showingArchived = false;
  let editing = null;
  let detailId = null;
  let detailReturnFocus = null;
  let formReturnFocus = null;
  let suppressCardClickUntil = 0;
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
  const projects = () => window.boardProjects || [];
  const color = id => id ? palette[Math.max(0, projects().findIndex(p => p.id === id)) % palette.length] : '#8b949e';
  const projectName = id => id ? projects().find(p => p.id === id)?.name || 'Unknown project' : 'Personal · no project';
  const safeSourceUrl = value => {
    if (!value) return null;
    try {
      const url = new URL(value);
      const codexThread = url.protocol === 'codex:' && url.hostname === 'threads' && /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(url.pathname) && !url.search && !url.hash;
      return ['http:', 'https:'].includes(url.protocol) || codexThread ? url.href : null;
    }
    catch { return null; }
  };
  const safeWebUrl = value => {
    if (!value) return null;
    try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : null; }
    catch { return null; }
  };
  const options = selected => columns.map(column => `<option value="${column}" ${selected === column ? 'selected' : ''}>${labels[column]}</option>`).join('');
  const projectOptions = selected => `<option value="" ${selected === '' ? 'selected' : ''}>Personal / no project</option>${projects().map(p => `<option value="${esc(p.id)}" ${selected === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}`;
  function applyState(data) {
    loadError = null;
    for (const id of ['board-new', 'play-one', 'board-save']) $(id).disabled = false;
    $('play-form').querySelector('button').disabled = false;
    $('reward-settings-form').querySelector('button').disabled = false;
    cards = data.cards || []; ledger = data.ledger || []; settings = data.settings || settings; stats = data.stats || stats; render();
  }
  async function request(payload) {
    payload.requestId ||= crypto.randomUUID();
    const response = await fetch('/api/board', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'Board save failed');
    applyState(data);
  }
  async function refresh() {
    try {
      const response = await fetch('/api/board', { cache:'no-store' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      applyState(await response.json());
    } catch (error) {
      for (const id of ['board-new', 'play-one', 'board-save']) $(id).disabled = true;
      $('play-form').querySelector('button').disabled = true;
      $('reward-settings-form').querySelector('button').disabled = true;
      loadError = error.message;
      render();
    }
  }
  function render() {
    renderRewards();
    $('board-archive-count').textContent = cards.filter(card => card.archivedAt).length;
    $('board-archive-view').setAttribute('aria-pressed', String(showingArchived));
    $('board-archive-view').classList.toggle('active', showingArchived);
    const filter = $('board-filter');
    const focused = document.activeElement === filter;
    filter.innerHTML = `<option value="">All projects</option><option value="${personalFilter}">Personal / no project</option>${projects().map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}`;
    filter.value = projectFilter;
    if (focused) filter.focus();
    if (loadError) {
      $('board-columns').innerHTML = `<div class="board-load-error" role="alert"><strong>Cards could not load</strong><p>${loadError === 'HTTP 404' ? 'This dashboard server has not loaded the Board API yet. Restart the dashboard server to see your saved cards.' : esc(loadError)}</p></div>`;
      return;
    }
    const visible = cards.filter(card => !!card.archivedAt === showingArchived && (!projectFilter || (projectFilter === personalFilter ? !card.projectId : card.projectId === projectFilter)));
    $('board-columns').classList.toggle('showing-archive', showingArchived);
    $('board-columns').innerHTML = (showingArchived ? ['done'] : columns).map(column => {
      const items = visible.filter(card => card.column === column);
      return `<section class="board-column" data-column="${column}" aria-label="${showingArchived ? 'Archived' : labels[column]}"><h3>${showingArchived ? 'Archived' : labels[column]} <span>${items.length}</span></h3>${items.length ? items.map(card => `
        <article class="board-card" role="button" tabindex="0" draggable="${!showingArchived}" data-id="${esc(card.id)}" style="--project-color:${color(card.projectId)}" aria-label="View details for ${esc(card.title)}">
          <div class="project">${esc(projectName(card.projectId))}</div><h4>${esc(card.title)}</h4>
          <div class="meta">${card.reward ? `<span class="reward-tag">${card.reward} ${card.reward === 1 ? 'game' : 'games'}</span>` : '<span>Reward unassigned</span>'}${card.dueDate ? `<span>Due ${esc(card.dueDate)}</span>` : ''}</div>
        </article>`).join('') : `<div class="board-empty">${showingArchived ? 'No archived tasks.' : 'Drop a card here or create one.'}</div>`}</section>`;
    }).join('');
    if (detailId) renderDetail();
  }
  function renderDetail() {
    const card = cards.find(item => item.id === detailId);
    if (!card) { hideDetail(); return; }
    $('board-detail-project').textContent = projectName(card.projectId);
    $('board-detail-project').style.setProperty('--project-color', color(card.projectId));
    $('board-detail-title').textContent = card.title;
    const earned = ledger.some(event => event.type === 'earn' && event.cardId === card.id);
    const reward = card.reward ? `${card.reward} ${card.reward === 1 ? 'game' : 'games'}${earned ? ' · earned once' : card.column === 'done' ? ' · no retroactive credit' : ' on first completion'}` : 'Unassigned';
    const sourceUrl = safeSourceUrl(card.sourceUrl);
    const referenceUrl = safeWebUrl(card.referenceUrl);
    $('board-detail-content').innerHTML = `<div class="board-detail-field"><strong>Next action</strong><p>${esc(card.nextAction || 'No next action yet')}</p></div>${card.context ? `<div class="board-detail-field"><strong>Context</strong><p>${esc(card.context)}</p></div>` : ''}<div class="board-detail-field"><strong>Reward</strong><p>${esc(reward)}</p></div><div class="board-detail-field"><strong>Due date</strong><p>${esc(card.dueDate || 'No due date')}</p></div><div class="board-detail-field"><strong>Source task</strong>${sourceUrl ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(card.sourceUrl)} ↗</a>` : `<p>${card.sourceUrl ? 'No valid source link' : 'No source link'}</p>`}</div>${card.referenceUrl ? `<div class="board-detail-field"><strong>Reference link</strong>${referenceUrl ? `<a href="${esc(referenceUrl)}" target="_blank" rel="noopener noreferrer">${esc(card.referenceUrl)} ↗</a>` : '<p>No valid reference link</p>'}</div>` : ''}`;
    $('board-detail-move').innerHTML = options(card.column);
    $('board-detail-move-wrap').hidden = !!card.archivedAt;
    $('board-detail-archive').hidden = card.column !== 'done';
    $('board-detail-archive').textContent = card.archivedAt ? 'Restore to Done' : 'Archive task';
  }
  function showDetail(id, trigger) {
    if (!cards.some(card => card.id === id)) return;
    detailId = id;
    detailReturnFocus = trigger;
    renderDetail();
    $('board-detail-backdrop').hidden = false;
    $('board-detail-close').focus();
  }
  function hideDetail({ restoreFocus = true } = {}) {
    $('board-detail-backdrop').hidden = true;
    detailId = null;
    if (restoreFocus) {
      const replacement = detailReturnFocus?.isConnected ? detailReturnFocus : $('board-columns').querySelector(`[data-id="${CSS.escape(detailReturnFocus?.dataset.id || '')}"]`);
      (replacement || $('board-new')).focus();
    }
    detailReturnFocus = null;
  }
  function renderRewards() {
    const meter = boardMeterView(stats, settings);
    const fab = $('reward-fab');
    fab.style.setProperty('--ring-deg', `${meter.degrees}deg`);
    fab.classList.toggle('daily-over', meter.dailyOver);
    fab.classList.toggle('has-alert', meter.hasAlert);
    fab.setAttribute('aria-label', $('reward-panel').hidden ? meter.label : meter.label.replace('Open tracker.', 'Close tracker.'));
    fab.title = meter.tooltip;
    $('reward-balance').textContent = meter.balanceText;
    $('reward-credit-balance').textContent = meter.balanceText;
    $('reward-panel-available').textContent = meter.available;
    $('reward-week').textContent = `${stats.weekPlays} / ${settings.weeklyCap} played this week`;
    $('reward-today').textContent = `${stats.dayPlays} / ${settings.dailyCap} played today`;
    const over = stats.overCredit || stats.dailyOver || stats.weeklyOver;
    $('reward-status').classList.toggle('over', !!over);
    $('reward-status').textContent = over ? `Logged games exceed ${[stats.overCredit ? 'earned credits' : '', stats.dailyOver ? 'today’s cap' : '', stats.weeklyOver ? 'this week’s cap' : ''].filter(Boolean).join(' and ')}. You can still log play.` : '';
    const form = $('reward-settings-form');
    if (!form.contains(document.activeElement)) {
      form.elements.dailyCap.value = settings.dailyCap;
      form.elements.weeklyCap.value = settings.weeklyCap;
      form.elements.rollover.value = settings.rollover;
    }
    const undone = new Set(ledger.filter(event => event.type === 'void-play').map(event => event.playId));
    $('reward-history').innerHTML = ledger.filter(event => event.type === 'play' || event.type === 'earn').slice().reverse().slice(0, 30).map(event => `<div class="reward-entry">${esc(new Date(event.at).toLocaleString('en-US', { timeZone:'America/New_York', month:'short', day:'numeric', hour:'numeric', minute:'2-digit' }))} · ${event.type === 'earn' ? `+${event.games} earned · ${esc(event.cardTitle)}` : `${event.games} played${undone.has(event.id) ? ' · undone' : `<button type="button" data-undo-play="${esc(event.id)}" aria-label="Undo ${event.games} game play entry">Undo</button>`}`}</div>`).join('') || '<div class="reward-entry">No games earned or logged yet.</div>';
  }
  function showForm(id = null) {
    formReturnFocus = document.activeElement;
    editing = id;
    const card = cards.find(item => item.id === id) || {};
    $('board-form-title').textContent = id ? 'Edit card' : 'New card';
    $('board-form').reset();
    const selectedProject = id ? card.projectId : projectFilter === personalFilter ? '' : projectFilter;
    $('board-form-project').innerHTML = projectOptions(selectedProject);
    $('board-form').elements.projectId.value = selectedProject;
    $('board-form').elements.title.value = card.title || '';
    $('board-form').elements.nextAction.value = card.nextAction || '';
    $('board-form').elements.context.value = card.context || '';
    $('board-form').elements.column.value = card.column || 'now';
    $('board-form').elements.reward.value = card.reward || '';
    $('board-form').elements.reward.disabled = !!ledger.find(event => event.type === 'earn' && event.cardId === id);
    $('board-form').elements.dueDate.value = card.dueDate || '';
    $('board-form').elements.sourceUrl.value = card.sourceUrl || '';
    $('board-form').elements.referenceUrl.value = card.referenceUrl || '';
    $('board-form-error').textContent = '';
    $('board-form-backdrop').hidden = false;
    $('board-form').elements.title.focus();
  }
  function hideForm() {
    $('board-form-backdrop').hidden = true;
    const replacement = editing && $('board-columns').querySelector(`[data-id="${CSS.escape(editing)}"]`);
    (formReturnFocus?.isConnected ? formReturnFocus : replacement || $('board-new')).focus();
    editing = null;
    formReturnFocus = null;
  }
  function closeRewardPanel({ restoreFocus = true } = {}) {
    $('reward-panel').hidden = true;
    $('reward-details').hidden = true;
    $('reward-settings-toggle').setAttribute('aria-expanded', 'false');
    $('reward-fab').setAttribute('aria-expanded', 'false');
    $('reward-fab').setAttribute('aria-label', $('reward-fab').getAttribute('aria-label').replace('Close tracker.', 'Open tracker.'));
    if (restoreFocus) $('reward-fab').focus();
  }
  document.addEventListener('DOMContentLoaded', () => {
    $('board-new').addEventListener('click', () => { showingArchived = false; render(); showForm(); });
    $('board-archive-view').addEventListener('click', () => { showingArchived = !showingArchived; hideDetail({ restoreFocus:false }); render(); $('board-archive-view').focus(); });
    $('reward-fab').addEventListener('click', () => {
      const panel = $('reward-panel');
      if (!panel.hidden) { closeRewardPanel(); return; }
      panel.hidden = false;
      $('reward-fab').setAttribute('aria-expanded', 'true');
      $('reward-fab').setAttribute('aria-label', $('reward-fab').getAttribute('aria-label').replace('Open tracker.', 'Close tracker.'));
      $('reward-close').focus();
    });
    $('reward-close').addEventListener('click', () => closeRewardPanel());
    document.addEventListener('pointerdown', event => {
      if (!$('reward-panel').hidden && !$('reward-widget').contains(event.target)) closeRewardPanel({ restoreFocus:false });
    });
    $('reward-settings-toggle').addEventListener('click', () => { const details = $('reward-details'); details.hidden = !details.hidden; $('reward-settings-toggle').setAttribute('aria-expanded', String(!details.hidden)); });
    $('reward-settings-form').addEventListener('submit', async event => {
      event.preventDefault();
      try { await request({ action:'settings', settings:{ dailyCap:Number(event.currentTarget.elements.dailyCap.value), weeklyCap:Number(event.currentTarget.elements.weeklyCap.value), rollover:event.currentTarget.elements.rollover.value } }); }
      catch (error) { alert(error.message); }
    });
    async function logGames(games, button) {
      if (!pendingPlay || pendingPlay.games !== games) pendingPlay = { action:'log-play', games, requestId:crypto.randomUUID() };
      button.disabled = true;
      try { await request(pendingPlay); pendingPlay = null; }
      catch (error) { alert(`${error.message}. Retry uses the same log request.`); }
      finally { button.disabled = false; }
    }
    $('play-one').addEventListener('click', event => logGames(1, event.currentTarget));
    $('play-form').addEventListener('submit', event => {
      event.preventDefault();
      logGames(Number(event.currentTarget.elements.games.value), event.currentTarget.querySelector('button'));
    });
    $('reward-history').addEventListener('click', async event => {
      const button = event.target.closest('[data-undo-play]'); if (!button) return;
      button.disabled = true;
      try { await request({ action:'undo-play', playId:button.dataset.undoPlay }); }
      catch (error) { alert(error.message); button.disabled = false; }
    });
    $('board-filter').addEventListener('change', event => { projectFilter = event.target.value; render(); });
    $('board-cancel').addEventListener('click', hideForm);
    $('board-form-backdrop').addEventListener('click', event => { if (event.target === event.currentTarget) hideForm(); });
    $('board-detail-close').addEventListener('click', () => hideDetail());
    $('board-detail-backdrop').addEventListener('click', event => { if (event.target === event.currentTarget) hideDetail(); });
    $('board-detail-edit').addEventListener('click', () => { const id = detailId; const returnFocus = detailReturnFocus; hideDetail({ restoreFocus:false }); showForm(id); formReturnFocus = returnFocus; });
    $('board-detail-archive').addEventListener('click', async event => {
      const card = cards.find(item => item.id === detailId);
      if (!card || card.column !== 'done') return;
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await request({ action:card.archivedAt ? 'restore' : 'archive', id:card.id });
        hideDetail({ restoreFocus:false });
        $('board-archive-view').focus();
      } catch (error) { alert(error.message); }
      finally { button.disabled = false; }
    });
    $('board-detail-move').addEventListener('change', async event => {
      try { await request({ action:'move', id:detailId, column:event.target.value }); }
      catch (error) { alert(error.message); renderDetail(); }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        if (!$('board-form-backdrop').hidden) hideForm();
        else if (!$('board-detail-backdrop').hidden) hideDetail();
        else if (!$('reward-panel').hidden) closeRewardPanel();
      }
      if (event.key === 'Tab' && !$('board-detail-backdrop').hidden) {
        const focusable = [...$('board-detail-backdrop').querySelectorAll('button, select, a[href]')];
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    });
    $('board-form').addEventListener('submit', async event => {
      event.preventDefault();
      const submit = $('board-save');
      submit.disabled = true;
      try {
        const data = Object.fromEntries(new FormData(event.currentTarget));
        await request({ action:'save', card:{ ...data, ...(editing ? { id:editing } : {}) } });
        hideForm();
      } catch (error) { $('board-form-error').textContent = error.message; }
      finally { submit.disabled = false; }
    });
    $('board-columns').addEventListener('click', event => {
      const card = event.target.closest('.board-card');
      if (card && Date.now() >= suppressCardClickUntil) showDetail(card.dataset.id, card);
    });
    $('board-columns').addEventListener('keydown', event => {
      const card = event.target.closest('.board-card');
      if (card && event.target === card && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); showDetail(card.dataset.id, card);
      }
    });
    $('board-columns').addEventListener('dragstart', event => { const card = event.target.closest('.board-card'); if (card && !showingArchived) { suppressCardClickUntil = Date.now() + 1000; event.dataTransfer.setData('text/plain', card.dataset.id); } else event.preventDefault(); });
    $('board-columns').addEventListener('dragend', () => { suppressCardClickUntil = Date.now() + 350; });
    $('board-columns').addEventListener('dragover', event => { const column = event.target.closest('.board-column'); if (column) { event.preventDefault(); column.classList.add('drag-over'); } });
    $('board-columns').addEventListener('dragleave', event => { const column = event.target.closest('.board-column'); if (column && !column.contains(event.relatedTarget)) column.classList.remove('drag-over'); });
    $('board-columns').addEventListener('drop', async event => {
      const column = event.target.closest('.board-column'); if (!column || showingArchived) return;
      event.preventDefault(); column.classList.remove('drag-over');
      const id = event.dataTransfer.getData('text/plain');
      if (!cards.some(card => card.id === id)) return;
      try { await request({ action:'move', id, column:column.dataset.column }); } catch (error) { alert(error.message); }
    });
    refresh();
  });
  window.dashboardBoard = { render, refresh };
})();
