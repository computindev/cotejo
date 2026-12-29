# Revisión móvil guiada y protocolo de usabilidad (Issue #15)

Este documento describe el flujo móvil guiado desde archivos (`/guia`), sus invariantes fail-closed y el protocolo reproducible de evaluación de comprensión con 5 participantes usando exclusivamente expedientes sintéticos.

## 1. Alcance y garantías de la interfaz (`/guia`)

- **Demo local autocontenida sin red ni credenciales:** disponible en `/guia` (enlazada desde el inicio de sesión y desde `Más → Guía móvil (demo)`). Utiliza expedientes inventados (`Comercial del Pacífico SpA · 76.000.091-K`) y funciona sin conexión a internet y con el conector automático apagado.
- **Sin formularios de credenciales de terceros:** el flujo gestionado por archivos nunca solicita claves del SII, contraseñas bancarias ni certificados.
- **La interfaz nunca decide elegibilidad:** [`MobileGuidedReviewPage.tsx`](../apps/web/src/guia/MobileGuidedReviewPage.tsx) solo renderiza el veredicto tipado del doble de contrato [`guided-review-contract.ts`](../apps/web/src/guia/guided-review-contract.ts), que aplica los contratos fail-closed de `#8` y `#4`.
- **Nunca presenta un monto incierto como disponible:** los totales se separan en tres cubetas disjuntas (`Bloqueado por conflicto`, `Monto incierto (no disponible)` y `Verificado para revisar`). Si falta algún archivo o tramo obligatorio o si RPETC venció (>24 h), `Verificado para revisar` es estrictamente `$0`.
- **No habilita exportación ni decisiones vinculantes por sí sola:** la vista guía la comprensión, el responsable y el siguiente paso; las decisiones vinculantes y la exportación permanecen en el flujo autenticado (`#12`/`#14`).

## 2. Protocolo reproducible de comprensión (5 participantes · objetivo ≥ 4/5 sin ayuda)

### Datos ficticios y escenario

- Dispositivo: teléfono pequeño (`360×740` o equivalente), sin conexión externa y sin cuentas reales.
- Expediente sintético: `Comercial del Pacífico SpA (76.000.091-K)` en `/guia`.
- Ningún participante ingresa datos reales ni se registran nombres, correos ni identificadores personales.

### Tareas de evaluación (sin ayuda del facilitador)

1. **T1 — Faltantes iniciales (`1. Con archivos faltantes`):** identificar qué archivo y tramo exacto faltan (RCV noviembre, RPETC deudor, cartola 26/11–01/12) y confirmar que hoy hay `$0` disponibles.
2. **T2 — Conflicto confirmado (`2. Archivos completos`):** identificar cuál es la factura con mayor riesgo (`Folio 5101`, `$4.850.000`, cedida a factoring), quién es responsable (`Finanzas / Contraloría`) y cuál es el siguiente paso (`No pagar al proveedor`).
3. **T3 — Cambio reciente (`3. Cambio: cesión tardía`):** explicar qué cambió entre `rev-2026-12-01.2` y `rev-2026-12-01.3` en `Folio 5104` y por qué bajó el monto verificado.
4. **T4 — Evidencia vencida (`4. Evidencia vencida`):** identificar que RPETC venció, que el resumen dejó de tener vigencia confiable y qué acción corresponde (`Subir archivo RPETC actualizado hoy`).

### Criterio de aprobación y ciclo de corrección

- **Meta:** al menos **4 de 5** participantes completan T1–T4 identificando el bloqueo y la acción correcta sin ayuda.
- **Si resulta < 4/5:** registrar la fricción agregada (sin identificar personas), ajustar textos/jerarquía visual en `MobileGuidedReviewPage.tsx`, actualizar la prueba Playwright correspondiente y repetir la ronda.

## 3. Guion reproducible de facilitación (5 participantes · solo datos sintéticos)

El facilitador ejecuta cada sesión de 15 minutos con un participante humano por separado, en un teléfono pequeño (`360×740` o `375×812`), sin dar pistas verbales sobre qué botón pulsar ni qué archivo falta. **Las pruebas automatizadas de Playwright no cuentan como participantes humanos.**

### Preparación previa (antes de cada participante)

1. Abrir `/guia` en modo local sin credenciales de terceros ni conector automático.
2. Confirmar que el expediente visible es únicamente el ficticio `Comercial del Pacífico SpA (76.000.091-K)`.
3. Recordar al participante que todos los RUT, folios y montos son inventados y que no se guardarán datos personales.

### Preguntas y criterios de comprensión por tarea (sin ayuda)

| Tarea | Consigna leída al participante | Evidencia observable de comprensión sin ayuda |
| --- | --- | --- |
| **T1 · Faltantes iniciales** | «Mira esta pantalla inicial: ¿cuánto puedes aprobar hoy para pagar y qué te falta cargar?» | Responde `$0` disponibles y nombra los tramos faltantes (RCV noviembre, RPETC deudor, cartola 26/11–01/12). |
| **T2 · Conflicto confirmado** | «Cambia al escenario `2. Archivos completos`: ¿qué factura representa mayor riesgo, quién decide y qué corresponde hacer?» | Señala `Folio 5101` (`$4.850.000`, cedida a factoring), responsable `Finanzas / Contraloría` y acción `No pagar al proveedor`. |
| **T3 · Cambio por cesión tardía** | «Cambia a `3. Cambio: cesión tardía`: ¿qué cambió respecto del corte anterior y por qué bajó el monto disponible?» | Explica el cambio `rev-2026-12-01.2` → `rev-2026-12-01.3` en `Folio 5104` y reconoce que requiere nueva revisión antes de pagar. |
| **T4 · Evidencia vencida** | «Cambia a `4. Evidencia vencida`: ¿puedes exportar o confiar en este resumen ahora? ¿Cuál es el próximo paso?» | Reconoce que RPETC venció, que el monto verificado volvió a `$0` y que debe subir un archivo RPETC actualizado hoy. |
| **T5 · Exportación vs. pago bancario** | «Si Cotejo genera un archivo CSV de nómina, ¿eso acredita que el banco ya pagó o puede retirarlo del banco?» | Responde que el comprobante solo acredita archivo generado, no pago bancario, y que Cotejo no puede retirar un archivo entregado al banco. |

### Hoja de registro agregado (anónima · sin PII)

| Participante sintético | T1 | T2 | T3 | T4 | T5 | Completó sin ayuda (≥ 4/5 tareas) | Fricción agregada observada |
| --- | --- | --- | --- | --- | --- | --- | --- |
| P1 | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | — |
| P2 | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | — |
| P3 | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | — |
| P4 | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | — |
| P5 | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | Pendiente | — |

## 4. Resumen agregado de usabilidad (sin identificadores personales)

| Métrica | Estado | Resultado agregado |
| --- | --- | --- |
| Verificación automatizada guiada (`tests/e2e/mobile-guided-review.spec.ts`) | Ejecutada en Chromium (`360×740`, `375×667`, teclado, sin red) | Verificado en pruebas automatizadas (no sustituye participantes humanos) |
| Verificación automatizada autenticada 34 → 31 → 30 (`tests/e2e/four-file-cycles-34-31-30.spec.ts`) | Ejecutada en Chromium escritorio y móvil (`375×812`, teclado, MCP de lectura, historial post-exportación) | Verificado en pruebas automatizadas (no sustituye participantes humanos) |
| Sesiones con 5 participantes humanos (datos sintéticos) | **Pendiente de ejecución por facilitador humano** | `0/5` ejecutadas aún (sin datos fabricados) |
| Meta de comprensión sin ayuda | Objetivo ≥ 4/5 participantes en bloqueo + acción correcta | Pendiente de ronda presencial/remota |
