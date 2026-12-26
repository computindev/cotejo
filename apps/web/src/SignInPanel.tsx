import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { signInWithEmail } from './api';

export interface SignInPanelProps {
  onSignedIn?: () => void;
}

const DEMO_EMAIL = 'cfo@grupoandino.cl';
const DEMO_PASS_HINT = 'CotejoDemo2026!';

export function SignInPanel({ onSignedIn }: SignInPanelProps) {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState(DEMO_EMAIL);
  const [password, setPassword] = useState('');

  const signInMutation = useMutation({
    mutationFn: () => signInWithEmail(email, password),
    onSuccess: async () => {
      setPassword('');
      await queryClient.invalidateQueries({ queryKey: ['session'] });
      await queryClient.invalidateQueries({ queryKey: ['queue'] });
      await queryClient.invalidateQueries({ queryKey: ['policies'] });
      await queryClient.invalidateQueries({ queryKey: ['audit'] });
      onSignedIn?.();
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    signInMutation.mutate();
  };

  return (
    <section className="auth-card" aria-label="Inicio de sesión autenticado">
      <div className="auth-card-head">
        <span className="cotejo-env-pill">PostgreSQL 17 · Better-auth · FORCE RLS</span>
        <h2 className="auth-card-title">Iniciar sesión en Cotejo</h2>
        <p className="cotejo-subtitle">
          Autenticación local por cookie <code className="mono">httpOnly</code> con aislamiento
          estricto por empresa (RUT) en PostgreSQL 17.
        </p>
      </div>

      <form className="auth-form" onSubmit={handleSubmit}>
        <label className="field">
          <span className="field-label">Correo corporativo</span>
          <input
            type="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={DEMO_EMAIL}
            autoComplete="email"
            required
          />
        </label>

        <label className="field">
          <span className="field-label">Contraseña</span>
          <input
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••••••"
            autoComplete="current-password"
            required
          />
        </label>

        <div className="auth-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={signInMutation.isPending || !email.trim() || !password}
          >
            {signInMutation.isPending ? 'Autenticando…' : 'Iniciar sesión'}
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setEmail(DEMO_EMAIL);
              setPassword(DEMO_PASS_HINT);
            }}
          >
            Rellenar demo local ({DEMO_EMAIL})
          </button>
        </div>

        {signInMutation.isError && (
          <div className="alert alert-danger" role="alert" style={{ marginBottom: 0 }}>
            <div className="alert-head">
              <h3 className="alert-title">No se pudo iniciar sesión</h3>
            </div>
            <p style={{ margin: 0 }}>{(signInMutation.error as Error).message}</p>
          </div>
        )}
      </form>

      <div className="auth-demo-hint">
        <strong>Entorno local (pnpm dev:seed):</strong> usuario{' '}
        <code className="mono">{DEMO_EMAIL}</code> · contraseña{' '}
        <code className="mono">{DEMO_PASS_HINT}</code> (con acceso multi-RUT a{' '}
        <em>Andino Logistica SpA</em> y <em>Andino Inmobiliaria Ltda</em>).
      </div>
    </section>
  );
}
