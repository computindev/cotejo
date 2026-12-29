import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ui-sdk/react/collapsible';
import {
  ApiError,
  VAULT_PROVIDER_PRESETS,
  confirmVaultWiden,
  createVaultCredential,
  describeVaultError,
  fetchServerHealth,
  fetchVaultCredentials,
  narrowVaultCredential,
  parseCommaSeparatedList,
  requestVaultWiden,
  revokeVaultCredential,
} from './api';
import { VaultCredentialCard } from './VaultCredentialCard';
import { UiSelect } from './ui/controls';

export interface VaultPanelProps {
  activeEntityName?: string | undefined;
  activeEntityRut?: string | null | undefined;
}

const DEFAULT_PROVIDER_PRESET = VAULT_PROVIDER_PRESETS[0]!;

function formatVaultMutationError(err: unknown): string {
  if (err instanceof ApiError) {
    return `${err.code}: ${describeVaultError(err.code)}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function VaultPanel({ activeEntityName, activeEntityRut }: VaultPanelProps) {
  const queryClient = useQueryClient();
  const [forceProbeVault, setForceProbeVault] = useState(false);

  const [provider, setProvider] = useState(DEFAULT_PROVIDER_PRESET.value);
  const [label, setLabel] = useState('');
  const [hostsText, setHostsText] = useState(DEFAULT_PROVIDER_PRESET.defaultHosts);
  const [opsText, setOpsText] = useState(DEFAULT_PROVIDER_PRESET.defaultOps);
  const [expiresAtInput, setExpiresAtInput] = useState('');
  const [secretPayload, setSecretPayload] = useState('');
  const [createOpen, setCreateOpen] = useState(false);

  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const healthQuery = useQuery({
    queryKey: ['serverHealth'],
    queryFn: fetchServerHealth,
    staleTime: 60_000,
    retry: false,
  });

  const serverExplicitlyUnconfigured =
    healthQuery.data?.vaultConfigured === false && !forceProbeVault;

  const vaultQuery = useQuery({
    queryKey: ['vaultCredentials'],
    queryFn: fetchVaultCredentials,
    enabled: !healthQuery.isLoading && !serverExplicitlyUnconfigured,
    retry: false,
  });

  const createMutation = useMutation({
    mutationFn: createVaultCredential,
    onSuccess: (created) => {
      setLabel('');
      setSecretPayload('');
      setExpiresAtInput('');
      setCreateOpen(false);
      setStatusMessage({
        kind: 'success',
        text: `Credencial "${created.label}" (${created.provider}) cifrada con clave pública RSA-OAEP (seq #${created.lock.seq}). El servidor nunca almacena ni devuelve texto plano.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
    },
    onError: (err) => {
      setStatusMessage({ kind: 'error', text: formatVaultMutationError(err) });
    },
  });

  const narrowMutation = useMutation({
    mutationFn: (vars: {
      credentialId: string;
      hosts: string[];
      operations: string[];
      expiresAt: string | null;
      reason?: string;
    }) =>
      narrowVaultCredential(vars.credentialId, {
        policy: {
          hosts: vars.hosts,
          operations: vars.operations,
          expiresAt: vars.expiresAt,
        },
        ...(vars.reason ? { reason: vars.reason } : {}),
      }),
    onSuccess: (updated) => {
      setStatusMessage({
        kind: 'success',
        text: `Política de "${updated.label}" estrechada monotónicamente (seq #${updated.lock.seq}).`,
      });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
    },
    onError: (err) => {
      setStatusMessage({ kind: 'error', text: formatVaultMutationError(err) });
    },
  });

  const widenRequestMutation = useMutation({
    mutationFn: (vars: {
      credentialId: string;
      hosts: string[];
      operations: string[];
      expiresAt: string | null;
      reason: string;
    }) =>
      requestVaultWiden(vars.credentialId, {
        proposedPolicy: {
          hosts: vars.hosts,
          operations: vars.operations,
          expiresAt: vars.expiresAt,
        },
        reason: vars.reason,
      }),
    onSuccess: (updated) => {
      setStatusMessage({
        kind: 'success',
        text: `Solicitud de ampliación registrada para "${updated.label}" (CAS seq #${updated.lock.pendingWidenSeq ?? updated.lock.seq}). Requiere confirmación explícita de owner/admin.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
    },
    onError: (err) => {
      setStatusMessage({ kind: 'error', text: formatVaultMutationError(err) });
    },
  });

  const confirmWidenMutation = useMutation({
    mutationFn: (vars: { credentialId: string; baseSeq: number; reason?: string }) =>
      confirmVaultWiden(vars.credentialId, {
        baseSeq: vars.baseSeq,
        ...(vars.reason ? { reason: vars.reason } : {}),
      }),
    onSuccess: (updated) => {
      setStatusMessage({
        kind: 'success',
        text: `Ampliación confirmada con CAS para "${updated.label}" (nuevo seq #${updated.lock.seq}).`,
      });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
    },
    onError: (err) => {
      setStatusMessage({ kind: 'error', text: formatVaultMutationError(err) });
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (vars: { credentialId: string; reason: string }) =>
      revokeVaultCredential(vars.credentialId, vars.reason),
    onSuccess: (updated) => {
      setStatusMessage({
        kind: 'success',
        text: `Credencial "${updated.label}" revocada de forma terminal (seq #${updated.lock.seq}) y ciphertext eliminado.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
    },
    onError: (err) => {
      setStatusMessage({ kind: 'error', text: formatVaultMutationError(err) });
    },
  });

  const isNotConfigured =
    serverExplicitlyUnconfigured ||
    (vaultQuery.data !== undefined && !vaultQuery.data.configured);

  const credentials = vaultQuery.data?.configured ? vaultQuery.data.credentials : [];

  const counts = useMemo(() => {
    let active = 0;
    let revoked = 0;
    let pendingWiden = 0;
    for (const cred of credentials) {
      if (cred.status === 'revoked' || cred.lock.revoked) {
        revoked += 1;
      } else {
        active += 1;
        if (cred.lock.pendingWidenSeq !== null && cred.lock.pendingWidenSeq !== undefined) {
          pendingWiden += 1;
        }
      }
    }
    return { active, revoked, pendingWiden };
  }, [credentials]);

  const parsedHosts = useMemo(() => parseCommaSeparatedList(hostsText), [hostsText]);
  const parsedOps = useMemo(() => parseCommaSeparatedList(opsText), [opsText]);

  const canCreate =
    provider.trim().length >= 2 &&
    label.trim().length >= 2 &&
    secretPayload.trim().length >= 1 &&
    parsedHosts.length > 0 &&
    parsedOps.length > 0;

  const handleProviderChange = (nextProvider: string) => {
    setProvider(nextProvider);
    const preset = VAULT_PROVIDER_PRESETS.find((p) => p.value === nextProvider);
    if (preset) {
      setHostsText(preset.defaultHosts);
      setOpsText(preset.defaultOps);
    }
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    setStatusMessage(null);

    let expiresAt: string | null = null;
    if (expiresAtInput.trim().length > 0) {
      const parsedDate = new Date(expiresAtInput);
      if (Number.isNaN(parsedDate.getTime())) {
        setStatusMessage({
          kind: 'error',
          text: 'Fecha de expiración inválida; usa un formato ISO/fecha válido o déjala vacía.',
        });
        return;
      }
      expiresAt = parsedDate.toISOString();
    }

    createMutation.mutate({
      provider: provider.trim(),
      label: label.trim(),
      secretPayload: secretPayload.trim(),
      policy: {
        hosts: parsedHosts,
        operations: parsedOps,
        expiresAt,
      },
    });
  };

  return (
    <Collapsible
      open={createOpen}
      onOpenChange={setCreateOpen}
      render={<section className="panel vault-section" aria-label="Bóveda de Credenciales" />}
    >
      <div className="panel-header">
        <div className="form-row">
          <h2 className="panel-title">
            Bóveda de Credenciales
            <span className="pill pill-clean">RSA-OAEP · Solo Metadatos</span>
          </h2>
          {activeEntityName && (
            <span className="entity-badge mono">
              {activeEntityName}
              {activeEntityRut ? ` · ${activeEntityRut}` : ''}
            </span>
          )}
        </div>
        {!isNotConfigured && (
          <CollapsibleTrigger className="btn btn-sm btn-primary">
            {createOpen ? 'Ocultar formulario' : 'Registrar credencial cifrada'}
          </CollapsibleTrigger>
        )}
      </div>

      <div className="vault-body">
        <p className="guardrail-copy">
          Las credenciales bancarias y tributarias se envuelven con{' '}
          <strong>RSA-OAEP + AES-256-GCM</strong> en el servidor HTTP (solo clave pública; jamás
          descifra ni devuelve ciphertext). Los permisos siguen el protocolo monotónico{' '}
          <strong>Bloqueo de credenciales</strong>: estrechar (<code className="mono">narrow</code>) es libre en
          subconjunto, ampliar (<code className="mono">widen-confirm</code>) exige{' '}
          <code className="mono">owner/admin</code> + CAS exacto (<code className="mono">baseSeq</code>
          ), y revocar (<code className="mono">revoke</code>) es terminal.
        </p>

        {statusMessage && (
          <div
            className={`alert ${
              statusMessage.kind === 'error' ? 'alert-danger' : 'alert-success'
            }`}
            role={statusMessage.kind === 'error' ? 'alert' : 'status'}
            style={{ marginBottom: 0 }}
          >
            <div className="alert-head">
              <h3 className="alert-title">
                {statusMessage.kind === 'error'
                  ? 'Operación de Bóveda rechazada'
                  : 'Bóveda actualizada'}
              </h3>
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

        {isNotConfigured ? (
          <div
            className="alert alert-guardrail vault-unconfigured-box"
            role="status"
            aria-label="Estado de la Bóveda de Credenciales"
          >
            <div className="alert-head">
              <div className="form-row">
                <h3 className="alert-title">
                  Bóveda en modo fail-closed (<code className="mono">503 VAULT_NOT_CONFIGURED</code>)
                </h3>
                <span className="pill pill-missing">NO CONFIGURADA</span>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setForceProbeVault(true);
                  void queryClient.invalidateQueries({ queryKey: ['serverHealth'] });
                  void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
                }}
              >
                Verificar disponibilidad
              </button>
            </div>
            <p className="guardrail-copy">
              Este servidor no tiene habilitado el puerto <code className="mono">VaultServicePort</code>{' '}
              (esquema <code className="mono">vault.*</code> + clave pública RSA-OAEP). Todas las rutas{' '}
              <code className="mono">/api/vault/credentials*</code> rechazan peticiones de forma segura
              hasta que el despliegue configure el almacén aislado.
            </p>
          </div>
        ) : (
          <>
            <div className="vault-kpi-strip">
              <div className="kpi-card">
                <span className="kpi-label">Credenciales Activas</span>
                <span className="kpi-value success">{counts.active}</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Ampliaciones Pendientes (CAS)</span>
                <span className="kpi-value warning">{counts.pendingWiden}</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">Revocadas (Terminales)</span>
                <span className="kpi-value danger">{counts.revoked}</span>
              </div>
            </div>

            <CollapsiblePanel>
              <form
                className="vault-create-form"
                onSubmit={handleCreateSubmit}
                aria-label="Registrar nueva credencial en la bóveda"
              >
                <div className="policy-form-grid">
                  <UiSelect
                    label="Proveedor *"
                    value={provider}
                    onValueChange={handleProviderChange}
                    options={VAULT_PROVIDER_PRESETS}
                  />

                  <label className="field">
                    <span className="field-label">Etiqueta *</span>
                    <input
                      type="text"
                      className="input"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder="Banco de Chile — Cuenta Corriente CLP"
                      minLength={2}
                      maxLength={160}
                      required
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Expiración (opcional)</span>
                    <input
                      type="datetime-local"
                      className="input"
                      value={expiresAtInput}
                      onChange={(e) => setExpiresAtInput(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Hosts permitidos (separados por coma) *</span>
                    <input
                      type="text"
                      className="input mono"
                      value={hostsText}
                      onChange={(e) => setHostsText(e.target.value)}
                      placeholder="api.bancochile.cl"
                      required
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Operaciones permitidas *</span>
                    <input
                      type="text"
                      className="input mono"
                      value={opsText}
                      onChange={(e) => setOpsText(e.target.value)}
                      placeholder="bank:pull_movements"
                      required
                    />
                  </label>

                  <label className="field policy-field-wide">
                    <span className="field-label">
                      Payload secreto (PEM / JSON / token — cifrado al vuelo, nunca recuperable vía HTTP) *
                    </span>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={secretPayload}
                      onChange={(e) => setSecretPayload(e.target.value)}
                      placeholder="Pega aquí el secreto o certificado PEM/JSON para cifrado con clave pública RSA-OAEP…"
                      required
                    />
                  </label>
                </div>

                <div className="form-row" style={{ justifyContent: 'space-between' }}>
                  <span className="muted-text">
                    Requiere rol <code className="mono">owner</code>,{' '}
                    <code className="mono">admin</code> o <code className="mono">cfo</code> + CSRF.
                  </span>
                  <div className="form-row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setSecretPayload('');
                        setCreateOpen(false);
                      }}
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={createMutation.isPending || !canCreate}
                    >
                      {createMutation.isPending ? 'Cifrando…' : 'Guardar credencial cifrada'}
                    </button>
                  </div>
                </div>
              </form>
            </CollapsiblePanel>

            {vaultQuery.isLoading && (
              <p className="muted-text" style={{ margin: 0 }}>
                Cargando metadatos de la bóveda…
              </p>
            )}

            {vaultQuery.isError && (
              <div className="alert alert-danger" role="alert" style={{ marginBottom: 0 }}>
                <div className="alert-head">
                  <h3 className="alert-title">No se pudo consultar la bóveda</h3>
                </div>
                <p style={{ margin: 0 }}>{formatVaultMutationError(vaultQuery.error)}</p>
              </div>
            )}

            {!vaultQuery.isLoading && !vaultQuery.isError && credentials.length === 0 && (
              <p className="empty-state" style={{ padding: '18px 12px' }}>
                No hay credenciales registradas en la bóveda para esta entidad legal.
              </p>
            )}

            {!vaultQuery.isLoading && !vaultQuery.isError && credentials.length > 0 && (
              <div className="vault-grid">
                {credentials.map((cred) => (
                  <VaultCredentialCard
                    key={cred.id}
                    credential={cred}
                    busy={
                      narrowMutation.isPending ||
                      widenRequestMutation.isPending ||
                      confirmWidenMutation.isPending ||
                      revokeMutation.isPending
                    }
                    onNarrow={(hosts, operations, expiresAt, reason) => {
                      setStatusMessage(null);
                      return narrowMutation.mutateAsync({
                        credentialId: cred.id,
                        hosts,
                        operations,
                        expiresAt,
                        ...(reason ? { reason } : {}),
                      });
                    }}
                    onRequestWiden={(hosts, operations, expiresAt, reason) => {
                      setStatusMessage(null);
                      return widenRequestMutation.mutateAsync({
                        credentialId: cred.id,
                        hosts,
                        operations,
                        expiresAt,
                        reason,
                      });
                    }}
                    onConfirmWiden={(baseSeq, reason) => {
                      setStatusMessage(null);
                      return confirmWidenMutation.mutateAsync({
                        credentialId: cred.id,
                        baseSeq,
                        ...(reason ? { reason } : {}),
                      });
                    }}
                    onRevoke={(reason) => {
                      setStatusMessage(null);
                      return revokeMutation.mutateAsync({ credentialId: cred.id, reason });
                    }}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Collapsible>
  );
}
