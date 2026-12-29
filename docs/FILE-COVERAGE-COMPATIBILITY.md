# Matriz Pública de Compatibilidad y Cobertura de Archivos (SII RCV, SII RPETC y Cartolas Bancarias)

> **Política de evidencia pública:** Este documento y todas las pruebas automatizadas del repositorio usan exclusivamente **fixtures sintéticas** y **RUTs sintéticos** (cero archivos de clientes, cero RUTs de empresas reales).
>
> **Regla de habilitación para piloto:** Ningún formato queda habilitado para un piloto en producción sin **corroboración privada autorizada con el origen real** (descarga autorizada del SII / banco correspondiente verificando encabezados, codificación, semántica de archivo vacío, filtros y zona horaria). Mientras esa corroboración no conste en registro privado autorizado, **todos los formatos figuran como `uncorroborated_disabled` (deshabilitado para piloto)**.

La tabla estructurada de compatibilidad también se exporta desde [`packages/adapters/src/file-sniffer.ts`](../packages/adapters/src/file-sniffer.ts) como `FILE_FORMAT_COMPATIBILITY_MATRIX` y los límites operativos como `SNIFFER_LIMITS` (expuestos además en `GET /api/connections`).

---

## 1. Matriz Pública de Formatos

| ID de formato | Fuente (`source`) | Contenedor / Extensión | Acreditación de cobertura `complete` | Estado de piloto | Criterio de validación / descarte |
|---|---|---|---|---|---|
| `sii_rcv_compra_registro_csv` | `sii_rcv` | CSV (`;`, UTF-8 / Windows-1252) | Sí (solo sección `REGISTRO`, sin filas con `Fecha Reclamo` y sin warnings) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada con SII | Valida `RUT Proveedor`, `Folio`, `Fecha Docto`, `Monto Total` y `Tipo Doc` (columna o nombre oficial `RCV_COMPRA_REGISTRO_<RUT>_<YYYYMM>_<DOC>.csv`). Si ambos existen y discrepan, degrada a `partial`. Rechaza filas con `Fecha Reclamo` (`RCV_CLAIMED_INVOICES_NOT_PAYABLE`). |
| `sii_rcv_non_registro_csv` | `sii_rcv` | CSV (`RECLAMADO`, `PENDIENTE`, `NO_INCLUIR`) | **Nunca** (rechazo atómico `400`/`422`) | **Rechazado atómicamente (`rejected_atomically`)** | Detectado por nombre oficial SII o columna `Fecha Reclamo`. Descarte atómico (`RCV_NON_REGISTRO_SECTION` / `RCV_CLAIMED_INVOICES_NOT_PAYABLE`) con **cero escrituras** en BD. |
| `sii_rcv_ventas_csv` | `sii_rcv` | CSV (`RUT Cliente` sin `RUT Proveedor`) | **Nunca** (rechazo atómico `400`/`422`) | **Rechazado atómicamente (`rejected_atomically`)** | Detectado como Registro de Ventas (`RCV_VENTAS_NOT_SUPPORTED`). Descarte atómico con **cero escrituras**. |
| `sii_rpetc_txt_deudor` | `sii_rpetc` | TXT (`;`, UTF-8 / ISO-8859-1 / Windows-1252) | Sí, **solo si** cumple TODAS las reglas de §2 (RUT activo, `TIPO_CONSULTA=DEUDOR`, rango `DESDE`/`HASTA` válido, sin filtros parciales, layout oficial de 18 columnas, descarga fresca y atestiguada) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada con SII | Archivo vacío con `DATOS_CONSULTA` válido + encabezado oficial de 18 columnas se acepta como 0 cesiones solo bajo atestiguación humana explícita y ventana de consulta acreditada. Con filas descartadas, tipo documental desconocido o filtros parciales, nunca marca `complete`. |
| `sii_rpetc_txt_partial_or_other` | `sii_rpetc` | TXT / CSV / XML | **Nunca** (`canCommit: false` en `/api/uploads/*`; degrada a `partial` en `POST /api/ingest/rpetc`) | **Deshabilitado (`uncorroborated_disabled`)** | Incluye: sin `DATOS_CONSULTA` (`RPETC_QUERY_MISSING`), `TIPO_CONSULTA!=DEUDOR` (`RPETC_NOT_DEBTOR_QUERY`), filtros extra como `CEDENTE`/`CESIONARIO`/`FOLIO`/`TIPO_DOC`/`ESTADO` (`RPETC_PARTIAL_FILTER`), layout no oficial (`RPETC_UNCONFIRMED_LAYOUT`), o XML AEC. Si ingresa por API de ingesta, registra cesiones positivas (para bloquear facturas cedidas) pero **nunca** habilita `clean`. |
| `bank_statement_csv` | `bank_feed` | CSV (`;`, `,`, `\t`) | Sí (solo si tiene ≥1 movimiento válido y cero warnings no-dedup; perfiles Banco de Chile, Santander, BCI, BancoEstado, Itaú, Scotiabank, genérico) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada por banco | Verifica ausencia de RUT de otra empresa en preámbulo/nombre (`UPLOAD_WRONG_ENTITY`). Un archivo sin filas de movimientos emite warning y degrada a `partial`. |
| `bank_statement_xlsx` | `bank_feed` | XLSX (ZIP + OOXML) | Sí (solo tras extracción segura sin XXE/zip-bomb y ≥1 movimiento sin warnings) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada por banco | Valida magic bytes ZIP, bloquea XXE (`DOCTYPE`/`ENTITY`), verifica CRC-32 y límites de tamaño descomprimido, entradas y filas (§4). |
| `bank_statement_ofx` | `bank_feed` | OFX / QFX (SGML / XML) | Sí (≥1 `STMTTRN` válido y cero warnings) | **Deshabilitado (`uncorroborated_disabled`)** — requiere corroboración privada por banco | Cartola OFX vacía emite warning y degrada a `partial`. |
| `gzip_archive` | — | `.gz` (magic bytes `1F 8B`) | **Nunca** (rechazo atómico `422`) | **Rechazado atómicamente (`rejected_atomically`)** | `GZIP_NOT_SUPPORTED`: debe descomprimirse antes de subir. Cero escrituras en BD. |
| `unsupported_formats` | — | `.pdf`, `.xls` (BIFF), `.html`, `.json`, binarios | **Nunca** (rechazo atómico `422`) | **Rechazado atómicamente (`rejected_atomically`)** | `PDF_NOT_SUPPORTED`, `LEGACY_XLS_NOT_SUPPORTED`, `HTML_NOT_SUPPORTED`, `JSON_NOT_SUPPORTED`, `EMPTY_FILE`, `UNRECOGNIZED_FORMAT`. |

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

- Cobertura mensual, fin de mes (28/29/30/31), años bisiestos, cambio de año, zona horaria Chile, solapamientos por `effectiveAt`, frescura por tramo y `missingRanges`: [`packages/core/src/rpetc-coverage.test.ts`](../packages/core/src/rpetc-coverage.test.ts)
- Detección de formatos, RUT, rol `DEUDOR`, tipo documental, filtros parciales, layout no oficial, GZIP, límites de filas/tamaño/XLSX y `FILE_FORMAT_COMPATIBILITY_MATRIX`: [`packages/adapters/src/file-sniffer.test.ts`](../packages/adapters/src/file-sniffer.test.ts)
- Flujo end-to-end bajo PostgreSQL 17 `FORCE RLS` (`app_runtime`), descarte atómico, no-renovación por reimportación, separación RCV/RPETC/cartola y `GET /api/connections`: [`apps/server/test/m10-normie-ux.integration.test.ts`](../apps/server/test/m10-normie-ux.integration.test.ts)
