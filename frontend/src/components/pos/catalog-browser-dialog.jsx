import {
  ArrowDown,
  ArrowUp,
  Check,
  PackageSearch,
  Plus,
  Search,
  ShoppingCart,
  Truck,
  X,
} from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import { cn } from "../../lib/utils.js";
import { formatNumber, formatUnitMoney } from "../../lib/format.js";
import { filterAndSortCatalog } from "../../data/product-search.js";
import { createKeyboardScan, productForBarcode } from "../../data/barcode-scanner.js";
import { isTouchMobile } from "../../data/keyboard-shortcuts.js";
import { readRememberedListPrice } from "../../data/purchase-list-price-cache.js";

const DESKTOP_ROW_HEIGHT = 28;
const MOBILE_CARD_HEIGHT = 166;
const OVERSCAN = 8;

const catalogMemory = new Map();
const CATALOG_MEMORY_PREFIX = "felix-catalog-browser:v1:";

function readCatalogMemory(mode) {
  const mem = catalogMemory.get(mode);
  if (mem) return mem;
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(`${CATALOG_MEMORY_PREFIX}${mode}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      catalogMemory.set(mode, parsed);
      return parsed;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

function writeCatalogMemory(mode, state) {
  const next = {
    query: typeof state.query === "string" ? state.query : "",
    scope: state.scope === "reference" ? "reference" : "all",
    stockFilter: typeof state.stockFilter === "string" ? state.stockFilter : "all",
    sortBy: typeof state.sortBy === "string" ? state.sortBy : "name",
    sortDir: state.sortDir === "desc" ? "desc" : "asc",
    selectedProductId: state.selectedProductId ?? null,
    scrollTop: Number.isFinite(state.scrollTop) ? Math.max(0, state.scrollTop) : 0,
  };
  catalogMemory.set(mode, next);
  if (typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(`${CATALOG_MEMORY_PREFIX}${mode}`, JSON.stringify(next));
    } catch {
      /* ignore storage errors */
    }
  }
}

const SCOPE_OPTIONS = [
  { key: "all", label: "Todo" },
  { key: "reference", label: "Referencia" },
];

const STOCK_OPTIONS = [
  { key: "all", label: "Existencias: Todas" },
  { key: "out", label: "Solo en 0" },
  { key: "low", label: "Bajo mínimo" },
  { key: "in", label: "Con existencia" },
];

const SORT_OPTIONS = [
  { value: "name:asc", label: "Descripción (A–Z)" },
  { value: "name:desc", label: "Descripción (Z–A)" },
  { value: "code:asc", label: "Código (A–Z)" },
  { value: "code:desc", label: "Código (Z–A)" },
  { value: "reference:asc", label: "Referencia (A–Z)" },
  { value: "stock:asc", label: "Existencia: menor a mayor" },
  { value: "stock:desc", label: "Existencia: mayor a menor" },
  { value: "p1:asc", label: "Precio detalle: menor" },
  { value: "p1:desc", label: "Precio detalle: mayor" },
  { value: "default:asc", label: "Orden original" },
];

function stockPillStyle(p) {
  if (p.stock === 0) return "catalog-stock-out";
  if (p.notifyMinStock !== false && p.stock <= p.minStock) return "catalog-stock-low";
  return "catalog-stock-ok";
}

function PriceText({ value, emphasis = false, active = false }) {
  const formatted = formatUnitMoney(value);
  return (
    <span
      className={cn(
        "inline-flex items-baseline justify-end tabular-nums",
        active
          ? "font-semibold text-primary"
          : emphasis
            ? "font-medium text-foreground"
            : "text-muted-foreground",
      )}
    >
      <span>{formatted}</span>
    </span>
  );
}

function SortHeaderButton({ column, label, fullLabel, activeSort, sortDir, flashing, onSort, align = "left", className = "" }) {
  const isActive = activeSort === column;
  const displayTitle = fullLabel || label;
  const tooltip = isActive
    ? `${displayTitle} (orden ${sortDir === "asc" ? "ascendente" : "descendente"} · clic para invertir)`
    : `Ordenar por ${displayTitle}`;
  return (
    <div
      role="columnheader"
      aria-sort={isActive ? (sortDir === "asc" ? "ascending" : "descending") : undefined}
      className={cn("min-w-0", align === "right" && "flex justify-end")}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        title={tooltip}
        data-sort-col={column}
        data-sort-dir={isActive ? sortDir : "none"}
        data-sort-flashing={flashing ? "true" : "false"}
        className={cn(
          "catalog-sort-btn",
          align === "right" && "catalog-sort-btn-right",
          isActive && "catalog-sort-btn-active",
          flashing && "catalog-sort-btn-flashing",
          className,
        )}
      >
        <span className="catalog-sort-label">{label}</span>
        <span className="catalog-sort-flash-icon" aria-hidden="true">
          {sortDir === "asc" ? <ArrowUp className="h-3.5 w-3.5 shrink-0" /> : <ArrowDown className="h-3.5 w-3.5 shrink-0" />}
        </span>
      </button>
    </div>
  );
}

function CatalogBrowserBody({
  onClose,
  products,
  mode,
  initialQuery,
  initialScope,
  initialSortBy,
  initialSortDir,
  initialStockFilter,
  showCosts,
  priceLevel,
  supplierName,
  listPriceForProduct,
  existingQuantities,
  onQuickAdd,
  onSelect,
  onInspect,
  onGoSale,
  onGoPurchase,
}) {
  const [initialSession] = useState(() => {
    const trimmedInitial = (initialQuery || "").trim();
    const saved = readCatalogMemory(mode);
    const defaultSortBy = initialSortBy && initialSortBy !== "default" ? initialSortBy : "name";
    const defaultSortDir = initialSortDir || "asc";
    const defaultScope = initialScope || "all";
    const defaultStock = initialStockFilter || "all";

    if (saved && (trimmedInitial === "" || saved.query.trim().toLowerCase() === trimmedInitial.toLowerCase())) {
      return {
        query: saved.query ?? "",
        scope: initialScope || saved.scope || "all",
        stockFilter: initialStockFilter || saved.stockFilter || "all",
        sortBy: saved.sortBy && saved.sortBy !== "default" ? saved.sortBy : defaultSortBy,
        sortDir: saved.sortDir || defaultSortDir,
        selectedProductId: saved.selectedProductId ?? null,
        scrollTop: Number.isFinite(saved.scrollTop) ? saved.scrollTop : 0,
        restored: true,
        openedWithNewQuery: false,
      };
    }

    return {
      query: initialQuery || "",
      scope: defaultScope,
      stockFilter: defaultStock,
      sortBy: defaultSortBy,
      sortDir: defaultSortDir,
      selectedProductId: null,
      scrollTop: 0,
      restored: false,
      openedWithNewQuery: trimmedInitial !== "",
    };
  });

  const [query, setQuery] = useState(initialSession.query);
  const deferredQuery = useDeferredValue(query);
  const [scope, setScope] = useState(initialSession.scope);
  const [stockFilter, setStockFilter] = useState(initialSession.stockFilter);
  const [sortBy, setSortBy] = useState(initialSession.sortBy);
  const [sortDir, setSortDir] = useState(initialSession.sortDir);
  const [selectedProductId, setSelectedProductId] = useState(initialSession.selectedProductId);
  const [highlight, setHighlight] = useState(0);
  const [draftQty, setDraftQty] = useState({});
  const [addedFlash, setAddedFlash] = useState(null);
  const [sortFlashCol, setSortFlashCol] = useState(null);
  const [sessionCount, setSessionCount] = useState(0);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );
  const [startIndex, setStartIndex] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(500);
  const [scrollNode, setScrollNode] = useState(null);

  const searchRef = useRef(null);
  const scrollRef = useRef(null);
  const scrollContainerRef = useCallback((node) => {
    scrollRef.current = node;
    setScrollNode(node);
  }, []);
  const startIndexRef = useRef(0);
  const scrollTopRef = useRef(initialSession.scrollTop);
  const pendingScrollTopRef = useRef(initialSession.scrollTop);
  const persistTimerRef = useRef(null);
  const latestMemoryRef = useRef(null);
  const flashTimerRef = useRef(null);
  const sortFlashTimerRef = useRef(null);
  const keyboardNavRef = useRef(false);
  const keyboardScanRef = useRef(null);
  if (!keyboardScanRef.current) keyboardScanRef.current = createKeyboardScan();

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => setIsDesktop(mq.matches);
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => () => {
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
  }, []);

  const resolveListPrice = useCallback((p) => {
    if (!p) return null;
    if (typeof listPriceForProduct === "function") {
      const computed = listPriceForProduct(p);
      if (computed !== null && computed !== undefined && computed !== "") {
        const computedNumber = Number(computed);
        if (Number.isFinite(computedNumber) && computedNumber > 0) return computed;
      }
    }
    const remembered = readRememberedListPrice(p.databaseId, p);
    const rememberedValue = remembered?.unitList ?? remembered?.exactUnitList ?? null;
    if (rememberedValue !== null && rememberedValue !== undefined && rememberedValue !== "") {
      const rememberedNumber = Number(rememberedValue);
      if (Number.isFinite(rememberedNumber) && rememberedNumber > 0) return rememberedValue;
    }
    const fallback = p.pricesExact?.p3 ?? p.prices?.p3;
    const fallbackNumber = Number(fallback);
    return Number.isFinite(fallbackNumber) && fallbackNumber > 0 ? fallback : null;
  }, [listPriceForProduct]);

  const customSortValue = useMemo(() => {
    if (sortBy === "p3" && showCosts) {
      return (p) => {
        const raw = resolveListPrice(p);
        const n = Number(raw);
        return Number.isFinite(n) ? n : 0;
      };
    }
    return null;
  }, [sortBy, showCosts, resolveListPrice]);

  const filtered = useMemo(
    () =>
      filterAndSortCatalog(products, {
        query: deferredQuery,
        scope,
        stockFilter,
        sortBy,
        sortDir,
        customSortValue,
      }),
    [products, deferredQuery, scope, stockFilter, sortBy, sortDir, customSortValue],
  );

  const selectedIndex = useMemo(() => {
    if (selectedProductId == null) return -1;
    return filtered.findIndex((p) => p.id === selectedProductId);
  }, [filtered, selectedProductId]);

  const activeHighlight = useMemo(() => {
    if (filtered.length === 0) return 0;
    if (selectedIndex >= 0) return selectedIndex;
    return Math.min(highlight, filtered.length - 1);
  }, [filtered.length, selectedIndex, highlight]);

  latestMemoryRef.current = {
    query,
    scope,
    stockFilter,
    sortBy,
    sortDir,
    selectedProductId,
    scrollTop: scrollTopRef.current,
  };

  useEffect(() => {
    writeCatalogMemory(mode, {
      query,
      scope,
      stockFilter,
      sortBy,
      sortDir,
      selectedProductId,
      scrollTop: scrollTopRef.current,
    });
  }, [mode, query, scope, stockFilter, sortBy, sortDir, selectedProductId]);

  useEffect(() => () => {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    if (latestMemoryRef.current) {
      writeCatalogMemory(mode, latestMemoryRef.current);
    }
  }, [mode]);

  const hasRows = filtered.length > 0;
  useEffect(() => {
    if (!hasRows || !scrollNode || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => {
      setViewportHeight(scrollNode.clientHeight || 500);
    });
    observer.observe(scrollNode);
    setViewportHeight(scrollNode.clientHeight || 500);
    return () => observer.disconnect();
  }, [hasRows, scrollNode]);

  useEffect(() => {
    setHighlight((h) => (filtered.length === 0 ? 0 : Math.min(h, filtered.length - 1)));
  }, [filtered.length]);

  const rowHeight = isDesktop ? DESKTOP_ROW_HEIGHT : MOBILE_CARD_HEIGHT;
  const totalHeight = filtered.length * rowHeight;
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + OVERSCAN * 2;
  const clampedStart = Math.min(startIndex, Math.max(0, filtered.length - 1));
  const endIndex = Math.min(filtered.length, clampedStart + visibleCount);
  const visibleRows = useMemo(
    () => filtered.slice(clampedStart, endIndex),
    [filtered, clampedStart, endIndex],
  );

  useLayoutEffect(() => {
    const target = pendingScrollTopRef.current;
    if (!scrollNode || !(target > 0) || !hasRows) return undefined;
    const applyScroll = () => {
      const maxScroll = Math.max(0, totalHeight - (scrollNode.clientHeight || viewportHeight));
      const clampedTop = Math.min(target, maxScroll);
      scrollNode.scrollTop = clampedTop;
      scrollTopRef.current = scrollNode.scrollTop;
      const nextStart = Math.max(0, Math.floor(scrollNode.scrollTop / rowHeight) - OVERSCAN);
      startIndexRef.current = nextStart;
      setStartIndex(nextStart);
    };
    applyScroll();
    const raf = window.requestAnimationFrame(() => {
      applyScroll();
      pendingScrollTopRef.current = 0;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [scrollNode, hasRows, rowHeight, totalHeight, viewportHeight]);

  const resetScroll = useCallback(() => {
    startIndexRef.current = 0;
    pendingScrollTopRef.current = 0;
    scrollTopRef.current = 0;
    setStartIndex(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  const scheduleScrollPersist = useCallback(() => {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      if (latestMemoryRef.current) {
        writeCatalogMemory(mode, latestMemoryRef.current);
      }
    }, 120);
  }, [mode]);

  const handleScroll = useCallback(
    (e) => {
      const top = e.currentTarget.scrollTop;
      scrollTopRef.current = top;
      if (latestMemoryRef.current) latestMemoryRef.current.scrollTop = top;
      scheduleScrollPersist();
      const nextStart = Math.max(0, Math.floor(top / rowHeight) - OVERSCAN);
      if (nextStart !== startIndexRef.current) {
        startIndexRef.current = nextStart;
        setStartIndex(nextStart);
      }
    },
    [rowHeight, scheduleScrollPersist],
  );

  const scrollToIndex = useCallback(
    (index) => {
      const container = scrollRef.current;
      if (!container || index < 0 || index >= filtered.length) return;
      const top = index * rowHeight;
      const bottom = top + rowHeight;
      let targetTop = container.scrollTop;
      if (top < container.scrollTop) targetTop = top;
      else if (bottom > container.scrollTop + container.clientHeight) {
        targetTop = Math.max(0, bottom - container.clientHeight);
      }
      if (targetTop !== container.scrollTop) {
        container.scrollTop = targetTop;
        scrollTopRef.current = container.scrollTop;
        if (latestMemoryRef.current) latestMemoryRef.current.scrollTop = container.scrollTop;
        scheduleScrollPersist();
        const nextStart = Math.max(0, Math.floor(targetTop / rowHeight) - OVERSCAN);
        if (nextStart !== startIndexRef.current) {
          startIndexRef.current = nextStart;
          setStartIndex(nextStart);
        }
      }
    },
    [filtered.length, rowHeight, scheduleScrollPersist],
  );

  useEffect(() => () => {
    if (sortFlashTimerRef.current) window.clearTimeout(sortFlashTimerRef.current);
  }, []);

  const toggleSort = useCallback(
    (column) => {
      if (sortBy === column) {
        setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      } else {
        setSortBy(column);
        setSortDir("asc");
      }
      setSortFlashCol(column);
      if (sortFlashTimerRef.current) window.clearTimeout(sortFlashTimerRef.current);
      sortFlashTimerRef.current = window.setTimeout(() => {
        setSortFlashCol(null);
      }, 950);
      setHighlight(0);
      setSelectedProductId(null);
      resetScroll();
    },
    [sortBy, resetScroll],
  );

  const existingQtyOf = useCallback(
    (productId) => {
      if (!existingQuantities) return 0;
      if (existingQuantities instanceof Map) return existingQuantities.get(productId) ?? 0;
      return existingQuantities[productId] ?? 0;
    },
    [existingQuantities],
  );

  const triggerFlash = useCallback((message) => {
    setAddedFlash(message);
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => setAddedFlash(null), 2200);
  }, []);

  const handleQuickAddRow = useCallback(
    (product, explicitQty = null, advanceToIndex = null) => {
      if (!onQuickAdd) return false;
      const raw = explicitQty ?? draftQty[product.id] ?? "1";
      const ok = onQuickAdd(product, raw);
      if (ok === false) return false;
      setSessionCount((c) => c + 1);
      setDraftQty((prev) => {
        if (!(product.id in prev)) return prev;
        const next = { ...prev };
        delete next[product.id];
        return next;
      });
      if (mode === "sale") {
        onClose();
        return true;
      }
      triggerFlash(`+${raw} · ${product.name}`);
      if (advanceToIndex !== null && advanceToIndex < filtered.length) {
        const nextProduct = filtered[advanceToIndex];
        setHighlight(advanceToIndex);
        setSelectedProductId(nextProduct?.id ?? null);
        scrollToIndex(advanceToIndex);
        if (mode === "purchase" && isDesktop) {
          window.requestAnimationFrame(() => {
            const input = scrollRef.current?.querySelector(
              `input[data-catalog-qty="${nextProduct.id}"]`,
            );
            if (input) {
              input.focus();
              input.select();
            }
          });
        }
      }
      return true;
    },
    [onQuickAdd, draftQty, mode, onClose, triggerFlash, filtered, scrollToIndex, isDesktop],
  );

  const focusRowQty = useCallback(
    (index) => {
      const target = filtered[index];
      if (!target) return;
      setHighlight(index);
      setSelectedProductId(target.id);
      scrollToIndex(index);
      window.requestAnimationFrame(() => {
        const input = scrollRef.current?.querySelector(
          `input[data-catalog-qty="${target.id}"]`,
        );
        if (input) {
          input.focus();
          input.select();
        }
      });
    },
    [filtered, scrollToIndex],
  );

  const handleAcceptRow = useCallback(
    (product, index) => {
      if (!product) return;
      if (mode === "purchase") {
        if (onQuickAdd && isDesktop) focusRowQty(index);
        else if (onSelect) {
          onSelect(product);
          onClose();
        }
        return;
      }
      if (mode === "sale") {
        if (product.stock <= 0) return;
        handleQuickAddRow(product, "1", null);
        return;
      }
      if (onInspect) {
        onInspect(product);
        onClose();
      }
    },
    [mode, onQuickAdd, isDesktop, focusRowQty, onSelect, onClose, handleQuickAddRow, onInspect],
  );

  const moveHighlight = useCallback(
    (nextIndex) => {
      if (!filtered.length) return;
      const clamped = Math.max(0, Math.min(nextIndex, filtered.length - 1));
      keyboardNavRef.current = true;
      setHighlight(clamped);
      setSelectedProductId(filtered[clamped]?.id ?? null);
      scrollToIndex(clamped);
    },
    [filtered, scrollToIndex],
  );

  const handleDialogKeyDown = (e) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
    const target = e.target;
    if (target instanceof HTMLElement && target.hasAttribute("data-catalog-qty")) return;
    if (typeof document !== "undefined" && document.querySelector("[data-radix-popper-content-wrapper]")) return;
    if (target instanceof HTMLElement && target.getAttribute("role") === "combobox") return;

    const isSearchInput = target === searchRef.current;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveHighlight(activeHighlight + 1);
      if (!isSearchInput && target !== scrollRef.current) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveHighlight(activeHighlight - 1);
      if (!isSearchInput && target !== scrollRef.current) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    } else if (e.key === "PageDown") {
      e.preventDefault();
      const step = Math.max(5, Math.floor(viewportHeight / rowHeight) - 1);
      moveHighlight(activeHighlight + step);
      if (!isSearchInput && target !== scrollRef.current) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    } else if (e.key === "PageUp") {
      e.preventDefault();
      const step = Math.max(5, Math.floor(viewportHeight / rowHeight) - 1);
      moveHighlight(activeHighlight - step);
      if (!isSearchInput && target !== scrollRef.current) {
        scrollRef.current?.focus({ preventScroll: true });
      }
    } else if (e.key === "Home" && !isSearchInput) {
      e.preventDefault();
      moveHighlight(0);
    } else if (e.key === "End" && !isSearchInput) {
      e.preventDefault();
      moveHighlight(filtered.length - 1);
    } else if (e.key === "Enter" && !isSearchInput && (target === scrollRef.current || target === e.currentTarget)) {
      if (!filtered.length) return;
      e.preventDefault();
      const idx = Math.min(activeHighlight, filtered.length - 1);
      handleAcceptRow(filtered[idx], idx);
    }
  };

  const handleSearchKeyDown = (e) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      // Manejado a nivel del diálogo (handleDialogKeyDown) para que funcione desde cualquier elemento.
      return;
    }
    if (e.key === "Enter") {
      const fastScan = keyboardScanRef.current.push(e);
      if (mode === "sale" && fastScan !== null) {
        e.preventDefault();
        const raw = e.currentTarget.value.trim();
        if (!raw) return;
        try {
          const found = productForBarcode(products, raw);
          if (found && found.stock > 0) {
            handleQuickAddRow(found, "1", null);
          } else if (found) {
            triggerFlash(`Sin existencias: ${found.name}`);
          }
        } catch (err) {
          triggerFlash(err?.message || `Código no encontrado: ${raw}`);
        }
        return;
      }
      const activeList =
        query === deferredQuery
          ? filtered
          : filterAndSortCatalog(products, {
              query,
              scope,
              stockFilter,
              sortBy,
              sortDir,
            });
      if (!activeList.length) return;
      e.preventDefault();
      const idx = query === deferredQuery ? Math.min(activeHighlight, activeList.length - 1) : 0;
      handleAcceptRow(activeList[idx], idx);
    } else {
      keyboardScanRef.current.push(e);
    }
  };

  const title =
    mode === "purchase"
      ? "Catálogo · Compras"
      : mode === "sale"
        ? "Catálogo de artículos"
        : "Catálogo completo";

  const srDescription =
    mode === "purchase"
      ? "Filtra artículos por referencia, código o nombre, ordena por existencia y agrégalos a la compra."
      : mode === "sale"
        ? "Explora todo el catálogo y agrega artículos a la venta."
        : "Explora todo el catálogo de artículos.";

  const totalExistingItems = useMemo(() => {
    if (!existingQuantities) return 0;
    if (existingQuantities instanceof Map) return existingQuantities.size;
    return Object.keys(existingQuantities).length;
  }, [existingQuantities]);

  const canShowCosts = Boolean(showCosts);
  const gridClass =
    mode === "browse"
      ? canShowCosts
        ? "catalog-grid catalog-grid-browse-costs"
        : "catalog-grid catalog-grid-browse"
      : mode === "sale"
        ? canShowCosts
          ? "catalog-grid catalog-grid-sales-costs"
          : "catalog-grid catalog-grid-sales"
        : canShowCosts
          ? "catalog-grid catalog-grid-costs"
          : "catalog-grid catalog-grid-sales";

  const clearCatalogFilters = useCallback(() => {
    setQuery("");
    setScope("all");
    setStockFilter("all");
    setHighlight(0);
    setSelectedProductId(null);
    resetScroll();
    writeCatalogMemory(mode, {
      query: "",
      scope: "all",
      stockFilter: "all",
      sortBy,
      sortDir,
      selectedProductId: null,
      scrollTop: 0,
    });
    if (!isTouchMobile()) searchRef.current?.focus({ preventScroll: true });
  }, [mode, sortBy, sortDir, resetScroll]);

  const hasActiveFilters = Boolean(query || scope !== "all" || stockFilter !== "all");

  return (
    <DialogContent
      instant
      className="catalog-browser-dialog gap-0 overflow-hidden p-0"
      onKeyDown={handleDialogKeyDown}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        if (!isTouchMobile()) {
          if (initialSession.restored && initialSession.scrollTop > 0) {
            scrollRef.current?.focus({ preventScroll: true });
          } else {
            searchRef.current?.focus({ preventScroll: true });
            if (initialSession.openedWithNewQuery) {
              searchRef.current?.select();
            }
          }
        }
      }}
    >
      {/* Header */}
      <div className="catalog-browser-header">
        <div className="flex items-center justify-between gap-3 pr-8">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DialogTitle className="text-[15px] font-semibold tracking-tight text-foreground">
              {title}
            </DialogTitle>
            <DialogDescription className="sr-only">{srDescription}</DialogDescription>
            <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
              {filtered.length === products.length
                ? `${formatNumber(products.length)} artículos`
                : `${formatNumber(filtered.length)} de ${formatNumber(products.length)}`}
            </span>
            {mode === "purchase" && supplierName && (
              <span className="max-w-[200px] truncate text-xs text-muted-foreground">
                {`· ${supplierName}`}
              </span>
            )}
            {mode === "purchase" && totalExistingItems > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                <Check className="h-3 w-3" />
                {`${totalExistingItems} en compra`}
              </span>
            )}
            {mode === "sale" && totalExistingItems > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium tabular-nums text-emerald-700 dark:text-emerald-300">
                <Check className="h-3 w-3" />
                {`${totalExistingItems} en carrito`}
              </span>
            )}
          </div>
        </div>

        {/* Minimal single-row toolbar */}
        <div className="catalog-browser-toolbar">
          <div className="catalog-browser-search">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              aria-label="Filtrar artículos del catálogo completo"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setHighlight(0);
                setSelectedProductId(null);
                resetScroll();
              }}
              onKeyDown={handleSearchKeyDown}
              placeholder={
                scope === "reference"
                  ? "Buscar solo en Referencia (ej. CTR1, ZR1, PERCOLI)…"
                  : "Buscar código, referencia o descripción…"
              }
              className={cn("catalog-search-input h-10 rounded-xl pl-9 text-sm shadow-none", query && "pr-9")}
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar filtro del catálogo"
                onClick={() => {
                  setQuery("");
                  setHighlight(0);
                  setSelectedProductId(null);
                  resetScroll();
                  searchRef.current?.focus({ preventScroll: true });
                }}
                className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="catalog-browser-chips">
            <div className="catalog-segmented" role="group" aria-label="Buscar en campo">
              {SCOPE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={scope === opt.key}
                  onClick={() => {
                    setScope(opt.key);
                    setHighlight(0);
                    setSelectedProductId(null);
                    resetScroll();
                    if (!isTouchMobile()) searchRef.current?.focus({ preventScroll: true });
                  }}
                  className={cn(
                    "catalog-segmented-btn",
                    scope === opt.key && "catalog-segmented-btn-active",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <Select
              value={stockFilter}
              onOpenChange={(isOpen) => {
                if (!isOpen && !isTouchMobile()) {
                  window.setTimeout(() => scrollRef.current?.focus({ preventScroll: true }), 20);
                }
              }}
              onValueChange={(val) => {
                setStockFilter(val);
                setHighlight(0);
                setSelectedProductId(null);
                resetScroll();
              }}
            >
              <SelectTrigger
                aria-label="Filtrar existencias"
                className="h-10 rounded-xl bg-background text-xs"
                style={{ width: 152 }}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {STOCK_OPTIONS.map((opt) => (
                  <SelectItem key={opt.key} value={opt.key}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={SORT_OPTIONS.some((opt) => opt.value === `${sortBy}:${sortDir}`) ? `${sortBy}:${sortDir}` : "custom"}
              onOpenChange={(isOpen) => {
                if (!isOpen && !isTouchMobile()) {
                  window.setTimeout(() => scrollRef.current?.focus({ preventScroll: true }), 20);
                }
              }}
              onValueChange={(val) => {
                if (val === "custom") return;
                const [col, dir] = val.split(":");
                setSortBy(col);
                setSortDir(dir);
                setHighlight(0);
                setSelectedProductId(null);
                resetScroll();
              }}
            >
              <SelectTrigger
                aria-label="Ordenar catálogo"
                className="h-10 rounded-xl bg-background text-xs"
                style={{ minWidth: 152 }}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORT_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
                {!SORT_OPTIONS.some((opt) => opt.value === `${sortBy}:${sortDir}`) && (
                  <SelectItem value="custom">
                    {`Ordenado por columna (${sortDir === "asc" ? "A–Z" : "Z–A"})`}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>

            {hasActiveFilters && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={clearCatalogFilters}
                className="h-10 rounded-xl bg-background px-2.5 text-xs font-medium"
                aria-label="Limpiar filtros del catálogo"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{"Limpiar"}</span>
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="catalog-browser-body">
        {isDesktop && (
          <div className={cn(gridClass, "catalog-grid-header")}>
            <SortHeaderButton column="code" label="Código" fullLabel="Código" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "code"} onSort={toggleSort} />
            <SortHeaderButton column="reference" label="Ref." fullLabel="Referencia" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "reference"} onSort={toggleSort} />
            <SortHeaderButton column="name" label="Descripción" fullLabel="Descripción" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "name"} onSort={toggleSort} />
            <SortHeaderButton column="stock" label="Exist." fullLabel="Existencia" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "stock"} onSort={toggleSort} align="right" />
            <SortHeaderButton column="minStock" label="Mín." fullLabel="Mínimo" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "minStock"} onSort={toggleSort} align="right" />
            {canShowCosts && (
              <SortHeaderButton column="p3" label="P/Lista" fullLabel="P/Lista" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "p3"} onSort={toggleSort} align="right" />
            )}
            {canShowCosts && (
              <SortHeaderButton column="cost" label="Costo" fullLabel="Costo" activeSort={sortBy} sortDir={sortDir} flashing={sortFlashCol === "cost"} onSort={toggleSort} align="right" />
            )}
            <SortHeaderButton
              column="p2"
              label="P/Mayor"
              fullLabel="P/Mayor"
              activeSort={sortBy}
              sortDir={sortDir}
              flashing={sortFlashCol === "p2"}
              onSort={toggleSort}
              align="right"
              className={mode === "sale" && priceLevel === "p2" ? "text-primary" : ""}
            />
            <SortHeaderButton
              column="p1"
              label="Detalle"
              fullLabel="Detalle"
              activeSort={sortBy}
              sortDir={sortDir}
              flashing={sortFlashCol === "p1"}
              onSort={toggleSort}
              align="right"
              className={mode === "sale" && priceLevel === "p1" ? "text-primary" : ""}
            />
            <div className="text-right text-[11px] font-medium text-muted-foreground">
              {mode === "purchase" ? "Pedir" : mode === "sale" ? "Acción" : "Ir a"}
            </div>
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
            <PackageSearch className="h-8 w-8 text-muted-foreground/70" />
            <p className="mt-3 text-sm font-semibold text-foreground">{"Sin coincidencias"}</p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              {scope === "reference"
                ? "Ningún artículo coincide en Referencia. Prueba cambiando a «Todo»."
                : "Prueba con otro código, referencia o limpia los filtros."}
            </p>
            {(query || scope !== "all" || stockFilter !== "all") && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-4 rounded-xl"
                onClick={clearCatalogFilters}
              >
                {"Ver todo el catálogo"}
              </Button>
            )}
          </div>
        ) : (
          <div
            ref={scrollContainerRef}
            tabIndex={-1}
            className="catalog-browser-scroll outline-none"
            role="listbox"
            aria-label="Lista completa de artículos"
            onScroll={handleScroll}
            onMouseMove={() => { keyboardNavRef.current = false; }}
          >
            <div style={{ height: `${totalHeight}px`, position: "relative" }}>
              <div
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  transform: `translateY(${clampedStart * rowHeight}px)`,
                }}
              >
                {visibleRows.map((p, offset) => {
                  const index = clampedStart + offset;
                  const isActive = index === activeHighlight;
                  const inDocQty = existingQtyOf(p.id);
                  const rowQtyValue = draftQty[p.id] ?? "1";
                  const p1 = p.pricesExact?.p1 ?? p.prices.p1;
                  const p2 = p.pricesExact?.p2 ?? p.prices.p2;
                  const listVal = canShowCosts ? resolveListPrice(p) : null;

                  if (!isDesktop) {
                    return (
                      <div key={p.id} style={{ height: `${MOBILE_CARD_HEIGHT}px` }} className="px-3 py-1.5">
                        <div
                          role="option"
                          aria-selected={isActive}
                          onClick={() => {
                            setHighlight(index);
                            setSelectedProductId(p.id);
                          }}
                          className={cn(
                            "flex h-full flex-col justify-between overflow-hidden rounded-2xl border bg-card p-3",
                            isActive ? "border-primary bg-accent/60" : "border-border",
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-foreground">{p.name}</p>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                <span className="font-mono">{p.code}</span>
                                {p.reference && (
                                  <span className="max-w-[170px] truncate font-mono text-[11px]">
                                    {`· ${p.reference}`}
                                  </span>
                                )}
                                {inDocQty > 0 && (
                                  <span
                                    aria-label={mode === "purchase" ? `En compra: ${inDocQty}` : `En carrito: ${inDocQty}`}
                                    className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300"
                                  >
                                    <Check className="h-3 w-3" />
                                    {inDocQty}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <span className="text-[11px] text-muted-foreground tabular-nums">
                                {`Mín. ${formatNumber(p.minStock ?? 0)}`}
                              </span>
                              <span className={cn("catalog-stock-pill", stockPillStyle(p))}>
                                {formatNumber(p.stock)}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
                              {canShowCosts && (
                                <span className="text-muted-foreground">
                                  {"P/Lista "}
                                  <strong className="font-medium text-foreground">
                                    {listVal == null ? "—" : formatUnitMoney(listVal)}
                                  </strong>
                                </span>
                              )}
                              {canShowCosts && (
                                <span className="text-muted-foreground">
                                  {"Costo "}
                                  <strong className="font-medium text-foreground">{formatUnitMoney(p.costExact ?? p.cost)}</strong>
                                </span>
                              )}
                              <span className="text-muted-foreground">
                                {"P/Mayor "}
                                <strong className="font-medium text-foreground">{formatUnitMoney(p2)}</strong>
                              </span>
                              <span className="text-muted-foreground">
                                {"Detalle "}
                                <strong className="font-medium text-foreground">{formatUnitMoney(p1)}</strong>
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {mode === "purchase" && (
                                <>
                                  <Input
                                    type="number"
                                    inputMode="decimal"
                                    min="0.01"
                                    step="any"
                                    aria-label={`Cantidad a pedir de ${p.name}`}
                                    value={rowQtyValue}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => setDraftQty((prev) => ({ ...prev, [p.id]: e.target.value }))}
                                    className="h-10 w-16 rounded-xl px-2 text-center text-sm tabular-nums"
                                  />
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="h-10 rounded-xl px-3 text-xs"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleQuickAddRow(p);
                                    }}
                                  >
                                    <Plus className="h-3.5 w-3.5" />
                                    {"Pedir"}
                                  </Button>
                                </>
                              )}
                              {mode === "sale" && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant={p.stock <= 0 ? "outline" : "default"}
                                  disabled={p.stock <= 0}
                                  className="h-10 rounded-xl px-3 text-xs"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleQuickAddRow(p, "1");
                                  }}
                                >
                                  {p.stock > 0 && <Plus className="h-3.5 w-3.5" />}
                                  {p.stock <= 0 ? "Agotado" : "Agregar"}
                                </Button>
                              )}
                              {mode === "browse" && (
                                <>
                                  {onInspect && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="h-10 rounded-xl px-3 text-xs"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onInspect(p);
                                        onClose();
                                      }}
                                    >
                                      {"Ver"}
                                    </Button>
                                  )}
                                  {onGoPurchase && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      className="h-10 rounded-xl px-3 text-xs"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onGoPurchase(p);
                                        onClose();
                                      }}
                                    >
                                      {"Comprar"}
                                    </Button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={p.id}
                      role="option"
                      aria-selected={isActive}
                      style={{ height: `${DESKTOP_ROW_HEIGHT}px` }}
                      onClick={() => {
                        setHighlight(index);
                        setSelectedProductId(p.id);
                        if (!isTouchMobile()) scrollRef.current?.focus({ preventScroll: true });
                      }}
                      onDoubleClick={() => {
                        if (mode === "purchase" && onSelect) {
                          onSelect(p);
                          onClose();
                        } else if (mode === "sale" && p.stock > 0) {
                          handleQuickAddRow(p, "1");
                        } else if (mode === "browse" && onInspect) {
                          onInspect(p);
                          onClose();
                        }
                      }}
                      className={cn(
                        gridClass,
                        "catalog-grid-row",
                        isActive && "catalog-grid-row-active",
                      )}
                    >
                      <div className="catalog-code-cell whitespace-nowrap font-mono text-xs text-muted-foreground" title={p.code}>
                        {p.code}
                      </div>
                      <div className="catalog-ref-cell whitespace-nowrap font-mono text-xs text-muted-foreground" title={p.reference || ""}>
                        {p.reference || <span className="opacity-35">{"—"}</span>}
                      </div>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-[13.5px] font-medium text-foreground" title={p.name}>
                          {p.name}
                        </span>
                        {inDocQty > 0 && (
                          <span
                            title={mode === "purchase" ? `En esta compra: ${inDocQty}` : `En carrito: ${inDocQty}`}
                            aria-label={mode === "purchase" ? `En compra: ${inDocQty}` : `En carrito: ${inDocQty}`}
                            className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-emerald-700 dark:text-emerald-300"
                          >
                            <Check className="h-3 w-3" />
                            {inDocQty}
                          </span>
                        )}
                      </div>
                      <div className="flex justify-end">
                        <span
                          className={cn("catalog-stock-pill", stockPillStyle(p))}
                          title={`Existencia: ${formatNumber(p.stock)} · Mínimo: ${formatNumber(p.minStock ?? 0)}`}
                        >
                          {formatNumber(p.stock)}
                        </span>
                      </div>
                      <div className="truncate text-right text-xs text-muted-foreground tabular-nums" title={`Mínimo: ${formatNumber(p.minStock ?? 0)}`}>
                        {formatNumber(p.minStock ?? 0)}
                      </div>
                      {canShowCosts && (
                        <div className="truncate text-right text-xs">
                          {listVal == null ? (
                            <span className="text-muted-foreground opacity-50">{"—"}</span>
                          ) : (
                            <PriceText value={listVal} />
                          )}
                        </div>
                      )}
                      {canShowCosts && (
                        <div className="truncate text-right text-xs">
                          <PriceText value={p.costExact ?? p.cost} />
                        </div>
                      )}
                      <div className="truncate text-right text-xs">
                        <PriceText value={p2} active={mode === "sale" && priceLevel === "p2"} />
                      </div>
                      <div className="truncate text-right text-xs">
                        <PriceText value={p1} emphasis active={mode === "sale" && priceLevel === "p1"} />
                      </div>
                      <div className="flex items-center justify-end gap-1.5">
                        {mode === "purchase" && (
                          <div className="catalog-order-capsule">
                            <input
                              type="number"
                              inputMode="decimal"
                              min="0.01"
                              step="any"
                              data-catalog-qty={p.id}
                              aria-label={`Cantidad a pedir para ${p.code}`}
                              value={rowQtyValue}
                              onClick={(e) => e.stopPropagation()}
                              onFocus={(e) => {
                                setHighlight(index);
                                setSelectedProductId(p.id);
                                e.currentTarget.select();
                              }}
                              onChange={(e) =>
                                setDraftQty((prev) => ({
                                  ...prev,
                                  [p.id]: e.target.value,
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  handleQuickAddRow(p, e.currentTarget.value, index + 1);
                                } else if (e.key === "ArrowDown") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (index + 1 < filtered.length) focusRowQty(index + 1);
                                } else if (e.key === "ArrowUp") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (index - 1 >= 0) focusRowQty(index - 1);
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  searchRef.current?.focus();
                                  searchRef.current?.select();
                                }
                              }}
                              className="catalog-capsule-input"
                            />
                            <button
                              type="button"
                              title="Agregar a la factura de compra"
                              aria-label={`Pedir ${p.code}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleQuickAddRow(p);
                              }}
                              className="catalog-capsule-btn"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                        {mode === "sale" && (
                          p.stock <= 0 ? (
                            <span className="pr-1 text-xs text-muted-foreground/60">
                              {"Agotado"}
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleQuickAddRow(p, "1");
                              }}
                              className="catalog-sale-add-btn"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              <span>{"Agregar"}</span>
                            </button>
                          )
                        )}
                        {mode === "browse" && (
                          <>
                            {onGoSale && (
                              <button
                                type="button"
                                title="Vender este artículo"
                                aria-label={`Vender ${p.code}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onGoSale(p);
                                  onClose();
                                }}
                                className="catalog-row-action-ghost"
                              >
                                <ShoppingCart className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {onGoPurchase && (
                              <button
                                type="button"
                                title="Comprar este artículo"
                                aria-label={`Comprar ${p.code}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onGoPurchase(p);
                                  onClose();
                                }}
                                className="catalog-row-action-ghost"
                              >
                                <Truck className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {onInspect && (
                              <button
                                type="button"
                                title="Ver en Inventario"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onInspect(p);
                                  onClose();
                                }}
                                className="catalog-sale-add-btn"
                              >
                                <span>{"Ver"}</span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Vista previa completa de la pieza seleccionada */}
      {isDesktop && filtered[activeHighlight] && (
        <div
          data-catalog-hover-desc="true"
          className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-t border-border bg-muted/40 px-4 py-1.5 text-xs"
        >
          <p className="min-w-0 flex-1 font-medium text-foreground">
            {filtered[activeHighlight].name}
          </p>
          <p className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
            {filtered[activeHighlight].code}
            {filtered[activeHighlight].reference ? ` · Ref. ${filtered[activeHighlight].reference}` : ""}
            {` · Mín. ${formatNumber(filtered[activeHighlight].minStock ?? 0)}`}
            {filtered[activeHighlight].brand ? ` · ${filtered[activeHighlight].brand}` : ""}
            {` · Fila ${formatNumber(activeHighlight + 1)} de ${formatNumber(filtered.length)}`}
          </p>
        </div>
      )}

      {/* Footer */}
      <div className="catalog-browser-footer">
        <div className="flex min-w-0 items-center text-xs text-muted-foreground">
          {addedFlash ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{addedFlash}</span>
            </span>
          ) : (
            <span className="catalog-footer-hints">
              <span>{"↑↓ Mover"}</span>
              <span>
                {mode === "purchase"
                  ? "Enter Pedir · Doble clic Editar en fila"
                  : mode === "sale"
                    ? "Enter Agregar"
                    : "Enter Ver en inventario"}
              </span>
              <span>{"Esc Cerrar"}</span>
            </span>
          )}
        </div>
        <Button
          type="button"
          variant={mode === "purchase" && (sessionCount > 0 || totalExistingItems > 0) ? "default" : "outline"}
          className="h-9 rounded-full px-4 text-xs"
          onClick={onClose}
        >
          {mode === "purchase" && (sessionCount > 0 || totalExistingItems > 0)
            ? sessionCount > 0
              ? `Listo (${sessionCount} añad.)`
              : `Listo (${totalExistingItems})`
            : "Cerrar"}
        </Button>
      </div>
    </DialogContent>
  );
}

export const CatalogBrowserDialog = memo(function CatalogBrowserDialog({
  open,
  onOpenChange,
  ...props
}) {
  const handleClose = useCallback(() => onOpenChange?.(false), [onOpenChange]);
  if (!open) return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <CatalogBrowserBody onClose={handleClose} {...props} />
    </Dialog>
  );
});
