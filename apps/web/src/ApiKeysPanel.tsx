import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  REDACTED_MCP_KEY_PLACEHOLDER,
  buildMcpClientSnippet,
  createMcpApiKey,
  fetchMcpApiKeys,
  getMcpApiKeyStatus,
  revokeMcpApiKey,
  type CreatedMcpApiKey,
  type McpApiKeyScope,
  type McpApiKeySummary,
} from './api';
import { formatShortTimestamp } from './CoveragePill';
import { VaultPanel } from './VaultPanel';

export interface ApiKeysPanelProps {
  activeEntityName?: string | undefined;
  activeEntityRut?: string | null | undefined;
  onBackToInbox?: () => void;
}

const EXPIRY_PRESETS: Array<{ value: string; label: string }> = [
  { value: '30', label: '30 días' },
  { value: '90', label: '90 días (recomendado)' },
  { value: '180', label: '180 días' },
  { value: '365', label: '365 días (máximo)' },
  { value: '', label: 'Sin vencimiento' },
];

export function ApiKeysPanel({
  activeEntityName,
  activeEntityRut,
  onBackToInbox,
}: ApiKeysPanelProps) {
  const queryClient = useQueryClient();

  const [label, setLabel] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('90');
  const [scopeRead, setScopeRead] = useState(true);
  const [scopeDraft, setScopeDraft] = useState(false);

  const [createdKey, setCreatedKey] = useState<CreatedMcpApiKey | null>(null);
  const [copiedTarget, setCopiedTarget] = useState<'rawKey' | 'snippet' | 'placeholder' | null>(
    null,
  );
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const serverOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:4100';

  const keysQuery = useQuery({
    queryKey: ['apiKeys'],
    queryFn: fetchMcpApiKeys,
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: createMcpApiKey,
    onSuccess: (created) => {
      setCreatedKey(created);
      setLabel('');
      setStatusMessage({
        kind: 'success',
        text: `Clave "${created.label}" (${created.keyPrefix}…) creada. Copia el secreto ahora; no volverá a mostrarse.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['apiKeys'] });
    },
    onError: (err) => {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: revokeMcpApiKey,
    onSuccess: (revoked) => {
      if (createdKey?.id === revoked.id) {
        setCreatedKey(null);
      }
      setStatusMessage({
        kind: 'success',
        text: `Clave "${revoked.label}" (${revoked.keyPrefix}…) revocada inmediatamente.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['apiKeys'] });
    },
    onError: (err) => {
      setStatusMessage({
        kind: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const keys = keysQuery.data ?? [];

  const counts = useMemo(() => {
    let active = 0;
    let revoked = 0;
    let expired = 0;
    for (const k of keys) {
      const st = getMcpApiKeyStatus(k);
      if (st === 'active') active += 1;
      else if (st === 'revoked') revoked += 1;
      else expired += 1;
    }
    return { active, revoked, expired };
  }, [keys]);

  const selectedScopes: McpApiKeyScope[] = [
    ...(scopeRead ? (['mcp:read'] as const) : []),
    ...(scopeDraft ? (['mcp:draft'] as const) : []),
  ];

  const canCreate = label.trim().length >= 2 && selectedScopes.length > 0;

  const activeSnippet = useMemo(
    () =>
      buildMcpClientSnippet({
        serverOrigin,
        rawKeyOrPlaceholder: createdKey ? createdKey.rawKey : REDACTED_MCP_KEY_PLACEHOLDER,
      }),
    [serverOrigin, createdKey],
  );

  const handleCopy = async (
    text: string,
    target: 'rawKey' | 'snippet' | 'placeholder',
  ) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopiedTarget(target);
        window.setTimeout(() => {
          setCopiedTarget((curr) => (curr === target ? null : curr));
        }, 2000);
      }
    } catch {
      setStatusMessage({
        kind: 'error',
        text: 'No se pudo copiar al portapapeles; selecciona y copia el texto manualmente.',
      });
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    setStatusMessage(null);
    const parsedDays =
      expiresInDays.trim().length > 0 ? Number.parseInt(expiresInDays, 10) : undefined;
    createMutation.mutate({
      label: label.trim(),
      scopes: selectedScopes,
      ...(parsedDays !== undefined && Number.isInteger(parsedDays) && parsedDays > 0
        ? { expiresInDays: parsedDays }
        : {}),
    });
  };

  return (
    <div className="keys-view">
      {/* AX-First Guardrail Callout */}
      <section className="alert alert-guardrail" aria-label="Guardrail AX-First de Claves MCP">
        <div className="alert-head">
          <div className="form-row">
            <h2 className="alert-title">
              Claves MCP por Entidad — Solo Lectura y Borradores Firmados (AX-First)
            </h2>
            {activeEntityName && (
              <span className="entity-badge mono">
                {activeEntityName}
                {activeEntityRut ? ` · ${activeEntityRut}` : ''}
              </span>
            )}
          </div>
          {onBackToInbox && (
            <button type="button" className="btn btn-sm" onClick={onBackToInbox}>
              Volver a Bandeja
            </button>
          )}
        </div>
        <p className="guardrail-copy">
          Las claves <code className="mono">ctk_…</code> autentican agentes externos (Claude,
          Gemini, Codex, Pi) contra el endpoint Streamable HTTP <code className="mono">/mcp</code>{' '}
          aislado a la entidad legal activa y almacenado con hash <strong>SHA-256</strong>. Por
          invariante de arquitectura,{' '}
          <strong>
            una clave MCP jamás puede aprobar pagos, modificar políticas ni mutar filas del ledger
          </strong>
          : solo permite consultar controles (<code className="mono">mcp:read</code>) y generar URLs
          de borrador firmadas con HMAC (<code className="mono">mcp:draft</code>) para confirmación
          humana autenticada.
        </p>
      </section>

      {/* KPI Strip */}
      <section className="kpi-strip" aria-label="Resumen de claves MCP">
        <div className="kpi-card">
          <span className="kpi-label">Claves Activas</span>
          <span className="kpi-value success">{counts.active}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Revocadas</span>
          <span className="kpi-value danger">{counts.revoked}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Expiradas</span>
          <span className="kpi-value warning">{counts.expired}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Endpoint MCP</span>
          <span className="kpi-value mono keys-endpoint-kpi">{serverOrigin}/mcp</span>
        </div>
      </section>

      {/* Create Key Form */}
      <section className="panel" aria-label="Crear nueva clave API para MCP">
        <div className="panel-header">
          <h2 className="panel-title">
            Generar Nueva Clave MCP
            <span className="pill pill-clean">read-only + draft</span>
          </h2>
          <span className="muted-text">
            Prefijo <code className="mono">ctk_…</code> · SHA-256 · Revocable al instante
          </span>
        </div>

        <form className="policy-form" onSubmit={handleSubmit}>
          <div className="keys-form-grid">
            <label className="field">
              <span className="field-label">Etiqueta de la Clave *</span>
              <input
                type="text"
                className="input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Claude Desktop — Tesorería Andino"
                minLength={2}
                maxLength={120}
                required
              />
            </label>

            <label className="field">
              <span className="field-label">Expiración</span>
              <select
                className="select"
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
              >
                {EXPIRY_PRESETS.map((opt) => (
                  <option key={opt.value || 'never'} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="field">
              <span className="field-label">Permisos (Scopes)</span>
              <div className="keys-scope-checks">
                <label className="policy-checkbox-label">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={scopeRead}
                    onChange={(e) => setScopeRead(e.target.checked)}
                  />
                  <code className="mono">mcp:read</code> (consultas)
                </label>
                <label className="policy-checkbox-label">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={scopeDraft}
                    onChange={(e) => setScopeDraft(e.target.checked)}
                  />
                  <code className="mono">mcp:draft</code> (borradores HMAC)
                </label>
              </div>
            </div>
          </div>

          <div className="form-row" style={{ justifyContent: 'space-between' }}>
            <span className="muted-text">
              El secreto completo solo se muestra una vez al crearse; Cotejo guarda únicamente su
              hash SHA-256.
            </span>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={createMutation.isPending || !canCreate}
            >
              {createMutation.isPending ? 'Generando clave…' : 'Crear clave MCP'}
            </button>
          </div>
        </form>
      </section>

      {/* One-Time Raw Key Reveal Box */}
      {createdKey && (
        <section
          className="alert alert-draft keys-reveal-box"
          role="region"
          aria-label="Clave MCP recién generada (única visualización)"
        >
          <div className="alert-head">
            <div className="form-row">
              <h3 className="alert-title">
                Clave generada: {createdKey.label} — Copia ahora (se muestra una sola vez)
              </h3>
              <span className="pill pill-clean">ACTIVA</span>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setCreatedKey(null)}
            >
              Entendido, ocultar clave
            </button>
          </div>

          <div className="keys-secret-row">
            <code className="keys-raw-secret mono" data-testid="created-raw-key">
              {createdKey.rawKey}
            </code>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleCopy(createdKey.rawKey, 'rawKey')}
            >
              {copiedTarget === 'rawKey' ? 'Clave copiada ✓' : 'Copiar clave'}
            </button>
          </div>

          <div className="keys-snippet-block">
            <div className="alert-head" style={{ marginBottom: 6 }}>
              <span className="field-label">
                Configuración lista para pegar (Claude / Gemini / Codex — Streamable HTTP MCP)
              </span>
              <button
                type="button"
                className="btn btn-sm btn-success"
                onClick={() => void handleCopy(activeSnippet, 'snippet')}
              >
                {copiedTarget === 'snippet'
                  ? 'Config MCP copiada ✓'
                  : 'Copiar config MCP para Claude / Gemini / Codex'}
              </button>
            </div>
            <pre className="payload-pre">{activeSnippet}</pre>
          </div>
        </section>
      )}

      {statusMessage && !createdKey && (
        <div
          className={`alert ${
            statusMessage.kind === 'error' ? 'alert-danger' : 'alert-success'
          }`}
          role={statusMessage.kind === 'error' ? 'alert' : 'status'}
          style={{ marginBottom: 0 }}
        >
          <div className="alert-head">
            <h4 className="alert-title">
              {statusMessage.kind === 'error' ? 'Error en Claves MCP' : 'Operación completada'}
            </h4>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setStatusMessage(null)}
            >
              Cerrar
            </button>
          </div>
          <p style={{ margin: 0 }}>{statusMessage.text}</p>
        </div>
      )}

      {/* Existing Keys Table */}
      <section className="panel" aria-label="Listado de claves MCP de la entidad activa">
        <div className="panel-header">
          <h2 className="panel-title">Claves MCP de la Entidad Actual ({keys.length})</h2>
          <span className="muted-text">
            Aisladas por <code className="mono">(tenantId, legalEntityId)</code>
          </span>
        </div>

        {keysQuery.isLoading && (
          <p className="muted-text" style={{ padding: '14px 16px', margin: 0 }}>
            Cargando claves MCP…
          </p>
        )}

        {keysQuery.isError && (
          <div className="alert alert-danger" role="alert" style={{ margin: 16 }}>
            <div className="alert-head">
              <h3 className="alert-title">No se pudieron cargar las claves MCP</h3>
            </div>
            <p style={{ margin: 0 }}>{(keysQuery.error as Error).message}</p>
          </div>
        )}

        {!keysQuery.isLoading && !keysQuery.isError && (
          <div className="table-wrap" style={{ border: 'none', borderRadius: 0 }}>
            <table className="cotejo-table">
              <thead>
                <tr>
                  <th>Etiqueta</th>
                  <th>Prefijo</th>
                  <th>Estado</th>
                  <th>Scopes</th>
                  <th>Creada</th>
                  <th>Expira</th>
                  <th>Revocada</th>
                  <th>Acción</th>
                </tr>
              </thead>
              <tbody>
                {keys.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="empty-state">
                      No hay claves MCP emitidas para esta entidad legal. Crea tu primera clave
                      arriba para conectar Claude, Gemini o Codex en modo solo lectura.
                    </td>
                  </tr>
                ) : (
                  keys.map((key) => (
                    <ApiKeyRow
                      key={key.id}
                      item={key}
                      revoking={revokeMutation.isPending && revokeMutation.variables === key.id}
                      onRevoke={() => {
                        setStatusMessage(null);
                        revokeMutation.mutate(key.id);
                      }}
                    />
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Redacted Quick-Connect Reference Snippet (visible after dismissing one-time key) */}
      {!createdKey && (
        <section className="panel" aria-label="Plantilla de configuración MCP">
          <div className="panel-header">
            <h2 className="panel-title">
              Plantilla de Configuración MCP (Claude / Gemini / Codex)
            </h2>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleCopy(activeSnippet, 'placeholder')}
            >
              {copiedTarget === 'placeholder'
                ? 'Plantilla copiada ✓'
                : 'Copiar config MCP para Claude / Gemini / Codex'}
            </button>
          </div>
          <div style={{ padding: '12px 16px 16px' }}>
            <p className="muted-text" style={{ margin: '0 0 8px' }}>
              Reemplaza <code className="mono">{REDACTED_MCP_KEY_PLACEHOLDER}</code> con tu clave{' '}
              <code className="mono">ctk_…</code> recién emitida. Herramientas disponibles:{' '}
              <code className="mono">check_cession</code>,{' '}
              <code className="mono">check_reconciliation</code>,{' '}
              <code className="mono">get_exception_queue</code>,{' '}
              <code className="mono">get_reconciliation_queue</code>,{' '}
              <code className="mono">get_audit_pack</code>,{' '}
              <code className="mono">list_policies</code>,{' '}
              <code className="mono">propose_decision_draft</code>.
            </p>
            <pre className="payload-pre">{activeSnippet}</pre>
          </div>
        </section>
      )}

      <details className="card">
        <summary>Configuración avanzada (Seguridad / Vault)</summary>
        <VaultPanel activeEntityName={activeEntityName} activeEntityRut={activeEntityRut} />
      </details>
    </div>
  );
}

function ApiKeyRow({
  item,
  revoking,
  onRevoke,
}: {
  item: McpApiKeySummary;
  revoking: boolean;
  onRevoke: () => void;
}) {
  const status = getMcpApiKeyStatus(item);

  return (
    <tr className={status !== 'active' ? 'key-row-inactive' : undefined}>
      <td>
        <strong>{item.label}</strong>
      </td>
      <td>
        <code className="mono keys-prefix-chip">{item.keyPrefix}…</code>
      </td>
      <td>
        {status === 'active' && <span className="pill pill-clean">ACTIVA</span>}
        {status === 'revoked' && <span className="pill pill-exception">REVOCADA</span>}
        {status === 'expired' && <span className="pill pill-missing">EXPIRADA</span>}
      </td>
      <td>
        <div className="form-row">
          {item.scopes.map((scope) => (
            <span key={scope} className="criteria-chip mono">
              {scope}
            </span>
          ))}
        </div>
      </td>
      <td>
        <span className="mono muted-text">{formatShortTimestamp(item.createdAt)}</span>
      </td>
      <td>
        <span className="mono muted-text">
          {item.expiresAt ? formatShortTimestamp(item.expiresAt) : 'Sin vencimiento'}
        </span>
      </td>
      <td>
        <span className="mono muted-text">
          {item.revokedAt ? formatShortTimestamp(item.revokedAt) : '—'}
        </span>
      </td>
      <td>
        {status === 'active' ? (
          <button
            type="button"
            className="btn btn-sm btn-outline-danger"
            disabled={revoking}
            onClick={onRevoke}
          >
            {revoking ? 'Revocando…' : 'Revocar'}
          </button>
        ) : (
          <span className="muted-text mono">—</span>
        )}
      </td>
    </tr>
  );
}
