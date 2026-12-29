import {
  validateMinimalMemoryCheckpoint,
  type InvestigationMemoryCheckpoint,
} from '@cotejo/core';
import {
  createDirectDeterministicRunner,
  InvestigationCasConflictError,
  InvestigationDedupConflictError,
  type InvestigationCoordinator,
  type InvestigationMemoryStore,
  type InvestigationRuntimePorts,
} from './runner.js';

export interface PiDurableJournalEntry {
  readonly seq: number;
  readonly eventType: 'state_saved' | 'step_started' | 'step_completed';
  readonly intentId: string;
  readonly revision: number;
  readonly status: InvestigationMemoryCheckpoint['status'];
  readonly blocker: InvestigationMemoryCheckpoint['blocker'];
  readonly recordedAt: string;
}

/**
 * Minimal optional coordinator port for Pi Durable.
 *
 * HARD SECURITY INVARIANT:
 * - Pi Durable ONLY stores validated `InvestigationMemoryCheckpoint` records (zero conversations,
 *   zero documents, zero secrets, zero credentials, zero bank account data).
 * - Pi Durable NEVER evaluates permissions, NEVER accesses local signers/connectors, and
 *   NEVER holds binding approval authority; all financial truth and permission revalidation
 *   remain in Cotejo's deterministic engine.
 */
export interface PiDurableRuntimePort {
  readonly loadState: (intentId: string) => InvestigationMemoryCheckpoint | null;
  readonly findStateByDedupKey: (dedupKey: string) => InvestigationMemoryCheckpoint | null;
  readonly persistStateWithCas: (
    checkpoint: InvestigationMemoryCheckpoint,
    expectedRevision: number | null,
  ) => InvestigationMemoryCheckpoint;
  readonly inspectJournal: (intentId?: string) => readonly PiDurableJournalEntry[];
}

function assertMinimalCheckpointForPiDurable(
  checkpoint: unknown,
  canaries?: Readonly<Record<string, string>>,
): InvestigationMemoryCheckpoint {
  const checked = validateMinimalMemoryCheckpoint(checkpoint, canaries);
  if (!checked.ok || !checked.checkpoint) {
    throw new Error(
      `PI_DURABLE_MINIMAL_MEMORY_VIOLATION (${checked.blocker}): ${checked.violations.join('; ')}`,
    );
  }
  return checked.checkpoint;
}

/**
 * Deterministic, network-free in-process simulation of Pi Durable for offline testing
 * and side-by-side parity comparison against the standalone deterministic runner.
 */
export function createSimulatedPiDurableRuntime(
  canaries?: Readonly<Record<string, string>>,
): PiDurableRuntimePort {
  const states = new Map<string, InvestigationMemoryCheckpoint>();
  const dedupIndex = new Map<string, string>();
  const journal: PiDurableJournalEntry[] = [];

  return {
    loadState(intentId) {
      const cp = states.get(intentId);
      if (!cp) return null;
      return structuredClone(assertMinimalCheckpointForPiDurable(cp, canaries));
    },

    findStateByDedupKey(dedupKey) {
      const intentId = dedupIndex.get(dedupKey);
      if (!intentId) return null;
      const cp = states.get(intentId);
      if (!cp) return null;
      return structuredClone(assertMinimalCheckpointForPiDurable(cp, canaries));
    },

    persistStateWithCas(checkpoint, expectedRevision) {
      const validated = assertMinimalCheckpointForPiDurable(checkpoint, canaries);
      const current = states.get(validated.intentId) ?? null;
      const actualRevision = current ? current.revision : null;
      if (actualRevision !== expectedRevision) {
        throw new InvestigationCasConflictError(
          validated.intentId,
          expectedRevision,
          actualRevision,
        );
      }
      if (expectedRevision === null) {
        const existingIntentId = dedupIndex.get(validated.dedupKey);
        if (existingIntentId && existingIntentId !== validated.intentId) {
          const existing = states.get(existingIntentId)!;
          throw new InvestigationDedupConflictError(validated.dedupKey, existing);
        }
      }

      const cloned = structuredClone(validated);
      states.set(cloned.intentId, cloned);
      dedupIndex.set(cloned.dedupKey, cloned.intentId);

      const eventType: PiDurableJournalEntry['eventType'] =
        cloned.status === 'step_in_flight'
          ? 'step_started'
          : current?.status === 'step_in_flight' && cloned.inFlightStep === null
            ? 'step_completed'
            : 'state_saved';

      journal.push({
        seq: journal.length + 1,
        eventType,
        intentId: cloned.intentId,
        revision: cloned.revision,
        status: cloned.status,
        blocker: cloned.blocker,
        recordedAt: cloned.recordedAt,
      });

      return structuredClone(cloned);
    },

    inspectJournal(intentId) {
      if (!intentId) return structuredClone(journal);
      return structuredClone(journal.filter((entry) => entry.intentId === intentId));
    },
  };
}

/**
 * Optional Pi Durable coordinator adapter.
 *
 * Wraps the exact same deterministic investigation rules from `@cotejo/core`, backing
 * checkpoint persistence and crash-safe journaling with `PiDurableRuntimePort` while
 * enforcing identical minimal-memory, permission-revalidation, and MCP-boundary invariants.
 */
export function createPiDurableCoordinatorAdapter(options: {
  runtime: PiDurableRuntimePort;
  ports: InvestigationRuntimePorts;
  canaries?: Readonly<Record<string, string>> | undefined;
}): InvestigationCoordinator & {
  readonly inspectJournal: (intentId?: string) => readonly PiDurableJournalEntry[];
} {
  const { runtime, ports, canaries } = options;

  const durableStore: InvestigationMemoryStore = {
    load(intentId) {
      const loaded = runtime.loadState(intentId);
      if (!loaded) return null;
      return assertMinimalCheckpointForPiDurable(loaded, canaries);
    },
    findByDedupKey(dedupKey) {
      const found = runtime.findStateByDedupKey(dedupKey);
      if (!found) return null;
      return assertMinimalCheckpointForPiDurable(found, canaries);
    },
    saveWithCas(checkpoint, expectedRevision) {
      const safe = assertMinimalCheckpointForPiDurable(checkpoint, canaries);
      return runtime.persistStateWithCas(safe, expectedRevision);
    },
  };

  const inner = createDirectDeterministicRunner({
    store: durableStore,
    ports,
  });

  return {
    mode: 'pi_durable',

    async startInvestigation(req) {
      const res = await inner.startInvestigation(req);
      return { ...res, mode: 'pi_durable' };
    },

    async resumeInvestigation(req) {
      const res = await inner.resumeInvestigation(req);
      return { ...res, mode: 'pi_durable' };
    },

    async runScheduledCheck(input) {
      const res = await inner.runScheduledCheck(input);
      return { ...res, mode: 'pi_durable' };
    },

    inspectJournal(intentId) {
      return runtime.inspectJournal(intentId);
    },
  };
}
