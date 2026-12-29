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

## 3. Resumen agregado de usabilidad (sin identificadores personales)

| Métrica | Estado | Resultado agregado |
| --- | --- | --- |
| Verificación automatizada en navegador (`tests/e2e/mobile-guided-review.spec.ts`) | Ejecutada en Chromium (`360×740`, `375×667`, teclado, sin red) | Verificado en pruebas automatizadas |
| Sesiones con 5 participantes humanos (datos sintéticos) | **Pendiente de ejecución por el equipo mantenedor** | `0/5` ejecutadas aún (sin datos fabricados) |
| Meta de comprensión sin ayuda | Objetivo ≥ 4/5 en bloqueo + acción correcta | Pendiente de ronda presencial/remota |
