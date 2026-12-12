// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { balanceOf, formatDate } from "../../lib/accounts.js";
import { formatCashMoney, formatMoney } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
import { PAYMENT_METHODS } from "../../data/sales-options.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Input } from "../ui/input.jsx";
import { Button } from "../ui/button.jsx";

const PAYMENT_CONCEPTS = ["Saldo", "Abono", "Devolución"];

function toCents(value) {
  return Math.round((Number(value) || 0) * 100);
}

function allocateAcrossDocs(docs, totalAppliedCents) {
  let remaining = Math.max(0, totalAppliedCents);
  return docs.map((doc) => {
    const docBalCents = toCents(balanceOf(doc));
    const appliedCents = Math.min(docBalCents, remaining);
    remaining -= appliedCents;
    return {
      doc,
      balanceCents: docBalCents,
      appliedCents,
      remainingCents: docBalCents - appliedCents,
      amount: appliedCents / 100,
      previousBalance: docBalCents / 100,
      remainingAfter: (docBalCents - appliedCents) / 100,
    };
  });
}

function PaymentDialog({
  doc,
  docs,
  partyName,
  partyNameForDoc,
  partyLabel = "Cliente",
  verb,
  operational = false,
  cashOpen = true,
  canReturn = false,
  onRequestReturn,
  onOpenChange,
  onConfirm,
}) {
  const targetDocs = useMemo(() => {
    if (Array.isArray(docs) && docs.length > 0) return docs;
    return doc ? [doc] : [];
  }, [doc, docs]);

  const isMulti = targetDocs.length > 1;
  const singleDoc = targetDocs.length === 1 ? targetDocs[0] : null;
  const docsKey = targetDocs.map((d) => d.id).join(",");

  const amountInputRef = useRef(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("efectivo");
  const [checkRef, setCheckRef] = useState("");
  const [concept, setConcept] = useState(() => (verb === "Cobrar" ? "Abono" : "Saldo"));
  const [conceptTouched, setConceptTouched] = useState(false);
  const [cashRoundMode, setCashRoundMode] = useState("none"); // 'none' | 'down' | 'up'
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [retryFn, setRetryFn] = useState(null);
  const [snapshotBalance, setSnapshotBalance] = useState(null);

  const totalBalanceCents = useMemo(
    () => targetDocs.reduce((sum, d) => sum + toCents(balanceOf(d)), 0),
    [targetDocs],
  );
  const totalBalance = totalBalanceCents / 100;
  const totalDocAmount = useMemo(
    () => targetDocs.reduce((sum, d) => sum + (Number(d.amount) || 0), 0),
    [targetDocs],
  );
  const totalPaid = useMemo(
    () => targetDocs.reduce((sum, d) => sum + (Number(d.paid) || 0), 0),
    [targetDocs],
  );
  const balanceCentsPart = totalBalanceCents % 100;
  const balanceHasCents = balanceCentsPart !== 0;
  const floorPesos = Math.floor(totalBalanceCents / 100);
  const ceilPesos = balanceHasCents ? floorPesos + 1 : floorPesos;
  const adjDownCents = balanceHasCents ? -balanceCentsPart : 0;
  const adjUpCents = balanceHasCents ? 100 - balanceCentsPart : 0;

  useEffect(() => {
    if (targetDocs.length > 0) {
      const nextMethod = operational && !cashOpen ? "transferencia" : "efectivo";
      const nextCents = targetDocs.reduce((sum, d) => sum + toCents(balanceOf(d)), 0);
      const nextHasCents = nextCents % 100 !== 0;
      const nextFloor = Math.floor(nextCents / 100);
      setMethod(nextMethod);
      setCheckRef("");
      setCashRoundMode("none");
      setConceptTouched(false);
      if (verb === "Cobrar") {
        setAmount("");
        setConcept("Abono");
      } else if (nextMethod === "efectivo" && nextHasCents) {
        setAmount(nextFloor > 0 ? String(nextFloor) : "");
        setConcept("Abono");
      } else {
        setAmount(String(nextCents / 100));
        setConcept("Saldo");
      }
      setError(null);
      setRetryFn(null);
      setSnapshotBalance(null);
      setSending(false);
      const raf = window.requestAnimationFrame(() => amountInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [docsKey, verb]);

  const isCashMethod = method === "efectivo";
  const usingCentAdjustment = isCashMethod && balanceHasCents && cashRoundMode !== "none";
  const trimmedAmount = String(amount).trim();
  const validFormat = usingCentAdjustment
    ? true
    : isCashMethod
      ? /^\d{1,12}$/.test(trimmedAmount)
      : /^\d{1,12}(?:\.\d{1,2})?$/.test(trimmedAmount);

  const appliedCents = usingCentAdjustment
    ? totalBalanceCents
    : validFormat
      ? toCents(trimmedAmount)
      : 0;
  const appliedValue = appliedCents / 100;
  const centsAdjustmentCents = usingCentAdjustment
    ? (cashRoundMode === "up" ? adjUpCents : adjDownCents)
    : 0;
  const centsAdjustment = centsAdjustmentCents / 100;
  const cashAmountCents = appliedCents + centsAdjustmentCents;
  const cashAmount = cashAmountCents / 100;
  const remainingAfterCents = Math.max(0, totalBalanceCents - appliedCents);
  const settlesFullBalance = appliedCents > 0 && remainingAfterCents === 0;

  useEffect(() => {
    if (!conceptTouched && targetDocs.length > 0) {
      setConcept(settlesFullBalance ? "Saldo" : "Abono");
    }
  }, [settlesFullBalance, conceptTouched, docsKey]);

  const allocations = useMemo(
    () => allocateAcrossDocs(targetDocs, appliedCents),
    [targetDocs, appliedCents],
  );
  const activeAllocations = useMemo(
    () => allocations.filter((entry) => entry.appliedCents > 0),
    [allocations],
  );

  const cashBlocked = operational && isCashMethod && !cashOpen;
  const tooHigh = !usingCentAdjustment && validFormat && appliedCents > totalBalanceCents;
  const invalid = !validFormat || appliedCents <= 0 || tooHigh || cashBlocked || (usingCentAdjustment && cashAmountCents < 0);
  const locked = sending || Boolean(retryFn);

  const resolveParty = (d) => (partyNameForDoc ? partyNameForDoc(d) : partyName || "—");
  const distinctParties = useMemo(() => {
    const names = new Set(targetDocs.map((d) => resolveParty(d)));
    return [...names];
  }, [targetDocs, partyName, partyNameForDoc]);

  const descriptionText = singleDoc
    ? `${resolveParty(singleDoc)} · emitida ${formatDate(singleDoc.date)}`
    : distinctParties.length === 1
      ? `${distinctParties[0]} · ${targetDocs.length} facturas seleccionadas`
      : `${distinctParties.length} ${partyLabel.toLowerCase() === "suplidor" ? "suplidores" : `${partyLabel.toLowerCase()}s`} · ${targetDocs.length} facturas seleccionadas`;

  const buttonLabel = sending
    ? "Confirmando…"
    : retryFn
      ? `Reintentar ${verb.toLowerCase()}`
      : usingCentAdjustment
        ? `${verb} ${formatCashMoney(cashAmount)} (salda ${formatMoney(appliedValue)})`
        : `${verb} ${isCashMethod ? formatCashMoney(appliedValue) : formatMoney(appliedValue)}`;

  return (
    <Dialog open={targetDocs.length > 0} onOpenChange={(o) => !sending && onOpenChange(o)}>
      <DialogContent className="max-w-lg rounded-2xl">
        <DialogHeader>
          <DialogTitle>
            {singleDoc ? `${verb} ${singleDoc.document}` : `${verb} ${targetDocs.length} facturas`}
          </DialogTitle>
          <DialogDescription>{descriptionText}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-3 gap-2 rounded-xl bg-muted p-3 text-center text-xs">
          <div>
            <p className="text-muted-foreground">{isMulti ? "Facturas" : "Monto"}</p>
            <p className="text-sm font-semibold tabular-nums">
              {isMulti ? `${targetDocs.length} docs` : formatMoney(totalDocAmount)}
            </p>
          </div>
          <div>
            <p className="text-muted-foreground">{"Abonado"}</p>
            <p className="text-sm font-semibold tabular-nums">
              {formatMoney(totalPaid)}
            </p>
          </div>
          <div>
            <p className="text-muted-foreground">{isMulti ? "Balance total" : "Balance"}</p>
            <p className="text-sm font-semibold text-primary tabular-nums">
              {formatMoney(totalBalance)}
            </p>
          </div>
        </div>

        {isMulti && (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">{"Distribución por factura"}</span>
              <span>{"Se aplica desde la más antigua"}</span>
            </div>
            <div
              className="overflow-y-auto rounded-xl border border-border bg-card divide-y divide-border text-xs"
              style={{ maxHeight: 132 }}
            >
              {allocations.map((entry) => (
                <div key={entry.doc.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-foreground">{entry.doc.document}</span>
                    {distinctParties.length > 1 && (
                      <span className="ml-1.5 text-[11px] text-muted-foreground">
                        {resolveParty(entry.doc)}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 tabular-nums">
                    <span className="text-muted-foreground">{formatMoney(entry.previousBalance)}</span>
                    <span
                      className={cn(
                        "font-semibold",
                        entry.appliedCents > 0 ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground/60",
                      )}
                    >
                      {entry.appliedCents > 0 ? `→ ${formatMoney(entry.amount)}` : "—"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <Field
          label={isMulti ? "Monto total a aplicar RD$" : "Monto a abonar RD$"}
          error={
            tooHigh
              ? "No puede ser mayor que el balance"
              : !usingCentAdjustment && trimmedAmount !== "" && !validFormat
                ? isCashMethod
                  ? "En efectivo usa pesos enteros o ajusta los centavos abajo"
                  : "Indica un monto válido (hasta dos decimales)"
                : undefined
          }
        >
          <Input
            ref={amountInputRef}
            placeholder={isCashMethod ? String(floorPesos || totalBalance) : totalBalance.toFixed(2)}
            type="number"
            step={isCashMethod ? "1" : "0.01"}
            min={isCashMethod ? "1" : "0.01"}
            inputMode={isCashMethod ? "numeric" : "decimal"}
            disabled={locked}
            value={usingCentAdjustment ? String(cashAmount) : amount}
            onChange={(e) => {
              setCashRoundMode("none");
              setAmount(e.target.value);
            }}
            className={cn(inputClass, "text-base font-semibold")}
            autoFocus={true}
          />
          <div className="flex flex-wrap gap-1.5 pt-1">
            {[0.25, 0.5, 1].map((f) => {
              const target = isCashMethod
                ? (f === 1 && balanceHasCents ? floorPesos : Math.min(floorPesos, Math.round(totalBalance * f)))
                : Math.round(totalBalance * f * 100) / 100;
              return (
                <button
                  type="button"
                  disabled={locked || (f !== 1 && target <= 0) || (f === 1 && totalBalanceCents <= 0)}
                  onClick={() => {
                    if (f === 1 && isCashMethod && balanceHasCents) {
                      setCashRoundMode("down");
                      setAmount(String(floorPesos));
                    } else {
                      setCashRoundMode("none");
                      setAmount(String(target));
                    }
                  }}
                  className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
                  key={f}
                >
                  {f === 1 ? "Saldar todo" : `${f * 100}%`}
                </button>
              );
            })}
          </div>
        </Field>

        <Field label="Forma de pago">
          <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-muted p-1 sm:grid-cols-4">
            {PAYMENT_METHODS.map((m) => (
              <button
                type="button"
                disabled={locked}
                aria-pressed={method === m.value}
                onClick={() => {
                  setMethod(m.value);
                  setCashRoundMode("none");
                  if (m.value === "efectivo" && trimmedAmount.includes(".")) {
                    const whole = Math.min(floorPesos, Math.floor(Number(trimmedAmount) || 0));
                    setAmount(whole > 0 ? String(whole) : "");
                  } else if (m.value !== "efectivo" && balanceHasCents && (Number(trimmedAmount) === floorPesos || usingCentAdjustment)) {
                    setAmount(String(totalBalance));
                  }
                }}
                className={cn(
                  "h-9 rounded-lg text-xs font-medium transition-all disabled:opacity-50",
                  method === m.value
                    ? "bg-card shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={m.value}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div
            data-payment-method-slot="true"
            style={{ height: 88 }}
            className={cn(
              "mt-2 flex flex-col justify-center overflow-hidden rounded-xl border px-3 py-2 text-xs transition-colors",
              isCashMethod && balanceHasCents
                ? "border-amber-500/30 bg-amber-500/10"
                : "border-border bg-muted/40",
            )}
          >
            {isCashMethod && balanceHasCents ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate font-semibold text-amber-800 tabular-nums dark:text-amber-300">
                    {usingCentAdjustment
                      ? `Caja: ${formatCashMoney(cashAmount)} · Balance final: RD$ 0.00`
                      : "Ajuste de centavos en efectivo (caja sin centavos)"}
                  </p>
                  {usingCentAdjustment && (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => {
                        setCashRoundMode("none");
                        setAmount(floorPesos > 0 ? String(floorPesos) : "");
                      }}
                      className="shrink-0 text-[11px] font-medium text-muted-foreground underline hover:text-foreground"
                    >
                      {"Quitar"}
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={locked}
                    aria-pressed={cashRoundMode === "down"}
                    onClick={() => {
                      setCashRoundMode("down");
                      setAmount(String(floorPesos));
                    }}
                    className={cn(
                      "flex h-11 flex-col justify-center rounded-lg border px-2.5 text-left transition-colors disabled:opacity-50",
                      cashRoundMode === "down"
                        ? "border-primary bg-card text-foreground shadow-sm"
                        : "border-border bg-card/75 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span className="truncate font-semibold leading-tight tabular-nums text-foreground">
                      {`Saldar con ${formatCashMoney(floorPesos)}`}
                    </span>
                    <span className="truncate text-[11px] leading-tight text-amber-700 tabular-nums dark:text-amber-400">
                      {`Ajuste −${formatMoney(Math.abs(adjDownCents) / 100)}`}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={locked}
                    aria-pressed={cashRoundMode === "up"}
                    onClick={() => {
                      setCashRoundMode("up");
                      setAmount(String(ceilPesos));
                    }}
                    className={cn(
                      "flex h-11 flex-col justify-center rounded-lg border px-2.5 text-left transition-colors disabled:opacity-50",
                      cashRoundMode === "up"
                        ? "border-primary bg-card text-foreground shadow-sm"
                        : "border-border bg-card/75 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span className="truncate font-semibold leading-tight tabular-nums text-foreground">
                      {`Saldar con ${formatCashMoney(ceilPesos)}`}
                    </span>
                    <span className="truncate text-[11px] leading-tight text-emerald-700 tabular-nums dark:text-emerald-400">
                      {`Ajuste +${formatMoney(adjUpCents / 100)}`}
                    </span>
                  </button>
                </div>
              </div>
            ) : method === "cheque" ? (
              <div className="space-y-1.5">
                <label htmlFor="payment-check-ref" className="block text-[11px] font-medium text-muted-foreground">
                  {"No. de cheque (opcional)"}
                </label>
                <Input
                  id="payment-check-ref"
                  disabled={locked}
                  value={checkRef}
                  onChange={(e) => setCheckRef(e.target.value)}
                  placeholder="Ej. CH-004521 · Banco"
                  className="h-9 rounded-lg bg-card px-3 text-sm"
                />
              </div>
            ) : (
              <div className="space-y-0.5">
                <p className="font-medium text-foreground">
                  {method === "efectivo"
                    ? (verb === "Cobrar" ? "Entrada en efectivo a la caja abierta" : "Salida en efectivo de la caja abierta")
                    : method === "tarjeta"
                      ? "Operación con tarjeta"
                      : "Transferencia bancaria"}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {method === "efectivo"
                    ? "Este balance está en pesos enteros y se reflejará en el turno de caja."
                    : "Se aplica el monto exacto con centavos sin mover el efectivo físico de caja."}
                </p>
              </div>
            )}
          </div>
        </Field>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{"Concepto"}</span>
            {singleDoc && canReturn && onRequestReturn && singleDoc.hasReturnableItems !== false && (
              <button
                type="button"
                disabled={locked}
                onClick={() => {
                  onOpenChange(false);
                  onRequestReturn(singleDoc);
                }}
                className={cn(
                  "inline-flex items-center gap-1 text-[11px] font-medium transition-colors disabled:opacity-50",
                  concept === "Devolución"
                    ? "font-semibold text-primary hover:underline"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <RotateCcw className="h-3 w-3" />
                {"Devolver artículos"}
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-muted p-1">
            {PAYMENT_CONCEPTS.map((option) => (
              <button
                key={option}
                type="button"
                disabled={locked}
                aria-pressed={concept === option}
                onClick={() => {
                  setConcept(option);
                  setConceptTouched(true);
                }}
                className={cn(
                  "h-9 rounded-lg text-xs font-medium transition-all disabled:opacity-50",
                  concept === option
                    ? "bg-card shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option}
              </button>
            ))}
          </div>
        </div>

        {cashBlocked && (
          <p role="alert" className="text-xs font-medium text-primary">
            {"Abre la caja para registrar un movimiento en efectivo, o elige tarjeta, transferencia o cheque."}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-primary">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            data-shortcut-submit="true"
            className="h-11 w-full rounded-xl font-semibold"
            disabled={(!retryFn && invalid) || sending}
            onClick={async () => {
              if ((!retryFn && invalid) || sending) return;
              const initialBalance = snapshotBalance ?? totalBalance;
              setSending(true);
              setError(null);
              try {
                await onConfirm({
                  amount: appliedValue,
                  cashAmount,
                  centsAdjustment,
                  method,
                  reference: method === "cheque" ? checkRef.trim() : "",
                  note: concept,
                  allocations: activeAllocations,
                  isMulti: activeAllocations.length > 1,
                  retryAction: retryFn,
                  recordedPreviousBalance: initialBalance,
                });
                setRetryFn(null);
                setSnapshotBalance(null);
              } catch (cause) {
                setError(cause?.message || "No se pudo registrar el abono.");
                if (cause?.uncertain && typeof cause.retry === "function") {
                  setRetryFn(() => cause.retry);
                  setSnapshotBalance(initialBalance);
                } else if (cause?.definitive) {
                  setRetryFn(null);
                  setSnapshotBalance(null);
                }
              } finally {
                setSending(false);
              }
            }}
          >
            {buttonLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
export { PaymentDialog };
