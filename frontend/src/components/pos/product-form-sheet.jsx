// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { cascadeFromCost, cascadeFromListPrice, formulaSummary, marginPct } from "../../lib/pricing.js";
import { buildFormulaOptions, filterFormulaOptions } from "../../lib/suppliers.js";
import { cleanPurchaseDecimal, evaluatePurchaseMoneyExpression } from "../../data/operational-purchases.js";
import { Sheet } from "../ui/sheet.jsx";
import { SheetContent } from "../ui/sheet.jsx";
import { SheetHeader } from "../ui/sheet.jsx";
import { SheetTitle } from "../ui/sheet.jsx";
import { SheetDescription } from "../ui/sheet.jsx";
import { Field } from "./form-field.jsx";
import { Input } from "../ui/input.jsx";
import { cn } from "../../lib/utils.js";
import { inputClass } from "./form-field.jsx";
import { Button } from "../ui/button.jsx";
import { Check, ChevronDown, Eye, EyeOff, Search, Sparkles, X } from "lucide-react";
import { formatMoney, formatNumber } from "../../lib/format.js";
import { Switch } from "../ui/switch.jsx";
import { SheetFooter } from "../ui/sheet.jsx";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { costUnits, decimalUnits, OperationError } from "../../../../src/pos/operation-fields.js";
const EMPTY = {
  code: "",
  reference: "",
  altCodes: [],
  name: "",
  brand: "",
  category: "",
  location: "",
  listPrice: "",
  cost: "",
  stock: "0",
  minStock: "5",
  notifyMinStock: true,
  adjustmentReason: "",
  taxable: true,
  prices: {
    p1: "",
    p2: "",
    p3: "",
  },
};
const ADJUSTMENT_SUGGESTIONS = [
  "Faltante / sin existencia",
  "Conteo físico",
  "Merma / daño",
  "Devolución",
  "Error de digitación",
];
const PRICE_FIELD_ORDER = ["p2", "p1"];
var LEVEL_LABEL2 = {
  p1: "Precio 1 · Detalle",
  p2: "Precio 2 · Por mayor",
};
function fromProduct(p, overrides = null) {
  const basePrices = p.pricesExact ?? {
    p1: String(p.prices.p1),
    p2: String(p.prices.p2),
    p3: String(p.prices.p3),
  };
  const nextP1 = overrides?.p1 !== undefined && overrides.p1 !== "" ? String(overrides.p1) : basePrices.p1;
  const nextP2 = overrides?.p2 !== undefined && overrides.p2 !== "" ? String(overrides.p2) : basePrices.p2;
  return {
    code: p.code,
    reference: overrides?.reference !== undefined ? String(overrides.reference) : (p.reference ?? ""),
    altCodes: [...(p.altCodes || [])],
    name: p.name,
    brand: p.brand,
    category: p.category,
    location: p.location,
    listPrice: overrides?.listPrice !== undefined ? String(overrides.listPrice) : "",
    cost: overrides?.cost !== undefined && overrides.cost !== "" ? String(overrides.cost) : (p.costExact ?? String(p.cost)),
    stock: String(p.stock),
    minStock: overrides?.minStock !== undefined && overrides.minStock !== "" ? String(overrides.minStock) : String(p.minStock),
    notifyMinStock: p.notifyMinStock !== false,
    adjustmentReason: "",
    taxable: p.taxable,
    prices: {
      p1: nextP1,
      p2: nextP2,
      p3: nextP2,
    },
  };
}
function fromInitialOverrides(overrides = null) {
  if (!overrides) return { ...EMPTY, category: "" };
  const nextP1 = overrides.p1 !== undefined && overrides.p1 !== "" ? String(overrides.p1) : "";
  const nextP2 = overrides.p2 !== undefined && overrides.p2 !== "" ? String(overrides.p2) : "";
  return {
    ...EMPTY,
    code: overrides.code !== undefined ? String(overrides.code) : "",
    reference: overrides.reference !== undefined ? String(overrides.reference) : "",
    altCodes: Array.isArray(overrides.altCodes) ? [...overrides.altCodes] : [],
    name: overrides.name !== undefined ? String(overrides.name) : "",
    brand: overrides.brand !== undefined ? String(overrides.brand) : "",
    category: overrides.category !== undefined ? String(overrides.category) : "",
    location: overrides.location !== undefined ? String(overrides.location) : "",
    listPrice: overrides.listPrice !== undefined ? String(overrides.listPrice) : "",
    cost: overrides.cost !== undefined ? String(overrides.cost) : "",
    stock: overrides.stock !== undefined && overrides.stock !== "" ? String(overrides.stock) : "0",
    minStock: overrides.minStock !== undefined && overrides.minStock !== "" ? String(overrides.minStock) : "5",
    notifyMinStock: overrides.notifyMinStock !== false,
    taxable: overrides.taxable !== false,
    prices: {
      p1: nextP1,
      p2: nextP2,
      p3: nextP2,
    },
  };
}
const normalizeDecimal = value => value.replace(/^\./, "0.").replace(/^0+(?=\d)/, "");
const normalizeNonNegativeDraft = value => /^0\d/.test(value) ? value.replace(/^0+(?=\d)/, "") : value;
function sanitizeStockDraft(raw, preserveLeadingZero = false) {
  const cleaned = String(raw ?? "").replace(/[^0-9.]/g, "");
  const firstDot = cleaned.indexOf(".");
  const singleDot = firstDot === -1
    ? cleaned
    : cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, "");
  return preserveLeadingZero ? singleDot : normalizeNonNegativeDraft(singleDot);
}
function validQuantity(value) {
  return /^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value) && Number(value) <= 2147483647;
}
function validUnit(value) {
  try {
    costUnits(normalizeDecimal(value), "el importe unitario");
    return true;
  } catch (error) {
    if (error instanceof OperationError) return false;
    throw error;
  }
}
function parseListPriceInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { ok: true, value: "", division: false, directItbis: false };
  const parsed = evaluatePurchaseMoneyExpression(trimmed);
  if (parsed.isExpression) {
    if (parsed.error) return { ok: false, error: parsed.error, division: true, directItbis: Boolean(parsed.directItbis) };
    return { ok: true, value: parsed.exactValue, division: true, directItbis: Boolean(parsed.directItbis) };
  }
  const decimal = normalizeDecimal(parsed.value);
  if (!validUnit(decimal)) {
    return { ok: false, error: "Usa un importe válido con hasta cuatro decimales", division: false, directItbis: false };
  }
  return { ok: true, value: decimal, division: false, directItbis: false };
}
function directItbisCostFromList(decimal) {
  const scaled = (costUnits(normalizeDecimal(decimal), "el precio de lista") * 118n + 50n) / 100n;
  return cleanPurchaseDecimal(decimalUnits(scaled, 4));
}
function ProductFormSheet({
  open,
  onOpenChange,
  draft,
  suppliers = [],
  formulas = [],
  operational = false,
  rounding,
  restockInsight = null,
  pinEditActive = false,
  onSave,
}) {
  const product = draft?.product;
  const categories = draft?.categories ?? [];
  const initialCategory = product?.category || draft?.initialOverrides?.category || "";
  const categoryChoices = initialCategory && !categories.includes(initialCategory)
    ? [initialCategory, ...categories]
    : categories;
  const formulaOptions = useMemo(
    () => buildFormulaOptions(formulas, suppliers, formulaSummary),
    [formulas, suppliers],
  );
  const defaultFormulaKey = operational
    ? ""
    : (formulaOptions.find((o) => o.formulaId === String(formulas[0]?.id))?.key ?? formulaOptions[0]?.key ?? "");
  const [syncedDraft, setSyncedDraft] = useState(null);
  const [form, setForm] = useState(() => (open ? (product ? fromProduct(product, draft?.initialOverrides) : fromInitialOverrides(draft?.initialOverrides)) : EMPTY));
  const [altDraft, setAltDraft] = useState("");
  const [selectedFormulaKey, setSelectedFormulaKey] = useState(defaultFormulaKey);
  const [formulaOpen, setFormulaOpen] = useState(false);
  const [formulaQuery, setFormulaQuery] = useState("");
  const [formulaHighlight, setFormulaHighlight] = useState(0);
  const [submitted, setSubmitted] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [retryPayload, setRetryPayload] = useState(null);
  const [showStockValue, setShowStockValue] = useState(false);
  const inFlight = useRef(false);
  const fields = useRef(null);
  const formulaBoxRef = useRef(null);
  const formulaTriggerRef = useRef(null);
  const formulaSearchRef = useRef(null);
  const formulaListRef = useRef(null);
  const listPriceInputRef = useRef(null);
  const codeRef = useRef(null);
  const nameRef = useRef(null);
  const referenceRef = useRef(null);
  const stockRef = useRef(null);
  const minStockRef = useRef(null);
  const costRef = useRef(null);
  const p2Ref = useRef(null);
  const p1Ref = useRef(null);
  const formId = useId();
  const fieldId = (key) => `${formId}-${key}`;
  const locked = sending || retryPayload !== null;
  const targetSync = open ? (draft ?? "__open__") : null;
  if (open && syncedDraft !== targetSync) {
    setSyncedDraft(targetSync);
    setForm(product ? fromProduct(product, draft?.initialOverrides) : fromInitialOverrides(draft?.initialOverrides));
    setAltDraft("");
    setSelectedFormulaKey(defaultFormulaKey);
    setFormulaOpen(false);
    setFormulaQuery("");
    setFormulaHighlight(0);
    setSubmitted(false);
    setError(null);
    setRetryPayload(null);
    setShowStockValue(false);
  } else if (!open && syncedDraft !== null) {
    setSyncedDraft(null);
    setFormulaOpen(false);
  }
  useEffect(() => {
    if (!formulaOpen) return undefined;
    const onPointerDown = (event) => {
      if (formulaBoxRef.current && !formulaBoxRef.current.contains(event.target)) {
        setFormulaOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    const frame = window.requestAnimationFrame(() => {
      formulaBoxRef.current?.scrollIntoView({ block: "nearest" });
      formulaSearchRef.current?.focus();
    });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.cancelAnimationFrame(frame);
    };
  }, [formulaOpen]);
  const set = (key, value) =>
    setForm((f) => ({
      ...f,
      [key]: value,
    }));
  const unitError = "Usa un importe válido con hasta cuatro decimales";
  const selectedFormulaOption = useMemo(() => {
    if (!selectedFormulaKey) return null;
    return (
      formulaOptions.find((o) => o.key === selectedFormulaKey)
      ?? formulaOptions.find((o) => o.formulaId === selectedFormulaKey)
      ?? null
    );
  }, [formulaOptions, selectedFormulaKey]);
  const formula = selectedFormulaOption?.formula ?? null;
  const filteredFormulaOptions = useMemo(
    () => filterFormulaOptions(formulaOptions, formulaQuery),
    [formulaOptions, formulaQuery],
  );
  useEffect(() => {
    if (!formulaOpen || !formulaListRef.current) return;
    const activeItem = formulaListRef.current.querySelector(`[data-formula-index="${formulaHighlight}"]`);
    activeItem?.scrollIntoView({ block: "nearest" });
  }, [formulaOpen, formulaHighlight]);
  const formulaPlaceholder = useMemo(() => {
    const sample = formulaOptions[0]?.label;
    if (sample) return `Ej. ${sample}`;
    return "Ej. 01 IMPORTADORA · buscar por número o nombre";
  }, [formulaOptions]);
  const listTrimmed = form.listPrice.trim();
  const listParsed = useMemo(() => parseListPriceInput(listTrimmed), [listTrimmed]);
  const costDecimal = normalizeDecimal(form.cost);
  const validCost = validUnit(costDecimal);
  const cost = validCost ? Number(costDecimal) : 0;
  let suggested, suggestionError;
  if (formula) {
    if (listTrimmed !== "") {
      if (!listParsed.ok) {
        suggestionError = listParsed.error;
      } else if (Number(listParsed.value) > 0) {
        try {
          if (listParsed.directItbis) {
            const directCost = directItbisCostFromList(listParsed.value);
            const calc = cascadeFromCost(directCost, formula, rounding);
            suggested = {
              cost: directCost,
              p1: Number(calc.prices.p1),
              p2: Number(calc.prices.p2),
            };
          } else {
            const calc = cascadeFromListPrice(listParsed.value, formula, rounding);
            suggested = {
              cost: cleanPurchaseDecimal(calc.costExact),
              p1: Number(calc.prices.p1),
              p2: Number(calc.prices.p2),
            };
          }
        } catch (cause) {
          suggestionError = cause.message;
        }
      }
    } else if (form.cost !== "") {
      if (!validCost) suggestionError = unitError;
      else if (cost > 0) {
        try {
          const calc = cascadeFromCost(costDecimal, formula, rounding);
          suggested = { p1: Number(calc.prices.p1), p2: Number(calc.prices.p2) };
        } catch (cause) {
          suggestionError = cause.message;
        }
      }
    }
  } else if (listTrimmed !== "") {
    if (!listParsed.ok) {
      suggestionError = listParsed.error;
    } else if (listParsed.directItbis && Number(listParsed.value) > 0) {
      try {
        const directCost = directItbisCostFromList(listParsed.value);
        suggested = {
          cost: directCost,
          ...(form.prices.p1 ? { p1: Number(form.prices.p1) } : {}),
          ...(form.prices.p2 ? { p2: Number(form.prices.p2) } : {}),
        };
      } catch (cause) {
        suggestionError = cause.message;
      }
    }
  }
  const applyFromListPrice = (rawList, activeFormula) => {
    const trimmed = String(rawList ?? "").trim();
    if (!trimmed) return;
    const parsed = parseListPriceInput(trimmed);
    if (!parsed.ok || !(Number(parsed.value) > 0)) return;
    if (!activeFormula && !parsed.directItbis) return;
    try {
      if (parsed.directItbis) {
        const nextCost = directItbisCostFromList(parsed.value);
        if (activeFormula) {
          const calc = cascadeFromCost(nextCost, activeFormula, rounding);
          const nextP2 = String(Number(calc.prices.p2));
          const nextP1 = String(Number(calc.prices.p1));
          setForm((prev) => ({
            ...prev,
            listPrice: rawList,
            cost: nextCost,
            prices: { p1: nextP1, p2: nextP2, p3: nextP2 },
          }));
        } else {
          setForm((prev) => ({ ...prev, listPrice: rawList, cost: nextCost }));
        }
        return;
      }
      const calc = cascadeFromListPrice(parsed.value, activeFormula, rounding);
      const nextCost = cleanPurchaseDecimal(calc.costExact);
      const nextP2 = String(Number(calc.prices.p2));
      const nextP1 = String(Number(calc.prices.p1));
      setForm((prev) => ({
        ...prev,
        listPrice: rawList,
        cost: nextCost,
        prices: { p1: nextP1, p2: nextP2, p3: nextP2 },
      }));
    } catch {
      /* Error surfaced via suggestionError. */
    }
  };
  const handleListPriceChange = (rawList) => {
    setForm((prev) => ({ ...prev, listPrice: rawList }));
    applyFromListPrice(rawList, formula);
  };
  const handleCostChange = (rawCost) => {
    setForm((prev) => ({ ...prev, listPrice: "", cost: rawCost }));
  };
  const selectFormulaOption = (option) => {
    if (!option) return;
    setSelectedFormulaKey(option.key);
    setFormulaOpen(false);
    setFormulaQuery("");
    setFormulaHighlight(0);
    if (form.listPrice.trim() !== "") {
      applyFromListPrice(form.listPrice, option.formula);
    }
    window.requestAnimationFrame(() => {
      listPriceInputRef.current?.focus();
      listPriceInputRef.current?.select();
    });
  };
  const clearFormulaSelection = () => {
    setSelectedFormulaKey("");
    setFormulaOpen(false);
    setFormulaQuery("");
    setFormulaHighlight(0);
    formulaTriggerRef.current?.focus();
  };
  const applyFormula = () => {
    if (!suggested) return;
    setForm((prev) => ({
      ...prev,
      ...(suggested.cost !== undefined ? { cost: suggested.cost } : {}),
      prices: {
        p1: String(suggested.p1),
        p2: String(suggested.p2),
        p3: String(suggested.p2),
      },
    }));
  };
  const existingCodesSet = useMemo(() => {
    const src = draft?.existingCodes;
    return src instanceof Set ? src : new Set(src || []);
  }, [draft?.existingCodes]);
  const codeTaken =
    form.code.trim() !== "" &&
    form.code !== product?.code &&
    existingCodesSet.has(form.code);
  const quantityError = "Usa una cantidad entre 0 y 2147483647 con hasta dos decimales";
  const textError = (value) =>
    value.length > 2000 ? "Usa hasta 2000 caracteres" : undefined;
  const name = form.name === product?.name ? form.name : form.name.trim();
  const reference = form.reference === (product?.reference ?? "") ? form.reference : form.reference.trim();
  const brand = form.brand === product?.brand ? form.brand : form.brand.trim();
  const location = form.location === product?.location ? form.location : form.location.trim().toUpperCase();
  const isInlinePinStock = Boolean(product && pinEditActive && /^\d{5,16}$/.test(form.stock.trim()));
  const stockDelta = product && !isInlinePinStock && validQuantity(form.stock)
    ? Math.round((Number(form.stock) - Number(product.stock)) * 100) / 100
    : 0;
  const errors = {
    code: !form.code.trim()
      ? "Requerido"
      : (textError(form.code) ??
        (codeTaken ? "Ese código ya existe" : undefined)),
    reference: textError(reference),
    name: !form.name.trim() ? "Requerido" : textError(name),
    brand: textError(brand),
    category: textError(form.category),
    location: textError(location),
    adjustmentReason: textError(form.adjustmentReason || ""),
    cost:
      form.cost === ""
        ? "Indica el costo"
        : !validCost
          ? unitError
          : undefined,
    stock: validQuantity(form.stock) || isInlinePinStock ? undefined : quantityError,
    minStock: validQuantity(form.minStock) ? undefined : quantityError,
    p1:
      form.prices.p1 === ""
        ? "Indica el precio"
        : !validUnit(form.prices.p1)
          ? unitError
          : undefined,
    p2: form.prices.p2 && !validUnit(form.prices.p2) ? unitError : undefined,
  };
  const valid = !Object.values(errors).some(Boolean);
  const handleSubmit = async () => {
    if (inFlight.current || !draft) return;
    setError(null);
    let payload = retryPayload;
    if (!payload) {
      setSubmitted(true);
      const badInput = Array.from(
        fields.current.querySelectorAll('input[type="number"]'),
      ).find((input) => input.validity.badInput);
      if (badInput) {
        setError("Revisa los campos numéricos del artículo.");
        badInput.focus();
        return;
      }
      if (!valid) return;
      const p1 = normalizeDecimal(form.prices.p1);
      const p2 = form.prices.p2 === "" ? p1 : normalizeDecimal(form.prices.p2);
      const p3 = p2;
      const cleanReason = (form.adjustmentReason || "").trim();
      payload = {
        id: draft.id,
        databaseId: draft.databaseId,
        ...(draft.version === undefined ? {} : { version: draft.version }),
        code: form.code,
        reference,
        name,
        brand,
        category: form.category === product?.category ? form.category : form.category.trim(),
        location,
        cost: costDecimal,
        stock: isInlinePinStock ? form.stock.trim() : Number(form.stock),
        minStock: Number(form.minStock),
        notifyMinStock: form.notifyMinStock !== false,
        taxable: form.taxable,
        ...((stockDelta !== 0 || isInlinePinStock) && cleanReason ? { adjustmentReason: cleanReason } : {}),
        prices: { p1: Number(p1), p2: Number(p2), p3: Number(p3) },
        pricesExact: { p1, p2, p3 },
        altCodes: [...(form.altCodes || []), ...(altDraft.trim() ? [altDraft] : [])].filter((c, i, arr) => arr.findIndex(x => x.toLowerCase() === c.toLowerCase()) === i),
      };
    }
    inFlight.current = true;
    setSending(true);
    try {
      await onSave(payload, { listPrice: form.listPrice.trim() });
    } catch (cause) {
      if (cause?.cancelled) return;
      setError(cause?.message || "No se pudo guardar el artículo.");
      if (cause?.definitive === true) setRetryPayload(null);
      else if (cause?.uncertain) setRetryPayload(payload);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };
  const focusAndSelect = (ref) => {
    const node = ref?.current;
    if (!node) return;
    node.focus();
    if (typeof node.select === "function") node.select();
  };
  const enterAdvance = (action) => (event) => {
    if (event.key !== "Enter") return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.nativeEvent?.isComposing) return;
    if (locked) return;
    event.preventDefault();
    action();
  };
  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!inFlight.current) onOpenChange(nextOpen);
      }}
    >
      <SheetContent
        className="product-form-sheet flex w-full flex-col gap-0 p-0 sm:max-w-lg"
        aria-busy={sending}
      >
        <SheetHeader className="product-form-header border-b border-border px-6 py-4 text-left">
          <SheetTitle>
            {product ? "Editar artículo" : "Nuevo artículo"}
          </SheetTitle>
          <SheetDescription>
            {"Elige una compañía opcional para calcular Costo, Por mayor y Detalle desde P/Lista."}
          </SheetDescription>
        </SheetHeader>
        <div
          ref={fields}
          className="product-form-body flex-1 space-y-5 overflow-y-auto px-6 py-4"
        >
          <div className="grid grid-cols-2 gap-4">
            <Field
              label="Código"
              htmlFor={fieldId("code")}
              error={submitted ? errors.code : undefined}
            >
              <Input
                id={fieldId("code")}
                ref={codeRef}
                disabled={locked}
                aria-invalid={submitted && !!errors.code}
                value={form.code}
                onChange={(e) => set("code", e.target.value)}
                onKeyDown={enterAdvance(() => focusAndSelect(nameRef))}
                placeholder="Ej. BUJ-C7HSA"
                className={cn(inputClass, "font-mono")}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus={true}
              />
            </Field>
            <Field
              label="Marca"
              htmlFor={fieldId("brand")}
              error={submitted ? errors.brand : undefined}
            >
              <Input
                id={fieldId("brand")}
                disabled={locked}
                value={form.brand}
                onChange={(e) => set("brand", e.target.value)}
                placeholder="Ej. NGK"
                className={inputClass}
              />
            </Field>
            <Field
              label="Nombre"
              htmlFor={fieldId("name")}
              className="col-span-2"
              error={submitted ? errors.name : undefined}
            >
              <Input
                id={fieldId("name")}
                ref={nameRef}
                disabled={locked}
                aria-invalid={submitted && !!errors.name}
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
                onKeyDown={enterAdvance(() => focusAndSelect(referenceRef))}
                placeholder="Ej. Bujía NGK C7HSA"
                className={inputClass}
              />
            </Field>
            <Field
              label="Referencia"
              htmlFor={fieldId("reference")}
              className="col-span-2"
              hint="Código de pieza de cada compañía o fabricante."
              error={submitted ? errors.reference : undefined}
            >
              <Input
                id={fieldId("reference")}
                ref={referenceRef}
                disabled={locked}
                aria-invalid={submitted && !!errors.reference}
                value={form.reference}
                onChange={(e) => set("reference", e.target.value)}
                onKeyDown={enterAdvance(() => focusAndSelect(stockRef))}
                placeholder="Ej. 94701-00242 / código de pieza"
                className={cn(inputClass, "font-mono")}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label="Códigos de barras alternativos"
              htmlFor={fieldId("altCodes")}
              className="col-span-2"
              hint="Etiquetas adicionales del empaque; conserva ceros iniciales."
            >
              <div className="space-y-2">
                <div className="flex gap-2">
                  <Input
                    id={fieldId("altCodes")}
                    disabled={locked || (form.altCodes?.length ?? 0) >= 20}
                    value={altDraft}
                    onChange={(e) => setAltDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const next = altDraft;
                        if (!next.trim() || (form.altCodes || []).some(c => c.toLowerCase() === next.toLowerCase())) return;
                        set("altCodes", [...(form.altCodes || []), next]);
                        setAltDraft("");
                      }
                    }}
                    placeholder="Escanea o escribe otro código y pulsa Agregar"
                    className={cn(inputClass, "flex-1 font-mono")}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={locked || !altDraft.trim() || (form.altCodes?.length ?? 0) >= 20}
                    className="h-10 rounded-xl bg-card"
                    onClick={() => {
                      const next = altDraft;
                      if (!next.trim() || (form.altCodes || []).some(c => c.toLowerCase() === next.toLowerCase())) return;
                      set("altCodes", [...(form.altCodes || []), next]);
                      setAltDraft("");
                    }}
                  >
                    {"Agregar"}
                  </Button>
                </div>
                {(form.altCodes?.length ?? 0) > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {form.altCodes.map((code) => (
                      <span key={code} className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted px-2.5 py-1 font-mono text-xs">
                        {code}
                        <button
                          type="button"
                          disabled={locked}
                          aria-label={`Quitar código ${code}`}
                          className="text-muted-foreground hover:text-primary"
                          onClick={() => set("altCodes", form.altCodes.filter(c => c !== code))}
                        >
                          {"×"}
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Field>
            <Field
              label="Categoría"
              htmlFor={fieldId("category")}
              error={submitted ? errors.category : undefined}
            >
              <Input
                id={fieldId("category")}
                list={categoryChoices.length > 0 ? fieldId("category-list") : undefined}
                disabled={locked}
                value={form.category}
                onChange={(e) => set("category", e.target.value)}
                placeholder="Sin categoría"
                className={inputClass}
                aria-invalid={submitted && !!errors.category}
              />
              {categoryChoices.length > 0 && (
                <datalist id={fieldId("category-list")}>
                  {categoryChoices.map((c) => (
                    <option value={c} key={c} />
                  ))}
                </datalist>
              )}
            </Field>
            <Field
              label="Ubicación"
              htmlFor={fieldId("location")}
              hint="Pasillo / tramo"
              error={submitted ? errors.location : undefined}
            >
              <Input
                id={fieldId("location")}
                disabled={locked}
                value={form.location}
                onChange={(e) => set("location", e.target.value)}
                placeholder="Ej. A-01"
                className={cn(inputClass, "uppercase")}
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-4 rounded-xl bg-muted/60 p-4">
            <Field
              label={product && pinEditActive ? `Existencia (actual: ${formatNumber(product.stock)})` : "Existencia"}
              htmlFor={fieldId("stock")}
              hint={
                product && pinEditActive
                  ? isInlinePinStock
                    ? "Clave oculta · se valida al guardar"
                    : "Oculta para escribir cantidad + PIN y Enter"
                  : undefined
              }
              error={submitted ? errors.stock : undefined}
            >
              <div className="relative">
                <Input
                  id={fieldId("stock")}
                  ref={stockRef}
                  disabled={locked}
                  aria-invalid={submitted && !!errors.stock}
                  type={product && pinEditActive && !showStockValue ? "password" : "text"}
                  inputMode="decimal"
                  autoComplete="off"
                  value={form.stock}
                  onFocus={(e) => {
                    if (e.currentTarget.value === "0") set("stock", "");
                    else e.currentTarget.select();
                  }}
                  onBlur={() => {
                    if (form.stock === "") set("stock", "0");
                  }}
                  onKeyDown={enterAdvance(() => {
                    if (isInlinePinStock) handleSubmit();
                    else focusAndSelect(minStockRef);
                  })}
                  onChange={(e) => set("stock", sanitizeStockDraft(e.target.value, Boolean(product && pinEditActive)))}
                  placeholder="0"
                  className={cn(inputClass, product && pinEditActive && "pr-9")}
                />
                {product && pinEditActive && (
                  <button
                    type="button"
                    tabIndex={-1}
                    disabled={locked}
                    aria-label={showStockValue ? "Ocultar existencia y clave" : "Mostrar existencia"}
                    title={showStockValue ? "Ocultar" : "Mostrar"}
                    onClick={() => setShowStockValue((v) => !v)}
                    className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {showStockValue ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                )}
              </div>
            </Field>
            <Field
              label="Mínimo"
              htmlFor={fieldId("minStock")}
              hint="Por producto · 0 sin fijo"
              error={submitted ? errors.minStock : undefined}
            >
              <Input
                id={fieldId("minStock")}
                ref={minStockRef}
                disabled={locked}
                aria-invalid={submitted && !!errors.minStock}
                type="number"
                inputMode="decimal"
                step="0.01"
                value={form.minStock}
                onFocus={(e) => {
                  if (e.currentTarget.value === "0") set("minStock", "");
                  else e.currentTarget.select();
                }}
                onBlur={() => {
                  if (form.minStock === "") set("minStock", "0");
                }}
                onKeyDown={enterAdvance(() => {
                  if (formulaOptions.length > 0) focusAndSelect(formulaTriggerRef);
                  else focusAndSelect(listPriceInputRef);
                })}
                onChange={(e) => set("minStock", normalizeNonNegativeDraft(e.target.value))}
                placeholder="0"
                className={inputClass}
              />
            </Field>
          </div>
          {restockInsight && restockInsight.suggestedMin !== null && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs">
              <div className="min-w-0">
                <p className="inline-flex items-center gap-1.5 font-medium text-foreground">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>
                    {`Mínimo inteligente sugerido: ${formatNumber(restockInsight.suggestedMin)} uds.`}
                  </span>
                </p>
                <p className="text-muted-foreground">
                  {`Basado en ${formatNumber(restockInsight.sold30)} uds. vendidas en los últimos 30 días (cobertura 7 días).`}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={locked || Number(form.minStock) === restockInsight.suggestedMin}
                onClick={() => {
                  set("minStock", String(restockInsight.suggestedMin));
                  set("notifyMinStock", true);
                }}
                className="h-8 rounded-lg text-xs"
              >
                {Number(form.minStock) === restockInsight.suggestedMin
                  ? "Aplicado"
                  : `Usar ${formatNumber(restockInsight.suggestedMin)}`}
              </Button>
            </div>
          )}
          {product && (stockDelta !== 0 || isInlinePinStock) && (
            <div className="space-y-2.5 rounded-xl border border-border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">{"Ajuste manual de existencia"}</p>
                {isInlinePinStock ? (
                  <span className="rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    {"Clave rápida al final"}
                  </span>
                ) : (
                  <span
                    className={cn(
                      "rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums",
                      stockDelta > 0
                        ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                        : "bg-accent text-primary",
                    )}
                  >
                    {stockDelta > 0 ? `+${stockDelta} uds.` : `−${Math.abs(stockDelta)} uds.`}
                  </span>
                )}
              </div>
              <Field
                label="Motivo del ajuste (opcional)"
                htmlFor={fieldId("adjustmentReason")}
                error={submitted ? errors.adjustmentReason : undefined}
              >
                <Input
                  id={fieldId("adjustmentReason")}
                  disabled={locked}
                  maxLength={2000}
                  value={form.adjustmentReason}
                  onChange={(e) => set("adjustmentReason", e.target.value)}
                  placeholder="Ej. Conteo físico del tramo A-1"
                  className={inputClass}
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {ADJUSTMENT_SUGGESTIONS.map((s) => (
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => set("adjustmentReason", s)}
                      className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                      key={s}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </Field>
            </div>
          )}
          <div className="space-y-4 rounded-xl bg-muted/60 p-4">
            <Field
              label="Fórmula de precios"
              htmlFor={fieldId("formula")}
              hint={
                selectedFormulaOption
                  ? selectedFormulaOption.summary
                  : "Opcional · busca por número o nombre de compañía."
              }
            >
              <div ref={formulaBoxRef} className="relative">
                <div className="flex items-center gap-2">
                  <button
                    ref={formulaTriggerRef}
                    id={fieldId("formula")}
                    type="button"
                    role="combobox"
                    aria-label="Fórmula de precios"
                    aria-expanded={formulaOpen}
                    aria-haspopup="listbox"
                    aria-controls={formulaOpen ? fieldId("formula-listbox") : undefined}
                    disabled={locked || formulaOptions.length === 0}
                    onClick={() => {
                      setFormulaOpen((v) => !v);
                      setFormulaQuery("");
                      const currentIdx = selectedFormulaOption
                        ? formulaOptions.findIndex((o) => o.key === selectedFormulaOption.key)
                        : 0;
                      setFormulaHighlight(currentIdx >= 0 ? currentIdx : 0);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent?.isComposing || locked) return;
                      if (e.key === "ArrowDown" || e.key === " ") {
                        e.preventDefault();
                        setFormulaOpen(true);
                        setFormulaQuery("");
                        const currentIdx = selectedFormulaOption
                          ? formulaOptions.findIndex((o) => o.key === selectedFormulaOption.key)
                          : 0;
                        setFormulaHighlight(currentIdx >= 0 ? currentIdx : 0);
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        if (e.shiftKey) {
                          setFormulaOpen(true);
                          setFormulaQuery("");
                          const currentIdx = selectedFormulaOption
                            ? formulaOptions.findIndex((o) => o.key === selectedFormulaOption.key)
                            : 0;
                          setFormulaHighlight(currentIdx >= 0 ? currentIdx : 0);
                        } else {
                          focusAndSelect(listPriceInputRef);
                        }
                      }
                    }}
                    className={cn(
                      inputClass,
                      "flex min-w-0 flex-1 items-center justify-between gap-2 border border-input px-3 text-left text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                      !selectedFormulaOption && "text-muted-foreground",
                    )}
                  >
                    <span className="truncate">
                      {selectedFormulaOption
                        ? selectedFormulaOption.label
                        : formulaOptions.length === 0
                          ? "Sin fórmulas configuradas"
                          : formulaPlaceholder}
                    </span>
                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                  </button>
                  {selectedFormulaOption && !locked && (
                    <button
                      type="button"
                      aria-label="Quitar fórmula seleccionada"
                      title="Quitar fórmula"
                      onClick={clearFormulaSelection}
                      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-input bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    className="h-10 shrink-0 rounded-xl bg-card"
                    onClick={applyFormula}
                    disabled={locked || !formula || !suggested}
                  >
                    <Sparkles />
                    {"Calcular"}
                  </Button>
                </div>
                {formulaOpen && (
                  <div className="absolute left-0 right-0 top-full z-30 mt-1.5 overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
                    <div className="relative border-b border-border p-2">
                      <Search className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        ref={formulaSearchRef}
                        value={formulaQuery}
                        onChange={(e) => {
                          setFormulaQuery(e.target.value);
                          setFormulaHighlight(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowDown") {
                            e.preventDefault();
                            setFormulaHighlight((h) => Math.min(h + 1, Math.max(0, filteredFormulaOptions.length - 1)));
                          } else if (e.key === "ArrowUp") {
                            e.preventDefault();
                            setFormulaHighlight((h) => Math.max(h - 1, 0));
                          } else if (e.key === "Home") {
                            e.preventDefault();
                            setFormulaHighlight(0);
                          } else if (e.key === "End") {
                            e.preventDefault();
                            setFormulaHighlight(Math.max(0, filteredFormulaOptions.length - 1));
                          } else if (e.key === "Enter") {
                            e.preventDefault();
                            const picked = filteredFormulaOptions[formulaHighlight] ?? filteredFormulaOptions[0];
                            if (picked) selectFormulaOption(picked);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            setFormulaOpen(false);
                            formulaTriggerRef.current?.focus();
                          }
                        }}
                        placeholder="Buscar por número o nombre…"
                        aria-label="Buscar fórmula de precios"
                        className="h-9 rounded-lg bg-card pl-8 pr-8 text-sm"
                      />
                      {formulaQuery && (
                        <button
                          type="button"
                          aria-label="Limpiar búsqueda de fórmula"
                          onClick={() => {
                            setFormulaQuery("");
                            setFormulaHighlight(0);
                            formulaSearchRef.current?.focus();
                          }}
                          className="absolute right-4 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <ul
                      ref={formulaListRef}
                      id={fieldId("formula-listbox")}
                      role="listbox"
                      aria-label="Fórmulas de precios"
                      className="product-formula-listbox py-1"
                    >
                      {filteredFormulaOptions.length === 0 ? (
                        <li className="px-3 py-4 text-center text-xs text-muted-foreground">
                          {`Sin compañías ni fórmulas para “${formulaQuery}”`}
                        </li>
                      ) : (
                        filteredFormulaOptions.map((opt, idx) => {
                          const isSelected = selectedFormulaOption?.key === opt.key;
                          return (
                            <li key={opt.key} data-formula-index={idx}>
                              <button
                                type="button"
                                role="option"
                                aria-selected={isSelected}
                                data-highlighted={idx === formulaHighlight ? "true" : undefined}
                                onMouseDown={(e) => e.preventDefault()}
                                onMouseEnter={() => setFormulaHighlight(idx)}
                                onClick={() => selectFormulaOption(opt)}
                                className={cn(
                                  "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm transition-colors",
                                  idx === formulaHighlight && "bg-accent",
                                )}
                              >
                                <div className="min-w-0">
                                  <p className="truncate font-medium text-foreground">{opt.label}</p>
                                  {opt.summary && (
                                    <p className="truncate text-xs text-muted-foreground">{opt.summary}</p>
                                  )}
                                </div>
                                {isSelected && <Check className="h-4 w-4 shrink-0 text-primary" />}
                              </button>
                            </li>
                          );
                        })
                      )}
                    </ul>
                  </div>
                )}
              </div>
            </Field>
            {suggestionError && (!submitted || validCost) && (
              <p role="alert" className="text-xs font-medium text-primary">
                {suggestionError}
              </p>
            )}
            <div className="product-pricing-grid">
              <Field
                label="Precio de lista (P/Lista)"
                htmlFor={fieldId("listPrice")}
                hint={
                  listTrimmed && listParsed.ok && listParsed.division
                    ? `= ${formatMoney(Number(listParsed.value))}`
                    : listTrimmed && !formula && !listParsed.directItbis
                      ? "Elige una fórmula arriba para calcular"
                      : "Opcional · admite 53*2, *100 o 1440/144"
                }
              >
                <Input
                  ref={listPriceInputRef}
                  id={fieldId("listPrice")}
                  disabled={locked}
                  type="text"
                  inputMode="decimal"
                  value={form.listPrice}
                  onChange={(e) => handleListPriceChange(e.target.value)}
                  onKeyDown={enterAdvance(() => focusAndSelect(costRef))}
                  placeholder="0.00, 53*2 o 1440/144"
                  className={inputClass}
                />
              </Field>
              <Field
                label="Costo base RD$"
                htmlFor={fieldId("cost")}
                hint={
                  suggested?.cost !== undefined && form.cost === ""
                    ? `Sugerido ${formatMoney(Number(suggested.cost))}`
                    : undefined
                }
                error={submitted ? errors.cost : undefined}
              >
                <Input
                  id={fieldId("cost")}
                  ref={costRef}
                  disabled={locked}
                  aria-invalid={submitted && !!errors.cost}
                  type="number"
                  inputMode="decimal"
                  step="0.0001"
                  value={form.cost}
                  onChange={(e) => handleCostChange(e.target.value)}
                  onKeyDown={enterAdvance(() => focusAndSelect(p2Ref))}
                  placeholder="0.00"
                  className={inputClass}
                />
              </Field>
              {PRICE_FIELD_ORDER.map((k) => {
                const price = validUnit(form.prices[k])
                  ? Number(form.prices[k])
                  : 0;
                const m = marginPct(price, cost);
                return (
                  <Field
                    label={LEVEL_LABEL2[k]}
                    htmlFor={fieldId(k)}
                    error={submitted ? errors[k] : undefined}
                    hint={
                      price > 0 && cost > 0 ? (
                        <span
                          className={cn(m < 10 && "font-medium text-amber-600")}
                        >
                          {"Margen "}
                          {m.toFixed(1)}
                          {"%"}
                        </span>
                      ) : suggested ? (
                        `Sugerido ${formatMoney(suggested[k])}`
                      ) : undefined
                    }
                    key={k}
                  >
                    <Input
                      id={fieldId(k)}
                      ref={k === "p2" ? p2Ref : p1Ref}
                      disabled={locked}
                      aria-invalid={submitted && !!errors[k]}
                      type="number"
                      inputMode="decimal"
                      step="0.0001"
                      value={form.prices[k]}
                      onChange={(e) =>
                        set("prices", {
                          ...form.prices,
                          [k]: e.target.value,
                        })
                      }
                      onKeyDown={enterAdvance(() => {
                        if (k === "p1") handleSubmit();
                        else focusAndSelect(p1Ref);
                      })}
                      placeholder={suggested ? String(suggested[k]) : "0.00"}
                      className={inputClass}
                    />
                  </Field>
                );
              })}
            </div>
          </div>
          <div className="space-y-2.5">
            <label className="flex items-center justify-between rounded-xl border border-border p-4">
              <div>
                <p className="text-sm font-medium">{"Aplica ITBIS"}</p>
                <p className="text-xs text-muted-foreground">
                  {"Desactiva para artículos exentos."}
                </p>
              </div>
              <Switch
                aria-label="Aplica ITBIS"
                disabled={locked}
                checked={form.taxable}
                onCheckedChange={(v) => set("taxable", v)}
              />
            </label>
            <label className="flex items-center justify-between rounded-xl border border-border p-4">
              <div>
                <p className="text-sm font-medium">{"Alertas de reposición"}</p>
                <p className="text-xs text-muted-foreground">
                  {"Avisa cuando la existencia llegue al nivel mínimo."}
                </p>
              </div>
              <Switch
                aria-label="Alertas de reposición"
                disabled={locked}
                checked={form.notifyMinStock !== false}
                onCheckedChange={(v) => set("notifyMinStock", v)}
              />
            </label>
          </div>
        </div>
        {error && (
          <p role="alert" className="px-6 pb-2 text-sm text-primary">
            {error}
          </p>
        )}
        <SheetFooter className="product-form-footer gap-2 border-t border-border px-6 py-4 sm:space-x-0">
          <Button
            variant="outline"
            className="h-11 rounded-xl bg-card"
            disabled={sending}
            onClick={() => {
              if (inFlight.current) return;
              if (product || retryPayload) onOpenChange(false);
              else {
                setForm({ ...EMPTY, category: "" });
                setAltDraft("");
                setSelectedFormulaKey(defaultFormulaKey);
                setFormulaOpen(false);
                setFormulaQuery("");
                setFormulaHighlight(0);
                setSubmitted(false);
                setError(null);
              }
            }}
          >
            {retryPayload ? "Cerrar" : product ? "Cancelar" : "Limpiar"}
          </Button>
          <Button
            data-shortcut-submit="true"
            className="h-11 flex-1 rounded-xl font-semibold"
            aria-disabled={sending || undefined}
            onClick={handleSubmit}
          >
            {sending
              ? "Guardando…"
              : retryPayload
                ? "Reintentar guardado"
                : product
                  ? "Guardar cambios"
                  : "Guardar artículo"}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
export { ProductFormSheet };
