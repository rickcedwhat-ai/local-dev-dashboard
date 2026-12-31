// Loaded only inside the installed Stage 0.1.7 child. Leave its files untouched.
import http from 'node:http';
import os from 'node:os';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = pathToFileURL(process.argv[1]).href;
registerHooks({
  resolve(spec, context, next) {
    if (spec === 'open' && context.parentURL === entry)
      return { shortCircuit: true, url: 'data:text/javascript,export default async function(){}' };
    return next(spec, context);
  },
});
process.once('disconnect', () => process.exit(0));
const html = readFileSync(resolve(dirname(process.argv[1]), '../web-dist/index.html'), 'utf8').replace(
  '</body>',
  `<script>
  const tab=crypto.randomUUID();
  function ping(event){
    const reading=!document.hidden && document.hasFocus();
    navigator.sendBeacon('/_stage_presence/'+tab+'/'+(event?.type==='pagehide'?'gone':reading?'reading':'hidden'));
  }
  for(const type of ['focus','blur','pageshow','pagehide'])window.addEventListener(type,ping);
  document.addEventListener('visibilitychange',ping);
  setInterval(ping,20000);ping();
  </script></body>`,
);
const create = http.createServer;
http.createServer = function (handler) {
  return create((req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
      res.writeHead(403).end();
      return;
    }
    const hit = req.url.match(/^\/_stage_presence\/([a-f0-9-]{36})\/(gone|reading|hidden)$/);
    if (hit && req.method === 'POST' && req.headers.origin === 'http://' + host) {
      process.send?.({ tab: hit[1], status: hit[2] });
      res.writeHead(204).end();
      return;
    }
    // Even the viewer's own automatic viewed-state sync cannot write upstream.
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (/^\/runs\/[a-f0-9-]+(?:\?|$)/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(html);
      return;
    }
    handler(req, res);
  });
};
os.homedir = () => process.env.STAGE_VIEWER_HOME;
syncBuiltinESMExports();
