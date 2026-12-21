import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Component, Fragment, Suspense, useEffect, useRef, useState } from 'react';
import { AlertTriangle, PauseCircle, RefreshCw } from 'lucide-react';
import { toast as ue } from 'sonner';
import { loadingLabel } from './loading-labels.js';
import { APP_BRAND } from './lib/brand.js';
import { Toaster } from './components/ui/sonner.jsx';
import { Button } from './components/ui/button.jsx';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from './components/ui/dialog.jsx';
import { usePosStore } from './data/pos-context.jsx';
import { SaleDraftProvider, useSaleDraft } from './data/sale-draft.jsx';
import { ModulePlaceholderPage } from './pages/module-placeholder-page.jsx';
import { PosLayout } from './layouts/pos-layout.jsx';
import { formatMoney, formatUnitMoney } from './lib/format.js';
import { formatBusinessDateTime } from './lib/dates.js';
import { PwaProvider, PwaNotice } from './pwa.jsx';
import { DesktopUpdateNotice } from './desktop-status.jsx';

const dateLabel = value => formatBusinessDateTime(value);
const operations = { ventas: 'Venta', 'ventas/anular': 'Anulación de venta', 'ventas/devolver': 'Devolución de venta',
  compras: 'Compra', 'compras/anular': 'Anulación de compra', productos: 'Artículo', 'productos/restaurar': 'Restauración de artículo',
  clientes: 'Cliente', 'clientes/restaurar': 'Restauración de cliente', suplidores: 'Suplidor', 'suplidores/restaurar': 'Restauración de suplidor',
  formulas: 'Fórmula de precios', 'formulas/restaurar': 'Restauración de fórmula', recordatorios: 'Recordatorio',
  espera: 'Venta en espera', 'compras-espera': 'Compra en espera', configuracion: 'Configuración',
  ncf: 'Secuencia NCF', 'cuentas/cobros': 'Cobro a cliente', 'cuentas/pagos': 'Pago a suplidor',
  taller: 'Cuenta de taller', 'taller/despachar': 'Despacho de taller', 'taller/devolver': 'Devolución de taller',
  'taller/cancelar': 'Cancelación de cuenta de taller', 'taller/facturar': 'Cobro de cuenta de taller',
  'caja/abrir': 'Apertura de caja', 'caja/cerrar': 'Cierre de caja', 'caja/movimiento': 'Movimiento de caja' };
const OWNER_ONLY_ROUTES = new Set(['/compras', '/suplidores', '/reportes', '/cuentas-por-pagar']);

function packetLabel(packet) {
  const resource = packet?.path?.slice(5).replace(/\/\d+(?=\/|$)/g, '');
  const base = operations[resource] ?? 'Solicitud';
  const suffix = packet?.method === 'DELETE' ? ' · Eliminación' : packet?.method === 'PUT' ? ' · Cambio' : '';
  return base + suffix;
}

function OwnerOnlyNotice() {
  return (
    <section className="mx-auto max-w-md space-y-4 rounded-2xl border border-border bg-card p-6 text-center">
      <h1 className="text-lg font-semibold">Acceso restringido</h1>
      <p className="text-sm text-muted-foreground">
        Esta sección solo está disponible para el dueño del negocio.
      </p>
      <Button asChild className="rounded-xl">
        <Link to="/ventas">Ir a Ventas</Link>
      </Button>
    </section>
  );
}

function PacketDetails({ packet }) {
  let payload = {};
  try {
    const parsed = JSON.parse(packet.body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed;
  } catch { /* Preserve a malformed legacy packet for manual review. */ }
  const visibleItems = Array.isArray(payload.items) ? payload.items.slice(0, 10) : [];
  const hiddenCount = Array.isArray(payload.items) ? Math.max(0, payload.items.length - visibleItems.length) : 0;
  return <div className="space-y-2 text-sm" style={{ overflowWrap: 'anywhere' }}>
    <p className="font-semibold">{packetLabel(packet)}</p>
    <dl className="space-y-1">
      <div><dt className="text-muted-foreground">Fecha de solicitud</dt><dd>{dateLabel(packet.createdAt)}</dd></div>
    </dl>
    {payload.etiqueta && <p>Referencia: {payload.etiqueta}</p>}
    {payload.titulo && <p>{payload.titulo}</p>}
    {payload.nombre && <p>{payload.nombre}</p>}
    {payload.codigo && <p>Código: {payload.codigo}</p>}
    {payload.numero && <p>Factura del suplidor: {payload.numero}</p>}
    {payload.numeroFactura && <p>Factura del suplidor: {payload.numeroFactura}</p>}
    {payload.concepto && <p>{payload.concepto}</p>}
    {visibleItems.length > 0 && <ul className="space-y-1">{visibleItems.map((item, index) => <li key={index}>
      {item.nombre || item.codigo || `Artículo ${index + 1} (descripción no conservada)`} · Cantidad: {item.cantidad}
    </li>)}{hiddenCount > 0 && <li className="text-muted-foreground">{`… y ${hiddenCount} ${hiddenCount === 1 ? 'artículo más' : 'artículos más'}`}</li>}</ul>}
    {Object.entries({ monto: 'Monto', conteo: 'Conteo', costo: 'Costo', precio1: 'Precio 1', stock: 'Existencia' })
      .filter(([key]) => payload[key] != null && Number.isFinite(Number(payload[key])))
      .map(([key, label]) => <p key={key}>{label}: {key === 'stock' ? payload[key] : ['costo', 'precio1'].includes(key) ? formatUnitMoney(Number(payload[key])) : formatMoney(Number(payload[key]))}</p>)}
    <p className="text-muted-foreground">Resultado original sin confirmar. Comprueba los registros anteriores antes de registrar esta operación otra vez.</p>
  </div>;
}

function downloadRecord(record) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = `solicitud-${record.packet.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ReviewPending({ runtime, review, close, restoreFocus }) {
  const sameDatabase = Boolean(review.sameDatabase);
  const [acknowledged, setAcknowledged] = useState(false);
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState(null);
  const inFlight = useRef(false);
  async function retryFirst() {
    if (inFlight.current || !sameDatabase) return;
    inFlight.current = true; setRetrying(true); setError(null);
    try {
      await runtime.retryPending();
      close();
    } catch (cause) {
      if (cause?.definitive) {
        close();
      } else {
        setError(cause.message);
      }
    } finally {
      inFlight.current = false; setRetrying(false);
    }
  }
  async function archive() {
    if (inFlight.current || !acknowledged) return;
    inFlight.current = true; setSending(true); setError(null);
    const livePacket = runtime.pending && ['id', 'databaseId', 'method', 'path', 'body', 'baseRevision'].every(key => runtime.pending[key] === review.packet[key])
      ? runtime.pending
      : review.packet;
    try {
      await runtime.archivePending({
        operationId: livePacket.id,
        databaseId: review.databaseId,
        acknowledged,
        reviewedPacket: livePacket,
        allowSameDatabase: sameDatabase,
      });
      close();
    } catch (cause) { setError(cause.message); }
    finally { inFlight.current = false; setSending(false); }
  }
  const busyNow = sending || retrying;
  return <Dialog open onOpenChange={open => { if (!open && !inFlight.current) close(); }}>
    <DialogContent data-pending-dialog="true" closeDisabled={busyNow} aria-busy={busyNow} onCloseAutoFocus={restoreFocus}
      className="max-w-lg overflow-y-auto rounded-2xl" style={{ width: 'calc(100vw - 2rem)', maxHeight: 'calc(100dvh - 2rem)' }}>
      <DialogHeader><DialogTitle>Revisar solicitud pendiente</DialogTitle>
        <DialogDescription>{sameDatabase
          ? 'Esta solicitud quedó pendiente en este equipo. Si al reintentar sigue sin confirmarse, revisa el historial antes de archivarla y desbloquear el guardado.'
          : 'Los datos del negocio cambiaron. Esta solicitud corresponde a los datos anteriores y requiere revisión.'}</DialogDescription></DialogHeader>
      <PacketDetails packet={review.packet} />
      <p className="text-sm">{sameDatabase
        ? 'Archivar guarda esta copia en este equipo y desbloquea nuevas operaciones sin reenviar la solicitud original automáticamente.'
        : 'Archivar conserva el registro en este navegador y permite nuevas operaciones. No confirma ni anula la solicitud original.'}</p>
      <div className="flex flex-wrap gap-2">
        {sameDatabase && <Button variant="outline" style={{ minHeight: 44 }} disabled={busyNow || runtime.busy || runtime.recovering} onClick={retryFirst}>
          {retrying ? 'Comprobando…' : 'Comprobar con el servidor'}
        </Button>}
        <Button variant="outline" style={{ minHeight: 44 }} onClick={() => downloadRecord({ packet: review.packet, currentDatabaseId: review.databaseId, status: 'pending-review' })}>Descargar registro</Button>
      </div>
      <label className="flex cursor-pointer items-start gap-3 py-2 text-sm" style={{ minHeight: 44 }}>
        <input type="checkbox" checked={acknowledged} disabled={busyNow} onChange={event => setAcknowledged(event.target.checked)}
          className="mt-1 h-4 w-4 shrink-0" style={{ accentColor: 'hsl(var(--primary))' }} />
        <span>{sameDatabase
          ? 'Revisé la solicitud y el historial, y entiendo que archivarla desbloquea el sistema sin confirmar ni anular la operación original.'
          : 'Revisé la solicitud y entiendo que pudo haberse confirmado antes del cambio.'}</span>
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button style={{ minHeight: 44 }} disabled={!acknowledged || busyNow || runtime.busy} onClick={archive}>{sending ? 'Archivando…' : 'Archivar y continuar'}</Button>
        <Button style={{ minHeight: 44 }} variant="outline" disabled={busyNow} onClick={close}>Cancelar</Button>
      </div>
    </DialogContent>
  </Dialog>;
}

function ArchivedRequests({ runtime, close, restoreFocus }) {
  const [records, setRecords] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let current = true;
    runtime.readArchives().then(rows => { if (current) setRecords(rows); }, cause => { if (current) setError(cause.message); });
    return () => { current = false; };
  }, [runtime.readArchives]);
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent data-pending-dialog="true" onCloseAutoFocus={restoreFocus} className="max-w-lg overflow-y-auto rounded-2xl"
      style={{ width: 'calc(100vw - 2rem)', maxHeight: 'calc(100dvh - 2rem)' }}>
      <DialogHeader><DialogTitle>Solicitudes archivadas</DialogTitle>
        <DialogDescription>Estos registros se conservan en este navegador y nunca se reenvían automáticamente. Descarga una copia antes de borrar los datos de la app.</DialogDescription></DialogHeader>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!records && !error && <p role="status">Cargando registros…</p>}
      {records?.length === 0 && <p>No hay solicitudes archivadas.</p>}
      {records?.map(record => <section key={record.packet.id} className="space-y-3 rounded-xl border border-border bg-card p-3">
        <PacketDetails packet={record.packet} />
        <p className="text-sm text-muted-foreground">Archivada el {dateLabel(record.archivedAt)}.</p>
        <Button variant="outline" style={{ minHeight: 44 }} onClick={() => downloadRecord(record)}>Descargar registro</Button>
      </section>)}
      <Button style={{ minHeight: 44 }} variant="outline" onClick={close}>Cerrar</Button>
    </DialogContent>
  </Dialog>;
}

function hasForeignDialogOpen() {
  if (typeof document === 'undefined') return false;
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  for (const el of dialogs) {
    if (!el.hasAttribute('data-pending-dialog')) return true;
  }
  return false;
}

function ServiceNotice({ runtime }) {
  const draft = useSaleDraft();
  const { pathname } = useLocation();
  const [review, setReview] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [minimizedId, setMinimizedId] = useState(null);
  const [forceModal, setForceModal] = useState(false);
  const [otherModalOpen, setOtherModalOpen] = useState(() => hasForeignDialogOpen());
  const reviewTrigger = useRef(null), historyTrigger = useRef(null);
  const restoreFocus = (event, trigger = reviewTrigger) => {
    const target = trigger.current ?? historyTrigger.current;
    if (target) { event.preventDefault(); target.focus(); }
  };

  const pendingId = runtime?.pending?.id ?? null;
  const changed = Boolean(runtime?.pending && runtime.databaseId && runtime.pending.databaseId !== runtime.databaseId);
  // A write actively being sent in this tab is not an interrupted pending request.
  const activeSending = Boolean(runtime?.pending && !changed && runtime.inFlightOperationId === runtime.pending.id);
  // The sale already shows its exact retry here. Other routes retain the global
  // recovery action, and a changed database always keeps its explicit warning.
  const saleHandlesFailure = !changed && pathname === '/ventas' && draft?.failure?.retry &&
    (!runtime?.pending || draft.failure.operationId === runtime.pending.id);
  const stuckIssue = Boolean(runtime?.pending && !changed && !activeSending && runtime.recoveryIssue?.operationId === runtime.pending.id);
  const suppressPending = activeSending || saleHandlesFailure;
  const showSameDbReview = Boolean(runtime?.pending && !changed && !activeSending && (!saleHandlesFailure || stuckIssue));
  const eligibleForModal = Boolean(runtime?.pending && !suppressPending && !runtime.recovering && !review && !historyOpen);

  useEffect(() => {
    if (!pendingId) {
      setMinimizedId(null);
      setForceModal(false);
      return;
    }
    if (minimizedId && minimizedId !== pendingId) {
      setMinimizedId(null);
      setForceModal(false);
    }
  }, [pendingId, minimizedId]);

  useEffect(() => {
    if (!pendingId || suppressPending) {
      setOtherModalOpen(false);
      return undefined;
    }
    const sync = () => setOtherModalOpen(hasForeignDialogOpen());
    sync();
    if (typeof MutationObserver === 'undefined' || !document.body) return undefined;
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['role', 'data-state'] });
    return () => observer.disconnect();
  }, [pendingId, suppressPending]);

  useEffect(() => {
    const blockedCount = runtime?.pendingBlockedAt ?? 0;
    if (!blockedCount || !runtime?.pending) return;
    setMinimizedId(null);
    if (hasForeignDialogOpen()) {
      ue.warning('Hay una solicitud pendiente', {
        id: 'felix-pending-blocked',
        description: `Pendiente: ${packetLabel(runtime.pending)}. Resuélvela o descártala para poder guardar.`,
        duration: 8000,
        action: {
          label: 'Resolver ahora',
          onClick: () => {
            setMinimizedId(null);
            setForceModal(true);
          },
        },
      });
    } else {
      setForceModal(true);
    }
  }, [runtime?.pendingBlockedAt]);

  if (!runtime || (!runtime.pending && !runtime.error && !runtime.archiveCount && !review && !historyOpen && runtime.connection !== 'unavailable')) return null;
  if (suppressPending && !showSameDbReview && !runtime.error && !runtime.archiveCount && !review && !historyOpen && runtime.connection !== 'unavailable') return null;

  const pendingModalOpen = eligibleForModal && (forceModal || (minimizedId !== pendingId && !otherModalOpen));
  const action = runtime.pending && !changed ? runtime.retryPending : runtime.reload;
  const openReviewModal = () => {
    setForceModal(false);
    setReview({ packet: runtime.pending, databaseId: runtime.databaseId, sameDatabase: !changed });
  };
  const openHistoryModal = () => {
    if (pendingId) setMinimizedId(pendingId);
    setForceModal(false);
    setHistoryOpen(true);
  };
  const minimizePendingModal = () => {
    if (pendingId) setMinimizedId(pendingId);
    setForceModal(false);
  };

  // Avoid duplicating the exact heading/buttons in the top banner while the centered modal is open.
  const showBanner = !pendingModalOpen && (
    (runtime.pending && !suppressPending) ||
    showSameDbReview ||
    (runtime.error && !saleHandlesFailure) ||
    Boolean(runtime.archiveCount) ||
    runtime.connection === 'unavailable'
  );

  return (
    <>
      {showBanner && (
        <div role="status" className="mb-4 space-y-2 rounded-xl border border-amber-500/40 bg-card p-4 text-sm shadow-sm">
          {runtime.pending && !suppressPending && <p className="font-semibold">{changed ? 'La solicitud pendiente pertenece a otra base. Requiere revisión.' : runtime.recovering ? 'Comprobando la solicitud pendiente…' : 'Solicitud pendiente de confirmación'}</p>}
          {runtime.pending && !suppressPending && !changed && <p className="text-xs text-muted-foreground">{`Pendiente: ${packetLabel(runtime.pending)} (${dateLabel(runtime.pending.createdAt)})`}</p>}
          {runtime.error && !saleHandlesFailure && <p>{runtime.error}</p>}
          {runtime.connection === 'unavailable' && !saleHandlesFailure && <p>Sin conexión al servicio. {runtime.mode === 'online' && 'La web y la PWA requieren conexión para confirmar operaciones.'}</p>}
          {runtime.connection === 'unavailable' && runtime.lastSync && !saleHandlesFailure && <p>Datos desactualizados. Última sincronización el {dateLabel(runtime.lastSync)}.</p>}
          <div className="flex flex-wrap gap-2">
            {changed ? <Button ref={reviewTrigger} style={{ minHeight: 44 }} variant="outline" disabled={runtime.busy || runtime.recovering}
              onClick={openReviewModal}>Revisar solicitud</Button> :
              !suppressPending && (runtime.pending || runtime.error || runtime.connection === 'unavailable') && <Button className={runtime.pending ? undefined : 'desktop-data-refresh'} variant="outline" disabled={runtime.busy || runtime.recovering} onClick={() => action().catch(() => {})}>
                {runtime.pending ? 'Reintentar solicitud' : 'Actualizar datos'}
              </Button>}
            {showSameDbReview && <Button ref={reviewTrigger} style={{ minHeight: 44 }} variant="outline" disabled={runtime.busy || runtime.recovering}
              onClick={openReviewModal}>Revisar o descartar</Button>}
            {!!runtime.archiveCount && <Button ref={historyTrigger} style={{ minHeight: 44 }} variant="outline" onClick={openHistoryModal}>Solicitudes archivadas ({runtime.archiveCount})</Button>}
          </div>
        </div>
      )}
      {pendingModalOpen && (
        <Dialog open onOpenChange={open => { if (!open && !runtime.busy && !runtime.recovering) minimizePendingModal(); }}>
          <DialogContent
            data-pending-dialog="true"
            closeDisabled={runtime.busy || runtime.recovering}
            aria-busy={runtime.busy || runtime.recovering}
            className="max-w-lg overflow-y-auto rounded-2xl"
            style={{ width: 'calc(100vw - 2rem)', maxHeight: 'calc(100dvh - 2rem)' }}
          >
            <DialogHeader>
              <div className="flex items-start gap-3 text-left">
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
                  <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-1">
                  <DialogTitle>{changed ? 'La solicitud pendiente pertenece a otra base. Requiere revisión.' : 'Solicitud pendiente de confirmación'}</DialogTitle>
                  <DialogDescription>
                    {changed
                      ? 'Los datos del negocio cambiaron. Revisa esta solicitud antes de guardar nuevas operaciones.'
                      : 'Hay una operación sin confirmar en este equipo. Resuélvela o descártala para continuar guardando.'}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <div className="rounded-xl border border-border bg-muted/40 p-3">
              <PacketDetails packet={runtime.pending} />
            </div>
            {runtime.error && (
              <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {runtime.error}
              </p>
            )}
            {runtime.connection === 'unavailable' && (
              <p className="text-sm text-muted-foreground">
                Sin conexión al servicio. {runtime.mode === 'online' && 'La web y la PWA requieren conexión para confirmar operaciones.'}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {changed ? (
                <Button style={{ minHeight: 44 }} disabled={runtime.busy || runtime.recovering} onClick={openReviewModal}>
                  Revisar solicitud
                </Button>
              ) : (
                <>
                  <Button style={{ minHeight: 44 }} disabled={runtime.busy || runtime.recovering} onClick={() => action().catch(() => {})}>
                    {runtime.busy ? 'Comprobando…' : 'Reintentar solicitud'}
                  </Button>
                  <Button style={{ minHeight: 44 }} variant="outline" disabled={runtime.busy || runtime.recovering} onClick={openReviewModal}>
                    Revisar o descartar
                  </Button>
                </>
              )}
              {!!runtime.archiveCount && (
                <Button style={{ minHeight: 44 }} variant="outline" onClick={openHistoryModal}>
                  Solicitudes archivadas ({runtime.archiveCount})
                </Button>
              )}
              <Button style={{ minHeight: 44 }} variant="ghost" disabled={runtime.busy || runtime.recovering} onClick={minimizePendingModal}>
                Minimizar
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {review && <ReviewPending key={review.packet.id + review.databaseId + (review.sameDatabase ? ':same' : ':diff')} runtime={runtime} review={review} close={() => { setReview(null); setForceModal(false); }} restoreFocus={restoreFocus} />}
      {historyOpen && <ArchivedRequests runtime={runtime} close={() => setHistoryOpen(false)} restoreFocus={event => restoreFocus(event, historyTrigger)} />}
    </>
  );
}

function InitialLoad({ runtime }) {
  const { pathname } = useLocation();
  const failed = !!runtime.error && !runtime.busy;
  return (
    <main className="pos-startup" aria-busy={!failed}>
      <img src="/icons/icon-192.png" alt="" width="64" height="64" />
      <h1>{APP_BRAND.shortName}</h1>
      {failed ? <div className="pos-startup-error">
        <p role="alert">{runtime.readErrorRetryable ? 'Restableciendo la conexión…' : runtime.error}</p>
        {runtime.readErrorRetryable && <p>Volveremos a intentarlo automáticamente.</p>}
        {runtime.pending && <p>{runtime.pending.path === '/api/ventas' ? 'Tu venta pendiente se comprobará al reconectar.' : 'Tu solicitud pendiente se comprobará al reconectar.'}</p>}
        <Button onClick={() => runtime.reload({ recover: true, resumeRecovery: true }).catch(() => {})}>Reintentar</Button>
      </div> : <p role="status"><span className="pos-startup-spinner" aria-hidden="true" />{loadingLabel(pathname)}</p>}
    </main>
  );
}

function ModuleLoad() {
  const { pathname } = useLocation();
  return <div className="flex items-center justify-center gap-3 text-muted-foreground" style={{ minHeight: 192 }} role="status" aria-busy="true">
    <span className="pos-startup-spinner" aria-hidden="true" />{loadingLabel(pathname, 'module')}
  </div>;
}

function isChunkLoadError(error) {
  const message = `${error?.name || ''} ${error?.message || ''}`;
  return /dynamically imported module|importing a module script|chunkloaderror|loading chunk|failed to fetch|load failed/i.test(message);
}

async function activateUpdateAndReload({ automatic = false } = {}) {
  const reloadKey = 'felix-module-reload';
  if (automatic) {
    try {
      const last = Number(sessionStorage.getItem(reloadKey) || '0');
      if (Date.now() - last < 30_000) return false;
    } catch { /* ignore storage restrictions */ }
  }
  let waiting = null;
  if (!window.__FELIX_DESKTOP__ && 'serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) {
        await registration.update().catch(() => {});
        waiting = registration.waiting;
        if (!waiting && registration.installing) {
          waiting = await new Promise((resolve) => {
            const worker = registration.installing;
            const timer = window.setTimeout(() => resolve(registration.waiting), 12000);
            worker.addEventListener('statechange', () => {
              if (worker.state === 'installed') {
                window.clearTimeout(timer);
                resolve(registration.waiting || worker);
              } else if (worker.state === 'redundant') {
                window.clearTimeout(timer);
                resolve(null);
              }
            });
          });
        }
      }
    } catch { /* ignore SW errors */ }
  }
  const hasController = Boolean(!window.__FELIX_DESKTOP__ && 'serviceWorker' in navigator && navigator.serviceWorker.controller);
  if (automatic && !waiting && !hasController) return false;
  if (automatic) {
    try { sessionStorage.setItem(reloadKey, String(Date.now())); } catch { /* ignore */ }
  }
  if (waiting) {
    await new Promise((resolve) => {
      const timer = window.setTimeout(resolve, 2500);
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        window.clearTimeout(timer);
        resolve();
      }, { once: true });
      waiting.postMessage({ type: 'SKIP_WAITING' });
    });
  }
  location.reload();
  return true;
}

class ModuleBoundary extends Component {
  state = { failed: false, updating: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error) {
    if (!isChunkLoadError(error)) return;
    this.setState({ updating: true });
    activateUpdateAndReload({ automatic: true }).then((reloading) => {
      if (!reloading) this.setState({ updating: false });
    }).catch(() => this.setState({ updating: false }));
  }
  render() {
    return this.state.failed ? <div className="space-y-3 rounded-xl border bg-card p-4">
      <p role="alert">{this.state.updating ? 'Actualizando a la versión más reciente…' : 'No se pudo abrir este módulo. Revisa la conexión y vuelve a intentarlo.'}</p>
      <Button disabled={this.state.updating} onClick={() => {
        this.setState({ updating: true });
        activateUpdateAndReload({ automatic: false }).catch(() => location.reload());
      }}>{this.state.updating ? 'Actualizando…' : 'Reintentar'}</Button>
    </div> : this.props.children;
  }
}

function ModuleContent({ children }) {
  const { pathname } = useLocation();
  return <ModuleBoundary key={pathname}><Suspense fallback={<ModuleLoad />}>{children}</Suspense></ModuleBoundary>;
}

import { applyThermalTicketVars } from "./lib/thermal-ticket-settings.js";
function ServicePausedScreen({ runtime }) {
  const [checking, setChecking] = useState(false);
  const info = runtime?.licensePaused;
  const handleCheck = async () => {
    if (checking || !runtime?.checkLicense) return;
    setChecking(true);
    try {
      await runtime.checkLicense();
    } catch { /* stay on pause screen */ }
    finally { setChecking(false); }
  };
  return (
    <main className="pos-startup">
      <DesktopUpdateNotice />
      <div className="mx-auto w-full max-w-md space-y-5 rounded-2xl border border-border bg-card p-7 text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-primary">
          <PauseCircle className="h-6 w-6" aria-hidden="true" />
        </div>
        <div className="space-y-2">
          <h1 className="text-xl font-semibold text-foreground">Servicio temporalmente pausado</h1>
          <p className="text-sm text-muted-foreground">
            {info?.message || 'Contacta a soporte para reactivar el acceso.'}
          </p>
          {info?.contact && (
            <p className="pt-1 text-sm font-semibold text-foreground">{info.contact}</p>
          )}
        </div>
        <div className="flex flex-wrap justify-center gap-2 pt-1">
          <Button type="button" className="rounded-xl" disabled={checking} onClick={handleCheck}>
            <RefreshCw className={checking ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
            {checking ? 'Verificando…' : 'Verificar acceso'}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl"
            disabled={checking}
            onClick={() => runtime?.logout?.().catch(() => {})}
          >
            Cerrar sesión
          </Button>
        </div>
      </div>
    </main>
  );
}

export function PosShell({ pages, homePath, preloadRoute = null }) {
  const { runtime } = usePosStore();
  useEffect(() => {
    applyThermalTicketVars();
  }, []);
  const readyForPreload = Boolean(runtime?.snapshot);
  const ownerPreload = Boolean(runtime?.isOwner);
  useEffect(() => {
    if (!preloadRoute || !readyForPreload) return undefined;
    const targets = ownerPreload
      ? ['/compras', '/inventario', '/caja']
      : ['/inventario', '/caja'];
    let idleId = null;
    const timer = window.setTimeout(() => {
      const warm = () => targets.forEach((routePath) => preloadRoute(routePath));
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(warm, { timeout: 3000 });
      } else {
        warm();
      }
    }, 1500);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [preloadRoute, readyForPreload, ownerPreload]);
  const Draft = runtime ? SaleDraftProvider : Fragment;
  if (runtime?.authenticationRequired) return (
    <main className="mx-auto max-w-sm space-y-4 p-6">
      <p role="status">Inicia sesión para acceder al sistema.</p>
      <Button asChild><a href="/login">Iniciar sesión</a></Button>
    </main>
  );
  if (runtime?.licensePaused) return <ServicePausedScreen runtime={runtime} />;
  return (
    <PwaProvider enabled={!!runtime}><BrowserRouter>
      {runtime && !runtime.snapshot ? <InitialLoad runtime={runtime} /> : <Draft><PosLayout preloadRoute={preloadRoute}>
        <DesktopUpdateNotice />
        <PwaNotice />
        <ServiceNotice runtime={runtime} />
        <ModuleContent><Routes>
          {homePath && <Route path="/" element={<Navigate to={homePath} replace />} />}
          {homePath && <Route path="/index.html" element={<Navigate to={homePath} replace />} />}
          {Object.entries(pages).map(([path, Page]) => (
            <Route
              key={path}
              path={path}
              element={runtime && !runtime.isOwner && OWNER_ONLY_ROUTES.has(path) ? <OwnerOnlyNotice /> : <Page />}
            />
          ))}
          <Route path="*" element={<ModulePlaceholderPage operational={!!runtime} />} />
        </Routes></ModuleContent>
      </PosLayout></Draft>}
      <Toaster position="top-center" offset={8} richColors={true} mobileOffset={{ top: 'calc(64px + env(safe-area-inset-top))' }} />
    </BrowserRouter></PwaProvider>
  );
}
