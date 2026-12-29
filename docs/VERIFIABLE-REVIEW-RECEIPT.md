# Comprobante Portable y Verificable de Revisión (`cotejo.review_receipt.v1`)

> **Política de evidencia pública:** Todos los vectores portables en [`docs/vectors/review-receipt-v1/`](vectors/review-receipt-v1/) contienen exclusivamente **datos sintéticos** y **claves públicas Ed25519 (JWK)** — cero claves privadas, cero RUTs reales y cero archivos de clientes.

Un comprobante portable permite que un tercero autorizado (factoring, proveedor, auditor o una segunda instalación independiente de Cotejo) verifique criptográficamente la **integridad y procedencia** de una revisión puntual **sin recibir cartolas bancarias ni archivos fuente**, y separe estrictamente esa verificación local de la **consulta autenticada de vigencia y reemplazos**.

**Invariantes no negociables:**
1. **No autoriza pagos:** `payload.purpose` es siempre `"verification_only"` y el verificador reporta incondicionalmente `authorization.mayAuthorizePayment: false`.
2. **No da acceso a respaldos crudos:** el comprobante proyecta solo referencias opacas y digests `SHA-256`; nunca entrega cartolas, archivos RCV/RPETC ni payloads crudos (`authorization.grantsSourceFileAccess: false`).
3. **Sin confirmación en línea = vigencia desconocida:** una verificación puramente offline (o con verificador desconectado / error HTTP) informa `currencyVerification.status: "unknown"` y bloquea su uso como evidencia vigente (`authorization.mayUseAsCurrentEvidence: false`).
4. **Cero falsos `clean`:** todo comprobante con `review.result === "clean"` exige `review.validUntil !== null`; cualquier otro resultado exige `review.validUntil === null`.

---

## 1. Esquema Público Versionado (`cotejo.review_receipt.v1`) y Divulgación por Audiencia

Definido con Zod `.strict()` en [`packages/core/src/review-receipt.ts`](../packages/core/src/review-receipt.ts).

### 1.1 Campos obligatorios de la proyección mínima (`payload`)

| Campo | Tipo | Descripción |
|---|---|---|
| `schemaVersion` | `"cotejo.review_receipt.v1"` | Versión del contrato público. |
| `receiptId` | `UUID` | Identificador único del comprobante emitido. |
| `issuedAt` | `ISO-8601 UTC` | Fecha/hora de emisión (verificada contra la ventana de validez de la clave). |
| `audience` | `"external_counterparty" \| "auditor" \| "internal_bpo"` | Audiencia que acota qué campos opcionales pueden divulgarse. |
| `purpose` | `"verification_only"` | Declaración fija de no-autorización de pagos. |
| `issuer` | `{ organizationId, tenantId, legalEntityId, issuerLabel, statusEndpoint? }` | Emisor canónico (`urn:cotejo:org:<tenantId>:<legalEntityId>`) y endpoint opcional para consulta autenticada de vigencia. |
| `subject` | `{ obligationId, documentRefHash, documentType, ...opcionales }` | Identificación acotada del documento. `documentRefHash = SHA-256("cotejo:doc-ref:v1|<rut>|<tipo>|<folio>|<monto>|<YYYY-MM-DD>")` permite confirmar coincidencia sin exponer datos tributarios crudos. |
| `review.assessmentId` | `UUID` | Identificador del veredicto bitemporal emitido. |
| `review.controlKey` | `string` | Regla/control ejecutado (ej. `cl.sii.rpetc_cession`, `cl.bank_reconciliation`, `cl.duplicate_obligation`, `cl.sii_8day_claim_window`). |
| `review.ruleVersion` | `string \| null` | Versión de la regla/política aplicada. |
| `review.result` | `"clean" \| "exception" \| "missing_evidence" \| "not_applicable"` | Resultado determinista en el corte. |
| `review.reasonCode` | `string` | Código estructurado de causa. |
| `review.asOfRecordedAt` | `ISO-8601 UTC` | Corte bitemporal exacto (`AS OF`) de la revisión. |
| `review.validUntil` | `ISO-8601 UTC \| null` | Vencimiento estricto (obligatorio si `clean`, obligatorio `null` si no es `clean`). |
| `review.evidence[]` | `{ evidenceId (uuid \| null), kind, source, sourceSnapshotId, payloadSha256, effectiveAt, recordedAt, validUntil }[]` | Punteros mínimos a `assessment_evidence` de la evaluación seleccionada (incluyendo enlaces snapshot-only con `evidenceId: null` para snapshots RPETC limpios sin filas de cesión; nunca filas crudas de cartolas o DTE). |
| `review.decision` | `{ decisionId, action, status, recordedAt, actorId? } \| null` | Proyección mínima de la decisión humana si existía al corte. |
| `review.supersedes` | `{ previousAssessmentId, previousDecisionId, previousReceiptId, reason } \| null` | Vínculo explícito con la versión anterior reemplazada en el ledger bitemporal. |
| `review.auditBundleRef` | `{ schemaVersion: "cotejo.audit_bundle.v1", asOfRecordedAt, contentSha256, keyFingerprint }` (opcional) | Vínculo criptográfico reproducible con el paquete interno HMAC (`cotejo.audit_bundle.v1`), excluyendo `exportedAt` para que cualquier descarga posterior al mismo `asOfRecordedAt` coincida exactamente sin revelar el secreto HMAC. |

### 1.2 Divulgación por audiencia (`RECEIPT_AUDIENCE_DISCLOSURE_POLICY`)

| Audiencia (`audience`) | Campos opcionales de `subject` (`folio`, `issuerRut`, `amountClp`, `issuedAt`) | `review.decision.actorId` | Cartolas / archivos fuente | Autoriza pagos |
|---|---|---|---|---|
| `external_counterparty` | **Prohibidos** (rechazados por esquema si aparecen; coincidencia solo por `documentRefHash`) | **Prohibido** | Nunca | Nunca |
| `auditor` | Permitidos (opcionales) | Permitido (opcional) | Nunca | Nunca |
| `internal_bpo` | Permitidos (opcionales) | Permitido (opcional) | Nunca | Nunca |

---

## 2. Firma Asimétrica Ed25519, Gestión de Claves y Compatibilidad HMAC

Implementado sobre `node:crypto` nativo de Node 22+ (OpenSSL mantenido, cero dependencias criptográficas externas) en [`packages/adapters/src/review-receipt-crypto.ts`](../packages/adapters/src/review-receipt-crypto.ts).

- **Estándar:** JWS **RFC 7515 / RFC 8037** con algoritmo **`EdDSA` (Ed25519)**, clave pública **RFC 8037 JWK** (`kty: "OKP", crv: "Ed25519", x`) y huella **RFC 7638** (`keyThumbprint`, SHA-256 base64url de `{"crv":"Ed25519","kty":"OKP","x":"..."}`).
- **Entrada firmada:** `base64url(protectedHeader) + "." + base64url(canonicalJson(payload))`, donde `protectedHeader = { alg: "EdDSA", typ: "cotejo.review_receipt.v1+jws", kid, iss: payload.issuer.organizationId }`.
- **Alta de confianza del emisor (`cotejo.issuer_trust_store.v1`):** el verificador mantiene un archivo explícito `--trust-store` donde cada emisor se registra con su `organizationId`, `tenantId`, `legalEntityId` y su conjunto acotado de claves públicas Ed25519 (obtenibles inicialmente desde `GET /api/receipt-keys` del emisor por un canal autenticado y fijadas localmente).
- **Prevención de confusión entre organizaciones:**
  1. `protectedHeader.iss` debe coincidir exactamente con `payload.issuer.organizationId`.
  2. `organizationId` está ligado a `(tenantId, legalEntityId)` tanto en el payload como en la entrada del trust store.
  3. La búsqueda de `kid` se restringe estrictamente al arreglo `keys[]` de esa organización — una clave válida perteneciente a la Organización B **jamás** puede verificar un comprobante que declare ser de la Organización A (`ISSUER_ORGANIZATION_MISMATCH`).
- **Rotación y revocación de claves:**
  - `active`: firma nuevos comprobantes y verifica comprobantes con `issuedAt >= validFrom`.
  - `rotated_grace`: declara `retiredAt`; acepta únicamente comprobantes históricos con `validFrom <= issuedAt <= retiredAt` y rechaza cualquier comprobante con `issuedAt > retiredAt` (`KEY_RETIRED_BEFORE_ISSUANCE`).
  - `revoked`: declara `revokedAt` y `revocationReason`; falla cerrado (`KEY_REVOKED`) para todo comprobante firmado por esa clave tanto localmente como en `GET /api/review-receipts/status`.
- **Compatibilidad con el paquete HMAC interno (`cotejo.audit_bundle.v1`):**
  - El paquete interno HMAC (`GET /api/obligations/:id/audit-bundle`, `POST /api/audit-bundles/verify`, `cotejo verify-bundle`) permanece 100% compatible e intacto.
  - Cuando el emisor emite un comprobante Ed25519, puede adjuntar `review.auditBundleRef` (`asOfRecordedAt` + `contentSha256` reproducible excluyendo `exportedAt` + `keyFingerprint` HMAC) para correlación exacta con cualquier descarga posterior al mismo `asOfRecordedAt`, sin entregar jamás el secreto HMAC al tercero verificador.
- **Protección de credenciales en consulta de vigencia (`--check-currency`):**
  - El verificador CLI **nunca** envía `COTEJO_API_KEY` ni `COTEJO_COOKIE` al `issuer.statusEndpoint` declarado dentro de un comprobante sin un destino explícito (`--status-url`, `--url` o `COTEJO_URL`).
  - Si `--status-url` apunta a un origen distinto de `COTEJO_URL`/`--url`, el verificador rechaza reenviar credenciales ambientales (`CURRENCY_CREDENTIAL_ORIGIN_MISMATCH`) y exige pasar `--api-key` o `--cookie` explícitamente para ese origen.

---

## 3. Separación entre Verificación Local y Consulta Autenticada de Vigencia

| Capa | Qué responde | Requiere cuenta/red | Salida clave |
|---|---|---|---|
| **1. Verificación local (`localVerification`)** | Integridad (`SHA-256` canónico), autenticidad Ed25519, pertenencia a la organización, estado local de la clave y vencimiento local (`validUntil <= evaluatedAt`) | **No** (100% offline, sin cuenta) | `integrityValid`, `provenanceValid`, `locallyExpired`, `reasonCode` |
| **2. Consulta autenticada de vigencia (`currencyVerification`)** | Si el `assessmentId` y decisión siguen vigentes en el ledger bitemporal del emisor (`GET /api/review-receipts/status` con cookie de sesión o clave `Bearer ctk_...` de solo lectura `mcp:read`, bajo PostgreSQL 17 `FORCE RLS`) | **Sí** (autenticada y solo lectura) | `mode` (`offline_unconfirmed` / `online_confirmed` / `online_unreachable`), `status` (`current` / `expired` / `superseded` / `revoked` / `not_found` / `unknown`), `supersededByAssessmentId` |
| **3. Regla de uso (`authorization`)** | Si el comprobante puede usarse como evidencia vigente hoy | Depende de ambas capas | `mayUseAsCurrentEvidence: true` **solo si** local OK + no vencido + `online_confirmed` + `status === "current"`. `mayAuthorizePayment` y `grantsSourceFileAccess` son **siempre `false`**. |

---

## 4. Uso del Verificador Independiente por CLI (Sin Cuenta)

### 4.1 Verificación local sin cuenta ni red (dos instalaciones independientes pueden verificar el mismo archivo)

```bash
pnpm cli verify-receipt \
  docs/vectors/review-receipt-v1/valid-receipt.synthetic.json \
  --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json \
  --as-of 2026-12-28T15:00:00.000Z \
  --pretty
```

Salida esperada:
- `localVerification.integrityValid: true`, `localVerification.provenanceValid: true`
- `currencyVerification.status: "unknown"` (`mode: "offline_unconfirmed"`)
- `authorization.mayUseAsCurrentEvidence: false` (`blockedReason: "CURRENCY_UNCONFIRMED_OFFLINE"`)
- `authorization.mayAuthorizePayment: false`, `authorization.grantsSourceFileAccess: false`

Para exigir vigencia confirmada en línea (fallando con código de salida `2` si está offline o desconectado):

```bash
pnpm cli verify-receipt \
  docs/vectors/review-receipt-v1/valid-receipt.synthetic.json \
  --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json \
  --check-currency \
  --status-url http://127.0.0.1:4100/api/review-receipts/status \
  --api-key ctk_...
```

### 4.2 Vectores sintéticos portables (`docs/vectors/review-receipt-v1/`)

| Archivo | Escenario ensayado | Resultado esperado (`--as-of 2026-12-28T15:00:00.000Z`) |
|---|---|---|
| `trust-store.synthetic.json` | Registro de confianza sintético (solo JWKs públicos: Alfa activa/rotada/revocada + Beta activa) | — |
| `valid-receipt.synthetic.json` | Comprobante válido de Alfa (`external_counterparty`) | Local OK (`OK`), offline `currency=unknown`, `mayUseAsCurrentEvidence=false` |
| `rotated-key-valid.synthetic.json` | Firmado con clave rotada antes de `retiredAt` | Local OK (`OK`, `keyStatus=rotated_grace`) |
| `rotated-key-post-retirement.synthetic.json` | Firmado con clave rotada después de `retiredAt` | Rechazo local (`KEY_RETIRED_BEFORE_ISSUANCE`, exit `2`) |
| `tampered-receipt.synthetic.json` | Contenido modificado tras la firma | Rechazo local (`PAYLOAD_HASH_MISMATCH`, exit `2`) |
| `unknown-issuer-receipt.synthetic.json` | Emisor no registrado en trust store | Rechazo local (`UNKNOWN_ISSUER`, exit `2`) |
| `cross-org-confusion-receipt.synthetic.json` | Clave válida de Beta firmando un comprobante que declara ser Alfa | Rechazo local (`ISSUER_ORGANIZATION_MISMATCH`, exit `2`) |
| `revoked-key-receipt.synthetic.json` | Clave revocada en trust store | Rechazo local (`KEY_REVOKED`, exit `2`) |
| `expired-receipt.synthetic.json` | Firma válida pero `validUntil` ya vencido | Local `locallyExpired=true`, `mayUseAsCurrentEvidence=false` (exit `2`) |
