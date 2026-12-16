import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BoardStore, localDay, weekStart } from './board-store.mjs';

function fixture(at = '2026-10-26T12:00:00Z') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-reward-'));
  let now = at;
  const file = path.join(dir, 'board.json');
  return { board:new BoardStore(file, () => new Date(now)), file, setTime(value) { now=value; }, clean() { fs.rmSync(dir,{recursive:true,force:true}); } };
}
const input = { title:'Milestone', nextAction:'Ship', projectId:'p', column:'now', dueDate:'', sourceUrl:'', reward:2 };

test('first completion earns once across repeat requests, reopen and recompletion', () => {
  const f=fixture(); try {
    const card=f.board.change(input,['p'],'create-1');
    f.board.move(card.id,'done','complete-1');
    f.board.move(card.id,'done','complete-1');
    f.board.move(card.id,'now','reopen-1');
    f.board.move(card.id,'done','complete-2');
    assert.equal(f.board.ledger.filter(e=>e.type==='earn').length,1);
    assert.equal(new BoardStore(f.file).stats().balance,2);
    assert.equal(new BoardStore(f.file).snapshot()[0].column,'done');
  } finally { f.clean(); }
});

test('completion requires reward; old Done card has no retroactive award', () => {
  const f=fixture(); try {
    const card=f.board.change({...input,reward:null},['p'],'create-1');
    assert.throws(()=>f.board.move(card.id,'done','complete-1'),/Assign/);
    assert.equal(f.board.ledger.filter(e=>e.type==='earn').length,0);
    f.board.change({...card,reward:1,column:'done'},['p'],'complete-2');
    assert.equal(f.board.stats().balance,1);
    const old={...card,id:'old',column:'done'}; delete old.reward;
    fs.writeFileSync(f.file,JSON.stringify({cards:[old]}));
    const migrated=new BoardStore(f.file);
    assert.equal(migrated.snapshot()[0].reward,null);
    migrated.change({...old,reward:2},['p'],'edit-old');
    assert.equal(migrated.stats().balance,0);
  } finally { f.clean(); }
});

test('play logs, correction and idempotent retries preserve history', () => {
  const f=fixture(); try {
    const card=f.board.change(input,['p'],'create'); f.board.move(card.id,'done','done');
    f.board.logPlay(3,'play-1'); f.board.logPlay(3,'play-1');
    assert.equal(f.board.stats().dayPlays,3);
    assert.equal(f.board.stats().available,0);
    const play=f.board.ledger.find(e=>e.type==='play');
    f.board.undoPlay(play.id,'undo-1'); f.board.undoPlay(play.id,'undo-1');
    assert.equal(f.board.stats().dayPlays,0);
    assert.equal(f.board.stats().balance,2);
    assert.equal(new BoardStore(f.file).ledger.filter(e=>e.type==='void-play').length,1);
  } finally { f.clean(); }
});

test('caps count logged play independently of credit and allow over-limit entries', () => {
  const f=fixture(); try {
    f.board.logPlay(21,'play-1'); f.board.logPlay(80,'play-2');
    const stats=f.board.stats();
    assert.equal(stats.dayPlays,101); assert.equal(stats.weekPlays,101);
    assert.equal(stats.dailyOver,81); assert.equal(stats.weeklyOver,1);
    assert.equal(stats.available,0);
  } finally { f.clean(); }
});

test('New York day and Monday week boundaries; carryover versus daily reset', () => {
  assert.equal(localDay('2026-10-26T03:30:00Z'),'2026-10-25');
  assert.equal(localDay('2026-11-01T04:30:00Z'),'2026-11-01');
  assert.equal(weekStart('2026-10-25'),'2026-10-19');
  assert.equal(weekStart('2026-10-26'),'2026-10-26');
  const f=fixture('2026-10-25T20:00:00Z'); try {
    const card=f.board.change(input,['p'],'create'); f.board.move(card.id,'done','done');
    f.board.logPlay(1,'play');
    f.setTime('2026-10-26T13:00:00Z');
    assert.equal(f.board.stats().balance,1);
    assert.equal(f.board.stats().dayPlays,0);
    assert.equal(f.board.stats().weekPlays,0);
    f.board.updateSettings({dailyCap:20,weeklyCap:100,rollover:'daily-reset'},'settings-1');
    assert.equal(f.board.stats().balance,0);
    f.board.updateSettings({dailyCap:20,weeklyCap:100,rollover:'carryover'},'settings-2');
    assert.equal(f.board.stats().balance,1);
    assert.equal(new BoardStore(f.file).ledger.filter(e=>e.type==='settings').length,2);
  } finally { f.clean(); }
});

test('two store instances reload under lock so sequential concurrent requests keep all events', () => {
  const f=fixture(); try {
    const other=new BoardStore(f.file,()=>new Date('2026-10-26T12:00:00Z'));
    f.board.logPlay(1,'play-a');
    other.logPlay(2,'play-b');
    other.logPlay(2,'play-b');
    const reloaded = new BoardStore(f.file, () => new Date('2026-10-26T12:00:00Z'));
    assert.equal(reloaded.stats().dayPlays,3);
    assert.equal(reloaded.ledger.filter(e=>e.type==='play').length,2);
  } finally { f.clean(); }
});
