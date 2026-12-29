# Recuperación de tareas asíncronas RPETC (Issue #11)

Este documento describe la máquina de estados local, el almacenamiento de puntos de recuperación y las reglas fail-closed del adaptador asíncrono RPETC implementadas en [`packages/adapters/src/rpetc/recovery.ts`](../packages/adapters/src/rpetc/recovery.ts).

## Principios y alcance

- **Solo puertos simulados, cero red real:** `recovery.ts` envuelve el simulador determinista sin red de `#7` (`RpetcDebtorSimulator`) y exige un reloj inyectable (`clock: () => Date`). No importa módulos de red ni invoca `Date.now()` / `new Date()`.
- **Una caída no repite creaciones inciertas:** antes de invocar la creación se persisten la reserva única (`reserved`) y la transición previa al transporte (`create_in_flight`). Cualquier caída o pérdida de respuesta durante la creación pasa a `ambiguous_create` (`taskMayExist = true`) y bloquea la creación automática de una segunda tarea.
- **Separación estricta de cuatro etapas:**
  1. **Solicitud:** `reserveNewRefresh` + `dispatchCreateTask` (distingue actualización nueva por `cycleId` de reanudación `resume`).
  2. **Consulta de estado:** `pollTaskStatus` por `idTarea` bajo el actor original. `CREADA` (`queued`) y `EN_PROCESO` (`processing`) permanecen pendientes incluso cuando la respuesta indica `OK`. Solo avanza a descarga/vacío ante `TERMINADO`, `OK` y metadatos coherentes (`taskId`, `debtorRut`, `environment`, `taskCreatedAt`, `reportCutoffAt <= now`).
  3. **Descarga:** `downloadTaskReport` usa un token de descarga estrictamente efímero en memoria y verifica esquema v1, metadatos y `payloadSha256`.
  4. **Aceptación de evidencia:** `acceptTaskEvidence` revalida permisos vigentes, coherencia del digest y proyección fail-closed (`projectRpetcDownloadToCoverage`).

## Reserva única por intención

La clave determinista `intentKey` (SHA-256) y su `idempotencyKey` se calculan sobre la tupla canónica:

`(actorRut, debtorRut, authorizationGrantId, environment, periodFrom, periodTo, formatVersion, cycleId)`

- `reserveNewRefresh` rechaza con `INTENT_ALREADY_EXISTS` si la tupla ya fue reservada (evita confundir actualización nueva con reanudación).
- El almacenamiento local (`createInMemoryRpetcRecoveryStore` y `createFileRpetcRecoveryStore` con escritura atómica + `fsync` + `rename`) aplica **lease exclusivo por trabajador** y **CAS por revisión**, evitando que dos trabajadores concurrentes creen dos tareas para la misma intención.

## Reglas de seguridad y recuperación

- **Cero tokens persistidos:** `RpetcRecoveryCheckpointSchema` es `.strict()` y `assertCheckpointHasNoSecrets` bloquea cualquier clave sensible (`token`, `secret`, `cookie`, `bearer`, etc.). Tras un reinicio en `ready_to_download`, el proceso reobtiene el token efímero en memoria reconsultando estado por el mismo `idTarea` sin crear una tarea nueva.
- **Conciliación de respuesta perdida (`ambiguous_create`):**
  - Nunca reintenta `createDebtorReport` automáticamente.
  - Solo concilia mediante una referencia inequívoca explícita o mediante `listDebtorTasks` con un **permiso adicional explícito** (`scope: 'rpetc:debtor:report:list'`, separado de los scopes v1 de creación/estado/descarga) y coincidencia única (`matches.length === 1`).
  - Sin permiso adicional o con `0` o `> 1` candidatos, se detiene de forma explicable sin repetir la creación.
- **HTTP 404 (`task_not_found`) nunca equivale a ausencia de cesiones:** pasa a `halted_task_not_found` con cobertura `missing` y bloqueo de aceptación.
- **Límites acotados y cancelación:** backoff exponencial acotado (`initialDelayMs`, `maxDelayMs`, `maxTotalWaitMs`), respeto de `429` (`Retry-After`), límite de sondeos (`maxPolls`) y cancelación explícita (`cancelIntent`).
- **Explicabilidad sin conexión:** `explainIntentState(checkpoint, evaluatedAt)` produce un diagnóstico determinista de cada intervalo únicamente a partir del estado local persistido.
