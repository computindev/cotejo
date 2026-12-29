# Unificación de Evidencia Portal vs API RPETC y Matriz de Paridad

- **Esquema:** `cotejo.rpetc_evidence_parity.v1`
- **Implementación:** `packages/adapters/src/rpetc/evidence-parity.ts`
- **Pruebas reproducibles (datos sintéticos):** `packages/adapters/src/rpetc/evidence-parity.test.ts`
- **Motor único de decisión:** `evaluateCessionControl` + `resolveRpetcCoverage` (`@cotejo/core`)

Este módulo garantiza que un mismo hecho confirmado del Registro Público Electrónico de Transferencia de Créditos (RPETC) del SII produzca exactamente el mismo veredicto (`result`, `reasonCode`, `cleanValidUntil` e invalidación de decisiones previas) tanto por carga de archivo del portal como por descarga desde la API RPETC, **sin fabricar cobertura** y manteniendo la vía automática detenida ante cualquier divergencia material.

---

## 1. Validación previa de metadatos, límites y clasificaciones

Antes de normalizar filas (`validateAndNormalizeRpetcDownload`), cada descarga se valida contra límites estrictos y se clasifica explícitamente en seis categorías disjuntas:

| Clasificación | `coverageStatus` | Cuándo ocurre |
| --- | --- | --- |
| `complete_with_records` | `complete` | Metadatos íntegros, sin filtros, rol `DEUDOR`, formato corroborado, corte/descarga válidos y filas válidas. |
| `attested_empty` | `complete` | Ausencia acreditada: cabecera oficial `DATOS_CONSULTA` + encabezado con 0 filas, o respuesta API confirmada vacía (`attestedEmpty: true`) con intervalo y corte válidos. |
| `empty_unverified` | `partial` | 0 bytes o texto vacío sin constancia oficial de ausencia. **Nunca se promueve a `complete`.** |
| `incomplete` | `partial` (o `failed` ante mezcla entre empresas) | Compresión (`gzip`/`zip`/`bzip2`/`zstd` o bandera `compressed`), exceso de bytes/líneas/registros, truncamiento (`declaredByteLength`, `declaredLineCount`, `declaredRecordCount`, `declaredSha256`, columnas faltantes, JSON/XML truncado), ausencia de `DATOS_CONSULTA`/período/corte (cobertura inferida prohibida) o inversión temporal. |
| `filtered` | `partial` | Rol distinto de `DEUDOR` (`CEDENTE`, `CESIONARIO`) o filtros opcionales (`CEDENTE`, `CESIONARIO`, `FOLIO`, `TIPO_DTE`). En rol `DEUDOR` conserva cesiones positivas como evidencia bloqueante, pero **nunca acredita ausencia de otras**. |
| `unapproved_format` | `partial` | Formato no soportado, formato candidato aún no corroborado bajo `DEFAULT_RPETC_FORMAT_POLICY`, página HTML o discrepancia entre extensión declarada y bytes reales. |

**Vigencia sin renovación por reimportación:** `validUntil` se ancla en `min(declaredValidUntil, reportCutoffAt + 24h, downloadedAt + 24h)`. Volver a importar los mismos bytes con un `ingestedAt` posterior jamás extiende la vigencia.

---

## 2. Expediente local por tramo, mezcla entre empresas y superposición contradictoria

`createLocalRpetcDossier` y `appendSegmentToDossier` registran por cada tramo su procedencia (`channel`, `format`, `sourceRef`, `taskId`, `environment`, `actorRut`, `payloadSha256`), intervalo (`periodFrom`..`periodTo`), días efectivos cubiertos (`rpetcCoveredDays`), `reportCutoffAt`, `downloadedAt`, `ingestedAt` y `validUntil`:

- **Rechazo de mezcla entre empresas (`CROSS_ENTITY_MIX_REJECTED`):** bloquea tanto metadatos de otra entidad/RUT como filas con `DEUDOR` ajeno ocultas dentro de un archivo aparentemente válido.
- **Rechazo de superposición contradictoria (`CONTRADICTORY_OVERLAP_REJECTED`):** detecta desacuerdos en días efectivamente superpuestos al mismo corte (cesión presente vs vacío o campos materiales distintos) y la desaparición silenciosa de una cesión confirmada en un corte posterior completo. Mueve `automationState` a `observation`.
- **Ingreso tardío legítimo:** un corte posterior (`T2 > T1`) que incorpora una cesión no presente en `T1` sí se acepta en el expediente (`lateArrivalDetected: true`) para forzar revisión humana sin sobrescribir la decisión anterior.

---

## 3. Motor único y conservación de decisiones anteriores

`evaluateDossierWithSingleEngine` proyecta los tramos locales a `SourceSnapshot[]` y `CessionEvidence[]` y delega 100% de la evaluación al motor único `evaluateCessionControl` de `@cotejo/core`:

- Un veredicto `clean` exige snapshots visibles, `complete` y no vencidos de `sii_rpetc` cubriendo cada día desde la emisión hasta el corte más reciente.
- Una cesión tardía tras una aprobación previa `approve_for_payment` devuelve `result: 'exception'`, `reasonCode: 'LATE_CESSION_DETECTED'`, enumera la aprobación afectada en `invalidatedPriorDecisionIds` y **conserva intacta** la decisión anterior en `preservedPriorDecisions`.

---

## 4. Matriz de paridad portal/API y compuerta de observación

`runRpetcParityMatrix` contrasta la línea base `portal_txt` contra los formatos candidatos (`api_txt`, `api_json`, `api_xml`) sobre escenarios sintéticos deterministas (`buildClosingEvidenceParityScenarios`):

| Escenario sintético | Condición verificada | Veredicto esperado (idéntico en portal y API) |
| --- | --- | --- |
| `split_month_coverage` | Mes partido (`2026-10` + `2026-11`) cubriendo emisión hasta corte sin huecos | `clean` (`NO_CESSION_WITH_COMPLETE_SNAPSHOT`) e idéntico `cleanValidUntil` |
| `distinct_inscription_and_cession_date` | `dteIssuedOn < cessionExecutedAt < inscribedAt <= reportCutoffAt` | `exception` (`CESSION_DETECTED`), ambas fechas preservadas sin mezcla |
| `truncation_detected` | Truncamiento de bytes/estructura en descarga | `incomplete` -> `missing_evidence` (`RPETC_SNAPSHOT_INCOMPLETE`), nunca `clean` |
| `attested_empty_result` | Ausencia acreditada en período completo y vigente | `attested_empty` -> `clean` (`NO_CESSION_WITH_COMPLETE_SNAPSHOT`) |
| `late_arrival_after_approval` | Cesión llega en `T2` tras corte limpio y aprobación en `T1` | `exception` (`LATE_CESSION_DETECTED`), invalida y conserva decisión previa |

- **Habilitación selectiva:** `derivedFormatPolicy` habilita únicamente los formatos candidatos con **cero divergencias materiales** en toda la matriz.
- **Compuerta de observación:** cualquier divergencia material (por ejemplo, omisión de fecha de inscripción, pérdida de fila o cambio de cesionario) deshabilita el formato afectado y fija `automaticChannelStatus: 'observation'` (`automationBlocked: true`).
- Incluso con cero divergencias sintéticas, `automaticChannelStatus` permanece en `manual_only_pending_live_verification` mientras `RPETC_CONTRACT_MANIFEST.automaticChannelEnabled === false` (#7/#18).
