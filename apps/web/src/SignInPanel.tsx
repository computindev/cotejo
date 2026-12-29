import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchServerHealth, signInWithEmail } from './api';
import { describeError } from './copy-es';

const DEMO_EMAIL = 'cfo@grupoandino.cl';
const DEMO_PASS_HINT = 'CotejoDemo2026!';

export function SignInPanel() {
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const healthQuery = useQuery({ queryKey: ['health'], queryFn: fetchServerHealth, retry: false });
  const demoMode = healthQuery.data?.demoMode === true;

  const signInMutation = useMutation({
    mutationFn: () => signInWithEmail(email, password),
    onSuccess: () => {
      setPassword('');
      // Reset, not invalidate: the previous user's cached rows must never show.
      return queryClient.resetQueries();
    },
  });

  return (
    <section className="auth-card" aria-label="Inicio de sesión">
      <div className="auth-card-head">
        <strong className="app-brand" aria-hidden="true">Cotejo</strong>
        <h1 className="auth-card-title">Iniciar sesión en Cotejo</h1>
        <p className="cotejo-subtitle">Revisa qué facturas puedes pagar hoy.</p>
      </div>

      <form
        className="auth-form"
        onSubmit={(e) => {
          e.preventDefault();
          signInMutation.mutate();
        }}
      >
        <label className="field">
          <span className="field-label">Correo corporativo</span>
          <input
            type="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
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
            autoComplete="current-password"
            required
          />
        </label>

        <div className="auth-actions">
          <button
            type="submit"
            className="btn btn-primary btn-lg"
            disabled={signInMutation.isPending || !email.trim() || !password}
          >
            {signInMutation.isPending ? 'Entrando…' : 'Iniciar sesión'}
          </button>
          {demoMode && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setEmail(DEMO_EMAIL);
                setPassword(DEMO_PASS_HINT);
              }}
            >
              Usar cuenta de demostración
            </button>
          )}
        </div>

        {signInMutation.isError && (
          <p className="error-text" role="alert">
            {describeError(signInMutation.error)}
          </p>
        )}
      </form>

      {demoMode && (
        <div className="auth-demo-hint">
          <strong>Demostración local:</strong> <code className="mono">{DEMO_EMAIL}</code> ·{' '}
          <code className="mono">{DEMO_PASS_HINT}</code>. Incluye <em>Andino Logistica SpA</em> y{' '}
          <em>Andino Inmobiliaria Ltda</em>.
        </div>
      )}

      <div className="auth-demo-hint">
        <strong>¿Prefieres probar sin cuenta ni claves?</strong>{' '}
        <a className="btn btn-sm" href="/guia">
          Abrir revisión móvil guiada (demo local)
        </a>
      </div>
    </section>
  );
}
