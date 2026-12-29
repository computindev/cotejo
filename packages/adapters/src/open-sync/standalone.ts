/**
 * Minimal standalone Open Sync v1 consumer contract entrypoint (`@cotejo/open-sync-v1-contract`).
 *
 * Verification-only surface: strict TypeScript types, runtime validation, protocol/schema
 * versions, verifiable provenance & manifest alignment, and conformance vector execution.
 *
 * Explicitly excludes: financial engine, remote controls, signer/private-key access,
 * credential vault, database/server runtime, and any approval or payment path.
 */
export * from './consumer-types.js';
export * from './consumer-schemas.js';
export * from './consumer-crypto.js';
export * from './consumer-validator.js';
export * from './consumer-conformance.js';
export * from './consumer-provenance.js';
