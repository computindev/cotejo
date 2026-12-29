# SDK Abierto para ERP, Plantillas Declarativas Tipadas y Conformidad Multi-Integrador (`cotejo.open_erp_sdk.v1`)

> **Política de evidencia pública:** Todos los ejemplos, integradores de referencia y vectores de esta guía utilizan **exclusivamente datos sintéticos** — cero credenciales, cero clientes reales, cero RUTs reales y cero dependencia de implementaciones privadas de Cotejo.

Implementación y suite de conformidad:
- Contratos TypeScript + Zod en ejecución: [`packages/adapters/src/sdk/contracts.ts`](../packages/adapters/src/sdk/contracts.ts)
- Plantillas declarativas versionadas y diff de permisos: [`packages/adapters/src/sdk/templates.ts`](../packages/adapters/src/sdk/templates.ts)
- Ejemplos ejecutables (lectura, borrador, verificación de comprobante y caja 7d): [`packages/adapters/src/sdk/examples.ts`](../packages/adapters/src/sdk/examples.ts)
- Conformidad de dos ERP independientes y compuerta del catálogo de terceros: [`packages/adapters/src/sdk/conformance.ts`](../packages/adapters/src/sdk/conformance.ts)
- Pruebas ejecutables: [`packages/adapters/src/sdk/sdk.test.ts`](../packages/adapters/src/sdk/sdk.test.ts)

---

## 1. Frontera estricta del SDK de agentes y ERP

El SDK expuesto en `@cotejo/adapters/sdk` valida todas las entradas en ejecución con esquemas Zod `.strict()` y mantiene fuera de su superficie toda acción vinculante o destructiva (`OPEN_SDK_CAPABILITY_BOUNDARIES` y `assertSdkOperationAllowed`):

| Capacidad | Permitida en SDK abierto | Motivo / Invariante |
| --- | --- | --- |
| Lectura de controles bitemporales (`read_control`) | **Sí** | Determinista, solo lectura (`bindingDecisionCreated: false`, `authorizesPayment: false`, nunca `clean` sin `cleanValidUntil`). |
| Propuesta de borrador (`propose_draft`) | **Sí** | Produce únicamente una URL/constancia de revisión humana (`binding: false`, `requiresHumanSignOff: true`). |
| Verificación de comprobante portable (`verify_receipt`) | **Sí** | Verifica firma Ed25519 offline contra trust store (`mayAuthorizePayment: false`, `grantsSourceFileAccess: false`). |
| Evaluación de plantillas declarativas (`evaluate_template`) | **Sí** | AST declarativo cerrado, cero código arbitrario, activación obligatoria sobre datos ficticios antes de producción. |
| Decisiones vinculantes (`binding_decision`, `approve_for_payment`) | **No (`SDK_BINDING_ACTION_FORBIDDEN`)** | Reservado exclusivamente a firma humana autenticada local. |
| Transferencias y nóminas (`execute_transfer`, `initiate_payment`, `export_payment_batch`) | **No (`SDK_BINDING_ACTION_FORBIDDEN`)** | Fuera del SDK de agentes y conectores externos. |
| Cambios de cuenta o beneficiario (`change_bank_account`, `modify_beneficiary`) | **No (`SDK_BINDING_ACTION_FORBIDDEN`)** | Fuera del SDK de agentes y conectores externos. |

---

## 2. Ejemplos ejecutables publicados (sin credenciales ni red)

### 2.1 Ejemplo 1: Lectura de control bitemporal (`runReadControlExample`)
Evalúa `cl.sii.rpetc_cession` en un corte exacto `asOfRecordedAt` usando `evaluateOpenReadControl(request)` y devuelve un veredicto canónico con `canonicalOutputSha256`, `cleanValidUntil`, `bindingDecisionCreated: false` y `authorizesPayment: false`.

### 2.2 Ejemplo 2: Propuesta de borrador no vinculante (`runDraftProposalExample`)
Construye una propuesta efímera (`reviewBaseUrl` restringido a `https://` o `http://127.0.0.1`) mediante `buildOpenDraftProposal(request, signer)` que emite un enlace `/review#draft=<token-firmado>` compatible bit-a-bit con `packages/mcp/src/draft-token.ts` (`cotejo:decision-draft:v1`), `ReviewPage.tsx` y `apps/server/src/review-routes.ts` (o delega a un `issuer` conectado a `propose_decision_draft` / `POST /api/drafts`), garantizando `binding: false`, `requiresHumanSignOff: true`, `executesTransfer: false` y `changesBankAccount: false`.

### 2.3 Ejemplo 3: Verificación offline de comprobante portable (`runVerifyReceiptExample`)
Verifica un comprobante firmado Ed25519 (`cotejo.review_receipt.v1`) contra un trust store de claves públicas mediante `verifyOpenReceipt(request)`, sin cuenta, sin red y sin cartolas ni archivos fuente.

---

## 3. Plantillas declarativas versionadas y regla de cero código arbitrario

Toda plantilla (`DeclarativeTemplateSchema`, versión `cotejo.typed_template.v1`) declara explícitamente:
- `requiredInputs`: entradas tipadas con procedencia obligatoria (`observed`, `projected`, `committed`, `parameter`).
- `formulas`: árbol de expresiones declarativo y acotado (`input_ref`, `literal_clp`, `add`, `subtract`, `if_delay_exceeds_zero`).
- `audience`: destinatario (`treasury_viewer`, `finance_operator`, `auditor`, `external_erp_reader`).
- `trigger`: disparador de solo lectura (`manual_review`, `scheduled_daily_cut`, `on_snapshot_recorded`, siempre `readOnly: true`).
- `permissions`: subconjunto estricto de `ALLOWED_TEMPLATE_PERMISSIONS`.

### Protecciones fail-closed
1. **Cero código arbitrario en el conector:** `validateDeclarativeTemplate` rechaza expresiones de código (`eval(`, `new Function`, `=>`, `import(`, `require(`, `process.`, `child_process`, `__proto__`, `constructor`, `${`, campos `script`/`handler`/`code`) con `ARBITRARY_CODE_FORBIDDEN`.
2. **Separación criptográfica/estructural de saldo observado vs ingreso proyectado:** ninguna fórmula asignada a `observedAfterOutflowsClp` puede referenciar entradas con `provenance: 'projected'` (`PROJECTED_INPUT_FORBIDDEN_IN_OBSERVED_FORMULA`).
3. **Diferencias de permisos al actualizar:** `diffTemplatePermissions(v1, v2)` exige versión SemVer estrictamente creciente y expone `addedPermissions`, `removedPermissions`, `audienceChanged`, `triggerChanged`, `formulaChanged` y `requiresExplicitReauthorization`.
4. **Activación primero sobre datos ficticios:** `evaluateDeclarativeCashflowTemplate` rechaza cualquier ejecución con `datasetKind: 'production'` (`SYNTHETIC_ACTIVATION_REQUIRED`) mientras no exista un `SyntheticDryRunReceipt` válido emitido por `activateTemplateOnSyntheticData` para exactamente el mismo `(templateId, templateVersion, templateDigestSha256)`.

---

## 4. Ejemplo de caja con atraso de 7 días (`treasury.cashflow_delay_7d`)

Plantillas publicadas: `CASHFLOW_DELAY_7D_TEMPLATE_V1` (`1.0.0`) y `CASHFLOW_DELAY_7D_TEMPLATE_V2` (`2.0.0`, agrega permiso `propose_review_draft` y disparador `scheduled_daily_cut`).

### Escenario de verificación sintético (`runCashflowDelay7dExample`)

| Concepto | Procedencia | Monto (CLP) |
| --- | --- | ---: |
| Saldo bancario en cartola confirmada (`observedBankBalanceClp`) | `observed` | `$4.000.000` |
| Egresos comprometidos antes del corte (`scheduledOutflowClp`) | `committed` | `$7.000.000` |
| Ingreso esperado aún no acreditado (`projectedInflowClp`, `delayDays = 7`) | `projected` | `$5.000.000` |

| Escenario | Fórmula declarativa | Resultado neto | Estado | Observación clave |
| --- | --- | ---: | --- | --- |
| **Saldo observado tras egresos** | `4.000.000 - 7.000.000` | `-$3.000.000` | — | `observed.includesProjectedInflow: false` |
| **Escenario A: llega el ingreso a tiempo** | `4.000.000 + 5.000.000 - 7.000.000` | **`+$2.000.000`** | `surplus` | `reliesOnUnobservedProjectedInflow: true` (`projected.isObserved: false`) |
| **Escenario B: ingreso se atrasa 7 días** | `4.000.000 - 7.000.000` (ingreso excluido) | **`-$3.000.000`** | `deficit` (`$3.000.000`) | Déficit explícito si se retrasa 7 días |

---

## 5. Conformidad para dos ERP independientes, portabilidad y compuerta del catálogo de terceros

`runDualIntegratorConformance` ejecuta el mismo expediente sintético, el mismo corte bitemporal (`asOfRecordedAt`) y las mismas reglas sobre **dos integradores independientes**:
1. **ERP Andino (`erp-andino-tabular-v1`)**: proyección tabular de libro mayor, operador `operator-andino@synthetic.example`.
2. **ERP Pacífico (`erp-pacifico-voucher-v1`)**: pipeline orientado a vouchers con orden invertido de llegada para probar invarianza al orden, operador `operator-pacifico@synthetic.example`.

### Condiciones obligatorias para abrir el catálogo de terceros (`evaluateThirdPartyCatalogGate`)
El catálogo de terceros permanece **CERRADO (`thirdPartyCatalogOpen: false`, `THIRD_PARTY_CATALOG_CLOSED`)** si falla cualquiera de estas condiciones:
- Al menos 2 implementaciones independientes (`distinctIntegratorCount >= 2`).
- Digest canónico idéntico al cambiar de operador/ERP en control (`controlCanonicalDigestMatched`), plantilla (`templateCanonicalDigestMatched`) y verificación de comprobante (`receiptVerificationMatched`).
- **Nueva autorización obligatoria en destino verificada contra autoridad confiable (Ed25519):** cada integrador verifica la firma Ed25519 del token de operador contra su registro confiable `OperatorAuthorityRegistry` (rechazando tokens auto-emitidos con `UNTRUSTED_AUTHORITY` y firmas inválidas con `INVALID_AUTHORIZATION_SIGNATURE`). Presentar la autorización del operador origen en el operador destino falla cerrado (`DESTINATION_REAUTHORIZATION_REQUIRED`), y solo procede tras emitir una autorización nueva firmada por la autoridad de la entidad para el operador destino.
- **Aislamiento por entidad:** una autoridad o autorización de otra empresa falla cerrado (`CROSS_ENTITY_ISOLATION_VIOLATION`).
- Guardas activos contra código arbitrario (`ARBITRARY_CODE_FORBIDDEN`), acciones vinculantes en SDK (`SDK_BINDING_ACTION_FORBIDDEN`) y activación previa en datos ficticios (`SYNTHETIC_ACTIVATION_REQUIRED`).

---

## 6. Registro de integración de referencia (tiempos, fricciones y cambios de permisos)

Ensayo reproducible ejecutado únicamente con esta documentación y los contratos públicos de `@cotejo/adapters/sdk` (sin intervención manual ni credenciales):

| Integrador sintético | Tiempo de integración | Fricciones registradas | Cambios de permisos detectados | Resultado conformidad |
| --- | --- | --- | --- | --- |
| **ERP Andino** (`erp-andino-tabular-v1`) | ~25 min (mapeo tabular → esquemas Zod `.strict()`, alta de autorización de operador y dry-run sintético) | 1. Formato estricto de RUT normalizado (`76123456-K`) y fechas ISO-8601 con zona horaria. 2. Separar explícitamente saldo observado de cuentas por cobrar proyectadas antes de evaluar la plantilla. | Ninguno en v1.0.0 (`read_observed_bank_balance`, `read_projected_receivables`, `read_scheduled_payables`, `emit_advisory_alert`). Al evaluar v2.0.0: `+propose_review_draft`, cambio de audiencia y disparador → reautorización obligatoria. | **PASS** (100% paridad canónica, aislamiento y reautorización verificados) |
| **ERP Pacífico** (`erp-pacifico-voucher-v1`) | ~20 min (adaptación de vouchers en orden arbitrario → contratos abiertos + verificación de comprobante Ed25519) | 1. Reintentar reutilizar el token del operador origen en destino fue rechazado como esperado (`DESTINATION_REAUTHORIZATION_REQUIRED`), obligando a emitir autorización nueva ligada al operador destino. 2. Ejecutar plantilla v2.0.0 con recibo sintético de v1.0.0 fue bloqueado (`SYNTHETIC_ACTIVATION_REQUIRED`) hasta repetir el dry-run sintético en v2.0.0. | Idéntico diff en actualización `1.0.0 → 2.0.0` (`+propose_review_draft`, `requiresExplicitReauthorization: true`). | **PASS** (digest idéntico a ERP Andino; catálogo elegible solo mientras se mantengan portabilidad y aislamiento) |
