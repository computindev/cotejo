// Verified batch v1: one approved revision, two required accounts, before/at the earliest TTL.
// A changed input invalidates the cached answer. Only a fresh evaluation can authorize export.
let rpetc = true;
let bankA = true;
let bankB = true;
let duplicateCheck = true;
let purchases = true;
let claimCheck = true;
let payee = true;
let approval = true;
let permission = true;
let exempt = false;
let event = 'none';
let clock = 0;
let checked = true;
let ready = true;
let previousReady = true;

// Select the other supported class before withdrawing evidence (C4 is not mandatory there).
export const selectExemptInvoice = () => {
  if (checked && ready && !exempt) {
    exempt = true;
    claimCheck = false;
    checked = false;
  }
};

// Remove any subset in any order, including from an already held revision.
export const removeRpetc = () => {
  if (checked && rpetc) { rpetc = false; checked = false; }
};
export const removeBankA = () => {
  if (checked && bankA) { bankA = false; checked = false; }
};
export const removeBankB = () => {
  if (checked && bankB) { bankB = false; checked = false; }
};
export const removeDuplicateCheck = () => {
  if (checked && duplicateCheck) { duplicateCheck = false; checked = false; }
};
export const removePurchases = () => {
  if (checked && purchases) { purchases = false; checked = false; }
};
export const removeClaimCheck = () => {
  if (checked && claimCheck) { claimCheck = false; checked = false; }
};
export const removePayee = () => {
  if (checked && payee) { payee = false; checked = false; }
};
export const removeApproval = () => {
  if (checked && approval) { approval = false; checked = false; }
};
export const removePermission = () => {
  if (checked && permission) { permission = false; checked = false; }
};

// Each material change independently invalidates the revision, even with all proofs present.
export const lateCession = () => {
  if (checked && event === 'none') { event = 'ceded'; checked = false; }
};
export const partialPayment = () => {
  if (checked && event === 'none') { event = 'partial'; checked = false; }
};
export const creditNote = () => {
  if (checked && event === 'none') { event = 'credited'; checked = false; }
};
export const changePayee = () => {
  if (checked && event === 'none') { event = 'new_destination'; checked = false; }
};
export const revokePermission = () => {
  if (checked && event === 'none') { event = 'revoked'; checked = false; }
};
export const reachExpiry = () => {
  if (checked && clock === 0) { clock = 1; checked = false; }
};

export const recheck = () => {
  if (!checked) {
    previousReady = ready;
    let evidence = rpetc && bankA && bankB && duplicateCheck && purchases && (exempt || claimCheck);
    let approved = payee && approval && permission;
    ready = evidence && approved && clock < 1 && event === 'none';
    checked = true;
  }
};

export const withdrawalNeverEnablesExport = () => !checked || previousReady || !ready;
export const noExportAfterWithdrawal = () =>
  !checked || !ready || (rpetc && bankA && bankB && duplicateCheck && purchases &&
    (exempt || claimCheck) && payee && approval && permission);
export const materialChangeHolds = () => !checked || !ready || (event === 'none' && clock === 0);
export const completeEvidenceEnablesReview = () =>
  !checked || !(rpetc && bankA && bankB && duplicateCheck && purchases && (exempt || claimCheck) &&
    payee && approval && permission && event === 'none' && clock === 0) || ready;
