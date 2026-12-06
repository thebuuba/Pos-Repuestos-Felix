import { useState } from "react";
import { Clock, Lock, LockOpen, ShieldCheck } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Input } from "../ui/input.jsx";
import { Button } from "../ui/button.jsx";
import {
  MAX_PIN_REMEMBER_MINUTES,
  MIN_PIN_REMEMBER_MINUTES,
  PIN_DURATION_PRESETS,
  clampPinRememberMinutes,
  clearCachedEditPin,
  getDefaultPinRememberMinutes,
  setDefaultPinRememberMinutes,
} from "../../data/pin-session.js";
import { cn } from "../../lib/utils.js";

const PIN_RE = /^\d{4,8}$/;

export function EditPinSettings({ settings, runtime, onUpdateSettings, className = "" }) {
  const [currentPin, setCurrentPin] = useState("");
  const [newPin, setNewPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [rememberMinutes, setRememberMinutes] = useState(() => String(getDefaultPinRememberMinutes()));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  if (!runtime || !runtime.isOwner) return null;

  const isActive = Boolean(settings?.pinEditActive);

  const handleSavePin = async (e) => {
    e.preventDefault();
    setError(null);
    if (isActive && !PIN_RE.test(currentPin.trim())) {
      setError("Escribe el PIN actual (4 a 8 dígitos).");
      return;
    }
    if (!PIN_RE.test(newPin.trim())) {
      setError("El nuevo PIN debe tener entre 4 y 8 dígitos numéricos (ej. 4 dígitos).");
      return;
    }
    if (newPin.trim() !== confirmPin.trim()) {
      setError("La confirmación del PIN no coincide.");
      return;
    }
    setSaving(true);
    try {
      await onUpdateSettings({
        databaseId: settings.databaseId,
        version: settings.version,
        pinEdicion: newPin.trim(),
        ...(isActive ? { pinEdicionActual: currentPin.trim() } : {}),
      });
      clearCachedEditPin();
      setCurrentPin("");
      setNewPin("");
      setConfirmPin("");
      ue.success(isActive ? "PIN de autorización actualizado" : "PIN de autorización activado", {
        description: "Ahora se pedirá clave al modificar, ajustar o eliminar artículos existentes.",
      });
    } catch (err) {
      setError(err?.message || "No se pudo guardar el PIN de autorización.");
    } finally {
      setSaving(false);
    }
  };

  const handleDisablePin = async () => {
    setError(null);
    if (!PIN_RE.test(currentPin.trim())) {
      setError("Escribe el PIN actual para poder desactivarlo.");
      return;
    }
    setSaving(true);
    try {
      await onUpdateSettings({
        databaseId: settings.databaseId,
        version: settings.version,
        pinEdicion: null,
        pinEdicionActual: currentPin.trim(),
      });
      clearCachedEditPin();
      setCurrentPin("");
      setNewPin("");
      setConfirmPin("");
      ue("PIN de autorización desactivado", {
        description: "Ya no se pedirá clave al editar artículos existentes.",
      });
    } catch (err) {
      setError(err?.message || "No se pudo desactivar el PIN.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SectionCard
      title="PIN de autorización para editar artículos"
      description="Exige una clave de 4 dígitos (hasta 8) antes de guardar cambios, ajustar existencias o eliminar un artículo existente. También puedes escribir la existencia seguida de tu PIN y pulsar Enter para guardar directo."
      icon={isActive ? Lock : LockOpen}
      className={className}
      actions={
        <span
          data-pin-status={isActive ? "active" : "inactive"}
          className={
            isActive
              ? "inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
              : "inline-flex items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-xs font-medium text-muted-foreground"
          }
        >
          {isActive ? "Activo" : "Desactivado"}
        </span>
      }
    >
      <form onSubmit={handleSavePin} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          {isActive && (
            <Field label="PIN actual" htmlFor="edit-pin-current">
              <Input
                id="edit-pin-current"
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={8}
                disabled={saving}
                placeholder="••••"
                value={currentPin}
                onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
                className={inputClass}
              />
            </Field>
          )}
          <Field
            label={isActive ? "Nuevo PIN (4–8 dígitos)" : "PIN de autorización (4 dígitos recom.)"}
            htmlFor="edit-pin-new"
          >
            <Input
              id="edit-pin-new"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              disabled={saving}
              placeholder="Ej. 4820"
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
              className={inputClass}
            />
          </Field>
          <Field label="Confirmar PIN" htmlFor="edit-pin-confirm">
            <Input
              id="edit-pin-confirm"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={8}
              disabled={saving}
              placeholder="Repite el PIN"
              value={confirmPin}
              onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, "").slice(0, 8))}
              className={inputClass}
            />
          </Field>
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-primary">
            {error}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={saving} className="rounded-xl">
            <ShieldCheck className="h-4 w-4" />
            <span>{saving ? "Guardando…" : isActive ? "Cambiar PIN" : "Activar PIN"}</span>
          </Button>
          {isActive && (
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={handleDisablePin}
              className="rounded-xl"
            >
              <LockOpen className="h-4 w-4" />
              <span>Desactivar PIN</span>
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-4 py-3">
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Duración predeterminada al recordar PIN</span>
            </p>
            <p className="text-[11px] text-muted-foreground">
              Tiempo en minutos que el PIN permanece recordado en memoria (también editable en el modal).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {PIN_DURATION_PRESETS.map((preset) => {
              const activePreset = clampPinRememberMinutes(rememberMinutes) === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    const saved = setDefaultPinRememberMinutes(preset);
                    setRememberMinutes(String(saved));
                    ue.success(`Duración predeterminada: ${saved} min`);
                  }}
                  className={cn(
                    "h-8 rounded-lg px-2.5 text-xs font-medium tabular-nums transition-colors",
                    activePreset
                      ? "bg-foreground text-background"
                      : "border border-border bg-card text-muted-foreground hover:text-foreground",
                  )}
                >
                  {`${preset} min`}
                </button>
              );
            })}
            <div className="flex items-center gap-1.5 pl-1">
              <Input
                id="edit-pin-default-minutes"
                aria-label="Minutos para recordar PIN"
                type="number"
                inputMode="numeric"
                min={MIN_PIN_REMEMBER_MINUTES}
                max={MAX_PIN_REMEMBER_MINUTES}
                value={rememberMinutes}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, 3);
                  setRememberMinutes(digits);
                  if (digits && Number(digits) >= MIN_PIN_REMEMBER_MINUTES) {
                    setDefaultPinRememberMinutes(Number(digits));
                  }
                }}
                onBlur={() => {
                  const saved = setDefaultPinRememberMinutes(rememberMinutes);
                  setRememberMinutes(String(saved));
                }}
                className="h-8 rounded-lg bg-card px-2 text-right text-xs tabular-nums"
                style={{ width: "68px" }}
              />
              <span className="text-xs text-muted-foreground">min</span>
            </div>
          </div>
        </div>
      </form>
    </SectionCard>
  );
}
