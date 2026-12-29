# Reproducción de cuatro ciclos por archivos sin conexión automática (Issue #20)

Este documento describe el conjunto sintético autocontenido, el procedimiento reproducible **sin credenciales, sin modelo LLM y sin proveedores externos** y las pruebas automatizadas que validan los cuatro ciclos completos por archivos en la edición autónoma de Cotejo.

---

## 1. Conjunto sintético autocontenido (`docs/vectors/four-file-cycles-v1/`)

Todos los archivos contienen exclusivamente datos ficticios (`Taller del Lago Sintetico SpA · RUT 77410001-6`, proveedor sintético `76555444-6`, factoring sintético `96888777-7`, todos válidos bajo Módulo 11) e integridad verificada en [`manifest.synthetic.json`](./vectors/four-file-cycles-v1/manifest.synthetic.json):

| Archivo | Fuente | Rol en los 4 ciclos | SHA-256 |
| --- | --- | --- | --- |
| [`cycle1-rcv-34-invoices.synthetic.csv`](./vectors/four-file-cycles-v1/cycle1-rcv-34-invoices.synthetic.csv) | `sii_rcv` | 34 facturas DTE 33 con montos distintos por `$22.320.000` (30 por `$17.150.000` + Folio `8041` por `$1.250.000` + 3 en revisión por `$3.920.000`: `8101` cedida, `8102` duplicada, `8103` pendiente) | `a9c398db5572801e05b075a20978d03abcbb4af30861915a37c77ae688e61b99` |
| [`cycle1-rpetc-initial.synthetic.txt`](./vectors/four-file-cycles-v1/cycle1-rpetc-initial.synthetic.txt) | `sii_rpetc` | Corte inicial `DEUDOR` (`01/12/2026`–`28/12/2026`) con solo Folio `8101` cedido (`$2.400.000`); deja 31 limpias por `$18.400.000` | `430ae6d5d9ff873f7a655fd6b4ecef3da342a21d7fc25d66ab13c2876c6bbe6c` |
| [`cycle1-bank-complete.synthetic.csv`](./vectors/four-file-cycles-v1/cycle1-bank-complete.synthetic.csv) | `bank_feed` | Cartola bancaria completa sin advertencias de lectura | `300725d4dac771abaf3870b9e2eda6f8e3aa4e516b4f324f818a4a1f483e0314` |
| [`cycle2-bank-incomplete.synthetic.csv`](./vectors/four-file-cycles-v1/cycle2-bank-incomplete.synthetic.csv) | `bank_feed` | Cartola incompleta con fila corrupta; degradada automáticamente a `partial` (`BANK_STATEMENT_PARTIAL`) | `438f97b5c4abae0e75947e8bed3b4b27bb9c018268178ede23cfde10a7aea3b9` |
| [`cycle2-rpetc-missing-period.synthetic.txt`](./vectors/four-file-cycles-v1/cycle2-rpetc-missing-period.synthetic.txt) | `sii_rpetc` | Consulta `DEUDOR` con período incompleto (`01/12/2026`–`22/12/2026`), sin cubrir la emisión del `24/12/2026` (`RPETC_PERIOD_NOT_COVERED`) | `1d7301140961b8bf90a87e098a88bd22b7dbfe90c2957de0bedc4a1c0e775784` |
| [`cycle3-rpetc-late-cession-8041.synthetic.txt`](./vectors/four-file-cycles-v1/cycle3-rpetc-late-cession-8041.synthetic.txt) | `sii_rpetc` | Corte posterior a la aprobación (11:07) que incorpora la cesión tardía de Folio `8041` (`$1.250.000`) | `21174e1e009e45904cb230d4af4d69c022e5d00bbef66fd11d80d32a6eb1f70e` |
| [`cycle4-bank-corrected-complete.synthetic.csv`](./vectors/four-file-cycles-v1/cycle4-bank-corrected-complete.synthetic.csv) | `bank_feed` | Cartola completa corregida que restablece cobertura bancaria íntegra para el ciclo 4 | `af51dc43a7daedd2851b179c705abcf2e88075957c167510e8a2414406695560` |

---

## 2. Resultados esperados, causas, procedencia y vencimientos de los 4 ciclos

| Ciclo | Escenario | Totales esperados | Exportación | Causas / bloqueos verificados | Vigencia y procedencia |
| --- | --- | --- | --- | --- | --- |
| **Ciclo 1** | Nómina inicial (09:00) | **34 docs / `$22.320.000`** · **31 aprobados / `$18.400.000`** · 3 en revisión (`$3.920.000`) | **Habilitada** (`31` filas) | `ALL_MANDATORY_FILE_SOURCES_COMPLETE_AND_FRESH` | `sii_rcv`, `sii_rpetc` y `bank_feed` `complete` con `snapshotId`, SHA-256, `downloadedAt` y `validUntil = downloadedAt + 24h` visibles en Semáforo y `/api/connections`. |
| **Ciclo 2** | Bloqueos por cartola incompleta, período faltante y reimportación vencida (09:30 / +26h) | **34 docs** · **0 listos (`$0`)** | **Bloqueada (`409`, 0 bytes CSV)** | `BANK_STATEMENT_PARTIAL`, `RPETC_PERIOD_NOT_COVERED`, `RPETC_REIMPORTED_PAYLOAD` / `RPETC_SNAPSHOT_STALE` | Reimportar bytes vencidos conserva el `downloadedAt` original y **jamás renueva `validUntil`**. El resultado solo cambia al corregir el expediente. |
| **Ciclo 3** | Cesión posterior a la aprobación (11:07 · Folio `8041` por `$1.250.000`) | **34 docs** · versión obsoleta de 31 bloqueada · propuesta nueva de **30 docs por `$17.150.000`** | **Bloqueada (`409`, 0 bytes CSV)** tanto para los 31 obsoletos como para los 30 sin aprobación nueva | `LATE_CESSION_DETECTED` (Folio `8041` pasa a `rojo/cedida` y su aprobación previa queda `superseded_by_recheck` sin borrarse), `BATCH_REVISION_REQUIRES_NEW_APPROVAL` | `proposedBatchRevisionId !== rev31`; exige confirmación humana explícita antes de exportar. |
| **Ciclo 4** | Revisión corregida con aprobación nueva (11:15) | **34 docs** · **30 aprobados / `$17.150.000`** (Folio `8041` excluido) | **Permitida (`200 text/csv`, 30 filas, `$17.150.000`)** | `CORRECTED_BATCH_REVISION_EXPLICITLY_APPROVED` | Comprobante `export_file_generated` con `isBankConfirmation: false` (`not_confirmed_by_bank`). La prueba **no instruye pagos bancarios**. |

---

## 3. Paridad entre servidor, web y herramientas de lectura + idempotencia

1. **Paridad entre superficies en cada corte:** `GET /api/semaforo` (modelo de lectura de la interfaz web), `GET /api/digest/summary`, `POST /api/payment-batches/preview` y las herramientas MCP de solo lectura (`get_semaforo`, `check_cession`) reportan exactamente los mismos `entityRevisionId`, `readyBatchRevisionId`, conteos y totales CLP en los 4 ciclos.
2. **Idempotencia ante repetición sin conexión:**
   - Repetir la ejecución offline (`runFourSyntheticFileCyclesOffline`) produce un JSON **idéntico byte a byte** (`JSON.stringify(run1) === JSON.stringify(run2)`).
   - Repetir la importación de RCV/RPETC/cartola y la exportación con la misma `idempotencyKey` en PostgreSQL 17 (`FORCE RLS` bajo `app_runtime`) mantiene exactamente **34 obligaciones** y **1 único lote** (cero eventos de negocio duplicados y cero instrucciones de pago duplicadas).

---

## 4. Procedimiento de reproducción en una instalación nueva (sin conexión ni credenciales)

### A. Verificación determinista 100% offline (sin PostgreSQL, sin credenciales, sin modelo)

```bash
pnpm --filter @cotejo/adapters test src/cycles/four-file-cycles.test.ts
```

Verifica las huellas SHA-256 de los 7 archivos en `docs/vectors/four-file-cycles-v1/`, ejecuta los 4 ciclos con los parsers y motores reales (`@cotejo/adapters` + `@cotejo/core`) y comprueba reproducibilidad byte a byte.

### B. Verificación integral con servidor HTTP, modelo web, MCP y PostgreSQL 17 `FORCE RLS`

```bash
pnpm db:migrate
pnpm --filter @cotejo/server exec vitest run test/four-file-cycles-e2e.integration.test.ts test/source-freshness-and-path-parity-e2e.integration.test.ts
```

Ejecuta los 4 ciclos completos y la matriz de paridad por fuente y vía (`/api/uploads/commit` vs `/api/ingest/*`, política de vigencia `SOURCE_FRESHNESS_POLICIES`, reimportación de vencidos sin renovación en `sii_rpetc`/`sii_rcv`/`bank_feed`, límite horario `America/Santiago` y bloqueo fail-closed con 0 bytes CSV) contra PostgreSQL 17 bajo `app_runtime` (`rolsuper = false`, `rolbypassrls = false`), sin conectores automáticos activos (`sii: coming_soon`, `banco_chile: coming_soon`, `files: available`).

### C. Verificación offline de fuente única de formatos y vigencia por fuente

```bash
pnpm --filter @cotejo/core test src/source-freshness.test.ts
pnpm verify:drills --offline   # ejecuta scripts/verify-file-format-matrix.mjs sobre dist-server/
```

Comprueba byte a byte que `docs/FILE-COVERAGE-COMPATIBILITY.md` coincide con el catálogo ejecutable `FILE_FORMAT_COMPATIBILITY_MATRIX` y que ningún formato no corroborado queda habilitado para piloto (`uncorroborated_disabled` / `rejected_atomically`).
