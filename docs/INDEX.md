# Índice de documentación de Cotejo

> **Estado vigente:** demo local autónoma con **datos sintéticos** (`self-hosted`). La habilitación para piloto real (`0.1.0-pilot-rc1`) permanece cerrada en **`HOLD_CLOSED`** (`MISSING_INDEPENDENT_BOUNDARY_REVIEW`, `0/6` revisiones humanas independientes firmadas; véase [PILOT-READINESS-ACT.md](PILOT-READINESS-ACT.md)). Todos los formatos de archivo SII y bancarios figuran en **`uncorroborated_disabled`** para piloto ([FILE-COVERAGE-COMPATIBILITY.md](FILE-COVERAGE-COMPATIBILITY.md)), la consulta RPETC automática sigue **`pendiente` / `fixture_only`** ([RPETC-HOMOLOGATION-GATE.md](RPETC-HOMOLOGATION-GATE.md)), `limited-sync` solo expone estado local sin transporte ([DISTRIBUTION-PROFILES.md](DISTRIBUTION-PROFILES.md)) y **la firma bancaria permanece siempre fuera de Cotejo**.

Mapa completo de la arquitectura, seguridad, controles, operación autónoma y contratos abiertos de Cotejo OSS.

## Estado por capacidad (trazable a decisiones vigentes)

| Capacidad | Estado actual | Prueba / verificador ejecutable | Límite / frontera | Enlace estable |
| --- | --- | --- | --- | --- |
| **Flujo autónomo local por archivos (`self-hosted`)** y bóveda local opcional | **Demo local sintética** (formatos de piloto `uncorroborated_disabled`) | `pnpm --filter @cotejo/adapters test src/cycles/four-file-cycles.test.ts` · `pnpm test:db && pnpm test:e2e` | Datos sintéticos; `sii_rpetc` exige `downloadedAt` atestiguado (máx. 24h, sin renovación por reimportación), mientras `sii_rcv` y `bank_feed` registran fecha de carga del servidor; requiere corroboración privada para piloto real | [FILE-COVERAGE-COMPATIBILITY.md](FILE-COVERAGE-COMPATIBILITY.md) · [FOUR-SYNTHETIC-FILE-CYCLES.md](FOUR-SYNTHETIC-FILE-CYCLES.md) |
| **Compuerta de habilitación de piloto (`0.1.0-pilot-rc1`)** | **Cerrada (`HOLD_CLOSED`)** | `pnpm verify:autonomous-exit` | Bloqueada por `MISSING_INDEPENDENT_BOUNDARY_REVIEW` (`0/6` revisiones humanas independientes); piloto real cerrado | [PILOT-READINESS-ACT.md](PILOT-READINESS-ACT.md) |
| **Artefacto aislado de estado (`limited-sync`)** | **Solo estado local** (sin transporte ni sincronización) | `pnpm build:limited-sync && pnpm verify:profiles` | Solo `GET /`, `GET /api/health` y `preflight.cjs`; excluye bóveda, archivos, sesiones, MCP y envío remoto | [DISTRIBUTION-PROFILES.md](DISTRIBUTION-PROFILES.md) |
| **Consulta RPETC automática y adaptadores pull (`SiiPullAdapter`, `BancoChileProvider`)** | **Cerrada / `pendiente`** (`automaticChannelEnabled: false`, `fixture_only`) | `pnpm verify:rpetc-homologation` · `pnpm verify:catalog` | Simulador sin red y adaptadores `fixture_only`; `UNK-RPETC-01..05` abiertas, sin homologación ni autorización real del titular | [RPETC-HOMOLOGATION-GATE.md](RPETC-HOMOLOGATION-GATE.md) · [CAPABILITY-CATALOG.md](CAPABILITY-CATALOG.md) |
| **Revisión móvil guiada (`/guia`)** | **Demo local sintética** (`0/5` sesiones humanas ejecutadas) | `pnpm test:browser -- tests/e2e/mobile-guided-review.spec.ts` | Expediente ficticio autocontenido; solo lectura/guía, sin credenciales de terceros ni aprobaciones/exportaciones vinculantes | [MOBILE-GUIDED-REVIEW-USABILITY.md](MOBILE-GUIDED-REVIEW-USABILITY.md) |
| **Comprobante verificable (`cotejo.review_receipt.v1`) vs Paquete histórico (`cotejo.audit_bundle.v1`)** | **Verificación local sintética** (Ed25519 offline + vigencia separada) | `pnpm cli verify-receipt docs/vectors/review-receipt-v1/valid-receipt.synthetic.json --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json --as-of 2026-12-28T15:00:00.000Z` | El comprobante Ed25519 verifica sin archivos crudos ni secreto HMAC (`currency=unknown` offline, `mayAuthorizePayment: false`); `cotejo.audit_bundle.v1` es el paquete interno histórico con secreto HMAC compartido | [VERIFIABLE-REVIEW-RECEIPT.md](VERIFIABLE-REVIEW-RECEIPT.md) |
| **Protocolo abierto de sincronización (`cotejo.open_sync.v1`)** | **Simulado / solo fixtures** (sin nube en vivo) | `pnpm --filter @cotejo/adapters test src/open-sync/open-sync.test.ts` | Vectores sintéticos y receptor simulado sin red; no autoriza servicio alojado ni aprueba pagos remotamente | [OPEN-SYNC-PROTOCOL.md](OPEN-SYNC-PROTOCOL.md) |
| **Firma bancaria y movimiento de dinero** | **Fuera de Cotejo** | `pnpm test:tla` · `pnpm test` | Cotejo exporta CSV fail-closed (`isBankConfirmation: false`); la firma y ejecución bancaria permanecen fuera de Cotejo | [DISTRIBUTION-PROFILES.md](DISTRIBUTION-PROFILES.md) · [vision/README.md](vision/README.md) |

## Fundamentos y visión

- [Principios AX-First](AX-FIRST-PRINCIPLES.md) — diseño determinístico, MCP de solo lectura + borradores y guardrails.
- [Especificación BDD](BDD-SPEC.md) — escenarios normativos de los controles y flujos operativos.
- [Visión 2027–2029](vision/README.md) · [Seguridad](vision/seguridad.md) · [API RPETC del SII](vision/sii-rpetc.md) · [Trabajo en paralelo](vision/trabajo-en-paralelo.md) — documentos de horizonte y diseño trazados a las decisiones vigentes.

## Seguridad, distribución, permisos y privacidad

- [Perfiles de distribución (`self-hosted` vs `limited-sync`)](DISTRIBUTION-PROFILES.md) — separación de artefactos (`self-hosted` con bóveda local opcional vs `limited-sync` solo estado local sin transporte) y exclusión de custodia de terceros (#3).
- [Contratos de salida y privacidad](PRIVACY-OUTPUT-CONTRACTS.md) — listas positivas por canal y pruebas canario transversales (#4).
- [Permisos acotados por entidad, RUT, finalidad y plazo](SCOPED-PERMISSIONS.md) — 10 dimensiones, revalidación en 5 puntos y FORCE RLS (#5).
- [Procedencia OSS, SBOM y verificación independiente](OSS-PROVENANCE.md) — lista positiva de artefactos, CycloneDX, Ed25519 y revocación (#6).
- [Seguridad del firmante y conector local](LOCAL-CONNECTOR-SECURITY.md) — catálogo cerrado, separación de 3 dominios de claves y egreso restringido (#10).
- [Protocolo abierto de sincronización y retiro de dispositivos](OPEN-SYNC-PROTOCOL.md) — contrato `cotejo.open_sync.v1` y vectores sintéticos en receptor simulado sin red (#19).

## Flujo de nómina verificada, cobertura y conciliación

- [Reglas de nómina verificada por clase de obligación](VERIFIED-BATCH.md) — política versionada y verificación formal `verified_batch.tla.ts` (#8).
- [Matriz de compatibilidad y cobertura mensual de archivos SII](FILE-COVERAGE-COMPATIBILITY.md) — formatos soportados, rechazo de filtros parciales, `downloadedAt` obligatorio en RPETC (vs fecha de carga del servidor en RCV/cartola) y estado `uncorroborated_disabled` para piloto (#9).
- [Vinculación de visto bueno a versión exacta, cuenta y beneficiario](APPROVAL-VERSION-BINDING.md) — confirmación reforzada (step-up) y validación de revisión (#12).
- [Revalidación completa antes de exportar y comprobantes de lote](FULL-BATCH-EXPORT-REVALIDATION.md) — propuestas de reemplazo y conciliación post-exportación (`isBankConfirmation: false`; firma bancaria fuera de Cotejo) (#14).
- [Revisión móvil guiada desde archivos](MOBILE-GUIDED-REVIEW-USABILITY.md) — demo sintética local `/guia` y protocolo de evaluación con participantes (`0/5` sesiones humanas ejecutadas) (#15).
- [Cuatro ciclos sintéticos reproducibles por archivos](FOUR-SYNTHETIC-FILE-CYCLES.md) — ensayo offline y E2E de los 4 cortes con datos sintéticos (#20).
- [Conciliación de nóminas exportadas con cartola bancaria](BATCH-BANK-RECONCILIATION.md) — expediente inmutable de 5 estados y bloqueo de repeticiones inciertas (#21).
- [Aislamiento multiempresa y resumen móvil por RUT](MULTICOMPANY-RUT-ISOLATION.md) — bandeja separada por estudio/RUT, plantillas sin datos y revocación inmediata (#22).

## Contrato RPETC y homologación

- [Contrato oficial RPETC v1 y simulador sin red](RPETC-CONTRACT.md) — acceso como deudor, 5 fechas y modo manual por defecto (`automaticChannelEnabled: false`) (#7).
- [Recuperación de tareas asíncronas RPETC](RPETC-ASYNC-RECOVERY.md) — reserva duradera por 8-tupla y reconciliación sin duplicar solicitudes (#11).
- [Paridad de evidencia entre portal y RPETC](RPETC-EVIDENCE-PARITY.md) — motor único `@cotejo/core` sin fabricar cobertura (#13).
- [Compuerta de homologación RPETC](RPETC-HOMOLOGATION-GATE.md) — observación en paralelo, pausa, retorno a archivos y matriz de celdas API en estado `pendiente` (#18).

## Continuidad, agentes, portabilidad y plataforma abierta

- [Runbook de recuperación ante incidentes](INCIDENT-RECOVERY-RUNBOOK.md) y [Acta de preparación para piloto](PILOT-READINESS-ACT.md) — ciclo autónomo offline y decisión vigente `HOLD_CLOSED` (#16).
- [Investigaciones reanudables con memoria mínima](RESUMABLE-INVESTIGATIONS.md) — separación determinística y adaptador opcional Pi Durable (#23).
- [Evaluación aislada de Pi Roam](PI-ROAM-EVALUATION.md) — acta de decisión (`postpone`, `PI_ROAM_INTEGRATION_ENABLED = false`) y límites de aislamiento (#24).
- [Comprobante portable y verificable de revisión](VERIFIABLE-REVIEW-RECEIPT.md) — comprobante Ed25519 offline (`cotejo.review_receipt.v1`) con consulta de vigencia separada, distinto del paquete histórico interno HMAC (`cotejo.audit_bundle.v1`) (#25).
- [Restauración portable y salida entre instalaciones](PORTABLE-RESTORE-AND-EXIT.md) — exportación por entidad, matriz de rechazo y ensayo de 2 instalaciones (#26).
- [Catálogo abierto de capacidades](CAPABILITY-CATALOG.md) — consulta 100% offline sin cuenta ni credenciales (#27).
- [SDK abierto para ERP y plantillas tipadas](ERP-SDK-TYPED-TEMPLATES.md) — conformidad de dos integradores y ejemplo de caja a 7 días (#28).
- [Revisión de ingresos omitidos y proyección de caja a 13 semanas](OMITTED-REVENUE-13W-CASHFLOW.md) — separación de observado vs proyectado sin movimiento de dinero (#29).
