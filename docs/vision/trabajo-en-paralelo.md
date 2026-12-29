# Cómo trabajar en paralelo

[Plan y dependencias](https://github.com/computindev/cotejo/issues/2) · [Visión](./README.md) · [Acta de habilitación (`HOLD_CLOSED`)](../PILOT-READINESS-ACT.md) · [Invariantes](../../AGENTS.md) · [Proceso de contribución](../../CONTRIBUTING.md) · [Seguridad](../../SECURITY.md)

## Primeras contribuciones

Elige un issue, comprueba si tiene responsable o PR y registra el alcance de tu cambio. Abre una rama corta desde la base vigente y enlaza el issue en el PR. Una persona coordina cada área compartida. Para consumir un cambio aún sin integrar, usa un doble con versiones explícitas y verifica la integración cuando esté disponible.

| Frente inicial | Responsable de integrar | Salida que habilita otros trabajos |
| --- | --- | --- |
| [#3](https://github.com/computindev/cotejo/issues/3) | Perfiles de servidor y web | Inventario de módulos, rutas y capacidades por distribución. Coordina las entradas comunes. |
| [#4](https://github.com/computindev/cotejo/issues/4) | Contratos de salida | Campos mínimos por canal y pruebas con marcadores inventados. |
| [#5](https://github.com/computindev/cotejo/issues/5) | Autorización y persistencia | Contrato de permisos y revocación. Reserva la secuencia de migraciones nuevas. |
| [#6](https://github.com/computindev/cotejo/issues/6) | CI y distribución | Inventario de paquetes, procedencia y validación independiente. Coordina los cambios en workflows. |
| [#7](https://github.com/computindev/cotejo/issues/7) | Contrato RPETC | Operaciones por rol, tipos validados y simulador sin red. |
| [#8](https://github.com/computindev/cotejo/issues/8) | Motor y modelos | Tabla de decisión única en TypeScript y Zod con tiempo inyectado. |
| [#9](https://github.com/computindev/cotejo/issues/9) | Importación | Casos de cobertura mensual y contrato de evidencia ([FILE-COVERAGE-COMPATIBILITY.md](../FILE-COVERAGE-COMPATIBILITY.md), integrado sobre el [PR #1](https://github.com/computindev/cotejo/pull/1) ya fusionado). Todos los formatos siguen en `uncorroborated_disabled` para piloto real. |

## Contrato de entrega

1. Especifica el estado de entrada, la salida observable y un caso en que la operación debe detenerse. Si el dato es incierto, conserva ese estado. Anota versiones y dependencias verificadas.
2. Limita el entorno y contexto de cada colaborador o agente a fuentes públicas, una rama y datos inventados. No copies conversaciones, volcados de proveedores, capturas identificables ni referencias privadas en código, PR, commits, pruebas o registros de CI.
3. Un PR de colaboración no requiere credenciales externas ni acceso a infraestructura real. Separa pruebas y publicación. Para cambios que afectan autorización, secretos, CI, firma o distribución, pide revisión humana independiente y registra el resultado antes de integrar.
4. Ejecuta la verificación de [CONTRIBUTING.md](../../CONTRIBUTING.md). Informa qué pasó, qué quedó pendiente y cómo revertir o pausar el cambio. Una prueba con un doble no homologa un proveedor real.
5. Tras integrar, comprueba que las personas que dependen del contrato puedan reproducir el resultado con la versión publicada. Cerrar una evaluación negativa conserva la capacidad deshabilitada.

## Distintos puntos de salida

El flujo por archivos requiere reproducir el ciclo local sintético ([FOUR-SYNTHETIC-FILE-CYCLES.md](../FOUR-SYNTHETIC-FILE-CYCLES.md)) y el rechazo de una revisión vencida; la habilitación de piloto real permanece cerrada en **`HOLD_CLOSED`** ([PILOT-READINESS-ACT.md](../PILOT-READINESS-ACT.md)). La automatización RPETC (`pendiente`, [RPETC-HOMOLOGATION-GATE.md](../RPETC-HOMOLOGATION-GATE.md)) y la sincronización opcional (`limited-sync` solo estado local, [DISTRIBUTION-PROFILES.md](../DISTRIBUTION-PROFILES.md)) se habilitan por separado, y la firma bancaria permanece siempre fuera de Cotejo. Ninguna contribución necesita usar credenciales de clientes. No publiques información sensible en issues, PR ni comentarios. Consulta [SECURITY.md](../../SECURITY.md) y, si el canal privado no está disponible, espera a que se habilite antes de enviar detalles.
