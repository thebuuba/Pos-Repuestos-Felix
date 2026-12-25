import { useEffect, useMemo, useState } from "react";
import { APP_BRAND } from "../../lib/brand.js";
import { Barcode, Minus, Plus, Printer, Search, Trash2 } from "lucide-react";
import { toast as ue } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import {
  BARCODE_LABEL_PRESETS,
  normalizeBarcodeLabelSettings,
  printBarcodeLabels,
  readBarcodeLabelSettings,
  writeBarcodeLabelSettings,
} from "../../data/barcode-labels.js";
import { renderCode128Svg, sanitizeBarcodeText } from "../../lib/barcode-code128.js";
import { formatNumber, formatUnitMoney } from "../../lib/format.js";
import { searchTopProducts } from "../../data/product-search.js";
import { ConfirmDialog } from "./confirm-dialog.jsx";

function normalizeQueueEntry(raw) {
  const code = sanitizeBarcodeText(raw?.code ?? raw?.codigo ?? "");
  if (!code) return null;
  const qty = Math.max(1, Math.min(500, Math.round(Number(raw?.copies ?? raw?.quantity ?? 1) || 1)));
  return {
    id: raw?.id ?? code,
    code,
    name: raw?.name ?? raw?.nombre ?? code,
    reference: raw?.reference ?? raw?.referencia ?? "",
    price: raw?.price ?? raw?.pricesExact?.p1 ?? raw?.prices?.p1 ?? raw?.precio1 ?? null,
    copies: qty,
    copiesText: String(qty),
    selected: raw?.selected !== false,
  };
}

export function BarcodeLabelsDialog({
  open,
  onOpenChange,
  initialItems = [],
  products = [],
  businessName = APP_BRAND.name,
  title = "Imprimir códigos de barras",
}) {
  const [config, setConfig] = useState(() => readBarcodeLabelSettings());
  const [queue, setQueue] = useState([]);
  const [previewCode, setPreviewCode] = useState("");
  const [search, setSearch] = useState("");
  const [pendingRemove, setPendingRemove] = useState(null);

  useEffect(() => {
    if (!open) {
      setPendingRemove(null);
      return;
    }
    setConfig(readBarcodeLabelSettings());
    setSearch("");
    const normalized = [];
    const seen = new Set();
    for (const item of initialItems) {
      const entry = normalizeQueueEntry(item);
      if (!entry) continue;
      const key = entry.code.toLowerCase();
      if (seen.has(key)) {
        const existing = normalized.find((row) => row.code.toLowerCase() === key);
        if (existing) {
          existing.copies = Math.min(500, existing.copies + entry.copies);
          existing.copiesText = String(existing.copies);
        }
      } else {
        seen.add(key);
        normalized.push(entry);
      }
    }
    setQueue(normalized);
    setPreviewCode(normalized[0]?.code ?? "");
  }, [open, initialItems]);

  const matches = useMemo(() => {
    if (!open || !search.trim() || !products.length) return [];
    return searchTopProducts(products, search, 6);
  }, [open, search, products]);

  const addProductToQueue = (product) => {
    const entry = normalizeQueueEntry({
      id: product.id,
      code: product.code,
      name: product.name,
      reference: product.reference,
      price: product.pricesExact?.p1 ?? product.prices?.p1,
      copies: 1,
    });
    if (!entry) {
      ue.warning("Este artículo no tiene un código válido para código de barras.");
      return;
    }
    setQueue((prev) => {
      const idx = prev.findIndex((row) => row.code.toLowerCase() === entry.code.toLowerCase());
      if (idx >= 0) {
        return prev.map((row, i) => {
          if (i !== idx) return row;
          const nextCopies = Math.min(500, row.copies + 1);
          return { ...row, copies: nextCopies, copiesText: String(nextCopies), selected: true };
        });
      }
      return [entry, ...prev];
    });
    setPreviewCode(entry.code);
    setSearch("");
  };

  const toggleSelected = (code) => {
    setQueue((prev) =>
      prev.map((row) => (row.code === code ? { ...row, selected: !row.selected } : row)),
    );
    setPreviewCode(code);
  };

  const setAllSelected = (checked) => {
    setQueue((prev) => prev.map((row) => ({ ...row, selected: checked })));
  };

  const setCopies = (code, nextCopies) => {
    const num = Math.max(1, Math.min(500, Math.floor(Number(nextCopies) || 1)));
    setQueue((prev) => prev.map((row) => (row.code === code ? { ...row, copies: num, copiesText: String(num) } : row)));
  };

  const handleCopiesInput = (code, raw) => {
    const clean = String(raw).replace(/[^\d]/g, "").slice(0, 3);
    setQueue((prev) =>
      prev.map((row) => {
        if (row.code !== code) return row;
        if (clean === "") return { ...row, copiesText: "" };
        const parsed = Math.max(1, Math.min(500, Number(clean)));
        return { ...row, copies: parsed, copiesText: clean };
      }),
    );
  };

  const commitCopiesInput = (code) => {
    setQueue((prev) =>
      prev.map((row) => {
        if (row.code !== code) return row;
        const parsed = Math.max(1, Math.min(500, Math.floor(Number(row.copiesText) || row.copies || 1)));
        return { ...row, copies: parsed, copiesText: String(parsed) };
      }),
    );
  };

  const removeEntry = (code) => {
    setQueue((prev) => prev.filter((row) => row.code !== code));
  };

  const handlePresetChange = (presetId) => {
    const found = BARCODE_LABEL_PRESETS.find((p) => p.id === presetId);
    if (!found) return;
    const next = presetId === "custom"
      ? normalizeBarcodeLabelSettings({ ...config, preset: "custom" })
      : normalizeBarcodeLabelSettings({
          ...config,
          preset: found.id,
          mode: found.mode,
          widthMm: found.widthMm,
          heightMm: found.heightMm,
          columns: found.columns,
          gapXMm: found.gapXMm,
          gapYMm: found.gapYMm,
          marginTopMm: found.marginTopMm,
          marginLeftMm: found.marginLeftMm,
        });
    setConfig(writeBarcodeLabelSettings(next));
  };

  const selectedEntries = useMemo(
    () => queue.filter((item) => item.selected),
    [queue],
  );

  const totalLabels = useMemo(
    () => selectedEntries.reduce((sum, item) => sum + (Number(item.copies) || 0), 0),
    [selectedEntries],
  );

  const previewItem = useMemo(
    () => queue.find((item) => item.code === previewCode) ?? selectedEntries[0] ?? queue[0] ?? null,
    [queue, previewCode, selectedEntries],
  );
  const previewSvg = useMemo(
    () => (previewItem ? renderCode128Svg(previewItem.code, { height: 44, quietZone: 10, className: "barcode-preview-svg" }) : ""),
    [previewItem],
  );

  const printEntries = (entriesToPrint) => {
    const normalized = entriesToPrint
      .map((entry) => ({
        ...entry,
        copies: Math.max(1, Math.min(500, Math.floor(Number(entry.copiesText) || entry.copies || 1))),
      }))
      .filter((entry) => entry.copies > 0);
    if (!normalized.length) {
      ue.warning("Selecciona al menos un artículo para imprimir etiquetas.");
      return;
    }
    try {
      printBarcodeLabels({
        entries: normalized,
        config,
        businessName,
      });
    } catch (err) {
      ue.error(err?.message || "No se pudo abrir la impresión de etiquetas.");
    }
  };

  const handlePrint = () => {
    printEntries(selectedEntries);
  };

  return (
    <>
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-w-2xl flex-col gap-0 overflow-hidden rounded-2xl p-0"
        style={{ width: "calc(100vw - 1.5rem)", maxHeight: "calc(100dvh - 1.5rem)" }}
      >
        <DialogHeader className="border-b border-border px-5 py-4 text-left sm:px-6">
          <div className="flex items-center gap-2.5 pr-8">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <Barcode className="h-4 w-4" />
            </div>
            <div>
              <DialogTitle className="text-base font-semibold">{title}</DialogTitle>
              <DialogDescription className="text-xs">
                {`Formato activo: ${config.widthMm} × ${config.heightMm} mm (${config.mode === "sheet" ? `Hoja Carta ${config.columns} col.` : "Rollo térmico"}) · Code 128`}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 sm:px-6">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="barcode-dialog-preset" className="mb-1 block text-xs font-medium text-muted-foreground">
                {"Formato de etiqueta"}
              </label>
              <Select value={config.preset} onValueChange={handlePresetChange}>
                <SelectTrigger id="barcode-dialog-preset" className="h-10 rounded-xl bg-card">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BARCODE_LABEL_PRESETS.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {products.length > 0 && (
              <div className="relative">
                <label htmlFor="barcode-dialog-search" className="mb-1 block text-xs font-medium text-muted-foreground">
                  {"Agregar otro artículo a la tanda"}
                </label>
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    id="barcode-dialog-search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Buscar por código o nombre…"
                    className="h-10 rounded-xl pl-9"
                  />
                </div>
                {matches.length > 0 && (
                  <ul className="absolute left-0 right-0 top-full z-40 mt-1 max-h-52 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-lg">
                    {matches.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          onClick={() => addProductToQueue(p)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-muted"
                        >
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {p.name}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                            {`Exist. ${formatNumber(p.stock)} · Mín. ${formatNumber(p.minStock ?? 0)}`}
                          </span>
                          <span className="shrink-0 font-mono text-muted-foreground">{p.code}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          {previewItem && (
            <div className="flex flex-col items-center rounded-2xl border border-border bg-muted/35 p-3.5 text-center">
              <p className="mb-2 text-[11px] font-medium text-muted-foreground">
                {"Vista previa de etiqueta"}
              </p>
              <div
                className="barcode-preview-card"
                style={{ width: "220px", minHeight: "88px" }}
                data-testid="barcode-dialog-preview"
              >
                {config.showBusiness && (
                  <p className="barcode-preview-biz">{businessName}</p>
                )}
                {config.showName && (
                  <p className="barcode-preview-name">{previewItem.name}</p>
                )}
                <div
                  className="barcode-preview-bars"
                  dangerouslySetInnerHTML={{ __html: previewSvg }}
                />
                {(config.showCodeText || config.showReference || config.showPrice) && (
                  <div className="barcode-preview-foot">
                    {config.showCodeText && (
                      <span className="font-mono font-bold">{previewItem.code}</span>
                    )}
                    {config.showReference && previewItem.reference && (
                      <span>{`Ref: ${previewItem.reference}`}</span>
                    )}
                    {config.showPrice && previewItem.price != null && Number(previewItem.price) > 0 && (
                      <span className="font-bold">{formatUnitMoney(previewItem.price)}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {queue.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
              {"Busca y agrega artículos arriba para armar la tanda de etiquetas."}
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-border">
              {queue.length > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3.5 py-2 text-xs">
                  <span className="font-medium text-muted-foreground tabular-nums">
                    {`${selectedEntries.length} de ${queue.length} seleccionados`}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 rounded-lg px-2 text-xs"
                      onClick={() => setAllSelected(true)}
                      disabled={selectedEntries.length === queue.length}
                    >
                      {"Todos"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 rounded-lg px-2 text-xs"
                      onClick={() => setAllSelected(false)}
                      disabled={selectedEntries.length === 0}
                    >
                      {"Ninguno"}
                    </Button>
                  </div>
                </div>
              )}
              <ul className="divide-y divide-border" data-arrow-list>
                {queue.map((entry) => (
                  <li
                    key={entry.code}
                    data-arrow-row
                    className={`flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 transition-opacity ${entry.selected ? "" : "opacity-60"}`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={entry.selected}
                        onChange={() => toggleSelected(entry.code)}
                        aria-label={`Seleccionar ${entry.code}`}
                        className="h-4 w-4 shrink-0 cursor-pointer rounded border-border"
                        style={{ accentColor: "hsl(var(--primary))" }}
                      />
                      <button
                        type="button"
                        onClick={() => setPreviewCode(entry.code)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="truncate text-sm font-medium text-foreground">{entry.name}</p>
                        <p className="font-mono text-xs text-muted-foreground">
                          {entry.code}
                          {entry.reference ? ` · Ref. ${entry.reference}` : ""}
                        </p>
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="flex h-9 items-center overflow-hidden rounded-lg border border-border bg-card">
                        <button
                          type="button"
                          onClick={() => setCopies(entry.code, entry.copies - 1)}
                          className="flex h-full w-8 items-center justify-center text-muted-foreground hover:text-foreground"
                          aria-label={`Restar copias de ${entry.code}`}
                        >
                          <Minus className="h-3.5 w-3.5" />
                        </button>
                        <input
                          type="number"
                          min="1"
                          max="500"
                          data-arrow-col="copies"
                          aria-label={`Copias de ${entry.code}`}
                          value={entry.copiesText ?? String(entry.copies)}
                          onChange={(e) => handleCopiesInput(entry.code, e.target.value)}
                          onBlur={() => commitCopiesInput(entry.code)}
                          className="h-full w-12 bg-transparent text-center text-sm font-semibold tabular-nums outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setCopies(entry.code, entry.copies + 1)}
                          className="flex h-full w-8 items-center justify-center text-muted-foreground hover:text-foreground"
                          aria-label={`Sumar copias de ${entry.code}`}
                        >
                          <Plus className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => printEntries([entry])}
                        aria-label={`Imprimir solo ${entry.code}`}
                        title="Imprimir solo este artículo"
                      >
                        <Printer className="h-4 w-4" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8 text-muted-foreground hover:bg-accent hover:text-primary"
                        onClick={() => setPendingRemove(entry)}
                        aria-label={`Quitar ${entry.code}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-4 sm:px-6">
          <p className="text-xs text-muted-foreground tabular-nums">
            {totalLabels === 1 ? "1 etiqueta en total" : `${totalLabels} etiquetas en total`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-10 rounded-xl bg-card"
              onClick={() => onOpenChange(false)}
            >
              {"Cerrar"}
            </Button>
            <Button
              type="button"
              className="h-10 rounded-xl"
              disabled={!selectedEntries.length || totalLabels <= 0}
              onClick={handlePrint}
            >
              <Printer className="h-4 w-4" />
              {`Imprimir etiquetas (${totalLabels})`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
    <ConfirmDialog
      open={Boolean(pendingRemove)}
      onOpenChange={(next) => {
        if (!next) setPendingRemove(null);
      }}
      title="¿Quitar etiqueta de la lista?"
      description={`Se quitará "${pendingRemove?.name ?? pendingRemove?.code ?? ""}" de la tanda de etiquetas.`}
      onConfirm={() => {
        if (pendingRemove) removeEntry(pendingRemove.code);
      }}
    />
    </>
  );
}
