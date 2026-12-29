import { useEffect, useRef, useState } from 'react';
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '@ui-sdk/react/drawer';
import { useWide } from '../browser';
import { askCopilot, type CopilotReply } from '../cockpit-api';
import { describeError, formatWhen } from '../copy-es';
import { ShareLinks } from '../revisar/ShareApproval';

const FIRST_SUGGESTIONS = [
  '¿Qué puedo pagar hoy?',
  '¿Qué facturas están bloqueadas?',
  '¿Qué falta cargar?',
  'Resumen del día para WhatsApp',
];

export interface CopilotRequest {
  question: string;
  obligationId: string;
}

interface Exchange {
  id: number;
  question: string;
  reply?: CopilotReply;
  error?: string;
}

export interface CopilotDrawerProps {
  /** Question to ask on open, for example from "¿Por qué?" on an invoice. */
  request: CopilotRequest | null;
  onClose: () => void;
  onInspect: (obligationId: string) => void;
}

export function CopilotDrawer({ request, onClose, onInspect }: CopilotDrawerProps) {
  const wide = useWide();
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [question, setQuestion] = useState('');
  const nextId = useRef(0);
  const askedRequest = useRef<CopilotRequest | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const ask = async (text: string, obligationId?: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    nextId.current += 1;
    const id = nextId.current;
    const settle = (patch: Partial<Exchange>) =>
      setExchanges((prev) => prev.map((e) => (e.id === id ? { ...e, ...patch } : e)));
    setExchanges((prev) => [...prev, { id, question: trimmed }]);
    setQuestion('');
    try {
      settle({
        reply: await askCopilot({ question: trimmed, ...(obligationId ? { obligationId } : {}) }),
      });
    } catch (err) {
      settle({ error: describeError(err) });
    }
  };

  useEffect(() => {
    // The ref keeps StrictMode's second effect run from asking twice.
    if (request && askedRequest.current !== request) {
      askedRequest.current = request;
      void ask(request.question, request.obligationId);
    }
  }, [request]);

  const last = exchanges.at(-1);
  const busy = last !== undefined && !last.reply && !last.error;
  const suggestions = last?.reply?.suggestions ?? FIRST_SUGGESTIONS;

  return (
    <Drawer
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      side={wide ? 'right' : 'bottom'}
    >
      <DrawerBackdrop className="sheet-back" />
      <DrawerContent
        className="sheet digest copilot-sheet"
        initialFocus={() => inputRef.current}
      >
        <header className="copilot-head">
          <div>
            <DrawerTitle className="section-title">Ayuda</DrawerTitle>
            <DrawerDescription className="muted-text">
              Puede consultar y preparar solicitudes. No puede aprobar ni pagar.
            </DrawerDescription>
          </div>
          <DrawerClose className="btn btn-sm btn-ghost">Cerrar</DrawerClose>
        </header>

        <div className="sheet-body copilot-body">
          <div className="copilot-log" aria-live="polite">
            {exchanges.map(({ id, question: asked, reply, error }) => (
              <section key={id} className="copilot-exchange">
                <p className="copilot-question break-word">{asked}</p>
                {!reply && !error && <p className="muted-text">Revisando…</p>}
                {error && <p className="error-text">{error}</p>}
                {reply && (
                  <>
                    <p className="pre-line">{reply.answer}</p>
                    {reply.items.length > 0 && (
                      <ul className="plain-list compact-list">
                        {reply.items.map((item) => (
                          <li key={item.obligationId}>
                            <span className="break-word">
                              {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                              <br />
                              <span className="muted-text">{item.detail}</span>
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => onInspect(item.obligationId)}
                            >
                              Ver
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {reply.draft && (
                      <>
                        <a className="btn btn-primary" href={reply.draft.reviewUrl}>
                          Abrir la solicitud
                        </a>
                        <ShareLinks
                          subject="Solicitud pendiente en Cotejo"
                          text={`Hola, necesito que revises una solicitud en Cotejo (vence el ${formatWhen(reply.draft.expiresAt)}): ${reply.draft.reviewUrl}`}
                        />
                      </>
                    )}
                    {reply.shareText && <ShareLinks subject="Resumen de pagos" text={reply.shareText} />}
                    {reply.toolsUsed.length > 0 && (
                      <p className="chip-row">
                        {reply.toolsUsed.map((used) => (
                          <span key={used.tool} className="status-chip">
                            ✓ {used.label}
                          </span>
                        ))}
                      </p>
                    )}
                  </>
                )}
              </section>
            ))}
          </div>

          <div className="chip-row">
            {suggestions.map((text) => (
              <button
                key={text}
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void ask(text)}
              >
                {text}
              </button>
            ))}
          </div>
          <form
            className="copilot-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void ask(question);
            }}
          >
            <input
              ref={inputRef}
              className="input"
              aria-label="Escribe tu pregunta"
              placeholder="Ej.: ¿por qué está bloqueada la 4002?"
              maxLength={500}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={busy || !question.trim()}>
              Preguntar
            </button>
          </form>
          <a href="/configuracion/asistente" className="muted-text">
            Conectar otro asistente (Claude, Cursor)
          </a>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
