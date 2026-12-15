export function isLocalDashboardRequest(req, port) {
  const {remoteAddress} = req.socket;
  const {host, origin, 'sec-fetch-site': fetchSite} = req.headers;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) return false;
  if (!['localhost', '127.0.0.1', '[::1]'].some(name => host === name + ':' + port)) return false;
  return (!origin || origin === 'http://' + host) && (!fetchSite || fetchSite === 'same-origin' || fetchSite === 'none');
}
