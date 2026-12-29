# Conciliación de Nóminas con Cartola Bancaria (Issue #21)

Cotejo concilia cada nómina exportada contra las cartolas bancarias importadas sin instruir pagos ni sobrescribir historia, para impedir repeticiones inciertas cuando el resultado bancario no está confirmado.

## Principios e Invariantes

1. **Expediente inmutable por obligación (`append-only`):**
   - Todas las relaciones entre obligaciones, nóminas exportadas (`payment_batches`), movimientos bancarios (`bank_statement_movements`), abonos parciales, notas de crédito (`dte_61`), devoluciones/rechazos y resoluciones humanas (`reconciliation_allocations`) se registran solo por inserción (`SELECT, INSERT` para `app_runtime`, `FORCE ROW LEVEL SECURITY`).
   - Cada resolución humana referencia el `ambiguous_hold` previo vía `supersedes_allocation_id` y registra `cause_code`, `rationale` y `actor_id` sin eliminar ni mutar el registro original.

2. **Modelo explícito de 5 estados por obligación:**
   - `paid` (`pagado`): suma neta observada (`grossPaidClp - refundedClp`) cubre el saldo neto exigible (`grossAmountClp - creditNotesTotalClp`).
   - `partially_paid` (`parcialmente_pagado`): existen abonos confirmados menores al saldo neto exigible (incluye pago parcial tras devolución parcial).
   - `confirmed_rejected` (`rechazado_confirmado`): existe evidencia explícita de rechazo bancario o devolución total confirmada, sin ambigüedades abiertas. **Único estado donde `mayRepeatPayment === true`.**
   - `unknown` (`desconocido`): existe una ambigüedad abierta pendiente de revisión humana, o bien la obligación fue exportada en nómina, hay una cartola `complete` y vigente cubriendo la fecha de nómina, pero no aparece ni el cargo ni un aviso de rechazo. Bloquea repetición (`mayRepeatPayment === false`).
   - `missing_evidence` (`falta_de_evidencia`): falta cartola, la cartola está `partial`/`failed`, está vencida o su ventana de fechas no cubre la nómina. **Invariante duro: la ausencia de un movimiento en una cartola incompleta, vencida o fuera de ventana NUNCA demuestra rechazo bancario.**

3. **Reglas reproducibles de cruce y cola de ambigüedades:**
   - **Idempotencia en reimportación:** `UNIQUE (tenant_id, legal_entity_id, account_key, currency, dedup_key)` garantiza que reimportar el mismo archivo produce `0` movimientos nuevos, idéntico saldo pendiente y `0` instrucciones de pago.
   - **Coincidencias únicas:**
     1. Folio + RUT normalizado (`unique_folio_and_rut`, soporta varios abonos parciales).
     2. Pago agrupado por total exacto de nómina multi-factura (`unique_batch_grouped_payment` → `grouped_payment_split`).
     3. Monto neto exacto (descontando notas de crédito `dte_61` o saldo remanente) + RUT (`unique_exact_net_amount_and_rut`).
     4. Pago agrupado del mismo proveedor por suma única de subconjunto abierto (`unique_supplier_grouped_payment`).
     5. Devoluciones y rechazos (`unique_refund_return_match` / `unique_confirmed_rejection`).
   - **Ambigüedades (`ambiguous_hold`):** múltiples facturas de igual monto y RUT, múltiples nóminas con igual total, múltiples subconjuntos, abonos sin folio o cargos sin RUT atribuible se envían a revisión humana y bloquean la exportación repetida (`409 PAYMENT_BATCH_BLOCKED`, `AMBIGUOUS_BANK_PAYMENT`), incluso con `allowReexport: true`.
   - **Aislamiento multimoneda:** movimientos en monedas distintas a `CLP` nunca se cruzan automáticamente contra facturas `CLP` y una cartola `partial` en otra moneda no contamina la cobertura `CLP`.

4. **Totales de control por cuenta/moneda y cero instrucciones de pago:**
   - Cada corrida (`reconciliation_runs`, con `CHECK (payment_instructions_emitted = 0)`) expone totales de control por `(accountKey, currency)` y ventana (`windowStart`, `windowEnd`): total exportado, salidas observadas, devoluciones, salidas netas, diferencias, saldo pendiente y conteo de estados y ambigüedades.
   - Tanto la importación como la resolución humana reevalúan Control #2 (`cl.bank.reconciliation`) y los controles afectados sin emitir jamás instrucciones de pago (`paymentInstructionsEmitted: 0`).

## API HTTP (`@cotejo/server`)

- `GET /api/reconciliation/batches` (filtros opcionales: `asOf`, `accountKey`, `currency`) — vista completa de expedientes, totales de control por cuenta/moneda y ambigüedades abiertas.
- `GET /api/obligations/:id/reconciliation-dossier` (`asOf` opcional) — expediente inmutable de una obligación.
- `POST /api/reconciliation/statements/import` (`FINANCIAL_MUTATION_ROLES`, `jsonCsrfGuard`) — importa cartola CSV/OFX con `accountKey`, `currency`, `windowStart`, `windowEnd`, `status` y validación de RUT de entidad (`422 UPLOAD_WRONG_ENTITY`).
- `POST /api/reconciliation/resolutions` (`FINANCIAL_MUTATION_ROLES`, `jsonCsrfGuard`) — resuelve un movimiento ambiguo (`assign_obligations`, `assign_refund`, `confirm_rejection`, `mark_non_payable_expense`) con `causeCode` y `rationale` obligatorios.
