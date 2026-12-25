// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { Label } from "../ui/label.jsx";
import { ArrowDown, ArrowUp, BookOpen, Check, ScanBarcode } from "lucide-react";
import { Input } from "../ui/input.jsx";
import { Search } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { formatNumber, formatUnitMoney } from "../../lib/format.js";
import { Minus } from "lucide-react";
import { Plus } from "lucide-react";
import { X } from "lucide-react";
import { Select } from "../ui/select.jsx";
import { SelectTrigger } from "../ui/select.jsx";
import { SelectValue } from "../ui/select.jsx";
import { SelectContent } from "../ui/select.jsx";
import { PRICE_LEVELS } from "../../data/sales-options.js";
import { SelectItem } from "../ui/select.jsx";
import { Button } from "../ui/button.jsx";
import { useDeferredValue, useMemo } from "react";
import { useRef } from "react";
import { useState } from "react";
import { useId } from "react";
import { useEffect } from "react";
import { Camera } from "lucide-react";
import { BarcodeCameraDialog } from "./barcode-camera-dialog.jsx";
import { CatalogBrowserDialog } from "./catalog-browser-dialog.jsx";
import { createKeyboardScan, productForBarcode } from "../../data/barcode-scanner.js";
import { searchTopProducts } from "../../data/product-search.js";
import { useScanFeedback } from "../../data/use-scan-feedback.js";
import { focusFirstSelector, hasOpenModal, isEditableElement, isTouchMobile } from "../../data/keyboard-shortcuts.js";
function ProductSearchBar({
  products,
  priceLevel,
  onPriceLevelChange,
  onAdd,
  onEmptyEnter,
  onSearchActivate = null,
  summaryOpen = false,
  cartQuantities = null,
  initialSearch = "",
  operational = false,
  disabled = false,
  showCosts = false,
}) {
  const [query, setQuery] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [selected, setSelected] = useState(false);
  const [error, setError] = useState("");
  const [cameraOpen, setCameraOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSeed, setCatalogSeed] = useState("");
  const [sortBy, setSortBy] = useState("relevance");
  const [sortDir, setSortDir] = useState("desc");
  const [onlyInStock, setOnlyInStock] = useState(false);
  const appliedInitialSearchRef = useRef("");
  const inputId = useId();
  const inputRef = useRef(null);
  const wrapRef = useRef(null);
  const optionRefs = useRef([]);
  const catalogListRef = useRef(null);
  const [firstVisibleRow, setFirstVisibleRow] = useState(0);
  const [listMetrics, setListMetrics] = useState({ rowHeight: 64, height: 460 });
  const keyboardNavRef = useRef(false);
  const keyboardScanRef = useRef(createKeyboardScan());
  const typedByHumanRef = useRef(false);
  const summaryOpenRef = useRef(summaryOpen);
  summaryOpenRef.current = summaryOpen;
  const { prepareScanAudio, confirmScan, dismissScan } = useScanFeedback();
  const focusSearch = (select = false) => {
    if (isTouchMobile()) inputRef.current?.blur();
    else {
      inputRef.current?.focus();
      if (select) inputRef.current?.select();
    }
  };
  useEffect(() => {
    if (disabled) {
      setCameraOpen(false);
      setCatalogOpen(false);
    }
  }, [disabled]);
  useEffect(() => {
    const clean = (initialSearch || "").trim();
    if (!operational || !clean || appliedInitialSearchRef.current === clean) return;
    appliedInitialSearchRef.current = clean;
    setQuery(clean);
    setOpen(true);
    setHighlight(0);
    setSelected(false);
    typedByHumanRef.current = true;
    focusSearch(true);
  }, [operational, initialSearch]);
  useEffect(() => {
    if (!operational || disabled || isTouchMobile() || summaryOpenRef.current) return undefined;
    const raf = window.requestAnimationFrame(() => {
      if (summaryOpenRef.current) return;
      const active = document.activeElement;
      if (!hasOpenModal() && (!active || active === document.body || !isEditableElement(active))) {
        inputRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [operational, disabled]);
  useEffect(() => {
    if (!operational) return undefined;
    const onShortcut = (event) => {
      if (event.detail?.action === "open-catalog" && !disabled) {
        event.preventDefault();
        onSearchActivate?.();
        setOpen(false);
        setCameraOpen(false);
        setCatalogSeed(query.trim());
        setCatalogOpen(true);
        return;
      }
      if (event.detail?.action === "focus-search" && !disabled) {
        event.preventDefault();
        onSearchActivate?.();
        focusSearch(true);
      }
    };
    window.addEventListener("felix:shortcut", onShortcut);
    return () => window.removeEventListener("felix:shortcut", onShortcut);
  }, [operational, disabled, query, onSearchActivate]);
  useEffect(() => {
    if (!operational || !open) return undefined;
    const onPointerDown = (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (wrapRef.current?.contains(target)) return;
      if (target.closest("[data-radix-popper-content-wrapper], [role='listbox']")) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [operational, open]);
  const effectiveSortBy = sortBy === "price" ? priceLevel : sortBy;
  const toggleSearchSort = (column) => {
    if (column === "relevance") {
      setSortBy("relevance");
      setSortDir("desc");
    } else if (sortBy === column) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(column);
      setSortDir(column === "stock" ? "desc" : "asc");
    }
    setHighlight(0);
    setSelected(false);
  };
  const deferredRawQuery = useDeferredValue(query);
  const deferredQuery = products.length > 400 ? deferredRawQuery : query;
  const results = useMemo(
    () =>
      searchTopProducts(products, deferredQuery, operational ? products.length : 6, {
        preferInStock: operational,
        onlyInStock: operational && onlyInStock,
        sortBy: operational ? effectiveSortBy : "relevance",
        sortDir,
      }),
    [products, deferredQuery, operational, onlyInStock, effectiveSortBy, sortDir],
  );
  const virtualized = operational && results.length > 60;
  const windowStart = virtualized
    ? Math.max(0, Math.min(firstVisibleRow, results.length - 1) - 10)
    : 0;
  const windowEnd = virtualized
    ? Math.min(results.length, windowStart + Math.ceil(listMetrics.height / listMetrics.rowHeight) + 21)
    : results.length;
  useEffect(() => {
    const list = catalogListRef.current;
    if (!operational || !open || !list) return undefined;
    const measure = () => {
      const parsedHeight = Number.parseFloat(getComputedStyle(list).getPropertyValue("--sale-search-row-height"));
      const rowHeight = Number.isFinite(parsedHeight) && parsedHeight > 0 ? parsedHeight : 48;
      const height = list.clientHeight > 0 ? list.clientHeight : 460;
      setListMetrics({ rowHeight, height });
      setFirstVisibleRow(Math.floor(list.scrollTop / rowHeight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [operational, open, results.length]);
  useEffect(() => {
    if (!operational) return;
    if (catalogListRef.current) catalogListRef.current.scrollTop = 0;
    setFirstVisibleRow(0);
    setHighlight(0);
  }, [operational, results]);
  useEffect(() => {
    setHighlight((h) => (results.length === 0 ? 0 : Math.min(h, results.length - 1)));
  }, [results.length]);
  useEffect(() => {
    if (!open || !results.length) return;
    if (virtualized) {
      const list = catalogListRef.current;
      if (!list || !keyboardNavRef.current) return;
      const top = highlight * listMetrics.rowHeight;
      const bottom = top + listMetrics.rowHeight;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      setFirstVisibleRow(Math.floor(list.scrollTop / listMetrics.rowHeight));
      return;
    }
    optionRefs.current[highlight]?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, open, results.length, virtualized, listMetrics]);
  const commit = (product, meta = undefined) => {
    if (disabled) return false;
    const target = product ?? results[highlight] ?? results[0];
    if (!target) return false;
    if (onAdd(target, operational ? quantity : Math.max(1, quantity), meta) === false) return false;
    setQuery("");
    setQuantity(1);
    setHighlight(0);
    setOpen(false);
    setSelected(false);
    setError("");
    typedByHumanRef.current = false;
    keyboardScanRef.current.reset();
    if (!cameraOpen) focusSearch();
    return true;
  };
  const scanCode = (code, format) => {
    let feedback = { ok: false, message: 'No se agregó el producto. Revisa cantidad, precio y existencias.' };
    if (disabled) return feedback;
    dismissScan();
    try {
      const product = productForBarcode(products, code, format);
      if (commit(product, { fromScan: true })) {
        feedback = confirmScan(product, quantity);
      }
    } catch (failure) {
      feedback = { ok: false, message: failure.message };
    }
    if (!feedback.ok) setError(feedback.message);
    // Always consume the reader's text, including rejected scans, so the next
    // physical read cannot be appended to an old barcode.
    setQuery("");
    setOpen(false);
    setSelected(false);
    typedByHumanRef.current = false;
    keyboardScanRef.current.reset();
    if (!cameraOpen) focusSearch();
    return feedback;
  };
  const handleKeyDown = (e) => {
    if (disabled || e.nativeEvent.isComposing) return;
    if (operational && e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      keyboardScanRef.current.reset();
      if (!e.currentTarget.value.trim() && focusFirstSelector(".sale-cart-qty-input", { select: true })) {
        setOpen(false);
        return;
      }
      focusFirstSelector("[data-sale-search-qty]", { select: true });
      return;
    }
    if (e.key === "ArrowDown") {
      if (operational && !e.currentTarget.value.trim()) return;
      e.preventDefault();
      keyboardScanRef.current.reset();
      keyboardNavRef.current = true;
      setSelected(true);
      setHighlight((h) => (results.length ? Math.min(h + 1, results.length - 1) : 0));
    } else if (e.key === "ArrowUp") {
      if (operational && !e.currentTarget.value.trim()) return;
      e.preventDefault();
      keyboardScanRef.current.reset();
      keyboardNavRef.current = true;
      setSelected(true);
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.repeat) return;
      const fastScan = keyboardScanRef.current.push(e);
      if (operational && !e.currentTarget.value.trim()) {
        typedByHumanRef.current = false;
        onEmptyEnter?.();
        return;
      }
      if (!operational || selected) {
        commit();
        return;
      }
      // Si las teclas llegaron en ráfaga de lector USB (o entrada no humana),
      // exige código literal para que una lectura mala nunca venda otra pieza por error.
      if (fastScan !== null || !typedByHumanRef.current) {
        if (e.currentTarget.value) scanCode(e.currentTarget.value);
        return;
      }
      // Escritura manual: agrega el artículo resaltado en la lista (p. ej. "343", "y0858", "rolo").
      const liveResults = query === deferredQuery
        ? results
        : searchTopProducts(products, e.currentTarget.value, operational ? products.length : 6, {
            preferInStock: operational,
            onlyInStock: operational && onlyInStock,
            sortBy: operational ? effectiveSortBy : "relevance",
            sortDir,
          });
      if (liveResults.length > 0) {
        commit(liveResults[highlight] ?? liveResults[0]);
      } else if (e.currentTarget.value) {
        scanCode(e.currentTarget.value);
      }
    } else if (e.key === "Escape") {
      keyboardScanRef.current.reset();
      if (open) setOpen(false);
      else if (query || error) {
        setQuery("");
        setError("");
        setSelected(false);
        setHighlight(0);
        typedByHumanRef.current = false;
      }
    } else {
      if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete")) {
        typedByHumanRef.current = true;
      }
      keyboardScanRef.current.push(e);
    }
  };
  const quantityControl = (
    <div className="sale-search-quantity space-y-1.5">
      <Label className="text-xs text-muted-foreground">{"Cantidad"}</Label>
      <div className="flex h-11 items-center rounded-xl border border-input bg-card">
        <button
          type="button"
          onClick={() => setQuantity((q) => {
            const n = Math.round(Number(q) * 100);
            if (!Number.isFinite(n) || n <= 1) return 1;
            if (n <= 100) return Math.max(1, n - 10) / 100;
            return (n - 100) / 100;
          })}
          className="flex h-full w-10 items-center justify-center text-muted-foreground hover:text-foreground"
          aria-label="Restar"
        >
          <Minus className="h-4 w-4" />
        </button>
        <input
          type="number"
          inputMode="decimal"
          aria-label="Cantidad"
          data-sale-search-qty={operational ? "true" : undefined}
          min={operational ? 0.01 : 1}
          step={operational ? 0.01 : 1}
          value={quantity}
          onFocus={operational ? (e) => e.target.select() : undefined}
          onChange={(e) => setQuantity(operational ? e.target.value : Number(e.target.value) || 1)}
          onKeyDown={(e) => {
            if (operational && e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
              e.preventDefault();
              focusSearch(true);
              return;
            }
            if (operational && e.key === "Enter") {
              e.preventDefault();
              if (query.trim() && results.length > 0 && selected) commit();
              else focusSearch(true);
            }
          }}
          className="h-full w-full min-w-0 bg-transparent text-center text-sm font-semibold tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
        />
        <button
          type="button"
          onClick={() => setQuantity((q) => (Math.round(Number(q) * 100) + 100) / 100)}
          className="flex h-full w-10 items-center justify-center text-muted-foreground hover:text-foreground"
          aria-label="Sumar"
        >
          <Plus className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
  const priceLevelControl = (
    <div className="sale-search-price min-w-0 space-y-1.5">
      <Label className="text-xs text-muted-foreground">
        {"Nivel de precio"}
      </Label>
      <Select
        value={priceLevel}
        onValueChange={(v) => onPriceLevelChange(v)}
      >
        <SelectTrigger aria-label="Nivel de precio" className="h-11 rounded-xl bg-card">
          <SelectValue>{operational ? <>
            <span className="sale-desktop-only">{PRICE_LEVELS.find(level => level.value === priceLevel)?.label ?? PRICE_LEVELS[0].label}</span>
            <span className="sale-mobile-only">{{ p1: 'P1 · Detalle', p2: 'P2 · Mayor' }[priceLevel] ?? 'P1 · Detalle'}</span>
          </> : undefined}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {PRICE_LEVELS.map((l) => (
            <SelectItem value={l.value} key={l.value}>
              {l.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
  const addButtonControl = (
    <Button
      aria-label="Agregar"
      onMouseDown={operational ? (e) => e.preventDefault() : undefined}
      onClick={() => commit()}
      disabled={disabled || results.length === 0}
      className="sale-add-button h-11 rounded-xl px-6 font-semibold"
    >
      <Plus />
      <span className="sale-add-label">Agregar</span>
    </Button>
  );
  if (operational) {
    const showCatalog = open && query.trim().length > 0;
    return (
      <div ref={wrapRef} className="sale-search-wrap sale-search-compact space-y-2">
        <style>{`
          .sale-search-compact .sale-search-catalog-list { --sale-search-row-height: 64px; overflow-anchor: none; }
          .sale-search-compact .sale-search-result { gap: 4px 8px; padding-block: 4px; min-width: 0; overflow: hidden; }
          .sale-search-compact .sale-search-result > span { min-width: 0; }
          .sale-search-compact .sale-search-result > span:nth-child(2) { overflow: hidden; }
          .sale-search-compact .sale-search-result > span:nth-child(2) > span { line-height: 16px; }
          .sale-search-compact .sale-search-catalog-list[data-virtualized="true"] > li { box-sizing: border-box; height: var(--sale-search-row-height); }
          .sale-search-compact .sale-search-catalog-list[data-virtualized="true"] .sale-search-result { height: 100%; }
          @media (min-width: 1024px) {
            .sale-search-wrap.sale-search-compact .sale-product-search { padding-block: 6px; row-gap: 4px; column-gap: 8px; }
            .sale-search-compact .sale-search-row { gap: 6px; }
            .sale-search-compact .sale-search-result { padding-block: 2px; }
            .sale-search-compact .sale-search-catalog-list { --sale-search-row-height: 34px; }
          }
        `}</style>
        <div className="sale-product-search grid gap-3 rounded-xl bg-muted/60 p-3 md:items-end">
          {quantityControl}
          {priceLevelControl}
          {addButtonControl}
          <div className="sale-search-row">
            <div className="sale-search-input relative space-y-1.5">
              <Label htmlFor={inputId} className="text-xs text-muted-foreground">
                {"Código o nombre del producto"}
              </Label>
              <div className="relative">
                <ScanBarcode className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id={inputId}
                  ref={inputRef}
                  data-shortcut-search="true"
                  data-sale-search="true"
                  disabled={disabled}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  aria-invalid={!!error}
                  aria-describedby={error ? `${inputId}-error` : undefined}
                  value={query}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (!next) {
                      typedByHumanRef.current = false;
                      keyboardScanRef.current.reset();
                    } else if (Math.abs(next.length - query.length) <= 2) {
                      // Teclados virtuales Android envían e.key === "Unidentified" en keydown.
                      typedByHumanRef.current = true;
                    }
                    setQuery(next);
                    setHighlight(0);
                    setSelected(false);
                    setError("");
                    setOpen(true);
                    onSearchActivate?.();
                  }}
                  onPaste={() => {
                    typedByHumanRef.current = true;
                    keyboardScanRef.current.reset();
                    onSearchActivate?.();
                  }}
                  onFocus={() => {
                    setOpen(true);
                    onSearchActivate?.();
                  }}
                  onKeyDown={handleKeyDown}
                  placeholder="Escanea o escribe código, referencia o nombre…"
                  className={cn("h-11 rounded-xl bg-card pl-9", query && "pr-9")}
                />
                {query && (
                  <button
                    type="button"
                    aria-label="Limpiar búsqueda"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      typedByHumanRef.current = false;
                      keyboardScanRef.current.reset();
                      setQuery("");
                      setHighlight(0);
                      setSelected(false);
                      setError("");
                      setOpen(false);
                      focusSearch();
                    }}
                    className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              aria-label="Abrir catálogo completo (F2)"
              title="Explorar todo el catálogo (F2)"
              className="catalog-trigger-btn h-11 shrink-0 rounded-xl bg-card px-3 text-xs font-medium text-foreground"
              onClick={() => {
                dismissScan();
                onSearchActivate?.();
                setOpen(false);
                setError("");
                setCatalogSeed(query.trim());
                setCatalogOpen(true);
              }}
            >
              <BookOpen className="h-4 w-4 text-primary" aria-hidden="true" />
              <span className="hidden sm:inline">{"Catálogo"}</span>
              <kbd className="hidden rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground lg:inline">
                {"F2"}
              </kbd>
            </Button>
            <Button type="button" variant="outline" size="icon" disabled={disabled}
              aria-label="Escanear con cámara" title="Escanear con cámara"
              className="sale-camera-button h-11 w-11 rounded-xl bg-card text-muted-foreground"
              onClick={() => {
                dismissScan();
                prepareScanAudio(); setOpen(false); setError(""); setCameraOpen(true);
              }}>
              <Camera className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
          {error && <p id={`${inputId}-error`} role="alert" className="sale-search-error text-xs text-destructive">{error}</p>}
        </div>
        {showCatalog && (
          <div
            className="sale-search-catalog overflow-hidden rounded-xl border border-border bg-card shadow-sm"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground">
              <span className="font-medium text-foreground">
                {results.length === 0
                  ? "Sin coincidencias"
                  : `Catálogo de búsqueda · ${formatNumber(results.length)} ${results.length === 1 ? "producto" : "productos"}`}
              </span>
              <div className="flex items-center gap-3">
                <div className="sale-keyboard-hint flex items-center gap-3">
                  <span>{"↑↓ navegar"}</span>
                  <span>{"Enter agregar"}</span>
                  <span>{"Esc cerrar"}</span>
                </div>
              </div>
            </div>
            <div
              className="sale-search-sort-bar flex flex-wrap items-center justify-between gap-1.5 border-b border-border bg-muted/25 px-3 py-1.5 text-[11px]"
              role="toolbar"
              aria-label="Ordenar resultados de búsqueda"
            >
              <div className="flex flex-wrap items-center gap-1">
                <span className="mr-0.5 hidden text-muted-foreground sm:inline">{"Ordenar:"}</span>
                {[
                  { key: "relevance", label: "Relevancia" },
                  { key: "stock", label: "Existencia" },
                  { key: "price", label: "Precio" },
                  { key: "name", label: "Nombre" },
                ].map((opt) => {
                  const active = sortBy === opt.key;
                  const dirTitle = opt.key === "relevance"
                    ? "Ordenar por relevancia"
                    : active
                      ? sortDir === "asc"
                        ? `${opt.label}: menor a mayor (clic para invertir)`
                        : `${opt.label}: mayor a menor (clic para invertir)`
                      : `Ordenar por ${opt.label.toLowerCase()}`;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={active}
                      title={dirTitle}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => toggleSearchSort(opt.key)}
                      className={cn(
                        "sale-search-sort-chip",
                        active && "sale-search-sort-chip-active",
                      )}
                    >
                      <span>{opt.label}</span>
                      {active && opt.key !== "relevance" && (
                        sortDir === "asc"
                          ? <ArrowUp className="h-3 w-3 shrink-0" />
                          : <ArrowDown className="h-3 w-3 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                aria-pressed={onlyInStock}
                title="Mostrar solo artículos con existencia disponible"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setOnlyInStock((prev) => !prev);
                  setHighlight(0);
                  setSelected(false);
                }}
                className={cn(
                  "sale-search-sort-chip",
                  onlyInStock && "sale-search-sort-chip-stock",
                )}
              >
                {onlyInStock && <Check className="h-3 w-3 shrink-0" />}
                <span>{"Solo disp."}</span>
              </button>
            </div>
            {results.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-5 text-sm text-muted-foreground">
                <div className="flex items-center gap-2">
                  <Search className="h-4 w-4 shrink-0" />
                  <span>
                    {onlyInStock
                      ? <>{"No hay artículos disponibles para “"}{query}{"”"}</>
                      : <>{"No se encontraron productos para “"}{query}{"”"}</>}
                  </span>
                </div>
                {onlyInStock && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setOnlyInStock(false);
                      setHighlight(0);
                    }}
                    className="text-xs font-semibold text-primary hover:underline"
                  >
                    {"Mostrar agotados"}
                  </button>
                )}
              </div>
            ) : (
              <ul
                ref={catalogListRef}
                data-virtualized={virtualized}
                className="sale-search-catalog-list divide-y divide-border overflow-y-auto"
                onScroll={virtualized ? (event) => setFirstVisibleRow(Math.floor(event.currentTarget.scrollTop / listMetrics.rowHeight)) : undefined}
                onMouseMove={() => { keyboardNavRef.current = false; }}
              >
                {virtualized && windowStart > 0 && (
                  <li aria-hidden="true" style={{ height: windowStart * listMetrics.rowHeight, border: 0 }} />
                )}
                {results.slice(windowStart, windowEnd).map((p, offset) => {
                  const i = windowStart + offset;
                  return (
                  <li key={p.id} aria-posinset={i + 1} aria-setsize={results.length}>
                    <button
                      type="button"
                      ref={(el) => { optionRefs.current[i] = el; }}
                      title={p.name}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => { if (!keyboardNavRef.current) setHighlight(i); }}
                      onClick={() => commit(p)}
                      className={cn(
                        "sale-search-result flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm transition-colors",
                        i === highlight ? "bg-accent" : "hover:bg-muted/40",
                      )}
                    >
                      <span className="w-28 shrink-0 truncate font-mono text-xs text-muted-foreground">
                        {p.code}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-foreground">
                          {p.name}
                        </span>
                        {p.reference && (
                          <span className="block truncate font-mono text-[11px] text-muted-foreground">
                            {"Ref. "}
                            {p.reference}
                          </span>
                        )}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-xs tabular-nums",
                          p.stock === 0
                            ? "text-primary"
                            : p.notifyMinStock !== false && p.stock <= p.minStock
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-muted-foreground",
                        )}
                      >
                        {p.stock === 0 ? "Agotado" : `${p.stock} disp.`}
                      </span>
                      <span className="hidden shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums sm:inline-flex">
                        {`Mín. ${formatNumber(p.minStock ?? 0)}`}
                      </span>
                      {showCosts && (
                        <span className="hidden shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground tabular-nums sm:inline-flex">
                          {`C ${formatUnitMoney(p.costExact ?? p.cost)}`}
                        </span>
                      )}
                      <span
                        className={cn(
                          "hidden shrink-0 whitespace-nowrap text-right text-xs tabular-nums sm:inline-flex",
                          priceLevel === "p2" ? "font-semibold text-primary" : "text-muted-foreground",
                        )}
                      >
                        {`May ${formatUnitMoney((p.pricesExact ?? p.prices).p2)}`}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 whitespace-nowrap text-right font-semibold tabular-nums",
                          priceLevel === "p1" ? "text-primary" : "text-foreground",
                        )}
                      >
                        {formatUnitMoney((p.pricesExact ?? p.prices).p1)}
                      </span>
                    </button>
                  </li>
                  );
                })}
                {virtualized && windowEnd < results.length && (
                  <li aria-hidden="true" style={{ height: (results.length - windowEnd) * listMetrics.rowHeight, border: 0 }} />
                )}
              </ul>
            )}
            {results.length > 0 && results[highlight] && (
              <div
                data-hover-full-desc="true"
                className="border-t border-border bg-muted/50 px-3 py-2 text-xs leading-snug"
              >
                <p className="font-medium text-foreground">
                  {results[highlight].name}
                </p>
                <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                  {results[highlight].code}
                  {results[highlight].reference ? ` · Ref. ${results[highlight].reference}` : ""}
                  {` · Mín. ${formatNumber(results[highlight].minStock ?? 0)}`}
                  {results[highlight].brand ? ` · ${results[highlight].brand}` : ""}
                </p>
              </div>
            )}
          </div>
        )}
        {cameraOpen && !disabled && <BarcodeCameraDialog
          onClose={() => { setCameraOpen(false); window.requestAnimationFrame(() => focusSearch()); }}
          onCode={scanCode}
        />}
        <CatalogBrowserDialog
          open={catalogOpen}
          onOpenChange={(next) => {
            setCatalogOpen(next);
            if (!next) window.requestAnimationFrame(() => focusSearch());
          }}
          products={products}
          mode="sale"
          showCosts={showCosts}
          priceLevel={priceLevel}
          initialQuery={catalogSeed}
          initialSortBy={effectiveSortBy === "relevance" ? "name" : effectiveSortBy}
          initialSortDir={effectiveSortBy === "relevance" ? "asc" : sortDir}
          initialStockFilter={onlyInStock ? "in" : "all"}
          existingQuantities={cartQuantities}
          onQuickAdd={(product) => {
            const ok = onAdd(product, operational ? quantity : Math.max(1, quantity));
            if (ok === false) return false;
            setQuery("");
            setQuantity(1);
            setHighlight(0);
            setOpen(false);
            setSelected(false);
            setError("");
            typedByHumanRef.current = false;
            keyboardScanRef.current.reset();
            return true;
          }}
        />
      </div>
    );
  }
  return (
    <div className="sale-product-search grid gap-3 rounded-xl bg-muted/60 p-3 md:grid-cols-[minmax(0,1fr)_140px_190px_auto] md:items-end">
      <div className="sale-search-input relative space-y-1.5">
        <Label htmlFor={inputId} className="text-xs text-muted-foreground">
          {"Código o nombre del producto"}
        </Label>
        <div className="relative">
          <ScanBarcode className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            id={inputId}
            ref={inputRef}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            aria-invalid={!!error}
            aria-describedby={error ? `${inputId}-error` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(0);
              setSelected(false);
              setError("");
              setOpen(true);
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={handleKeyDown}
            placeholder="Escanea o escribe código, referencia o nombre…"
            className="h-11 rounded-xl bg-card pl-9"
          />
        </div>
        {error && <p id={`${inputId}-error`} role="alert" className="text-xs text-destructive">{error}</p>}
        {open && query.trim() && (
          <div className="absolute left-0 right-0 top-full z-20 mt-1.5 overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
            {results.length === 0 ? (
              <div className="flex items-center gap-2 px-4 py-6 text-sm text-muted-foreground">
                <Search className="h-4 w-4" />
                {"No se encontraron productos para “"}
                {query}
                {"”"}
              </div>
            ) : (
              <ul className="max-h-72 overflow-y-auto py-1">
                {results.map((p, i) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      ref={(el) => { optionRefs.current[i] = el; }}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setHighlight(i)}
                      onClick={() => commit(p)}
                      className={cn(
                        "sale-search-result flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm",
                        i === highlight && "bg-accent",
                      )}
                    >
                      <span className="w-28 shrink-0 truncate font-mono text-xs text-muted-foreground">
                        {p.code}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {p.name}
                        </span>
                        {p.reference && (
                          <span className="block truncate font-mono text-[11px] text-muted-foreground">
                            {"Ref. "}
                            {p.reference}
                          </span>
                        )}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-xs",
                          p.stock === 0
                            ? "text-primary"
                            : p.notifyMinStock !== false && p.stock <= p.minStock
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-muted-foreground",
                        )}
                      >
                        {p.stock === 0 ? "Agotado" : `${p.stock} disp.`}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                        {`Mín. ${formatNumber(p.minStock ?? 0)}`}
                      </span>
                      <span className="w-24 shrink-0 text-right font-semibold tabular-nums">
                        {formatUnitMoney((p.pricesExact ?? p.prices)[priceLevel])}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="sale-keyboard-hint flex items-center gap-3 border-t border-border bg-muted/50 px-3 py-1.5 text-[11px] text-muted-foreground">
              <span>{"↑↓ navegar"}</span>
              <span>{"Enter agregar"}</span>
              <span>{"Esc cerrar"}</span>
            </div>
          </div>
        )}
      </div>
      {quantityControl}
      {priceLevelControl}
      {addButtonControl}
    </div>
  );
}
export { ProductSearchBar };
