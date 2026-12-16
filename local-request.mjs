export function isLocalDashboardRequest(req, port) {
  const {remoteAddress} = req.socket;
  const {host, origin, 'sec-fetch-site': fetchSite} = req.headers;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) return false;
  if (!['localhost', '127.0.0.1', '[::1]'].some(name => host === name + ':' + port)) return false;
  return (!origin || origin === 'http://' + host) && (!fetchSite || fetchSite === 'same-origin' || fetchSite === 'none');
}

// Keep browser requests same-origin in every launch mode. The local widget
// uses a Node client with a loopback Host and no browser Origin.
export function localDashboardHandler(port, dispatch) {
  return (req,res) => {
    if (!isLocalDashboardRequest(req,port)) {
      res.writeHead(403);
      res.end('Local dashboard only');
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    let url;
    try { url = new URL(req.url,'http://'+req.headers.host); }
    catch { res.writeHead(400); res.end(); return; }
    if (url.origin !== 'http://'+req.headers.host) {
      res.writeHead(403);
      res.end();
      return;
    }
    return dispatch(req,res,url);
  };
}
