# BDD Acceptance Specification — Paso 1 (Control Financiero Continuo por Excepción)

> Especificación ejecutable (`Given / When / Then`) redactada en lenguaje de negocio y auditoría.
> Toda regla implementada en `packages/core` y `packages/db` debe partir con estos escenarios en **ROJO** (RED) y pasar a **VERDE** (GREEN) junto con su modelo formal en `tla-ts`.

---

## Feature 1: Prueba de Ausencia y Cobertura por Control (Cero Falsos `clean`)

### Scenario 1.1: Ningún `clean` sin `source_snapshot` completo y fresco
- **Given** una obligación (Factura Electrónica DTE 33) registrada para una entidad legal (`CL`, `RUT`)
- **And** NO existe un `source_snapshot` de `rpetc_cesiones` completo y vigente (`freshness <= 24h`) para el período
- **When** el control `cl.rpetc_cession` evalúa la obligación
- **Then** el resultado DEBE ser `missing_evidence` (JAMÁS `clean`)
- **And** `missing_evidence_specs` DEBE listar explícitamente `rpetc_cesiones (freshness <= 24h, authenticity >= portal_verified)`

### Scenario 1.2: Snapshot completo y fresco produce `clean` con fecha de caducidad
- **Given** una obligación DTE 33 con `source_snapshot` completo y vigente de `rpetc_cesiones` en `t1`
- **And** no existe ningún vínculo `obligation_links(link_type='ceded_to')` con `recorded_at <= t1`
- **When** el control `cl.rpetc_cession` evalúa la obligación en `t1`
- **Then** el resultado DEBE ser `clean`
- **And** `clean_valid_until` DEBE ser el vencimiento del primer archivo usado que caduque, a lo más 24 h después de su descarga

### Scenario 1.3: Regla no aplicable devuelve `not_applicable`
- **Given** una Nota de Crédito (DTE 61) o Factura Exenta sin plazo de reclamo afecto
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** el resultado DEBE ser `not_applicable` (sin contaminar `missing_evidence`)

---

## Feature 2: Test Ancla Bitemporal (`effective_at < t1 < recorded_at <= t2`)

### Scenario 2.1: Cesión RPETC tardía invalida decisión vigente sin reescribir `t1`
- **Given** una obligación DTE 33 evaluada como `clean` en `t1` (con snapshot RPETC completo al `t1`)
- **And** una decisión humana `D1` registrada sobre ese `assessment` en `t1`
- **When** en `t2` (`recorded_at = t2 > t1`) ingresa un nuevo snapshot RPETC informando una cesión ocurrida en `t0` (`effective_at = t0 < t1`)
- **Then** una nueva evaluación `A2` en `t2` DEBE resultar en `exception` (sin modificar `A1`)
- **And** la decisión previa `D1` DEBE transicionar a `superseded_by_recheck`
- **And** una consulta bitemporal `AS OF t1` DEBE seguir devolviendo `clean` (historia inmutable)
- **And** una consulta vigente (`AS OF t2`) DEBE devolver `exception` con vínculo a la cesión

### Scenario 2.2: Interacción Ley 19.983 art. 3 y 9 (NC tras aceptación irrevocable y cesión)
- **Given** una factura DTE 33 con aceptación irrevocable y cesión vigente en RPETC
- **When** ingresa una Nota de Crédito (DTE 61) vinculada a esa factura
- **Then** el control DEBE levantar `exception` advirtiendo posible inoponibilidad de la NC frente al cesionario (factoring)

---

## Feature 3: Detección de Duplicados (Documental vs. Económico vs. Reingesta)

### Scenario 3.1: Reimportación idéntica es idempotente
- **Given** un export RCV que ya fue ingerido con el mismo `cipher_hmac_digest` / identidad documental `(emisor, tipo, folio)` y mismo monto
- **When** se vuelve a importar el mismo export
- **Then** se registra la ocurrencia en `obligation_ingestions`, NO se crea una obligación duplicada y el control de duplicados devuelve `clean`

### Scenario 3.2: Duplicado económico (distinto folio, mismo emisor y monto en ventana cercana)
- **Given** una factura folio `1001` del emisor `E1` por `1.500.000 CLP` el `2026-11-10`
- **When** ingresa otra factura folio `1008` del mismo emisor `E1` por `1.500.000 CLP` el `2026-11-12`
- **Then** el control `cl.duplicate_obligation` DEBE levantar `exception` (`economic_duplicate_candidate`)

---

## Feature 4: Aislamiento Multi-Tenant & Multi-RUT (`FORCE RLS` en Postgres Real)

### Scenario 4.1: Tenant B y Entidad Legal B ven exactamente 0 filas
- **Given** datos reales insertados para `(Tenant A, Entity A1)`, `(Tenant A, Entity A2)` y `(Tenant B, Entity B1)`
- **When** la aplicación consulta bajo el rol `app_runtime` (`NOSUPERUSER NOBYPASSRLS`) con `SET LOCAL app.tenant_id = 'Tenant B'` y `SET LOCAL app.legal_entity_id = 'Entity B1'`
- **Then** solo son visibles las filas de `(Tenant B, Entity B1)` y exactamente `0` filas de `Tenant A`
- **When** consulta bajo `(Tenant A, Entity A1)`
- **Then** ve `0` filas de `(Tenant A, Entity A2)` (aislamiento BPO por entidad legal)
- **When** intenta consultar sin fijar `app.tenant_id` (default-deny)
- **Then** obtiene `0` filas o error fail-closed

---

## Feature 5: Concurrencia, Decisiones y Promoción de Reglas

### Scenario 5.1: Imposible decidir sobre un `assessment` obsoleto (CAS)
- **Given** un `assessment` `A1` que ya fue reemplazado por `A2`
- **When** un usuario intenta registrar una decisión referenciando `A1`
- **Then** el sistema rechaza la operación con conflicto `STALE_ASSESSMENT` (0 mutación)

### Scenario 5.2: Regla aprendida jamás puede relajar control regulatorio protegido
- **Given** una decisión humana sobre una excepción de `cl.rpetc_cession` (`is_regulatory_protected = true`)
- **When** se intenta promover esa decisión como regla recurrente en `rule_versions`
- **Then** el motor rechaza la promoción con `PROTECTED_REGULATORY_CONTROL`

---

## Feature 6: Control #2 — Conciliación Bancaria (Cartola CSV/OFX), Pago Duplicado y Notas de Crédito Parciales

### Scenario 6.1: Ningún `clean` sin `source_snapshot` de `bank_feed` completo y fresco
- **Given** una obligación pagable (DTE 33) con un egreso bancario conciliado por el monto exacto
- **And** NO existe un `source_snapshot` de `bank_feed` completo y vigente (`status = 'complete'`, `valid_until >= evaluatedAt`, antigüedad `<= 24h`)
- **When** el control `cl.bank.reconciliation` evalúa la obligación
- **Then** el resultado DEBE ser `missing_evidence` (`BANK_SNAPSHOT_MISSING`, `BANK_SNAPSHOT_INCOMPLETE` o `BANK_SNAPSHOT_EXPIRED`) y `clean_valid_until` DEBE ser `null` (JAMÁS `clean`)

### Scenario 6.2: Conciliación exacta con cartola completa y fresca produce `clean` con caducidad
- **Given** una obligación DTE 33 por `4.500.000 CLP` sin notas de crédito ni cesiones conflictivas
- **And** existe un `source_snapshot` de `bank_feed` completo y vigente en `t1`
- **And** existe exactamente 1 egreso bancario no reversado por `4.500.000 CLP` vinculado a la obligación
- **When** el control `cl.bank.reconciliation` evalúa la obligación en `t1`
- **Then** el resultado DEBE ser `clean` (`RECONCILED_EXACT`)
- **And** `clean_valid_until` DEBE quedar fijado en `min(snapshot.valid_until, t1 + ttl)`

### Scenario 6.3: Pago duplicado levanta `exception` (`DUPLICATE_PAYMENT_DETECTED`)
- **Given** una obligación DTE 33 por `1.500.000 CLP`
- **When** existen 2 o más egresos bancarios no reversados que liquidan la misma obligación, O dos egresos distintos con idéntico `(counterpartyRut, amountClp)` dentro de la ventana configurable (por defecto 7 días)
- **Then** el control `cl.bank.reconciliation` DEBE devolver `exception` (`DUPLICATE_PAYMENT_DETECTED`) con `clean_valid_until = null` (JAMÁS `clean`)
- **And** `duplicateTransactionIds` DEBE listar los identificadores de ambos egresos

### Scenario 6.4: Nota de Crédito parcial (`dte_61`) reduce `netPayable` y detecta sobrepago bruto
- **Given** una obligación DTE 33 por `1.000.000 CLP` con una Nota de Crédito (`dte_61`) vinculada por `300.000 CLP` (previa a cualquier cesión)
- **Then** el monto neto a pagar (`netPayableClp`) DEBE calcularse determinísticamente como `700.000 CLP`
- **When** ingresa un único egreso bancario por `700.000 CLP` con snapshot `bank_feed` completo y fresco
- **Then** el control DEBE devolver `clean` (`RECONCILED_WITH_PARTIAL_CREDIT_NOTE`) con `clean_valid_until != null`
- **When** en cambio ingresa un egreso bancario por el bruto `1.000.000 CLP` ignorando la Nota de Crédito
- **Then** el control DEBE devolver `exception` (`OVERPAYMENT_IGNORING_CREDIT_NOTE`) con `remainingBalanceClp = -300.000`

### Scenario 6.5: Guardia de inoponibilidad de Nota de Crédito post-cesión (Ley 19.983)
- **Given** una factura DTE 33 cedida en RPETC (Ley 19.983) en `t0`
- **And** una Nota de Crédito (`dte_61`) vinculada que llega o surte efecto en `t1 >= t0` (post-cesión)
- **When** el control `cl.bank.reconciliation` evalúa la obligación
- **Then** el resultado DEBE ser `exception` (`CREDIT_NOTE_INOPONIBLE_POST_CESSION`) en lugar de netear silenciosamente el monto a pagar

### Scenario 6.6: Subpago, factura impaga en cartola completa, NC excedente y documento no pagable
- **Given** un snapshot `bank_feed` completo y fresco
- **When** el egreso bancario es menor que `netPayable` (`0 < totalPaid < netPayable`)
- **Then** el control DEBE devolver `exception` (`UNDERPAYMENT_OR_PARTIAL_PAYMENT`) informando `remainingBalanceClp`
- **When** no existe ningún egreso bancario para una obligación con `netPayable > 0`
- **Then** el control DEBE devolver `exception` (`PAYMENT_NOT_FOUND_IN_STATEMENT`)
- **When** la suma de Notas de Crédito excede el monto bruto de la obligación
- **Then** el control DEBE devolver `exception` (`CREDIT_NOTE_EXCEEDS_OBLIGATION`)
- **When** se evalúa una Nota de Crédito independiente (`dte_61`) como obligación
- **Then** el control DEBE devolver `not_applicable` (`NON_PAYABLE_DOCUMENT_TYPE`)

### Scenario 6.7: Emparejamiento determinista en lote (`matchBankTransactionsToObligations`) sin adivinar ambigüedades
- **Given** un conjunto de obligaciones pagables y egresos bancarios importados desde CSV/OFX
- **When** `matchBankTransactionsToObligations` vincula egresos por (1) folio explícito + RUT normalizado y (2) monto neto exacto + RUT normalizado dentro de ventana de fechas
- **Then** los candidatos únicos se vinculan determinísticamente sin depender del orden de entrada
- **And** cuando múltiples obligaciones coinciden con el mismo `(RUT, folio)` o `(RUT, monto neto)` en ventana, el motor DEBE reportar la transacción en `ambiguous` en lugar de adivinar

---

## Feature 7: Control #4 — Plazo Legal de Reclamo SII 8 Días (Ley 19.983 Art. 3 y 9)

### Scenario 7.1: Ningún `clean` sin `source_snapshot` de `sii_rcv` completo y fresco ni fecha de recepción SII
- **Given** una obligación DTE 33 recibida en el SII dentro de la ventana segura (`> 2` días restantes) o ya aceptada irrevocablemente sin conflicto
- **And** NO existe un `source_snapshot` de `sii_rcv` completo y vigente (`status = 'complete'`, `valid_until >= evaluatedAt`, antigüedad `<= 24h`), O falta el timestamp `siiReceivedAt`
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** el resultado DEBE ser `missing_evidence` (`RCV_SNAPSHOT_MISSING`, `RCV_SNAPSHOT_INCOMPLETE`, `RCV_SNAPSHOT_EXPIRED` o `SII_RECEIPT_TIMESTAMP_MISSING`) y `clean_valid_until` DEBE ser `null` (JAMÁS `clean`)

### Scenario 7.2: Documentos no afectos (`dte_61`, `dte_34`, `dte_39`, `other`) siempre devuelven `not_applicable`
- **Given** una obligación de tipo `dte_61` (Nota de Crédito), `dte_34` (Factura Exenta), `dte_39` (Boleta) u `other`
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación (incluso sin snapshots RCV)
- **Then** el resultado DEBE ser `not_applicable` (`NON_APPLICABLE_DOCUMENT_TYPE`) sin contaminar `missing_evidence` ni `exception`

### Scenario 7.3: Ventana segura dentro de los 8 días (`daysRemaining > 2`) devuelve `clean` acotado al vencimiento
- **Given** una factura DTE 33 con `siiReceivedAt` hace 3 días (`daysRemaining = 5 > 2`) y un `source_snapshot` de `sii_rcv` completo y fresco
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** el resultado DEBE ser `clean` (`WITHIN_8_DAY_CLAIM_WINDOW`)
- **And** `clean_valid_until` DEBE quedar acotado a `min(snapshot.validUntil, snapshot.recordedAt + ttl, evaluatedAt + ttl, claimDeadlineAt)`

### Scenario 7.4: Alerta urgente de vencimiento (`0 <= daysRemaining <= 2`) levanta `exception`
- **Given** una factura DTE 33 con `0 <= daysRemaining <= 2` respecto de `siiReceivedAt + 8 días`
- **And** no existe reclamo oportuno ni aceptación registrada en el SII
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** el resultado DEBE ser `exception` (`CLAIM_WINDOW_EXPIRING_URGENT`) con `clean_valid_until = null` para que finanzas actúe antes de perder el derecho legal a reclamar

### Scenario 7.5: Reclamo oportuno en el SII dentro de los 8 días devuelve `clean` (`CLAIMED_WITHIN_8_DAYS`)
- **Given** una factura DTE 33 con `source_snapshot` de `sii_rcv` completo y fresco
- **And** un evento de reclamo SII (`claim_content`, `claim_partial_delivery` o `claim_total_delivery`) con `effectiveAt <= siiReceivedAt + 8 días`
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación (incluso después de transcurridos los 8 días)
- **Then** `irrevocablyAccepted` DEBE ser `false`, `claimedInWindow` DEBE ser `true` y el resultado DEBE ser `clean` (`CLAIMED_WITHIN_8_DAYS`) con `clean_valid_until != null`

### Scenario 7.6: Aceptación irrevocable (> 8 días o aceptación expresa) sin conflicto devuelve `clean`
- **Given** una factura DTE 33 con `evaluatedAt > siiReceivedAt + 8 días` sin reclamo oportuno (o con aceptación expresa `accept_content`/`accept_delivery`)
- **And** NO existe la combinación de cesión RPETC vigente + Nota de Crédito (`dte_61`) vinculada
- **And** existe un `source_snapshot` de `sii_rcv` completo y fresco
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** `irrevocablyAccepted` DEBE ser `true` y el resultado DEBE ser `clean` (`IRREVOCABLY_ACCEPTED_NO_CONFLICT`) con `clean_valid_until != null`

### Scenario 7.7: Inoponibilidad de Nota de Crédito tras aceptación irrevocable y cesión (Ley 19.983 Art. 3 y 9)
- **Given** una factura DTE 33 irrevocablemente aceptada (por transcurso de > 8 días o aceptación expresa)
- **And** una cesión registrada en RPETC (`sii_rpetc`) y una Nota de Crédito (`dte_61`) vinculada visibles al corte bitemporal `asOfRecordedAt`
- **When** el control `cl.sii_8day_claim_window` evalúa la obligación
- **Then** el resultado DEBE ser `exception` (`CREDIT_NOTE_INOPONIBLE_LEY_19983`) con `clean_valid_until = null` (JAMÁS `clean`)
- **And** cualquier decisión previa activa `approve_for_payment` DEBE listarse en `invalidatesPriorDecisionIds`

---

## Feature 8: Semáforo, cargas, nóminas y enlaces de aprobación (Milestone 10)

### Scenario 8.1: Sin cesiones vigentes y atestiguadas, nada pasa a verde
- **Given** una factura cargada desde el Registro de Compras
- **When** se carga un archivo de cesiones sin marcar la confirmación de descarga
- **Then** el snapshot DEBE guardarse como `partial` y la factura DEBE quedar en amarillo (`sin_verificar`)
- **And** `validUntil` DEBE ser la hora de descarga + 24 h, nunca la hora de carga

### Scenario 8.1.1: El verde exige cesiones desde la emisión hasta hoy
- **Given** una factura emitida en noviembre y pagada a fines de diciembre
- **When** solo se cargan las cesiones de diciembre
- **Then** la factura DEBE quedar en amarillo con `RPETC_PERIOD_NOT_COVERED` y la pantalla DEBE nombrar el mes que falta
- **And** al cargar noviembre DEBE pasar a verde y mostrar qué archivos la respaldan, sus fechas y quién los subió

### Scenario 8.1.2: Un archivo de cesiones debe decir qué cubre
- **Given** un archivo sin la línea `DATOS_CONSULTA`, o consultado como `CEDENTE` o `CESIONARIO`
- **When** se intenta usar como evidencia
- **Then** la pantalla DEBE rechazarlo y la API DEBE guardarlo a lo más como `partial`

### Scenario 8.2: Un archivo de otra empresa no escribe nada
- **Given** un archivo cuyo RUT no es el de la empresa activa
- **When** se intenta cargar
- **Then** la carga DEBE rechazarse (`UPLOAD_WRONG_ENTITY`) sin crear filas

### Scenario 8.3: La nómina se vuelve a verificar al descargar
- **Given** una nómina en revisión con una factura aprobada
- **When** llega una cesión de esa factura antes de la descarga
- **Then** la nómina completa DEBE bloquearse y no se descarga ningún archivo

### Scenario 8.4: Un enlace de aprobación admite una sola respuesta
- **Given** un enlace `/review#draft=...` vigente
- **When** una persona de finanzas autenticada lo aprueba o rechaza
- **Then** se registra una decisión y cualquier uso posterior DEBE responder `DRAFT_ALREADY_USED`
- **And** rechazar una aprobación registra `hold_payment`

### Scenario 8.5: Ayuda no puede aprobar ni pagar
- **Given** una pregunta en `Ayuda`
- **When** se pide aprobar una factura
- **Then** a lo más se prepara un borrador y el número de decisiones NO cambia
