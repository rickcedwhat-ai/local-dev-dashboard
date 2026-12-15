import test from 'node:test';
import assert from 'node:assert/strict';
import { boardMeterView } from './public/board-meter.mjs';

test('floating meter distinguishes playable credits from daily play progress', () => {
  const settings = { dailyCap:20 };
  assert.deepEqual(boardMeterView({ balance:0, overCredit:0, available:0, dayPlays:0 }, settings), {
    balance:0, balanceText:'0', available:0, degrees:0, dailyOver:false, hasAlert:false,
    label:'Rocket League credit balance: 0 games. 0 playable games available today. Daily play: 0 of 20 games logged. Open tracker.',
    tooltip:'0 credit balance · 0 playable today · ring: 0 / 20 games logged today',
  });
  const atCap = boardMeterView({ available:0, dayPlays:20 }, settings);
  assert.equal(atCap.degrees, 360);
  assert.equal(atCap.dailyOver, false);
  const beyond = boardMeterView({ available:0, dayPlays:23, dailyOver:3 }, settings);
  assert.equal(beyond.degrees, 360);
  assert.equal(beyond.dailyOver, true);
  assert.match(beyond.label, /over the daily cap/);
  const creditLimited = boardMeterView({ balance:2, available:2, dayPlays:5, overCredit:0 }, settings);
  assert.equal(creditLimited.degrees, 90);
  assert.equal(creditLimited.available, 2);
  assert.equal(creditLimited.balanceText, '2');
  assert.equal(creditLimited.dailyOver, false);
  assert.equal(creditLimited.hasAlert, false);
  const debt = boardMeterView({ balance:0, available:0, dayPlays:2, overCredit:2 }, settings);
  assert.equal(debt.balanceText, '−2');
  assert.equal(debt.available, 0);
  assert.equal(debt.degrees, 36);
  assert.equal(debt.hasAlert, true);
  assert.match(debt.label, /−2 games.*0 playable games/);
  const capped = boardMeterView({ balance:5, available:0, dayPlays:20, overCredit:0 }, settings);
  assert.equal(capped.balanceText, '5');
  assert.equal(capped.available, 0);
});
