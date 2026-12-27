import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type {
  TelemetryCredentialReasonCode,
  VaultLockState,
} from '@cotejo/core';
import {
  OPAQUE_CREDENTIAL_SECRET,
  unsealCredentialSecret,
  type OpaqueCredentialHandle,
  type SealedCredentialSecret,
  type VaultEnvelopeAad,
} from './envelope.js';
import { redactSecrets } from './redaction.js';

export class BrokerError extends Error {
  readonly reasonCode: TelemetryCredentialReasonCode;

  constructor(
    reasonCode: TelemetryCredentialReasonCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'BrokerError';
    this.reasonCode = reasonCode;
  }
}

export interface ResolvedIpAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly ResolvedIpAddress[]>;

export type RedirectPolicy = 'ban' | 'reauthorize_hop';

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface BrokerHttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface BrokerHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  finalUrl: string;
  pinnedIp: string;
}

export type CredentialPlacement<T = BrokerHttpResponse> =
  | { type: 'bearer_header'; headerName?: string }
  | { type: 'header'; headerName: string; prefix?: string }
  | { type: 'basic_auth'; username: string }
  | {
      type: 'custom_transport';
      apply: (
        handle: OpaqueCredentialHandle,
        ctx: {
          url: URL;
          pinnedIp: ResolvedIpAddress;
          sendPinnedRequest: (
            req: BrokerHttpRequest,
            extraHeaders?: Record<string, string>,
          ) => Promise<BrokerHttpResponse>;
        },
      ) => Promise<T>;
    };

export interface BrokerCredentialMetadata {
  credentialId: string;
  tenantId: string;
  legalEntityId: string;
  provider: string;
  kind: string;
  lockState: VaultLockState;
}

export interface BrokerLoadedSecret extends SealedCredentialSecret {
  secretVersion: number;
  aad: VaultEnvelopeAad;
}

export interface BrokerAccessLogEntry {
  credentialId: string;
  runId: string | null;
  lockSeq: number;
  phase: 'intent' | 'applied' | 'denied';
  operation: string;
  host: string;
  reasonCode: TelemetryCredentialReasonCode;
}

export interface ExecuteWithCredentialInput<T = BrokerHttpResponse> {
  credentialId: string;
  runId?: string | null;
  operation: string;
  request: BrokerHttpRequest;
  providerManifestHosts: readonly string[];
  placement: CredentialPlacement<T>;
  privateKeyPem: string;
  redirectPolicy?: RedirectPolicy;
  maxRedirects?: number;
  maxResponseBytes?: number;
  now?: Date;
  dnsLookup?: DnsLookupFn;
  resolveCredential: (
    credentialId: string,
  ) => Promise<BrokerCredentialMetadata | null>;
  loadSealedSecret: (
    credentialId: string,
    options?: { expectedLockSeq?: number },
  ) => Promise<BrokerLoadedSecret | null>;
  recordAccessEvent: (entry: BrokerAccessLogEntry) => Promise<void>;
  /** Test-only escape hatches; ALWAYS default to false in production. */
  allowPrivateIpForTest?: boolean;
  allowInsecureHttpForTest?: boolean;
  tlsRejectUnauthorized?: boolean;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function ipv4InCidr(ipUint: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipUint & mask) === (base & mask);
}

function isPrivateOrReservedIpv4(ipUint: number): boolean {
  return (
    ipv4InCidr(ipUint, '0.0.0.0', 8) || // Unspecified / current network
    ipv4InCidr(ipUint, '10.0.0.0', 8) || // RFC1918
    ipv4InCidr(ipUint, '100.64.0.0', 10) || // CGNAT (RFC6598)
    ipv4InCidr(ipUint, '127.0.0.0', 8) || // Loopback
    ipv4InCidr(ipUint, '169.254.0.0', 16) || // Link-local / Cloud IMDS
    ipv4InCidr(ipUint, '172.16.0.0', 12) || // RFC1918
    ipv4InCidr(ipUint, '192.0.0.0', 24) || // IETF protocol assignments
    ipv4InCidr(ipUint, '192.0.2.0', 24) || // TEST-NET-1
    ipv4InCidr(ipUint, '192.168.0.0', 16) || // RFC1918
    ipv4InCidr(ipUint, '198.18.0.0', 15) || // Benchmarking
    ipv4InCidr(ipUint, '198.51.100.0', 24) || // TEST-NET-2
    ipv4InCidr(ipUint, '203.0.113.0', 24) || // TEST-NET-3
    ipv4InCidr(ipUint, '224.0.0.0', 4) || // Multicast
    ipv4InCidr(ipUint, '240.0.0.0', 4) // Reserved + Broadcast
  );
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  let ip = rawIp.toLowerCase();
  if (ip.includes('%')) return null; // Zone IDs are link-local / non-global

  // Expand embedded IPv4 tail if present (e.g., ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    const v4Uint = parseIpv4ToUint32(v4Part);
    if (v4Uint === null) return null;
    const hi = ((v4Uint >>> 16) & 0xffff).toString(16);
    const lo = (v4Uint & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const leftGroups =
    doubleColonParts[0] && doubleColonParts[0].length > 0
      ? doubleColonParts[0].split(':')
      : [];
  const rightGroups =
    doubleColonParts.length === 2 &&
    doubleColonParts[1] &&
    doubleColonParts[1].length > 0
      ? doubleColonParts[1].split(':')
      : [];

  const totalPresent = leftGroups.length + rightGroups.length;
  if (doubleColonParts.length === 1 && totalPresent !== 8) return null;
  if (doubleColonParts.length === 2 && totalPresent > 7) return null;

  const missingZeros = 8 - totalPresent;
  const fullGroups = [
    ...leftGroups,
    ...Array.from({ length: missingZeros }, () => '0'),
    ...rightGroups,
  ];
  if (fullGroups.length !== 8) return null;

  let value = 0n;
  for (const group of fullGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function ipv6InPrefix(
  ipBig: bigint,
  prefixBig: bigint,
  prefixLen: number,
): boolean {
  const shift = BigInt(128 - prefixLen);
  return (ipBig >> shift) === (prefixBig >> shift);
}

/**
 * Fail-closed private/reserved IP detector blocking SSRF targets:
 * - RFC1918 (`10/8`, `172.16/12`, `192.168/16`), loopback (`127/8`),
 *   link-local & cloud IMDS (`169.254/16`), CGNAT (`100.64/10`), multicast/reserved
 * - IPv6 loopback (`::1`), unspecified (`::`), ULA (`fc00::/7`), link-local (`fe80::/10`),
 *   multicast (`ff00::/8`), IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`),
 *   NAT64 (`64:ff9b::/96`), documentation (`2001:db8::/32`)
 * - Any invalid or zone-scoped IP string (fail-closed -> true).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!cleaned) return true;
  if (cleaned.includes('%')) return true;

  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const v4 = parseIpv4ToUint32(cleaned);
    return v4 === null ? true : isPrivateOrReservedIpv4(v4);
  }
  if (ipVersion === 6) {
    const v6 = parseIpv6ToBigInt(cleaned);
    if (v6 === null) return true;
    return (
      v6 === 0n || // ::
      v6 === 1n || // ::1
      ipv6InPrefix(v6, 0x0000_0000_0000_0000_0000_ffff_0000_0000n, 96) || // ::ffff:0:0/96
      ipv6InPrefix(v6, 0n, 96) || // ::/96
      ipv6InPrefix(v6, 0x0064_ff9b_0000_0000_0000_0000_0000_0000n, 96) || // 64:ff9b::/96
      ipv6InPrefix(v6, 0x0064_ff9b_0001_0000_0000_0000_0000_0000n, 48) || // 64:ff9b:1::/48
      ipv6InPrefix(v6, 0x0100_0000_0000_0000_0000_0000_0000_0000n, 64) || // 100::/64
      ipv6InPrefix(v6, 0x2001_0db8_0000_0000_0000_0000_0000_0000n, 32) || // 2001:db8::/32
      ipv6InPrefix(v6, 0xfc00_0000_0000_0000_0000_0000_0000_0000n, 7) || // fc00::/7
      ipv6InPrefix(v6, 0xfe80_0000_0000_0000_0000_0000_0000_0000n, 10) || // fe80::/10
      ipv6InPrefix(v6, 0xfec0_0000_0000_0000_0000_0000_0000_0000n, 10) || // fec0::/10
      ipv6InPrefix(v6, 0xff00_0000_0000_0000_0000_0000_0000_0000n, 8) // ff00::/8
    );
  }
  return true;
}

export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

async function defaultDnsLookup(
  hostname: string,
): Promise<readonly ResolvedIpAddress[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records
    .filter((r) => r.family === 4 || r.family === 6)
    .map((r) => ({
      address: r.address,
      family: r.family as 4 | 6,
    }));
}

/**
 * Resolves DNS for `hostname`, verifies EVERY returned A/AAAA address is a
 * non-private public IP, and returns a single pinned IP for TLS socket pinning.
 */
export async function resolveAndValidateHost(
  hostname: string,
  options: {
    dnsLookup?: DnsLookupFn;
    allowPrivateIpForTest?: boolean;
  } = {},
): Promise<ResolvedIpAddress> {
  const clean = hostname.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (!clean) {
    throw new BrokerError('PRIVATE_IP_BLOCKED', 'Empty hostname rejected');
  }

  const literalFamily = net.isIP(clean);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!options.allowPrivateIpForTest && isPrivateOrReservedIp(clean)) {
      throw new BrokerError(
        'PRIVATE_IP_BLOCKED',
        `Direct connection to private/reserved IP '${clean}' is blocked`,
      );
    }
    return { address: clean, family: literalFamily };
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  let records: readonly ResolvedIpAddress[];
  try {
    records = await lookupFn(clean);
  } catch (err) {
    throw new BrokerError(
      'PRIVATE_IP_BLOCKED',
      `DNS resolution failed for host '${clean}'`,
      { cause: err },
    );
  }

  if (records.length === 0) {
    throw new BrokerError(
      'PRIVATE_IP_BLOCKED',
      `DNS returned zero addresses for host '${clean}'`,
    );
  }

  for (const record of records) {
    if (!options.allowPrivateIpForTest && isPrivateOrReservedIp(record.address)) {
      throw new BrokerError(
        'PRIVATE_IP_BLOCKED',
        `Host '${clean}' resolved to private/reserved IP '${record.address}'`,
      );
    }
  }

  return records[0]!;
}

interface SingleHopOptions {
  url: URL;
  pinnedIp: ResolvedIpAddress;
  method: string;
  headers: Record<string, string>;
  body?: string | Buffer;
  timeoutMs: number;
  maxResponseBytes: number;
  allowInsecureHttpForTest: boolean;
  tlsRejectUnauthorized: boolean;
}

function sendSinglePinnedHop(
  opts: SingleHopOptions,
): Promise<BrokerHttpResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = opts.url.protocol === 'https:';
    if (!isHttps && !opts.allowInsecureHttpForTest) {
      reject(
        new BrokerError(
          'HOST_NOT_ALLOWED',
          `Plaintext protocol '${opts.url.protocol}' is forbidden; HTTPS required`,
        ),
      );
      return;
    }

    const requestHeaders: Record<string, string> = {
      ...opts.headers,
      host: opts.url.host,
    };

    const pinnedLookup: http.RequestOptions['lookup'] = (
      _hostname,
      lookupOptions,
      callback,
    ) => {
      if (typeof lookupOptions === 'object' && lookupOptions?.all) {
        callback(null, [
          { address: opts.pinnedIp.address, family: opts.pinnedIp.family },
        ]);
        return;
      }
      callback(null, opts.pinnedIp.address, opts.pinnedIp.family);
    };

    let settled = false;
    const resolveOnce = (value: BrokerHttpResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const rejectOnce = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const onResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const contentLengthHeader = res.headers['content-length'];
      const rawContentLength = Array.isArray(contentLengthHeader)
        ? contentLengthHeader[0]
        : contentLengthHeader;
      if (rawContentLength && /^\d+$/.test(rawContentLength.trim())) {
        const declaredBytes = Number(rawContentLength.trim());
        if (declaredBytes > opts.maxResponseBytes) {
          res.destroy();
          req.destroy();
          rejectOnce(
            new Error(
              `BROKER_RESPONSE_TOO_LARGE: response exceeded maxResponseBytes (${opts.maxResponseBytes})`,
            ),
          );
          return;
        }
      }

      res.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > opts.maxResponseBytes) {
          res.destroy();
          req.destroy();
          rejectOnce(
            new Error(
              `BROKER_RESPONSE_TOO_LARGE: response exceeded maxResponseBytes (${opts.maxResponseBytes})`,
            ),
          );
          return;
        }
        chunks.push(buf);
      });
      res.on('end', () => {
        resolveOnce({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          finalUrl: opts.url.toString(),
          pinnedIp: opts.pinnedIp.address,
        });
      });
      res.on('error', rejectOnce);
    };

    const req = isHttps
      ? https.request(
          {
            protocol: 'https:',
            hostname: opts.url.hostname,
            port: opts.url.port ? Number(opts.url.port) : 443,
            path: `${opts.url.pathname}${opts.url.search}`,
            method: opts.method,
            headers: requestHeaders,
            timeout: opts.timeoutMs,
            lookup: pinnedLookup,
            // Preserve exact TLS SNI & hostname certificate validation against URL hostname
            servername: opts.url.hostname,
            rejectUnauthorized: opts.tlsRejectUnauthorized,
            checkServerIdentity: (host, cert) =>
              tls.checkServerIdentity(host, cert),
          },
          onResponse,
        )
      : http.request(
          {
            protocol: 'http:',
            hostname: opts.url.hostname,
            port: opts.url.port ? Number(opts.url.port) : 80,
            path: `${opts.url.pathname}${opts.url.search}`,
            method: opts.method,
            headers: requestHeaders,
            timeout: opts.timeoutMs,
            lookup: pinnedLookup,
          },
          onResponse,
        );

    req.on('timeout', () => {
      req.destroy(new Error(`BROKER_REQUEST_TIMEOUT after ${opts.timeoutMs}ms`));
    });
    req.on('error', rejectOnce);

    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function buildPlacementHeaders(
  placement: Exclude<CredentialPlacement, { type: 'custom_transport' }>,
  handle: OpaqueCredentialHandle,
): Record<string, string> {
  const secretStr = handle[OPAQUE_CREDENTIAL_SECRET]().toString('utf8');
  if (placement.type === 'bearer_header') {
    const headerName = placement.headerName ?? 'authorization';
    return { [headerName]: `Bearer ${secretStr}` };
  }
  if (placement.type === 'header') {
    const prefix = placement.prefix ?? '';
    return { [placement.headerName]: `${prefix}${secretStr}` };
  }
  const encoded = Buffer.from(
    `${placement.username}:${secretStr}`,
    'utf8',
  ).toString('base64');
  return { authorization: `Basic ${encoded}` };
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

/**
 * Single-door credential egress broker enforcing:
 *   resolve metadata -> authorize (lock policy + provider manifest hosts + not revoked
 *   + not expired + DNS public-IP check) -> fail-closed intent audit log -> unseal into
 *   OpaqueCredentialHandle + inject into host-owned placement + TLS-IP-pinned request
 *   with strict redirect policy -> outcome audit log -> guaranteed handle.destroy().
 */
export async function executeWithCredential<T = BrokerHttpResponse>(
  input: ExecuteWithCredentialInput<T>,
): Promise<T> {
  const now = input.now ?? new Date();
  const redirectPolicy: RedirectPolicy = input.redirectPolicy ?? 'ban';
  const maxRedirects =
    redirectPolicy === 'ban' ? 0 : (input.maxRedirects ?? 5);
  const defaultMaxResponseBytes =
    input.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const allowPrivateIpForTest = input.allowPrivateIpForTest ?? false;
  const allowInsecureHttpForTest = input.allowInsecureHttpForTest ?? false;
  const tlsRejectUnauthorized = input.tlsRejectUnauthorized ?? true;
  const runId = input.runId ?? null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.request.url);
  } catch (err) {
    throw new BrokerError('HOST_NOT_ALLOWED', 'Malformed target URL', {
      cause: err,
    });
  }

  const targetHost = normalizeHost(parsedUrl.hostname);

  // 1. Resolve credential metadata & lock state
  const metadata = await input.resolveCredential(input.credentialId);
  if (!metadata) {
    throw new BrokerError(
      'CREDENTIAL_NOT_FOUND',
      `Credential '${input.credentialId}' not found`,
    );
  }

  const { lockState } = metadata;

  const logDenied = async (reasonCode: TelemetryCredentialReasonCode) => {
    try {
      await input.recordAccessEvent({
        credentialId: metadata.credentialId,
        runId,
        lockSeq: lockState.seq,
        phase: 'denied',
        operation: input.operation,
        host: targetHost,
        reasonCode,
      });
    } catch {
      // Never mask the primary authorization denial error
    }
  };

  // 2. Authorize BEFORE any decrypt
  if (lockState.revoked || lockState.lastEventKind === 'revoked') {
    await logDenied('CREDENTIAL_REVOKED');
    throw new BrokerError(
      'CREDENTIAL_REVOKED',
      `Credential '${metadata.credentialId}' is revoked`,
    );
  }

  if (lockState.policy.expiresAt !== null) {
    const expiresMs = Date.parse(lockState.policy.expiresAt);
    if (Number.isNaN(expiresMs) || expiresMs <= now.getTime()) {
      await logDenied('CREDENTIAL_EXPIRED');
      throw new BrokerError(
        'CREDENTIAL_EXPIRED',
        `Credential '${metadata.credentialId}' has expired`,
      );
    }
  }

  if (!allowInsecureHttpForTest && parsedUrl.protocol !== 'https:') {
    await logDenied('HOST_NOT_ALLOWED');
    throw new BrokerError(
      'HOST_NOT_ALLOWED',
      `Protocol '${parsedUrl.protocol}' is forbidden; HTTPS required`,
    );
  }

  const manifestHostSet = new Set(
    input.providerManifestHosts.map(normalizeHost),
  );
  const policyHostSet = new Set(lockState.policy.hosts.map(normalizeHost));
  const authorizedHosts = new Set(
    [...policyHostSet].filter((h) => manifestHostSet.has(h)),
  );

  if (!authorizedHosts.has(targetHost)) {
    await logDenied('HOST_NOT_ALLOWED');
    throw new BrokerError(
      'HOST_NOT_ALLOWED',
      `Host '${targetHost}' is not authorized by both credential lock policy and provider manifest`,
    );
  }

  const allowedOperations = new Set(lockState.policy.operations);
  if (!allowedOperations.has(input.operation)) {
    await logDenied('OPERATION_NOT_ALLOWED');
    throw new BrokerError(
      'OPERATION_NOT_ALLOWED',
      `Operation '${input.operation}' is not authorized by credential lock policy`,
    );
  }

  const resolveOpts: {
    dnsLookup?: DnsLookupFn;
    allowPrivateIpForTest?: boolean;
  } = { allowPrivateIpForTest };
  if (input.dnsLookup !== undefined) {
    resolveOpts.dnsLookup = input.dnsLookup;
  }

  let initialPinnedIp: ResolvedIpAddress;
  try {
    initialPinnedIp = await resolveAndValidateHost(targetHost, resolveOpts);
  } catch (err) {
    const reason: TelemetryCredentialReasonCode =
      err instanceof BrokerError ? err.reasonCode : 'PRIVATE_IP_BLOCKED';
    await logDenied(reason);
    throw err;
  }

  // 3. Fail-closed intent audit log BEFORE unsealing ciphertext
  try {
    await input.recordAccessEvent({
      credentialId: metadata.credentialId,
      runId,
      lockSeq: lockState.seq,
      phase: 'intent',
      operation: input.operation,
      host: targetHost,
      reasonCode: 'AUTHORIZED',
    });
  } catch (err) {
    throw new BrokerError(
      'AUDIT_LOG_FAILED',
      'Failed to persist mandatory pre-decrypt credential intent audit log',
      { cause: err },
    );
  }

  // 4. Unseal ciphertext into OpaqueCredentialHandle and apply inside guaranteed destroy()
  let handle: OpaqueCredentialHandle | null = null;
  let secretCopyForRedaction: Buffer | null = null;
  let basicAuthCombinedForRedaction: Buffer | null = null;

  try {
    const sealed = await input.loadSealedSecret(metadata.credentialId, {
      expectedLockSeq: lockState.seq,
    });
    if (!sealed) {
      await logDenied('DECRYPT_FAILED');
      throw new BrokerError(
        'DECRYPT_FAILED',
        `Ciphertext not found for credential '${metadata.credentialId}'`,
      );
    }

    try {
      handle = unsealCredentialSecret({
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        tag: sealed.tag,
        wrappedDek: sealed.wrappedDek,
        privateKeyPem: input.privateKeyPem,
        aad: sealed.aad,
      });
      secretCopyForRedaction = Buffer.from(handle[OPAQUE_CREDENTIAL_SECRET]());
      if (input.placement.type === 'basic_auth') {
        basicAuthCombinedForRedaction = Buffer.from(
          `${input.placement.username}:${secretCopyForRedaction.toString('utf8')}`,
          'utf8',
        );
      }
    } catch (err) {
      await logDenied('DECRYPT_FAILED');
      throw new BrokerError(
        'DECRYPT_FAILED',
        'Failed to decrypt credential envelope',
        { cause: err },
      );
    }

    const executePinnedHttp = async (
      req: BrokerHttpRequest,
      injectedHeaders: Record<string, string>,
    ): Promise<BrokerHttpResponse> => {
      let currentUrl: URL;
      try {
        currentUrl = new URL(req.url);
      } catch (err) {
        throw new BrokerError('HOST_NOT_ALLOWED', 'Malformed target URL', {
          cause: err,
        });
      }
      if (!allowInsecureHttpForTest && currentUrl.protocol !== 'https:') {
        throw new BrokerError(
          'HOST_NOT_ALLOWED',
          `Protocol '${currentUrl.protocol}' is forbidden; HTTPS required`,
        );
      }

      let currentHost = normalizeHost(currentUrl.hostname);
      // Enforce allowlist BEFORE DNS lookup so unauthorized hosts never trigger DNS resolution.
      if (!authorizedHosts.has(currentHost)) {
        throw new BrokerError(
          'HOST_NOT_ALLOWED',
          `Host '${currentHost}' is not authorized`,
        );
      }

      let currentMethod = req.method ?? 'GET';
      let currentBody = req.body;
      let currentPinned =
        currentHost === targetHost
          ? initialPinnedIp
          : await resolveAndValidateHost(currentHost, resolveOpts);
      const effectiveMaxResponseBytes =
        req.maxResponseBytes ?? defaultMaxResponseBytes;

      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const mergedHeaders: Record<string, string> = {
          ...(req.headers ?? {}),
          ...injectedHeaders,
        };

        const hopOpts: SingleHopOptions = {
          url: currentUrl,
          pinnedIp: currentPinned,
          method: currentMethod,
          headers: mergedHeaders,
          timeoutMs: req.timeoutMs ?? 15_000,
          maxResponseBytes: effectiveMaxResponseBytes,
          allowInsecureHttpForTest,
          tlsRejectUnauthorized,
        };
        if (currentBody !== undefined) {
          hopOpts.body = currentBody;
        }

        const response = await sendSinglePinnedHop(hopOpts);

        if (!isRedirectStatus(response.status)) {
          return response;
        }

        if (redirectPolicy === 'ban') {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            `HTTP ${response.status} redirect denied by strict 'ban' redirect policy`,
          );
        }

        const rawLocation = response.headers.location;
        const location = Array.isArray(rawLocation)
          ? rawLocation[0]
          : rawLocation;
        if (!location) {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            `HTTP ${response.status} redirect missing Location header`,
          );
        }

        if (hop >= maxRedirects) {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            `Redirect limit (${maxRedirects}) exceeded`,
          );
        }

        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch (err) {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            'Malformed Location header in HTTP redirect response',
            { cause: err },
          );
        }
        if (!allowInsecureHttpForTest && nextUrl.protocol !== 'https:') {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            `Redirect downgrade to '${nextUrl.protocol}' blocked`,
          );
        }

        const nextHost = normalizeHost(nextUrl.hostname);
        if (!authorizedHosts.has(nextHost)) {
          throw new BrokerError(
            'REDIRECT_BLOCKED',
            `Redirect target host '${nextHost}' is not authorized by lock policy and provider manifest`,
          );
        }

        currentPinned = await resolveAndValidateHost(nextHost, resolveOpts);
        currentUrl = nextUrl;
        currentHost = nextHost;

        if (response.status === 303) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
      }

      throw new BrokerError(
        'REDIRECT_BLOCKED',
        `Redirect limit (${maxRedirects}) exceeded`,
      );
    };

    let result: T;
    if (input.placement.type === 'custom_transport') {
      result = await input.placement.apply(handle, {
        url: parsedUrl,
        pinnedIp: initialPinnedIp,
        sendPinnedRequest: (req, extraHeaders) =>
          executePinnedHttp(req, extraHeaders ?? {}),
      });
    } else {
      const injectedHeaders = buildPlacementHeaders(input.placement, handle);
      result = (await executePinnedHttp(input.request, injectedHeaders)) as T;
    }

    await input.recordAccessEvent({
      credentialId: metadata.credentialId,
      runId,
      lockSeq: lockState.seq,
      phase: 'applied',
      operation: input.operation,
      host: targetHost,
      reasonCode: 'AUTHORIZED',
    });

    return result;
  } catch (err) {
    const reason: TelemetryCredentialReasonCode =
      err instanceof BrokerError ? err.reasonCode : 'DECRYPT_FAILED';
    if (
      !(
        err instanceof BrokerError &&
        (err.reasonCode === 'DECRYPT_FAILED' ||
          err.reasonCode === 'AUDIT_LOG_FAILED')
      )
    ) {
      await logDenied(reason);
    }

    if (secretCopyForRedaction && err instanceof Error) {
      const secretsToRedact: Buffer[] = [secretCopyForRedaction];
      if (basicAuthCombinedForRedaction) {
        secretsToRedact.push(basicAuthCombinedForRedaction);
      }
      const sanitizeErrorChain = (
        inputErr: unknown,
        depth = 0,
      ): { changed: boolean; value: unknown } => {
        if (depth > 8 || inputErr === null || inputErr === undefined) {
          return { changed: false, value: inputErr };
        }
        if (typeof inputErr === 'string') {
          const redacted = redactSecrets(inputErr, secretsToRedact);
          return { changed: redacted !== inputErr, value: redacted };
        }
        if (inputErr instanceof Error) {
          const sanitizedMsg = redactSecrets(inputErr.message, secretsToRedact);
          const causeRes =
            'cause' in inputErr && inputErr.cause !== undefined
              ? sanitizeErrorChain(inputErr.cause, depth + 1)
              : { changed: false, value: undefined };
          if (sanitizedMsg !== inputErr.message || causeRes.changed) {
            const opts =
              causeRes.value !== undefined ? { cause: causeRes.value } : undefined;
            const rebuilt =
              inputErr instanceof BrokerError
                ? new BrokerError(inputErr.reasonCode, sanitizedMsg, opts)
                : new Error(sanitizedMsg, opts);
            return { changed: true, value: rebuilt };
          }
          return { changed: false, value: inputErr };
        }
        return { changed: false, value: inputErr };
      };

      const sanitized = sanitizeErrorChain(err);
      if (sanitized.changed) {
        throw sanitized.value;
      }
    }
    throw err;
  } finally {
    handle?.destroy();
    secretCopyForRedaction?.fill(0);
    basicAuthCombinedForRedaction?.fill(0);
  }
}
