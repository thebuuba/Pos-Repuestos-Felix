// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog.jsx";
import { Field } from "./form-field.jsx";
import { Select } from "../ui/select.jsx";
import { SelectTrigger } from "../ui/select.jsx";
import { inputClass } from "./form-field.jsx";
import { SelectValue } from "../ui/select.jsx";
import { SelectContent } from "../ui/select.jsx";
import { SelectItem } from "../ui/select.jsx";
import { Input } from "../ui/input.jsx";
import { Switch } from "../ui/switch.jsx";
import { Button } from "../ui/button.jsx";
import { useEffect } from "react";
import { useState, useRef } from "react";
function PartyFormSheet({
  open,
  onOpenChange,
  title,
  description,
  fields,
  initial,
  submitLabel,
  onSave,
}) {
  const [values, setValues] = useState(initial);
  const [tried, setTried] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const retry = useRef(null);
  const busy = useRef(false);
  useEffect(() => {
    if (open) {
      setValues(initial);
      setTried(false);
      setError(null);
      retry.current = null;
    }
  }, [open]);
  const missing = fields.filter((f) => {
    if (!f.required) return false;
    const val = values[f.key];
    return typeof val === "string" ? !val.trim() : !val;
  });
  return (
    <Dialog open={open} onOpenChange={value => { if (!busy.current) onOpenChange(value); }}>
      <DialogContent
        className="max-w-lg overflow-y-auto rounded-2xl p-6"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 2rem)", borderRadius: "1rem" }}
        closeDisabled={sending}
      >
        <DialogHeader className="min-w-0 border-b border-border pb-4 pr-6 text-left">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <fieldset disabled={sending || !!retry.current} className="grid min-w-0 gap-3 sm:grid-cols-2">
          {fields.map((f, i) => {
            const fieldDisabled = sending || !!retry.current || Boolean(f.disabledWhen?.(values));
            if (f.type === "switch") {
              return (
                <label
                  htmlFor={"party-" + f.key}
                  className={f.fullWidth || f.span === 2
                    ? "flex min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3 sm:col-span-2"
                    : "flex min-w-0 cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3"}
                  key={f.key}
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">{f.label}</p>
                    {f.hint && (
                      <p className="text-xs text-muted-foreground">{f.hint}</p>
                    )}
                  </div>
                  <Switch
                    id={"party-" + f.key}
                    aria-label={f.label}
                    disabled={fieldDisabled}
                    checked={Boolean(values[f.key])}
                    onCheckedChange={(checked) =>
                      setValues((s) => ({
                        ...s,
                        [f.key]: Boolean(checked),
                      }))
                    }
                  />
                </label>
              );
            }
            const fieldHint = typeof f.hint === "function" ? f.hint(values) : f.hint;
            return (
              <Field
                htmlFor={"party-" + f.key}
                label={f.label}
                hint={fieldHint}
                className={f.fullWidth || f.key === "name" || f.span === 2 || (f.key === "address" && f.span !== 1)
                  ? "min-w-0 sm:col-span-2"
                  : "min-w-0"}
                error={tried && missing.includes(f) ? "Requerido" : undefined}
                key={f.key}
              >
                {f.type === "select" ? (
                  <Select
                    disabled={fieldDisabled}
                    value={values[f.key]}
                    onValueChange={(v) =>
                      setValues((s) => ({
                        ...s,
                        [f.key]: v,
                      }))
                    }
                  >
                    <SelectTrigger id={"party-" + f.key} className={inputClass}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {f.options?.map((o) => (
                        <SelectItem value={o.value} key={o.value}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <Input
                    id={"party-" + f.key}
                    type={f.type === "number" ? "number" : "text"}
                    disabled={fieldDisabled}
                    value={values[f.key] ?? ""}
                    onChange={(e) =>
                      setValues((s) => ({
                        ...s,
                        [f.key]: e.target.value,
                      }))
                    }
                    placeholder={fieldDisabled && f.disabledPlaceholder ? f.disabledPlaceholder : f.placeholder}
                    className={inputClass}
                    autoFocus={i === 0}
                  />
                )}
              </Field>
            );
          })}
        </fieldset>
        {error && <p role="alert" className="break-words text-sm text-primary">{error}</p>}
        <DialogFooter className="gap-2 border-t border-border pt-4 sm:space-x-0">
          <Button
            variant="outline"
            className="h-11 rounded-xl bg-card"
            disabled={sending}
            onClick={() => onOpenChange(false)}
          >
            {"Cancelar"}
          </Button>
          <Button
            data-shortcut-submit="true"
            className="h-11 flex-1 rounded-xl font-semibold"
            disabled={sending}
            onClick={async () => {
              if (busy.current) return;
              setTried(true);
              if (missing.length && !retry.current) return;
              busy.current = true;
              setSending(true);
              setError(null);
              try { await (retry.current ? retry.current() : onSave(values)); retry.current = null; onOpenChange(false); }
              catch (cause) { setError(cause.message); retry.current = cause.definitive ? null : cause.retry ?? retry.current; }
              finally { busy.current = false; setSending(false); }
            }}
          >
            {sending ? "Guardando…" : retry.current ? "Reintentar" : submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
export { PartyFormSheet };
