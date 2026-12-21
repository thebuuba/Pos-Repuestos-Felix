import { useMemo, useState } from "react";
import { Barcode, Printer, Save } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Switch } from "../ui/switch.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import {
  BARCODE_LABEL_PRESETS,
  normalizeBarcodeLabelSettings,
  printBarcodeLabels,
  readBarcodeLabelSettings,
  writeBarcodeLabelSettings,
} from "../../data/barcode-labels.js";
import { renderCode128Svg } from "../../lib/barcode-code128.js";
import { formatUnitMoney } from "../../lib/format.js";
import { APP_BRAND } from "../../lib/brand.js";

const SAMPLE_ITEM = {
  code: "RF-10025",
  reference: "CR8E",
  name: "Bujía NGK Original",
  price: 250,
  copies: 1,
};

export function BarcodeLabelSettings({ businessName = APP_BRAND.name, className = "" }) {
  const [config, setConfig] = useState(() => readBarcodeLabelSettings());
  const [dimDraft, setDimDraft] = useState(() => ({
    widthMm: String(config.widthMm),
    heightMm: String(config.heightMm),
    columns: String(config.columns),
  }));

  const syncDraftFrom = (next) => {
    setDimDraft({
      widthMm: String(next.widthMm),
      heightMm: String(next.heightMm),
      columns: String(next.columns),
    });
  };

  const update = (patch) => {
    setConfig((prev) => normalizeBarcodeLabelSettings({ ...prev, ...patch }));
  };

  const handleDimChange = (field, raw) => {
    setDimDraft((prev) => ({ ...prev, [field]: raw }));
    const num = Number(raw);
    if (!Number.isFinite(num) || raw.trim() === "") return;
    if (field === "widthMm" && num >= 20 && num <= 120) update({ widthMm: num });
    if (field === "heightMm" && num >= 12 && num <= 100) update({ heightMm: num });
    if (field === "columns" && num >= 1 && num <= 6) update({ columns: Math.round(num) });
  };

  const commitDims = () => {
    const next = normalizeBarcodeLabelSettings({
      ...config,
      widthMm: dimDraft.widthMm === "" ? config.widthMm : dimDraft.widthMm,
      heightMm: dimDraft.heightMm === "" ? config.heightMm : dimDraft.heightMm,
      columns: dimDraft.columns === "" ? config.columns : dimDraft.columns,
    });
    setConfig(next);
    syncDraftFrom(next);
    return next;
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
    setConfig(next);
    syncDraftFrom(next);
  };

  const handleSave = () => {
    const committed = commitDims();
    const saved = writeBarcodeLabelSettings(committed);
    setConfig(saved);
    syncDraftFrom(saved);
    ue.success("Configuración de etiquetas guardada en este equipo");
  };

  const handleTestPrint = () => {
    const committed = commitDims();
    const saved = writeBarcodeLabelSettings(committed);
    setConfig(saved);
    syncDraftFrom(saved);
    try {
      printBarcodeLabels({
        entries: [SAMPLE_ITEM],
        config: saved,
        businessName,
      });
    } catch (err) {
      ue.error(err?.message || "No se pudo abrir la impresión de prueba.");
    }
  };

  const sampleSvg = useMemo(
    () => renderCode128Svg(SAMPLE_ITEM.code, { height: 44, quietZone: 10, className: "barcode-preview-svg" }),
    [],
  );

  const previewWidthPx = Math.min(280, Math.max(170, Math.round(config.widthMm * 3.8)));
  const previewHeightPx = Math.min(160, Math.max(82, Math.round(config.heightMm * 3.6)));

  return (
    <SectionCard
      title="Etiquetas de códigos de barras (este equipo)"
      description="Configura el formato de etiqueta (rollo térmico o hoja Carta) y qué datos imprimir al etiquetar artículos desde Inventario o Compras."
      icon={Barcode}
      className={className}
    >
      <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_310px]">
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Formato de etiqueta / impresora" htmlFor="barcode-preset" className="sm:col-span-2">
              <Select value={config.preset} onValueChange={handlePresetChange}>
                <SelectTrigger id="barcode-preset" className={inputClass}>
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
            </Field>

            {config.preset === "custom" && (
              <>
                <Field label="Tipo de papel" htmlFor="barcode-custom-mode">
                  <Select value={config.mode} onValueChange={(mode) => update({ mode })}>
                    <SelectTrigger id="barcode-custom-mode" className={inputClass}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="roll">{"Rollo térmico (1 etiqueta por corte)"}</SelectItem>
                      <SelectItem value="sheet">{"Hoja Carta (varias etiquetas por página)"}</SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Ancho (mm)" htmlFor="barcode-width-mm">
                  <Input
                    id="barcode-width-mm"
                    type="number"
                    min="20"
                    max="120"
                    step="0.5"
                    className={inputClass}
                    value={dimDraft.widthMm}
                    onChange={(e) => handleDimChange("widthMm", e.target.value)}
                    onBlur={commitDims}
                  />
                </Field>
                <Field label="Alto (mm)" htmlFor="barcode-height-mm">
                  <Input
                    id="barcode-height-mm"
                    type="number"
                    min="12"
                    max="100"
                    step="0.5"
                    className={inputClass}
                    value={dimDraft.heightMm}
                    onChange={(e) => handleDimChange("heightMm", e.target.value)}
                    onBlur={commitDims}
                  />
                </Field>
                {config.mode === "sheet" && (
                  <Field label="Columnas por hoja" htmlFor="barcode-columns">
                    <Input
                      id="barcode-columns"
                      type="number"
                      min="1"
                      max="6"
                      step="1"
                      className={inputClass}
                      value={dimDraft.columns}
                      onChange={(e) => handleDimChange("columns", e.target.value)}
                      onBlur={commitDims}
                    />
                  </Field>
                )}
              </>
            )}
          </div>

          <div className="space-y-2.5 rounded-2xl border border-border bg-muted/35 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {"Datos visibles en cada etiqueta"}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-sm">
                <span>{"Código debajo de las barras"}</span>
                <Switch checked={config.showCodeText} onCheckedChange={(v) => update({ showCodeText: v })} />
              </label>
              <label className="flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-sm">
                <span>{"Nombre del repuesto"}</span>
                <Switch checked={config.showName} onCheckedChange={(v) => update({ showName: v })} />
              </label>
              <label className="flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-sm">
                <span>{"Precio 1 (RD$)"}</span>
                <Switch checked={config.showPrice} onCheckedChange={(v) => update({ showPrice: v })} />
              </label>
              <label className="flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-sm">
                <span>{"Referencia"}</span>
                <Switch checked={config.showReference} onCheckedChange={(v) => update({ showReference: v })} />
              </label>
              <label className="flex items-center justify-between gap-3 rounded-xl bg-card px-3 py-2 text-sm sm:col-span-2">
                <span>{`Nombre del negocio (${businessName})`}</span>
                <Switch checked={config.showBusiness} onCheckedChange={(v) => update({ showBusiness: v })} />
              </label>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button type="button" className="rounded-xl" onClick={handleSave}>
              <Save className="h-4 w-4" />
              {"Guardar formato"}
            </Button>
            <Button type="button" variant="outline" className="rounded-xl bg-card" onClick={handleTestPrint}>
              <Printer className="h-4 w-4" />
              {"Imprimir etiqueta de prueba"}
            </Button>
          </div>
        </div>

        <div className="flex flex-col items-center justify-center rounded-2xl border border-border bg-muted/35 p-4 text-center">
          <p className="mb-3 text-xs font-medium text-muted-foreground">
            {`Vista previa (${config.widthMm} × ${config.heightMm} mm · Code 128)`}
          </p>
          <div
            className="barcode-preview-card"
            style={{ width: `${previewWidthPx}px`, minHeight: `${previewHeightPx}px` }}
            data-testid="barcode-settings-preview"
          >
            {config.showBusiness && (
              <p className="barcode-preview-biz">{businessName}</p>
            )}
            {config.showName && (
              <p className="barcode-preview-name">{SAMPLE_ITEM.name}</p>
            )}
            <div
              className="barcode-preview-bars"
              dangerouslySetInnerHTML={{ __html: sampleSvg }}
            />
            {(config.showCodeText || config.showReference || config.showPrice) && (
              <div className="barcode-preview-foot">
                {config.showCodeText && (
                  <span className="font-mono font-bold">{SAMPLE_ITEM.code}</span>
                )}
                {config.showReference && (
                  <span>{`Ref: ${SAMPLE_ITEM.reference}`}</span>
                )}
                {config.showPrice && (
                  <span className="font-bold">{formatUnitMoney(SAMPLE_ITEM.price)}</span>
                )}
              </div>
            )}
          </div>
          <p className="mt-3 text-[11px] text-muted-foreground">
            {config.mode === "sheet"
              ? `Hoja Carta · ${config.columns} columnas por fila`
              : "Rollo térmico · 1 etiqueta por página"}
          </p>
        </div>
      </div>
    </SectionCard>
  );
}
