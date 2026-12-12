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
  MAX_PIN_REMEMBER_MINUTES,
  MIN_PIN_REMEMBER_MINUTES,
  PIN_DURATION_PRESETS,
  clampPinRememberMinutes,
  clearCachedEditPin,
  getCachedEditPin,
  getCachedEditPinRemainingMs,
  getDefaultPinRememberMinutes,
  rememberEditPin,
  getRememberedPinLength,
  rememberPinLength,
  setDefaultPinRememberMinutes,
  subscribePinSession,
} from "../../data/pin-session.js";
import { cn } from "../../lib/utils.js";

function formatRemainingDuration(ms) {
  const totalSec = Math.ceil(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${secs}`;
  }
  return `${mins}:${secs}`;
}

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
  const [remember, setRemember] = useState(false);
  const [rememberMinutes, setRememberMinutes] = useState(() => String(getDefaultPinRememberMinutes()));
  const inputRef = useRef(null);
  const autoTriggeredRef = useRef(false);

  useEffect(() => {
    autoTriggeredRef.current = false;
    if (!open) {
      setPin("");
      setRemember(false);
      return;
    }
    setRememberMinutes(String(getDefaultPinRememberMinutes()));
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (open && error) {
      autoTriggeredRef.current = false;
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
  const resolvedMinutes = clampPinRememberMinutes(rememberMinutes);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (!validFormat || busy) return;
    onConfirm?.(cleanPin, remember, resolvedMinutes);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange?.(next)}>
      <DialogContent
        className="max-w-sm rounded-2xl"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          inputRef.current?.focus();
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.target.closest('[data-pin-cancel]')) return;
          e.preventDefault();
          if (e.target.id === "owner-pin-duration-minutes") return;
          if (validFormat && !busy) handleSubmit(e);
        }}
      >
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
              onChange={(e) => {
                const next = e.target.value.replace(/\D/g, "").slice(0, 8);
                setPin(next);
                const targetLen = getRememberedPinLength();
                if (targetLen && next.length === targetLen && !remember && !busy && !autoTriggeredRef.current) {
                  autoTriggeredRef.current = true;
                  onConfirm?.(next, remember, resolvedMinutes);
                }
              }}
              className="h-12 rounded-xl text-center text-lg font-semibold tabular-nums"
              style={{ letterSpacing: "0.35em" }}
            />
          </div>

          <div className="space-y-2.5 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs">
            <label className="flex items-center justify-between gap-3">
              <span className="min-w-0 text-muted-foreground">
                <span className="block font-medium text-foreground">
                  {`Recordar por ${resolvedMinutes} ${resolvedMinutes === 1 ? "min" : "min"} en esta pestaña`}
                </span>
                <span>Útil si vas a editar varios artículos seguidos.</span>
              </span>
              <Switch
                aria-label="Recordar autorización temporalmente"
                checked={remember}
                disabled={busy}
                onCheckedChange={setRemember}
              />
            </label>

            {remember && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                <div className="flex items-center gap-1">
                  {PIN_DURATION_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      disabled={busy}
                      onClick={() => setRememberMinutes(String(preset))}
                      className={cn(
                        "h-7 rounded-lg px-2 text-[11px] font-medium tabular-nums transition-colors",
                        resolvedMinutes === preset
                          ? "bg-foreground text-background"
                          : "bg-card text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {`${preset} min`}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="owner-pin-duration-minutes" className="text-[11px] text-muted-foreground">
                    Duración:
                  </label>
                  <Input
                    id="owner-pin-duration-minutes"
                    type="number"
                    inputMode="numeric"
                    min={MIN_PIN_REMEMBER_MINUTES}
                    max={MAX_PIN_REMEMBER_MINUTES}
                    disabled={busy}
                    value={rememberMinutes}
                    onChange={(e) => setRememberMinutes(e.target.value.replace(/\D/g, "").slice(0, 3))}
                    onBlur={() => setRememberMinutes(String(clampPinRememberMinutes(rememberMinutes)))}
                    className="h-7 rounded-lg bg-card px-2 text-right text-xs tabular-nums"
                    style={{ width: "64px" }}
                  />
                  <span className="text-[11px] text-muted-foreground">min</span>
                </div>
              </div>
            )}
          </div>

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
              data-pin-cancel="true"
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

  return (
    <button
      type="button"
      onClick={clearCachedEditPin}
      title="Haz clic para bloquear inmediatamente la autorización de PIN"
      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-emerald-500/10 px-3 text-xs font-medium text-emerald-700 hover:opacity-80 dark:text-emerald-400"
    >
      <LockOpen className="h-3.5 w-3.5" />
      <span className="tabular-nums">{`PIN libre ${formatRemainingDuration(remainingMs)} · Bloquear`}</span>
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
  const retryByKeyRef = useRef(new WeakMap());
  pendingRef.current = pending;

  const invokeWithRetryTracking = useCallback(async (execute, pin, retryKey) => {
    try {
      const result = await execute(pin);
      if (retryKey && typeof retryKey === "object") retryByKeyRef.current.delete(retryKey);
      return result;
    } catch (err) {
      if (retryKey && typeof retryKey === "object") {
        if (err?.definitive) retryByKeyRef.current.delete(retryKey);
        else if (err?.uncertain && typeof err.retry === "function") retryByKeyRef.current.set(retryKey, err.retry);
      }
      throw err;
    }
  }, []);

  const runWithPin = useCallback(async ({ title, description, fallbackDescription, tryDirectFirst = false, retryKey = null, execute }) => {
    const savedRetry = retryKey && typeof retryKey === "object" ? retryByKeyRef.current.get(retryKey) : null;
    if (savedRetry) {
      try {
        const result = await savedRetry();
        retryByKeyRef.current.delete(retryKey);
        return result;
      } catch (err) {
        if (err?.definitive) retryByKeyRef.current.delete(retryKey);
        else if (err?.uncertain && typeof err.retry === "function") retryByKeyRef.current.set(retryKey, err.retry);
        throw err;
      }
    }
    if (!pinEditActive) {
      return invokeWithRetryTracking(execute, undefined, retryKey);
    }
    if (tryDirectFirst) {
      try {
        return await invokeWithRetryTracking(execute, undefined, retryKey);
      } catch (err) {
        if (err?.uncertain || (err?.code !== "PIN_REQUIRED" && err?.code !== "PIN_INVALID")) {
          throw err;
        }
        return new Promise((resolve, reject) => {
          setError(null);
          setBusy(false);
          setPending({
            title,
            description: fallbackDescription || description,
            retryKey,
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
        return await invokeWithRetryTracking(execute, cached, retryKey);
      } catch (err) {
        if (err?.uncertain || (err?.code !== "PIN_INVALID" && err?.code !== "PIN_REQUIRED")) {
          throw err;
        }
        clearCachedEditPin();
      }
    }
    return new Promise((resolve, reject) => {
      setError(null);
      setBusy(false);
      setPending({ title, description, retryKey, execute, resolve, reject });
    });
  }, [pinEditActive, invokeWithRetryTracking]);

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

  const handleConfirm = useCallback(async (pin, remember, durationMinutes) => {
    const current = pendingRef.current;
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await invokeWithRetryTracking(current.execute, pin, current.retryKey);
      rememberPinLength(String(pin ?? "").trim().length);
      if (remember) {
        const mins = setDefaultPinRememberMinutes(durationMinutes);
        rememberEditPin(pin, mins);
      }
      setPending(null);
      setBusy(false);
      current.resolve(result);
    } catch (err) {
      setBusy(false);
      if (!err?.uncertain && (err?.code === "PIN_INVALID" || err?.code === "PIN_REQUIRED")) {
        clearCachedEditPin();
        setError(err.message || "PIN incorrecto.");
        return;
      }
      setPending(null);
      current.reject(err);
    }
  }, [invokeWithRetryTracking]);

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
