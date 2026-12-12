import { useEffect, useRef, useState } from "react";
import { Check, CirclePause, Clock, Pencil, Play, Trash2, X } from "lucide-react";
import { formatMoney } from "../../lib/format.js";
import { formatDateTime, formatTime } from "../../lib/accounts.js";
import { businessDay } from "../../lib/sales-analytics.js";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Label } from "../ui/label.jsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { ConfirmDialog } from "./confirm-dialog.jsx";

export function estimateHeldPurchaseTotal(entry) {
  let total = 0;
  for (const item of entry?.items || []) {
    const qty = Number(item.quantity);
    const cost = Number(item.cost);
    if (Number.isFinite(qty) && qty > 0 && Number.isFinite(cost) && cost >= 0) {
      total += Math.round(qty * cost * 100) / 100;
    }
  }
  const adj = Number(entry?.invoiceAdjustment);
  if (Number.isFinite(adj) && adj !== 0) {
    total = Math.max(0, Math.round((total + adj) * 100) / 100);
  }
  return Math.round(total * 100) / 100;
}

export function HeldPurchasesDialog({
  open,
  onOpenChange,
  hasCurrentItems,
  currentItemCount,
  currentTotal,
  supplierName = "",
  invoice = "",
  activeHoldId = null,
  activeHoldLabel = "",
  busy = false,
  heldPurchases = [],
  onHoldCurrent,
  onResume,
  onRename,
  onRemove,
}) {
  const [holdName, setHoldName] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [draftName, setDraftName] = useState("");
  const [pendingDelete, setPendingDelete] = useState(null);
  const inputRef = useRef(null);
  const skipReturnFocusRef = useRef(false);

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setDraftName("");
      return;
    }
    skipReturnFocusRef.current = false;
    setHoldName(activeHoldLabel || "");
    if (hasCurrentItems) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [open, activeHoldLabel, hasCurrentItems]);

  async function handleSaveHold(e) {
    e.preventDefault();
    if (busy) return;
    const ok = await onHoldCurrent(holdName);
    if (ok) {
      setHoldName("");
      skipReturnFocusRef.current = true;
      onOpenChange(false);
    }
  }

  async function handleSaveRename(id) {
    if (busy) return;
    if (draftName.trim()) {
      const ok = await onRename(id, draftName.trim());
      if (!ok) return;
    }
    setEditingId(null);
    setDraftName("");
  }

  async function handleResume(id) {
    if (busy) return;
    skipReturnFocusRef.current = true;
    const ok = await onResume(id);
    if (ok) onOpenChange(false);
  }

  if (!open) return null;

  const defaultPlaceholder = [supplierName, invoice].filter(Boolean).join(" · ") || "Ej. Auto Repuestos · FAC-4589 (opcional)";

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (skipReturnFocusRef.current) {
            event.preventDefault();
            skipReturnFocusRef.current = false;
          }
        }}
        className="held-sales-dialog gap-3 rounded-2xl p-4 sm:p-5"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 1.5rem)" }}
      >
        <DialogHeader className="space-y-1 pr-8 text-left">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <CirclePause className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold leading-tight">Compras en espera</DialogTitle>
              <DialogDescription className="text-xs">
                Compartidas en todos los equipos. Se conservan hasta subirlas al inventario o retirarlas.
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {hasCurrentItems && (
          <form
            onSubmit={handleSaveHold}
            className="space-y-2 rounded-xl border border-border bg-muted/40 p-2.5"
          >
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="held-purchase-name" className="text-xs text-muted-foreground">
                  Nombre o referencia (opcional)
                </Label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {currentItemCount} {currentItemCount === 1 ? "línea" : "líneas"}
                  {currentTotal !== null && currentTotal !== undefined ? ` · ${formatMoney(currentTotal)}` : ""}
                </span>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="held-purchase-name"
                  ref={inputRef}
                  disabled={busy}
                  value={holdName}
                  onChange={(e) => setHoldName(e.target.value)}
                  placeholder={defaultPlaceholder}
                  className="h-9 min-w-0 flex-1 rounded-xl bg-card"
                />
                <Button type="submit" disabled={busy} className="h-9 shrink-0 rounded-xl px-3">
                  <CirclePause className="h-4 w-4" />
                  <span>{busy ? "Guardando…" : "Poner en espera"}</span>
                </Button>
              </div>
            </div>
          </form>
        )}

        <div className="min-w-0 space-y-1.5">
          {heldPurchases.length > 0 && (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>En pausa</span>
              <span className="shrink-0 tabular-nums">
                {heldPurchases.length} {heldPurchases.length === 1 ? "compra" : "compras"}
              </span>
            </div>
          )}

          {heldPurchases.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border py-5 text-center text-sm text-muted-foreground">
              No hay compras en espera.
            </p>
          ) : (
            <ul className="held-sales-list space-y-1.5 overflow-y-auto pr-0.5" data-arrow-list>
              {heldPurchases.map((entry) => {
                const displayName = entry.label || [entry.supplierName, entry.invoice].filter(Boolean).join(" · ") || "Compra en espera";
                const showSupplierSub =
                  entry.supplierName &&
                  !displayName.toLowerCase().includes(entry.supplierName.toLowerCase());
                const showInvoiceSub =
                  entry.invoice &&
                  !displayName.toLowerCase().includes(entry.invoice.toLowerCase());
                const isEditing = editingId === entry.id;
                const isActiveInForm = activeHoldId !== null && entry.id === activeHoldId;
                const lastIso = entry.updatedAt || entry.createdAt || null;
                const lastTime = lastIso
                  ? (businessDay(lastIso) === businessDay() ? formatTime(lastIso) : formatDateTime(lastIso))
                  : "";
                const estimatedTotal = estimateHeldPurchaseTotal(entry);

                return (
                  <li
                    key={entry.id}
                    data-arrow-row
                    className="held-sale-row min-w-0 rounded-lg border border-border bg-card px-2.5 py-2 text-sm"
                  >
                    {isEditing ? (
                      <form
                        className="flex items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleSaveRename(entry.id);
                        }}
                      >
                        <Input
                          autoFocus
                          disabled={busy}
                          value={draftName}
                          onChange={(e) => setDraftName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              setEditingId(null);
                              setDraftName("");
                            }
                          }}
                          aria-label="Nuevo nombre de compra en espera"
                          placeholder="Nombre o referencia"
                          className="h-10 flex-1 rounded-xl bg-background text-sm"
                        />
                        <Button
                          type="submit"
                          disabled={busy}
                          size="icon"
                          className="h-10 w-10 shrink-0 rounded-xl"
                          aria-label="Guardar nombre"
                        >
                          <Check className="h-4 w-4" />
                        </Button>
                        <Button
                          type="button"
                          disabled={busy}
                          size="icon"
                          variant="ghost"
                          className="h-10 w-10 shrink-0 rounded-xl text-muted-foreground"
                          aria-label="Cancelar cambio de nombre"
                          onClick={() => {
                            setEditingId(null);
                            setDraftName("");
                          }}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </form>
                    ) : (
                      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2.5">
                        <div className="min-w-0 flex-1 leading-tight">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <p className="truncate text-[13px] font-medium text-foreground">{displayName}</p>
                            {isActiveInForm && (
                              <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-foreground">
                                En formulario
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                            <span className="whitespace-nowrap">
                              {entry.items.length} {entry.items.length === 1 ? "línea" : "líneas"} · {formatMoney(estimatedTotal)}
                            </span>
                            {lastTime && (
                              <span
                                data-hold-purchase-last-time="true"
                                className="inline-flex items-center gap-1 whitespace-nowrap text-foreground/80"
                                title="Hora en que se colocó el último artículo"
                              >
                                <Clock className="h-3 w-3 shrink-0" />
                                <span>{`Últ. art. ${lastTime}`}</span>
                              </span>
                            )}
                            {showSupplierSub && <span className="truncate">{entry.supplierName}</span>}
                            {showInvoiceSub && <span className="truncate">{`Fact. ${entry.invoice}`}</span>}
                            {entry.createdBy && <span className="truncate">{entry.createdBy}</span>}
                          </div>
                        </div>
                        <div className="held-sale-actions flex shrink-0 items-center justify-end gap-1">
                          <Button
                            type="button"
                            disabled={busy}
                            size="sm"
                            data-row-primary-action
                            className="h-9 rounded-lg px-2.5 text-xs"
                            onClick={() => handleResume(entry.id)}
                          >
                            <Play className="h-3 w-3" />
                            <span>Retomar</span>
                          </Button>
                          <Button
                            type="button"
                            disabled={busy}
                            size="icon"
                            variant="ghost"
                            className="h-9 w-9 rounded-lg text-muted-foreground hover:text-foreground"
                            aria-label={`Renombrar compra en espera de ${displayName}`}
                            title="Cambiar nombre"
                            onClick={() => {
                              setEditingId(entry.id);
                              setDraftName(displayName);
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            type="button"
                            disabled={busy}
                            size="icon"
                            variant="ghost"
                            className="h-9 w-9 rounded-lg text-muted-foreground hover:text-primary"
                            aria-label={`Eliminar compra en espera de ${displayName}`}
                            title="Eliminar"
                            onClick={() => setPendingDelete({ id: entry.id, name: displayName })}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
    <ConfirmDialog
      open={Boolean(pendingDelete)}
      onOpenChange={(next) => {
        if (!next) setPendingDelete(null);
      }}
      title="¿Eliminar compra en espera?"
      description={`Se eliminará "${pendingDelete?.name ?? ""}".`}
      onConfirm={() => {
        if (pendingDelete) onRemove(pendingDelete.id);
      }}
    />
    </>
  );
}
