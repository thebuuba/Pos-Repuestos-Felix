// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { AGING_BUCKETS, agingBucket, agingSummary, balanceOf, bucketFromDays, daysOverdue, daysSinceIssued, documentaryDate, formatDate } from "../../lib/accounts.js";
import { businessTodayIso } from "../../lib/dates.js";
import { MoneyDisplay } from "./money-display.jsx";
import { formatCashMoney, formatMoney } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
import { Check, CircleCheck, Eye, History, Layers, Minus, Printer, RotateCcw, Search, X } from "lucide-react";
import { Input } from "../ui/input.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import { Switch } from "../ui/switch.jsx";
import { EmptyState } from "./section-card.jsx";
import { Button } from "../ui/button.jsx";
import { PaymentDialog } from "./payment-dialog.jsx";
import { AccountPaymentsDialog, PaymentReceiptDialog, RecentPaymentReceiptsDialog } from "./account-payments-dialog.jsx";
import { maybeAutoOpenDrawer } from "../../data/cash-drawer.js";
import { searchCustomers } from "../../data/customer-search.js";
import { toast as ue } from "sonner";
import { useEffect, useMemo, useState } from "react";

const PAGE_SIZE = 50;
var BUCKET_STYLE = {
  corriente: {
    bar: "bg-emerald-500",
    dot: "bg-emerald-500",
  },
  "1-30": {
    bar: "bg-amber-400",
    dot: "bg-amber-400",
  },
  "31-60": {
    bar: "bg-orange-500",
    dot: "bg-orange-500",
  },
  "61-90": {
    bar: "bg-primary/70",
    dot: "bg-primary/70",
  },
  "90+": {
    bar: "bg-primary",
    dot: "bg-primary",
  },
};

function normalizeSearchText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function AccountsView({
  readOnly = false,
  unavailable = false,
  operational = false,
  cashOpen = true,
  canReturn = false,
  showPendingDays = false,
  docs,
  parties,
  partyLabel,
  verb,
  initialPartyId,
  initialBucket = "all",
  onPay,
  onPayBatch,
  onViewDocument,
  onReturnDocument,
  externalPayDocId = null,
  onExternalPayHandled,
  business,
  printFormat = "Térmica 80 mm",
  ticketFooter = "¡Gracias por su pago!",
}) {
  const [partyId, setPartyId] = useState(initialPartyId ?? "all");
  const [bucket, setBucket] = useState(initialBucket ?? "all");
  const [query, setQuery] = useState("");
  const [showPaid, setShowPaid] = useState(false);
  const [payingDocIds, setPayingDocIds] = useState([]);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [historyDocId, setHistoryDocId] = useState(null);
  const [recentReceiptsOpen, setRecentReceiptsOpen] = useState(false);
  const [paymentReceipt, setPaymentReceipt] = useState(null);
  const [page, setPage] = useState(1);

  const hasAnyPayments = useMemo(() => docs.some((d) => (d.payments?.length ?? 0) > 0), [docs]);

  const partyById = useMemo(() => new Map(parties.map((p) => [p.id, p])), [parties]);
  const partyNames = useMemo(() => new Map(parties.map((p) => [p.id, p.name])), [parties]);
  const partyName = (id) => partyNames.get(id) ?? "—";
  const docsById = useMemo(() => new Map(docs.map((d) => [d.id, d])), [docs]);

  const { openPosDebtByParty, paidCountByParty } = useMemo(() => {
    const debtMap = new Map();
    const paidMap = new Map();
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      const bal = balanceOf(d);
      if (bal > 0) {
        debtMap.set(d.partyId, Math.round(((debtMap.get(d.partyId) ?? 0) + bal) * 100) / 100);
      } else {
        paidMap.set(d.partyId, (paidMap.get(d.partyId) ?? 0) + 1);
      }
    }
    return { openPosDebtByParty: debtMap, paidCountByParty: paidMap };
  }, [docs]);

  const { open, aging, totalOpen, overdue } = useMemo(() => {
    const openDocs = docs.filter((d) => balanceOf(d) > 0);
    const ag = agingSummary(openDocs.filter((d) => d.dueDate));
    const total = openDocs.reduce((s, d) => s + balanceOf(d), 0);
    const ov = Object.values(ag).reduce((s, v) => s + v, 0) - ag.corriente;
    return { open: openDocs, aging: ag, totalOpen: total, overdue: ov };
  }, [docs]);

  // Keep selectedIds pruned to still-open documents
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set();
      for (const id of prev) {
        const found = docsById.get(id);
        if (found && balanceOf(found) > 0) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [docsById]);

  useEffect(() => {
    if (externalPayDocId == null) return;
    const found = docsById.get(externalPayDocId);
    if (found && balanceOf(found) > 0) {
      setPayingDocIds([found.id]);
    }
    onExternalPayHandled?.();
  }, [externalPayDocId, docsById, onExternalPayHandled]);

  const trimmedQuery = query.trim();
  const matchedPartiesForQuery = useMemo(
    () => (trimmedQuery ? searchCustomers(parties, trimmedQuery, 0) : []),
    [parties, trimmedQuery],
  );
  const matchedPartyIdSet = useMemo(
    () => (trimmedQuery ? new Set(matchedPartiesForQuery.map((p) => p.id)) : null),
    [trimmedQuery, matchedPartiesForQuery],
  );
  const rows = useMemo(() => {
    const tokens = normalizeSearchText(trimmedQuery).split(/\s+/).filter(Boolean);
    const now = new Date();
    const todayDate = documentaryDate(businessTodayIso(now));
    return docs
      .filter((d) => showPaid || balanceOf(d) > 0)
      .filter((d) => partyId === "all" || String(d.partyId) === partyId)
      .filter(
        (d) =>
          bucket === "all" ||
          (bucket === "overdue"
            ? d.dueDate && balanceOf(d) > 0 && daysOverdue(d, now, todayDate) > 0
            : d.dueDate && balanceOf(d) > 0 && agingBucket(d, now, todayDate) === bucket),
      )
      .filter((d) => {
        if (!trimmedQuery) return true;
        if (matchedPartyIdSet?.has(d.partyId)) return true;
        const party = partyNames.get(d.partyId) ?? "—";
        const haystack = normalizeSearchText(`${d.document || ""} ${d.number || ""} ${d.ncf || ""} ${party} ${d.customerRnc || ""}`);
        return tokens.every((tok) => haystack.includes(tok));
      })
      .sort((a, b) => {
        const ka = a.dueDate ?? a.date ?? "";
        const kb = b.dueDate ?? b.date ?? "";
        return ka < kb ? -1 : ka > kb ? 1 : a.id - b.id;
      });
  }, [docs, showPaid, partyId, bucket, trimmedQuery, matchedPartyIdSet, partyNames]);

  const debtFreeMatches = useMemo(() => {
    if (partyLabel !== "Cliente" || unavailable) return { items: [], total: 0 };
    if (!trimmedQuery && partyId === "all") return { items: [], total: 0 };
    const rowPartyIds = new Set(rows.map((d) => d.partyId));
    let candidates = [];
    if (partyId !== "all") {
      const selectedParty = partyById.get(Number(partyId)) ?? parties.find((p) => String(p.id) === partyId);
      if (selectedParty && (!trimmedQuery || matchedPartyIdSet?.has(selectedParty.id))) {
        candidates = [selectedParty];
      }
    } else {
      candidates = matchedPartiesForQuery;
    }
    const matched = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (rowPartyIds.has(c.id)) continue;
      const openPosDebt = openPosDebtByParty.get(c.id) ?? 0;
      if (openPosDebt > 0) continue;
      const openingDebt = Math.max(0, Math.round(((c.balance ?? 0) - openPosDebt) * 100) / 100);
      const paidCount = paidCountByParty.get(c.id) ?? 0;
      matched.push({
        party: c,
        openingDebt,
        hasOpeningDebt: openingDebt > 0.005,
        paidCount,
      });
    }
    return { items: matched.slice(0, 15), total: matched.length };
  }, [partyLabel, unavailable, trimmedQuery, partyId, rows, partyById, parties, matchedPartiesForQuery, matchedPartyIdSet, openPosDebtByParty, paidCountByParty]);

  useEffect(() => { setPage(1); }, [query, partyId, bucket, showPaid]);
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleRows = useMemo(
    () => rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [rows, safePage],
  );
  const filteredBalance = useMemo(() => rows.reduce((s, d) => s + balanceOf(d), 0), [rows]);

  const selectableVisible = useMemo(
    () => visibleRows.filter((d) => balanceOf(d) > 0),
    [visibleRows],
  );
  const allVisibleSelected = selectableVisible.length > 0 && selectableVisible.every((d) => selectedIds.has(d.id));
  const someVisibleSelected = selectableVisible.some((d) => selectedIds.has(d.id));

  const selectedDocs = useMemo(() => {
    if (selectedIds.size === 0) return [];
    const list = [];
    for (const d of rows) {
      if (selectedIds.has(d.id) && balanceOf(d) > 0) list.push(d);
    }
    for (const id of selectedIds) {
      if (!list.some((d) => d.id === id)) {
        const found = docsById.get(id);
        if (found && balanceOf(found) > 0) list.push(found);
      }
    }
    return list;
  }, [selectedIds, rows, docsById]);

  const selectedTotalBalance = useMemo(
    () => Math.round(selectedDocs.reduce((sum, d) => sum + balanceOf(d), 0) * 100) / 100,
    [selectedDocs],
  );

  const activePayingDocs = useMemo(() => {
    if (!payingDocIds.length) return [];
    return payingDocIds
      .map((id) => docsById.get(id))
      .filter((d) => Boolean(d) && balanceOf(d) > 0);
  }, [payingDocIds, docsById]);

  const activeHistoryDoc = historyDocId != null ? (docsById.get(historyDocId) ?? null) : null;
  const renderNow = new Date();
  const renderToday = documentaryDate(businessTodayIso(renderNow));
  const canMultiSelect = !readOnly && !unavailable;

  function toggleRowSelection(docId) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(docId)) next.delete(docId);
      else next.add(docId);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const d of selectableVisible) next.delete(d.id);
      } else {
        for (const d of selectableVisible) next.add(d.id);
      }
      return next;
    });
  }

  return (
    <div className="space-y-6">
      {(readOnly || unavailable) && <p role="status" className="rounded-xl border border-border bg-card p-4 text-sm">{unavailable ? "Los saldos de suplidores están pendientes de conciliación con los históricos importados." : "Consulta de ventas a crédito. El registro de abonos y los vencimientos están pendientes de habilitación."}</p>}
      <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
        <div className="rounded-2xl bg-primary p-5 text-primary-foreground">
          <p className="text-sm text-primary-foreground/80">
            {readOnly ? "Ventas a crédito del sistema" : "Balance pendiente"}
          </p>
          {unavailable ? <p className="mt-1 text-3xl">Pendiente</p> : <MoneyDisplay
            value={totalOpen}
            className="mt-1 text-[34px] leading-tight"
            symbolClassName="text-primary-foreground/70"
            centsClassName="text-primary-foreground/55"
          />}
          <div className="mt-4 grid grid-cols-2 gap-3 border-t border-primary-foreground/20 pt-4 text-sm">
            <div>
              <p className="text-xs text-primary-foreground/70">{"Vencido"}</p>
              <p className="font-semibold tabular-nums">
                {unavailable || readOnly ? "Sin vencimientos confirmados" : formatMoney(overdue)}
              </p>
            </div>
            <div>
              <p className="text-xs text-primary-foreground/70">
                {"Documentos"}
              </p>
              <p className="font-semibold tabular-nums">{open.length}</p>
            </div>
          </div>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5">
          <div className="flex items-center justify-between">
            <p className="text-[15px] font-medium">{"Antigüedad de saldos"}</p>
            {bucket !== "all" && (
              <button
                type="button"
                onClick={() => setBucket("all")}
                className="text-xs font-medium text-primary"
              >
                {bucket === "overdue" ? "Solo vencidas · Quitar filtro" : "Quitar filtro"}
              </button>
            )}
          </div>
          <div className="mt-4 flex h-3 overflow-hidden rounded-full bg-muted">
            {AGING_BUCKETS.map((b) =>
              aging[b.key] > 0 ? (
                <div
                  className={BUCKET_STYLE[b.key].bar}
                  style={{
                    width: `${(aging[b.key] / (totalOpen || 1)) * 100}%`,
                  }}
                  key={b.key}
                />
              ) : null,
            )}
          </div>
          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {AGING_BUCKETS.map((b) => (
              <button
                type="button"
                onClick={() => setBucket(bucket === b.key ? "all" : b.key)}
                disabled={readOnly || unavailable}
                className={cn(
                  "rounded-xl border p-2.5 text-left transition-colors",
                  bucket === b.key
                    ? "border-foreground bg-muted"
                    : "border-border hover:bg-muted/50",
                )}
                key={b.key}
              >
                <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                  <span
                    className={cn(
                      "h-2 w-2 rounded-full",
                      BUCKET_STYLE[b.key].dot,
                    )}
                  />
                  {b.label}
                </span>
                <span className="mt-1 block text-sm font-semibold tabular-nums">
                  {readOnly || unavailable ? "—" : formatMoney(aging[b.key])}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <section className="overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex flex-col gap-3 p-5 md:flex-row md:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-shortcut-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Buscar documento o ${partyLabel.toLowerCase()}…`}
              className="h-10 rounded-xl pl-9"
            />
          </div>
          <Select value={partyId} onValueChange={setPartyId}>
            <SelectTrigger className="h-10 rounded-xl md:w-[240px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">
                {"Todos los "}
                {partyLabel.toLowerCase() === "suplidor" ? "suplidores" : `${partyLabel.toLowerCase()}s`}
              </SelectItem>
              {parties.map((p) => (
                <SelectItem value={String(p.id)} key={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <Switch checked={showPaid} onCheckedChange={setShowPaid} />
            {"Ver saldadas"}
          </label>
          {!readOnly && !unavailable && (
            <Button
              type="button"
              variant="outline"
              disabled={!hasAnyPayments}
              onClick={() => setRecentReceiptsOpen(true)}
              title={verb === "Cobrar" ? "Ver y reimprimir recibos de cobro recientes" : "Ver y reimprimir comprobantes de pago recientes"}
              className="h-10 shrink-0 rounded-xl bg-card px-3.5 text-xs font-medium"
            >
              <Printer className="h-4 w-4" />
              <span>{verb === "Cobrar" ? "Recibos recientes" : "Comprobantes recientes"}</span>
            </Button>
          )}
        </div>

        {canMultiSelect && selectedDocs.length > 0 && (
          <div
            role="region"
            aria-label="Acciones de pago múltiple"
            className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-accent/60 px-5 py-3 text-sm"
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
                <Layers className="h-3.5 w-3.5" />
              </span>
              <span className="font-semibold text-foreground tabular-nums">
                {selectedDocs.length}{" "}
                {selectedDocs.length === 1 ? "factura seleccionada" : "facturas seleccionadas"}
              </span>
              <span className="text-muted-foreground">{"·"}</span>
              <span className="text-muted-foreground">
                {"Total: "}
                <strong className="font-semibold text-primary tabular-nums">
                  {formatMoney(selectedTotalBalance)}
                </strong>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 rounded-xl bg-card"
                onClick={() => setSelectedIds(new Set())}
              >
                <X className="h-3.5 w-3.5" />
                {"Limpiar"}
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-9 rounded-xl font-semibold shadow-sm"
                onClick={() => setPayingDocIds(selectedDocs.map((d) => d.id))}
              >
                {`${verb} ${selectedDocs.length} ${selectedDocs.length === 1 ? "factura" : "facturas"} (${formatMoney(selectedTotalBalance)})`}
              </Button>
            </div>
          </div>
        )}

        {rows.length === 0 ? (
          debtFreeMatches.items.length > 0 ? (
            <div data-testid="cxc-debt-free-results" className="divide-y divide-border border-t border-border">
              {debtFreeMatches.items.map(({ party, openingDebt, hasOpeningDebt, paidCount }) => {
                const details = [party.phone, party.rnc && `RNC ${party.rnc}`].filter(Boolean).join(" · ");
                return (
                  <div
                    key={party.id}
                    data-debt-free-party={party.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className={cn(
                        "flex h-8 w-8 shrink-0 items-center justify-center rounded-xl",
                        hasOpeningDebt
                          ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                          : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                      )}>
                        <CircleCheck className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate font-medium text-foreground">{party.name}</p>
                        <p className="truncate text-xs text-muted-foreground">
                          {hasOpeningDebt
                            ? `${details ? `${details} · ` : ""}Sin facturas pendientes en este POS`
                            : details || "Sin facturas pendientes"}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {hasOpeningDebt ? (
                        <span className="inline-flex items-center rounded-full border border-amber-500/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-700 tabular-nums dark:text-amber-400">
                          {`Saldo de apertura: ${formatMoney(openingDebt)}`}
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-full border border-emerald-600/40 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                          {"Cliente sin deuda"}
                        </span>
                      )}
                      {paidCount > 0 && !showPaid && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 rounded-lg px-2.5 text-xs"
                          onClick={() => {
                            setBucket("all");
                            setPartyId(String(party.id));
                            setShowPaid(true);
                          }}
                        >
                          {`Ver saldadas (${paidCount})`}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
              {debtFreeMatches.total > debtFreeMatches.items.length && (
                <p className="px-5 py-2 text-xs text-muted-foreground">
                  {`Mostrando ${debtFreeMatches.items.length} de ${debtFreeMatches.total} clientes sin facturas pendientes. Escribe más letras para precisar.`}
                </p>
              )}
            </div>
          ) : (
            <EmptyState
              icon={CircleCheck}
              title={unavailable ? "Conciliación pendiente" : readOnly ? "Sin ventas a crédito registradas" : "Todo al día"}
              description={unavailable ? "Los históricos se conservan. Todavía no hay un saldo conciliado para mostrar." : readOnly ? "Los saldos de apertura se consultan en Clientes. Esta tabla muestra las ventas a crédito del sistema nuevo." : "No hay documentos pendientes con estos filtros."}
            />
          )
        ) : (
          <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[940px] text-sm">
              <thead>
                <tr className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                  {canMultiSelect && (
                    <th className="w-12 py-2 pl-4 pr-2 text-center align-middle">
                      <div className="flex items-center justify-center">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={allVisibleSelected ? true : someVisibleSelected ? "mixed" : false}
                          disabled={selectableVisible.length === 0}
                          onClick={toggleAllVisible}
                          aria-label="Seleccionar todas las facturas pendientes visibles"
                          style={{ borderRadius: 5 }}
                          className={cn(
                            "flex h-[18px] w-[18px] items-center justify-center border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40",
                            allVisibleSelected || someVisibleSelected
                              ? "border-primary bg-primary text-primary-foreground shadow-sm"
                              : "border-input bg-card hover:border-foreground/40",
                          )}
                        >
                          {allVisibleSelected ? (
                            <Check className="h-3.5 w-3.5 stroke-[2.5]" />
                          ) : someVisibleSelected ? (
                            <Minus className="h-3.5 w-3.5 stroke-[2.5]" />
                          ) : null}
                        </button>
                      </div>
                    </th>
                  )}
                  <th className={cn("py-2 font-medium", canMultiSelect ? "px-2" : "px-5")}>{"Documento"}</th>
                  <th className="px-3 py-2 font-medium">{partyLabel}</th>
                  <th className="px-3 py-2 font-medium">{"Vence"}</th>
                  <th className="px-3 py-2 font-medium">{"Estado"}</th>
                  <th className="px-3 py-2 text-right font-medium">
                    {"Monto"}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {"Abonado"}
                  </th>
                  <th className="px-3 py-2 text-right font-medium">
                    {"Balance"}
                  </th>
                  <th className="px-5 py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((d) => {
                  const bal = balanceOf(d);
                  const pendingDays = bal > 0 && (showPendingDays || verb === "Pagar") ? daysSinceIssued(d, renderNow, renderToday) : null;
                  const days = d.dueDate ? daysOverdue(d, renderNow, renderToday) : 0;
                  const b = bucketFromDays(days);
                  const isSelected = selectedIds.has(d.id);
                  return (
                    <tr
                      className={cn(
                        "border-b border-border last:border-0 hover:bg-muted/30",
                        isSelected && "bg-accent/40 hover:bg-accent/55",
                      )}
                      key={d.id}
                    >
                      {canMultiSelect && (
                        <td className="w-12 py-1.5 pl-4 pr-2 text-center align-middle">
                          <div className="flex items-center justify-center">
                            {bal > 0 ? (
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={isSelected}
                                onClick={() => toggleRowSelection(d.id)}
                                aria-label={`Seleccionar factura ${d.document}`}
                                style={{ borderRadius: 5 }}
                                className={cn(
                                  "flex h-[18px] w-[18px] items-center justify-center border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                  isSelected
                                    ? "border-primary bg-primary text-primary-foreground shadow-sm"
                                    : "border-input bg-card hover:border-foreground/40",
                                )}
                              >
                                {isSelected && <Check className="h-3.5 w-3.5 stroke-[2.5]" />}
                              </button>
                            ) : (
                              <span className="inline-block h-[18px] w-[18px]" />
                            )}
                          </div>
                        </td>
                      )}
                      <td className={cn("py-1.5 align-middle", canMultiSelect ? "px-2" : "px-5")}>
                        {onViewDocument ? (
                          <button
                            type="button"
                            className="group text-left"
                            onClick={() => onViewDocument(d)}
                            title={`Ver desglose completo de ${d.document}`}
                            aria-label={`Ver detalle de factura ${d.document}`}
                          >
                            <p className="inline-flex items-center gap-1 font-semibold text-primary group-hover:underline">
                              <span>{d.document}</span>
                              <Eye className="h-3.5 w-3.5 shrink-0 opacity-75 group-hover:opacity-100" />
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {"Emitida "}
                              {formatDate(d.date)}
                            </p>
                          </button>
                        ) : (
                          <>
                            <p className="font-medium">{d.document}</p>
                            <p className="text-xs text-muted-foreground">
                              {"Emitida "}
                              {formatDate(d.date)}
                            </p>
                          </>
                        )}
                      </td>
                      <td className="max-w-[220px] truncate px-3 py-1.5">
                        {partyName(d.partyId)}
                      </td>
                      <td className="px-3 py-1.5 text-muted-foreground">
                        {d.dueDate ? formatDate(d.dueDate) : "Sin vencimiento registrado"}
                      </td>
                      <td className="px-3 py-1.5">
                        {bal === 0 ? (
                          <span className="rounded-full border border-emerald-600/40 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                            {"Saldada"}
                          </span>
                        ) : !d.dueDate ? (
                          <span className="text-xs text-muted-foreground">{"Pendiente"}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs">
                            <span
                              className={cn(
                                "h-2 w-2 rounded-full",
                                BUCKET_STYLE[b].dot,
                              )}
                            />
                            {days === 0
                              ? "Vence hoy"
                              : days < 0
                                ? `Vence en ${Math.abs(days)} ${Math.abs(days) === 1 ? "día" : "días"}`
                                : `${days} ${days === 1 ? "día vencida" : "días vencida"}`}
                          </span>
                        )}
                        {bal > 0 && pendingDays !== null && (
                          <span className="block text-[11px] text-muted-foreground tabular-nums">
                            {pendingDays === 0 ? "Hoy (0 días pendiente)" : pendingDays === 1 ? "1 día pendiente" : `${pendingDays} días pendiente`}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
                        <span>{formatMoney(d.amount)}</span>
                        {(d.discount ?? 0) > 0 && (
                          <p className="text-[11px] text-primary/80">
                            {`Incl. desc. −${formatMoney(d.discount)}`}
                          </p>
                        )}
                        {(d.adjustment ?? 0) !== 0 && (
                          <p className="text-[11px] text-primary/80">
                            {d.adjustment < 0
                              ? `Incl. desc. −${formatMoney(Math.abs(d.adjustment))}`
                              : `Incl. aj. +${formatMoney(d.adjustment)}`}
                          </p>
                        )}
                        {(d.returnedCredit ?? 0) > 0 && (
                          <p className="text-[11px] text-amber-700 dark:text-amber-400">
                            {`Dev. −${formatMoney(d.returnedCredit)}`}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-muted-foreground">
                        {(d.payments?.length ?? 0) > 0 ? (
                          <button
                            type="button"
                            className="inline-flex flex-col items-end text-right hover:text-foreground hover:underline"
                            onClick={() => setHistoryDocId(d.id)}
                            title={`Ver historial de abonos de ${d.document}`}
                          >
                            <span className="font-medium text-foreground">{formatMoney(d.paid)}</span>
                            <span className="text-[11px] text-muted-foreground">
                              {d.payments.length} {d.payments.length === 1 ? "abono" : "abonos"}
                            </span>
                          </button>
                        ) : (
                          formatMoney(d.paid)
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right font-semibold tabular-nums">
                        {formatMoney(bal)}
                      </td>
                      <td className="px-5 py-1.5 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {(d.payments?.length ?? 0) > 0 && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground hover:bg-muted hover:text-foreground"
                              onClick={() => setHistoryDocId(d.id)}
                              title={`Ver abonos de ${d.document}`}
                              aria-label={`Ver abonos de ${d.document}`}
                            >
                              <History className="h-4 w-4" />
                            </Button>
                          )}
                          {canReturn && onReturnDocument && d.hasReturnableItems !== false && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground hover:bg-muted hover:text-foreground"
                              onClick={() => onReturnDocument(d)}
                              title={`Devolver artículos de ${d.document}`}
                              aria-label={`Devolver artículos de ${d.document}`}
                            >
                              <RotateCcw className="h-4 w-4" />
                            </Button>
                          )}
                          {bal > 0 && (
                            <Button
                              size="sm"
                              data-row-primary-action
                              className="rounded-lg"
                              disabled={readOnly || unavailable}
                              onClick={() => setPayingDocIds([d.id])}
                            >
                              {verb}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {debtFreeMatches.items.length > 0 && (
            <div data-testid="cxc-debt-free-results" className="border-t border-border bg-muted/25 px-5 py-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {debtFreeMatches.total === 1
                  ? "Otro cliente coincidente sin facturas pendientes"
                  : debtFreeMatches.total > debtFreeMatches.items.length
                    ? `Otros clientes coincidentes sin facturas pendientes (mostrando ${debtFreeMatches.items.length} de ${debtFreeMatches.total})`
                    : `Otros clientes coincidentes sin facturas pendientes (${debtFreeMatches.total})`}
              </p>
              <div className="flex flex-wrap gap-2">
                {debtFreeMatches.items.map(({ party, openingDebt, hasOpeningDebt, paidCount }) => (
                  <div
                    key={party.id}
                    data-debt-free-party={party.id}
                    className="inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-1.5 text-xs"
                  >
                    <span className="truncate font-medium text-foreground">{party.name}</span>
                    {hasOpeningDebt ? (
                      <span className="shrink-0 rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 tabular-nums dark:text-amber-400">
                        {`Saldo apertura: ${formatMoney(openingDebt)}`}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full border border-emerald-600/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                        {"Cliente sin deuda"}
                      </span>
                    )}
                    {paidCount > 0 && !showPaid && (
                      <button
                        type="button"
                        onClick={() => {
                          setBucket("all");
                          setPartyId(String(party.id));
                          setShowPaid(true);
                        }}
                        className="shrink-0 text-[11px] font-medium text-primary hover:underline"
                      >
                        {`Ver saldadas (${paidCount})`}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3 text-xs text-muted-foreground">
          <span>
            {rows.length}
            {" documentos"}
            {totalPages > 1 ? ` · Página ${safePage} de ${totalPages}` : ""}
          </span>
          <div className="flex items-center gap-3">
            {totalPages > 1 && (
              <div className="flex items-center gap-1.5">
                <Button type="button" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                  {"Anterior"}
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" disabled={safePage >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
                  {"Siguiente"}
                </Button>
              </div>
            )}
            <span>
              {"Balance filtrado: "}
              <span className="font-semibold text-foreground">
                {unavailable ? "Pendiente" : formatMoney(filteredBalance)}
              </span>
            </span>
          </div>
        </div>
      </section>

      <PaymentDialog
        docs={activePayingDocs}
        partyName={activePayingDocs.length === 1 ? partyName(activePayingDocs[0].partyId) : ""}
        partyNameForDoc={(d) => partyName(d.partyId)}
        partyLabel={partyLabel}
        verb={verb}
        operational={operational}
        cashOpen={cashOpen}
        canReturn={canReturn}
        onRequestReturn={onReturnDocument}
        onOpenChange={(o) => !o && setPayingDocIds([])}
        onConfirm={async ({
          amount,
          cashAmount,
          centsAdjustment,
          method,
          reference,
          note,
          allocations,
          isMulti,
          retryAction,
          recordedPreviousBalance,
        }) => {
          if (!allocations.length) return;
          const previousBalance = recordedPreviousBalance ?? allocations.reduce((s, a) => s + a.previousBalance, 0);
          const remainingAfter = Math.max(0, Math.round((previousBalance - amount) * 100) / 100);
          const distinctParties = [...new Set(allocations.map((a) => partyName(a.doc.partyId)))];
          const confirmedParty = distinctParties.length === 1
            ? distinctParties[0]
            : `${distinctParties.length} ${partyLabel.toLowerCase() === "suplidor" ? "suplidores" : `${partyLabel.toLowerCase()}s`}`;
          const batchId = isMulti ? `LOTE-${crypto.randomUUID().slice(0, 8).toUpperCase()}` : "";

          const receiptData = {
            verb,
            partyLabel,
            partyName: confirmedParty,
            document: isMulti
              ? `${allocations.length} facturas`
              : allocations[0].doc.document,
            date: new Date().toISOString(),
            method,
            reference: reference || "",
            note: note || "",
            amount,
            centsAdjustment: centsAdjustment || 0,
            docAmount: isMulti ? undefined : allocations[0].doc.amount,
            previousBalance,
            remainingAfter,
            ...(isMulti
              ? {
                  items: allocations.map((a) => ({
                    id: a.doc.id,
                    document: a.doc.document,
                    amount: a.amount,
                    previousBalance: a.previousBalance,
                    remainingAfter: a.remainingAfter,
                  })),
                }
              : {}),
          };

          if (retryAction) {
            await retryAction();
          } else if (isMulti && onPayBatch) {
            await onPayBatch({
              allocations,
              method,
              centsAdjustment,
              reference,
              note,
              batchId,
            });
          } else if (isMulti) {
            for (const entry of allocations) {
              await onPay(entry.doc, entry.amount, method, note, { centsAdjustment: 0, reference });
            }
          } else {
            await onPay(allocations[0].doc, allocations[0].amount, method, note, {
              centsAdjustment,
              reference,
            });
          }

          if (verb === "Cobrar") {
            maybeAutoOpenDrawer();
          }

          const paidIds = new Set(allocations.map((a) => a.doc.id));
          setSelectedIds((prev) => {
            if (prev.size === 0) return prev;
            const next = new Set(prev);
            for (const id of paidIds) next.delete(id);
            return next;
          });

          const cashSummary = method === "efectivo" && centsAdjustment !== 0
            ? ` · efectivo ${formatCashMoney(cashAmount)}`
            : method === "efectivo"
              ? " · reflejado en caja"
              : method === "cheque" && reference
                ? ` · Cheque ${reference}`
                : "";

          const toastId = `account-payment-toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const receiptWithToast = { ...receiptData, _toastId: toastId };

          ue.success(
            isMulti
              ? (verb === "Cobrar" ? `Cobro múltiple registrado (${allocations.length} facturas)` : `Pago múltiple registrado (${allocations.length} facturas)`)
              : (verb === "Cobrar" ? "Cobro registrado" : "Pago registrado"),
            {
              id: toastId,
              duration: Infinity,
              closeButton: true,
              description: `${isMulti ? `${allocations.length} facturas` : allocations[0].doc.document} · ${formatMoney(amount)}${cashSummary}`,
              action: {
                label: "Imprimir recibo",
                onClick: (event) => {
                  event?.preventDefault?.();
                  setPaymentReceipt(receiptWithToast);
                },
              },
            },
          );
          setPayingDocIds([]);
        }}
      />

      <AccountPaymentsDialog
        doc={activeHistoryDoc}
        partyName={activeHistoryDoc ? partyName(activeHistoryDoc.partyId) : ""}
        partyLabel={partyLabel}
        verb={verb}
        open={Boolean(activeHistoryDoc)}
        onOpenChange={(open) => { if (!open) setHistoryDocId(null); }}
        onPrintPayment={(payment) => {
          if (!activeHistoryDoc) return;
          const doc = activeHistoryDoc;
          setHistoryDocId(null);
          setPaymentReceipt({
            verb,
            partyLabel,
            partyName: partyName(doc.partyId),
            document: doc.document,
            paymentId: payment.id ?? null,
            date: payment.date,
            method: payment.method,
            reference: payment.reference || "",
            note: payment.note || "",
            amount: payment.amount,
            centsAdjustment: payment.centsAdjustment ?? 0,
            docAmount: doc.amount,
            previousBalance: payment.previousBalance,
            remainingAfter: payment.remainingAfter,
            isReprint: true,
          });
        }}
      />
      <RecentPaymentReceiptsDialog
        open={recentReceiptsOpen}
        onOpenChange={setRecentReceiptsOpen}
        docs={docs}
        partyName={partyName}
        partyLabel={partyLabel}
        verb={verb}
        onSelectReceipt={(selected) => {
          setRecentReceiptsOpen(false);
          setPaymentReceipt(selected ? { ...selected, isReprint: true } : null);
        }}
      />
      <PaymentReceiptDialog
        receipt={paymentReceipt}
        business={business}
        printFormat={printFormat}
        footer={ticketFooter}
        open={Boolean(paymentReceipt)}
        onOpenChange={(open) => { if (!open) setPaymentReceipt(null); }}
        onPrinted={(printedReceipt) => {
          if (printedReceipt?._toastId) {
            ue.dismiss(printedReceipt._toastId);
          }
        }}
      />
    </div>
  );
}
export { AccountsView };
