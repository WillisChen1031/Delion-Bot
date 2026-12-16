'use strict';
const { json, text } = require('./common.cjs');
const suffix = '.harness.test';
const manualDelayMs = Number(process.env.HARNESS_DNS_DELAY_MS ?? 8000);
let names;
function reset() {
  names = new Map();
}
reset();
const ours = (host) => host.endsWith(suffix);
function point(host, platform, { automatic }) {
  const current = names.get(host);
  if (current?.platform === platform) return current;
  const entry = { platform, liveAt: Date.now() + (automatic ? 0 : manualDelayMs) };
  names.set(host, entry);
  return entry;
}
function drop(host) {
  names.delete(host);
}
const live = (host) => {
  const entry = names.get(host);
  return Boolean(entry && Date.now() >= entry.liveAt);
};
function handle(request, url, log) {
  const host = url.hostname.toLowerCase();
  const entry = names.get(host);
  const status = entry && live(host) ? 200 : 502;
  log({ platform: 'visitor', method: request.method, path: `${host}${url.pathname}`, status });
  return status === 200
    ? text(
        200,
        `<!doctype html><title>${host}</title><p>served by ${entry.platform}</p>`,
        'text/html; charset=utf-8',
      )
    : json(502, { message: `${host} does not resolve yet` });
}
function inspect() {
  return [...names.entries()].map(([host, entry]) => ({
    host,
    platform: entry.platform,
    live: live(host),
  }));
}
module.exports = { suffix, ours, point, drop, live, handle, reset, inspect };
