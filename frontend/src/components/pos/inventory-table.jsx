// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { ArrowDown, ArrowUp, Barcode, Clock, Copy, History, MoreHorizontal, PackageSearch, Pencil, RotateCcw, Search, SlidersHorizontal, Trash2, X } from "lucide-react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { Input } from "../ui/input.jsx";
import { Select } from "../ui/select.jsx";
import { SelectTrigger } from "../ui/select.jsx";
import { SelectValue } from "../ui/select.jsx";
import { SelectContent } from "../ui/select.jsx";
import { SelectItem } from "../ui/select.jsx";
import { cn } from "../../lib/utils.js";
import { formatAlertTime, formatBusinessDateTime } from "../../lib/dates.js";
import { formatNumber, formatUnitMoney, formatWholeMoney } from "../../lib/format.js";
import { Button } from "../ui/button.jsx";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { filterAndSortCatalog } from "../../data/product-search.js";
import { formatRestockOrderText } from "../../data/smart-notifications.js";
import { readRememberedListPrice } from "../../data/purchase-list-price-cache.js";
import { useIsDesktop } from "../../lib/use-media-query.js";

const locationCollator = new Intl.Collator("es", { sensitivity: "base" });
const OWNER_ONLY_SORT_PREFIXES = new Set(["cost", "margin", "p3"]);

async function copyListToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback below */
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
const DESKTOP_ROW_HEIGHT = 32;
const VIRTUAL_OVERSCAN = 10;
const MOBILE_BATCH_SIZE = 40;
const INVENTORY_MEMORY_KEY = "felix-inventory-view:v1";
let inventoryMemoryCache = null;

function readInventoryMemory() {
  if (inventoryMemoryCache) return inventoryMemoryCache;
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(INVENTORY_MEMORY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      inventoryMemoryCache = parsed;
      return parsed;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

function writeInventoryMemory(state) {
  const next = {
    query: typeof state.query === "string" ? state.query : "",
    scope: typeof state.scope === "string" ? state.scope : "all",
    category: typeof state.category === "string" ? state.category : "",
    location: typeof state.location === "string" ? state.location : "",
    sortBy: typeof state.sortBy === "string" ? state.sortBy : "name",
    sortDir: state.sortDir === "desc" ? "desc" : "asc",
    selectedProductId: state.selectedProductId ?? null,
    scrollTop: Number.isFinite(state.scrollTop) ? Math.max(0, state.scrollTop) : 0,
  };
  inventoryMemoryCache = next;
  if (typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(INVENTORY_MEMORY_KEY, JSON.stringify(next));
    } catch {
      /* ignore storage errors */
    }
  }
}
const INV_SCOPE_OPTIONS = [
  { key: "all", label: "Todo" },
  { key: "reference", label: "Solo ref." },
  { key: "code", label: "Código" },
  { key: "name", label: "Nombre" },
];
const INV_SORT_OPTIONS = [
  { value: "default:asc", label: "Orden original" },
  { value: "stock:asc", label: "Existencia: 0 → +" },
  { value: "stock:desc", label: "Existencia: + → 0" },
  { value: "reference:asc", label: "Referencia (A–Z)" },
  { value: "reference:desc", label: "Referencia (Z–A)" },
  { value: "code:asc", label: "Código (A–Z)" },
  { value: "code:desc", label: "Código (Z–A)" },
  { value: "name:asc", label: "Nombre (A–Z)" },
  { value: "name:desc", label: "Nombre (Z–A)" },
  { value: "p3:asc", label: "P/Lista: menor" },
  { value: "p3:desc", label: "P/Lista: mayor" },
  { value: "cost:asc", label: "Costo: menor" },
  { value: "cost:desc", label: "Costo: mayor" },
  { value: "p2:asc", label: "P/Mayor: menor" },
  { value: "p2:desc", label: "P/Mayor: mayor" },
  { value: "p1:asc", label: "Detalle: menor" },
  { value: "p1:desc", label: "Detalle: mayor" },
  { value: "margin:asc", label: "Margen: menor" },
  { value: "margin:desc", label: "Margen: mayor" },
];
const STOCK_FILTERS = [
  ["all", "Todos"],
  ["ok", "OK"],
  ["low", "Bajo"],
  ["out", "Agotado"],
];
function needsRestock(p) {
  return p.notifyMinStock !== false && (p.stock <= 0 || (p.stock > 0 && p.stock <= p.minStock));
}
function stockState(p) {
  if (p.stock <= 0) return "out";
  if (needsRestock(p)) return "low";
  return "ok";
}
function resolveInventoryListPrice(p) {
  if (!p) return null;
  const remembered = readRememberedListPrice(p.databaseId, p);
  const rememberedValue = remembered?.unitList ?? remembered?.exactUnitList ?? null;
  if (rememberedValue !== null && rememberedValue !== undefined && rememberedValue !== "") {
    const rememberedNumber = Number(rememberedValue);
    if (Number.isFinite(rememberedNumber) && rememberedNumber > 0) return rememberedValue;
  }
  const fallback = p.pricesExact?.p3 ?? p.prices?.p3;
  const fallbackNumber = Number(fallback);
  return Number.isFinite(fallbackNumber) && fallbackNumber > 0 ? fallback : null;
}
var STATE_UI = {
  ok: {
    label: "Disponible",
    dot: "bg-emerald-500",
    text: "text-emerald-700 dark:text-emerald-400",
    bg: "bg-emerald-500/10",
  },
  low: {
    label: "Bajo",
    dot: "bg-amber-500",
    text: "text-amber-700 dark:text-amber-400",
    bg: "bg-amber-500/10",
  },
  out: {
    label: "Agotado",
    dot: "bg-primary",
    text: "text-primary",
    bg: "bg-accent",
  },
};
const InventoryTable = memo(function InventoryTable({ products, categories, connected, showCosts = true, recentOut = null, onEdit, onAdjustStock, onPrintBarcode, onDelete, onHistory }) {
  const showActions = Boolean(onEdit || onAdjustStock || onPrintBarcode || onDelete || onHistory);
  const isDesktop = useIsDesktop();
  const [params, setParams] = useSearchParams();
  const { key } = useLocation();
  const inlineStockChangeRef = useRef(false);
  const selectedStock = params.get("existencia");
  const urlQuery = params.get("buscar") ?? "";
  const restock = selectedStock === "reposicion";
  const recentOutActive = selectedStock === "out-recientes";
  const stock = recentOutActive || restock || STOCK_FILTERS.some(([value]) => value === selectedStock) ? selectedStock : "all";
  const hasUrlParams = Boolean(selectedStock || urlQuery);

  const [initialState] = useState(() => {
    const saved = !hasUrlParams ? readInventoryMemory() : null;
    if (saved) {
      return {
        query: saved.query ?? "",
        scope: saved.scope ?? "all",
        category: saved.category ?? "",
        location: saved.location ?? "",
        sortBy: saved.sortBy ?? "name",
        sortDir: saved.sortDir ?? "asc",
        selectedProductId: saved.selectedProductId ?? null,
        scrollTop: Number.isFinite(saved.scrollTop) ? saved.scrollTop : 0,
        stock: "all",
        navKey: key,
        urlQuery,
      };
    }
    return {
      query: urlQuery,
      scope: "all",
      category: "",
      location: "",
      sortBy: recentOutActive ? "default" : "name",
      sortDir: "asc",
      selectedProductId: null,
      scrollTop: 0,
      stock,
      navKey: key,
      urlQuery,
    };
  });

  const [filters, setFilters] = useState(initialState);
  const { query, scope = "all", sortDir = "asc", selectedProductId = null } = filters;
  const rawSortBy = filters.sortBy || "name";
  const sortBy = rawSortBy === "category" || (!showCosts && OWNER_ONLY_SORT_PREFIXES.has(rawSortBy)) ? "name" : rawSortBy;
  const visibleSortOptions = useMemo(
    () => (showCosts ? INV_SORT_OPTIONS : INV_SORT_OPTIONS.filter((opt) => !OWNER_ONLY_SORT_PREFIXES.has(opt.value.split(":")[0]))),
    [showCosts],
  );
  const deferredQuery = useDeferredValue(query);
  const recentOutItems = useMemo(() => recentOut?.items ?? [], [recentOut]);
  const recentOutById = recentOut?.byId ?? null;
  const recentOutProducts = useMemo(() => recentOutItems.map((entry) => entry.product), [recentOutItems]);
  const locations = useMemo(() => {
    const used = new Set();
    for (const p of products) {
      const clean = typeof p.location === "string" ? p.location.trim() : "";
      if (clean) used.add(clean);
    }
    return [...used].sort((a, b) => locationCollator.compare(a, b));
  }, [products]);
  const category = categories.includes(filters.category) ? filters.category : "";
  const location = locations.includes(filters.location) ? filters.location : "";
  const customSortValue = useMemo(() => {
    if (sortBy !== "p3") return null;
    return (p) => {
      const raw = resolveInventoryListPrice(p);
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    };
  }, [sortBy]);
  const rows = useMemo(
    () =>
      filterAndSortCatalog(recentOutActive ? recentOutProducts : products, {
        query: deferredQuery,
        scope,
        stockFilter: recentOutActive ? "all" : restock ? "restock" : stock,
        category: "",
        location: "",
        sortBy,
        sortDir,
        customSortValue,
      }),
    [products, recentOutActive, recentOutProducts, deferredQuery, scope, stock, restock, sortBy, sortDir, customSortValue],
  );

  const scrollRef = useRef(null);
  const mobileSentinelRef = useRef(null);
  const startIndexRef = useRef(0);
  const scrollTopRef = useRef(initialState.scrollTop);
  const pendingScrollTopRef = useRef(initialState.scrollTop);
  const persistTimerRef = useRef(null);
  const sortFlashTimerRef = useRef(null);
  const actionMenuRef = useRef(null);
  const actionTriggerRef = useRef(null);
  const latestMemoryRef = useRef(null);

  const [startIndex, setStartIndex] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(540);
  const [mobileVisibleCount, setMobileVisibleCount] = useState(MOBILE_BATCH_SIZE);
  const [sortFlashCol, setSortFlashCol] = useState(null);
  const [actionMenu, setActionMenu] = useState(null);

  const selectedIndex = useMemo(() => {
    if (selectedProductId == null) return -1;
    return rows.findIndex((p) => p.id === selectedProductId);
  }, [rows, selectedProductId]);

  const activeMenuProduct = useMemo(() => {
    if (!actionMenu) return null;
    return rows.find((p) => p.id === actionMenu.productId) ?? null;
  }, [actionMenu, rows]);

  const closeActionMenu = useCallback((restoreFocus = false) => {
    setActionMenu(null);
    if (restoreFocus && actionTriggerRef.current) {
      actionTriggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  const toggleActionMenu = useCallback((product, triggerEl) => {
    setActionMenu((prev) => {
      if (prev && prev.productId === product.id) return null;
      actionTriggerRef.current = triggerEl;
      const rect = triggerEl.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      const openUp = spaceBelow < 216 && rect.top > spaceBelow;
      return {
        productId: product.id,
        top: openUp ? Math.max(8, rect.top - 4) : Math.min(window.innerHeight - 8, rect.bottom + 4),
        right: Math.max(8, window.innerWidth - rect.right),
        openUp,
      };
    });
  }, []);

  useEffect(() => {
    if (!actionMenu) return undefined;
    const onPointerDown = (e) => {
      const target = e.target;
      if (actionMenuRef.current?.contains(target)) return;
      if (actionTriggerRef.current?.contains(target)) return;
      setActionMenu(null);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeActionMenu(true);
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && actionMenuRef.current) {
        const items = [...actionMenuRef.current.querySelectorAll('[role="menuitem"]')];
        if (!items.length) return;
        e.preventDefault();
        const currentIdx = items.indexOf(document.activeElement);
        const nextIdx = e.key === "ArrowDown"
          ? (currentIdx + 1) % items.length
          : (currentIdx - 1 + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    const onDismiss = () => setActionMenu(null);
    const scroller = scrollRef.current;
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onDismiss);
    scroller?.addEventListener("scroll", onDismiss, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onDismiss);
      scroller?.removeEventListener("scroll", onDismiss);
    };
  }, [actionMenu, closeActionMenu]);

  useEffect(() => {
    if (actionMenu && !activeMenuProduct) setActionMenu(null);
  }, [actionMenu, activeMenuProduct]);

  useEffect(() => () => {
    if (sortFlashTimerRef.current) window.clearTimeout(sortFlashTimerRef.current);
  }, []);

  const toggleSort = (column) => {
    pendingScrollTopRef.current = 0;
    scrollTopRef.current = 0;
    startIndexRef.current = 0;
    setStartIndex(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setMobileVisibleCount(MOBILE_BATCH_SIZE);
    setFilters((prev) => ({
      ...prev,
      sortBy: column,
      sortDir: prev.sortBy === column ? (prev.sortDir === "asc" ? "desc" : "asc") : "asc",
    }));
    setSortFlashCol(column);
    if (sortFlashTimerRef.current) window.clearTimeout(sortFlashTimerRef.current);
    sortFlashTimerRef.current = window.setTimeout(() => {
      setSortFlashCol(null);
    }, 950);
  };
  const renderSortHeader = (column, label, fullLabel, alignClass = "") => {
    if (!connected) return <span title={fullLabel}>{label}</span>;
    const isActive = sortBy === column;
    const isFlashing = sortFlashCol === column;
    const dirText = isActive ? (sortDir === "asc" ? "ascendente" : "descendente") : "";
    const tooltip = isActive
      ? `${fullLabel} (orden ${dirText} · clic para invertir)`
      : `Ordenar por ${fullLabel}`;
    return (
      <button
        type="button"
        onClick={() => toggleSort(column)}
        title={tooltip}
        data-sort-col={column}
        data-sort-dir={isActive ? sortDir : "none"}
        data-sort-flashing={isFlashing ? "true" : "false"}
        className={cn(
          "inv-sort-btn",
          alignClass,
          isActive && "inv-sort-btn-active",
          isFlashing && "inv-sort-btn-flashing",
        )}
      >
        <span className="inv-sort-label">{label}</span>
        <span className="inv-sort-flash-icon" aria-hidden="true">
          {sortDir === "asc" ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
        </span>
      </button>
    );
  };

  useLayoutEffect(() => {
    if (filters.navKey === key && filters.stock === stock && filters.urlQuery === urlQuery) return;
    const wasInline = inlineStockChangeRef.current;
    inlineStockChangeRef.current = false;
    pendingScrollTopRef.current = 0;
    scrollTopRef.current = 0;
    startIndexRef.current = 0;
    setStartIndex(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    setMobileVisibleCount(MOBILE_BATCH_SIZE);
    if (urlQuery !== filters.urlQuery || !wasInline) {
      setFilters({
        query: urlQuery,
        scope: "all",
        category: "",
        location: "",
        sortBy: recentOutActive ? "default" : "name",
        sortDir: "asc",
        selectedProductId: null,
        stock,
        navKey: key,
        urlQuery,
      });
    } else {
      setFilters((prev) => ({
        ...prev,
        category,
        location,
        stock,
        navKey: key,
        urlQuery,
      }));
    }
  }, [key, stock, urlQuery, recentOutActive, category, location, filters.navKey, filters.stock, filters.urlQuery]);

  latestMemoryRef.current = {
    query,
    scope,
    category,
    location,
    sortBy,
    sortDir,
    selectedProductId,
    scrollTop: scrollTopRef.current,
  };

  useEffect(() => {
    if (hasUrlParams || stock !== "all") return;
    writeInventoryMemory({
      query,
      scope,
      category,
      location,
      sortBy,
      sortDir,
      selectedProductId,
      scrollTop: scrollTopRef.current,
    });
  }, [hasUrlParams, stock, query, scope, category, location, sortBy, sortDir, selectedProductId]);

  useEffect(() => () => {
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    if (latestMemoryRef.current && stock === "all") {
      writeInventoryMemory(latestMemoryRef.current);
    }
  }, [stock]);

  const hasRows = rows.length > 0;
  useEffect(() => {
    if (!isDesktop || !hasRows || !scrollRef.current || typeof ResizeObserver === "undefined") return undefined;
    const node = scrollRef.current;
    const observer = new ResizeObserver(() => {
      setViewportHeight(node.clientHeight || 540);
    });
    observer.observe(node);
    setViewportHeight(node.clientHeight || 540);
    return () => observer.disconnect();
  }, [isDesktop, hasRows]);

  useEffect(() => {
    if (isDesktop || !hasRows || mobileVisibleCount >= rows.length) return undefined;
    const sentinel = mobileSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMobileVisibleCount((count) => Math.min(rows.length, count + MOBILE_BATCH_SIZE));
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [isDesktop, hasRows, mobileVisibleCount, rows.length]);

  useEffect(() => {
    if (!isDesktop && selectedIndex >= mobileVisibleCount) {
      setMobileVisibleCount(Math.min(rows.length, selectedIndex + MOBILE_BATCH_SIZE));
    }
  }, [isDesktop, selectedIndex, mobileVisibleCount, rows.length]);

  const totalHeight = rows.length * DESKTOP_ROW_HEIGHT;
  const visibleCount = Math.ceil(viewportHeight / DESKTOP_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
  const clampedStart = Math.min(startIndex, Math.max(0, rows.length - 1));
  const endIndex = Math.min(rows.length, clampedStart + visibleCount);
  const topPad = clampedStart * DESKTOP_ROW_HEIGHT;
  const bottomPad = Math.max(0, (rows.length - endIndex) * DESKTOP_ROW_HEIGHT);
  const visibleRows = useMemo(
    () => rows.slice(clampedStart, endIndex),
    [rows, clampedStart, endIndex],
  );
  const mobileRows = useMemo(
    () => rows.slice(0, mobileVisibleCount),
    [rows, mobileVisibleCount],
  );

  useLayoutEffect(() => {
    if (!isDesktop || !hasRows) return undefined;
    const node = scrollRef.current;
    const target = pendingScrollTopRef.current;
    if (!node || !(target > 0)) return undefined;
    const applyScroll = () => {
      const maxScroll = Math.max(0, totalHeight - (node.clientHeight || viewportHeight));
      const clampedTop = Math.min(target, maxScroll);
      node.scrollTop = clampedTop;
      scrollTopRef.current = node.scrollTop;
      const nextStart = Math.max(0, Math.floor(node.scrollTop / DESKTOP_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
      startIndexRef.current = nextStart;
      setStartIndex(nextStart);
    };
    applyScroll();
    const raf = window.requestAnimationFrame(() => {
      applyScroll();
      pendingScrollTopRef.current = 0;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isDesktop, hasRows, totalHeight, viewportHeight]);

  const resetScroll = useCallback(() => {
    startIndexRef.current = 0;
    pendingScrollTopRef.current = 0;
    scrollTopRef.current = 0;
    setStartIndex(0);
    setMobileVisibleCount(MOBILE_BATCH_SIZE);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  const scheduleScrollPersist = useCallback(() => {
    if (stock !== "all") return;
    if (persistTimerRef.current) window.clearTimeout(persistTimerRef.current);
    persistTimerRef.current = window.setTimeout(() => {
      if (latestMemoryRef.current) {
        writeInventoryMemory(latestMemoryRef.current);
      }
    }, 120);
  }, [stock]);

  const handleScroll = useCallback(
    (e) => {
      const top = e.currentTarget.scrollTop;
      scrollTopRef.current = top;
      if (latestMemoryRef.current) latestMemoryRef.current.scrollTop = top;
      scheduleScrollPersist();
      const nextStart = Math.max(0, Math.floor(top / DESKTOP_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
      if (nextStart !== startIndexRef.current) {
        startIndexRef.current = nextStart;
        setStartIndex(nextStart);
      }
    },
    [scheduleScrollPersist],
  );

  const scrollToIndex = useCallback(
    (index) => {
      const container = scrollRef.current;
      if (!container || index < 0 || index >= rows.length) return;
      const top = index * DESKTOP_ROW_HEIGHT;
      const bottom = top + DESKTOP_ROW_HEIGHT;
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
        const nextStart = Math.max(0, Math.floor(targetTop / DESKTOP_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
        if (nextStart !== startIndexRef.current) {
          startIndexRef.current = nextStart;
          setStartIndex(nextStart);
        }
      }
    },
    [rows.length, scheduleScrollPersist],
  );

  const handleTableKeyDown = (e) => {
    if (!rows.length || e.ctrlKey || e.altKey || e.metaKey) return;
    const target = e.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
    const baseIndex = selectedIndex >= 0 ? selectedIndex : 0;
    const selectAt = (idx) => {
      const clamped = Math.max(0, Math.min(idx, rows.length - 1));
      const item = rows[clamped];
      if (!item) return;
      setFilters((prev) => ({ ...prev, selectedProductId: item.id }));
      scrollToIndex(clamped);
    };
    if (e.key === "ArrowDown") {
      e.preventDefault();
      selectAt(selectedIndex >= 0 ? baseIndex + 1 : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      selectAt(selectedIndex >= 0 ? baseIndex - 1 : 0);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      const step = Math.max(4, Math.floor(viewportHeight / DESKTOP_ROW_HEIGHT) - 1);
      selectAt(baseIndex + step);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      const step = Math.max(4, Math.floor(viewportHeight / DESKTOP_ROW_HEIGHT) - 1);
      selectAt(baseIndex - step);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectAt(0);
    } else if (e.key === "End") {
      e.preventDefault();
      selectAt(rows.length - 1);
    } else if (e.key === "Enter" && selectedIndex >= 0 && onEdit) {
      if (target === scrollRef.current || target.closest("tr[data-product-row]")) {
        e.preventDefault();
        onEdit(rows[selectedIndex]);
      }
    }
  };

  const setStock = (value) => {
    resetScroll();
    if (value === stock) return;
    inlineStockChangeRef.current = true;
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value === "all") next.delete("existencia");
        else next.set("existencia", value);
        return next;
      },
      { replace: true },
    );
  };

  const clearAllFilters = () => {
    resetScroll();
    setFilters((prev) => ({
      ...prev,
      query: "",
      scope: "all",
      category: "",
      location: "",
      selectedProductId: null,
    }));
    if (stock !== "all" || urlQuery) {
      inlineStockChangeRef.current = true;
      setParams({}, { replace: true });
    }
    writeInventoryMemory({
      query: "",
      scope: "all",
      category: "",
      location: "",
      sortBy,
      sortDir,
      selectedProductId: null,
      scrollTop: 0,
    });
  };
  const copyFilteredOrder = async () => {
    if (!rows.length) return;
    const title = recentOutActive
      ? "Agotados con ventas recientes"
      : stock === "out"
        ? "Artículos agotados"
        : stock === "low"
          ? "Artículos bajo mínimo"
          : restock
            ? "Artículos para reposición"
            : "Lista de inventario";
    const items = rows.map((p) => {
      const info = recentOutById?.get(p.id);
      const min = Number(p.minStock) || 0;
      const stk = Number(p.stock) || 0;
      return {
        code: p.code,
        reference: p.reference || "",
        label: p.name,
        stock: stk,
        sold30: info?.sold30 ?? null,
        orderQty: info?.recommendedOrderQty ?? Math.max(1, Math.ceil(Math.max(0, (min > 0 ? min * 2 : 1) - stk))),
        timestamp: info?.lastSoldIso ?? null,
      };
    });
    const ok = await copyListToClipboard(formatRestockOrderText({ title, items, now: new Date() }));
    if (ok) {
      toast.success("Lista copiada para pedido", {
        description: `${rows.length} ${rows.length === 1 ? "artículo listo" : "artículos listos"} para pegar en WhatsApp.`,
      });
    } else {
      toast.error("No se pudo copiar al portapapeles");
    }
  };
  const latestRecentOutIso = recentOutItems[0]?.lastSoldIso ?? null;
  const showShortageCopy = rows.length > 0 && (stock === "out" || stock === "low" || restock);
  const hasActiveFilter = Boolean(deferredQuery.trim() || stock !== "all" || scope !== "all");
  const colCount = 7 + (showCosts ? 3 : 0) + (showActions ? 1 : 0);
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="inv-toolbar">
        <div className="inv-toolbar-search">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Buscar por código, nombre o marca"
            data-shortcut-search="true"
            value={query}
            onChange={(e) => {
              resetScroll();
              setFilters((prev) => ({ ...prev, query: e.target.value, selectedProductId: null }));
            }}
            placeholder="Buscar por código, referencia, nombre o marca…"
            className="h-10 rounded-xl pl-9"
          />
        </div>
        <div className="inv-toolbar-controls">
          {connected && (
            <Select
              value={scope}
              onValueChange={(value) => {
                resetScroll();
                setFilters((prev) => ({ ...prev, scope: value, selectedProductId: null }));
              }}
            >
              <SelectTrigger aria-label="Buscar en campo" className="inv-toolbar-select h-10 rounded-xl">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {INV_SCOPE_OPTIONS.map((opt) => (
                  <SelectItem value={opt.key} key={opt.key}>
                    {`En: ${opt.label}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {connected && (
            <Select
              value={`${sortBy}:${sortDir}`}
              onValueChange={(value) => {
                const [col, dir] = value.split(":");
                resetScroll();
                setFilters((prev) => ({ ...prev, sortBy: col, sortDir: dir }));
              }}
            >
              <SelectTrigger aria-label="Ordenar inventario" className="inv-toolbar-select h-10 rounded-xl">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {visibleSortOptions.map((opt) => (
                  <SelectItem value={opt.value} key={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="inv-toolbar-stock mobile-touch-controls grid grid-cols-4 gap-1 rounded-xl bg-muted p-1">
            {STOCK_FILTERS.map(([value, label]) => (
              <button
                type="button"
                aria-pressed={stock === value}
                onClick={() => setStock(value)}
                className={cn(
                  "h-8 rounded-lg px-3 text-xs font-medium whitespace-nowrap transition-all focus-visible:ring-1 focus-visible:ring-ring",
                  stock === value
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={value}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {recentOutActive && (
        <div className="inv-alert-banner" data-testid="recent-out-banner">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground">
              {`Agotados con ventas recientes (${formatNumber(rows.length)})`}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span>{"Ordenados del más reciente al más antiguo."}</span>
              {latestRecentOutIso && (
                <span
                  className="inline-flex items-center gap-1 font-medium text-primary"
                  title={formatBusinessDateTime(latestRecentOutIso, "")}
                >
                  <Clock className="h-3 w-3" />
                  {`Último: ${formatAlertTime(latestRecentOutIso)}`}
                </span>
              )}
            </p>
          </div>
          <div className="inv-alert-banner-actions">
            {rows.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 rounded-lg bg-card px-2.5 text-xs"
                onClick={copyFilteredOrder}
              >
                <Copy className="h-3.5 w-3.5" />
                {"Copiar para pedido"}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 rounded-lg bg-card px-2.5 text-xs"
              onClick={() => setStock("out")}
            >
              {"Ver todos los agotados"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 rounded-lg px-2 text-xs text-muted-foreground"
              onClick={() => setStock("all")}
              aria-label="Quitar filtro de agotados recientes"
            >
              <X className="h-3.5 w-3.5" />
              {"Quitar"}
            </Button>
          </div>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="flex flex-col items-center border-t border-border px-6 py-14 text-center">
          <PackageSearch className="h-8 w-8 text-muted-foreground" />
          <p className="mt-3 text-sm font-semibold">{"Sin resultados"}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {"Ajusta la búsqueda o los filtros."}
          </p>
        </div>
      ) : !isDesktop ? (
          <div className="grid gap-3 border-t border-border p-4">
            {mobileRows.map((p) => {
              const state = stockState(p);
              const ui = STATE_UI[state];
              const isSelected = p.id === selectedProductId;
              const margin = p.prices.p1 > 0 ? ((p.prices.p1 - p.cost) / p.prices.p1) * 100 : null;
              const listVal = showCosts ? resolveInventoryListPrice(p) : null;
              const fill = p.minStock > 0 ? Math.max(3, Math.min(100, (Math.max(0, p.stock) / (p.minStock * 3)) * 100)) : 0;
              const recentInfo = recentOutById?.get(p.id) ?? null;
              const recentWhen = recentInfo?.lastSoldIso ? formatAlertTime(recentInfo.lastSoldIso) : "";
              const meta = [p.reference && `Ref. ${p.reference}`, p.brand].filter(Boolean).join(" · ");
              return (
                <article
                  key={p.id}
                  data-product-row={p.id}
                  onClick={() => setFilters((prev) => ({ ...prev, selectedProductId: p.id }))}
                  className={cn(
                    "space-y-3 rounded-2xl border bg-card p-4 transition-colors",
                    isSelected ? "border-primary bg-accent/40" : "border-border",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium leading-snug text-foreground">{p.name}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <span
                          className="font-mono"
                          style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                        >
                          {p.code}
                        </span>
                        {meta ? ` · ${meta}` : ""}
                      </p>
                      {recentOutActive && recentInfo && (
                        <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-primary tabular-nums">
                          <Clock className="h-3 w-3 shrink-0" />
                          <span>
                            {`${formatNumber(recentInfo.sold30)} vend. (30 d)${recentWhen ? ` · ${recentWhen}` : ""}`}
                          </span>
                        </p>
                      )}
                    </div>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                        ui.bg,
                        ui.text,
                      )}
                    >
                      <span className={cn("h-1.5 w-1.5 rounded-full", ui.dot)} />
                      {ui.label}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs tabular-nums">
                      <span className="font-semibold text-foreground">
                        {"Existencia: "}
                        {formatNumber(p.stock)}
                      </span>
                      <span className="text-muted-foreground">
                        {"mín. "}
                        {formatNumber(p.minStock)}
                      </span>
                    </div>
                    <div className="h-1 overflow-hidden rounded-full bg-muted">
                      <div className={cn("h-full rounded-full", ui.dot)} style={{ width: `${fill}%` }} />
                    </div>
                  </div>
                  <div className="space-y-2 rounded-xl bg-muted/50 p-2.5 text-xs tabular-nums">
                    <div className="grid grid-cols-2 gap-2">
                      {showCosts && (
                        <div className="min-w-0">
                          <p className="text-[11px] text-muted-foreground">{"P/Lista"}</p>
                          <p
                            className="truncate font-medium text-muted-foreground"
                            title={listVal == null ? undefined : formatUnitMoney(listVal)}
                          >
                            {listVal == null ? "—" : formatWholeMoney(listVal)}
                          </p>
                        </div>
                      )}
                      {showCosts && (
                        <div className="min-w-0">
                          <p className="text-[11px] text-muted-foreground">{"Costo"}</p>
                          <p
                            className="truncate font-medium text-muted-foreground"
                            title={formatUnitMoney(p.costExact ?? p.cost)}
                          >
                            {formatWholeMoney(p.costExact ?? p.cost)}
                          </p>
                        </div>
                      )}
                      <div className="min-w-0">
                        <p className="text-[11px] text-muted-foreground">{"P/Mayor"}</p>
                        <p
                          className="truncate font-medium text-foreground"
                          title={formatUnitMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                        >
                          {formatWholeMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                        </p>
                      </div>
                      <div className="min-w-0">
                        <p className="text-[11px] text-muted-foreground">{"Detalle"}</p>
                        <p
                          className="truncate font-semibold text-foreground"
                          title={formatUnitMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                        >
                          {formatWholeMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                        </p>
                      </div>
                    </div>
                    {showCosts && (
                      <div className="border-t border-border/60 pt-2 text-right">
                        <p className="text-[11px] text-muted-foreground">{"Margen"}</p>
                        <p
                          className="truncate font-medium text-muted-foreground"
                          title={margin === null ? undefined : `${margin.toFixed(1)}%`}
                        >
                          {margin === null ? "—" : `${Math.round(margin)}%`}
                        </p>
                      </div>
                    )}
                  </div>
                  {showActions && (
                    <div className="flex flex-wrap gap-2 pt-0.5">
                      {onPrintBarcode && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onPrintBarcode(p)}
                        >
                          <Barcode className="h-3.5 w-3.5" />
                          <span>{"Etiqueta"}</span>
                        </Button>
                      )}
                      {onHistory && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onHistory(p)}
                        >
                          <History className="h-3.5 w-3.5" />
                          <span>{"Historial"}</span>
                        </Button>
                      )}
                      {onAdjustStock && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onAdjustStock(p)}
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          <span>{"Ajustar"}</span>
                        </Button>
                      )}
                      {onEdit && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onEdit(p)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span>{"Editar"}</span>
                        </Button>
                      )}
                      {onDelete && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs hover:bg-accent hover:text-primary"
                          onClick={() => onDelete(p)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{"Eliminar"}</span>
                        </Button>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
            {mobileVisibleCount < rows.length && (
              <div ref={mobileSentinelRef} className="pt-1">
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 w-full rounded-xl bg-card text-xs font-medium"
                  onClick={() => setMobileVisibleCount((count) => Math.min(rows.length, count + MOBILE_BATCH_SIZE))}
                >
                  {`Mostrar más (${formatNumber(rows.length - mobileVisibleCount)} restantes)`}
                </Button>
              </div>
            )}
          </div>
      ) : (
          <>
          <div
            ref={scrollRef}
            tabIndex={-1}
            onScroll={handleScroll}
            onKeyDown={handleTableKeyDown}
            className="inv-virtual-scroll border-t border-border"
          >
            <table className="inv-desktop-table w-full text-sm">
            <thead className="inv-sticky-thead">
              <tr className="border-b border-border bg-muted/80 text-left text-xs text-muted-foreground">
                <th className="inv-col-code px-3 py-2 font-medium" aria-sort={sortBy === "code" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("code", "Código", "Código")}
                </th>
                <th className="inv-col-ref px-2 py-2 font-medium" aria-sort={sortBy === "reference" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("reference", "Ref.", "Referencia")}
                </th>
                <th className="inv-col-product px-3 py-2 font-medium" aria-sort={sortBy === "name" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("name", "Producto", "Producto")}
                </th>
                <th className="px-2 py-2 text-center font-medium" aria-sort={sortBy === "stock" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("stock", "Exist.", "Existencia", "mx-auto")}
                </th>
                <th className="px-2 py-2 text-center font-medium" aria-sort={sortBy === "minStock" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("minStock", "Mín.", "Mínimo", "mx-auto")}
                </th>
                {showCosts && (
                  <th className="px-3 py-2 text-right font-medium" aria-sort={sortBy === "p3" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                    {renderSortHeader("p3", "P/Lista", "P/Lista", "ml-auto")}
                  </th>
                )}
                {showCosts && (
                  <th className="px-3 py-2 text-right font-medium" aria-sort={sortBy === "cost" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                    {renderSortHeader("cost", "Costo", "Costo", "ml-auto")}
                  </th>
                )}
                <th className="px-3 py-2 text-right font-medium" aria-sort={sortBy === "p2" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("p2", "P/Mayor", "P/Mayor", "ml-auto")}
                </th>
                <th className="px-3 py-2 text-right font-medium" aria-sort={sortBy === "p1" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                  {renderSortHeader("p1", "Detalle", "Detalle", "ml-auto")}
                </th>
                {showCosts && (
                  <th className="px-3 py-2 text-right font-medium" aria-sort={sortBy === "margin" ? (sortDir === "asc" ? "ascending" : "descending") : undefined}>
                    {renderSortHeader("margin", "Mrg.", "Margen (%)", "ml-auto")}
                  </th>
                )}
                {showActions && (
                  <th className="inv-col-actions px-1.5 py-2 text-center font-medium" title="Acciones">
                    {"Acc."}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {topPad > 0 && (
                <tr aria-hidden="true" data-virtual-spacer="top" style={{ height: `${topPad}px` }}>
                  <td colSpan={colCount} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
              {visibleRows.map((p) => {
                const state = stockState(p);
                const ui = STATE_UI[state];
                const isSelected = p.id === selectedProductId;
                const margin = p.prices.p1 > 0 ? ((p.prices.p1 - p.cost) / p.prices.p1) * 100 : null;
                const listVal = showCosts ? resolveInventoryListPrice(p) : null;
                const fill = p.minStock > 0 ? Math.max(3, Math.min(100, (Math.max(0, p.stock) / (p.minStock * 3)) * 100)) : 0;
                const recentInfo = recentOutById?.get(p.id) ?? null;
                const recentWhen = recentInfo?.lastSoldIso ? formatAlertTime(recentInfo.lastSoldIso) : "";
                return (
                  <tr
                    data-product-row={p.id}
                    aria-selected={isSelected}
                    style={{ height: `${DESKTOP_ROW_HEIGHT}px` }}
                    onClick={() => {
                      setFilters((prev) => ({ ...prev, selectedProductId: p.id }));
                      scrollRef.current?.focus({ preventScroll: true });
                    }}
                    onDoubleClick={() => onEdit?.(p)}
                    className={cn(
                      "border-b border-border last:border-0 hover:bg-muted/30",
                      isSelected && "inv-row-selected",
                    )}
                    key={p.id}
                  >
                    <td className="inv-col-code px-3 py-1 font-mono text-xs text-muted-foreground">
                      <span className="inv-product-code block whitespace-nowrap" title={p.code}>{p.code}</span>
                    </td>
                    <td className="inv-col-ref px-2 py-1 font-mono text-xs text-muted-foreground">
                      <span className="inv-product-reference block whitespace-nowrap" title={p.reference || undefined}>
                        {p.reference || "—"}
                      </span>
                    </td>
                    <td className="inv-col-product px-3 py-1">
                      <div className="inv-product-inline flex min-w-0 items-center gap-2 whitespace-nowrap">
                        <span
                          className="inv-product-name truncate font-medium"
                          title={[p.name, p.brand].filter(Boolean).join(" · ")}
                        >
                          {p.name}
                        </span>
                        {recentOutActive && recentInfo && (
                          <span
                            className="ml-2 inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-primary tabular-nums"
                            title={recentInfo.lastSoldIso ? formatBusinessDateTime(recentInfo.lastSoldIso, "") : undefined}
                          >
                            <Clock className="inline h-3 w-3 shrink-0" />
                            {`${formatNumber(recentInfo.sold30)} vend. (30 d)${recentWhen ? ` · ${recentWhen}` : ""}`}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="inv-col-stock px-1.5 py-1 text-center">
                      <span
                        title={`Existencia: ${formatNumber(p.stock)} · Mínimo: ${formatNumber(p.minStock)} (${ui.label})`}
                        className={cn(
                          "inv-stock-pill inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums",
                          ui.bg,
                          ui.text,
                        )}
                      >
                        {formatNumber(p.stock)}
                      </span>
                    </td>
                    <td className="inv-col-min px-1.5 py-1 text-center text-xs text-muted-foreground tabular-nums" title={`Mínimo: ${formatNumber(p.minStock ?? 0)}`}>
                      {formatNumber(p.minStock ?? 0)}
                    </td>
                    {showCosts && (
                      <td
                        className="inv-col-num px-2 py-1 text-right tabular-nums text-muted-foreground"
                        title={listVal == null ? undefined : formatUnitMoney(listVal)}
                      >
                        {listVal == null ? "—" : formatWholeMoney(listVal)}
                      </td>
                    )}
                    {showCosts && (
                      <td
                        className="inv-col-num px-2 py-1 text-right tabular-nums text-muted-foreground"
                        title={formatUnitMoney(p.costExact ?? p.cost)}
                      >
                        {formatWholeMoney(p.costExact ?? p.cost)}
                      </td>
                    )}
                    <td
                      className="inv-col-num px-2 py-1 text-right tabular-nums"
                      title={formatUnitMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                    >
                      {formatWholeMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                    </td>
                    <td
                      className="inv-col-num px-2 py-1 text-right font-semibold tabular-nums"
                      title={formatUnitMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                    >
                      {formatWholeMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                    </td>
                    {showCosts && (
                      <td
                        className="inv-col-num px-2 py-1 text-right tabular-nums text-muted-foreground"
                        title={margin === null ? undefined : `${margin.toFixed(1)}%`}
                      >
                        {margin === null ? "—" : `${Math.round(margin)}%`}
                      </td>
                    )}
                    {showActions && (
                      <td className="inv-col-actions px-1.5 py-1 text-center" onClick={(e) => e.stopPropagation()}>
                        <div className="inv-actions-group flex justify-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            data-inv-actions-trigger={p.id}
                            aria-haspopup="menu"
                            aria-expanded={actionMenu?.productId === p.id}
                            aria-label={`Acciones de ${p.name}`}
                            title="Acciones"
                            className={cn(
                              "inv-actions-trigger text-muted-foreground hover:bg-muted hover:text-foreground",
                              actionMenu?.productId === p.id && "inv-actions-trigger-open bg-muted text-foreground",
                            )}
                            onClick={(e) => {
                              e.stopPropagation();
                              setFilters((prev) => ({ ...prev, selectedProductId: p.id }));
                              toggleActionMenu(p, e.currentTarget);
                            }}
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
              {bottomPad > 0 && (
                <tr aria-hidden="true" data-virtual-spacer="bottom" style={{ height: `${bottomPad}px` }}>
                  <td colSpan={colCount} style={{ padding: 0, border: 0 }} />
                </tr>
              )}
            </tbody>
          </table>
          </div>
          {selectedIndex >= 0 && rows[selectedIndex] && (
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-t border-border bg-muted/35 px-5 py-2 text-xs">
              <p className="min-w-0 flex-1 font-medium text-foreground">
                {rows[selectedIndex].name}
              </p>
              <p className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                {rows[selectedIndex].code}
                {rows[selectedIndex].reference ? ` · Ref. ${rows[selectedIndex].reference}` : ""}
                {rows[selectedIndex].brand ? ` · ${rows[selectedIndex].brand}` : ""}
                {` · Fila ${formatNumber(selectedIndex + 1)} de ${formatNumber(rows.length)}`}
              </p>
            </div>
          )}
          {actionMenu && activeMenuProduct && typeof document !== "undefined" && createPortal(
            <div
              ref={actionMenuRef}
              role="menu"
              aria-label={`Acciones de ${activeMenuProduct.name}`}
              data-inv-actions-menu={activeMenuProduct.id}
              className="inv-actions-popover"
              style={
                actionMenu.openUp
                  ? { right: `${actionMenu.right}px`, bottom: `${window.innerHeight - actionMenu.top}px` }
                  : { right: `${actionMenu.right}px`, top: `${actionMenu.top}px` }
              }
              onClick={(e) => e.stopPropagation()}
            >
              {onPrintBarcode && (
                <button
                  type="button"
                  role="menuitem"
                  className="inv-actions-menu-item"
                  onClick={() => {
                    const target = activeMenuProduct;
                    closeActionMenu(false);
                    onPrintBarcode(target);
                  }}
                >
                  <Barcode className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{"Imprimir etiqueta"}</span>
                </button>
              )}
              {onHistory && (
                <button
                  type="button"
                  role="menuitem"
                  className="inv-actions-menu-item"
                  onClick={() => {
                    const target = activeMenuProduct;
                    closeActionMenu(false);
                    onHistory(target);
                  }}
                >
                  <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{"Historial"}</span>
                </button>
              )}
              {onAdjustStock && (
                <button
                  type="button"
                  role="menuitem"
                  className="inv-actions-menu-item"
                  onClick={() => {
                    const target = activeMenuProduct;
                    closeActionMenu(false);
                    onAdjustStock(target);
                  }}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{"Ajustar existencia"}</span>
                </button>
              )}
              {onEdit && (
                <button
                  type="button"
                  role="menuitem"
                  className="inv-actions-menu-item"
                  onClick={() => {
                    const target = activeMenuProduct;
                    closeActionMenu(false);
                    onEdit(target);
                  }}
                >
                  <Pencil className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span>{"Editar"}</span>
                </button>
              )}
              {onDelete && (
                <>
                  <div className="inv-actions-menu-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="inv-actions-menu-item inv-actions-menu-danger"
                    onClick={() => {
                      const target = activeMenuProduct;
                      closeActionMenu(false);
                      onDelete(target);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5 shrink-0" />
                    <span>{"Eliminar"}</span>
                  </button>
                </>
              )}
            </div>,
            document.body,
          )}
          </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" aria-live="polite">
            {recentOutActive && "Agotados recientes · "}
            {restock && "Reposición · "}
            <span>
              {rows.length === 0
                ? "Mostrando 0 de 0 productos"
                : rows.length === products.length && !hasActiveFilter
                  ? `Mostrando ${formatNumber(rows.length)} ${rows.length === 1 ? "producto" : "productos"}`
                  : `Mostrando ${formatNumber(rows.length)} de ${formatNumber(products.length)} ${products.length === 1 ? "producto" : "productos"}`}
            </span>
          </p>
          {showShortageCopy && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-lg bg-card px-2.5 text-xs"
              onClick={copyFilteredOrder}
            >
              <Copy className="h-3 w-3" />
              {"Copiar pedido"}
            </Button>
          )}
        </div>
        {(query || category || location || stock !== "all" || scope !== "all") && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 rounded-xl bg-card px-3 text-xs"
            onClick={clearAllFilters}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {"Limpiar filtros"}
          </Button>
        )}
      </div>
    </section>
  );
});
export { InventoryTable, needsRestock, stockState };
