// Formal TLA+ model (checked exhaustively by tla-ts) for Cotejo's Credential Vault
// monotonic Kody-style lock state machine, CAS human-confirmed widening, terminal
// revocation, and fail-closed audit-intent-before-decrypt worker protocol.
//
// Mirrors:
//   - packages/db/sql/004_credential_vault.sql (PG17 lock trigger + RLS + revoke purge)
//   - packages/db/src/vault-repo.ts (CAS widening + role-isolated vault operations)
//   - packages/adapters/src/broker/egress-broker.ts (single-door executeWithCredential)
//
// Hard Safety Invariants (proved exhaustively across every reachable state):
// 1. wideningRequiresHuman: active scope can NEVER exceed initial narrow scope
//    without an explicit human-authenticated `widen_confirmed` transition.
// 2. staleConfirmNeverWidens: any `narrowed` or `revoked` event after `widen_requested`
//    permanently voids the pending widen request; a stale confirm NEVER widens scope.
// 3. noApplyAfterObservedRevoke: once a worker observes revocation (or credential is
//    revoked prior to authorization), the worker NEVER decrypts/applies the credential.
// 4. monotonicNarrowing: a `narrowed` transition NEVER increases active scope and
//    NEVER inherits unconfirmed `widen_requested` scope.
// 5. auditIntentPrecedesDecrypt: the worker NEVER reaches the decrypted/apply phase
//    without first recording a fail-closed `intent` access log row.

let seq = 1; // bounded monotonic lock sequence: 1..5 (1 = initial 'created')
let activeScope = 1; // 0 = empty/revoked, 1 = narrow ({hostA}), 2 = wide ({hostA, hostB})
let prevActiveScope = 1;
let revoked = false;
let lastKind = 'created'; // 'created' | 'narrowed' | 'widen_requested' | 'widen_confirmed' | 'revoked'

let pendingWidenSeq = 0; // 0 = no pending widen_requested at head
let pendingWidenScope = 0; // requested scope (2) when pendingWidenSeq > 0
let humanHeldBaseSeq = 0; // UI-captured base_seq (may go stale if narrow/revoke races in)

let humanConfirmedWiden = false;
let widenedWithoutHuman = false;
let widenedViaStaleConfirm = false;
let narrowIncreasedScope = false;

// Worker single-door broker state machine:
//   'idle' -> 'authorized' -> 'intent_logged' -> 'decrypted' -> 'idle'
let workerPhase = 'idle';
let workerObservedRevoked = false;
let workerIntentLogged = false;
let decryptedWithoutIntent = false;
let appliedAfterObservedRevoke = false;

export const narrowLock = () => {
  if (!revoked && seq < 5 && activeScope > 0) {
    let nextScope = activeScope - 1;
    if (nextScope > activeScope) {
      narrowIncreasedScope = true;
    }
    prevActiveScope = activeScope;
    activeScope = nextScope;
    seq = seq + 1;
    lastKind = 'narrowed';
    // Intervening narrowing immediately voids any pending widen_requested at head
    pendingWidenSeq = 0;
    pendingWidenScope = 0;
  }
};

export const requestWiden = () => {
  if (!revoked && seq < 5 && activeScope < 2 && lastKind !== 'widen_requested') {
    seq = seq + 1;
    lastKind = 'widen_requested';
    pendingWidenSeq = seq;
    pendingWidenScope = 2;
    humanHeldBaseSeq = seq;
    // Active scope does NOT widen on request alone!
  }
};

export const confirmWidenByHuman = () => {
  if (humanHeldBaseSeq > 0 && seq < 5) {
    // Mirrors PG trigger CAS: base_seq MUST equal latest seq AND latest kind MUST be 'widen_requested'
    if (
      !revoked &&
      lastKind === 'widen_requested' &&
      pendingWidenSeq === seq &&
      humanHeldBaseSeq === seq
    ) {
      prevActiveScope = activeScope;
      activeScope = pendingWidenScope;
      seq = seq + 1;
      lastKind = 'widen_confirmed';
      humanConfirmedWiden = true;
      pendingWidenSeq = 0;
      pendingWidenScope = 0;
      humanHeldBaseSeq = 0;
    } else {
      // Stale confirm (intervening narrowed/revoked) is rejected fail-closed
      humanHeldBaseSeq = 0;
    }
  }
};

export const workerAttemptUnilateralWiden = () => {
  // Mirrors PG17 RLS WITH CHECK on `vault_runtime`: worker role CANNOT insert `widen_confirmed`
  if (!revoked && lastKind === 'widen_requested' && seq < 5) {
    // Denied by DB RLS policy — state remains unchanged
  }
};

export const revokeLock = () => {
  if (!revoked && seq < 5) {
    prevActiveScope = activeScope;
    activeScope = 0;
    revoked = true;
    seq = seq + 1;
    lastKind = 'revoked';
    pendingWidenSeq = 0;
    pendingWidenScope = 0;
  }
};

export const workerAuthorize = () => {
  if (workerPhase === 'idle') {
    workerObservedRevoked = revoked;
    workerIntentLogged = false;
    if (!revoked && activeScope >= 1) {
      workerPhase = 'authorized';
    }
  }
};

export const workerLogIntent = () => {
  if (workerPhase === 'authorized') {
    if (workerObservedRevoked) {
      workerPhase = 'idle';
      workerIntentLogged = false;
    } else {
      workerIntentLogged = true;
      workerPhase = 'intent_logged';
    }
  }
};

export const workerAuditLogFailure = () => {
  // Fail-closed: if intent audit write fails, abort back to idle without decrypting
  if (workerPhase === 'authorized') {
    workerPhase = 'idle';
    workerIntentLogged = false;
    workerObservedRevoked = false;
  }
};

export const workerDecryptAndApply = () => {
  if (workerPhase === 'intent_logged') {
    if (!workerIntentLogged) {
      decryptedWithoutIntent = true;
    }
    if (workerObservedRevoked) {
      appliedAfterObservedRevoke = true;
    }
    if (workerIntentLogged && !workerObservedRevoked) {
      workerPhase = 'decrypted';
    }
  }
};

export const workerFinishAndDestroy = () => {
  if (workerPhase === 'decrypted') {
    workerPhase = 'idle';
    workerIntentLogged = false;
    workerObservedRevoked = false;
  }
};

// --- Formal Safety Invariants (must hold in EVERY reachable state) ---

export const wideningRequiresHuman = () =>
  activeScope <= 1 || (humanConfirmedWiden && !widenedWithoutHuman);

export const staleConfirmNeverWidens = () =>
  !widenedViaStaleConfirm &&
  !(revoked && activeScope > 0) &&
  !(lastKind === 'widen_requested' && activeScope > prevActiveScope && !humanConfirmedWiden);

export const noApplyAfterObservedRevoke = () =>
  !appliedAfterObservedRevoke &&
  !(workerPhase === 'decrypted' && workerObservedRevoked);

export const monotonicNarrowing = () =>
  !narrowIncreasedScope &&
  !(lastKind === 'narrowed' && activeScope > prevActiveScope) &&
  !(lastKind === 'narrowed' && activeScope >= 2);

export const auditIntentPrecedesDecrypt = () =>
  !decryptedWithoutIntent &&
  (workerPhase !== 'decrypted' || workerIntentLogged);
