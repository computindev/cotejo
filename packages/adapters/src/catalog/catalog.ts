import { CHILEAN_BANK_PROFILES } from '../bank-profiles.js';
import {
  RPETC_CONTRACT_MANIFEST,
  RPETC_CONTRACT_SCHEMA_ID,
  RPETC_CONTRACT_UPDATED_ON,
  RPETC_CONTRACT_VERSION,
  RPETC_ENVIRONMENTS,
  RPETC_MAX_REPORT_WINDOW_DAYS,
  RPETC_OFFICIAL_SOURCES,
  RPETC_OPEN_UNKNOWNS,
  RpetcDebtorScopeSchema,
} from '../rpetc/contract.js';
import {
  activateCapabilityCatalog,
  CAPABILITY_CATALOG_PUBLISHED_ON,
  CAPABILITY_CATALOG_SCHEMA_VERSION,
  CAPABILITY_CATALOG_VERSION,
  computeCatalogDigest,
  computeGovernanceReviewDigest,
  GOVERNANCE_REVIEW_FIELDS,
  type CapabilityAccessMode,
  type CapabilityAvailabilityStatus,
  type CapabilityCatalog,
  type CapabilityDomain,
  type CapabilityOperationManifest,
} from './schema.js';

const BANK_PROFILE_DISPLAY_NAMES = Object.values(CHILEAN_BANK_PROFILES)
  .map((p) => `${p.id} (${p.displayName})`)
  .sort();

const RPETC_API_HOSTS = Object.freeze(
  [RPETC_ENVIRONMENTS.certification.apiBaseUrl, RPETC_ENVIRONMENTS.production.apiBaseUrl].map(
    (u) => new URL(u).hostname.toLowerCase(),
  ),
);

const RPETC_PORTAL_SOURCE = RPETC_OFFICIAL_SOURCES.find((s) => s.id === 'sii-api-rpetc-portal')!;

function defineOperation(op: CapabilityOperationManifest): CapabilityOperationManifest {
  return Object.freeze(op);
}

const BUILT_IN_OPERATIONS_RAW: readonly CapabilityOperationManifest[] = Object.freeze([
  defineOperation({
    operationId: 'sii.rcv.file_import',
    domain: 'sii_rcv',
    title: 'Importación local de Registro de Compras y Ventas (SII RCV CSV/Excel)',
    version: '1.0.0',
    controlKeys: ['cl.duplicate_obligation', 'cl.sii_8day_claim_window'],
    officialSource: {
      authority: 'Servicio de Impuestos Internos (SII)',
      title: 'Registro de Compras y Ventas (RCV) — Exportación de detalle de compras del portal SII',
      referenceUrl: 'https://www.sii.cl/servicios_online/1039-1183.html',
      reviewedOn: '2026-12-28',
      provenanceNote:
        'Basado en la estructura pública del archivo RCV de compras descargado manualmente por el contribuyente en formato CSV o planilla Excel.',
    },
    coverage: {
      sourceKind: 'sii_rcv',
      canYieldClean: true,
      defaultCoveragePolicy: 'fail_closed_manual_attestation',
      limitations: [
        'Depende de una nueva descarga e importación manual para reflejar DTE recientes.',
        'Cualquier advertencia de parseo o fila malformada degrada el snapshot a partial (nunca falso clean).',
        'No reemplaza la evidencia de cesiones (RPETC) ni la cartola bancaria.',
      ],
    },
    accessMode: 'file',
    availabilityStatus: 'available_file',
    availableInProduction: true,
    liveConnectionVerified: false,
    inputs: {
      formats: ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      requiredFields: ['Tipo Doc', 'RUT Proveedor', 'Folio', 'Fecha Docto', 'Monto Total'],
      optionalFields: ['Razon Social', 'Fecha Recepcion', 'Fecha Acuse'],
      constraints: [
        'RUT normalizado con validación Módulo 11.',
        'Solo procesamiento local; cero llamadas de red y cero credenciales externas.',
      ],
    },
    outputs: {
      schemaId: 'cotejo.rcv_parse_result.v1',
      fields: ['rows', 'payloadSha256', 'warnings', 'snapshotStatus'],
      failureModes: ['PARSE_ERROR', 'UPLOAD_WRONG_ENTITY', 'PARTIAL_COVERAGE_ON_WARNINGS'],
    },
    expiration: {
      snapshotTtlHours: 24,
      ttlAnchor: 'ingestion_time',
      reimportRenewsTtl: false,
      notes:
        'Snapshot RCV con vigencia operativa de 24 horas para controles de duplicados y plazo de reclamo Ley 19.983. Reimportar bytes obsoletos no debe sustituir una descarga vigente.',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'local_parse_or_ledger_append',
      writesExternalProvider: false,
      instructsPayments: false,
      summary:
        'En CLI check-file realiza solo parseo local de lectura; al confirmar carga en el servidor autónomo inserta registros append-only en el libro local.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['owner', 'cfo', 'controller'],
      providerScopes: [],
      credentialsRequired: 'none',
      delegationNotes:
        'No requiere Clave Tributaria, certificado digital ni sesión del portal SII en Cotejo.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: [],
      redirectPolicy: 'none',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        kind: 'rcv',
        csvSample:
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total\n33;77.222.333-1;Proveedor Sintetico Norte Ltda;9001;10/11/2026;1.500.000',
      },
      expectedOutput: {
        ok: true,
        kind: 'rcv',
        rowCount: 1,
        sampleRow: {
          issuerRut: '77222333-1',
          documentType: 'dte_33',
          folio: '9001',
          amountClp: 1500000,
        },
      },
      refusalOrMissingCase: {
        scenario: 'Archivo HTML de sesión expirada o columnas faltantes',
        expectedOutcome: 'Rechazo fail-closed (PARSE_ERROR) o snapshot partial; nunca clean.',
      },
    },
  }),

  defineOperation({
    operationId: 'sii.rcv.pull_adapter',
    domain: 'sii_rcv',
    title: 'Adaptador experimental SII RCV Pull (solo simulación / fixture)',
    version: '1.0.0',
    controlKeys: ['cl.duplicate_obligation', 'cl.sii_8day_claim_window'],
    officialSource: {
      authority: 'Servicio de Impuestos Internos (SII)',
      title: 'Interfaz experimental SiiPullAdapter (readiness=fixture_only)',
      referenceUrl: 'https://www.sii.cl/servicios_online/1039-1183.html',
      reviewedOn: '2026-12-28',
      provenanceNote:
        'Implementación de prueba en @cotejo/adapters/live con readiness="fixture_only". No homologada contra producción ni autorizada para sobrescribir snapshots manuales.',
    },
    coverage: {
      sourceKind: 'sii_rcv',
      canYieldClean: false,
      defaultCoveragePolicy: 'never_production_coverage',
      limitations: [
        'Adaptador estrictamente de prueba (fixture_only); no disponible en producción.',
        'La existencia del adaptador no acredita conectividad real ni cobertura productiva.',
        'No está re-exportado en el índice raíz de @cotejo/adapters ni accesible desde MCP o Web UI.',
      ],
    },
    accessMode: 'simulation',
    availabilityStatus: 'simulation_only',
    availableInProduction: false,
    liveConnectionVerified: false,
    inputs: {
      formats: ['application/json (PullWindow + AuthorizedHttpClient inyectado en pruebas)'],
      requiredFields: ['companyRut', 'periodYear', 'periodMonth', 'auth.kind'],
      optionalFields: ['rcvEndpointUrl', 'maxRedirectHops'],
      constraints: [
        'Requiere AuthorizedHttpClient simulado/inyectado; prohibido leer credenciales desde process.env.',
        'Nunca activa tráfico real de producción desde el catálogo ni desde la CLI.',
      ],
    },
    outputs: {
      schemaId: 'cotejo.pull_adapter_result.rcv.v1',
      fields: ['rows', 'proof', 'payloadSha256', 'warnings'],
      failureModes: ['HTML_LOGIN_PAGE_DETECTED', 'HOST_NOT_IN_MANIFEST', 'COVERAGE_DERIVED_FAILED'],
    },
    expiration: {
      snapshotTtlHours: null,
      ttlAnchor: 'not_applicable_simulation',
      reimportRenewsTtl: false,
      notes:
        'Solo simulación y pruebas de cobertura honesta (deriveCoverage); no emite vigencia productiva.',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'in_memory_simulation_only',
      writesExternalProvider: false,
      instructsPayments: false,
      summary: 'Solo pruebas determinísticas con doble HTTP inyectado; cero tráfico productivo.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['none'],
      providerScopes: [],
      credentialsRequired: 'local_vault_credential_fixture_only',
      delegationNotes:
        'Deshabilitado para uso productivo; nunca solicita Clave Tributaria ni activa scraping en segundo plano.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: ['www.sii.cl', 'www4.sii.cl', 'palena.sii.cl', 'maulin.sii.cl'],
      redirectPolicy: 'reauthorize_hop',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        provider: 'sii_rcv_pull',
        companyRut: '76111222-8',
        periodYear: 2026,
        periodMonth: 11,
        readiness: 'fixture_only',
      },
      expectedOutput: {
        readiness: 'fixture_only',
        availableInProduction: false,
        derivedCoveragePolicy: 'never_production_coverage',
      },
      refusalOrMissingCase: {
        scenario: 'Respuesta HTTP 200 con página HTML de inicio de sesión o host fuera de lista',
        expectedOutcome: 'Fallo cerrado en deriveCoverage; nunca degrada a clean.',
      },
    },
  }),

  defineOperation({
    operationId: 'sii.rpetc.debtor.file_import',
    domain: 'sii_rpetc_debtor',
    title: 'Importación local de cesiones RPETC rol deudor (CSV/XML)',
    version: '1.0.0',
    controlKeys: ['cl.sii.rpetc_cession'],
    officialSource: {
      authority: 'Servicio de Impuestos Internos (SII)',
      title: 'Registro Público Electrónico de Transferencia de Créditos (RPETC — Ley 19.983 Art. 9)',
      referenceUrl: 'https://www.bcn.cl/leychile/Navegar?idNorma=233421',
      reviewedOn: '2026-12-28',
      provenanceNote:
        'Canal predeterminado de Cotejo basado en archivos CSV/XML de cesiones obtenidos manualmente por el deudor y validados localmente.',
    },
    coverage: {
      sourceKind: 'sii_rpetc',
      canYieldClean: true,
      defaultCoveragePolicy: 'fail_closed_manual_attestation',
      limitations: [
        'Exige atestación explícita de completitud y archivo sin advertencias para emitir snapshot complete.',
        'Un snapshot ausente, parcial o vencido jamás produce clean (invariante No False clean).',
        'Pendiente endurecer POST /api/ingest/rpetc para anclar siempre el vencimiento a la descarga acreditada y no a la hora de la solicitud.',
      ],
    },
    accessMode: 'file',
    availabilityStatus: 'available_file',
    availableInProduction: true,
    liveConnectionVerified: false,
    inputs: {
      formats: ['text/csv', 'application/xml'],
      requiredFields: [
        'RUT Emisor',
        'Tipo DTE',
        'Folio',
        'RUT Cesionario',
        'Razon Social Cesionario',
        'Fecha Cesion',
      ],
      optionalFields: ['downloadedAt', 'attestComplete'],
      constraints: [
        'Validación estricta de RUT emisor/cesionario (Módulo 11) y detección de páginas HTML de error.',
        'En /api/uploads/commit se exige downloadedAt (sin fechas futuras más allá de 5 min de sesgo).',
      ],
    },
    outputs: {
      schemaId: 'cotejo.rpetc_parse_result.v1',
      fields: ['cessions', 'payloadSha256', 'warnings', 'status', 'validUntil'],
      failureModes: ['RPETC_DOWNLOAD_TIME_REQUIRED', 'RPETC_DOWNLOAD_TIME_IN_FUTURE', 'PARSE_ERROR'],
    },
    expiration: {
      snapshotTtlHours: 24,
      ttlAnchor: 'download_or_cutoff_attested',
      reimportRenewsTtl: false,
      notes:
        'TTL de 24 horas en /api/uploads/commit desde downloadedAt; reimportar bytes antiguos no debe renovar la vigencia (POST /api/ingest/rpetc aún pendiente de cerrar esta brecha).',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'local_parse_or_ledger_append',
      writesExternalProvider: false,
      instructsPayments: false,
      summary:
        'Parseo local offline en CLI; al confirmar en el servidor autónomo inserta snapshot y cesiones append-only y reevalúa decisiones previas (superseded_by_recheck ante cesión tardía).',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['owner', 'cfo', 'controller'],
      providerScopes: [],
      credentialsRequired: 'none',
      delegationNotes: 'No requiere credenciales ni certificados del titular en Cotejo.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: [],
      redirectPolicy: 'none',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        kind: 'rpetc-csv',
        csvSample:
          'RUT Emisor;Tipo DTE;Folio;RUT Cesionario;Razon Social Cesionario;Fecha Cesion\n77.222.333-1;33;9001;96.888.777-7;Factoring Sintetico Austral S.A.;12/11/2026',
      },
      expectedOutput: {
        ok: true,
        kind: 'rpetc-csv',
        rowCount: 1,
        sampleRow: {
          issuerRut: '77222333-1',
          documentType: 'dte_33',
          folio: '9001',
          cessionaireRut: '96888777-7',
        },
      },
      refusalOrMissingCase: {
        scenario: 'Archivo sin atestación de completitud o vencido',
        expectedOutcome: 'Veredicto missing_evidence (RPETC_SNAPSHOT_INCOMPLETE o RPETC_SNAPSHOT_STALE); lote bloqueado.',
      },
    },
  }),

  defineOperation({
    operationId: 'sii.rpetc.debtor.contract_simulator',
    domain: 'sii_rpetc_debtor',
    title: 'Simulador sin red del contrato mínimo RPETC rol deudor v1',
    version: RPETC_CONTRACT_VERSION,
    controlKeys: ['cl.sii.rpetc_cession'],
    officialSource: {
      authority: RPETC_PORTAL_SOURCE.authority,
      title: `Simulador local de ${RPETC_CONTRACT_SCHEMA_ID} (sin red y con reloj inyectado)`,
      referenceUrl: RPETC_PORTAL_SOURCE.publicReference,
      reviewedOn: RPETC_CONTRACT_UPDATED_ON,
      provenanceNote:
        'Simulador determinístico sin red de #7 para probar ciclo asíncrono, respuestas perdidas, caducidad, deriva de contrato y bordes de calendario con datos sintéticos.',
    },
    coverage: {
      sourceKind: 'sii_rpetc',
      canYieldClean: false,
      defaultCoveragePolicy: 'never_production_coverage',
      limitations: [
        'Simulación en memoria exclusivamente; no conecta con SII ni acredita cobertura real.',
        `Ventana máxima modelada de ${RPETC_MAX_REPORT_WINDOW_DAYS} días calendario por tarea.`,
        'No sustituye la homologación real en certificación (#18).',
      ],
    },
    accessMode: 'simulation',
    availabilityStatus: 'simulation_only',
    availableInProduction: false,
    liveConnectionVerified: false,
    inputs: {
      formats: ['application/json (RpetcAccessContext + RpetcCreateDebtorReportRequest)'],
      requiredFields: ['accessContext', 'debtorRut', 'dateFrom', 'dateTo', 'idempotencyKey'],
      optionalFields: ['injectedFaults', 'clockNow'],
      constraints: [
        `Operaciones limitadas al rol deudor: ${RPETC_CONTRACT_MANIFEST.operations.join(', ')}.`,
        'Reloj inyectado obligatorio; cero llamadas de red y cero credenciales reales.',
      ],
    },
    outputs: {
      schemaId: RPETC_CONTRACT_SCHEMA_ID,
      fields: ['taskId', 'status', 'reportCutoffAt', 'records', 'failureKind', 'requiresReview'],
      failureModes: [
        'ENVIRONMENT_MISMATCH',
        'REPRESENTATION_UNVERIFIED',
        'CONTRACT_DRIFT',
        'TASK_EXPIRED',
        'LOST_RESPONSE',
      ],
    },
    expiration: {
      snapshotTtlHours: null,
      ttlAnchor: 'not_applicable_simulation',
      reimportRenewsTtl: false,
      notes:
        'Evalúa caducidad en el borde exacto (-1 ms vs 0 ms) con reloj inyectado; no emite cobertura productiva.',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'in_memory_simulation_only',
      writesExternalProvider: false,
      instructsPayments: false,
      summary: 'Ejecuta únicamente transiciones de estado en memoria con datos sintéticos.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['none'],
      providerScopes: [...RpetcDebtorScopeSchema.options],
      credentialsRequired: 'none',
      delegationNotes:
        'Valida estructuralmente la separación actor/deudor/representación/permiso con identificadores sintéticos; sin secretos reales.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: [],
      redirectPolicy: 'none',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        environment: 'certification',
        debtorRut: '76111222-8',
        actorRut: '11222333-9',
        dateFrom: '2026-11-01',
        dateTo: '2026-11-30',
        operation: 'create_debtor_report',
      },
      expectedOutput: {
        schemaId: RPETC_CONTRACT_SCHEMA_ID,
        status: 'empty',
        recordCount: 0,
        availableInProduction: false,
      },
      refusalOrMissingCase: {
        scenario: 'Deriva de contrato (campo inesperado o página HTML) o representación no verificada',
        expectedOutcome: 'Bloqueo fail-closed con failureKind="contract_drift" o REPRESENTATION_UNVERIFIED y requiresReview=true.',
      },
    },
  }),

  defineOperation({
    operationId: 'sii.rpetc.debtor.api_evaluation',
    domain: 'sii_rpetc_debtor',
    title: 'Contrato RPETC rol deudor vía API SII (evaluación autorizada pendiente)',
    version: RPETC_CONTRACT_VERSION,
    controlKeys: ['cl.sii.rpetc_cession'],
    officialSource: {
      authority: RPETC_PORTAL_SOURCE.authority,
      title: `Contrato mínimo ${RPETC_CONTRACT_SCHEMA_ID} (vía automática desactivada hasta #10, #13 y #18)`,
      referenceUrl: RPETC_PORTAL_SOURCE.publicReference,
      reviewedOn: RPETC_CONTRACT_UPDATED_ON,
      provenanceNote: `Canal automático desactivado (automaticChannelEnabled=${String(RPETC_CONTRACT_MANIFEST.automaticChannelEnabled)}). Existen ${RPETC_OPEN_UNKNOWNS.length} incógnitas abiertas (${RPETC_OPEN_UNKNOWNS.map((u) => u.id).join(', ')}) que bloquean producción hasta verificación formal en certificación.`,
    },
    coverage: {
      sourceKind: 'sii_rpetc',
      canYieldClean: false,
      defaultCoveragePolicy: 'never_production_coverage',
      limitations: [
        'Desactivado por defecto en OSS; requiere evaluación controlada y cierre de #10, #13 y #18 antes de habilitar tráfico.',
        'Solo contempla rol deudor (create_debtor_report, get_report_status, download_report); excluye RCV, consulta por folio y emisión/revocación de cesiones.',
        'Ambientes certification (apicert.sii.cl) y production (api.sii.cl) estrictamente aislados sin conmutación automática.',
      ],
    },
    accessMode: 'authorized_evaluation',
    availabilityStatus: 'authorized_evaluation',
    availableInProduction: false,
    liveConnectionVerified: false,
    inputs: {
      formats: ['application/json (RpetcAccessContext + solicitud de rango calendario <= 31 días)'],
      requiredFields: ['environment', 'certificateActor', 'debtorEntity', 'representation', 'permission', 'dateFrom', 'dateTo'],
      optionalFields: ['idempotencyKey'],
      constraints: [
        `Ventana máxima de ${RPETC_MAX_REPORT_WINDOW_DAYS} días calendario por tarea.`,
        'Sin copia de Swagger crudo ni valores de autorización en el repositorio.',
      ],
    },
    outputs: {
      schemaId: RPETC_CONTRACT_SCHEMA_ID,
      fields: ['taskId', 'status', 'reportCutoffAt', 'records', 'openUnknowns'],
      failureModes: [
        'AUTOMATIC_CHANNEL_DISABLED',
        'ENVIRONMENT_MISMATCH',
        'REPRESENTATION_UNVERIFIED',
        'PERMISSION_REVOKED',
        'CONTRACT_DRIFT',
      ],
    },
    expiration: {
      snapshotTtlHours: 24,
      ttlAnchor: 'report_cutoff_at',
      reimportRenewsTtl: false,
      notes:
        'La retención temporal de tareas en el SII no define la vigencia financiera; el vencimiento productivo solo podrá habilitarse tras comprobar fecha de corte y latencia de indexación (UNK-RPETC-03).',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'external_read_query_disabled',
      writesExternalProvider: false,
      instructsPayments: false,
      summary:
        'Canal automático deshabilitado; en caso de evaluación futura controlada será exclusivamente de lectura de rol deudor.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['owner', 'cfo'],
      providerScopes: [...RpetcDebtorScopeSchema.options],
      credentialsRequired: 'local_certificate_only_when_enabled',
      delegationNotes:
        'Separa persona titular del certificado, empresa deudora, representación verificada oficialmente y permiso local revocable. Nunca solicita Clave Tributaria ni amplía alcances en segundo plano.',
    },
    destinations: {
      networkRequired: true,
      allowedHosts: [...RPETC_API_HOSTS],
      redirectPolicy: 'deny',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        environment: 'certification',
        debtorRut: '76111222-8',
        actorRut: '11222333-9',
        requestedScopes: ['rpetc:debtor:report:create', 'rpetc:debtor:report:status', 'rpetc:debtor:report:download'],
      },
      expectedOutput: {
        automaticChannelEnabled: false,
        availabilityStatus: 'authorized_evaluation',
        blockingUnknowns: RPETC_OPEN_UNKNOWNS.map((u) => u.id),
      },
      refusalOrMissingCase: {
        scenario: 'Intento de activar canal automático en producción antes de cerrar #10, #13 y #18',
        expectedOutcome: 'Bloqueo fail-closed (AUTOMATIC_CHANNEL_DISABLED); mantener canal manual por archivos.',
      },
    },
  }),

  defineOperation({
    operationId: 'bank.cartola.file_import',
    domain: 'bank_statement',
    title: 'Importación local de cartolas bancarias chilenas (CSV/Excel/OFX/QFX)',
    version: '1.0.0',
    controlKeys: ['cl.bank.reconciliation'],
    officialSource: {
      authority: 'Bancos emisores en Chile (exportaciones locales CSV/Excel/OFX/QFX)',
      title: 'Cartolas bancarias descargadas manualmente y perfiles de parseo local',
      referenceUrl: 'https://www.bcn.cl/leychile/Navegar?idNorma=1187323',
      reviewedOn: '2026-12-28',
      provenanceNote: `Perfiles de detección local declarados en @cotejo/adapters: ${BANK_PROFILE_DISPLAY_NAMES.join(', ')}. Opera 100% sobre archivos exportados por el cliente sin acceso bancario remoto.`,
    },
    coverage: {
      sourceKind: 'bank_feed',
      canYieldClean: true,
      defaultCoveragePolicy: 'fail_closed_manual_attestation',
      limitations: [
        'Cubre únicamente el rango de fechas presente en la cartola importada.',
        'Advertencias de parseo no atribuibles a deduplicación idempotente de FITID degradan el snapshot a partial.',
        'Nunca instruye pagos ni modifica cuentas bancarias.',
      ],
    },
    accessMode: 'file',
    availabilityStatus: 'available_file',
    availableInProduction: true,
    liveConnectionVerified: false,
    inputs: {
      formats: ['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/x-ofx'],
      requiredFields: ['fecha', 'cargo/abono o monto (CSV)', 'DTPOSTED/TRNAMT (OFX)'],
      optionalFields: ['descripcion', 'FITID (OFX)', 'n_operacion', 'saldo', 'folio', 'rut_contraparte'],
      constraints: [
        'Soporta detección automática de perfiles chilenos y deduplicación determinística de FITID/operación.',
        'Cero conexión bancaria, cero contraseñas y cero cookies.',
      ],
    },
    outputs: {
      schemaId: 'cotejo.bank_statement_parse_result.v1',
      fields: ['format', 'transactions', 'payloadSha256', 'warnings', 'deduplicatedFitIds'],
      failureModes: ['PARSE_ERROR', 'UPLOAD_WRONG_ENTITY', 'PARTIAL_COVERAGE_ON_WARNINGS'],
    },
    expiration: {
      snapshotTtlHours: 24,
      ttlAnchor: 'ingestion_time',
      reimportRenewsTtl: false,
      notes:
        'Snapshot bank_feed con vigencia operativa de 24 horas para conciliación; cartola vencida o faltante impide veredicto clean.',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'local_parse_or_ledger_append',
      writesExternalProvider: false,
      instructsPayments: false,
      summary:
        'En CLI check-file ejecuta solo parseo local; al confirmar en el servidor autónomo registra movimientos append-only y concilia obligaciones.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['owner', 'cfo', 'controller'],
      providerScopes: [],
      credentialsRequired: 'none',
      delegationNotes: 'No requiere credenciales bancarias ni acceso directo a portales bancarios.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: [],
      redirectPolicy: 'none',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        kind: 'bank',
        csvSample:
          'Banco Sintetico Chile - Cartola\nFecha;Descripcion;Cargo;Abono;N Operacion\n15/11/2026;TEF Proveedor Sintetico RUT 77.222.333-1 Folio 9001;1.500.000;;OP-SINT-01',
      },
      expectedOutput: {
        ok: true,
        kind: 'bank-csv',
        rowCount: 1,
        sampleRow: {
          fitId: 'OP-SINT-01',
          direction: 'debit',
          amountClp: 1500000,
          counterpartyRut: '77222333-1',
          referenceFolio: '9001',
        },
      },
      refusalOrMissingCase: {
        scenario: 'Cartola truncada o con RUT de otra entidad legal',
        expectedOutcome: 'Rechazo UPLOAD_WRONG_ENTITY o snapshot partial; conciliación queda en missing_evidence.',
      },
    },
  }),

  defineOperation({
    operationId: 'bank.banco_chile.pull_adapter',
    domain: 'bank_statement',
    title: 'Adaptador experimental Banco de Chile Pull (solo simulación / fixture)',
    version: '1.0.0',
    controlKeys: ['cl.bank.reconciliation'],
    officialSource: {
      authority: 'Banco de Chile (API corporativa — solo fixture de pruebas)',
      title: 'Interfaz experimental BancoChileProvider (readiness=fixture_only)',
      referenceUrl: 'https://www.bcn.cl/leychile/Navegar?idNorma=1187323',
      reviewedOn: '2026-12-28',
      provenanceNote:
        'Adaptador experimental en @cotejo/adapters/live con readiness="fixture_only". No habilitado en producción ni conectado a cuentas reales; sujeto a evaluación regulatoria Ley Fintec/SFA antes de tráfico real.',
    },
    coverage: {
      sourceKind: 'bank_feed',
      canYieldClean: false,
      defaultCoveragePolicy: 'never_production_coverage',
      limitations: [
        'Adaptador estrictamente de prueba (fixture_only); no disponible en producción.',
        'La existencia del código de prueba no ofrece conexión bancaria real ni escribe snapshots manuales.',
        'Rechaza redirecciones (allowRedirects="deny") y prohíbe leer secretos desde process.env.',
      ],
    },
    accessMode: 'simulation',
    availabilityStatus: 'simulation_only',
    availableInProduction: false,
    liveConnectionVerified: false,
    inputs: {
      formats: ['application/json (PullWindow + AuthorizedHttpClient inyectado en pruebas)'],
      requiredFields: ['start', 'end', 'accountKey'],
      optionalFields: ['sandbox'],
      constraints: [
        'Requiere AuthorizedHttpClient simulado/inyectado; prohibido tráfico real desde descubrimiento o CLI.',
        'Solo lectura de movimientos; nunca inicia transferencias ni pagos.',
      ],
    },
    outputs: {
      schemaId: 'cotejo.pull_adapter_result.bank.v1',
      fields: ['rows', 'proof', 'payloadSha256', 'warnings'],
      failureModes: ['REDIRECT_DENIED', 'HOST_NOT_IN_MANIFEST', 'COVERAGE_DERIVED_PARTIAL_OR_FAILED'],
    },
    expiration: {
      snapshotTtlHours: null,
      ttlAnchor: 'not_applicable_simulation',
      reimportRenewsTtl: false,
      notes: 'Solo simulación y pruebas de cobertura honesta; no emite vigencia productiva.',
    },
    effects: {
      duringDiscovery: 'none',
      whenInvoked: 'in_memory_simulation_only',
      writesExternalProvider: false,
      instructsPayments: false,
      summary: 'Solo pruebas determinísticas con doble HTTP inyectado; cero conexión bancaria real.',
    },
    permissions: {
      requiredForDiscovery: 'none',
      requiredRoles: ['none'],
      providerScopes: [],
      credentialsRequired: 'local_vault_credential_fixture_only',
      delegationNotes:
        'Deshabilitado para producción; nunca solicita claves bancarias del cliente.',
    },
    destinations: {
      networkRequired: false,
      allowedHosts: ['api.bancochile.cl', 'sandbox.api.bancochile.cl'],
      redirectPolicy: 'deny',
      externalTrafficEnabled: false,
    },
    syntheticExample: {
      syntheticOnly: true,
      input: {
        provider: 'banco_chile',
        accountKey: 'SINT-CTA-0001',
        windowStart: '2026-11-01T00:00:00.000Z',
        windowEnd: '2026-11-30T23:59:59.999Z',
        readiness: 'fixture_only',
      },
      expectedOutput: {
        readiness: 'fixture_only',
        availableInProduction: false,
        derivedCoveragePolicy: 'never_production_coverage',
      },
      refusalOrMissingCase: {
        scenario: 'Redirección HTTP inesperada o paginación incompleta',
        expectedOutcome: 'Bloqueo por política allowRedirects="deny" o degradación a partial/failed vía deriveCoverage.',
      },
    },
  }),
]);

const BUILT_IN_DISCOVERY_GUARANTEES = Object.freeze({
  requiresAccount: false as const,
  requiresCredentials: false as const,
  requiresNetwork: false as const,
  executesBusinessActions: false as const,
});

export const BUILT_IN_GOVERNANCE_DIGEST = computeGovernanceReviewDigest(BUILT_IN_OPERATIONS_RAW);
export const BUILT_IN_CATALOG_DIGEST = computeCatalogDigest({
  schemaVersion: CAPABILITY_CATALOG_SCHEMA_VERSION,
  catalogVersion: CAPABILITY_CATALOG_VERSION,
  publishedOn: CAPABILITY_CATALOG_PUBLISHED_ON,
  discoveryGuarantees: BUILT_IN_DISCOVERY_GUARANTEES,
  operations: BUILT_IN_OPERATIONS_RAW,
});

const rawBuiltInCatalog: CapabilityCatalog = {
  schemaVersion: CAPABILITY_CATALOG_SCHEMA_VERSION,
  catalogVersion: CAPABILITY_CATALOG_VERSION,
  publishedOn: CAPABILITY_CATALOG_PUBLISHED_ON,
  discoveryGuarantees: BUILT_IN_DISCOVERY_GUARANTEES,
  governance: {
    reviewRequiredOnFields: [...GOVERNANCE_REVIEW_FIELDS],
    reviewRequiredDigest: BUILT_IN_GOVERNANCE_DIGEST,
    catalogDigest: BUILT_IN_CATALOG_DIGEST,
  },
  operations: [...BUILT_IN_OPERATIONS_RAW],
};

const selfCheck = activateCapabilityCatalog(rawBuiltInCatalog);
if (!selfCheck.ok) {
  throw new Error(
    `Built-in capability catalog failed fail-closed self-validation (${selfCheck.code}): ${selfCheck.message}`,
  );
}

export const BUILT_IN_CAPABILITY_CATALOG: CapabilityCatalog = Object.freeze(selfCheck.catalog);

export interface CapabilityCatalogQueryOptions {
  domain?: CapabilityDomain | undefined;
  accessMode?: CapabilityAccessMode | undefined;
  availabilityStatus?: CapabilityAvailabilityStatus | undefined;
  operationId?: string | undefined;
  includeExamples?: boolean | undefined;
}

export interface CapabilityCatalogSummary {
  totalOperations: number;
  byAccessMode: Record<CapabilityAccessMode, number>;
  byAvailabilityStatus: Record<CapabilityAvailabilityStatus, number>;
  availableInProductionCount: number;
  liveConnectionsVerifiedCount: number;
}

export type CapabilityOperationView =
  | CapabilityOperationManifest
  | Omit<CapabilityOperationManifest, 'syntheticExample'>;

export interface CapabilityCatalogQueryResult {
  schemaVersion: typeof CAPABILITY_CATALOG_SCHEMA_VERSION;
  catalogVersion: string;
  publishedOn: string;
  discoveryGuarantees: CapabilityCatalog['discoveryGuarantees'];
  governance: CapabilityCatalog['governance'];
  filters: {
    domain: CapabilityDomain | null;
    accessMode: CapabilityAccessMode | null;
    availabilityStatus: CapabilityAvailabilityStatus | null;
    operationId: string | null;
    includeExamples: boolean;
  };
  summary: CapabilityCatalogSummary;
  operations: CapabilityOperationView[];
}

/**
 * Pure, synchronous, 100% offline capability discovery query.
 * Never reads environment variables, never opens sockets, never executes business actions.
 */
export function queryCapabilityCatalog(
  options: CapabilityCatalogQueryOptions = {},
): CapabilityCatalogQueryResult {
  const includeExamples = options.includeExamples ?? true;

  const filtered = BUILT_IN_CAPABILITY_CATALOG.operations.filter((op) => {
    if (options.domain && op.domain !== options.domain) return false;
    if (options.accessMode && op.accessMode !== options.accessMode) return false;
    if (options.availabilityStatus && op.availabilityStatus !== options.availabilityStatus) {
      return false;
    }
    if (options.operationId && op.operationId !== options.operationId) return false;
    return true;
  });

  const byAccessMode: Record<CapabilityAccessMode, number> = {
    file: 0,
    simulation: 0,
    authorized_evaluation: 0,
    verified_live: 0,
  };
  const byAvailabilityStatus: Record<CapabilityAvailabilityStatus, number> = {
    available_file: 0,
    simulation_only: 0,
    authorized_evaluation: 0,
    verified_production: 0,
  };

  let availableInProductionCount = 0;
  let liveConnectionsVerifiedCount = 0;

  for (const op of filtered) {
    byAccessMode[op.accessMode] += 1;
    byAvailabilityStatus[op.availabilityStatus] += 1;
    if (op.availableInProduction) availableInProductionCount += 1;
    if (op.liveConnectionVerified) liveConnectionsVerifiedCount += 1;
  }

  const operations: CapabilityOperationView[] = filtered.map((op) => {
    if (includeExamples) {
      return structuredClone(op);
    }
    const { syntheticExample: _omitted, ...rest } = structuredClone(op);
    return rest;
  });

  return {
    schemaVersion: BUILT_IN_CAPABILITY_CATALOG.schemaVersion,
    catalogVersion: BUILT_IN_CAPABILITY_CATALOG.catalogVersion,
    publishedOn: BUILT_IN_CAPABILITY_CATALOG.publishedOn,
    discoveryGuarantees: { ...BUILT_IN_CAPABILITY_CATALOG.discoveryGuarantees },
    governance: {
      reviewRequiredOnFields: [...BUILT_IN_CAPABILITY_CATALOG.governance.reviewRequiredOnFields],
      reviewRequiredDigest: BUILT_IN_CAPABILITY_CATALOG.governance.reviewRequiredDigest,
      catalogDigest: BUILT_IN_CAPABILITY_CATALOG.governance.catalogDigest,
    },
    filters: {
      domain: options.domain ?? null,
      accessMode: options.accessMode ?? null,
      availabilityStatus: options.availabilityStatus ?? null,
      operationId: options.operationId ?? null,
      includeExamples,
    },
    summary: {
      totalOperations: filtered.length,
      byAccessMode,
      byAvailabilityStatus,
      availableInProductionCount,
      liveConnectionsVerifiedCount,
    },
    operations,
  };
}
