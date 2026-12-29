/**
 * Outbound Network Egress Guard Preload (Issue #16).
 *
 * Loaded via `node --import ./scripts/egress-guard-preload.mjs` when running the
 * verified Cotejo distribution in offline autonomous mode. Blocks ANY outbound
 * TCP, DNS, or Fetch attempt targeting a non-loopback host (`127.0.0.1`, `::1`,
 * `localhost`) and logs every blocked attempt to `COTEJO_EGRESS_LOG_FILE` (if set).
 */
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';

const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  '::1',
  'localhost',
  '::ffff:127.0.0.1',
  '0:0:0:0:0:0:0:1',
]);

function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
}

function isLoopbackHost(raw) {
  if (raw === undefined || raw === null || raw === '') return true;
  const host = normalizeHost(raw);
  return LOOPBACK_HOSTS.has(host);
}

function recordBlocked(api, target) {
  const logFile = process.env.COTEJO_EGRESS_LOG_FILE;
  if (logFile) {
    try {
      fs.appendFileSync(
        logFile,
        `${JSON.stringify({ event: 'EGRESS_BLOCKED', api, target, ts: new Date().toISOString() })}\n`,
        'utf8',
      );
    } catch {
      // Never swallow the block error if logging fails
    }
  }
}

function blockError(api, target) {
  recordBlocked(api, target);
  const err = new Error(`EGRESS_BLOCKED: outbound ${api} connection denied for target "${target}"`);
  err.code = 'EGRESS_BLOCKED';
  return err;
}

// 1. Guard net.Socket.prototype.connect (covers net, tls, http, https, pg, undici sockets)
const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let host = '127.0.0.1';
  let isIpc = false;

  const first = args[0];
  if (Array.isArray(first)) {
    const opts = first[0];
    if (opts && typeof opts === 'object') {
      if (opts.path) isIpc = true;
      else if (opts.host !== undefined) host = String(opts.host);
    }
  } else if (typeof first === 'string') {
    // IPC socket path
    isIpc = true;
  } else if (first && typeof first === 'object') {
    if (first.path) isIpc = true;
    else if (first.host !== undefined) host = String(first.host);
  } else if (typeof first === 'number') {
    if (typeof args[1] === 'string') host = args[1];
  }

  if (!isIpc && !isLoopbackHost(host)) {
    throw blockError('net.connect', host);
  }
  return originalConnect.apply(this, args);
};

// 2. Guard dns.lookup & dns.promises.lookup
const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, ...rest) {
  if (!isLoopbackHost(hostname)) {
    const err = blockError('dns.lookup', String(hostname));
    const cb = rest[rest.length - 1];
    if (typeof cb === 'function') {
      queueMicrotask(() => cb(err));
      return;
    }
    throw err;
  }
  return originalLookup.call(this, hostname, ...rest);
};

if (dns.promises && typeof dns.promises.lookup === 'function') {
  const originalPromisesLookup = dns.promises.lookup.bind(dns.promises);
  dns.promises.lookup = async function guardedPromisesLookup(hostname, ...rest) {
    if (!isLoopbackHost(hostname)) {
      throw blockError('dns.promises.lookup', String(hostname));
    }
    return originalPromisesLookup(hostname, ...rest);
  };
}

for (const method of ['resolve', 'resolve4', 'resolve6', 'resolveSrv', 'resolveTxt']) {
  if (typeof dns[method] === 'function') {
    const orig = dns[method];
    dns[method] = function guardedDnsResolve(hostname, ...rest) {
      if (!isLoopbackHost(hostname)) {
        const err = blockError(`dns.${method}`, String(hostname));
        const cb = rest[rest.length - 1];
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(err));
          return;
        }
        throw err;
      }
      return orig.call(this, hostname, ...rest);
    };
  }
  if (dns.promises && typeof dns.promises[method] === 'function') {
    const origP = dns.promises[method].bind(dns.promises);
    dns.promises[method] = async function guardedDnsPromisesResolve(hostname, ...rest) {
      if (!isLoopbackHost(hostname)) {
        throw blockError(`dns.promises.${method}`, String(hostname));
      }
      return origP(hostname, ...rest);
    };
  }
}

// 3. Guard globalThis.fetch
if (typeof globalThis.fetch === 'function') {
  const originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async function guardedFetch(input, init) {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof input === 'object' && input !== null && 'url' in input
            ? String(input.url)
            : '';
    if (rawUrl) {
      const parsed = new URL(rawUrl);
      if (!isLoopbackHost(parsed.hostname)) {
        throw blockError('fetch', parsed.hostname);
      }
    }
    return originalFetch(input, init);
  };
}
