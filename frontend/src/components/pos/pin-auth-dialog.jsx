import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, LockOpen, ShieldCheck } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Switch } from "../ui/switch.jsx";
import {
  clearCachedEditPin,
  getCachedEditPin,
  getCachedEditPinRemainingMs,
  rememberEditPinFor5Min,
  subscribePinSession,
} from "../../data/pin-session.js";

export function PinAuthDialog({
  open,
  title = "Autorizar cambios en artículo",
  description = "Ingresa el PIN del dueño para confirmar esta modificación.",
  busy = false,
  error = null,
  onOpenChange,
  onConfirm,
}) {
  const [pin, setPin] = useState("");
  const [remember5Min, setRemember5Min] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open) {
      setPin("");
      setRemember5Min(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (open && error) {
      setPin("");
      const raf = window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open, error]);

  const cleanPin = pin.trim();
  const validFormat = /^\d{4,8}$/.test(cleanPin);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!validFormat || busy) return;
    onConfirm?.(cleanPin, remember5Min);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange?.(next)}>
      <DialogContent className="max-w-sm rounded-2xl">
        <DialogHeader>
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <Lock className="h-4 w-4" />
            </span>
            <div className="min-w-0 text-left">
              <DialogTitle className="text-base">{title}</DialogTitle>
              <DialogDescription className="text-xs">{description}</DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="owner-edit-pin-input" className="text-xs font-medium text-muted-foreground">
              PIN de autorización (4–8 dígitos)
            </label>
            <Input
              id="owner-edit-pin-input"
              ref={inputRef}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              disabled={busy}
              placeholder="••••"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
              className="h-12 rounded-xl text-center text-lg font-semibold tabular-nums"
              style={{ letterSpacing: "0.35em" }}
            />
          </div>

          <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs">
            <span className="min-w-0 text-muted-foreground">
              <span className="block font-medium text-foreground">Recordar por 5 min en esta pestaña</span>
              <span>Útil si vas a editar varios artículos seguidos.</span>
            </span>
            <Switch
              aria-label="Recordar autorización por 5 minutos"
              checked={remember5Min}
              disabled={busy}
              onCheckedChange={setRemember5Min}
            />
          </label>

          {error && (
            <p role="alert" className="rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-medium text-primary">
              {error}
            </p>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              className="h-10 rounded-xl"
              onClick={() => onOpenChange?.(false)}
            >
              Cancelar
            </Button>
            <Button
              type="submit"
              disabled={!validFormat || busy}
              className="h-10 rounded-xl font-semibold"
            >
              <ShieldCheck className="h-4 w-4" />
              <span>{busy ? "Verificando…" : "Confirmar PIN"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function PinUnlockBadge({ active }) {
  const [remainingMs, setRemainingMs] = useState(() => (active ? getCachedEditPinRemainingMs() : 0));

  useEffect(() => {
    if (!active) {
      setRemainingMs(0);
      return undefined;
    }
    const update = () => setRemainingMs(getCachedEditPinRemainingMs());
    update();
    const unsub = subscribePinSession(update);
    const timer = window.setInterval(update, 1000);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [active]);

  if (!active || remainingMs <= 0) return null;
  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");

  return (
    <button
      type="button"
      onClick={clearCachedEditPin}
      title="Haz clic para bloquear inmediatamente la autorización de PIN"
      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-emerald-500/10 px-3 text-xs font-medium text-emerald-700 hover:opacity-80 dark:text-emerald-400"
    >
      <LockOpen className="h-3.5 w-3.5" />
      <span className="tabular-nums">{`PIN libre ${mins}:${secs} · Bloquear`}</span>
    </button>
  );
}

export function isInlineStockPinCandidate(stockValue, pinEditActive) {
  return Boolean(pinEditActive && /^\d{5,16}$/.test(String(stockValue ?? "").trim()));
}

export function usePinAuthorization(pinEditActive) {
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const pendingRef = useRef(null);
  pendingRef.current = pending;

  const runWithPin = useCallback(async ({ title, description, fallbackDescription, tryDirectFirst = false, execute }) => {
    if (!pinEditActive) {
      return execute(undefined);
    }
    if (tryDirectFirst) {
      try {
        return await execute(undefined);
      } catch (err) {
        if (err?.code !== "PIN_REQUIRED" && err?.code !== "PIN_INVALID") {
          throw err;
        }
        return new Promise((resolve, reject) => {
          setError(null);
          setBusy(false);
          setPending({
            title,
            description: fallbackDescription || description,
            execute,
            resolve,
            reject,
          });
        });
      }
    }
    const cached = getCachedEditPin();
    if (cached) {
      try {
        return await execute(cached);
      } catch (err) {
        if (err?.code !== "PIN_INVALID" && err?.code !== "PIN_REQUIRED") {
          throw err;
        }
        clearCachedEditPin();
      }
    }
    return new Promise((resolve, reject) => {
      setError(null);
      setBusy(false);
      setPending({ title, description, execute, resolve, reject });
    });
  }, [pinEditActive]);

  const handleCancel = useCallback((nextOpen) => {
    if (nextOpen) return;
    const current = pendingRef.current;
    setPending(null);
    setError(null);
    setBusy(false);
    if (current) {
      const cancelled = new Error("Operación cancelada.");
      cancelled.cancelled = true;
      current.reject(cancelled);
    }
  }, []);

  const handleConfirm = useCallback(async (pin, remember5Min) => {
    const current = pendingRef.current;
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await current.execute(pin);
      if (remember5Min) rememberEditPinFor5Min(pin);
      setPending(null);
      setBusy(false);
      current.resolve(result);
    } catch (err) {
      setBusy(false);
      if (err?.code === "PIN_INVALID" || err?.code === "PIN_REQUIRED") {
        clearCachedEditPin();
        setError(err.message || "PIN incorrecto.");
        return;
      }
      setPending(null);
      current.reject(err);
    }
  }, []);

  const dialog = (
    <PinAuthDialog
      open={Boolean(pending)}
      title={pending?.title}
      description={pending?.description}
      busy={busy}
      error={error}
      onOpenChange={handleCancel}
      onConfirm={handleConfirm}
    />
  );

  return { runWithPin, pinDialog: dialog };
}
