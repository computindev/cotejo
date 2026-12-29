import { type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from '@ui-sdk/react/drawer';
import { useWide } from '../browser';
import { fetchDigest, type SemaforoResponse } from '../cockpit-api';
import { describeError, formatClp, formatWhen, invoiceCount } from '../copy-es';
import { ShareLinks } from '../revisar/ShareApproval';

function describeDay({ summary, blockingPaymentCount = 0 }: SemaforoResponse) {
  const { amarillo, rojo } = summary.byLight;
  if (summary.approvedReadyCount > 0) {
    return { amount: summary.approvedReadyClp, text: 'con aprobación para la nómina' };
  }
  if (summary.pendingApprovalCount > 0) {
    return { amount: summary.pendingApprovalClp, text: 'por aprobar' };
  }
  if (amarillo.count > 0) {
    const text =
      blockingPaymentCount > 0
        ? `por revisar. ${blockingPaymentCount === 1 ? '1 pago del banco retiene' : `${blockingPaymentCount} pagos del banco retienen`} facturas.`
        : 'por aclarar antes de pagar';
    return { amount: amarillo.outstandingClp, text };
  }
  if (rojo.count > 0) return { amount: rojo.outstandingClp, text: 'que no se deben pagar' };
  return { amount: 0, text: 'por pagar' };
}

export function DigestSheet({
  data,
  companyName,
  open,
  onOpenChange,
  next,
}: {
  data: SemaforoResponse;
  companyName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  next: { label: string; run: () => void } | null;
}) {
  const wide = useWide();
  const digestQuery = useQuery({ queryKey: ['digest'], queryFn: fetchDigest, enabled: open });

  const { summary } = data;
  const { amarillo, rojo, gris } = summary.byLight;
  const groups = [
    { key: 'lista', label: 'Aprobadas', count: summary.approvedReadyCount, amount: summary.approvedReadyClp },
    { key: 'verde', label: 'Por aprobar', count: summary.pendingApprovalCount, amount: summary.pendingApprovalClp },
    { key: 'amarillo', label: 'Por revisar', count: amarillo.count, amount: amarillo.outstandingClp },
    { key: 'rojo', label: 'No pagar', count: rojo.count, amount: rojo.outstandingClp },
    { key: 'gris', label: 'Sin pago pendiente', count: gris.count, amount: gris.netClp },
  ].filter((group) => group.count > 0);
  const day = describeDay(data);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} side={wide ? 'right' : 'bottom'}>
      <DrawerBackdrop className="sheet-back" />
      <DrawerContent className="sheet digest" initialFocus="content">
        <header>
          <DrawerTitle className="section-title">Resumen del día</DrawerTitle>
          <DrawerClose className="text-btn">Cerrar</DrawerClose>
        </header>
        <div className="sheet-body">
          <p className="muted-text">
            {companyName} · {formatWhen(data.evaluatedAt)}
          </p>
          <p className="digest-lead">
            <strong>{formatClp(day.amount)}</strong> {day.text}
          </p>
          <div className="digest-bar" aria-hidden="true">
            {groups.map(({ key, amount }) => (
              <i
                key={key}
                className={`tone-${key}`}
                style={{ '--share': Math.max(amount, 1) } as CSSProperties}
              />
            ))}
          </div>
          <ul className="plain-list digest-groups">
            {groups.map(({ key, label, count, amount }) => (
              <li key={key}>
                <i className={`tone-${key}`} aria-hidden="true" />
                <span>
                  <b>{label}</b>
                  <span className="muted-text">{invoiceCount(count)}</span>
                </span>
                <strong>{formatClp(amount)}</strong>
              </li>
            ))}
          </ul>
          {next && (
            <button
              type="button"
              className="btn btn-primary btn-lg"
              onClick={() => {
                onOpenChange(false);
                next.run();
              }}
            >
              {next.label}
            </button>
          )}
          <section className="digest-share" aria-label="Compartir el resumen">
            <b>Enviar a tu equipo</b>
            <p className="muted-text">Lleva solo totales, sin nombres de proveedores.</p>
            {digestQuery.data && (
              <ShareLinks
                subject={digestQuery.data.emailSubject}
                text={digestQuery.data.whatsappText}
              />
            )}
            {digestQuery.isError && (
              <p className="error-text" role="alert">
                {describeError(digestQuery.error)}
              </p>
            )}
          </section>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
