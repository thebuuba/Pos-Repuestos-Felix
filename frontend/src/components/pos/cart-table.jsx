// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button.jsx";
import { Check, Minus, PackageOpen, Plus, RotateCcw, Trash2, TriangleAlert, X } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { formatMoney, formatNumber, formatUnitMoney } from "../../lib/format.js";
import { parseCartQuantityExpression } from "../../data/operational-sales.js";
import { focusFirstSelector, isTouchMobile } from "../../data/keyboard-shortcuts.js";
import { ConfirmDialog } from "./confirm-dialog.jsx";
const CART_QTY_SELECTOR = ".sale-cart-qty-input, .sale-cart-add-qty-input";
var LEVEL_LABEL = {
  p1: "P1",
  p2: "P2",
  p3: "P3",
};
function focusSaleSearch() {
  if (!isTouchMobile()) {
    window.setTimeout(() => focusFirstSelector("[data-sale-search]"), 0);
  }
}
function formatEditablePrice(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "";
  const fixed4 = num.toFixed(4);
  if (fixed4.endsWith("00")) return num.toFixed(2);
  return fixed4.replace(/0+$/, "");
}
function CartPriceInput({ value, priceEdited, label, onCommit }) {
  const [draft, setDraft] = useState(() => formatEditablePrice(value));
  const [editing, setEditing] = useState(false);
  const cancelledRef = useRef(false);
  useEffect(() => {
    if (!editing) setDraft(formatEditablePrice(value));
  }, [value, editing]);
  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setEditing(false);
      setDraft(formatEditablePrice(value));
      return;
    }
    setEditing(false);
    const clean = draft.trim().replace(",", ".");
    if (!clean) {
      setDraft(formatEditablePrice(value));
      return;
    }
    const normalized = clean.startsWith(".")
      ? "0" + clean
      : clean.endsWith(".")
        ? clean.slice(0, -1)
        : clean;
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDraft(formatEditablePrice(value));
      return;
    }
    if (Math.abs(parsed - Number(value)) < 1e-6) {
      setDraft(formatEditablePrice(value));
      return;
    }
    const ok = onCommit(normalized);
    if (ok === false) setDraft(formatEditablePrice(value));
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={label}
      value={editing ? draft : formatUnitMoney(value)}
      onFocus={(e) => {
        cancelledRef.current = false;
        setEditing(true);
        setDraft(formatEditablePrice(value));
        const inputEl = e.currentTarget;
        window.setTimeout(() => inputEl.select(), 0);
      }}
      onChange={(e) => {
        const next = e.target.value;
        if (/^[0-9]*[.,]?[0-9]{0,4}$/.test(next)) setDraft(next);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
          focusSaleSearch();
        } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          const allPrices = Array.from(document.querySelectorAll(".sale-cart-price-input"));
          const allQtys = Array.from(document.querySelectorAll(CART_QTY_SELECTOR));
          const idx = allPrices.indexOf(e.currentTarget);
          e.currentTarget.blur();
          if (!isTouchMobile()) {
            if (e.shiftKey) {
              const sameQty = idx >= 0 ? allQtys[idx] : null;
              window.setTimeout(() => (sameQty ? sameQty.focus() : focusFirstSelector("[data-sale-search]")), 0);
            } else {
              const nextQty = idx >= 0 && idx + 1 < allQtys.length ? allQtys[idx + 1] : null;
              window.setTimeout(() => (nextQty ? nextQty.focus() : focusFirstSelector("[data-sale-search]")), 0);
            }
          }
        } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey) {
          const allPrices = Array.from(document.querySelectorAll(".sale-cart-price-input"));
          const idx = allPrices.indexOf(e.currentTarget);
          if (idx !== -1 && allPrices.length > 1) {
            const nextIdx = Math.max(0, Math.min(allPrices.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
            if (nextIdx !== idx) {
              e.preventDefault();
              allPrices[nextIdx].focus();
            }
          }
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelledRef.current = true;
          setEditing(false);
          setDraft(formatEditablePrice(value));
          e.currentTarget.blur();
          focusSaleSearch();
        }
      }}
      className={cn(
        "sale-cart-price-input",
        priceEdited && "sale-cart-price-edited",
      )}
    />
  );
}
function CartQuantityInput({ value, label, overStock, onCommit, onPreviewChange, onRemoveLine }) {
  const [draft, setDraft] = useState(String(value));
  const [editing, setEditing] = useState(false);
  const cancelledRef = useRef(false);
  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);
  const updatePreview = (text) => {
    if (!onPreviewChange) return;
    if (!text.includes("+")) {
      onPreviewChange(null);
      return;
    }
    const parsed = parseCartQuantityExpression(text, value);
    onPreviewChange(parsed && parsed.mode === "add" ? parsed : null);
  };
  const commit = () => {
    onPreviewChange?.(null);
    if (cancelledRef.current) {
      cancelledRef.current = false;
      setEditing(false);
      setDraft(String(value));
      return;
    }
    setEditing(false);
    const parsed = parseCartQuantityExpression(draft, value);
    if (!parsed) {
      setDraft(String(value));
      return;
    }
    if (parsed.mode === "replace" && parsed.numericNext === value) {
      setDraft(String(value));
      return;
    }
    const meta = parsed.mode === "add"
      ? { addedDelta: parsed.delta, previousQty: parsed.base }
      : undefined;
    const ok = onCommit(parsed.nextValue, meta);
    if (ok === false) setDraft(String(value));
  };
  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={label}
      title="Escribe la cantidad exacta, o +cantidad para sumar (ej. +36)"
      value={editing ? draft : String(value)}
      onFocus={(e) => {
        cancelledRef.current = false;
        setEditing(true);
        setDraft(String(value));
        onPreviewChange?.(null);
        e.target.select();
      }}
      onChange={(e) => {
        const next = e.target.value;
        if (
          /^\+?\s*[0-9]*[.,]?[0-9]{0,2}$/.test(next) ||
          /^[0-9]*[.,]?[0-9]{0,2}\s*\+\s*[0-9]*[.,]?[0-9]{0,2}$/.test(next)
        ) {
          setDraft(next);
          updatePreview(next);
        }
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
          if (!isTouchMobile()) focusFirstSelector("[data-sale-search]");
        } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          const allQtys = Array.from(document.querySelectorAll(CART_QTY_SELECTOR));
          const allPrices = Array.from(document.querySelectorAll(".sale-cart-price-input"));
          const idx = allQtys.indexOf(e.currentTarget);
          e.currentTarget.blur();
          if (!isTouchMobile()) {
            if (e.shiftKey) {
              const prevTarget = idx > 0 ? (allPrices[idx - 1] ?? allQtys[idx - 1]) : null;
              window.setTimeout(() => (prevTarget ? prevTarget.focus() : focusFirstSelector("[data-sale-search]")), 0);
            } else {
              const samePrice = idx >= 0 ? allPrices[idx] : null;
              const nextQty = idx >= 0 && idx + 1 < allQtys.length ? allQtys[idx + 1] : null;
              const nextTarget = samePrice ?? nextQty;
              window.setTimeout(() => (nextTarget ? nextTarget.focus() : focusFirstSelector("[data-sale-search]")), 0);
            }
          }
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelledRef.current = true;
          onPreviewChange?.(null);
          setEditing(false);
          setDraft(String(value));
          e.currentTarget.blur();
          if (!isTouchMobile()) focusFirstSelector("[data-sale-search]");
        } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.altKey && !e.ctrlKey && !e.metaKey) {
          const all = Array.from(document.querySelectorAll(CART_QTY_SELECTOR));
          const idx = all.indexOf(e.currentTarget);
          if (idx !== -1 && all.length > 1) {
            const nextIdx = Math.max(0, Math.min(all.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
            if (nextIdx !== idx) {
              e.preventDefault();
              all[nextIdx].focus();
            }
          }
        } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "Backspace" || e.key === "Delete") && onRemoveLine) {
          e.preventDefault();
          cancelledRef.current = true;
          onPreviewChange?.(null);
          onRemoveLine();
          focusSaleSearch();
        }
      }}
      className={cn(
        "sale-cart-qty-input h-full w-full min-w-0 flex-1 bg-transparent text-center text-sm font-semibold tabular-nums outline-none",
        overStock && "text-amber-600 dark:text-amber-400",
      )}
    />
  );
}
function CartQuantityCell({ line, operational, overStock, onQuantityChange, onRemoveLine }) {
  const [adding, setAdding] = useState(false);
  const [addDraft, setAddDraft] = useState("");
  const [editPreview, setEditPreview] = useState(null);
  const addInputRef = useRef(null);
  const addHandledRef = useRef(false);
  const addCancelledRef = useRef(false);

  const openAddMode = () => {
    addHandledRef.current = false;
    addCancelledRef.current = false;
    setAddDraft("");
    setEditPreview(null);
    setAdding(true);
    window.requestAnimationFrame(() => addInputRef.current?.focus());
  };

  const closeAddMode = () => {
    setAdding(false);
    setAddDraft("");
  };

  const cancelAddMode = () => {
    addCancelledRef.current = true;
    closeAddMode();
    focusSaleSearch();
  };

  const commitAdd = ({ fromBlur = false, focusSearchAfter = false } = {}) => {
    if (addCancelledRef.current) {
      addCancelledRef.current = false;
      closeAddMode();
      return false;
    }
    if (addHandledRef.current) return false;
    const parsed = parseCartQuantityExpression(`+${addDraft}`, line.quantity);
    if (!parsed) {
      if (fromBlur || !addDraft.trim()) closeAddMode();
      return false;
    }
    addHandledRef.current = true;
    const ok = onQuantityChange(line.key, parsed.nextValue, {
      addedDelta: parsed.delta,
      previousQty: parsed.base,
    });
    if (ok === false) {
      addHandledRef.current = false;
      if (fromBlur) closeAddMode();
      else {
        window.requestAnimationFrame(() => {
          addInputRef.current?.focus();
          addInputRef.current?.select();
        });
      }
      return false;
    }
    closeAddMode();
    if (focusSearchAfter) focusSaleSearch();
    return true;
  };

  if (!operational) {
    return (
      <td className="sale-cart-quantity px-3 py-1.5">
        <div className="sale-cart-qty-box mx-auto flex h-8 w-[104px] items-center overflow-hidden rounded-lg border border-border">
          <button
            type="button"
            onClick={() =>
              line.quantity > 1
                ? onQuantityChange(line.key, (Math.round(line.quantity * 100) - 100) / 100)
                : onRemoveLine()
            }
            className="sale-cart-qty-btn flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground"
            aria-label="Restar"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span
            className={cn(
              "flex-1 text-center text-sm font-semibold tabular-nums",
              overStock && "text-amber-600 dark:text-amber-400",
            )}
          >
            {line.quantity}
          </span>
          <button
            type="button"
            onClick={() =>
              onQuantityChange(line.key, (Math.round(line.quantity * 100) + 100) / 100)
            }
            className="sale-cart-qty-btn flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground"
            aria-label="Sumar"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    );
  }

  const addParsed = adding ? parseCartQuantityExpression(`+${addDraft}`, line.quantity) : null;

  return (
    <td className="sale-cart-quantity px-3 py-1.5">
      <div className="sale-cart-quantity-controls">
        {adding ? (
          <div className="sale-cart-qty-box sale-cart-qty-box-adding mx-auto flex h-8 w-[104px] items-center overflow-hidden rounded-lg border border-primary bg-card">
            <span
              aria-hidden="true"
              className="sale-cart-qty-add-prefix flex h-full w-7 shrink-0 items-center justify-center bg-primary/10 text-sm font-bold text-primary"
            >
              {"+"}
            </span>
            <input
              ref={addInputRef}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              aria-label={`Sumar cantidad a ${line.product.name}`}
              value={addDraft}
              onChange={(e) => {
                const next = e.target.value;
                if (/^[0-9]*[.,]?[0-9]{0,2}$/.test(next)) setAddDraft(next);
              }}
              onBlur={() => commitAdd({ fromBlur: true })}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitAdd({ focusSearchAfter: true });
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelAddMode();
                } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
                  e.preventDefault();
                  const allQtys = Array.from(document.querySelectorAll(CART_QTY_SELECTOR));
                  const allPrices = Array.from(document.querySelectorAll(".sale-cart-price-input"));
                  const idx = allQtys.indexOf(e.currentTarget);
                  commitAdd({ fromBlur: true });
                  if (!isTouchMobile()) {
                    if (e.shiftKey) {
                      const prevTarget = idx > 0 ? (allPrices[idx - 1] ?? allQtys[idx - 1]) : null;
                      window.setTimeout(() => (prevTarget ? prevTarget.focus() : focusFirstSelector("[data-sale-search]")), 0);
                    } else {
                      const samePrice = idx >= 0 ? allPrices[idx] : null;
                      const nextQty = idx >= 0 && idx + 1 < allQtys.length ? allQtys[idx + 1] : null;
                      const nextTarget = samePrice ?? nextQty;
                      window.setTimeout(() => (nextTarget ? nextTarget.focus() : focusFirstSelector("[data-sale-search]")), 0);
                    }
                  }
                } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "Backspace" || e.key === "Delete")) {
                  e.preventDefault();
                  addCancelledRef.current = true;
                  closeAddMode();
                  onRemoveLine();
                  focusSaleSearch();
                }
              }}
              className="sale-cart-add-qty-input h-full w-full min-w-0 flex-1 bg-transparent text-center text-sm font-semibold tabular-nums outline-none"
            />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commitAdd({ focusSearchAfter: true })}
              className="sale-cart-qty-btn sale-cart-qty-confirm flex h-full w-7 shrink-0 items-center justify-center text-emerald-700 outline-none hover:bg-emerald-500/10 dark:text-emerald-400"
              aria-label={`Confirmar suma para ${line.product.name}`}
              title="Sumar ahora (Enter)"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <div className="sale-cart-qty-box mx-auto flex h-8 w-[104px] items-center overflow-hidden rounded-lg border border-border">
            <button
              type="button"
              onClick={() =>
                line.quantity > 1
                  ? onQuantityChange(line.key, (Math.round(line.quantity * 100) - 100) / 100, { stepperDelta: -1 })
                  : onRemoveLine()
              }
              className="sale-cart-qty-btn flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground"
              aria-label="Restar"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <CartQuantityInput
              value={line.quantity}
              label={`Cantidad de ${line.product.name}`}
              overStock={overStock}
              onPreviewChange={setEditPreview}
              onCommit={(nextQty, meta) => onQuantityChange(line.key, nextQty, meta)}
              onRemoveLine={onRemoveLine}
            />
            <button
              type="button"
              onClick={() =>
                onQuantityChange(line.key, (Math.round(line.quantity * 100) + 100) / 100, { stepperDelta: 1 })
              }
              className="sale-cart-qty-btn flex h-full w-8 shrink-0 items-center justify-center text-muted-foreground outline-none hover:text-foreground"
              aria-label="Sumar"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        <div className="sale-cart-qty-meta">
          {adding ? (
            <>
              <span
                data-cart-qty-preview="true"
                className={cn(
                  "sale-cart-qty-preview tabular-nums",
                  addParsed && addParsed.numericNext > line.product.stock && "sale-cart-qty-preview-warn",
                )}
              >
                {addParsed
                  ? `${formatNumber(addParsed.base)} + ${formatNumber(addParsed.delta)} = ${formatNumber(addParsed.numericNext)}`
                  : `Sumar a ${formatNumber(line.quantity)}`}
              </span>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={cancelAddMode}
                className="sale-cart-qty-cancel"
                aria-label={`Cancelar suma de ${line.product.name}`}
                title="Cancelar (Esc)"
              >
                <X className="h-3 w-3" />
              </button>
            </>
          ) : editPreview ? (
            <span
              data-cart-qty-preview="true"
              className={cn(
                "sale-cart-qty-preview tabular-nums",
                editPreview.numericNext > line.product.stock && "sale-cart-qty-preview-warn",
              )}
            >
              {`${formatNumber(editPreview.base)} + ${formatNumber(editPreview.delta)} = ${formatNumber(editPreview.numericNext)}`}
            </span>
          ) : (
            <button
              type="button"
              onClick={openAddMode}
              className="sale-cart-qty-add-trigger"
              aria-label={`Sumar más cantidad a ${line.product.name}`}
              title={`Sumar más unidades a las ${formatNumber(line.quantity)} actuales (o escribe +cant. en la casilla)`}
            >
              <Plus className="h-3 w-3" />
              <span className="sale-cart-qty-add-label">{"Sumar"}</span>
            </button>
          )}
        </div>
      </div>
    </td>
  );
}
function CartTable({
  operational = false,
  lines,
  total,
  onQuantityChange,
  onRemoveBatch,
  onPriceChange,
  onUpdateCatalogPriceChange,
  canUpdateCatalogPrice = false,
  staleByKey = null,
  onRemove,
  onClear,
}) {
  const removeLine = (key) => {
    onRemove(key);
    focusSaleSearch();
  };
  const clearAll = () => {
    onClear();
    focusSaleSearch();
  };
  const [pendingDelete, setPendingDelete] = useState(null);
  return (
    <>
    <section className="sale-cart overflow-hidden rounded-2xl border border-border bg-card">
      <div className="sale-cart-heading flex flex-wrap items-center justify-between gap-2 px-5 py-4">
        <div className="sale-cart-heading-details flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold"><span className="sale-desktop-only">Detalle de la factura</span><span className="sale-mobile-only">Productos</span></h2>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
            {lines.length} {lines.length === 1 ? "artículo" : "artículos"}
          </span>
        </div>
        {lines.length > 0 && (
          <div className="sale-cart-heading-actions ml-auto flex flex-wrap items-center justify-end gap-2">
            <span
              data-cart-header-total="true"
              className="sale-cart-header-total rounded-full bg-accent px-3.5 py-1 text-sm font-bold tabular-nums text-accent-foreground sm:text-base"
            >
              Total: {formatMoney(total)}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPendingDelete({ type: "clear" })}
              className="text-muted-foreground"
            >
              <Trash2 />
              {"Vaciar"}
            </Button>
          </div>
        )}
      </div>
      {lines.length === 0 ? (
        <div className="sale-cart-empty flex flex-col items-center justify-center border-t border-border px-6 py-14 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-muted">
            <PackageOpen className="h-6 w-6 text-muted-foreground" />
          </div>
          <p className="mt-4 text-sm font-semibold">
            {"La factura está vacía"}
          </p>
          <p className="mt-1 max-w-xs text-sm text-muted-foreground">
            {operational
              ? "Escanea un código o busca un producto por código o nombre para agregarlo."
              : "Busca un producto por código o nombre, o tócalo en el catálogo para agregarlo."}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-left text-xs font-medium text-muted-foreground">
                <th className="sale-cart-col-code px-3 py-2 font-medium">{"Código"}</th>
                <th className="px-5 py-2 font-medium">{"Producto"}</th>
                <th className="sale-cart-col-qty px-3 py-2 text-center font-medium">
                  {"Cant."}
                </th>
                <th className="px-3 py-2 text-right font-medium">
                  {"Precio unit."}
                </th>
                <th className="px-3 py-2 text-right font-medium">
                  {"ITBIS"}
                </th>
                <th className="px-3 py-2 text-right font-medium">
                  {"Subtotal"}
                </th>
                <th className="w-12 px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => {
                const overStock = line.quantity > line.product.stock;
                return (
                  <tr
                    className="border-b border-border last:border-0 hover:bg-muted/30"
                    key={line.key}
                  >
                    <td className="sale-cart-col-code px-3 py-1.5 font-mono text-xs text-muted-foreground">
                      <span className="sale-cart-product-code whitespace-nowrap" title={line.product.code}>{line.product.code}</span>
                    </td>
                    <td className="sale-cart-product px-5 py-1.5">
                      <div className="sale-cart-product-content">
                        <div className="sale-cart-product-info flex min-w-0 items-center gap-2 whitespace-nowrap">
                          <span className="sale-cart-product-code sale-cart-product-code-mobile font-mono text-xs text-muted-foreground" title={line.product.code}>{line.product.code}</span>
                          <div className="pos-hover-desc-anchor sale-cart-product-name" title={line.product.name}>
                            <p className="truncate font-medium text-foreground">{line.product.name}</p>
                            <div className="pos-hover-desc-pop" role="tooltip" data-cart-hover-desc="true">
                              <p className="font-semibold text-foreground">{line.product.name}</p>
                              <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                                {line.product.code}
                                {line.product.reference ? ` · Ref. ${line.product.reference}` : ""}
                                {line.product.brand ? ` · ${line.product.brand}` : ""}
                              </p>
                            </div>
                          </div>
                          {line.product.reference && (
                            <span className="sale-cart-product-reference truncate font-mono text-[11px] text-muted-foreground" title={`Ref. ${line.product.reference}`}>
                              {"Ref. "}
                              {line.product.reference}
                            </span>
                          )}
                          <span className="rounded bg-muted px-1 text-[10px] font-semibold">
                            {LEVEL_LABEL[line.priceLevel]}
                          </span>
                          {overStock && (
                            <span className="inline-flex items-center gap-1 font-medium text-amber-600 dark:text-amber-400">
                              <TriangleAlert className="h-3 w-3" />
                              {"Solo "}
                              {line.product.stock}
                              {" en stock"}
                            </span>
                          )}
                          {staleByKey?.[line.key] && (
                            <span
                              data-stale-line={line.key}
                              className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300"
                            >
                              <TriangleAlert className="h-3 w-3 shrink-0" />
                              {staleByKey[line.key].label}
                            </span>
                          )}
                        </div>
                        {Array.isArray(line.batches) && line.batches.length >= 2 && (
                          <div className="sale-cart-batches" aria-label={`Bloques sumados de ${line.product.name}`}>
                            {line.batches.map((qty, idx) => (
                              <span key={`${line.key}-b-${idx}`} className="inline-flex items-center gap-1">
                                {idx > 0 && <span className="sale-cart-batch-plus" aria-hidden="true">{"+"}</span>}
                                <span className="sale-cart-batch-chip tabular-nums" data-cart-batch-chip="true">
                                  <span>{formatNumber(qty)}</span>
                                  {operational && onRemoveBatch && (
                                    <button
                                      type="button"
                                      onClick={() => onRemoveBatch(line.key, idx)}
                                      className="sale-cart-batch-remove"
                                      aria-label={`Quitar bloque ${idx + 1} de ${formatNumber(qty)} en ${line.product.name}`}
                                      title={`Quitar este bloque (${formatNumber(qty)} uds.)`}
                                    >
                                      <X className="h-3 w-3" />
                                    </button>
                                  )}
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </td>
                    <CartQuantityCell
                      line={line}
                      operational={operational}
                      overStock={overStock}
                      onQuantityChange={onQuantityChange}
                      onRemoveLine={() => removeLine(line.key)}
                    />
                    <td className="sale-cart-price px-3 py-1.5 text-right tabular-nums text-muted-foreground" data-label="Precio">
                      {operational && onPriceChange ? (
                        <div className="sale-cart-price-wrap">
                          <CartPriceInput
                            value={line.unitPrice}
                            priceEdited={Boolean(line.priceEdited)}
                            label={`Precio unitario de ${line.product.name}`}
                            onCommit={(nextPrice) => onPriceChange(line.key, nextPrice)}
                          />
                          {line.priceEdited && (
                            <div className="sale-cart-price-meta">
                              {canUpdateCatalogPrice && onUpdateCatalogPriceChange && (
                                <label
                                  className="sale-cart-price-catalog-check"
                                  title={`Al facturar también actualiza ${LEVEL_LABEL[line.priceLevel]} en Inventario`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={Boolean(line.updateCatalogPrice)}
                                    onChange={(e) => onUpdateCatalogPriceChange(line.key, e.target.checked)}
                                  />
                                  <span>{`Guardar ${LEVEL_LABEL[line.priceLevel]}`}</span>
                                </label>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  onPriceChange(line.key, null);
                                  focusSaleSearch();
                                }}
                                className="sale-cart-price-restore"
                                aria-label={`Restaurar precio original de ${line.product.name}`}
                                title={`Restaurar precio original (${formatUnitMoney(line.catalogPrice ?? line.unitPrice)})`}
                              >
                                <RotateCcw className="h-3 w-3" />
                                {!canUpdateCatalogPrice && <span>{"Original"}</span>}
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        formatUnitMoney(line.unitPrice)
                      )}
                    </td>
                    <td className="sale-cart-tax px-3 py-1.5 text-right tabular-nums text-muted-foreground" data-label="ITBIS">
                      {formatMoney(line.itbis)}
                    </td>
                    <td className="sale-cart-subtotal px-3 py-1.5 text-right font-semibold tabular-nums" data-label="Subtotal">
                      {formatMoney(line.subtotal)}
                    </td>
                    <td className="sale-cart-remove px-3 py-1.5 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setPendingDelete({ type: "line", key: line.key, name: line.product.name })}
                        className="h-8 w-8 text-muted-foreground hover:bg-accent hover:text-primary"
                        aria-label="Eliminar"
                      >
                        <Trash2 />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
    <ConfirmDialog
      open={Boolean(pendingDelete)}
      onOpenChange={(next) => {
        if (!next) setPendingDelete(null);
      }}
      title={
        pendingDelete?.type === "clear"
          ? "¿Vaciar carrito de venta?"
          : "¿Quitar artículo del carrito?"
      }
      description={
        pendingDelete?.type === "clear"
          ? "Se quitarán todos los artículos del carrito."
          : `Se quitará "${pendingDelete?.name ?? "este artículo"}" del carrito.`
      }
      confirmLabel={pendingDelete?.type === "clear" ? "Vaciar" : "Quitar"}
      onConfirm={() => {
        if (!pendingDelete) return;
        if (pendingDelete.type === "clear") clearAll();
        else removeLine(pendingDelete.key);
      }}
    />
    </>
  );
}
export { CartTable };
