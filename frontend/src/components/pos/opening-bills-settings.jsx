import { useState } from "react";
import { Banknote } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Switch } from "../ui/switch.jsx";

const OPTIONAL_BILLS = [
  { value: 200, label: "Billete de RD$ 200", hint: "Opcional · inicia en 0 al abrir caja" },
  { value: 1000, label: "Billete de RD$ 1,000", hint: "Opcional · inicia en 0 al abrir caja" },
  { value: 2000, label: "Billete de RD$ 2,000", hint: "Opcional · inicia en 0 al abrir caja" },
];

export function OpeningBillsSettings({ settings, runtime, onUpdateSettings, className = "" }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  if (!runtime || !runtime.isOwner) return null;

  const activeList = Array.isArray(settings?.openingOptionalBills) ? settings.openingOptionalBills : [];
  const activeSet = new Set(activeList);

  const toggleBill = async (denom, checked) => {
    if (saving || runtime.busy || !settings?.databaseId || !settings?.version) return;
    setError(null);
    const next = OPTIONAL_BILLS
      .map((item) => item.value)
      .filter((value) => (value === denom ? checked : activeSet.has(value)));
    setSaving(true);
    try {
      await onUpdateSettings({
        databaseId: settings.databaseId,
        version: settings.version,
        billetesAperturaOpcionales: next,
      });
      ue.success("Billetes de apertura actualizados", {
        description: next.length
          ? `Activos en Abrir caja: ${next.map((v) => `RD$ ${v.toLocaleString("en-US")}`).join(", ")}.`
          : "Solo se mostrarán las 6 denominaciones base (RD$ 10,600).",
      });
    } catch (cause) {
      setError(cause?.message || "No se pudo guardar la configuración de billetes.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SectionCard
      title="Billetes al abrir caja"
      description="Base fija: RD$ 5, 10, 25, 50, 100 y 500 (RD$ 10,600). Activa papeletas adicionales solo si las usas al iniciar el turno."
      icon={Banknote}
      className={className}
      actions={
        <span
          className={
            activeList.length > 0
              ? "inline-flex items-center rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
              : "inline-flex items-center rounded-full bg-muted px-3 py-1 text-xs font-medium text-muted-foreground"
          }
        >
          {activeList.length > 0
            ? `+${activeList.length} ${activeList.length === 1 ? "activo" : "activos"}`
            : "Solo base"}
        </span>
      }
    >
      {error && (
        <p role="alert" className="mb-3 rounded-xl border border-border bg-accent/60 px-3 py-2 text-xs font-medium text-primary">
          {error}
        </p>
      )}
      <div className="space-y-2.5">
        {OPTIONAL_BILLS.map((bill) => {
          const checked = activeSet.has(bill.value);
          return (
            <label
              key={bill.value}
              className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-border bg-card px-4 py-3 transition-colors hover:bg-muted/40"
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{bill.label}</p>
                <p className="text-xs text-muted-foreground">{bill.hint}</p>
              </div>
              <Switch
                aria-label={bill.label}
                disabled={saving || Boolean(runtime.busy)}
                checked={checked}
                onCheckedChange={(nextChecked) => toggleBill(bill.value, Boolean(nextChecked))}
              />
            </label>
          );
        })}
      </div>
    </SectionCard>
  );
}
