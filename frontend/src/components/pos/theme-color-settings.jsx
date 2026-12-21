import { useEffect, useRef, useState } from "react";
import { Check, Palette, RotateCcw, Save } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { cn } from "../../lib/utils.js";
import { APP_BRAND } from "../../lib/brand.js";
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT_COLOR,
  applyAccentColor,
  normalizeHexColor,
} from "../../lib/theme-color.js";

export function ThemeColorSettings({ settings, runtime, onUpdateSettings }) {
  const savedHex = normalizeHexColor(settings?.themeColor || APP_BRAND.themeColor) || DEFAULT_ACCENT_COLOR;
  const [selectedHex, setSelectedHex] = useState(savedHex);
  const [hexInput, setHexInput] = useState(savedHex.toUpperCase());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const sending = useRef(false);
  const lastSavedRef = useRef(savedHex);

  if (lastSavedRef.current !== savedHex) {
    lastSavedRef.current = savedHex;
    if (!sending.current) {
      setSelectedHex(savedHex);
      setHexInput(savedHex.toUpperCase());
    }
  }

  useEffect(() => {
    applyAccentColor(selectedHex, { persist: false });
  }, [selectedHex]);

  useEffect(() => () => {
    applyAccentColor(lastSavedRef.current, { persist: false });
  }, []);

  const pickColor = (hex) => {
    const normalized = normalizeHexColor(hex);
    if (!normalized) return;
    setError(null);
    setSelectedHex(normalized);
    setHexInput(normalized.toUpperCase());
  };

  const dirty = selectedHex !== savedHex;
  const isDefault = selectedHex === DEFAULT_ACCENT_COLOR;

  const persistColor = async (targetHex) => {
    if (sending.current) return;
    const normalized = normalizeHexColor(targetHex) || DEFAULT_ACCENT_COLOR;
    const wireValue = normalized === DEFAULT_ACCENT_COLOR ? "" : normalized;
    setError(null);
    if (!runtime) {
      applyAccentColor(wireValue, { persist: true });
      lastSavedRef.current = normalized;
      setSelectedHex(normalized);
      setHexInput(normalized.toUpperCase());
      ue.success("Color del sistema actualizado");
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      await onUpdateSettings({
        databaseId: settings.databaseId,
        version: settings.version,
        colorTema: wireValue,
      });
      lastSavedRef.current = normalized;
      applyAccentColor(wireValue, { persist: true });
      setSelectedHex(normalized);
      setHexInput(normalized.toUpperCase());
      ue.success(
        wireValue ? `Color del sistema guardado (${normalized.toUpperCase()})` : "Color clásico restaurado",
      );
    } catch (cause) {
      setError(cause?.message || "No se pudo guardar el color del sistema.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <SectionCard
      title="Color del sistema"
      description="Personaliza el color principal de botones, menú, enlaces y gráficos. Se aplica a todos los equipos del negocio."
      icon={Palette}
    >
      {error && <p role="alert" className="mb-4 text-sm text-destructive">{error}</p>}
      <div className="max-w-3xl space-y-5">
        <div className="flex flex-wrap gap-2.5" role="radiogroup" aria-label="Colores sugeridos">
          {ACCENT_PRESETS.map((preset) => {
            const active = selectedHex === preset.hex;
            return (
              <button
                key={preset.hex}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={`${preset.label} (${preset.hex})`}
                title={`${preset.label} (${preset.hex})`}
                disabled={busy}
                onClick={() => pickColor(preset.hex)}
                className={cn(
                  "flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-all",
                  active
                    ? "border-primary bg-accent text-accent-foreground shadow-sm"
                    : "border-border bg-card text-foreground hover:bg-muted/60",
                )}
              >
                <span
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: preset.hex,
                    boxShadow: "inset 0 0 0 1px rgb(0 0 0 / 0.14)",
                  }}
                >
                  {active && <Check className="h-3 w-3 text-white" />}
                </span>
                <span>{preset.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-muted/40 p-3.5">
          <label
            htmlFor="theme-accent-picker"
            className="flex cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground"
          >
            <input
              id="theme-accent-picker"
              type="color"
              aria-label="Elegir color personalizado"
              disabled={busy}
              value={selectedHex}
              onChange={(e) => pickColor(e.target.value)}
              className="h-10 w-12 cursor-pointer rounded-lg border border-border bg-card p-1"
            />
            <span>{"Color libre"}</span>
          </label>
          <Input
            id="theme-accent-hex"
            aria-label="Código hexadecimal del color"
            disabled={busy}
            value={hexInput}
            maxLength={7}
            spellCheck={false}
            onChange={(e) => {
              const raw = e.target.value.toUpperCase();
              setHexInput(raw);
              const valid = normalizeHexColor(raw);
              if (valid) {
                setError(null);
                setSelectedHex(valid);
              }
            }}
            onBlur={() => setHexInput(selectedHex.toUpperCase())}
            placeholder="#C3131F"
            className="h-10 w-28 rounded-xl bg-card font-mono text-sm uppercase"
          />
          <span className="text-xs text-muted-foreground">
            {"Vista previa en vivo · funciona en modo claro y oscuro."}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            className="rounded-xl"
            disabled={busy || !dirty}
            onClick={() => persistColor(selectedHex)}
          >
            <Save className="h-4 w-4" />
            {busy ? "Guardando…" : "Guardar color"}
          </Button>
          {dirty && (
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              disabled={busy}
              onClick={() => {
                setError(null);
                setSelectedHex(savedHex);
                setHexInput(savedHex.toUpperCase());
              }}
            >
              {"Descartar vista previa"}
            </Button>
          )}
          {!isDefault && (
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              disabled={busy}
              onClick={() => persistColor(DEFAULT_ACCENT_COLOR)}
            >
              <RotateCcw className="h-4 w-4" />
              {"Restaurar rojo original"}
            </Button>
          )}
        </div>
      </div>
    </SectionCard>
  );
}
