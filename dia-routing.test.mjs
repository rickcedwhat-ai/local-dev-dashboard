import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Stub process execution so routing tests never activate a real browser.
function browser(installed = true) {
  const calls = [];
  const source = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
  const context = vm.createContext({
    process: { platform: 'darwin' }, fs: { existsSync: () => installed }, URL,
    execFile(command, args, options, done) {
      const call = { command, args };
      calls.push(call);
      if (command === 'open') return done(null);
      return { stdin: { end(script) {
        call.script = script;
        done(null, args.length === 1 ? 'Personal\nWork\n' : 'ok');
      } } };
    },
  });
  vm.runInContext(source.slice(source.indexOf('const DIA_APP'), source.indexOf('async function restartService')), context);
  return { calls, ...context };
}

test('Dia lists profiles and routes foreground and background links via arguments', async () => {
  const { calls, listBrowserSpaces, openUrl } = browser();
  assert.deepEqual(Array.from(await listBrowserSpaces()), ['Personal', 'Work']);
  const url = 'https://example.test/page?q=one&x=two';
  for (const [name, focus] of [['Work', true], ['Personal', false]]) {
    assert.equal((await openUrl(url, name, focus)).openedIn, name);
    const call = calls.at(-1);
    assert.equal(call.command, 'osascript');
    assert.deepEqual(Array.from(call.args), ['-', url, name, focus ? 'focus' : 'background']);
    assert.ok(!call.script.includes(url));
    assert.match(call.script, /tell profile theProfile/);
  }
});

test('system browser fallback accepts only web destinations', async () => {
  const { calls, listBrowserSpaces, openUrl } = browser(false);
  assert.equal((await listBrowserSpaces()).length, 0);
  await assert.rejects(openUrl('file:///example', 'Work'), /http/);
  assert.equal(calls.length, 0);
  await openUrl('https://example.test', 'Work');
  assert.equal(calls[0].command, 'open');
  const system = browser();
  await system.openUrl('https://example.test', '');
  assert.equal(system.calls[0].command, 'open');
});
