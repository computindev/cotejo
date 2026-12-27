export type DisclosureEncoding = 'raw' | 'base64' | 'base64url' | 'url' | 'json';

export interface DisclosureMatch {
  secretIndex: number;
  encoding: DisclosureEncoding;
}

export interface DisclosureCheckResult {
  disclosed: boolean;
  matches: DisclosureMatch[];
}

interface SecretVariant {
  secretIndex: number;
  encoding: DisclosureEncoding;
  needle: string;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildUrlEncodedForms(value: string): string[] {
  const encoded = encodeURIComponent(value);
  const forms = new Set<string>([encoded]);
  // Also catch lowercase hex percent-encoding (%2f vs %2F) and space-as-+ form encoding
  forms.add(encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  if (encoded.includes('%20')) {
    forms.add(encoded.replaceAll('%20', '+'));
  }
  return [...forms];
}

function buildSecretVariants(
  secrets: readonly (string | Buffer)[],
): SecretVariant[] {
  const variants: SecretVariant[] = [];
  const seenPerSecret = new Map<number, Set<string>>();

  const add = (
    secretIndex: number,
    encoding: DisclosureEncoding,
    needle: string,
  ) => {
    if (needle.length === 0) return;
    let seen = seenPerSecret.get(secretIndex);
    if (!seen) {
      seen = new Set<string>();
      seenPerSecret.set(secretIndex, seen);
    }
    const key = `${encoding}:${needle}`;
    if (!seen.has(key)) {
      seen.add(key);
      variants.push({ secretIndex, encoding, needle });
    }
  };

  for (let i = 0; i < secrets.length; i += 1) {
    const rawInput = secrets[i];
    if (rawInput === undefined) continue;

    const rawBuf = Buffer.isBuffer(rawInput)
      ? rawInput
      : Buffer.from(rawInput, 'utf8');
    if (rawBuf.length === 0) continue;

    const rawStr = Buffer.isBuffer(rawInput)
      ? rawBuf.toString('utf8')
      : rawInput;

    add(i, 'raw', rawStr);

    // Avoid noisy false positives on 1-3 byte encoded forms, while always catching
    // realistic secrets (>= 4 bytes) across raw, base64, base64url, URL, and JSON encodings.
    if (rawBuf.length >= 4) {
      const b64 = rawBuf.toString('base64');
      add(i, 'base64', b64);
      const b64Unpadded = b64.replace(/=+$/, '');
      if (b64Unpadded.length >= 4) {
        add(i, 'base64', b64Unpadded);
      }

      const b64Url = rawBuf.toString('base64url');
      if (b64Url.length >= 4) {
        add(i, 'base64url', b64Url);
      }

      for (const urlForm of buildUrlEncodedForms(rawStr)) {
        if (urlForm !== rawStr) {
          add(i, 'url', urlForm);
        }
      }

      const jsonEscaped = JSON.stringify(rawStr).slice(1, -1);
      if (jsonEscaped !== rawStr) {
        add(i, 'json', jsonEscaped);
      }
    }
  }

  return variants;
}

const BASIC_AUTH_TOKEN_RE = /\bBasic\s+([A-Za-z0-9+/=_-]{4,})\b/g;

function extractRawSecretStrings(
  secrets: readonly (string | Buffer)[],
): Array<{ secretIndex: number; rawStr: string }> {
  const out: Array<{ secretIndex: number; rawStr: string }> = [];
  for (let i = 0; i < secrets.length; i += 1) {
    const rawInput = secrets[i];
    if (rawInput === undefined) continue;
    const rawStr = Buffer.isBuffer(rawInput)
      ? rawInput.toString('utf8')
      : rawInput;
    if (rawStr.length > 0) {
      out.push({ secretIndex: i, rawStr });
    }
  }
  return out;
}

function findBasicAuthDisclosures(
  text: string,
  rawSecrets: readonly { secretIndex: number; rawStr: string }[],
): Array<{ secretIndex: number; token: string }> {
  const hits: Array<{ secretIndex: number; token: string }> = [];
  if (rawSecrets.length === 0) return hits;

  BASIC_AUTH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BASIC_AUTH_TOKEN_RE.exec(text)) !== null) {
    const token = match[1]!;
    let decoded: string;
    try {
      decoded = Buffer.from(token, 'base64').toString('utf8');
    } catch {
      continue;
    }
    if (!decoded) continue;
    for (const { secretIndex, rawStr } of rawSecrets) {
      if (rawStr.length >= 4 && decoded.includes(rawStr)) {
        hits.push({ secretIndex, token });
      }
    }
  }
  return hits;
}

/**
 * Scans `text` for accidental disclosure of any secret in raw, base64 (including
 * `Basic base64(user:secret)`), base64url, URL-encoded, or JSON-escaped form.
 * Returned matches NEVER contain secret material.
 */
export function credentialDisclosureCheck(
  text: string,
  secrets: readonly (string | Buffer)[],
): DisclosureCheckResult {
  if (!text || secrets.length === 0) {
    return { disclosed: false, matches: [] };
  }

  const variants = buildSecretVariants(secrets);
  const matches: DisclosureMatch[] = [];
  const reported = new Set<string>();

  for (const variant of variants) {
    if (text.includes(variant.needle)) {
      const key = `${variant.secretIndex}:${variant.encoding}`;
      if (!reported.has(key)) {
        reported.add(key);
        matches.push({
          secretIndex: variant.secretIndex,
          encoding: variant.encoding,
        });
      }
    }
  }

  const rawSecrets = extractRawSecretStrings(secrets);
  for (const hit of findBasicAuthDisclosures(text, rawSecrets)) {
    const key = `${hit.secretIndex}:base64`;
    if (!reported.has(key)) {
      reported.add(key);
      matches.push({
        secretIndex: hit.secretIndex,
        encoding: 'base64',
      });
    }
  }

  return {
    disclosed: matches.length > 0,
    matches,
  };
}

/**
 * Redacts all raw, base64 (including `Basic base64(user:secret)`), base64url,
 * URL-encoded, and JSON-escaped occurrences of `secrets` from `text`
 * (longest variants first so overlapping encodings leave zero fragments).
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | Buffer)[],
  replacement = '[REDACTED_SECRET]',
): string {
  if (!text || secrets.length === 0) {
    return text;
  }

  const rawSecrets = extractRawSecretStrings(secrets);
  const basicTokens = findBasicAuthDisclosures(text, rawSecrets).map(
    (h) => h.token,
  );

  const uniqueNeedles = [
    ...new Set([
      ...buildSecretVariants(secrets).map((v) => v.needle),
      ...basicTokens,
    ]),
  ].sort((a, b) => b.length - a.length);

  let out = text;
  for (const needle of uniqueNeedles) {
    if (out.includes(needle)) {
      out = out.replace(new RegExp(escapeRegExp(needle), 'g'), replacement);
    }
  }

  return out;
}
