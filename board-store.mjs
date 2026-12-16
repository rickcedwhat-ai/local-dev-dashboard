import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

export const BOARD_COLUMNS = ['now', 'next', 'waiting', 'done'];
export const BOARD_ZONE = 'America/New_York';
const dateParts = new Intl.DateTimeFormat('en-US', { timeZone: BOARD_ZONE, year:'numeric', month:'2-digit', day:'2-digit' });
const text = (value, limit, required = false) => {
  if (typeof value !== 'string') throw Error('Invalid text field');
  const result = value.trim();
  if (result.length > limit || (required && !result)) throw Error('Invalid text field');
  return result;
};
const positive = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
export function localDay(instant) {
  const parts = Object.fromEntries(dateParts.formatToParts(new Date(instant)).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function weekStart(day) {
  const date = new Date(`${day}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}
const defaultSettings = { dailyCap:20, weeklyCap:100, rollover:'carryover' };

export class BoardStore {
  constructor(file, clock = () => new Date()) {
    this.file = file;
    this.clock = clock;
    this.refresh();
  }
  refresh() {
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; data = {}; }
    if (!Array.isArray(data.cards) && data.cards != null) throw Error('Invalid board cards');
    if (!Array.isArray(data.ledger) && data.ledger != null) throw Error('Invalid board ledger');
    this.cards = data.cards || [];
    this.ledger = data.ledger || [];
    this.settings = { ...defaultSettings, ...(data.settings || {}) };
    return this;
  }
  locked(action) {
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + 1500;
    for (;;) {
      try { fs.mkdirSync(lock, { mode:0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; }
        } catch (inspectError) { if (inspectError.code !== 'ENOENT') throw inspectError; }
        if (Date.now() > deadline) throw Error('Board is busy; retry the same request');
      }
    }
    try { this.refresh(); return action(); }
    finally { fs.rmdirSync(lock); }
  }

  snapshot() { return this.cards.map(card => ({ ...card, reward: card.reward ?? null, archivedAt:card.archivedAt ?? null })); }
  state(at = this.clock()) {
    return { cards:this.snapshot(), ledger:this.ledger.map(event => ({ ...event })), settings:{ ...this.settings }, stats:this.stats(at) };
  }
  stats(at = this.clock()) {
    const today = localDay(at);
    const week = weekStart(today);
    const voided = new Set(this.ledger.filter(event => event.type === 'void-play').map(event => event.playId));
    const plays = this.ledger.filter(event => event.type === 'play' && !voided.has(event.id));
    const earns = this.ledger.filter(event => event.type === 'earn');
    const dayPlays = plays.filter(event => localDay(event.at) === today).reduce((sum, event) => sum + event.games, 0);
    const weekPlays = plays.filter(event => weekStart(localDay(event.at)) === week).reduce((sum, event) => sum + event.games, 0);
    const eligible = events => this.settings.rollover === 'carryover' ? events : events.filter(event => localDay(event.at) === today);
    const net = eligible(earns).reduce((sum, event) => sum + event.games, 0) - eligible(plays).reduce((sum, event) => sum + event.games, 0);
    const balance = Math.max(0, net);
    const dailyRemaining = Math.max(0, this.settings.dailyCap - dayPlays);
    const weeklyRemaining = Math.max(0, this.settings.weeklyCap - weekPlays);
    return { today, weekStart:week, balance, available:Math.min(balance, dailyRemaining, weeklyRemaining), dayPlays, weekPlays, dailyRemaining, weeklyRemaining, overCredit:Math.max(0, -net), dailyOver:Math.max(0, dayPlays - this.settings.dailyCap), weeklyOver:Math.max(0, weekPlays - this.settings.weeklyCap) };
  }
  persist(cards = this.cards, ledger = this.ledger, settings = this.settings) {
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ cards, ledger, settings }, null, 2), { mode:0o600 });
    fs.renameSync(temp, this.file);
    this.cards = cards;
    this.ledger = ledger;
    this.settings = settings;
  }
  request(requestId, action) {
    text(requestId, 100, true);
    return this.locked(() => {
      if (this.ledger.some(event => event.requestId === requestId)) return this.state();
      return action();
    });
  }
  reward(value) {
    if (value === null || value === '' || value === undefined || value === 0 || value === '0') return null;
    const number = Number(value);
    if (![1, 2, 3].includes(number)) throw Error('Reward must be 1, 2, or 3 games');
    return number;
  }
  change(input, projectIds, requestId = randomUUID()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid card');
    return this.request(requestId, () => {
      const id = input.id == null ? randomUUID() : text(input.id, 100, true);
      const existing = this.cards.find(card => card.id === id);
      if (input.id != null && !existing) throw Error('Card not found');
      const title = text(input.title, 160, true);
      const nextAction = text(input.nextAction, 500);
      const projectId = text(input.projectId ?? '', 120);
      if (projectId && !projectIds.includes(projectId)) throw Error('Unknown project');
      const column = text(input.column, 20, true);
      if (!BOARD_COLUMNS.includes(column)) throw Error('Invalid column');
      if (existing?.archivedAt && column !== 'done') throw Error('Restore this card before moving it');
      const reward = this.reward(input.reward ?? existing?.reward);
      if (existing && this.ledger.some(event => event.type === 'earn' && event.cardId === id) && reward !== existing.reward) throw Error('Earned reward cannot be changed');
      if (column === 'done' && existing?.column !== 'done' && !reward) throw Error('Assign a 1, 2, or 3 game reward before completing this card');
      const dueDate = text(input.dueDate || '', 10);
      if (dueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(`${dueDate}T00:00:00Z`)))) throw Error('Invalid due date');
      const sourceUrl = text(input.sourceUrl || '', 2048);
      if (sourceUrl) {
        let parsed;
        try { parsed = new URL(sourceUrl); } catch { throw Error('Invalid source URL'); }
        const codexThread = parsed.protocol === 'codex:' && parsed.hostname === 'threads' && /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(parsed.pathname) && !parsed.search && !parsed.hash;
        if (!['http:', 'https:'].includes(parsed.protocol) && !codexThread) throw Error('Source URL must use HTTP, HTTPS, or a Codex thread link');
      }
      const context = text(input.context ?? existing?.context ?? '', 2000);
      const referenceUrl = text(input.referenceUrl ?? existing?.referenceUrl ?? '', 2048);
      if (referenceUrl) {
        let parsed;
        try { parsed = new URL(referenceUrl); } catch { throw Error('Invalid reference URL'); }
        if (!['http:', 'https:'].includes(parsed.protocol)) throw Error('Reference URL must use HTTP or HTTPS');
      }
      const now = this.clock().toISOString();
      const card = { id, title, nextAction, projectId, column, dueDate, sourceUrl, context, referenceUrl, reward, archivedAt:existing?.archivedAt ?? null, createdAt:existing?.createdAt || now, updatedAt:now };
      const cards = existing ? this.cards.map(item => item.id === id ? card : item) : [...this.cards, card];
      const shouldEarn = column === 'done' && existing?.column !== 'done' && !this.ledger.some(event => event.type === 'earn' && event.cardId === id);
      const ledger = [...this.ledger, { id:randomUUID(), type:'card-save', cardId:id, at:now, requestId }, ...(shouldEarn ? [{ id:randomUUID(), type:'earn', cardId:id, cardTitle:title, games:reward, at:now }] : [])];
      this.persist(cards, ledger);
      return card;
    });
  }
  move(id, column, requestId = randomUUID()) {
    return this.request(requestId, () => {
      const card = this.cards.find(item => item.id === id);
      if (!card) throw Error('Card not found');
      if (card.archivedAt) throw Error('Restore this card before moving it');
      if (!BOARD_COLUMNS.includes(column)) throw Error('Invalid column');
      if (column === card.column) {
        this.persist(this.cards, [...this.ledger, { id:randomUUID(), type:'card-move', cardId:id, column, at:this.clock().toISOString(), requestId }]);
        return card;
      }
      if (column === 'done' && !card.reward) throw Error('Assign a 1, 2, or 3 game reward before completing this card');
      const now = this.clock().toISOString();
      const updated = { ...card, column, updatedAt:now };
      const shouldEarn = column === 'done' && !this.ledger.some(event => event.type === 'earn' && event.cardId === id);
      const ledger = [...this.ledger, { id:randomUUID(), type:'card-move', cardId:id, column, at:now, requestId }, ...(shouldEarn ? [{ id:randomUUID(), type:'earn', cardId:id, cardTitle:card.title, games:card.reward, at:now }] : [])];
      this.persist(this.cards.map(item => item.id === id ? updated : item), ledger);
      return updated;
    });
  }
  archive(id, archived, requestId = randomUUID()) {
    return this.request(requestId, () => {
      const card = this.cards.find(item => item.id === id);
      if (!card) throw Error('Card not found');
      if (card.column !== 'done') throw Error('Only Done cards can be archived');
      const now = this.clock().toISOString();
      if (!!card.archivedAt === archived) return card;
      const updated = { ...card, archivedAt:archived ? now : null, updatedAt:now };
      this.persist(this.cards.map(item => item.id === id ? updated : item), [...this.ledger, { id:randomUUID(), type:archived ? 'card-archive' : 'card-restore', cardId:id, at:now, requestId }]);
      return updated;
    });
  }
  logPlay(games, requestId) {
    return this.request(requestId, () => {
      const count = Number(games);
      if (!positive(count, 1000)) throw Error('Games played must be between 1 and 1000');
      this.persist(this.cards, [...this.ledger, { id:randomUUID(), type:'play', games:count, at:this.clock().toISOString(), requestId }]);
      return this.state();
    });
  }
  undoPlay(playId, requestId) {
    return this.request(requestId, () => {
      const play = this.ledger.find(event => event.id === playId && event.type === 'play');
      if (!play) throw Error('Play entry not found');
      if (this.ledger.some(event => event.type === 'void-play' && event.playId === playId)) return this.state();
      this.persist(this.cards, [...this.ledger, { id:randomUUID(), type:'void-play', playId, games:play.games, at:this.clock().toISOString(), requestId }]);
      return this.state();
    });
  }
  updateSettings(input, requestId) {
    return this.request(requestId, () => {
      const dailyCap = Number(input?.dailyCap), weeklyCap = Number(input?.weeklyCap);
      if (!positive(dailyCap, 10000) || !positive(weeklyCap, 100000) || weeklyCap < dailyCap) throw Error('Set valid caps; weekly cap must be at least daily cap');
      if (!['carryover', 'daily-reset'].includes(input?.rollover)) throw Error('Invalid credit reset setting');
      const settings = { dailyCap, weeklyCap, rollover:input.rollover };
      const event = { id:randomUUID(), type:'settings', settings, at:this.clock().toISOString(), requestId };
      this.persist(this.cards, [...this.ledger, event], settings);
      return this.state();
    });
  }
  remove(id) {
    return this.locked(() => {
      if (!this.cards.some(card => card.id === id)) throw Error('Card not found');
      this.persist(this.cards.filter(card => card.id !== id));
    });
  }
}
