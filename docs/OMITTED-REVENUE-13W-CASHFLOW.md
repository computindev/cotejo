# Revisión de Ingresos Omitidos y Proyección de Caja a 13 Semanas (Issue #29)

Este documento describe el contrato determinista, los límites de aislamiento y seguridad, los dos escenarios sintéticos reproducibles sin modelo y las tablas de evidencia de cierre para la extensión de Cotejo a **ingresos omitidos** y **caja proyectada a 13 semanas**.

## 1. Arquitectura y Cadena de Evidencia (6 Etapas)

El módulo `@cotejo/adapters/revenue-cashflow` ([packages/adapters/src/revenue-cashflow/](../packages/adapters/src/revenue-cashflow/index.ts)) opera de forma 100% determinista, sin red, sin acceso a disco y sin reloj de pared (`Date.now()` / `new Date()`), exigiendo marcas explícitas `asOfRecordedAt` y `evaluatedAt`.

1. **Cadena vinculada de 6 etapas por empresa y proyecto:**
   - **Orden** (`PurchaseOrderRecord`)
   - **Prestación** (`ServiceDeliveryRecord`)
   - **Recepción** (`ReceptionRecord`)
   - **Cambio aprobado** (`ApprovedChangeOrderRecord` — requiere `approvalStatus === 'approved'` y `approvedByRef !== null`)
   - **Factura** (`SalesInvoiceRecord` — `issued`, `voided` o `credit_note`)
   - **Abono** (`PaymentReceiptRecord` — `confirmed` o `reversed`, validado contra la factura y orden del mismo proyecto)
2. **Separación estricta de datos y permisos por empresa y proyecto:**
   - Toda evaluación exige una autorización `ProjectReviewAuthorization` firmada con **Ed25519** y verificada contra un registro de autoridades activas `ProjectReviewAuthorityRegistry` vinculado a `(tenantId, legalEntityId)` y `allowedProjectIds`.
   - Cualquier registro o solicitud fuera de la empresa (`CROSS_ENTITY_ISOLATION_VIOLATION`) o fuera de los proyectos autorizados (`CROSS_PROJECT_ISOLATION_VIOLATION`) falla cerrado.
3. **Deduplicación y distinción entre falta de datos y cobro pendiente comprobado:**
   - Las órdenes duplicadas (por número de orden externo o por tupla semántica `(projectId, clientRef, scopeKey, baseAmountClp)`) se descartan en `discardedAlerts` (`DUPLICATE_ORDER_DETECTED`) y nunca se cuentan dos veces.
   - Una prestación sin recepción aceptada (`MISSING_REQUIRED_RECEPTION`), un cambio sin aprobación (`UNAPPROVED_CHANGE_ORDER`) o un libro de facturas ausente/incompleto (`INVOICE_LEDGER_MISSING_OR_INCOMPLETE`) se clasifican como **falta de datos (`missing_evidence`)** y jamás como cobro pendiente comprobado.
   - Solo se propone revisión humana (`confirmed_omitted_revenue`) cuando existe orden canónica, prestación completada, recepción aceptada, libro de facturas completo y vigente, y un saldo facturable verificado mayor al facturado neto.
4. **Límites no autónomos y acceso regulado fail-closed:**
   - Cada propuesta de revisión humana fija explícitamente `issuesInvoice: false`, `chargesCustomer: false`, `contactsThirdParty: false`, `authorizesCollection: false`, `authorizesPayment: false` y `requiresHumanSignOff: true`.
   - En la proyección a 13 semanas, los **saldos confirmados** (`confirmedObservedBalance`), los **compromisos** (`commitments`) y los **escenarios** (`scenarios`) se mantienen estrictamente separados; cada ajuste lleva su linaje hasta el registro fuente (`sourceRecordId`, `sourceKind`, `evidenceSha256`, `explanation`) y ningún escenario autoriza cobros ni pagos.
   - Si cualquier snapshot requerido (saldo bancario, libro de facturas o compromisos) está vencido (`validUntil <= evaluatedAt`) o incompleto, las conclusiones quedan suspendidas (`conclusionsSuspended: true`, `actionable: false`) y el escenario de recuperación no agrega ingresos proyectados.
   - Cualquier canal de acceso regulado (`evaluateRegulatedAccessGate`) bloquea fail-closed (`INDEPENDENT_EVALUATION_REQUIRED`) sin evaluación independiente firmada con Ed25519 por un evaluador distinto del solicitante; las escrituras reguladas (`erp_regulated_write`) y notificaciones de cobranza (`third_party_collection_notice`) permanecen siempre prohibidas (`FORBIDDEN_AUTONOMOUS_ACTION`).

---

## 2. Reproducción Autónoma y Sin Modelo

En cualquier instalación local de Node 22+ (sin LLM, sin red y sin credenciales externas):

```bash
pnpm build:self-hosted
pnpm verify:omitted-revenue-13w
```

El script [scripts/verify-omitted-revenue-13w.mjs](../scripts/verify-omitted-revenue-13w.mjs) ejecuta el bundle compilado en `dist-server/packages/adapters/src/revenue-cashflow/index.js`, reproduce ambos sectores sintéticos, comprueba aislamiento por empresa/proyecto, puerta fail-closed de acceso regulado y los 4 contrastes controlados, y emite el resumen JSON determinista.

---

## 3. Evidencia de Cierre — Escenarios Sintéticos

Todos los datos son 100% ficticios (`anchorWeekStartDate = 2026-11-02`, `asOfRecordedAt = evaluatedAt = 2026-11-03T14:00:00.000Z`, vigencia de snapshots hasta `2026-11-10T23:59:59.000Z`).

### 3.1 Tabla de Omisiones Esperadas (Propuestas de Revisión Humana)

| Sector | Empresa sintética | Proyecto | Orden | Responsable | Monto omitido comprobado (CLP) | Evidencia trazable |
| --- | --- | --- | --- | --- | ---: | --- |
| Producción de Eventos | Producciones Austral Sintética SpA | `proj-ev-festival-sur` | `ord-ev-001` | `resp-ev-prod-jefa` | `3.500.000` | `ord-ev-001`, `del-ev-001`, `rec-ev-001`, `chg-ev-001`, `inv-ev-001`, `pay-ev-001`, `snap-ev-inv-001` |
| Producción de Eventos | Producciones Austral Sintética SpA | `proj-ev-festival-sur` | `ord-ev-002` | `resp-ev-audiovisual` | `4.800.000` | `ord-ev-002`, `del-ev-002`, `rec-ev-002`, `snap-ev-inv-001` |
| **Total Eventos** | | | **2 omisiones** | | **`8.300.000`** | |
| Servicios en Terreno | Servicios Técnicos Cordillera Sintética SpA | `proj-fs-mantencion-norte` | `ord-fs-001` | `resp-fs-jefe-terreno` | `8.400.000` | `ord-fs-001`, `del-fs-001`, `rec-fs-001`, `chg-fs-001`, `snap-fs-inv-001` |
| **Total Terreno** | | | **1 omisión** | | **`8.400.000`** | |

### 3.2 Tabla de Alertas Descartadas (Duplicados y Falta de Datos)

| Sector | Proyecto | Orden | Registro relacionado | Categoría | Código | Monto involucrado (CLP) | Referencia canónica |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| Producción de Eventos | `proj-ev-festival-sur` | `ord-ev-002-dup` | `ord-ev-002-dup` | `duplicate_order_discarded` | `DUPLICATE_ORDER_DETECTED` | `4.800.000` | `ord-ev-002` |
| Producción de Eventos | `proj-ev-festival-sur` | `ord-ev-003` | `chg-ev-002` | `missing_evidence` | `UNAPPROVED_CHANGE_ORDER` | `900.000` | — |
| Producción de Eventos | `proj-ev-festival-sur` | `ord-ev-003` | `rec-ev-003` | `missing_evidence` | `MISSING_REQUIRED_RECEPTION` | `2.400.000` | — |
| Servicios en Terreno | `proj-fs-mantencion-norte` | `ord-fs-001-dup` | `ord-fs-001-dup` | `duplicate_order_discarded` | `DUPLICATE_ORDER_DETECTED` | `6.500.000` | `ord-fs-001` |
| Servicios en Terreno | `proj-fs-mantencion-norte` | `ord-fs-002` | `ord-fs-002` | `missing_evidence` | `MISSING_REQUIRED_RECEPTION` | `2.200.000` | — |

---

### 3.3 Diferencias Semanales a 13 Semanas — Sector 1: Producción de Eventos

Saldo bancario confirmado inicial (`bal-ev-001`, `snap-ev-bank-001`): **CLP `18.500.000`**.

| Semana | Inicio | Base comprometida (CLP) | Recuperación omisiones (CLP) | Delta recuperación vs base (CLP) | Estrés cobranza +2s (CLP) | Delta estrés vs base (CLP) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | `2026-11-02` | `11.000.000` | `11.000.000` | `0` | `11.000.000` | `0` |
| 2 | `2026-11-09` | `5.800.000` | `5.800.000` | `0` | `5.800.000` | `0` |
| 3 | `2026-11-16` | `11.800.000` | `15.300.000` | `+3.500.000` | `5.800.000` | `-6.000.000` |
| 4 | `2026-11-23` | `9.000.000` | `17.300.000` | `+8.300.000` | `3.000.000` | `-6.000.000` |
| 5 | `2026-11-30` | `9.000.000` | `17.300.000` | `+8.300.000` | `9.000.000` | `0` |
| 6 | `2026-12-07` | `3.000.000` | `11.300.000` | `+8.300.000` | `3.000.000` | `0` |
| 7 | `2026-12-14` | `3.000.000` | `11.300.000` | `+8.300.000` | `3.000.000` | `0` |
| 8 | `2026-12-21` | `3.000.000` | `11.300.000` | `+8.300.000` | `3.000.000` | `0` |
| 9 | `2026-12-28` | `-1.500.000` | `6.800.000` | `+8.300.000` | `-1.500.000` | `0` |
| 10 | `2027-01-04` | `-1.500.000` | `6.800.000` | `+8.300.000` | `-1.500.000` | `0` |
| 11 | `2027-01-11` | `-1.500.000` | `6.800.000` | `+8.300.000` | `-1.500.000` | `0` |
| 12 | `2027-01-18` | `-1.500.000` | `6.800.000` | `+8.300.000` | `-1.500.000` | `0` |
| 13 | `2027-01-25` | `-1.500.000` | `6.800.000` | `+8.300.000` | `-1.500.000` | `0` |

### 3.4 Diferencias Semanales a 13 Semanas — Sector 2: Servicios en Terreno

Saldo bancario confirmado inicial (`bal-fs-001`, `snap-fs-bank-001`): **CLP `11.200.000`**.

| Semana | Inicio | Base comprometida (CLP) | Recuperación omisiones (CLP) | Delta recuperación vs base (CLP) | Estrés cobranza +2s (CLP) | Delta estrés vs base (CLP) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | `2026-11-02` | `7.400.000` | `7.400.000` | `0` | `7.400.000` | `0` |
| 2 | `2026-11-09` | `10.400.000` | `10.400.000` | `0` | `7.400.000` | `-3.000.000` |
| 3 | `2026-11-16` | `5.800.000` | `14.200.000` | `+8.400.000` | `2.800.000` | `-3.000.000` |
| 4 | `2026-11-23` | `5.800.000` | `14.200.000` | `+8.400.000` | `5.800.000` | `0` |
| 5 | `2026-11-30` | `3.400.000` | `11.800.000` | `+8.400.000` | `3.400.000` | `0` |
| 6 | `2026-12-07` | `3.400.000` | `11.800.000` | `+8.400.000` | `3.400.000` | `0` |
| 7 | `2026-12-14` | `3.400.000` | `11.800.000` | `+8.400.000` | `3.400.000` | `0` |
| 8 | `2026-12-21` | `-1.500.000` | `6.900.000` | `+8.400.000` | `-1.500.000` | `0` |
| 9 | `2026-12-28` | `-1.500.000` | `6.900.000` | `+8.400.000` | `-1.500.000` | `0` |
| 10 | `2027-01-04` | `-1.500.000` | `6.900.000` | `+8.400.000` | `-1.500.000` | `0` |
| 11 | `2027-01-11` | `-3.300.000` | `5.100.000` | `+8.400.000` | `-3.300.000` | `0` |
| 12 | `2027-01-18` | `-3.300.000` | `5.100.000` | `+8.400.000` | `-3.300.000` | `0` |
| 13 | `2027-01-25` | `-3.300.000` | `5.100.000` | `+8.400.000` | `-3.300.000` | `0` |

---

## 4. Contrastes Controlados (Sector 1 como Línea Base)

| Contraste | Mutación controlada | Efecto verificado |
| --- | --- | --- |
| **Sin evidencia requerida** | Se elimina la recepción aceptada `rec-ev-002` | Omisiones comprobadas bajan de `8.300.000` a `3.500.000` (`-4.800.000`); `ord-ev-002` pasa a `MISSING_REQUIRED_RECEPTION` y el cierre de semana 13 en recuperación cae `-4.800.000`. |
| **Corrección tardía (bitemporal T1 vs T2)** | Se registra factura tardía `inv-ev-002-late` (`4.800.000`) el `2026-11-05T10:00:00Z` | En T1 (`2026-11-03T14:00:00Z`) permanece invisible (`8.300.000` omitidos, base S13 `-1.500.000`). En T2 (`2026-11-05T12:00:00Z`) pasa a cobro comprometido (`3.500.000` omitidos, base S13 sube a `+3.300.000`, recuperación S13 estable en `+6.800.000` sin doble conteo). |
| **Orden duplicada** | Se inyecta `ord-ev-001-dup-contrast` | `discardedAlerts` sube de `3` a `4`; diferencia en omisiones comprobadas = `0`, diferencia en semana 13 base y recuperación = `0`. |
| **Datos vencidos** | Se avanza `evaluatedAt` a `2026-11-12T09:00:00Z` (tras `validUntil = 2026-11-10T23:59:59Z`) | `conclusionsSuspended: true`, `actionable: false`, motivos explícitos (`BANK_BALANCE_SNAPSHOT_EXPIRED`, `COMMITMENT_SNAPSHOT_EXPIRED`, `INVOICE_LEDGER_SNAPSHOT_EXPIRED`, `PAYABLE_COMMITMENTS_SNAPSHOT_EXPIRED`) y recuperación agrega `CLP 0` mientras esté suspendida. |
