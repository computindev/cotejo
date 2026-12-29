# Compuerta de homologación, observación paralela y matriz de salida RPETC (Issue #18)

- **Esquema:** `cotejo.rpetc_homologation_matrix.v1`
- **Implementación:** [packages/adapters/src/rpetc/homologation-gate.ts](../packages/adapters/src/rpetc/homologation-gate.ts)
- **Pruebas unitarias y negativas (datos sintéticos):** [packages/adapters/src/rpetc/homologation-gate.test.ts](../packages/adapters/src/rpetc/homologation-gate.test.ts)
- **Verificador offline:** `pnpm verify:rpetc-homologation` ([scripts/verify-rpetc-homologation.mjs](../scripts/verify-rpetc-homologation.mjs))

Este documento define las condiciones obligatorias para habilitar una actualización automática del RPETC del SII. **Ante cualquier duda de autorización, identidad o cobertura, la empresa conserva la ruta manual por archivos.** Este repositorio no autoriza credenciales ni datos de terceros y no publica secretos, identificadores ni respuestas reales del SII.

---

## 1. Estado formal de requisitos por ambiente y puntos sin confirmar

Modelado en `DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES` para `certification` (`apicert.sii.cl` / `maullin.sii.cl`) y `production` (`api.sii.cl` / `palena.sii.cl`):

| Requisito formal | Certificación | Producción | Referencia / Puntos sin confirmar |
| --- | --- | --- | --- |
| `available_environment` | `confirmed` | `confirmed` | Hosts oficiales fijos de `RPETC_ENVIRONMENTS` (`apicert`/`maullin`, `api`/`palena`). |
| `client_onboarding` | `unconfirmed` | `unconfirmed` | Sin confirmar: procedimiento formal de alta del titular en el portal autenticado del SII. |
| `holder_representation` | `unconfirmed` | `unconfirmed` | Sin confirmar (`UNK-RPETC-02`): regla exacta del SII para delegación rol `DEUDOR` (usuario autorizado vs representante legal). |
| `allowed_destinations` | `confirmed` | `confirmed` | Conector local restringido únicamente a hosts oficiales fijos sin redirecciones (`#10`). |
| `minimum_permissions` | `confirmed` | `confirmed` | Catálogo cerrado a `rpetc:debtor:report:create`, `status` y `download`; prohibida ampliación (`#7`/`#10`). |
| `quotas_and_rate_limits` | `unconfirmed` | `unconfirmed` | Sin confirmar (`UNK-RPETC-04`): cuotas efectivas, límite de tasa y TTL oficial de descarga en SII. |
| `validity_window` | `confirmed` | `confirmed` | Vigencia anclada a `min(declaredValidUntil, reportCutoffAt+24h, downloadedAt+24h)` sin auto-renovación ni refresh tokens (`#10`/`#13`). |
| `revocation_semantics` | `unconfirmed` | `unconfirmed` | Sin confirmar (`UNK-RPETC-05`): propagación en SII al revocar usuario autorizado con tareas en vuelo. |

Incógnitas abiertas adicionales vinculadas al contrato (`RPETC_OPEN_UNKNOWNS`): `UNK-RPETC-01` (rutas REST exactas y códigos HTTP/negocio del portal autenticado) y `UNK-RPETC-03` (criterio exacto de fecha de corte CLT/CLST y latencia de indexación).

---

## 2. Contraste controlado API vs portal en observación paralela

`runControlledParallelObservation` exige autorización vigente del titular (`authorizedByHolder === true`, `holderIdentityAccredited === true`, `!revoked`, dentro de `[grantedAt, validUntil]`) y ejecuta un contraste paralelo de solo lectura **sin modificar las decisiones de la nómina** (`payrollDecisionsMutated === false`, verificado con huella SHA-256 antes y después):

- **Mismo alcance estricto:** compara por par `debtorRut`, `[periodFrom, periodTo]` y `reportCutoffAt` entre portal y API; cualquier desalineación emite `CONTRAST_SCOPE_MISMATCH`.
- **8 dimensiones obligatorias de contraste:** `same_rut_window_cutoff`, `date_semantics`, `month_boundaries`, `filters`, `format_integrity`, `attested_empty_vs_unverified_empty`, `rectifications` y `late_changes`.
- **Métricas agregadas registradas:** `sampleCount`, `errorCount`, `materialDiscrepancyCount`, `latencyP50Ms`, `latencyP95Ms`, `latencyMaxMs` y dimensiones cubiertas.
- **Compuerta fail-closed:** cualquier discrepancia material, error de transporte, identidad no acreditada o dimensión faltante impide habilitar la fuente automática.

---

## 3. Pausa por versión, dispositivo y empresa + retorno a archivos

`evaluateAutomaticSourcePause` y `rehearsePauseAndManualFallback` validan la interrupción inmediata a tres niveles independientes:

- **Por versión (`PAUSED_BY_VERSION`):** detiene una versión específica del conector globalmente.
- **Por dispositivo (`PAUSED_BY_DEVICE`):** aísla un equipo específico tras pérdida o incidente.
- **Por empresa (`PAUSED_BY_ENTITY`):** pausa por `legalEntityId` o `debtorRut` normalizado sin afectar a otras entidades.

En los tres casos el flujo retorna a `manual_file_upload` verificando dos invariantes estrictos sobre el expediente local:
1. **Procedencia conservada (`provenancePreserved: true`):** todos los tramos previos (canal, formato, `sourceRef`, `taskId`, ambiente, actor y `payloadSha256`) permanecen íntegros.
2. **Sin renovación de caducados (`expiredDataNotRenewed: true`):** reimportar un archivo caducado con un `ingestedAt` posterior jamás extiende su vigencia (`missing_evidence`); solo una descarga manual vigente restaura `clean`.

---

## 4. Matriz de alcance y decisión independiente por formato y entorno (evidencia de cierre)

Estado actual del repositorio OSS (sin credenciales ni autorización real de terceros, `RPETC_CONTRACT_MANIFEST.automaticChannelEnabled = false`):

| Entorno | Formato | Canal | Decisión | Automático habilitado | Restricción explícita |
| --- | --- | --- | --- | --- | --- |
| `certification` | `portal_txt` | `portal_file` | **`habilitado`** | `false` (manual) | Ruta oficial por archivos; pausa y retorno verificados. |
| `certification` | `api_txt` | `rpetc_api` | **`pendiente`** | `false` | Falta autorización real del titular, confirmación SII (`UNK-RPETC-01..05`) y contraste en vivo. |
| `certification` | `api_json` | `rpetc_api` | **`pendiente`** | `false` | Falta autorización real del titular, confirmación SII (`UNK-RPETC-01..05`) y contraste en vivo. |
| `certification` | `api_xml` | `rpetc_api` | **`pendiente`** | `false` | Falta autorización real del titular, confirmación SII (`UNK-RPETC-01..05`) y contraste en vivo. |
| `production` | `portal_txt` | `portal_file` | **`habilitado`** | `false` (manual) | Ruta oficial por archivos; pausa y retorno verificados. |
| `production` | `api_txt` | `rpetc_api` | **`pendiente`** | `false` | Bloqueado: sin homologación en certificación ni autorización productiva del titular. |
| `production` | `api_json` | `rpetc_api` | **`pendiente`** | `false` | Bloqueado: sin homologación en certificación ni autorización productiva del titular. |
| `production` | `api_xml` | `rpetc_api` | **`pendiente`** | `false` | Bloqueado: sin homologación en certificación ni autorización productiva del titular. |

> **Criterio de transición a `limitado` / `habilitado`:** una celda `(entorno, formato)` solo pasa a `limitado` tras completar observación paralela autorizada por el titular con `0` discrepancias materiales y `0` errores (manteniendo `automaticEnabled: false` mientras persistan restricciones); solo pasa a `habilitado` (`automaticEnabled: true`) cuando además están confirmados los 8 requisitos formales del entorno, `0` incógnitas abiertas, las 8 dimensiones cubiertas, sin pausas activas y habilitación explícita del contrato.
