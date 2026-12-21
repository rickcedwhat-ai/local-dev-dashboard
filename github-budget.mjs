// gh api --include can produce several HTTP header blocks on redirects.
// Parse only the prefix. Text in a PR or a CodeRabbit comment is never a header.
export function splitResponse(raw) {
  let body = String(raw ?? '');
  let headers = {};
  let status = null;
  while (/^HTTP\/\d+(?:\.\d+)?[ \t]+\d{3}\b/i.test(body)) {
    const end = /\r?\n\r?\n/.exec(body);
    if (!end) break;
    const lines = body.slice(0, end.index).split(/\r?\n/);
    status = Number(lines[0].split(/\s+/)[1]);
    headers = Object.fromEntries(lines.slice(1).flatMap(line => {
      const colon = line.indexOf(':');
      return colon > 0 ? [[line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()]] : [];
    }));
    body = body.slice(end.index + end[0].length);
  }
  return {body, headers, status};
}

function count(value) {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

// Ignore impossible timestamps, including millisecond values passed as seconds.
function future(time, now) {
  return time > now && time <= now + 24 * 60 * 60 * 1000 ? time : 0;
}

function retryTime(value, now) {
  const seconds = count(value);
  if (seconds !== null) return future(now + seconds * 1000, now);
  return /GMT$/i.test(value) ? future(Date.parse(value), now) : 0;
}

export class GitHubBudget {
  constructor({now = Date.now} = {}) {
    this.now = now;
    this.rest = {blocked: 0, paced: 0};
    this.graphql = {blocked: 0, paced: 0};
  }

  observe(graph, headers = {}, {rateLimited = false} = {}) {
    const now = this.now();
    const bucket = graph ? this.graphql : this.rest;
    const remaining = count(headers['x-ratelimit-remaining']);
    const reset = future(count(headers['x-ratelimit-reset']) * 1000, now);
    const retry = retryTime(headers['retry-after'], now);
    if (rateLimited || remaining === 0 || retry) {
      // A secondary limit can occur with plenty of primary quota left.
      // Never shorten a pause because another in-flight response arrives late.
      const explicit = Math.max(retry, remaining === 0 ? reset : 0);
      bucket.blocked = Math.max(bucket.blocked, explicit || now + (graph ? 300000 : 120000));
      return;
    }

    // Spread the last 10% across the rest of the window. A typical single-PR
    // pass costs eight REST calls and one GraphQL query. Interactive refreshes
    // only use until(), so this pacing never disables an explicit refresh.
    const limit = count(headers['x-ratelimit-limit']) || 5000;
    if (remaining > 0 && remaining <= limit / 10 && reset) {
      const interval = Math.ceil((reset - now) * (graph ? 1 : 8) / remaining);
      bucket.paced = Math.max(bucket.paced, Math.min(reset, now + interval));
    }
  }

  until(graph) {
    const {blocked} = graph ? this.graphql : this.rest;
    return blocked > this.now() ? blocked : 0;
  }

  pollAt(graph) {
    const {blocked, paced} = graph ? this.graphql : this.rest;
    const next = Math.max(blocked, paced);
    return next > this.now() ? next : 0;
  }
}
