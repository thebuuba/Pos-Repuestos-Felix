import { useEffect, useState } from "react";
import { Inbox, RefreshCw, Save } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Button } from "../ui/button.jsx";
import { Switch } from "../ui/switch.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import {
  fetchDrawerSettings,
  isDesktopHardware,
  openPhysicalCashDrawer,
  saveDrawerSettings,
} from "../../data/cash-drawer.js";

const DEFAULT_PRINTER_VALUE = "__default__";

export function CashDrawerSettings() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [printers, setPrinters] = useState([]);
  const [defaultPrinter, setDefaultPrinter] = useState(null);
  const [printer, setPrinter] = useState("");
  const [pin, setPin] = useState("both");
  const [autoOpenOnCash, setAutoOpenOnCash] = useState(true);

  const load = async () => {
    setLoading(true);
    try {
      const info = await fetchDrawerSettings();
      setPrinters(info.printers || []);
      setDefaultPrinter(info.defaultPrinter || null);
      setPrinter(info.config?.printer || "");
      setPin(info.config?.pin || "both");
      setAutoOpenOnCash(info.config?.autoOpenOnCash !== false);
    } catch (err) {
      ue.error(err?.message || "No se pudo consultar las impresoras de Windows.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (isDesktopHardware()) load();
  }, []);

  if (!isDesktopHardware()) return null;

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveDrawerSettings({ printer, pin, autoOpenOnCash });
      ue.success("Configuración de gaveta guardada en este equipo");
    } catch (err) {
      ue.error(err?.message || "No se pudo guardar la configuración de gaveta.");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await openPhysicalCashDrawer({ printer, pin });
      if (res.ok) {
        ue.success("Pulso enviado a la gaveta", {
          description: res.printer ? `Impresora: ${res.printer}` : undefined,
        });
      } else {
        ue.error(res.error || "No se pudo abrir la gaveta.");
      }
    } catch (err) {
      ue.error(err?.message || "No se pudo abrir la gaveta.");
    } finally {
      setTesting(false);
    }
  };

  const selectValue = printer ? printer : DEFAULT_PRINTER_VALUE;
  const knownPrinters = printer && !printers.includes(printer) ? [printer, ...printers] : printers;

  return (
    <SectionCard
      title="Caja registradora física (RJ11 · este equipo)"
      description="Abre la gaveta conectada por cable RJ11 a tu impresora térmica usando F12 o al cobrar en efectivo, sin imprimir papel."
      icon={Inbox}
      className="mt-6"
    >
      <div className="grid min-w-0 max-w-3xl gap-4 sm:grid-cols-3">
        <Field
          label="Impresora térmica de la gaveta"
          htmlFor="drawer-printer"
          hint={defaultPrinter ? `Predeterminada en Windows: ${defaultPrinter}` : "Usa la predeterminada de Windows"}
          className="sm:col-span-2"
        >
          <div className="flex items-center gap-2">
            <Select
              disabled={loading || saving}
              value={selectValue}
              onValueChange={(v) => setPrinter(v === DEFAULT_PRINTER_VALUE ? "" : v)}
            >
              <SelectTrigger id="drawer-printer" className={inputClass}>
                <SelectValue placeholder="Impresora predeterminada de Windows" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_PRINTER_VALUE}>
                  {defaultPrinter ? `Predeterminada (${defaultPrinter})` : "Impresora predeterminada de Windows"}
                </SelectItem>
                {knownPrinters.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-11 w-11 shrink-0 rounded-xl"
              disabled={loading}
              onClick={load}
              title="Actualizar impresoras de Windows"
              aria-label="Actualizar impresoras de Windows"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </Field>
        <Field label="Pulso RJ11 (ESC/POS)" htmlFor="drawer-pin">
          <Select disabled={loading || saving} value={pin} onValueChange={setPin}>
            <SelectTrigger id="drawer-pin" className={inputClass}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="both">Pin 2 y Pin 5 (recomendado)</SelectItem>
              <SelectItem value="pin2">Solo Pin 2 (Epson / Xprinter)</SelectItem>
              <SelectItem value="pin5">Solo Pin 5</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <label className="flex items-center justify-between gap-4 rounded-xl border border-border p-4 sm:col-span-3">
          <div>
            <p className="text-sm font-medium">Abrir gaveta automáticamente al cobrar</p>
            <p className="text-xs text-muted-foreground">
              Envía el pulso de apertura al confirmar ventas al contado en efectivo, abonos iniciales a crédito y cobros/abonos en Cuentas x cobrar (además de F12 en cualquier momento).
            </p>
          </div>
          <Switch disabled={loading || saving} checked={autoOpenOnCash} onCheckedChange={setAutoOpenOnCash} />
        </label>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button type="button" className="rounded-xl" disabled={loading || saving} onClick={handleSave}>
          <Save className="h-4 w-4" />
          {saving ? "Guardando…" : "Guardar gaveta"}
        </Button>
        <Button type="button" variant="outline" className="rounded-xl" disabled={loading || testing} onClick={handleTest}>
          <Inbox className="h-4 w-4" />
          {testing ? "Enviando pulso…" : "Probar gaveta (F12)"}
        </Button>
      </div>
    </SectionCard>
  );
}
