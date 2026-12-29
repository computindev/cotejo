# Contrato mínimo RPETC (rol deudor) y simulador sin red

- **Esquema:** `cotejo.sii_rpetc_debtor_contract.v1`
- **Versión:** `1.0.0`
- **Fecha de registro:** `2026-12-28`
- **Canal predeterminado:** carga manual de archivos (`manual_file_upload`).
- **Vía automática:** **desactivada (`automaticChannelEnabled: false`)** mientras existan incógnitas abiertas y no cierren #10, #13 y #18.

Este documento delimita la proyección técnica mínima para consultar cesiones en el **Registro Público Electrónico de Transferencia de Créditos (RPETC)** del SII exclusivamente en calidad de **deudor**, usando únicamente fuentes públicas oficiales y ejemplos sintéticos inventados. **Nunca se copia un Swagger crudo ni valores de autorización, tokens o cabeceras del portal.**

---

## 1. Fuentes públicas oficiales

| ID | Fuente oficial | Autoridad | Alcance verificado públicamente |
| --- | --- | --- | --- |
| `ley-19983` | Ley N° 19.983 (modificada por Leyes 20.219 y 20.956) | Congreso Nacional / BCN | Transferencia del crédito en facturas y notificación al deudor mediante inscripción en el RPETC (Art. 9: produce efecto al día hábil siguiente de la anotación). |
| `ds-93-2005` | Decreto Supremo N° 93/2005 | Ministerio de Hacienda | Reglamento del Art. 9 de la Ley 19.983 que regula la operación del RPETC administrado por el SII. |
| `sii-res-14-2005` | Resolución Exenta SII N° 14/2005, Circulares N° 23/2005 y N° 56/2013 | Servicio de Impuestos Internos (SII) | Normativa pública de cesiones electrónicas, Archivo Electrónico de Cesión (AEC) y roles de participación (cedente, cesionario, deudor). |
| `sii-api-rpetc-portal` | Documentación pública de Factura Electrónica / API RPETC (`sii.cl`) | Servicio de Impuestos Internos (SII) | Referencia pública del catálogo de integración. Los detalles específicos de rutas autenticadas se mantienen como incógnita hasta verificación formal en certificación (#18). |

---

## 2. Ambientes y separación estricta

| Ambiente (`environment`) | Servidor API de referencia | Host de autenticación de referencia | Uso permitido |
| --- | --- | --- | --- |
| `certification` | `https://apicert.sii.cl` | `maullin.sii.cl` | Pruebas controladas y homologación con datos sintéticos. |
| `production` | `https://api.sii.cl` | `palena.sii.cl` | Bloqueado por contrato hasta cierre de #10, #13 y #18. |

**Reglas de aislamiento entre ambientes:**
- Cada certificado (`certificateActor.certificateEnvironment`), cada permiso (`permission.environment`) y cada solicitud (`request.environment`) declaran su ambiente de forma obligatoria.
- Un permiso o certificado de `certification` jamás es aceptado en `production`, ni viceversa (`ENVIRONMENT_MISMATCH` / `CERTIFICATE_ENVIRONMENT_MISMATCH`).
- No existe respaldo automático entre ambientes ni degradación silenciosa.

---

## 3. Identidad, representación, permisos y revocación

El contrato separa cuatro entidades distintas (`RpetcAccessContextSchema`):

1. **Actor del certificado (`certificateActor`):** persona natural titular del certificado digital (`actorRut` con validación Módulo 11, huella opaca `certificateSerialHash` y `certificateEnvironment`). Nunca contiene clave privada ni contraseña.
2. **Empresa deudora (`debtorEntity`):** contribuyente obligado al pago de los DTE (`legalEntityId` interno y `debtorRut` normalizado).
3. **Representación habilitada (`representation`):** vínculo formal entre el actor del certificado y la empresa deudora (`self_natural_person`, `legal_representative`, `authorized_user` o `mandatary`), con estado de verificación (`verified_official` vs `unverified`), fecha de verificación (`verifiedAt`), referencia de evidencia (`evidenceRef`) y canal de revocación (`revocationChannel`).
4. **Permiso acotado (`permission`):** concesión por `grantId`, `environment`, `debtorRut`, `actorRut`, lista cerrada de alcances (`rpetc:debtor:report:create`, `rpetc:debtor:report:status`, `rpetc:debtor:report:download`), estado (`active` | `revoked`) y vigencia (`grantedAt` .. `validUntil`).

### Confirmación y revocación del acceso
- **Confirmación:** requiere evidencia oficial verificada (`verificationStatus: 'verified_official'`, `evidenceRef` presente y `verifiedAt <= evaluatedAt`). Si `kind === 'self_natural_person'`, exige además `actorRut === debtorRut`. Si falta respaldo oficial, queda en `unverified` y el evaluador bloquea (`REPRESENTATION_UNVERIFIED`).
- **Revocación:** ocurre en tres capas independientes: (a) retiro del usuario autorizado / representación en el portal del SII (`sii_portal_authorized_users`), (b) revocación del certificado digital ante la entidad certificadora (`certificate_revocation`), y (c) revocación inmediata del permiso local (`local_permission_revocation` → `status: 'revoked'`). Cualquier operación siguiente con permiso revocado o expirado (`validUntil <= evaluatedAt`) se rechaza fail-closed.
- **Vía automática desactivada:** mientras `RPETC_OPEN_UNKNOWNS` contenga incógnitas bloqueantes, `automaticChannelEnabled` permanece en `false` y `executionMode: 'live_automatic'` retorna `AUTOMATIC_CHANNEL_DISABLED`.

---

## 4. Separación estricta de fechas y límites de alcance

El contrato **prohíbe mezclar fechas** y exige cinco marcas temporales separadas:

| Campo | Tipo | Significado exacto | Uso en Cotejo |
| --- | --- | --- | --- |
| `dteIssuedOn` | `YYYY-MM-DD` | Fecha de emisión del DTE (`FchEmis`). | Contexto del documento; nunca sustituye la inscripción ni el corte. |
| `cessionExecutedAt` | ISO-8601 UTC (`...Z`) | Instante en que cedente y cesionario firman/ejecutan la cesión. | Trazabilidad comercial; debe ser `>= dteIssuedOn`. |
| `inscribedAt` | ISO-8601 UTC (`...Z`) | Instante de anotación/inscripción oficial en el RPETC del SII. | Hecho jurídico relevante para notificación al deudor (Art. 9 Ley 19.983); debe ser `>= cessionExecutedAt` y `<= reportCutoffAt`. |
| `taskCreatedAt` | ISO-8601 UTC (`...Z`) | Instante en que el SII registra la tarea asíncrona del informe. | Trazabilidad operativa y TTL de la tarea; **no es** la fecha de corte de cobertura. |
| `reportCutoffAt` | ISO-8601 UTC (`...Z`) | Corte oficial cubierto por el informe descargado. | Único ancla válido de cobertura (`effectiveAt`) al proyectar evidencia hacia Cotejo. |

**Exclusiones explícitas (fuera de alcance del contrato RPETC):**
- **No es RCV:** este contrato jamás modela ni sustituye el Registro de Compras y Ventas (`sii_rcv`). Cualquier campo o permiso de RCV es rechazado por Zod `.strict()` y `FORBIDDEN_SCOPE`.
- **No es consulta puntual por folio:** las solicitudes exigen rango de fechas por `debtorRut` (`periodFrom`..`periodTo`, máximo 31 días inclusivos) y rechazan `folio` o `documentType` en la solicitud. Una ausencia puntual no verificada nunca habilita `clean`.
- **Solo lectura como deudor:** no incluye envío de AEC, creación de cesiones ni revocaciones.

---

## 5. Mapa de cierre: Operación → Alcance → Evidencia → Incógnita

| Operación | Alcance permitido | Evidencia que produce | Incógnitas registradas que bloquean vía automática |
| --- | --- | --- | --- |
| `create_debtor_report` | Solicitar informe asíncrono de cesiones en rol `debtor` para `debtorRut` y ventana `[periodFrom, periodTo]` (1..31 días, no futura) con `idempotencyKey`. Scope: `rpetc:debtor:report:create`. | `taskId`, estado inicial (`queued` \| `processing`), `taskCreatedAt`, `expiresAt`. No produce cobertura `complete`. | `UNK-RPETC-01` (rutas/esquema autenticado exacto), `UNK-RPETC-02` (usuario autorizado vs representante legal en rol deudor), `UNK-RPETC-04` (ventana máxima oficial y límites de tasa). |
| `get_report_status` | Consultar estado de `taskId` perteneciente al mismo `debtorRut` y `environment`. Scope: `rpetc:debtor:report:status`. | Estado intermedio (`queued` \| `processing`) o terminal (`ready` con `downloadToken` y `reportCutoffAt`, `empty` confirmado con `recordCount: 0` y `reportCutoffAt`, `expired`, o `failed`). Solo `empty` con `reportCutoffAt <= evaluatedAt` puede proyectar cobertura vacía completa; `expired`/`failed`/intermedios jamás proyectan `complete`. | `UNK-RPETC-01`, `UNK-RPETC-03` (criterio exacto de corte CLT/CLST y latencia de indexación), `UNK-RPETC-04` (TTL oficial de la tarea), `UNK-RPETC-05` (efecto de revocación en curso). |
| `download_report` | Descargar el informe generado de `taskId` en estado `ready` usando `downloadToken` no expirado. Scope: `rpetc:debtor:report:download`. | Filas normalizadas de cesiones (`RpetcDebtorCessionRecord`), `reportCutoffAt`, `taskCreatedAt`, `downloadedAt` y `payloadSha256`. Valida que cada fila corresponda al `debtorRut` solicitado y respete el orden temporal `dteIssuedOn <= cessionExecutedAt <= inscribedAt <= reportCutoffAt`. | `UNK-RPETC-01` (formato exacto de descarga), `UNK-RPETC-03` (paridad con archivo manual del portal en #13), `UNK-RPETC-04` (caducidad del enlace/token de descarga). |
| *(Fuera de alcance)* `sii_rcv_*`, `rpetc_point_lookup_by_folio`, `rpetc_submit_aec_cession`, `rpetc_revoke_cession` | **Prohibido en este contrato.** | Rechazo inmediato en esquema y en compuerta de permisos (`FORBIDDEN_SCOPE` / `invalid_request`). | Ninguna: exclusión permanente por diseño. |

---

## 6. Ejemplos sintéticos mínimos

Todos los identificadores y RUT siguientes son inventados (válidos en Módulo 11 solo para pruebas):

- Deudor sintético: `76000001-9`
- Emisor/cedente sintético: `76000002-7`
- Cesionario sintético: `76000003-5`
- Actor del certificado sintético: `11111111-1`

```json
{
  "contractVersion": "1.0.0",
  "operation": "create_debtor_report",
  "environment": "certification",
  "role": "debtor",
  "debtorRut": "76000001-9",
  "actorRut": "11111111-1",
  "periodFrom": "2026-11-01",
  "periodTo": "2026-11-30",
  "idempotencyKey": "sim-debtor-202611-001"
}
```

---

## 7. Simulador sin red y revisión ante cambios de contrato

`packages/adapters/src/rpetc/simulator.ts` (`createRpetcDebtorSimulator`) ejecuta el ciclo completo **sin red y sin reloj del sistema** (reloj inyectado), cubriendo:
- Estados intermedios (`queued` → `processing`) y terminales (`ready`, `empty`, `expired`, `failed`).
- Respuesta perdida (`lost_response`) en creación (con idempotencia para #11), consulta de estado y descarga.
- Errores recuperables y no recuperables (`upstream_error`, `failed`).
- Caducidad exacta en el borde `-1 ms` vs `0 ms` (`expired` / `task_expired`).
- Deriva de formato / cambio de contrato (`extra_unexpected_field`, `renamed_cutoff_field`, `missing_cutoff_field`, `html_error_page`, `unknown_status_enum`, `wrong_debtor_rut_in_record`, `temporal_inversion_in_record`), siempre rechazados con `failureKind: 'contract_drift'` y `requiresReview: true`.
- Fechas límite (año bisiesto `2024-02-29` vs `2026-02-29`, fechas inexistentes `2026-02-30`, rango invertido, 31 vs 32 días, fecha futura, borde de fin de año).
- Resultado vacío confirmado (`empty` / `recordCount: 0` con `reportCutoffAt`), claramente separado de fallo o caducidad.

`packages/adapters/src/rpetc/rpetc-contract.test.ts` fija el digest SHA-256 canónico (`computeRpetcContractFingerprint()`): **cualquier cambio en operaciones, alcances, ambientes, roles de fecha, campos de registro o incógnitas rompe las pruebas y obliga a revisión explícita antes de aprobar.**
