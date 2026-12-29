# Visto bueno vinculado a versión exacta, cuenta y beneficiario (#12)

Esta entrega conecta el maestro de beneficiarios con verificación humana independiente, la vista previa vinculada al contenido exacto (`revisionId`), la confirmación reforzada (*step-up*), los eventos append-only ante cambios materiales y la integración con permisos acotados (#5) y nómina verificada (#8).

## 1. Maestro de beneficiarios y verificación humana independiente

- Tablas append-only en `016_approval_version_binding.sql`: `payees`, `payee_accounts` y `payee_account_events` (con `FORCE ROW LEVEL SECURITY` y privilegios `SELECT, INSERT` exclusivos para `app_runtime`).
- Nunca se persisten números de cuenta bancaria en claro: únicamente `bank_code`, `account_type`, `account_last4` y `account_fingerprint_sha256`.
- Cada cuenta nueva o corregida crea una nueva fila inmutable en `payee_accounts` (`account_seq` monotónico) en estado `pending_verification`, marca la cuenta previa como `superseded` e invalida inmediatamente cualquier aprobación vinculada activa (`ACCOUNT_CHANGED`).
- `verifyPayeeAccount` exige comprobación humana independiente (`verifiedByActorId !== proposedByActorId`, `verifierIsHuman === true`), canal conocido (`known_callback`, `verified_email_domain`, `signed_bank_certificate`, `in_person_validation`, `micro_deposit`), referencia y vigencia explícita.

## 2. Vinculación exacta al contenido (`revisionId`) y confirmación reforzada

- `POST /api/approvals/preview` devuelve el resumen completo sin efectos vinculantes (`binding: false`): empresa (`legalName`, `entityRut` autoritativo), documentos, moneda (`CLP`), monto neto, beneficiario, cuenta de destino verificada, evidencia vigente (evaluaciones y snapshots), versión de política/reglas, permiso acotado opcional (#5), vencimiento y `revisionId` determinista (`rev_<sha256>`).
- `POST /api/approvals/step-up` exige verificación criptográfica real de la prueba de re-autenticación antes de emitir el desafío de un solo uso (`approval_step_up_challenges`), acotado a `(actorId, tenantId, legalEntityId, revisionId)` y con vigencia máxima de 5 minutos. Con Better-auth (`reauth_password`), verifica el hash scrypt almacenado en `account` (`better-auth/crypto`); para métodos externos (`passkey_webauthn`, `totp_mfa`, `hardware_token`) o si no hay verificador configurado, falla cerrado (`403`).
- `POST /api/approvals/confirm` valida en una sola transacción serializada por entidad (`pg_advisory_xact_lock` antes de `clock_timestamp()`):
  - `expectedAssessmentId` (`STALE_ASSESSMENT_CAS`)
  - `expectedRevisionId` (`STALE_REVISION_CONFLICT`)
  - Desafío `stepUpChallengeId` vigente, no reutilizado y coincidente con actor y revisión
  - Permiso acotado `#5` vigente y no revocado cuando está vinculado
  - Ganador único ante dos revisores concurrentes sobre la misma revisión (`REVISION_ALREADY_CONFIRMED`) e idempotencia (`DUPLICATE_IDEMPOTENCY_KEY`)
- **Exigencia transaccional en la exportación de nómina:** `loadReadinessFactsInTx`, `loadExportCandidatesAtomic` y `evaluateBatchInTx` (`POST /api/payment-batches/preview` y `POST /api/export/payment-batch`) comprueban directamente `approval_bindings.valid_until`, la vigencia de la cuenta verificada, la vigencia del permiso vinculado y la deriva material al `clock_timestamp()` de exportación sin depender de una llamada previa a `/revalidate`.

## 3. Reemplazo append-only ante cambios materiales y borrador MCP

- Cualquier modificación de cuenta (`ACCOUNT_CHANGED` / `ACCOUNT_REVOKED`), cesión tardía (`CESSION_CHANGED`), nota de crédito (`AMOUNT_CHANGED`), cambio de regla (`POLICY_CHANGED`), cambio/revocación de permiso (`PERMISSION_CHANGED` / `PERMISSION_REVOKED`) o nueva evidencia (`EVIDENCE_CHANGED`) agrega un evento nuevo en `approval_binding_events` (`event_seq` monotónico) y en `decision_events` (`superseded_by_recheck` o `revoked`), conservando el historial íntegro sin `UPDATE` ni `DELETE`.
- Todos los endpoints mutantes mantienen `jsonCsrfGuard` + rol humano (`FINANCIAL_MUTATION_ROLES`).
- Un enlace de borrador MCP (`draftToken`) nunca aprueba por sí solo: expira (`DRAFT_TOKEN_EXPIRED`), exige sesión autenticada y mismo alcance, y es de un solo uso (`DRAFT_ALREADY_USED`).
