import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@ui-sdk/react/dialog';
import { parseCommaSeparatedList, type VaultCredentialMetadata } from './api';
import { formatShortTimestamp } from './CoveragePill';

export interface VaultCredentialCardProps {
  credential: VaultCredentialMetadata;
  busy: boolean;
  onNarrow: (
    hosts: string[],
    operations: string[],
    expiresAt: string | null,
    reason?: string,
  ) => Promise<unknown>;
  onRequestWiden: (
    hosts: string[],
    operations: string[],
    expiresAt: string | null,
    reason: string,
  ) => Promise<unknown>;
  onConfirmWiden: (baseSeq: number, reason?: string) => Promise<unknown>;
  onRevoke: (reason: string) => Promise<unknown>;
}

export function VaultCredentialCard({
  credential,
  busy,
  onNarrow,
  onRequestWiden,
  onConfirmWiden,
  onRevoke,
}: VaultCredentialCardProps) {
  const [hostsDraft, setHostsDraft] = useState(credential.lock.policy.hosts.join(', '));
  const [opsDraft, setOpsDraft] = useState(credential.lock.policy.operations.join(', '));
  const [reasonDraft, setReasonDraft] = useState('');
  const [dialogError, setDialogError] = useState<string | null>(null);

  const isRevoked = credential.status === 'revoked' || credential.lock.revoked;
  const pendingSeq = credential.lock.pendingWidenSeq ?? null;

  const resetDrafts = () => {
    setHostsDraft(credential.lock.policy.hosts.join(', '));
    setOpsDraft(credential.lock.policy.operations.join(', '));
    setReasonDraft('');
    setDialogError(null);
  };

  const runAction = async (fn: () => Promise<unknown>) => {
    setDialogError(null);
    try {
      await fn();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  return (
    <article
      className={`vault-card ${isRevoked ? 'is-revoked' : ''}`}
      data-testid={`vault-card-${credential.id}`}
    >
      <div className="vault-card-head">
        <div className="policy-card-identity">
          <div className="form-row">
            <h3 className="policy-rule-key">{credential.label}</h3>
            <span className="criteria-chip mono">{credential.provider}</span>
            {isRevoked ? (
              <span className="pill pill-exception">REVOCADA</span>
            ) : (
              <span className="pill pill-clean">ACTIVA</span>
            )}
            <span className="pill pill-version mono">
              seq #{credential.lock.seq} · {credential.lock.lastEventKind}
            </span>
            {pendingSeq !== null && !isRevoked && (
              <span className="pill pill-policy-propose mono">
                WIDEN PENDIENTE (CAS #{pendingSeq})
              </span>
            )}
          </div>
          <span className="muted-text mono">
            Creada por {credential.createdBy} · Actualizada{' '}
            {formatShortTimestamp(credential.updatedAt)} · Expira:{' '}
            {credential.lock.policy.expiresAt
              ? formatShortTimestamp(credential.lock.policy.expiresAt)
              : 'Sin vencimiento'}
          </span>
        </div>

        {!isRevoked && (
          <div className="form-row">
            <Dialog onOpenChange={(open) => { if (open) resetDrafts(); }}>
              <DialogTrigger className="btn btn-sm" disabled={busy}>
                Estrechar (Narrow)
              </DialogTrigger>
              <DialogBackdrop className="sheet-back" />
              <DialogContent className="alert-dialog vault-modal">
                <DialogTitle className="section-title">
                  Estrechar alcance de &ldquo;{credential.label}&rdquo;
                </DialogTitle>
                <DialogDescription className="muted-text">
                  Elimina hosts u operaciones en subconjunto estricto para reducir el privilegio de
                  esta credencial.
                </DialogDescription>
                <div className="policy-form-grid">
                  <label className="field">
                    <span className="field-label">Hosts (subconjunto)</span>
                    <input
                      type="text"
                      className="input mono"
                      value={hostsDraft}
                      onChange={(e) => setHostsDraft(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Operaciones (subconjunto)</span>
                    <input
                      type="text"
                      className="input mono"
                      value={opsDraft}
                      onChange={(e) => setOpsDraft(e.target.value)}
                    />
                  </label>
                  <label className="field policy-field-wide">
                    <span className="field-label">Motivo (opcional)</span>
                    <input
                      type="text"
                      className="input"
                      value={reasonDraft}
                      onChange={(e) => setReasonDraft(e.target.value)}
                      placeholder="Restringir solo a cartolas"
                    />
                  </label>
                </div>
                {dialogError && (
                  <p className="error-text" role="alert">
                    {dialogError}
                  </p>
                )}
                <div className="button-row">
                  <DialogClose className="btn btn-sm btn-ghost" disabled={busy}>
                    Cancelar
                  </DialogClose>
                  <DialogClose
                    className="btn btn-sm btn-primary"
                    disabled={busy}
                    action={() =>
                      runAction(() =>
                        onNarrow(
                          parseCommaSeparatedList(hostsDraft),
                          parseCommaSeparatedList(opsDraft),
                          credential.lock.policy.expiresAt,
                          reasonDraft.trim() || undefined,
                        ),
                      )
                    }
                  >
                    Confirmar estrechamiento
                  </DialogClose>
                </div>
              </DialogContent>
            </Dialog>

            <Dialog onOpenChange={(open) => { if (open) resetDrafts(); }}>
              <DialogTrigger className="btn btn-sm" disabled={busy}>
                Solicitar ampliación
              </DialogTrigger>
              <DialogBackdrop className="sheet-back" />
              <DialogContent className="alert-dialog vault-modal">
                <DialogTitle className="section-title">
                  Solicitar ampliación para &ldquo;{credential.label}&rdquo;
                </DialogTitle>
                <DialogDescription className="muted-text">
                  Propone nuevos hosts u operaciones dentro del manifiesto del proveedor. Quedará
                  pendiente hasta confirmación <code className="mono">owner/admin</code>.
                </DialogDescription>
                <div className="policy-form-grid">
                  <label className="field">
                    <span className="field-label">Hosts propuestos</span>
                    <input
                      type="text"
                      className="input mono"
                      value={hostsDraft}
                      onChange={(e) => setHostsDraft(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Operaciones propuestas</span>
                    <input
                      type="text"
                      className="input mono"
                      value={opsDraft}
                      onChange={(e) => setOpsDraft(e.target.value)}
                    />
                  </label>
                  <label className="field policy-field-wide">
                    <span className="field-label">Justificación *</span>
                    <input
                      type="text"
                      className="input"
                      value={reasonDraft}
                      onChange={(e) => setReasonDraft(e.target.value)}
                      placeholder="Habilitar refresh OAuth en horario hábil"
                    />
                  </label>
                </div>
                {dialogError && (
                  <p className="error-text" role="alert">
                    {dialogError}
                  </p>
                )}
                <div className="button-row">
                  <DialogClose className="btn btn-sm btn-ghost" disabled={busy}>
                    Cancelar
                  </DialogClose>
                  <DialogClose
                    className="btn btn-sm btn-primary"
                    disabled={busy || reasonDraft.trim().length < 3}
                    action={() =>
                      runAction(() =>
                        onRequestWiden(
                          parseCommaSeparatedList(hostsDraft),
                          parseCommaSeparatedList(opsDraft),
                          credential.lock.policy.expiresAt,
                          reasonDraft.trim(),
                        ),
                      )
                    }
                  >
                    Registrar solicitud de ampliación
                  </DialogClose>
                </div>
              </DialogContent>
            </Dialog>

            {pendingSeq !== null && (
              <AlertDialog onOpenChange={(open) => { if (open) resetDrafts(); }}>
                <AlertDialogTrigger className="btn btn-sm btn-warning" disabled={busy}>
                  Confirmar ampliación (CAS #{pendingSeq})
                </AlertDialogTrigger>
                <AlertDialogBackdrop className="sheet-back" />
                <AlertDialogContent className="alert-dialog vault-modal">
                  <AlertDialogTitle className="section-title">
                    Confirmación humana explícita — CAS seq #{pendingSeq}
                  </AlertDialogTitle>
                  <AlertDialogDescription className="muted-text">
                    Solo usuarios con rol <code className="mono">owner</code> o{' '}
                    <code className="mono">admin</code> pueden confirmar esta ampliación. Si
                    ocurrió algún estrechamiento intermedio, el servidor rechazará con{' '}
                    <code className="mono">409 VAULT_STALE_WIDEN_CAS</code>.
                  </AlertDialogDescription>
                  <label className="field">
                    <span className="field-label">Nota de aprobación humana (opcional)</span>
                    <input
                      type="text"
                      className="input"
                      value={reasonDraft}
                      onChange={(e) => setReasonDraft(e.target.value)}
                      placeholder="Nota de aprobación humana (opcional)"
                    />
                  </label>
                  {dialogError && (
                    <p className="error-text" role="alert">
                      {dialogError}
                    </p>
                  )}
                  <div className="button-row">
                    <AlertDialogClose className="btn btn-sm btn-ghost" disabled={busy}>
                      Cancelar
                    </AlertDialogClose>
                    <AlertDialogClose
                      className="btn btn-sm btn-warning"
                      disabled={busy}
                      action={() =>
                        runAction(() =>
                          onConfirmWiden(pendingSeq, reasonDraft.trim() || undefined),
                        )
                      }
                    >
                      Confirmar ampliación (baseSeq={pendingSeq})
                    </AlertDialogClose>
                  </div>
                </AlertDialogContent>
              </AlertDialog>
            )}

            <AlertDialog onOpenChange={(open) => { if (open) resetDrafts(); }}>
              <AlertDialogTrigger className="btn btn-sm btn-outline-danger" disabled={busy}>
                Revocar
              </AlertDialogTrigger>
              <AlertDialogBackdrop className="sheet-back" />
              <AlertDialogContent className="alert-dialog vault-modal">
                <AlertDialogTitle className="section-title">
                  Revocar &ldquo;{credential.label}&rdquo;
                </AlertDialogTitle>
                <AlertDialogDescription className="muted-text">
                  La revocación es terminal e irreversible: elimina permanentemente el ciphertext en
                  la bóveda y bloquea cualquier uso o ampliación futura.
                </AlertDialogDescription>
                <label className="field">
                  <span className="field-label">Motivo de revocación</span>
                  <input
                    type="text"
                    className="input"
                    value={reasonDraft}
                    onChange={(e) => setReasonDraft(e.target.value)}
                    placeholder="Motivo de revocación (ej. rotación de certificado)"
                  />
                </label>
                {dialogError && (
                  <p className="error-text" role="alert">
                    {dialogError}
                  </p>
                )}
                <div className="button-row">
                  <AlertDialogClose className="btn btn-sm btn-ghost" disabled={busy}>
                    Cancelar
                  </AlertDialogClose>
                  <AlertDialogClose
                    className="btn btn-sm btn-danger"
                    disabled={busy}
                    action={() =>
                      runAction(() =>
                        onRevoke(reasonDraft.trim() || 'Revocada manualmente desde consola web'),
                      )
                    }
                  >
                    Confirmar revocación irreversible
                  </AlertDialogClose>
                </div>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        )}
      </div>

      <div className="vault-policy-meta">
        <div>
          <span className="field-label">Hosts permitidos</span>
          <div className="policy-chip-row" style={{ marginTop: 4 }}>
            {credential.lock.policy.hosts.map((host) => (
              <span key={host} className="criteria-chip mono">
                {host}
              </span>
            ))}
          </div>
        </div>
        <div>
          <span className="field-label">Operaciones permitidas</span>
          <div className="policy-chip-row" style={{ marginTop: 4 }}>
            {credential.lock.policy.operations.map((op) => (
              <span key={op} className="criteria-chip mono">
                {op}
              </span>
            ))}
          </div>
        </div>
      </div>
    </article>
  );
}
