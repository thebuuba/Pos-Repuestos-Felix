import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search, UserPlus, X } from "lucide-react";
import { toast as ue } from "sonner";
import { cn } from "../../lib/utils.js";
import { formatMoney } from "../../lib/format.js";
import { usePosStore } from "../../data/pos-context.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Switch } from "../ui/switch.jsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { searchCustomers } from "../../data/customer-search.js";

export function CustomerPicker({
  customers = [],
  customerId,
  onCustomerChange,
  onConditionChange,
  triggerClassName = "",
  disabled = false,
}) {
  const { runtime, saveCustomer } = usePosStore();
  const isOwner = !runtime || runtime.isOwner !== false;
  const boxRef = useRef(null);
  const triggerRef = useRef(null);
  const searchRef = useRef(null);
  const optionRefs = useRef([]);
  const nameInputRef = useRef(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [newRnc, setNewRnc] = useState("");
  const [newAddress, setNewAddress] = useState("");
  const [newAllowsCredit, setNewAllowsCredit] = useState(true);
  const [newLimit, setNewLimit] = useState("");
  const [switchToCredit, setSwitchToCredit] = useState(true);
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState(null);

  const customer = customers.find((c) => c.id === customerId);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (boxRef.current && !boxRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (open) {
      const raf = window.requestAnimationFrame(() => searchRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (disabled) return undefined;
    const onOpenPicker = () => {
      setOpen((wasOpen) => {
        if (!wasOpen) {
          setQuery("");
          setHighlight(0);
        }
        return true;
      });
      window.requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select?.();
      });
    };
    window.addEventListener("felix:open-customer-picker", onOpenPicker);
    return () => window.removeEventListener("felix:open-customer-picker", onOpenPicker);
  }, [disabled]);

  useEffect(() => {
    if (createOpen) {
      const raf = window.requestAnimationFrame(() => {
        nameInputRef.current?.focus();
        nameInputRef.current?.select();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [createOpen]);

  const trimmedQuery = query.trim();
  const filteredCustomers = useMemo(
    () => searchCustomers(customers, trimmedQuery, 60),
    [customers, trimmedQuery],
  );

  useEffect(() => {
    setHighlight((h) => (filteredCustomers.length === 0 ? 0 : Math.min(h, filteredCustomers.length - 1)));
  }, [filteredCustomers.length]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[highlight]?.scrollIntoView?.({ block: "nearest" });
  }, [open, highlight, filteredCustomers.length]);

  const selectCustomer = (picked) => {
    setOpen(false);
    setQuery("");
    setHighlight(0);
    onCustomerChange?.(picked.id);
  };

  const openQuickCreate = () => {
    setOpen(false);
    setNewName(trimmedQuery);
    setNewPhone("");
    setNewRnc("");
    setNewAddress("");
    setNewAllowsCredit(true);
    setNewLimit("");
    setSwitchToCredit(true);
    setCreateError(null);
    setCreateOpen(true);
  };

  const handleCreateSubmit = async (event) => {
    event.preventDefault();
    if (saving || !runtime || !saveCustomer) return;
    const cleanName = newName.trim();
    if (!cleanName) {
      setCreateError("Escribe el nombre del cliente.");
      nameInputRef.current?.focus();
      return;
    }
    const cleanLimit = newLimit.trim();
    if (isOwner && cleanLimit !== "" && !/^\d{1,12}(?:\.\d{1,2})?$/.test(cleanLimit)) {
      setCreateError("El límite de crédito debe ser un monto válido.");
      return;
    }
    setSaving(true);
    setCreateError(null);
    try {
      const effectiveSwitchToCredit = (!isOwner || newAllowsCredit) && switchToCredit;
      const dto = {
        id: crypto.randomUUID(),
        databaseId: runtime.databaseId,
        name: cleanName,
        rnc: newRnc.trim(),
        phone: newPhone.trim(),
        email: "",
        address: newAddress.trim(),
        ...(isOwner
          ? {
              ...(!newAllowsCredit ? { allowsCredit: false } : {}),
              creditLimit: cleanLimit === "" ? null : cleanLimit,
            }
          : {}),
      };
      const response = await saveCustomer(dto);
      const createdId = Number(response?.result?.id);
      if (Number.isSafeInteger(createdId) && createdId > 0) {
        onCustomerChange?.(createdId);
      }
      onConditionChange?.(effectiveSwitchToCredit ? "credito" : "contado");
      setCreateOpen(false);
      setQuery("");
      ue.success(effectiveSwitchToCredit ? "Cliente agregado · venta a crédito" : "Cliente agregado", {
        description: effectiveSwitchToCredit
          ? `${cleanName} · Al registrar la venta pasará directo a Cuentas x cobrar.`
          : cleanName,
      });
    } catch (err) {
      setCreateError(err?.message || "No se pudo guardar el cliente.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div ref={boxRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label="Cliente"
        data-sale-customer="true"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => {
          setOpen((v) => !v);
          setQuery("");
          setHighlight(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            if (!open) {
              e.preventDefault();
              setOpen(true);
              setQuery("");
              setHighlight(0);
            }
          }
        }}
        className={cn(
          "sale-invoice-trigger flex w-full items-center justify-between gap-2 rounded-xl border border-input bg-card px-3 text-left text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
          !customer && "text-muted-foreground",
          triggerClassName,
        )}
      >
        <span className="truncate">{customer ? customer.name : "Selecciona un cliente"}</span>
        <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 top-full z-40 mt-1.5 min-w-[260px] overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
          <div className="relative border-b border-border p-2">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlight(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setHighlight((h) => Math.min(h + 1, Math.max(0, filteredCustomers.length - 1)));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setHighlight((h) => Math.max(h - 1, 0));
                } else if (e.key === "Home" && filteredCustomers.length > 0) {
                  e.preventDefault();
                  setHighlight(0);
                } else if (e.key === "End" && filteredCustomers.length > 0) {
                  e.preventDefault();
                  setHighlight(filteredCustomers.length - 1);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const picked = filteredCustomers[highlight] ?? filteredCustomers[0];
                  if (picked) selectCustomer(picked);
                  else if (trimmedQuery && saveCustomer) openQuickCreate();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setOpen(false);
                  window.requestAnimationFrame(() => {
                    const received = document.querySelector("[data-sale-received]");
                    if (received instanceof HTMLElement && received.offsetParent !== null) {
                      received.focus();
                    } else {
                      triggerRef.current?.focus();
                    }
                  });
                }
              }}
              placeholder="Buscar cliente por nombre, tel. o RNC…"
              aria-label="Buscar cliente"
              className="h-9 rounded-lg bg-card pl-8 pr-8 text-sm"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda de cliente"
                onClick={() => {
                  setQuery("");
                  setHighlight(0);
                  searchRef.current?.focus();
                }}
                className="absolute right-4 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {runtime && saveCustomer && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={openQuickCreate}
              className="flex w-full items-center gap-2 border-b border-border bg-accent/60 px-3 py-2.5 text-left text-sm font-medium text-primary transition-colors hover:bg-accent"
            >
              <UserPlus className="h-4 w-4 shrink-0" />
              <span className="truncate">
                {trimmedQuery ? `Agregar «${trimmedQuery}»` : "Agregar cliente"}
              </span>
            </button>
          )}

          <ul role="listbox" aria-label="Clientes" className="max-h-[min(15rem,45dvh)] overflow-y-auto py-1">
            {filteredCustomers.length === 0 ? (
              <li className="px-3 py-4 text-center text-xs text-muted-foreground">
                Sin clientes para “{trimmedQuery}”
              </li>
            ) : (
              filteredCustomers.map((c, idx) => {
                const isSelected = c.id === customerId;
                const sub = [
                  c.rnc && `RNC ${c.rnc}`,
                  c.phone,
                  !c.isCashCustomer && c.allowsCredit === false && "Solo contado",
                  !c.isCashCustomer && c.balance > 0 && `Debe ${formatMoney(c.balance)}`,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={c.id}>
                    <button
                      ref={(el) => { optionRefs.current[idx] = el; }}
                      type="button"
                      role="option"
                      aria-label={c.name}
                      aria-selected={isSelected}
                      data-highlighted={idx === highlight ? "true" : undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHighlight(idx)}
                      onClick={() => selectCustomer(c)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm transition-colors",
                        idx === highlight && "bg-accent",
                      )}
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium text-foreground">{c.name}</p>
                        {sub && <p className="truncate text-xs text-muted-foreground">{sub}</p>}
                      </div>
                      {isSelected && <Check className="h-4 w-4 shrink-0 text-primary" />}
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={(next) => { if (!saving) setCreateOpen(next); }}>
        <DialogContent
          className="max-w-md rounded-2xl p-6"
          style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 2rem)" }}
        >
          <DialogHeader className="text-left">
            <DialogTitle className="text-base font-semibold">Agregar cliente en venta</DialogTitle>
            <DialogDescription className="text-xs">
              Guarda el cliente al instante para venderle fiado y enviar la factura directo a Cuentas x cobrar.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <Field label="Nombre o razón social" htmlFor="quick-customer-name">
              <Input
                id="quick-customer-name"
                ref={nameInputRef}
                maxLength={2000}
                disabled={saving}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Ej. Taller José o Juan Pérez"
                className={inputClass}
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Teléfono (opcional)" htmlFor="quick-customer-phone">
                <Input
                  id="quick-customer-phone"
                  maxLength={2000}
                  disabled={saving}
                  value={newPhone}
                  onChange={(e) => setNewPhone(e.target.value)}
                  placeholder="809-000-0000"
                  className={inputClass}
                />
              </Field>
              <Field label="RNC / Cédula (opcional)" htmlFor="quick-customer-rnc">
                <Input
                  id="quick-customer-rnc"
                  maxLength={2000}
                  disabled={saving}
                  value={newRnc}
                  onChange={(e) => setNewRnc(e.target.value)}
                  placeholder="Opcional"
                  className={inputClass}
                />
              </Field>
            </div>
            <Field label="Dirección (opcional)" htmlFor="quick-customer-address">
              <Input
                id="quick-customer-address"
                maxLength={2000}
                disabled={saving}
                value={newAddress}
                onChange={(e) => setNewAddress(e.target.value)}
                placeholder="Calle, sector o ciudad"
                className={inputClass}
              />
            </Field>
            {isOwner && (
              <>
                <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
                  <div>
                    <p className="text-sm font-medium">Autorizar crédito (fiado)</p>
                    <p className="text-xs text-muted-foreground">
                      Desactívalo si este cliente solo puede comprar al contado.
                    </p>
                  </div>
                  <Switch
                    disabled={saving}
                    checked={newAllowsCredit}
                    onCheckedChange={(checked) => {
                      const next = Boolean(checked);
                      setNewAllowsCredit(next);
                      if (!next) setSwitchToCredit(false);
                    }}
                  />
                </label>
                <Field
                  label="Límite de crédito (opcional)"
                  htmlFor="quick-customer-limit"
                  hint={!newAllowsCredit ? "Activa el crédito arriba para asignar un tope." : "Déjalo vacío o en 0 para crédito abierto sin bloqueo."}
                >
                  <Input
                    id="quick-customer-limit"
                    type="number"
                    min="0"
                    step="0.01"
                    disabled={saving || !newAllowsCredit}
                    value={newLimit}
                    onChange={(e) => setNewLimit(e.target.value)}
                    placeholder={!newAllowsCredit ? "Solo contado" : "Sin límite"}
                    className={inputClass}
                  />
                </Field>
              </>
            )}
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
              <div>
                <p className="text-sm font-medium">Poner venta en Crédito (fiado)</p>
                <p className="text-xs text-muted-foreground">
                  Al registrar la venta pasará directo a Cuentas x cobrar.
                </p>
              </div>
              <Switch
                disabled={saving || (isOwner && !newAllowsCredit)}
                checked={(!isOwner || newAllowsCredit) && switchToCredit}
                onCheckedChange={setSwitchToCredit}
              />
            </label>
            {createError && (
              <p role="alert" className="text-xs font-medium text-destructive">
                {createError}
              </p>
            )}
            <DialogFooter className="gap-2 sm:gap-2">
              <Button type="button" variant="outline" className="rounded-xl" disabled={saving} onClick={() => setCreateOpen(false)}>
                Cancelar
              </Button>
              <Button type="submit" data-shortcut-submit="true" className="rounded-xl" disabled={saving}>
                {saving ? "Guardando…" : "Guardar y seleccionar"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
