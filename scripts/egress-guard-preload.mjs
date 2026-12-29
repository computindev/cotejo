/**
 * Outbound Network Egress Guard Preload (Issue #16).
 *
 * Loaded via `node --import ./scripts/egress-guard-preload.mjs` when running the
 * verified Cotejo distribution in offline autonomous mode. Blocks ANY outbound
 * TCP, UDP, DNS (module, promises, and `Resolver` instances), or Fetch attempt
 * targeting a non-loopback host (`127.0.0.1`, `::1`, `localhost`) and logs every
 * blocked attempt to `COTEJO_EGRESS_LOG_FILE` (if set).
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

// 2. Guard UDP sockets (`dgram.Socket.prototype.connect` & `send`)
const originalDgramConnect = dgram.Socket.prototype.connect;
dgram.Socket.prototype.connect = function guardedDgramConnect(port, address, callback) {
  const host = typeof address === 'string' ? address : '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw blockError('dgram.connect', host);
  }
  return originalDgramConnect.call(this, port, address, callback);
};

const originalDgramSend = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guardedDgramSend(...args) {
  // Signatures:
  //   send(msg, [offset, length,] [port,] [address,] [callback])
  const stringArgs = args.slice(1).filter((a) => typeof a === 'string');
  const host = stringArgs.length > 0 ? stringArgs[0] : '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw blockError('dgram.send', host);
  }
  return originalDgramSend.apply(this, args);
};

// 3. Guard ALL DNS entry points: module functions, promises, Resolver.prototype, and promises.Resolver.prototype
const DNS_HOST_METHODS = [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTxt',
  'reverse',
];

function wrapCallbackDnsMethod(targetObj, method, labelPrefix) {
  if (!targetObj || typeof targetObj[method] !== 'function') return;
  const orig = targetObj[method];
  targetObj[method] = function guardedDnsCallback(hostOrIp, ...rest) {
    if (!isLoopbackHost(hostOrIp)) {
      const err = blockError(`${labelPrefix}.${method}`, String(hostOrIp));
      const cb = rest[rest.length - 1];
      if (typeof cb === 'function') {
        queueMicrotask(() => cb(err));
        return;
      }
      throw err;
    }
    return orig.call(this, hostOrIp, ...rest);
  };
}

function wrapPromiseDnsMethod(targetObj, method, labelPrefix) {
  if (!targetObj || typeof targetObj[method] !== 'function') return;
  const orig = targetObj[method];
  targetObj[method] = async function guardedDnsPromise(hostOrIp, ...rest) {
    if (!isLoopbackHost(hostOrIp)) {
      throw blockError(`${labelPrefix}.${method}`, String(hostOrIp));
    }
    return orig.call(this, hostOrIp, ...rest);
  };
}

for (const method of DNS_HOST_METHODS) {
  wrapCallbackDnsMethod(dns, method, 'dns');
  wrapPromiseDnsMethod(dns.promises, method, 'dns.promises');
  if (dnsPromises !== dns.promises) {
    wrapPromiseDnsMethod(dnsPromises, method, 'dns.promises');
  }
  wrapCallbackDnsMethod(dns.Resolver?.prototype, method, 'dns.Resolver');
  wrapPromiseDnsMethod(dns.promises?.Resolver?.prototype, method, 'dns.promises.Resolver');
  if (dnsPromises?.Resolver?.prototype && dnsPromises.Resolver.prototype !== dns.promises?.Resolver?.prototype) {
    wrapPromiseDnsMethod(dnsPromises.Resolver.prototype, method, 'dns.promises.Resolver');
  }
}

// Synchronize Node's named ESM builtin bindings (e.g. `import { lookup, resolveMx } from 'node:dns'`
// and `import { resolveAny } from 'node:dns/promises'`) so named imports see the guarded wrappers.
syncBuiltinESMExports();

// 4. Guard globalThis.fetch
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
