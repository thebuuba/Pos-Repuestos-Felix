import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, CirclePause, Clock, Pencil, Play, Search, Trash2, X } from "lucide-react";
import { cn } from "../../lib/utils.js";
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

function normalizeSearchText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function HeldSalesDialog({
  open,
  onOpenChange,
  hasCurrentItems,
  currentItemCount,
  currentTotal,
  customer,
  activeHoldId = null,
  activeHoldLabel,
  busy = false,
  heldSales,
  onHoldCurrent,
  onResume,
  onRename,
  onRemove,
}) {
  const [holdName, setHoldName] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [draftName, setDraftName] = useState("");
  const [pendingDelete, setPendingDelete] = useState(null);
  const [pendingNumber, setPendingNumber] = useState("");
  const inputRef = useRef(null);
  const searchRef = useRef(null);
  const dialogRef = useRef(null);
  const listRef = useRef(null);
  const skipReturnFocusRef = useRef(false);
  const numberBufferRef = useRef("");
  const numberTimerRef = useRef(null);
  const filteredRef = useRef([]);
  const resumeRef = useRef(null);
  const openRef = useRef(open);
  openRef.current = open;

  const clearNumberSelection = useCallback(() => {
    if (numberTimerRef.current) {
      window.clearTimeout(numberTimerRef.current);
      numberTimerRef.current = null;
    }
    numberBufferRef.current = "";
    setPendingNumber("");
  }, []);

  useEffect(() => {
    if (!open) {
      clearNumberSelection();
      setEditingId(null);
      setDraftName("");
      setSearchQuery("");
      return;
    }
    clearNumberSelection();
    skipReturnFocusRef.current = false;
    setHoldName(activeHoldLabel || "");
    setSearchQuery("");
    if (hasCurrentItems) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    } else if (heldSales.length > 0) {
      requestAnimationFrame(() => {
        dialogRef.current?.focus();
      });
    }
  }, [open, activeHoldLabel, hasCurrentItems, clearNumberSelection]);

  useEffect(() => () => {
    if (numberTimerRef.current) {
      window.clearTimeout(numberTimerRef.current);
      numberTimerRef.current = null;
    }
  }, []);

  const filteredHeldSales = useMemo(() => {
    const clean = normalizeSearchText(searchQuery);
    if (!clean) return heldSales;
    const tokens = clean.split(/\s+/).filter(Boolean);
    return heldSales.filter((entry) => {
      const displayName = entry.label || entry.customerName || "Cliente Contado";
      const metaHaystack = normalizeSearchText([
        displayName,
        entry.label,
        entry.customerName,
        entry.createdBy,
        entry.total != null ? String(entry.total) : "",
      ].filter(Boolean).join(" "));
      if (tokens.every((tok) => metaHaystack.includes(tok))) return true;
      const itemsHaystack = normalizeSearchText(entry.itemTokens);
      if (itemsHaystack && tokens.every((tok) => itemsHaystack.includes(tok))) return true;
      return false;
    });
  }, [heldSales, searchQuery]);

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
    requestAnimationFrame(() => dialogRef.current?.focus());
  }

  async function handleResume(id) {
    if (busy) return;
    clearNumberSelection();
    skipReturnFocusRef.current = true;
    const ok = await onResume(id);
    if (ok) onOpenChange(false);
  }

  filteredRef.current = filteredHeldSales;
  resumeRef.current = handleResume;
  const pendingNumberIndex = pendingNumber ? Number(pendingNumber) - 1 : -1;
  const listSignature = filteredHeldSales.map((entry) => entry.id).join(",");

  useEffect(() => {
    clearNumberSelection();
  }, [listSignature, searchQuery, editingId, pendingDelete, busy, clearNumberSelection]);

  function handleDialogKeyDown(e) {
    if (busy || editingId !== null || pendingDelete || filteredHeldSales.length === 0) return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
    const target = e.target;
    const inEditable =
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (inEditable) return;

    if (e.key === "ArrowDown" && target === dialogRef.current) {
      const firstAction = listRef.current?.querySelector("[data-row-primary-action]");
      if (firstAction instanceof HTMLElement) {
        e.preventDefault();
        firstAction.focus();
      }
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      clearNumberSelection();
      searchRef.current?.focus();
      return;
    }
    if (e.key === "Escape" && numberBufferRef.current) {
      e.preventDefault();
      e.stopPropagation();
      clearNumberSelection();
      return;
    }
    if (e.key === "Enter" && numberBufferRef.current) {
      const idx = Number(numberBufferRef.current) - 1;
      if (idx >= 0 && idx < filteredHeldSales.length) {
        e.preventDefault();
        e.stopPropagation();
        const targetId = filteredHeldSales[idx].id;
        clearNumberSelection();
        handleResume(targetId);
        return;
      }
    }
    if (/^[0-9]$/.test(e.key)) {
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      const digit = e.key;
      const len = filteredHeldSales.length;
      const trySequence = (seq) => {
        const num = Number(seq);
        if (num < 1 || num > len) return false;
        e.preventDefault();
        e.stopPropagation();
        const targetId = filteredHeldSales[num - 1].id;
        if (numberTimerRef.current) {
          window.clearTimeout(numberTimerRef.current);
          numberTimerRef.current = null;
        }
        if (num * 10 > len) {
          clearNumberSelection();
          handleResume(targetId);
        } else {
          numberBufferRef.current = seq;
          setPendingNumber(seq);
          numberTimerRef.current = window.setTimeout(() => {
            clearNumberSelection();
            if (!openRef.current) return;
            if (filteredRef.current.some((entry) => entry.id === targetId)) {
              resumeRef.current?.(targetId);
            }
          }, 420);
        }
        return true;
      };
      const combined = numberBufferRef.current + digit;
      if (trySequence(combined)) return;
      if (numberBufferRef.current) {
        clearNumberSelection();
        if (trySequence(digit)) return;
      }
      return;
    }
    // Typing a letter directly from the dialog opens search seamlessly without losing the keystroke
    if (e.key.length === 1 && /\p{L}/u.test(e.key) && searchRef.current) {
      e.preventDefault();
      clearNumberSelection();
      setSearchQuery((prev) => prev + e.key);
      searchRef.current.focus();
    }
  }

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={dialogRef}
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          if (!hasCurrentItems && heldSales.length > 0 && dialogRef.current) {
            event.preventDefault();
            dialogRef.current.focus();
          }
        }}
        onKeyDown={handleDialogKeyDown}
        onCloseAutoFocus={(event) => {
          if (skipReturnFocusRef.current) {
            event.preventDefault();
            skipReturnFocusRef.current = false;
          }
        }}
        className="held-sales-dialog gap-3 rounded-2xl p-4 sm:p-5"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 1.5rem)" }}
      >
        <DialogHeader className="space-y-0 pr-8 text-left">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <CirclePause className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold leading-tight">Ventas en espera</DialogTitle>
              <DialogDescription className="sr-only">
                Lista de ventas en espera.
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
                <Label htmlFor="held-sale-name" className="text-xs text-muted-foreground">
                  Nombre o referencia (opcional)
                </Label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {currentItemCount} {currentItemCount === 1 ? "línea" : "líneas"} · {formatMoney(currentTotal)}
                </span>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id="held-sale-name"
                  ref={inputRef}
                  disabled={busy}
                  value={holdName}
                  onFocus={clearNumberSelection}
                  onChange={(e) => setHoldName(e.target.value)}
                  placeholder={
                    customer && !customer.isCashCustomer
                      ? customer.name
                      : "Ej. Luis - Corolla (opcional)"
                  }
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

        <div className="min-w-0 space-y-2">
          {heldSales.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <div className="flex items-center gap-2 min-w-0">
                  <span>En pausa</span>
                  {pendingNumber ? (
                    <span className="rounded bg-accent px-1.5 py-0.5 font-mono text-[11px] font-semibold text-primary">
                      {`Retomando #${pendingNumber}…`}
                    </span>
                  ) : filteredHeldSales.length > 0 && (
                    <span className="sale-keyboard-hint text-[11px] text-muted-foreground/80">
                      {filteredHeldSales.length === 1
                        ? "Pulsa 1 para retomar"
                        : `Pulsa 1–${filteredHeldSales.length} para retomar`}
                    </span>
                  )}
                </div>
                <span className="shrink-0 tabular-nums">
                  {searchQuery.trim()
                    ? `${filteredHeldSales.length} de ${heldSales.length} ${heldSales.length === 1 ? "venta" : "ventas"}`
                    : `${heldSales.length} ${heldSales.length === 1 ? "venta" : "ventas"}`}
                </span>
              </div>
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  ref={searchRef}
                  type="text"
                  disabled={busy}
                  value={searchQuery}
                  onFocus={clearNumberSelection}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && searchQuery) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearchQuery("");
                    } else if (e.key === "ArrowDown") {
                      const firstAction = listRef.current?.querySelector("[data-row-primary-action]");
                      if (firstAction instanceof HTMLElement) {
                        e.preventDefault();
                        firstAction.focus();
                      }
                    } else if (e.key === "Enter" && filteredHeldSales.length === 1) {
                      e.preventDefault();
                      handleResume(filteredHeldSales[0].id);
                    }
                  }}
                  placeholder="Buscar por nombre, cliente o artículo…"
                  aria-label="Buscar venta en espera"
                  className="h-9 rounded-xl bg-card pl-8 pr-8 text-sm"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Limpiar búsqueda de ventas en espera"
                    onClick={() => {
                      setSearchQuery("");
                      searchRef.current?.focus();
                    }}
                    className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}

          {heldSales.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border py-5 text-center text-sm text-muted-foreground">
              No hay ventas en espera.
            </p>
          ) : filteredHeldSales.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border py-4 text-center text-sm text-muted-foreground">
              {`Sin coincidencias para “${searchQuery.trim()}”.`}
            </p>
          ) : (
            <ul ref={listRef} className="held-sales-list space-y-1.5 overflow-y-auto pr-0.5" data-arrow-list>
              {filteredHeldSales.map((entry, index) => {
                const rowNumber = index + 1;
                const isPendingNumber = pendingNumberIndex === index;
                const displayName = entry.label || entry.customerName || "Cliente Contado";
                const showCustomerSub =
                  entry.label &&
                  entry.customerName &&
                  entry.label !== entry.customerName &&
                  entry.customerName !== "Cliente Contado";
                const isEditing = editingId === entry.id;
                const isActiveInCart = activeHoldId !== null && entry.id === activeHoldId;
                const lastIso = entry.updatedAt || entry.createdAt || null;
                const lastTime = lastIso
                  ? (businessDay(lastIso) === businessDay() ? formatTime(lastIso) : formatDateTime(lastIso))
                  : "";

                return (
                  <li
                    key={entry.id}
                    data-arrow-row
                    data-hold-index={rowNumber}
                    className={cn(
                      "held-sale-row min-w-0 rounded-lg border bg-card px-2.5 py-2 text-sm transition-colors",
                      isPendingNumber ? "border-primary bg-accent" : "border-border",
                    )}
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
                              e.stopPropagation();
                              setEditingId(null);
                              setDraftName("");
                              requestAnimationFrame(() => dialogRef.current?.focus());
                            }
                          }}
                          aria-label="Nuevo nombre de venta en espera"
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
                            requestAnimationFrame(() => dialogRef.current?.focus());
                          }}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      </form>
                    ) : (
                      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2.5">
                        <div className="flex min-w-0 flex-1 items-start gap-2 leading-tight">
                          <span
                            data-hold-number={rowNumber}
                            aria-label={`Número ${rowNumber}`}
                            className={cn(
                              "held-sale-number-badge mt-0.5 flex shrink-0 items-center justify-center rounded-md font-mono text-xs font-bold tabular-nums transition-colors",
                              isPendingNumber
                                ? "bg-primary text-primary-foreground"
                                : "bg-muted text-foreground",
                            )}
                          >
                            {rowNumber}
                          </span>
                          <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <p className="truncate text-[13px] font-medium text-foreground">{displayName}</p>
                            {isActiveInCart && (
                              <span className="shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-foreground">
                                En carrito
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                            <span className="whitespace-nowrap">
                              {entry.lineCount ?? entry.items.length} {(entry.lineCount ?? entry.items.length) === 1 ? "línea" : "líneas"} · {formatMoney(entry.total)}
                            </span>
                            {lastTime && (
                              <span
                                data-hold-last-time="true"
                                className="inline-flex items-center gap-1 whitespace-nowrap text-foreground/80"
                                title="Hora en que se colocó el último artículo"
                              >
                                <Clock className="h-3 w-3 shrink-0" />
                                <span>{`Últ. art. ${lastTime}`}</span>
                              </span>
                            )}
                            {showCustomerSub && <span className="truncate">{entry.customerName}</span>}
                            {entry.createdBy && <span className="truncate">{entry.createdBy}</span>}
                          </div>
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
                            aria-label={`Renombrar venta en espera de ${displayName}`}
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
                            aria-label={`Eliminar venta en espera de ${displayName}`}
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
      title="¿Eliminar venta en espera?"
      description={`Se eliminará "${pendingDelete?.name ?? ""}".`}
      onConfirm={() => {
        if (pendingDelete) onRemove(pendingDelete.id);
      }}
    />
    </>
  );
}
