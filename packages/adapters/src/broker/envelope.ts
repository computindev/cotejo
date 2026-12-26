import crypto from 'node:crypto';
import util from 'node:util';

export const REDACTED_OPAQUE_CREDENTIAL = '[REDACTED_OPAQUE_CREDENTIAL]';

/**
 * Symbol-keyed accessor for reading the live plaintext Buffer inside
 * host-owned broker transport placement. Never exposed on enumerable keys,
 * JSON serialization, string coercion, or `util.inspect`.
 */
export const OPAQUE_CREDENTIAL_SECRET: unique symbol = Symbol(
  'cotejo.vault.opaqueCredentialSecret',
);

const secretStorage = new WeakMap<OpaqueCredentialHandle, Buffer | null>();

export interface VaultEnvelopeAad {
  tenantId: string;
  legalEntityId: string;
  credentialId: string;
  secretVersion: number;
  kind: string;
}

export interface VaultKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface SealCredentialSecretInput {
  plaintext: string | Buffer;
  publicKeyPem: string;
  kekId: string;
  aad: VaultEnvelopeAad;
}

export interface SealedCredentialSecret {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  wrappedDek: Buffer;
  kekId: string;
}

export interface UnsealCredentialSecretInput {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  wrappedDek: Buffer;
  privateKeyPem: string;
  aad: VaultEnvelopeAad;
}

/**
 * Deterministic canonical JSON encoding of the envelope AAD binding ciphertext to
 * (tenantId, legalEntityId, credentialId, secretVersion, kind).
 */
export function canonicalizeEnvelopeAad(aad: VaultEnvelopeAad): Buffer {
  if (
    !aad.tenantId ||
    !aad.legalEntityId ||
    !aad.credentialId ||
    !Number.isInteger(aad.secretVersion) ||
    aad.secretVersion < 1 ||
    !aad.kind
  ) {
    throw new Error('INVALID_VAULT_ENVELOPE_AAD');
  }
  return Buffer.from(
    JSON.stringify({
      credentialId: aad.credentialId,
      kind: aad.kind,
      legalEntityId: aad.legalEntityId,
      secretVersion: aad.secretVersion,
      tenantId: aad.tenantId,
    }),
    'utf8',
  );
}

/**
 * Generates an RSA key pair (default 2048-bit) for RSA-OAEP-SHA256 DEK wrapping.
 * Intended for tests and local development bootstrap; production mounts separate
 * public (HTTP API) and private (isolated sync worker) PEM keys.
 */
export function generateVaultKeyPair(modulusLength = 2048): VaultKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: {
      type: 'spki',
      format: 'pem',
    },
    privateKeyEncoding: {
      type: 'pkcs8',
      format: 'pem',
    },
  });

  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

/**
 * Non-serializable credential handle storing decrypted bytes in a module-private
 * WeakMap. `JSON.stringify`, `String(...)`, template interpolation, and `util.inspect`
 * all yield `'[REDACTED_OPAQUE_CREDENTIAL]'`. Calling `destroy()` zeroes the Buffer
 * in-place and permanently detaches it.
 */
export class OpaqueCredentialHandle {
  constructor(secretBytes: Buffer) {
    const ownedCopy = Buffer.from(secretBytes);
    secretStorage.set(this, ownedCopy);
  }

  get destroyed(): boolean {
    return secretStorage.get(this) == null;
  }

  get byteLength(): number {
    const buf = secretStorage.get(this);
    return buf ? buf.length : 0;
  }

  [OPAQUE_CREDENTIAL_SECRET](): Buffer {
    const buf = secretStorage.get(this);
    if (!buf) {
      throw new Error('OPAQUE_CREDENTIAL_DESTROYED');
    }
    return buf;
  }

  destroy(): void {
    const buf = secretStorage.get(this);
    if (buf) {
      buf.fill(0);
      secretStorage.set(this, null);
    }
  }

  toJSON(): string {
    return REDACTED_OPAQUE_CREDENTIAL;
  }

  toString(): string {
    return REDACTED_OPAQUE_CREDENTIAL;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED_OPAQUE_CREDENTIAL;
  }

  [util.inspect.custom](): string {
    return REDACTED_OPAQUE_CREDENTIAL;
  }
}

/**
 * Asymmetric hybrid envelope encryption:
 * - Generates a fresh 256-bit AES-256-GCM DEK and 96-bit IV per secret version.
 * - Authenticates canonical AAD `(tenantId, legalEntityId, credentialId, secretVersion, kind)`.
 * - Wraps the DEK with RSA-OAEP-SHA256 using the public key only (supports arbitrarily
 *   large PEM / `.p12` payloads with no 512-char cap).
 * - Zeroes the ephemeral DEK buffer before returning.
 */
export function sealCredentialSecret(
  input: SealCredentialSecretInput,
): SealedCredentialSecret {
  const plaintextBuf = Buffer.isBuffer(input.plaintext)
    ? Buffer.from(input.plaintext)
    : Buffer.from(input.plaintext, 'utf8');

  if (plaintextBuf.length === 0) {
    throw new Error('VAULT_EMPTY_SECRET');
  }
  if (!input.kekId || input.kekId.trim().length === 0) {
    throw new Error('VAULT_INVALID_KEK_ID');
  }

  const aadBuf = canonicalizeEnvelopeAad(input.aad);
  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(aadBuf);
    const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    const wrappedDek = crypto.publicEncrypt(
      {
        key: input.publicKeyPem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dek,
    );

    return {
      ciphertext,
      iv,
      tag,
      wrappedDek,
      kekId: input.kekId.trim(),
    };
  } finally {
    dek.fill(0);
    plaintextBuf.fill(0);
  }
}

/**
 * Unseals an asymmetric hybrid envelope into a non-serializable `OpaqueCredentialHandle`.
 * Fails closed on wrong private key, tampered ciphertext/tag, or mismatched AAD.
 */
export function unsealCredentialSecret(
  input: UnsealCredentialSecretInput,
): OpaqueCredentialHandle {
  if (input.iv.length !== 12) {
    throw new Error('VAULT_INVALID_IV_LENGTH');
  }
  if (input.tag.length !== 16) {
    throw new Error('VAULT_INVALID_TAG_LENGTH');
  }

  const aadBuf = canonicalizeEnvelopeAad(input.aad);
  const dek = crypto.privateDecrypt(
    {
      key: input.privateKeyPem,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    input.wrappedDek,
  );

  try {
    if (dek.length !== 32) {
      throw new Error('VAULT_INVALID_DEK_LENGTH');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, input.iv, {
      authTagLength: 16,
    });
    decipher.setAAD(aadBuf);
    decipher.setAuthTag(input.tag);
    const plaintext = Buffer.concat([
      decipher.update(input.ciphertext),
      decipher.final(),
    ]);
    const handle = new OpaqueCredentialHandle(plaintext);
    plaintext.fill(0);
    return handle;
  } finally {
    dek.fill(0);
  }
}
