// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { formatMoney } from "../../lib/format.js";
import { Button } from "../ui/button.jsx";
import { newId } from "../../data/new-id.js";
import { Plus } from "lucide-react";
import { cascadeFromListPrice, factorFromPercent } from "../../lib/pricing.js";
import { Input } from "../ui/input.jsx";
import { toast as ue } from "sonner";
import { Trash2 } from "lucide-react";
import { Calculator } from "lucide-react";
import { normalizeFormula } from "../../../../src/domain/pricing.js";
import { ConfirmDialog } from "./confirm-dialog.jsx";
import { useRef, useState } from "react";
var SAMPLE_LIST = 100;
const CASCADE_LEVELS = [
  { key: "p2", label: "P/Mayor (+%)", aria: "P2 ganancia %" },
  { key: "p1", label: "Detalle (+%)", aria: "P1 ganancia %" },
];
function PriceFormulasEditor({ formulas, rounding, usage, onSave, onDelete, runtime }) {
  const [toDelete, setToDelete] = useState(null);
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false);
  const retryActionRef = useRef(null);
  const visible = draft && !formulas.some(f => f.id === draft.id) ? [...formulas, draft] : formulas;
  const update = (f, patch) => {
    const next = { ...f, ...patch };
    if (runtime) {
      setError(null);
      retryActionRef.current = null;
      setDraft(next);
    } else onSave(next);
  };
  const add = () => {
    if (runtime) {
      setError(null);
      retryActionRef.current = null;
      setDraft({ id: crypto.randomUUID(), databaseId: runtime.databaseId, name: "",
        costFactor: 1.12, margins: { p1: 15, p2: 13, p3: 0 } });
    } else onSave({ id: newId("f"), name: "Nueva fórmula", costFactor: 1.12, margins: { p1: 15, p2: 13, p3: 0 } });
  };
  const save = async () => {
    if (inFlight.current || !draft) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      if (retryActionRef.current) {
        await retryActionRef.current();
      } else {
        const normalizedDraft = {
          ...draft,
          margins: { ...draft.margins, p3: 0 },
        };
        normalizeFormula(normalizedDraft);
        await onSave(normalizedDraft);
      }
      retryActionRef.current = null;
      setDraft(null);
      setUncertain(false);
      ue.success("Fórmula guardada");
    } catch (cause) {
      setError(cause.message);
      if (cause?.uncertain && typeof cause.retry === "function") {
        retryActionRef.current = cause.retry;
        setUncertain(true);
      } else if (cause?.definitive) {
        retryActionRef.current = null;
        setUncertain(false);
      } else {
        setUncertain(Boolean(cause.uncertain));
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 rounded-xl bg-muted/60 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
        <p className="text-muted-foreground">
          <span className="font-medium text-foreground">
            {"Cálculo en cascada por suplidor:"}
          </span>
          {" P/Lista × ajuste ="}{" "}
          <span className="font-medium text-foreground">{"Costo"}</span>
          {" → Costo + % P/Mayor = "}
          <span className="font-medium text-foreground">{"P/Mayor"}</span>
          {" → P/Mayor + % Detalle = "}
          <span className="font-medium text-foreground">{"Detalle"}</span>
          {". En Compras se muestran como sugerencia sin cambiar precios existentes. Ejemplo con P/Lista de "}
          {formatMoney(SAMPLE_LIST)}
          {"."}
        </p>
        <Button
          variant="outline"
          className="shrink-0 rounded-xl bg-card"
          disabled={Boolean(draft)}
          onClick={add}
        >
          <Plus />
          {"Agregar fórmula"}
        </Button>
      </div>
      <div className="space-y-3">
        {visible.map((record) => {
          const editing = draft?.id === record.id;
          const f = editing ? draft : record;
          const locked = busy || uncertain || (draft && !editing);
          let sample, previewError;
          try {
            const calc = cascadeFromListPrice(
              String(SAMPLE_LIST),
              { costFactor: f.costFactor, margins: { ...f.margins, p3: 0 } },
              rounding,
            );
            sample = {
              cost: Number(calc.costExact),
              p2: Number(calc.prices.p2),
              p1: Number(calc.prices.p1),
            };
          } catch (cause) {
            previewError = cause.message;
          }
          return (
            <div className="rounded-2xl border border-border p-4" key={f.id}>
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-[200px] flex-1 space-y-1.5">
                  <p className="text-xs text-muted-foreground">{"Nombre / Suplidor"}</p>
                  <Input
                    disabled={locked}
                    aria-label="Nombre de la fórmula"
                    value={f.name}
                    onChange={(e) =>
                      update(f, {
                        name: e.target.value,
                      })
                    }
                    className="h-10 rounded-xl font-medium"
                  />
                </div>
                <div className="w-32 space-y-1.5">
                  <p className="text-xs text-muted-foreground">
                    {"Costo (× P/Lista)"}
                  </p>
                  <Input
                    type="number"
                    step="any"
                    disabled={locked}
                    aria-label="Ajuste costo"
                    value={f.costFactor}
                    onChange={(e) =>
                      update(f, {
                        costFactor: runtime ? e.target.value : Number(e.target.value) || 1,
                      })
                    }
                    className="h-10 rounded-xl tabular-nums"
                  />
                </div>
                {CASCADE_LEVELS.map(({ key, label, aria }) => (
                  <div className="w-28 space-y-1.5" key={key}>
                    <p className="text-xs text-muted-foreground">
                      {label}
                      {factorFromPercent(f.margins[key]) && (
                        <span className="ml-1 font-mono text-[11px] opacity-75">
                          ({factorFromPercent(f.margins[key])})
                        </span>
                      )}
                    </p>
                    <Input
                      type="number"
                      disabled={locked}
                      step="any"
                      aria-label={aria}
                      value={f.margins[key]}
                      onChange={(e) =>
                        update(f, {
                          margins: {
                            ...f.margins,
                            [key]: runtime ? e.target.value : Number(e.target.value) || 0,
                          },
                        })
                      }
                      className="h-10 rounded-xl tabular-nums"
                    />
                  </div>
                ))}
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-10 w-10 text-muted-foreground hover:bg-accent hover:text-primary"
                  onClick={() =>
                    usage[f.id]
                      ? ue.error("Fórmula en uso", {
                          description: `La usan ${usage[f.id]} suplidor(es).`,
                        })
                      : setToDelete(f)
                  }
                  disabled={Boolean(draft)}
                  aria-label="Eliminar fórmula"
                >
                  <Trash2 />
                </Button>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {sample ? (
                  <>
                    <span className="inline-flex items-center gap-1.5">
                      <Calculator className="h-3.5 w-3.5 text-primary" />
                      {"Costo "}
                      <span className="font-medium text-foreground">
                        {formatMoney(sample.cost)}
                      </span>
                    </span>
                    <span>
                      {"Sug. P/Mayor "}
                      <span className="font-medium text-foreground">
                        {formatMoney(sample.p2)}
                      </span>
                    </span>
                    <span>
                      {"Sug. Detalle "}
                      <span className="font-medium text-foreground">
                        {formatMoney(sample.p1)}
                      </span>
                    </span>
                  </>
                ) : (
                  <span role="alert" className="font-medium text-primary">
                    {previewError}
                  </span>
                )}
                {usage[f.id] ? (
                  <span className="ml-auto">
                    {"Usada por "}
                    {usage[f.id]}
                    {" suplidor(es)"}
                  </span>
                ) : null}
              </div>
              {editing && <div className="mt-3 space-y-2">
                {error && <p role="alert" className="text-sm text-primary">{error}</p>}
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy || !f.name.trim()} className="rounded-xl" onClick={save}>
                    {busy ? "Confirmando…" : uncertain ? "Reintentar" : "Guardar fórmula"}
                  </Button>
                  <Button variant="outline" disabled={busy || uncertain} className="rounded-xl" onClick={() => { setDraft(null); setError(null); }}>
                    Descartar cambios
                  </Button>
                </div>
              </div>}
            </div>
          );
        })}
      </div>
      <ConfirmDialog
        open={Boolean(toDelete)}
        onOpenChange={(o) => !o && setToDelete(null)}
        title="¿Eliminar fórmula de precios?"
        description={`Se eliminará "${toDelete?.name ?? ""}".`}
        confirmLabel="Eliminar"
        onConfirm={async () => {
          if (toDelete) await onDelete(runtime ? toDelete : toDelete.id);
          setToDelete(null);
        }}
      />
    </div>
  );
}
export { PriceFormulasEditor };
