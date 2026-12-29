import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Toggle, ToggleGroup } from '@ui-sdk/react/toggle';
import { REDACTED_MCP_KEY_PLACEHOLDER, createMcpApiKey } from '../api';
import { useCopy } from '../browser';
import { describeError } from '../copy-es';
import { UiCheckbox } from '../ui/controls';

export type AiClient = 'claude' | 'cursor' | 'cli';

const CLIENTS: ReadonlyArray<{ id: AiClient; label: string; where: string }> = [
  {
    id: 'claude',
    label: 'Claude Desktop',
    where:
      'En Claude: Configuración → Desarrollador → Editar configuración. Pega esto en claude_desktop_config.json y reinicia Claude. Necesitas Node.js instalado.',
  },
  {
    id: 'cursor',
    label: 'Cursor',
    where: 'Pega esto en el archivo ~/.cursor/mcp.json y reinicia Cursor.',
  },
  { id: 'cli', label: 'Terminal', where: 'Ejecuta esto en la carpeta de Cotejo.' },
];

export function buildClientSnippet(client: AiClient, origin: string, apiKey: string): string {
  const url = `${origin}/mcp`;
  if (client === 'cli') {
    return `COTEJO_URL='${origin}' COTEJO_API_KEY='${apiKey}' pnpm cli mcp-tools --pretty`;
  }
  const server =
    client === 'cursor'
      ? { url, headers: { Authorization: `Bearer ${apiKey}` } }
      : {
          command: 'npx',
          // No space after the colon: Claude Desktop on Windows breaks arguments with spaces.
          args: [
            '-y',
            'mcp-remote',
            url,
            '--header',
            'Authorization:${AUTH_HEADER}',
            ...(url.startsWith('http:') ? ['--allow-http'] : []),
          ],
          env: { AUTH_HEADER: `Bearer ${apiKey}` },
        };
  return JSON.stringify({ mcpServers: { cotejo: server } }, null, 2);
}

export function ConnectAiPanel() {
  const queryClient = useQueryClient();
  const [client, setClient] = useState<AiClient>('claude');
  const [allowDrafts, setAllowDrafts] = useState(false);
  const [copyState, copy] = useCopy();
  const selected = CLIENTS.find((c) => c.id === client) ?? CLIENTS[0]!;

  const createKey = useMutation({
    mutationFn: () =>
      createMcpApiKey({
        label: selected.label,
        scopes: allowDrafts ? ['mcp:read', 'mcp:draft'] : ['mcp:read'],
        expiresInDays: 90,
      }),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['apiKeys'] });
      return copy(buildClientSnippet(client, window.location.origin, created.rawKey));
    },
  });
  const snippet = buildClientSnippet(
    client,
    window.location.origin,
    createKey.data?.rawKey ?? REDACTED_MCP_KEY_PLACEHOLDER,
  );

  return (
    <div className="page">
      <p className="lead">Conecta Claude o Cursor a esta empresa. Puede consultar y preparar solicitudes. No puede aprobar ni pagar.</p>

      <ToggleGroup<AiClient>
        className="chip-row"
        aria-label="Asistente"
        value={[client]}
        deselectable={false}
        onValueChange={(next) => {
          if (next[0]) setClient(next[0]);
        }}
      >
        {CLIENTS.map((c) => (
          <Toggle key={c.id} value={c.id} className="btn">
            {c.label}
          </Toggle>
        ))}
      </ToggleGroup>

      <section className="card">
        <p>{selected.where}</p>
        {!createKey.data && (
          <UiCheckbox
            checked={allowDrafts}
            onCheckedChange={setAllowDrafts}
            label="Permitir que también prepare solicitudes para que una persona las apruebe"
          />
        )}
        <pre className="payload-pre" data-testid="client-snippet">
          {snippet}
        </pre>
        {createKey.data ? (
          <>
            <p role="status">
              {copyState === 'copied'
                ? 'Clave creada y configuración copiada.'
                : 'Clave creada. Copia la configuración.'}{' '}
              La clave dura 90 días y no se volverá a mostrar.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => void copy(snippet)}>
              Copiar
            </button>
            {copyState === 'failed' && (
              <p className="warning-text">No pudimos copiar. Selecciona el texto y cópialo.</p>
            )}
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={createKey.isPending}
            onClick={() => createKey.mutate()}
          >
            {createKey.isPending ? 'Creando…' : 'Crear clave y copiar'}
          </button>
        )}
        {createKey.isError && (
          <p className="error-text" role="alert">
            {describeError(createKey.error)}
          </p>
        )}
      </section>
      <p className="muted-text">
        Para revocar una clave, abre <a href="/configuracion/claves">Claves</a>.
      </p>
    </div>
  );
}
