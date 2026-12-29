# Índice de documentación de Cotejo

Mapa completo de la arquitectura, seguridad, controles, operación autónoma y contratos abiertos de Cotejo OSS.

## Fundamentos y visión

- [Principios AX-First](AX-FIRST-PRINCIPLES.md) — diseño determinístico, MCP de solo lectura + borradores y guardrails.
- [Especificación BDD](BDD-SPEC.md) — escenarios normativos de los controles y flujos operativos.
- [Visión 2027–2029](vision/README.md) · [Seguridad](vision/seguridad.md) · [API RPETC del SII](vision/sii-rpetc.md) · [Trabajo en paralelo](vision/trabajo-en-paralelo.md).

## Seguridad, distribución, permisos y privacidad

- [Perfiles de distribución (`self-hosted` vs `limited-sync`)](DISTRIBUTION-PROFILES.md) — separación de artefactos y exclusión de custodia de terceros (#3).
- [Contratos de salida y privacidad](PRIVACY-OUTPUT-CONTRACTS.md) — listas positivas por canal y pruebas canario transversales (#4).
- [Permisos acotados por entidad, RUT, finalidad y plazo](SCOPED-PERMISSIONS.md) — 10 dimensiones, revalidación en 5 puntos y FORCE RLS (#5).
- [Procedencia OSS, SBOM y verificación independiente](OSS-PROVENANCE.md) — lista positiva de artefactos, CycloneDX, Ed25519 y revocación (#6).
- [Seguridad del firmante y conector local](LOCAL-CONNECTOR-SECURITY.md) — catálogo cerrado, separación de 3 dominios de claves y egreso restringido (#10).
- [Protocolo abierto de sincronización y retiro de dispositivos](OPEN-SYNC-PROTOCOL.md) — contrato `cotejo.open_sync.v1` y vectores sintéticos (#19).

## Flujo de nómina verificada, cobertura y conciliación

- [Reglas de nómina verificada por clase de obligación](VERIFIED-BATCH.md) — política versionada y verificación formal `verified_batch.tla.ts` (#8).
- [Matriz de compatibilidad y cobertura mensual de archivos SII](FILE-COVERAGE-COMPATIBILITY.md) — formatos soportados y rechazo de filtros parciales (#9).
- [Vinculación de visto bueno a versión exacta, cuenta y beneficiario](APPROVAL-VERSION-BINDING.md) — confirmación reforzada (step-up) y validación de revisión (#12).
- [Revalidación completa antes de exportar y comprobantes de lote](FULL-BATCH-EXPORT-REVALIDATION.md) — propuestas de reemplazo y conciliación post-exportación (#14).
- [Revisión móvil guiada desde archivos](MOBILE-GUIDED-REVIEW-USABILITY.md) — recorrido `/guia` y protocolo de evaluación con participantes (#15).
- [Cuatro ciclos sintéticos reproducibles por archivos](FOUR-SYNTHETIC-FILE-CYCLES.md) — ensayo offline y E2E de los 4 cortes (#20).
- [Conciliación de nóminas exportadas con cartola bancaria](BATCH-BANK-RECONCILIATION.md) — expediente inmutable de 5 estados y bloqueo de repeticiones inciertas (#21).
- [Aislamiento multiempresa y resumen móvil por RUT](MULTICOMPANY-RUT-ISOLATION.md) — bandeja separada por estudio/RUT, plantillas sin datos y revocación inmediata (#22).

## Contrato RPETC y homologación

- [Contrato oficial RPETC v1 y simulador sin red](RPETC-CONTRACT.md) — acceso como deudor, 5 fechas y modo manual por defecto (#7).
- [Recuperación de tareas asíncronas RPETC](RPETC-ASYNC-RECOVERY.md) — reserva duradera por 8-tupla y reconciliación sin duplicar solicitudes (#11).
- [Paridad de evidencia entre portal y RPETC](RPETC-EVIDENCE-PARITY.md) — motor único `@cotejo/core` sin fabricar cobertura (#13).
- [Compuerta de homologación RPETC](RPETC-HOMOLOGATION-GATE.md) — observación en paralelo, pausa y retorno a archivos (#18).

## Continuidad, agentes, portabilidad y plataforma abierta

- [Runbook de recuperación ante incidentes](INCIDENT-RECOVERY-RUNBOOK.md) y [Acta de preparación para piloto](PILOT-READINESS-ACT.md) — ciclo autónomo offline y compuerta `HOLD_CLOSED` (#16).
- [Investigaciones reanudables con memoria mínima](RESUMABLE-INVESTIGATIONS.md) — separación determinística y adaptador opcional Pi Durable (#23).
- [Evaluación aislada de Pi Roam](PI-ROAM-EVALUATION.md) — acta de decisión y límites de aislamiento (#24).
- [Comprobante portable y verificable de revisión](VERIFIABLE-REVIEW-RECEIPT.md) — Ed25519 offline y separación de vigencia viva (#25).
- [Restauración portable y salida entre instalaciones](PORTABLE-RESTORE-AND-EXIT.md) — exportación por entidad, matriz de rechazo y ensayo de 2 instalaciones (#26).
- [Catálogo abierto de capacidades](CAPABILITY-CATALOG.md) — consulta 100% offline sin cuenta ni credenciales (#27).
- [SDK abierto para ERP y plantillas tipadas](ERP-SDK-TYPED-TEMPLATES.md) — conformidad de dos integradores y ejemplo de caja a 7 días (#28).
- [Revisión de ingresos omitidos y proyección de caja a 13 semanas](OMITTED-REVENUE-13W-CASHFLOW.md) — separación de observado vs proyectado sin movimiento de dinero (#29).
