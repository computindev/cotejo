# Revalidación completa de nómina antes de exportar y ante cambios posteriores (#14)

Esta entrega garantiza que toda exportación de nómina revalide cada obligación, control, vigencia, identidad y aprobación activa en la hora de base de datos posterior al bloqueo (`pg_advisory_xact_lock` + `clock_timestamp()`), sin emitir archivos parciales ni eliminar filas silenciosamente.

## 1. Revisión consistente entre superficies (`batchRevisionId` / `entityRevisionId`)

- `@cotejo/core` (`batch-revalidation.ts`) calcula identificadores deterministas `entityRevisionId` (`ent_<sha256>`) y `batchRevisionId` (`batch_<sha256>`) acotados a organización, entidad legal, RUT autoritativo, formato, versión de política y conjunto exacto de obligaciones con sus evaluaciones, vigencias y decisiones vigentes.
- **Semáforo (`GET /api/semaforo`), MCP (`get_semaforo`), resumen (`GET /api/digest/summary`), vista previa (`POST /api/payment-batches/preview`), exportación (`POST /api/export/payment-batch`) y comprobante (`GET /api/payment-batches/:id/receipt`)** reportan la misma revisión para el mismo estado.

## 2. Bloqueo fail-closed con cero bytes y propuesta de nueva versión

- Si **una sola obligación** falla la revalidación (cesión, duplicado, pago parcial/total, nota de crédito sin vincular, egreso ambiguo, RCV parcial, aprobación vencida/inválida o vencimiento concurrente al `clock_timestamp()` posterior al bloqueo), `POST /api/export/payment-batch`:
  1. Responde `409 PAYMENT_BATCH_BLOCKED` en JSON (**cero bytes CSV**, ningún archivo parcial y cero filas en `payment_batches`).
  2. Jamás elimina filas silenciosamente.
  3. Registra en `payment_batch_proposals` + `payment_batch_proposal_events` una **propuesta de nueva versión** (`proposedRevision`) con un `proposedBatchRevisionId` distinto para el subconjunto válido y `requiresNewApproval: true`.
- Intentar exportar la nueva versión propuesta sin aprobación explícita previa falla cerrado (`409 BATCH_REVISION_REQUIRES_NEW_APPROVAL`). Requiere confirmación humana explícita en `POST /api/payment-batches/proposals/:id/approve` (rol financiero + CSRF JSON + revalidación en vivo de `expectedBatchRevisionId`).

## 3. Comprobante de versión exportada distinto de confirmación bancaria

- Al exportar, `payment_batch_receipts` (`018_batch_revalidation_and_receipts.sql`, append-only con `FORCE RLS`) guarda el comprobante inmutable de la versión exportada con:
  - `receiptKind: 'export_file_generated'`
  - `isBankConfirmation: false`
  - `bankConfirmationStatus: 'not_confirmed_by_bank'`
  - `disclaimerEs` indicando explícitamente que el archivo generado no acredita pago ejecutado ni confirmación bancaria.

## 4. Cesión posterior a la exportación: superación, alerta sin datos sensibles y conciliación obligatoria

- Si ingresa una cesión para una obligación ya incluida en una nómina exportada, dentro de la misma transacción serializada (`evaluateAndPersistCessionInTx` y `recordRpetcBatchAtomic`):
  - Se agrega el evento `superseded_post_export` en `payment_batch_lifecycle_events` (`reconciliation_required = true`, `cannot_recall_from_bank = true`).
  - Se emite una alerta en `payment_batch_alerts` estrictamente libre de datos sensibles (cero RUTs, folios, montos, razones sociales, cuentas bancarias ni correos).
  - Se bloquean descargas de CSV (`GET /api/payment-batches/:id/csv`) y re-exportaciones hasta registrar explícitamente la conciliación bancaria en `POST /api/payment-batches/:id/reconcile`.
