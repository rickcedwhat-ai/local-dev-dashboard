import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BoardStore } from './board-store.mjs';

test('board cards persist after create, edit, move and reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-board-'));
  try {
    const file = path.join(dir, 'cards.json');
    const board = new BoardStore(file);
    assert.deepEqual(board.snapshot(), []);
    const created = board.change({ title:'Task', projectId:'p1', column:'now', nextAction:'Call owner', dueDate:'', sourceUrl:'https://example.com/task' }, ['p1']);
    assert.equal(new BoardStore(file).snapshot()[0].title, 'Task');
    const edited = board.change({ ...created, title:'Task revised' }, ['p1']);
    board.move(edited.id, 'waiting');
    const reloaded = new BoardStore(file);
    assert.equal(reloaded.snapshot()[0].title, 'Task revised');
    assert.equal(reloaded.snapshot()[0].column, 'waiting');
    assert.equal(reloaded.snapshot().length, 1);
    assert.throws(() => board.change({ ...created, sourceUrl:'javascript:alert(1)' }, ['p1']));
    assert.throws(() => board.move(edited.id, 'invalid'));
    assert.equal(new BoardStore(file).snapshot()[0].column, 'waiting');
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('personal cards need no registered project and keep their rewards without earning early', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-personal-board-'));
  try {
    const file = path.join(dir, 'cards.json');
    const board = new BoardStore(file);
    const card = board.change({ title:'Personal task', projectId:'', column:'next', nextAction:'Follow instructions', dueDate:'', sourceUrl:'', reward:1 }, ['p1'], 'create-personal');
    const reloaded = new BoardStore(file);
    assert.equal(reloaded.snapshot()[0].projectId, '');
    assert.equal(reloaded.snapshot()[0].column, 'next');
    assert.equal(reloaded.snapshot()[0].reward, 1);
    assert.equal(reloaded.ledger.filter(event => event.type === 'earn').length, 0);
    assert.throws(() => board.change({ ...card, projectId:'not-registered' }, ['p1'], 'bad-project'), /Unknown project/);
    assert.equal(new BoardStore(file).snapshot()[0].projectId, '');
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('Codex source and reference links preserve task context without credits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-board-context-'));
  try {
    const file = path.join(dir, 'cards.json');
    const board = new BoardStore(file);
    const card = board.change({ title:'Review sample report', projectId:'', column:'next', nextAction:'Repair metrics', context:'Check example notes', dueDate:'2026-10-28', sourceUrl:'codex://threads/00000000-0000-4000-8000-000000000001', referenceUrl:'https://example.test/reference', reward:3 }, [], 'create-context');
    const reloaded = new BoardStore(file);
    assert.equal(reloaded.snapshot()[0].context, 'Check example notes');
    assert.equal(reloaded.snapshot()[0].sourceUrl, card.sourceUrl);
    assert.equal(reloaded.snapshot()[0].referenceUrl, card.referenceUrl);
    assert.equal(reloaded.ledger.filter(event => event.type === 'earn').length, 0);
    reloaded.change({ ...card, title:'Review report slides' }, [], 'edit-context');
    assert.equal(new BoardStore(file).snapshot()[0].context, 'Check example notes');
    assert.throws(() => reloaded.change({ ...card, sourceUrl:'codex://threads/not-a-thread' }, [], 'bad-codex'), /Source URL/);
    assert.throws(() => reloaded.change({ ...card, referenceUrl:'javascript:alert(1)' }, [], 'bad-reference'), /Reference URL/);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});

test('only Done cards archive, restore to Done, and never earn twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-board-archive-'));
  try {
    const file = path.join(dir, 'cards.json');
    const board = new BoardStore(file);
    const card = board.change({ title:'Finish work', projectId:'', column:'now', nextAction:'Do it', dueDate:'2026-10-29', sourceUrl:'https://example.com/task', reward:3 }, [], 'create');
    assert.equal(board.snapshot()[0].archivedAt, null);
    assert.throws(() => board.archive(card.id, true, 'too-early'), /Only Done/);
    board.move(card.id, 'done', 'complete');
    const earned = board.ledger.filter(event => event.type === 'earn');
    assert.equal(earned.length, 1);
    board.archive(card.id, true, 'archive');
    const archived = new BoardStore(file);
    assert.ok(archived.snapshot()[0].archivedAt);
    assert.equal(archived.snapshot()[0].sourceUrl, card.sourceUrl);
    assert.equal(archived.snapshot()[0].dueDate, card.dueDate);
    assert.throws(() => archived.move(card.id, 'now', 'bad-move'), /Restore/);
    assert.throws(() => archived.change({ ...archived.snapshot()[0], column:'next' }, [], 'bad-edit'), /Restore/);
    archived.archive(card.id, true, 'archive');
    assert.equal(new BoardStore(file).ledger.filter(event => event.type === 'card-archive').length, 1);
    archived.archive(card.id, false, 'restore');
    const restored = new BoardStore(file);
    assert.equal(restored.snapshot()[0].column, 'done');
    assert.equal(restored.snapshot()[0].archivedAt, null);
    assert.equal(restored.ledger.filter(event => event.type === 'earn').length, 1);
    assert.equal(restored.ledger.filter(event => event.type === 'card-restore').length, 1);
  } finally { fs.rmSync(dir, { recursive:true, force:true }); }
});
