import { sha256HexBytes } from './consumer-crypto.js';
import {
  ConformanceTrustBindingsFileSchema,
  ConformanceVectorFileSchema,
} from './consumer-schemas.js';
import {
  OPEN_SYNC_DISCLOSURE_CONTRACT,
  OPEN_SYNC_PROTOCOL_VERSION,
  type ConformanceTrustBindingsFile,
  type ConformanceVectorFile,
  type SyncedStatusProjection,
} from './consumer-types.js';
import { createOpenSyncConsumerValidator } from './consumer-validator.js';

// ---------------------------------------------------------------------------
// Deterministic Conformance Vector Execution & Expected-vs-Observed Matrix
// ---------------------------------------------------------------------------

export interface OpenSyncVectorExecutionResult {
  readonly vectorId: string;
  readonly file: string | null;
  readonly description: string;
  readonly evaluatedAt: string;
  readonly initialState: {
    readonly trustBindingsCount: number;
    readonly seedEnvelopesCount: number;
    readonly revokedDeviceIds: readonly string[];
    readonly pauseGlobal: boolean;
  };
  readonly expectedAccepted: boolean;
  readonly expectedCode: string | null;
  readonly observedAccepted: boolean;
  readonly observedCode: string;
  readonly passed: boolean;
  readonly rawEnvelopeSha256: string;
  readonly signedBytesUnmodified: boolean;
  readonly projection: SyncedStatusProjection | null;
}

export function runOpenSyncConformanceVector(
  trustBindings: ConformanceTrustBindingsFile,
  vector: ConformanceVectorFile,
  options?: { readonly file?: string | undefined },
): OpenSyncVectorExecutionResult {
  const parsedTrust = ConformanceTrustBindingsFileSchema.parse(trustBindings);
  const parsedVector = ConformanceVectorFileSchema.parse(vector);
  const rawPayload =
    parsedVector.rawEnvelope !== undefined
      ? parsedVector.rawEnvelope
      : JSON.stringify(parsedVector.envelope);
  const rawBytesBefore = new TextEncoder().encode(rawPayload);
  const rawEnvelopeSha256 = sha256HexBytes(rawBytesBefore);

  const initialState = {
    trustBindingsCount: parsedTrust.bindings.length,
    seedEnvelopesCount: parsedVector.preconditions?.seedEnvelopes?.length ?? 0,
    revokedDeviceIds: (parsedVector.preconditions?.revokeDeviceIds ?? []).map((r) => r.deviceId),
    pauseGlobal: parsedVector.preconditions?.pauseGlobal === true,
  };

  const makeResult = (
    observedAccepted: boolean,
    observedCode: string,
    projection: SyncedStatusProjection | null,
  ): OpenSyncVectorExecutionResult => {
    const rawBytesAfter = new TextEncoder().encode(rawPayload);
    const signedBytesUnmodified = sha256HexBytes(rawBytesAfter) === rawEnvelopeSha256;
    const expectedCode = parsedVector.expected.code ?? null;
    const passed =
      signedBytesUnmodified &&
      observedAccepted === parsedVector.expected.accepted &&
      (expectedCode === null || observedCode === expectedCode);
    return {
      vectorId: parsedVector.vectorId,
      file: options?.file ?? null,
      description: parsedVector.description,
      evaluatedAt: parsedVector.evaluatedAt,
      initialState,
      expectedAccepted: parsedVector.expected.accepted,
      expectedCode,
      observedAccepted,
      observedCode,
      passed,
      rawEnvelopeSha256,
      signedBytesUnmodified,
      projection,
    };
  };

  if (
    parsedTrust.disclosureContractDigestSha256 !== OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256
  ) {
    return makeResult(false, 'DISCLOSURE_DIGEST_DRIFT', null);
  }

  let now = new Date(parsedVector.preconditions?.seedEvaluatedAt ?? parsedVector.evaluatedAt);
  const validator = createOpenSyncConsumerValidator({ clock: () => now });

  for (const binding of parsedTrust.bindings) {
    const bound = validator.bindDevice(binding);
    if (!bound.ok) {
      return makeResult(false, `BIND_FAILED:${bound.code}`, null);
    }
  }

  if (parsedVector.preconditions?.seedEnvelopes) {
    for (const seed of parsedVector.preconditions.seedEnvelopes) {
      const seeded = validator.ingestRawEnvelope(JSON.stringify(seed));
      if (!seeded.ok) {
        return makeResult(false, `SEED_FAILED:${seeded.code}`, null);
      }
    }
  }

  if (parsedVector.preconditions?.revokeDeviceIds) {
    for (const target of parsedVector.preconditions.revokeDeviceIds) {
      validator.revokeDevice({
        ...target,
        actorId: 'owner@synthetic.example',
        reason: 'conformance_vector_precondition',
      });
    }
  }

  if (parsedVector.preconditions?.pauseGlobal) {
    validator.pauseProtocol({
      scope: 'global',
      actorId: 'owner@synthetic.example',
      reason: 'conformance_vector_pause',
    });
  }

  now = new Date(parsedVector.evaluatedAt);
  const result = validator.ingestRawEnvelope(rawBytesBefore);
  return makeResult(
    result.ok,
    result.ok ? 'SYNC_STATUS_ACCEPTED' : result.code,
    result.ok ? result.projection : null,
  );
}

export interface OpenSyncConformanceSuiteReport {
  readonly protocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly totalVectors: number;
  readonly passedVectors: number;
  readonly failedVectors: number;
  readonly allPassed: boolean;
  readonly matrix: readonly OpenSyncVectorExecutionResult[];
}

export function runOpenSyncConformanceSuite(
  trustBindings: ConformanceTrustBindingsFile,
  vectors: readonly { readonly file?: string | undefined; readonly vector: ConformanceVectorFile }[],
): OpenSyncConformanceSuiteReport {
  const matrix = vectors.map((entry) =>
    runOpenSyncConformanceVector(trustBindings, entry.vector, { file: entry.file }),
  );
  const passedVectors = matrix.filter((row) => row.passed).length;
  const failedVectors = matrix.length - passedVectors;
  return {
    protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
    totalVectors: matrix.length,
    passedVectors,
    failedVectors,
    allPassed: failedVectors === 0 && matrix.length > 0,
    matrix,
  };
}
