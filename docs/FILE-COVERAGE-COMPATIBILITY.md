# Matriz Pública de Compatibilidad y Cobertura de Archivos (SII RCV, SII RPETC y Cartolas Bancarias)

> **Política de evidencia pública:** Este documento y todas las pruebas automatizadas del repositorio usan exclusivamente **fixtures sintéticas** y **RUTs sintéticos** (cero archivos de clientes, cero RUTs de empresas reales).
>
> **Regla de habilitación para piloto:** Ningún formato queda habilitado para un piloto en producción sin **corroboración privada autorizada con el origen real** (descarga autorizada del SII / banco correspondiente verificando encabezados, codificación, semántica de archivo vacío, filtros y zona horaria). Mientras esa corroboración no conste en registro privado autorizado, **todos los formatos figuran como `uncorroborated_disabled` (deshabilitado para piloto)**.

La tabla estructurada de compatibilidad tiene una **única fuente de verdad ejecutable** en [`packages/adapters/src/file-format-matrix.ts`](../packages/adapters/src/file-format-matrix.ts) (re-exportada desde [`packages/adapters/src/file-sniffer.ts`](../packages/adapters/src/file-sniffer.ts) como `FILE_FORMAT_COMPATIBILITY_MATRIX`), junto a los límites operativos `SNIFFER_LIMITS` (expuestos en `GET /api/connections`) y las políticas de vigencia por fuente en [`packages/core/src/source-freshness.ts`](../packages/core/src/source-freshness.ts) (`SOURCE_FRESHNESS_POLICIES`). La correspondencia byte a byte con esta documentación se verifica offline mediante `scripts/verify-file-format-matrix.mjs` (`pnpm verify:drills --offline`) y las pruebas unitarias de `@cotejo/adapters`.

---

## 1. Matriz Pública de Formatos (Fuente Única Ejecutable)

Cada entrada separa explícitamente tres dimensiones independientes:
1. **Formato reconocido (`recognizedFormat`):** si el detector reconoce la estructura financiera del archivo.
2. **Suficiencia para un control (`controlSufficiency`):** qué control determinístico puede respaldar (solo `sii_rpetc_txt_deudor_unfiltered` puede habilitar `clean` de cesiones; nunca se confunde cobertura de `sii_rcv` o `bank_feed` con `clean` de cesiones).
3. **Corroboración para piloto (`pilotCorroboration`):** todos los formatos SII y bancarios permanecen en **`uncorroborated_disabled`** (o **`rejected_atomically`**) hasta corroboración privada autorizada con el origen real.

<!-- BEGIN:FILE_FORMAT_COMPATIBILITY_MATRIX -->
| ID de formato | Fuente (`source`) | Contenedor / Extensión | Formato reconocido | Suficiencia para control | Corroboración para piloto | Criterio de validación / descarte |
|---|---|---|---|---|---|---|
| `sii_rcv_registro_csv` | `sii_rcv` | CSV (`;`, UTF-8 / Windows-1252) | Sí (`recognized`) | Suficiente para `sii_rcv` (duplicados y plazo 8d; nunca habilita `clean` de cesiones) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada | Solo sección `REGISTRO` sin `Fecha Reclamo` y sin warnings. Con nombre oficial `RCV_COMPRA_REGISTRO_<RUT>_<YYYYMM>.csv` acredita mes cubierto; filas descartadas degradan a `partial`. |
| `sii_rcv_non_registro_or_claimed` | — (`rejected`) | CSV (`RECLAMADO`, `PENDIENTE`, `NO_INCLUIR`) | Sí (`recognized`) | Nunca suficiente (rechazo atómico `400`/`422`, 0 escrituras) | **Rechazado atómicamente (`rejected_atomically`)** | Descartado atómicamente (`RCV_NON_REGISTRO_SECTION` / `RCV_CLAIMED_INVOICES_NOT_PAYABLE`) con cero escrituras en BD. |
| `sii_rcv_ventas_csv` | — (`rejected`) | CSV (`RUT Cliente` sin `RUT Proveedor`) | Sí (`recognized`) | Nunca suficiente (rechazo atómico `400`/`422`, 0 escrituras) | **Rechazado atómicamente (`rejected_atomically`)** | Detectado como Registro de Ventas (`RCV_VENTAS_NOT_SUPPORTED`). Descarte atómico con cero escrituras. |
| `sii_rpetc_txt_deudor_unfiltered` | `sii_rpetc` | TXT (`;`, 18 columnas, UTF-8 / ISO-8859-1 / Windows-1252) | Sí (`recognized`) | Suficiente para `sii_rpetc` (`clean` de cesiones solo si cumple §2: RUT, `DEUDOR`, sin filtros, contiguo y `<=24h`) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada | Exige `downloadedAt` atestiguado, RUT empresa, rol `DEUDOR`, layout oficial de 18 columnas y cero filtros parciales. Pendiente corroboración privada de descarga oficial y semántica de 0 filas. |
| `sii_rpetc_filtered_or_other_role_or_xml` | `sii_rpetc` | TXT / CSV / XML | Sí (`recognized`) | Solo evidencia positiva (en API bloquea cesiones detectadas como `partial`; nunca habilita `clean`) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada | Rechazado en carga guiada (`/api/uploads/*`); en `POST /api/ingest/rpetc` degrada a `partial` (`RPETC_QUERY_MISSING`, `RPETC_NOT_DEBTOR_QUERY`, `RPETC_PARTIAL_FILTER`, `RPETC_UNCONFIRMED_LAYOUT`). |
| `bank_statement_csv_xlsx_ofx` | `bank_feed` | CSV (`;`, `,`, `\t`) / XLSX (primera hoja) / OFX-QFX | Sí (`recognized`) | Suficiente para `bank_feed` (conciliación bancaria con `>=1` movimiento y 0 warnings; nunca habilita `clean` de cesiones) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada | Valida RUT titular (`422 UPLOAD_WRONG_ENTITY`), protege XLSX contra XXE/zip-bomb, deduplica solapamientos y acota período a días calendario en Chile (`America/Santiago`). |
| `gzip_archive` | — (`rejected`) | `.gz` (magic bytes `1F 8B`) | No (`unsupported`) | Nunca suficiente (rechazo atómico `422`, 0 escrituras) | **Rechazado atómicamente (`rejected_atomically`)** | `GZIP_NOT_SUPPORTED`: debe descomprimirse antes de subir. Cero escrituras en BD. |
| `unsupported_containers` | — (`rejected`) | `.pdf`, `.xls` (BIFF), `.html`, `.json`, binarios, >5 MiB o >50.000 filas | No (`unsupported`) | Nunca suficiente (rechazo atómico `413`/`422`, 0 escrituras) | **Rechazado atómicamente (`rejected_atomically`)** | `PDF_NOT_SUPPORTED`, `XLS_LEGACY_NOT_SUPPORTED`, `HTML_NOT_SUPPORTED`, `JSON_NOT_SUPPORTED`, `EMPTY_FILE`, `FILE_TOO_LARGE`, `FILE_TOO_MANY_ROWS`, `UNRECOGNIZED_FORMAT`. |
<!-- END:FILE_FORMAT_COMPATIBILITY_MATRIX -->

---

## 1.1 Política Explícita de Vigencia y Fechas por Fuente (`SOURCE_FRESHNESS_POLICIES`)

Modelada de forma pura en [`packages/core/src/source-freshness.ts`](../packages/core/src/source-freshness.ts) (`resolveSourceDownloadTime`, `evaluateSourceSnapshotFreshness`) y aplicada de forma idéntica en carga guiada (`/api/uploads/commit`) e ingesta directa (`/api/ingest/*`):

| Fuente | Período cubierto (`coveredPeriod`) | Descarga acreditada (`attestedDownloadAt`) | Recepción (`receivedAt`) | Vencimiento (`validUntil`) | Regla de reimportación y falla cerrada |
|---|---|---|---|---|---|
| **`sii_rpetc`** | Rango diario inclusivo `DESDE`..`HASTA` acotado al día calendario en Chile (`America/Santiago`) de `downloadedAt` (nunca acredita días futuros). | **Obligatoria** (`400 RPETC_DOWNLOAD_TIME_REQUIRED`; adelanto `>5 min` rechazado con `400 RPETC_DOWNLOAD_TIME_IN_FUTURE`, tolerancia `<=5 min` acotada a recepción). | `clock_timestamp()` PostgreSQL posterior a `pg_advisory_xact_lock`. | `min(downloadedAt + 24h, receivedAt + 24h)`. | Reimportar bytes idénticos sin `attestFreshDownload: true` degrada a `partial` (`RPETC_REIMPORTED_PAYLOAD`) y conserva la fecha/vencimiento original; nunca renueva `clean` ni desbloquea CSV (0 bytes). |
| **`sii_rcv`** | Mes calendario `YYYY-MM-01`..fin de mes desde nombre oficial `RCV_COMPRA_REGISTRO_<RUT>_<YYYYMM>.csv` (`NULL` si el nombre no acredita mes). | **Opcional** (`400 RCV_DOWNLOAD_TIME_IN_FUTURE` si excede `+5 min`). Si se omite, ancla en recepción informando explícitamente `downloadTimestampOrigin: "server_received_fallback"`. | `clock_timestamp()` PostgreSQL posterior a `pg_advisory_xact_lock`. | `min(effectiveAt + 24h, receivedAt + 24h)` mientras el mes esté abierto (`< día 9` del mes siguiente en Chile); mes cerrado evaluado vía `purchasesDeadlineMs` en `America/Santiago`. | Reimportación idéntica aún vigente mantiene `validUntil` acotado al vencimiento original (0 extensión). Reimportación de un archivo ya vencido sin `attestFreshDownload: true` degrada a `partial` (`RCV_REIMPORTED_PAYLOAD`) y retiene la nómina (0 bytes CSV). |
| **`bank_feed`** | Rango diario declarado o de movimientos acotado al día calendario en Chile (`America/Santiago`) de `effectiveAt`. | **Opcional** (`400 BANK_DOWNLOAD_TIME_IN_FUTURE` si excede `+5 min`). Si se omite, ancla en recepción informando explícitamente `downloadTimestampOrigin: "server_received_fallback"`. | `clock_timestamp()` PostgreSQL posterior a `pg_advisory_xact_lock`. | `min(effectiveAt + 24h, receivedAt + 24h)` (tope 24h en API y carga guiada). | Snapshot vencido bloquea exportación (`BANK_STATEMENT_EXPIRED`, 0 bytes CSV). Reimportación idéntica aún vigente nunca extiende `validUntil`; reimportación de archivo vencido sin `attestFreshDownload: true` degrada a `partial` (`BANK_REIMPORTED_PAYLOAD`) y mantiene 0 bytes CSV. |

---

## 1.2 Matriz de Paridad por Fuente y Vía (Carga Guiada vs API Directa — Resultados Esperados/Observados)

Verificada de extremo a extremo sobre PostgreSQL 17 `FORCE RLS` (`app_runtime`) en [`apps/server/test/source-freshness-and-path-parity-e2e.integration.test.ts`](../apps/server/test/source-freshness-and-path-parity-e2e.integration.test.ts) y en pruebas puras con reloj controlado en [`packages/core/src/source-freshness.test.ts`](../packages/core/src/source-freshness.test.ts):

| Escenario | Fuente(s) | Carga guiada (`/api/uploads/commit`) | Ingesta directa (`/api/ingest/*`) | Resultado esperado / observado |
|---|---|---|---|---|
| **Carga inicial vigente** | `sii_rcv`, `sii_rpetc`, `bank_feed` | `200`, `status: complete`, `coveredPeriod` persistido, `downloadTimestampOrigin` explícito | `200`, `status: complete`, `coveredPeriod` idéntico, `downloadTimestampOrigin` idéntico | Semáforo idéntico (`por_aprobar` → tras aprobar `lista`, exportable). |
| **Fecha faltante o futura (`> +5m`)** | `sii_rpetc` (faltante/futura), `sii_rcv`/`bank_feed` (futura) | `400` (`RPETC_DOWNLOAD_TIME_REQUIRED` / `*_IN_FUTURE`), **0 filas** en `source_snapshots` | `400` (mismo código exacto), **0 filas** en `source_snapshots` | Rechazo atómico fail-closed antes de escribir. |
| **Archivo vencido (`downloadedAt` hace 26h)** | `sii_rpetc`, `sii_rcv`, `bank_feed` | `fresh: false`, `exportable: false`, `/api/export/payment-batch` → `409` (**0 bytes CSV**) | `fresh: false`, `exportable: false`, `/api/export/payment-batch` → `409` (**0 bytes CSV**) | Bloqueo íntegro antes del primer byte de CSV (`RPETC_SNAPSHOT_STALE` / `PURCHASES_MONTH_MISSING` / `BANK_STATEMENT_EXPIRED`). |
| **Reimportación idéntica aún vigente** | `sii_rcv`, `bank_feed` | `200`, `status: complete`, `validUntil` acotado al vencimiento original (0 extensión) | `200`, `status: complete`, `validUntil` acotado al vencimiento original (0 extensión) | Idempotente (0 duplicados) sin extender vigencia. |
| **Reimportación de archivo vencido sin nueva atestiguación** | `sii_rpetc`, `sii_rcv`, `bank_feed` | `status: partial`, aviso `*_REIMPORTED_PAYLOAD`, `validUntil` sin renovar, exportación `409` (**0 bytes CSV**) | `status: partial`, aviso `*_REIMPORTED_PAYLOAD`, `validUntil` sin renovar, exportación `409` (**0 bytes CSV**) | **Regresión de seguridad:** re-subir bytes antiguos jamás renueva una nómina verificada. |
| **Nueva descarga acreditada (`attestFreshDownload: true` o bytes nuevos)** | `sii_rpetc`, `bank_feed` | `200`, `status: complete`, `fresh: true` | `200`, `status: complete`, `fresh: true` | Restaura elegibilidad; tras aprobación vigente exporta `200 text/csv`. |
| **Tramo ausente (`missing range`)** | `sii_rpetc` | `cessionReasonCode: RPETC_PERIOD_NOT_COVERED`, `exportable: false` | `cessionReasonCode: RPETC_PERIOD_NOT_COVERED`, `exportable: false` | Bloqueado con tramo faltante exacto informado. |
| **Límite horario Chile (`America/Santiago`, `02:30Z` = `23:30 CLST` / `22:30 CLT` día anterior)** | `sii_rpetc`, `bank_feed`, `sii_rcv` (día 9) | `coveredPeriod.to` acotado al día calendario en Chile `D-1` | `coveredPeriod.to` acotado al día calendario en Chile `D-1` | Nunca acredita el día siguiente UTC antes de medianoche de Santiago. |

---

## 2. Reglas de Cobertura Mensual RPETC y Separación de Fuentes

### 2.1 Separación estricta de fuentes
Cada fuente mantiene sus propios snapshots bitemporales en `source_snapshots` (`source IN ('sii_rcv', 'sii_rpetc', 'bank_feed')`) y se reporta separadamente en `GET /api/connections` (`coverage.sii_rcv`, `coverage.sii_rpetc`, `coverage.bank_feed`) y en el Semáforo:
- **`sii_rcv` (Registro de Compras):** crea/actualiza obligaciones DTE y gobierna los controles de duplicados y plazo de reclamo 8 días (Ley 19.983). Un snapshot RCV `partial` marca retenidas **únicamente** las obligaciones asociadas a ese lote (y no oculta evidencia RPETC).
- **`sii_rpetc` (Registro Público Electrónico de Transferencia de Créditos):** gobierna exclusivamente el semáforo de cesiones (`cl.sii.rpetc_cession`). Ninguna carga de RCV o cartola bancaria puede volver `clean` el control de cesiones.
- **`bank_feed` (Cartolas bancarias):** gobierna conciliación de pagos (`cl.bank_reconciliation`), detección de pagos duplicados/parciales y egresos bancarios pendientes de asignación (`pendingBankOutflowsCount`).

### 2.2 Condiciones para acreditar cobertura RPETC (`clean`)
Implementado de forma pura y determinista en [`packages/core/src/rpetc-coverage.ts`](../packages/core/src/rpetc-coverage.ts) (`resolveRpetcCoverage`, `computeRpetcMissingRanges`, `planRpetcPeriods`):
1. **Identidad y rol:** `DATOS_CONSULTA` debe indicar exactamente el RUT de la entidad legal activa (`holderRut === normalizeRut(entity.rut)`), `TIPO_CONSULTA=DEUDOR`, fechas válidas `DESDE_DDMMAAAA` ≤ `HASTA_DDMMAAAA`, y **cero filtros parciales** adicionales (`CEDENTE`, `RUT_CEDENTE`, `CESIONARIO`, `FOLIO`, `TIPO_DOC`, `ESTADO`, etc.).
2. **Contigüidad día a día desde emisión hasta corte:** cada día calendario (zona horaria `America/Santiago`) desde `obligation.issuedAt` hasta la fecha de corte debe estar cubierto por al menos un snapshot `sii_rpetc` con `status = 'complete'` y ventana acreditada (`window_start`, `window_end`).
   - Maneja fin de mes de 28, 29 (años bisiestos como febrero 2024/2028), 30 y 31 días, así como cruces de año (diciembre → enero) y bordes de medianoche UTC vs Chile (`America/Santiago`).
   - Nunca acredita días posteriores a la fecha de descarga (`effectiveAt`) del archivo, incluso si el usuario consultó `HASTA_DDMMAAAA` al final del mes en curso.
3. **Frescura por tramo:** el `clean_valid_until` resultante es el **mínimo `valid_until`** de todos los tramos (`snapshots`) utilizados para cubrir el período (`min(s.validUntil)`). Si un solo tramo expira (> 24 h desde `downloadedAt`), toda la factura pasa inmediatamente a `missing_evidence` (`RPETC_SNAPSHOT_STALE`).
4. **Solapamientos ordenados por `effectiveAt` (fecha de descarga), no `recordedAt` (fecha de carga):**
   - Si existe una descarga más reciente con estado `partial` sobre ciertos días, esa duda prevalece aunque luego se vuelva a subir un archivo `complete` descargado antes.
   - Una descarga `partial` sin fechas acreditadas (`window_start = NULL`) invalida toda cobertura hasta que una descarga `complete` posterior la supere.
5. **No renovación por reimportación de archivos antiguos:**
   - `downloadedAt` es obligatorio (`400 RPETC_DOWNLOAD_TIME_REQUIRED`) y no puede exceder `now + 5 min` (`400 RPETC_DOWNLOAD_TIME_IN_FUTURE`). `effective_at` y `valid_until = effective_at + TTL` siempre se calculan desde `downloadedAt`, nunca desde el reloj del servidor al reimportar.
   - En `POST /api/ingest/rpetc`, si se reenvían bytes con `payload_sha256` idéntico a un snapshot previo con `effective_at` anterior (sin atestiguación explícita `attestFreshDownload: true`), `recordRpetcBatchAtomic` degrada automáticamente el nuevo snapshot a `partial` y agrega el aviso `RPETC_REIMPORTED_PAYLOAD`, impidiendo renovar vigencia.
   - En `/api/uploads/commit`, el usuario autenticado debe confirmar explícitamente la descarga (`attestComplete: true`), vinculando su identidad en `recorded_by`, y la vista previa valida `expectedSha256`, `expectedKind`, `expectedTenantId` y `expectedLegalEntityId`.
6. **Tramos exactos a obtener:** `planRpetcPeriods` y `computeRpetcMissingRanges` exponen en `GET /api/connections` (`rpetcPeriods[]`) y en `/carga` cada mes requerido junto con sus sub-tramos exactos faltantes (`missingRanges: [{ from, to, gap }]`), distinguiendo entre tramo ausente (`RPETC_PERIOD_NOT_COVERED`), vencido (`RPETC_SNAPSHOT_STALE`) o incompleto (`RPETC_SNAPSHOT_INCOMPLETE`).

---

## 3. Trazabilidad de Carga (Bitemporalidad e Inmutabilidad)

Cada snapshot registrado bajo `app_runtime` (`SELECT, INSERT` únicamente; serializado con `pg_advisory_xact_lock` y `clock_timestamp()` posterior al lock) persiste:
- `payload_sha256`: huella SHA-256 exacta del contenido cargado.
- `effective_at`: fecha/hora de descarga acreditada (`downloadedAt` para RPETC).
- `recorded_at`: marca bitemporal del ledger PostgreSQL (`clock_timestamp()`).
- `valid_until`: vencimiento estricto del tramo (`effective_at + 24h` por defecto).
- `window_start` / `window_end`: rango acreditado (exclusivo en el límite superior), `NULL` si el archivo no acreditó fechas válidas.
- `recorded_by`: identidad autenticada del usuario o credencial que realizó la carga.
- `status`: `'complete'` o `'partial'` (nunca `'complete'` si hubo warnings, filas descartadas, filtros parciales, tipo documental desconocido, identidad incierta o reimportación no atestiguada).

---

## 4. Límites de Tamaño/Filas y Criterios de Descarte Atómico

### 4.1 Límites vigentes (`SNIFFER_LIMITS` y `XLSX_LIMITS`)

| Recurso | Límite | Código de rechazo |
|---|---|---|
| Cuerpo HTTP JSON (`/api/uploads/*`, `/api/ingest/*`) | **8 MiB** | `413 PAYLOAD_TOO_LARGE` |
| Archivo binario/texto decodificado (`SNIFFER_MAX_BYTES`) | **5 MiB** (`5,242,880` bytes) | `422 FILE_TOO_LARGE` |
| Filas en archivo de texto CSV/TXT (`SNIFFER_MAX_ROWS`) | **50,000 filas** | `422 FILE_TOO_MANY_ROWS` |
| Archivo XLSX comprimido (`XLSX_LIMITS.maxCompressedBytes`) | **5 MiB** | `422 FILE_TOO_LARGE` |
| Archivo XLSX descomprimido (`XLSX_LIMITS.maxUncompressedBytes`) | **20 MiB** (protección zip-bomb declarada y real) | `422 XLSX_UNREADABLE` (`XLSX_UNCOMPRESSED_LIMIT`) |
| Entradas ZIP en XLSX (`XLSX_LIMITS.maxEntries`) | **100 entradas** | `422 XLSX_UNREADABLE` (`XLSX_TOO_MANY_ENTRIES`) |
| Filas en hoja XLSX (`XLSX_LIMITS.maxRows`) | **25,000 filas** | `422 XLSX_UNREADABLE` (`XLSX_TOO_MANY_ROWS`) |
| Adelanto máximo de reloj en `downloadedAt` | **5 minutos** | `400 RPETC_DOWNLOAD_TIME_IN_FUTURE` |

### 4.2 Criterios de descarte atómico (cero escrituras en BD)
Una carga se rechaza **antes de abrir transacción de escritura** (garantizando 0 filas en `source_snapshots`, `obligations`, `cessions` y `bank_transactions`) cuando:
- Excede los límites de tamaño o filas (`413` / `422`).
- Pertenece a otra empresa (`422 UPLOAD_WRONG_ENTITY`, verificado contra el RUT activo en RCV, RPETC TXT/XML y cartolas).
- Es un formato no soportado o ambiguo (`422 UPLOAD_NOT_SUPPORTED`: GZIP, PDF, XLS binario, HTML, JSON, archivo vacío, RCV Ventas, RCV `RECLAMADO`/`PENDIENTE`/`NO_INCLUIR`, filas RCV con `Fecha Reclamo`, RPETC con `TIPO_CONSULTA!=DEUDOR`, sin `DATOS_CONSULTA`, con filtros parciales o layout no oficial).
- La vista previa no coincide con el archivo o empresa comprometida (`409 UPLOAD_PREVIEW_MISMATCH`: `expectedSha256`, `expectedKind`, `expectedTenantId`, `expectedLegalEntityId`).
- Falta `downloadedAt` o viene en el futuro para RPETC (`400 RPETC_DOWNLOAD_TIME_REQUIRED` / `RPETC_DOWNLOAD_TIME_IN_FUTURE`).
- Fallan los guardias de sesión/rol/CSRF (`401`/`403`, incluyendo `jsonCsrfGuard` en todas las rutas mutantes).

---

## 5. Requisitos de Corroboración Privada Autorizada Pre-Piloto

Antes de cambiar el `pilotStatus` de cualquier formato en `FILE_FORMAT_COMPATIBILITY_MATRIX` de `uncorroborated_disabled` a habilitado para un piloto específico, debe completarse y registrarse privadamente (fuera del repositorio público):

1. **Origen autorizado:** muestra descargada directamente desde el portal oficial del SII o banco con autorización escrita del titular, nunca almacenada en git ni en logs públicos.
2. **Verificación de estructura y codificación:** confirmar delimitador, juego de caracteres (BOM / Windows-1252 / ISO-8859-1 / UTF-8), orden y nombres exactos de encabezados, y formato de fechas/montos.
3. **Semántica de archivo vacío y filtros:** confirmar cómo exporta el origen un período sin movimientos/cesiones y verificar que no exista truncamiento por paginación ni filtros ocultos.
4. **Cruce de identidad y zona horaria:** confirmar presencia de RUT del titular/deudor y correspondencia exacta con fecha calendario de Chile (`America/Santiago`), especialmente en fin de mes y cambio de año.
5. **Derivación de fixtures sintéticas:** cualquier variante descubierta en corroboración privada debe traducirse exclusivamente a **fixtures sintéticas anonimizadas** (RUTs sintéticos válidos mod-11) con pruebas de regresión antes de activar el formato.

---

## 6. Evidencia Automatizada (Fixtures Sintéticas)

- Política de vigencia por fuente (`sii_rcv`, `sii_rpetc`, `bank_feed`), reloj controlado, vencimiento exacto, reimportación sin renovación y borde horario Chile (`America/Santiago` CLST/CLT): [`packages/core/src/source-freshness.test.ts`](../packages/core/src/source-freshness.test.ts)
- Cobertura mensual, fin de mes (28/29/30/31), años bisiestos, cambio de año, zona horaria Chile, solapamientos por `effectiveAt`, frescura por tramo y `missingRanges`: [`packages/core/src/rpetc-coverage.test.ts`](../packages/core/src/rpetc-coverage.test.ts)
- Detección de formatos, RUT, rol `DEUDOR`, tipo documental, filtros parciales, layout no oficial, GZIP, límites de filas/tamaño/XLSX y correspondencia exacta de `FILE_FORMAT_COMPATIBILITY_MATRIX`: [`packages/adapters/src/file-sniffer.test.ts`](../packages/adapters/src/file-sniffer.test.ts) y verificador offline [`scripts/verify-file-format-matrix.mjs`](../scripts/verify-file-format-matrix.mjs) (`pnpm verify:drills --offline`)
- Paridad de extremo a extremo entre carga guiada (`/api/uploads/commit`) e ingesta directa (`/api/ingest/*`), no-renovación por reimportación en las 3 fuentes, límite horario Chile y exportación fail-closed con 0 bytes CSV bajo PostgreSQL 17 `FORCE RLS` (`app_runtime`): [`apps/server/test/source-freshness-and-path-parity-e2e.integration.test.ts`](../apps/server/test/source-freshness-and-path-parity-e2e.integration.test.ts)
- Flujo end-to-end bajo PostgreSQL 17 `FORCE RLS` (`app_runtime`), descarte atómico, no-renovación por reimportación, separación RCV/RPETC/cartola y `GET /api/connections`: [`apps/server/test/m10-normie-ux.integration.test.ts`](../apps/server/test/m10-normie-ux.integration.test.ts)
