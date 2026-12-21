// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { AppSidebar, SidebarNav } from "../components/pos/app-sidebar.jsx";
import { TopBar } from "../components/pos/top-bar.jsx";
import { ShortcutsDialog } from "../components/pos/shortcuts-dialog.jsx";
import { CatalogBrowserDialog } from "../components/pos/catalog-browser-dialog.jsx";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { LayoutGrid } from "lucide-react";
import { toast as ue } from "sonner";
import { NAV_GROUPS } from "../data/navigation.js";
import { APP_VERSION } from "../lib/app-version.js";
import { APP_BRAND, resolveBrand } from "../lib/brand.js";
import { applyAccentColor } from "../lib/theme-color.js";
import { usePosStore } from "../data/pos-context.jsx";
import { openPhysicalCashDrawer } from "../data/cash-drawer.js";
import { handleGlobalListArrowKeyDown } from "../data/list-arrow-navigation.js";
import {
  MODULE_SHORTCUTS,
  clickFirstSelector,
  dispatchShortcut,
  focusFirstSelector,
  hasOpenModal,
  isPlainAlt,
  isPrimaryMod,
  submitActiveDialog,
} from "../data/keyboard-shortcuts.js";
const QUICK_LINK_PATHS = new Set(["/ventas", "/inventario", "/caja"]);
const quickLinks = ["/ventas", "/inventario", "/caja"].map(path =>
  NAV_GROUPS[0].items.find(item => item.path === path),
);
const COMPACT_DESKTOP_MQ = "(min-width: 1024px) and (max-width: 1399px)";
const SIDEBAR_COLLAPSED_KEY = "felix-sidebar-collapsed";
const readSavedSidebarCollapsed = () => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
};
const matchesCompactDesktop = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(COMPACT_DESKTOP_MQ).matches
    : false;
const isQuickActive = (item, pathname) => pathname === item.path || pathname.startsWith(item.path + "/");
function PosLayout({ children, preloadRoute = null }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [globalCatalogOpen, setGlobalCatalogOpen] = useState(false);
  const [globalCatalogSeed, setGlobalCatalogSeed] = useState("");
  const [compactDesktop, setCompactDesktop] = useState(matchesCompactDesktop);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [wideCollapsed, setWideCollapsed] = useState(readSavedSidebarCollapsed);
  const menuTrigger = useRef(null);
  const menuPanel = useRef(null);
  const sidebarTriggerRef = useRef(null);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { runtime, settings, products = [] } = usePosStore();
  const brand = resolveBrand(settings?.business);
  useEffect(() => {
    if (brand.name && document.title !== brand.name) {
      document.title = brand.name;
    }
  }, [brand.name]);
  const savedThemeColor = runtime ? (settings?.themeColor || APP_BRAND.themeColor || "") : "";
  useEffect(() => {
    if (!runtime) return;
    applyAccentColor(savedThemeColor, { persist: true });
  }, [runtime, savedThemeColor]);
  const isOperational = Boolean(runtime);
  const isOwner = !runtime || (runtime.isOwner !== false && (!runtime.accountDetailsAvailable || Boolean(runtime.account?.username)));
  const reload = runtime?.reload;
  const previousPath = useRef(pathname);
  const useCompactDrawer = Boolean(runtime && compactDesktop);
  const sidebarExpanded = runtime ? (useCompactDrawer ? drawerOpen : !wideCollapsed) : true;
  const sidebarCollapsed = Boolean(runtime && !sidebarExpanded);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(COMPACT_DESKTOP_MQ);
    const sync = () => {
      setCompactDesktop(mq.matches);
      if (!mq.matches) setDrawerOpen(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    if (!useCompactDrawer || !drawerOpen) return undefined;
    const onEscape = (event) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("[role=dialog][data-state=open], [role=alertdialog][data-state=open]")) return;
      setDrawerOpen(false);
      window.requestAnimationFrame(() => sidebarTriggerRef.current?.focus());
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [useCompactDrawer, drawerOpen]);
  useEffect(() => {
    if (previousPath.current === pathname) return undefined;
    previousPath.current = pathname;
    setMenuOpen(false);
    setDrawerOpen(false);
    if (!reload) return undefined;
    const timer = window.setTimeout(() => {
      reload({ background: true }).catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [pathname, reload]);
  // Atajos globales de escritorio (solo en modo operativo; nunca interfieren con AltGr ni lector USB).
  useEffect(() => {
    if (!runtime) return undefined;
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (isPrimaryMod(event) && event.key === "Enter") {
        if (hasOpenModal()) {
          event.preventDefault();
          if (!event.repeat) submitActiveDialog();
        }
        return;
      }
      if (isPlainAlt(event) && event.code === "KeyH") {
        if (shortcutsOpen) {
          event.preventDefault();
          setShortcutsOpen(false);
          return;
        }
        if (!hasOpenModal() && !menuOpen) {
          event.preventDefault();
          setShortcutsOpen(true);
        }
        return;
      }
      if (isPlainAlt(event) && event.code === "KeyA") {
        const notifOpen = Boolean(document.querySelector('.notif-popover[data-state="open"]'));
        if (notifOpen || (!hasOpenModal() && !menuOpen)) {
          event.preventDefault();
          if (!event.repeat) dispatchShortcut("toggle-notifications");
        }
        return;
      }
      if (menuOpen || hasOpenModal()) return;
      if (event.key === "F12" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        if (event.repeat) return;
        openPhysicalCashDrawer().then((res) => {
          if (res.ok) {
            ue.success("Gaveta abierta", {
              description: res.printer ? `Impresora: ${res.printer}` : undefined,
            });
          } else if (res.needsSetup) {
            ue.info(res.error, {
              action: {
                label: "Conectar",
                onClick: () => navigate(isOwner ? "/configuracion?tab=facturacion" : "/configuracion"),
              },
            });
          } else if (res.unsupported) {
            ue.info(res.error);
          } else {
            ue.error(res.error || "No se pudo abrir la gaveta registradora.");
          }
        }).catch(() => {
          ue.error("No se pudo abrir la gaveta registradora.");
        });
        return;
      }
      if (event.key === "F1" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        if (event.repeat) return;
        if (pathname === "/ventas") {
          if (!dispatchShortcut("focus-search")) {
            focusFirstSelector("[data-shortcut-search]", { select: true });
          }
        } else {
          navigate("/ventas");
        }
        return;
      }
      if (event.key === "F2" && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        if (event.repeat) return;
        if (event.shiftKey) {
          setGlobalCatalogSeed("");
          setGlobalCatalogOpen(true);
          return;
        }
        if (!dispatchShortcut("open-catalog") && !dispatchShortcut("focus-search")) {
          focusFirstSelector("[data-shortcut-search]", { select: true });
        }
        return;
      }
      if (event.key === "F6" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        if (event.repeat) return;
        if (!dispatchShortcut("recent-sales")) {
          navigate("/ventas?recientes=1");
        }
        return;
      }
      if (isPlainAlt(event)) {
        const mod = MODULE_SHORTCUTS.find((item) => item.digit === event.code);
        if (mod) {
          event.preventDefault();
          if (event.repeat) return;
          if (!mod.ownerOnly || isOwner) {
            const targetPath = mod.path === "/" ? "/panel" : mod.path;
            if (pathname === targetPath) {
              if (!dispatchShortcut("focus-search")) {
                focusFirstSelector("[data-shortcut-search]", { select: true });
              }
            } else {
              navigate(targetPath);
            }
          }
          return;
        }
        if (event.code === "KeyN") {
          event.preventDefault();
          if (event.repeat) return;
          if (!dispatchShortcut("primary-new")) {
            clickFirstSelector("[data-shortcut-new]");
          }
          return;
        }
        if (event.key === "ArrowLeft") {
          if (dispatchShortcut("page-prev") || clickFirstSelector("[data-shortcut-prev]")) {
            event.preventDefault();
          }
          return;
        }
        if (event.key === "ArrowRight") {
          if (dispatchShortcut("page-next") || clickFirstSelector("[data-shortcut-next]")) {
            event.preventDefault();
          }
          return;
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", handleGlobalListArrowKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", handleGlobalListArrowKeyDown);
    };
  }, [isOperational, isOwner, pathname, navigate, menuOpen, shortcutsOpen]);
  useEffect(() => {
    if (!isOperational) return undefined;
    const onOpenGlobalCatalog = (event) => {
      setGlobalCatalogSeed(typeof event.detail?.query === "string" ? event.detail.query : "");
      setGlobalCatalogOpen(true);
    };
    window.addEventListener("felix:open-global-catalog", onOpenGlobalCatalog);
    return () => window.removeEventListener("felix:open-global-catalog", onOpenGlobalCatalog);
  }, [isOperational]);
  // «Más» is a full page between the top bar and the bottom navigation, below lg only.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const desktop = window.matchMedia("(min-width: 1024px)");
    const closeOnDesktop = () => { if (desktop.matches) setMenuOpen(false); };
    const closeOnEscape = event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("[role=dialog][data-state=open], [role=alertdialog][data-state=open]")) return;
      setMenuOpen(false);
      menuTrigger.current?.focus();
    };
    closeOnDesktop();
    desktop.addEventListener("change", closeOnDesktop);
    document.addEventListener("keydown", closeOnEscape);
    document.documentElement.classList.add("mobile-more-open");
    menuPanel.current?.focus({ preventScroll: true });
    return () => {
      desktop.removeEventListener("change", closeOnDesktop);
      document.removeEventListener("keydown", closeOnEscape);
      document.documentElement.classList.remove("mobile-more-open");
    };
  }, [menuOpen]);
  const toggleMenu = event => {
    menuTrigger.current = event.currentTarget;
    setMenuOpen(open => !open);
  };
  const closeMenu = () => {
    setMenuOpen(false);
    setDrawerOpen(false);
  };
  const toggleSidebar = () => {
    if (useCompactDrawer) setDrawerOpen((open) => !open);
    else {
      setWideCollapsed((collapsed) => {
        const next = !collapsed;
        try {
          localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
        } catch {
          /* ignore storage errors */
        }
        return next;
      });
    }
  };
  return (
    <div
      className="pos-layout flex min-h-screen bg-background"
      data-operational={runtime ? "true" : undefined}
      data-sidebar-expanded={runtime ? String(sidebarExpanded) : undefined}
    >
      {useCompactDrawer && drawerOpen && (
        <>
          <div className="pos-sidebar-spacer" aria-hidden="true" />
          <div
            className="pos-sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setDrawerOpen(false)}
          />
        </>
      )}
      <aside
        id="pos-desktop-sidebar"
        aria-label="Menú lateral"
        className={
          useCompactDrawer && drawerOpen
            ? "pos-sidebar pos-sidebar-drawer border-r border-sidebar-border"
            : sidebarCollapsed
              ? "pos-sidebar pos-sidebar-mini sticky top-0 hidden h-screen shrink-0 border-r border-sidebar-border lg:block"
              : "pos-sidebar sticky top-0 hidden h-screen w-64 shrink-0 border-r border-sidebar-border lg:block"
        }
      >
        <AppSidebar
          collapsed={sidebarCollapsed}
          onNavigate={useCompactDrawer ? () => setDrawerOpen(false) : undefined}
          onPreloadRoute={preloadRoute}
          onToggle={runtime ? toggleSidebar : undefined}
          toggleRef={sidebarTriggerRef}
        />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar onBrandClick={closeMenu} />
        <main className="pos-main flex-1 p-4 md:p-6 lg:p-8"
          inert={menuOpen ? "" : undefined} aria-hidden={menuOpen || undefined}>
          <div className="mx-auto w-full max-w-[1480px]">{children}</div>
        </main>
      </div>
      {menuOpen && <section id="pos-mobile-menu" ref={menuPanel} tabIndex={-1}
        role="dialog" aria-modal="false" aria-labelledby="pos-mobile-menu-title" aria-describedby="pos-mobile-menu-description"
        className="mobile-more-panel bg-background text-foreground">
        <div className="mx-auto w-full max-w-3xl px-4 pb-6 pt-4 md:px-6 md:pt-6">
          <div className="min-w-0">
            <h2 id="pos-mobile-menu-title" className="text-2xl font-semibold tracking-tight text-foreground md:text-[28px]">Más opciones</h2>
            <p id="pos-mobile-menu-description" className="mt-1 text-sm text-muted-foreground">{`Todos los módulos de ${brand.name}.`}</p>
          </div>
          <SidebarNav touch cards excludePaths={QUICK_LINK_PATHS} aria-label="Todos los módulos" className="mt-5"
            onPreloadRoute={preloadRoute}
            onNavigate={() => { closeMenu(); window.scrollTo(0, 0); }} />
          {APP_VERSION && (
            <footer data-app-version={APP_VERSION} className="mt-6 text-center text-[11px] text-muted-foreground tabular-nums">
              {`${brand.shortName} · v${APP_VERSION}`}
            </footer>
          )}
        </div>
      </section>}
      <nav className="mobile-bottom-nav" aria-label="Navegación rápida">
        {quickLinks.map(item => {
          const active = !menuOpen && isQuickActive(item, pathname);
          const Icon = item.icon;
          return <Link key={item.path} to={item.path} className="mobile-bottom-nav-item"
            aria-current={active ? "page" : undefined} data-active={active}
            onPointerDown={() => preloadRoute?.(item.path)}
            onFocus={() => preloadRoute?.(item.path)}
            onClick={() => { closeMenu(); window.scrollTo(0, 0); }}>
            <Icon aria-hidden="true" />
            <span>{item.path === "/ventas" ? "Ventas" : item.label}</span>
          </Link>;
        })}
        <button type="button" className="mobile-bottom-nav-item" onClick={toggleMenu}
          aria-expanded={menuOpen} aria-controls="pos-mobile-menu" aria-haspopup="dialog"
          data-active={menuOpen || !quickLinks.some(item => isQuickActive(item, pathname))}>
          <LayoutGrid aria-hidden="true" />
          <span>Más</span>
        </button>
      </nav>
      {isOperational && shortcutsOpen && (
        <ShortcutsDialog
          open={true}
          onOpenChange={setShortcutsOpen}
          isOwner={isOwner}
          pathname={pathname}
        />
      )}
      {runtime && (
        <CatalogBrowserDialog
          open={globalCatalogOpen}
          onOpenChange={setGlobalCatalogOpen}
          products={products}
          mode="browse"
          showCosts={isOwner}
          initialQuery={globalCatalogSeed}
          onInspect={(p) => navigate(`/inventario?buscar=${encodeURIComponent(p.code)}`)}
          onGoSale={(p) => navigate(`/ventas?buscar=${encodeURIComponent(p.code)}`)}
          onGoPurchase={isOwner ? (p) => navigate(`/compras?buscar=${encodeURIComponent(p.code)}`) : undefined}
        />
      )}
    </div>
  );
}
export { PosLayout };
