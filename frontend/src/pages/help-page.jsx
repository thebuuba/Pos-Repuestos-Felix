// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  ArrowRight,
  BookOpen,
  Box,
  HandCoins,
  Keyboard,
  LifeBuoy,
  Lightbulb,
  MessageCircle,
  PackagePlus,
  Phone,
  Search,
  ShoppingCart,
  Wallet,
  X,
} from "lucide-react";
import { PageHeader } from "../components/pos/page-header.jsx";
import { SectionCard } from "../components/pos/section-card.jsx";
import { Accordion } from "../components/ui/accordion.jsx";
import { AccordionItem } from "../components/ui/accordion.jsx";
import { AccordionTrigger } from "../components/ui/accordion.jsx";
import { AccordionContent } from "../components/ui/accordion.jsx";
import { Button } from "../components/ui/button.jsx";
import { Input } from "../components/ui/input.jsx";
import { usePosStore } from "../data/pos-context.jsx";
import { SHORTCUT_SECTIONS } from "../data/keyboard-shortcuts.js";
import {
  HELP_ARTICLES,
  HELP_CATEGORIES,
  HELP_QUICK_QUERIES,
  searchHelpArticles,
} from "../data/help-catalog.js";
import { cn } from "../lib/utils.js";

const GUIDES = [
  {
    icon: Wallet,
    title: "1. Abre la caja",
    text: "Registra el fondo inicial para cobrar en efectivo y llevar el cuadre del turno.",
    to: "/caja",
  },
  {
    icon: ShoppingCart,
    title: "2. Factura o cotiza",
    text: "Busca por código, código de barras o nombre; aplica descuentos, pon ventas en espera o imprime cotizaciones.",
    to: "/ventas",
  },
  {
    icon: PackagePlus,
    title: "3. Sube compras",
    text: "Registra facturas de contado o crédito; la mercancía suma al inventario con sus costos y precios.",
    to: "/compras",
    ownerOnly: true,
  },
  {
    icon: HandCoins,
    title: "4. Cobra y paga créditos",
    text: "Registra abonos en Cuentas x cobrar y Cuentas x pagar; el efectivo se refleja en la caja abierta.",
    to: "/cuentas-por-cobrar",
  },
  {
    icon: Box,
    title: "5. Revisa inventario",
    text: "Atiende alertas de reposición y agrega códigos de barras alternativos a cada artículo.",
    to: "/inventario",
  },
  {
    icon: Wallet,
    title: "6. Cierra la caja",
    text: "Cuenta el efectivo al terminar el turno para verificar el cuadre y guardar el cierre.",
    to: "/caja",
  },
];

var SHORTCUTS = [
  ["F9", "Guardar e imprimir factura"],
  ["Enter", "Agregar el producto buscado"],
  ["↑ ↓", "Moverse entre resultados de búsqueda"],
  ["Esc", "Cerrar búsqueda o ventana"],
  ["Ctrl K", "Búsqueda general"],
];

var FAQ = [
  {
    q: "¿Cómo se calculan Costo, P/Mayor y Detalle en Compras?",
    a: "Cada suplidor puede tener su fórmula en cascada (P/Lista → Costo → P/Mayor → Detalle) en Configuración. En Compras, P/Lista calcula el Costo y muestra sugerencias encima de P/Mayor y Detalle sin sobrescribir tus precios.",
  },
  {
    q: "¿Qué comprobante uso y cómo activo los NCF?",
    a: "Selecciona B02 (Consumo), B01 (Crédito Fiscal con RNC) o B14 en Punto de venta. En Configuración → Comprobantes NCF el dueño puede registrar rangos reales autorizados por la DGII; los NCF solo se emiten cuando el rango está activo, vigente y conectado.",
  },
  {
    q: "¿Cómo vendo a crédito y registro abonos?",
    a: "Selecciona un cliente con crédito aprobado y la condición Crédito. La factura pasa a Cuentas x cobrar, donde puedes registrar abonos parciales o totales; los cobros en efectivo se reflejan automáticamente en la caja abierta.",
  },
  {
    q: "Me equivoqué en una factura, ¿qué hago?",
    a: "Con permiso de dueño, abre Reportes, busca la factura y pulsa el icono de anular indicando el motivo. La mercancía regresa al inventario y, si era a crédito sin abonos, se revierte la cuenta por cobrar.",
  },
  {
    q: "¿Cómo cuadra la caja al cierre del turno?",
    a: "Al abrir caja se parte del fondo inicial, sumando ventas y cobros en efectivo más entradas, y restando salidas y pagos en efectivo. Al cerrar, el sistema compara el conteo físico contra el efectivo esperado.",
  },
  {
    q: "¿Cómo uso códigos de barras alternativos, ventas en espera y cotizaciones?",
    a: "Puedes guardar varios códigos de barras por producto en Inventario y escanear cualquiera en Ventas. En Punto de venta también puedes pausar una venta con En espera para atender a otro cliente o generar una Cotización sin descontar inventario.",
  },
];

function ReferenceHelpPage({ reference, phone, digits, canCall }) {
  return (
    <div className="space-y-6">
      <PageHeader
        title="Centro de ayuda"
        description="Guía rápida, atajos y preguntas frecuentes."
      />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {GUIDES.map((g, index) => {
          const Icon = g.icon;
          return (
            <Link
              to={g.to}
              className="group flex items-start gap-3 rounded-2xl border border-border bg-card p-4 transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md"
              key={g.title}
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                <Icon className="h-[18px] w-[18px]" />
              </div>
              <div>
                <p className="font-semibold group-hover:text-primary">{g.title}</p>
                <p className="text-sm text-muted-foreground">{reference?.guides[index] ?? g.text}</p>
              </div>
            </Link>
          );
        })}
      </div>
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <SectionCard
          title="Preguntas frecuentes"
          icon={LifeBuoy}
          bodyClassName="pt-2"
        >
          <Accordion type="single" collapsible={true} className="w-full">
            {FAQ.map((f, index) => (
              <AccordionItem value={f.q} key={f.q}>
                <AccordionTrigger className="text-left text-sm font-medium hover:no-underline">
                  {f.q}
                </AccordionTrigger>
                <AccordionContent className="text-sm leading-relaxed text-muted-foreground">
                  {reference?.answers[index] ?? f.a}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </SectionCard>
        <div className="space-y-4">
          <SectionCard title="Atajos de teclado" icon={Keyboard}>
            <ul className="space-y-2.5">
              {SHORTCUTS.map(([key, label]) => (
                <li
                  className="flex items-center justify-between gap-3 text-sm"
                  key={key}
                >
                  <span className="text-muted-foreground">{label}</span>
                  <kbd className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs">
                    {key}
                  </kbd>
                </li>
              ))}
            </ul>
          </SectionCard>
          <div className="relative overflow-hidden rounded-2xl bg-foreground p-5 text-background">
            <div className="pointer-events-none absolute -right-8 -top-8 h-28 w-28 rounded-full bg-primary/50 blur-2xl" />
            <p className="relative text-lg font-semibold">{"¿Necesitas ayuda?"}</p>
            <p className="relative mt-1 text-sm text-background/70">
              {reference?.hours ?? (canCall ? "Teléfono de contacto del negocio." : "Configura el teléfono del negocio en Configuración.")}
            </p>
            <div className="relative mt-4 grid gap-2">
              {reference?.whatsapp && (
                <Button asChild={true} className="rounded-xl">
                  <a href={reference.whatsapp} target="_blank" rel="noreferrer">
                    <MessageCircle />
                    {"Escribir por WhatsApp"}
                  </a>
                </Button>
              )}
              {canCall && (
                <Button
                  asChild={true}
                  variant="outline"
                  className="rounded-xl border-background/20 bg-transparent text-background hover:bg-background/10 hover:text-background"
                >
                  <a href={`tel:${digits}`}>
                    <Phone />
                    {phone}
                  </a>
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const HELP_GROUPS = [
  { id: "all", label: "Todo", categories: null },
  { id: "ventas", label: "Ventas", categories: ["ventas"] },
  { id: "compras", label: "Compras", categories: ["compras"], ownerOnly: true },
  { id: "inventario", label: "Inventario", categories: ["inventario"] },
  { id: "caja-cuentas", label: "Caja y cuentas", categories: ["caja", "clientes", "suplidores"] },
  { id: "sistema", label: "Sistema", categories: ["flujo", "reportes", "notificaciones", "configuracion", "windows"] },
];

const FEATURED_ARTICLE_IDS = [
  "ventas-buscar-agregar",
  "ventas-credito-cliente-rapido",
  "ventas-descuentos",
  "ventas-devolucion-parcial",
  "ventas-anular-factura",
  "compras-subir-factura-enter",
  "compras-ajuste-black-friday",
  "inventario-etiquetas-barras",
  "caja-abrir-denominaciones",
  "cxc-abonos-recibos",
  "config-papelera-restaurar",
  "windows-offline-sincronizacion",
];

const ESSENTIAL_SHORTCUTS = [
  { keys: "F1", label: "Ir a Punto de venta" },
  { keys: "F2", label: "Abrir Catálogo completo" },
  { keys: "Tab", label: "Editar cantidad / precio en carrito" },
  { keys: "F4", label: "Cambiar Detalle ↔ Por mayor" },
  { keys: "F6", label: "Facturas recientes / reimprimir" },
  { keys: "F11", label: "Ventas en espera" },
  { keys: "F12", label: "Abrir gaveta física (Windows / RawBT / Web)" },
  { keys: "Ctrl+K", label: "Buscador rápido global" },
];

function HelpPage({ reference }) {
  const { settings, runtime } = usePosStore();
  const [params] = useSearchParams();
  const urlQuery = params.get("buscar") ?? "";
  const isOwner = !runtime || runtime.isOwner !== false;
  const phone = reference?.phone ?? settings.business.phone;
  const digits = phone?.replace(/[^0-9+]/g, "") ?? "";
  const canCall = /^\+?\d{7,15}$/.test(digits);

  const [query, setQuery] = useState(urlQuery);
  const [group, setGroup] = useState("all");
  const [showAllGuides, setShowAllGuides] = useState(false);
  const [showAllShortcuts, setShowAllShortcuts] = useState(false);
  const [openIds, setOpenIds] = useState([]);

  useEffect(() => {
    if (urlQuery) {
      setQuery(urlQuery);
      setGroup("all");
    }
  }, [urlQuery]);

  const visibleGroups = useMemo(
    () => HELP_GROUPS.filter((g) => isOwner || !g.ownerOnly),
    [isOwner],
  );

  const roleArticles = useMemo(
    () => HELP_ARTICLES.filter((a) => isOwner || !a.ownerOnly),
    [isOwner],
  );

  const trimmedQuery = query.trim();

  const matches = useMemo(() => {
    const searched = searchHelpArticles(HELP_ARTICLES, query, "all", isOwner);
    const activeGroup = visibleGroups.find((g) => g.id === group);
    if (!activeGroup || !activeGroup.categories) return searched;
    const allowed = new Set(activeGroup.categories);
    return searched.filter((a) => allowed.has(a.category));
  }, [query, group, isOwner, visibleGroups]);

  const displayedArticles = useMemo(() => {
    if (trimmedQuery || group !== "all" || showAllGuides) return matches;
    const byId = new Map(matches.map((a) => [a.id, a]));
    const featured = FEATURED_ARTICLE_IDS.map((id) => byId.get(id)).filter(Boolean);
    return featured.length > 0 ? featured : matches.slice(0, 12);
  }, [matches, trimmedQuery, group, showAllGuides]);

  useEffect(() => {
    if (trimmedQuery) {
      setOpenIds(matches.slice(0, 2).map((a) => a.id));
    } else {
      setOpenIds([]);
    }
  }, [trimmedQuery, group, matches]);

  const shortcutSections = useMemo(
    () =>
      SHORTCUT_SECTIONS.filter((s) => isOwner || !s.ownerOnly)
        .map((s) => ({ ...s, items: s.items.filter((i) => isOwner || !i.ownerOnly) }))
        .filter((s) => s.items.length > 0),
    [isOwner],
  );

  if (reference) {
    return <ReferenceHelpPage reference={reference} phone={phone} digits={digits} canCall={canCall} />;
  }

  const activeGroupLabel = visibleGroups.find((g) => g.id === group)?.label ?? "Todo";

  return (
    <div className="space-y-5">
      <PageHeader
        title="Centro de ayuda"
        description="Busca cualquier función del sistema o elige una sección para ver cómo se hace paso a paso."
      />

      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="text"
            data-shortcut-search="true"
            aria-label="Buscar en el Centro de ayuda"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
              }
            }}
            placeholder="¿Qué necesitas hacer? Ej: Black Friday, fiar, devolver pieza, papelera, etiquetas, caja…"
            className="h-11 rounded-2xl bg-card pl-9 pr-24 text-sm shadow-sm"
          />
          <div className="absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-2">
            {trimmedQuery && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {`${matches.length} ${matches.length === 1 ? "guía" : "guías"}`}
              </span>
            )}
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda de ayuda"
                onClick={() => setQuery("")}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        <div
          className="inline-flex flex-wrap items-center gap-1 rounded-full border border-border bg-card p-1"
          role="group"
          aria-label="Filtrar guías por sección"
        >
          {visibleGroups.map((g) => {
            const active = group === g.id;
            return (
              <button
                key={g.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setGroup(g.id);
                  setShowAllGuides(false);
                }}
                className={cn(
                  "rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-foreground text-background shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {g.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="help-main-grid">
        <SectionCard
          title={
            trimmedQuery
              ? `Resultados para «${trimmedQuery}»`
              : group === "all"
                ? (showAllGuides ? `Todas las guías (${roleArticles.length})` : "Guías más consultadas")
                : activeGroupLabel
          }
          description={
            trimmedQuery
              ? "Haz clic en una guía para abrir o cerrar los pasos."
              : "Toca cualquier tema para ver los pasos y acceder directo al módulo."
          }
          icon={BookOpen}
          actions={
            (trimmedQuery || group !== "all") ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 rounded-lg text-xs text-muted-foreground"
                onClick={() => {
                  setQuery("");
                  setGroup("all");
                }}
              >
                {"Ver todo"}
              </Button>
            ) : null
          }
          bodyClassName="pt-2"
        >
          {displayedArticles.length === 0 ? (
            <div className="space-y-3 py-10 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                <LifeBuoy className="h-5 w-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-semibold text-foreground">
                  {`No encontramos guías para «${trimmedQuery}»`}
                </p>
                <p className="text-xs text-muted-foreground">
                  {"Prueba con palabras cortas como «crédito», «descuento», «paquete», «papelera», «etiquetas», «caja» o «anular»."}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="rounded-xl"
                onClick={() => {
                  setQuery("");
                  setGroup("all");
                }}
              >
                {"Limpiar búsqueda"}
              </Button>
            </div>
          ) : (
            <>
              <Accordion
                type="multiple"
                value={openIds}
                onValueChange={setOpenIds}
                className="w-full"
              >
                {displayedArticles.map((article) => (
                  <AccordionItem value={article.id} key={article.id} data-help-article={article.id}>
                    <AccordionTrigger className="py-3 text-left hover:no-underline">
                      <div className="min-w-0 flex-1 pr-3">
                        <p className="text-sm font-medium text-foreground">
                          {article.title}
                        </p>
                        <p className="mt-0.5 text-xs font-normal text-muted-foreground">
                          {(trimmedQuery || group === "all") ? `${article.moduleLabel} · ` : ""}
                          {article.summary}
                        </p>
                      </div>
                    </AccordionTrigger>
                    <AccordionContent className="space-y-3 pb-4 text-sm leading-relaxed text-muted-foreground">
                      <ol className="space-y-2">
                        {article.steps.map((step, idx) => (
                          <li key={idx} className="flex items-start gap-2.5 text-sm text-foreground">
                            <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground tabular-nums">
                              {idx + 1}
                            </span>
                            <span className="min-w-0 flex-1">{step}</span>
                          </li>
                        ))}
                      </ol>
                      {article.tip && (
                        <div className="flex items-start gap-2 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs text-foreground/85">
                          <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                          <span>{article.tip}</span>
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(article.shortcuts || []).map((k) => (
                            <kbd
                              key={k}
                              className="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground"
                            >
                              {k}
                            </kbd>
                          ))}
                        </div>
                        {article.to && (
                          <Button asChild={true} variant="outline" size="sm" className="h-8 rounded-lg bg-card text-xs">
                            <Link to={article.to}>
                              <span>{article.actionLabel || "Ir al módulo"}</span>
                              <ArrowRight className="h-3.5 w-3.5" />
                            </Link>
                          </Button>
                        )}
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                ))}
              </Accordion>

              {!trimmedQuery && group === "all" && roleArticles.length > displayedArticles.length && (
                <div className="mt-3 flex justify-center border-t border-border pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="rounded-xl bg-card text-xs"
                    onClick={() => setShowAllGuides(true)}
                  >
                    {`Ver todas las guías (${roleArticles.length})`}
                  </Button>
                </div>
              )}
            </>
          )}
        </SectionCard>

        <div className="space-y-4">
          <SectionCard title="Atajos de teclado" icon={Keyboard}>
            {!showAllShortcuts ? (
              <div className="space-y-3">
                <ul className="space-y-2.5">
                  {ESSENTIAL_SHORTCUTS.map((item) => (
                    <li
                      className="flex items-center justify-between gap-3 text-xs"
                      key={item.keys}
                    >
                      <span className="min-w-0 flex-1 text-muted-foreground">{item.label}</span>
                      <kbd className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-foreground">
                        {item.keys}
                      </kbd>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={() => setShowAllShortcuts(true)}
                  className="w-full rounded-xl border border-border py-1.5 text-center text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {"Ver todos los atajos"}
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                {shortcutSections.map((section) => (
                  <div key={section.id} className="space-y-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {section.title}
                    </p>
                    <ul className="space-y-2">
                      {section.items.map((item) => (
                        <li
                          className="flex items-start justify-between gap-2.5 text-xs"
                          key={`${section.id}-${item.keys}`}
                        >
                          <span className="min-w-0 flex-1 leading-snug text-muted-foreground">{item.label}</span>
                          <kbd className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                            {item.keys}
                          </kbd>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() => setShowAllShortcuts(false)}
                  className="w-full rounded-xl border border-border py-1.5 text-center text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  {"Mostrar solo los principales"}
                </button>
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

export { HelpPage };
