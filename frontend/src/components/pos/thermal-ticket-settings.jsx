import { useEffect, useMemo, useState } from "react";
import { APP_BRAND } from "../../lib/brand.js";
import { Printer, RotateCcw, SlidersHorizontal } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Input } from "../ui/input.jsx";
import { Button } from "../ui/button.jsx";
import { ReceiptDialog } from "./receipt-dialog.jsx";
import {
  DEFAULT_THERMAL_TICKET,
  loadThermalTicketSettings,
  resetThermalTicketSettings,
  saveThermalTicketSettings,
} from "../../lib/thermal-ticket-settings.js";

const SAMPLE_SALE = {
  invoiceNumber: "F-000601",
  date: new Date("2026-12-01T14:22:00Z"),
  customerName: "Cliente Contado",
  comprobante: "B02",
  condition: "contado",
  paymentLabel: "Efectivo",
  received: 315,
  lines: [
    {
      key: "sample-1",
      quantity: 2,
      unitPrice: 120,
      subtotal: 240,
      product: { code: "33204", name: "BASE FAROL DIRC TRAS MASOTTI" },
    },
  ],
  totals: { subtotal: 203.39, itbis: 36.61, discount: 0, total: 240 },
};

function ThermalTicketSettings({ printFormat = "Térmica 80 mm", business, footer, className = "" }) {
  const [cfg, setCfg] = useState(() => loadThermalTicketSettings());
  const [testOpen, setTestOpen] = useState(false);

  const is58 = printFormat === "Térmica 58 mm";
  const isLetter = printFormat === "Carta (8.5 x 11)";
  const paperMm = is58 ? 58 : 80;
  const headMm = is58 ? 48 : 72;
  const widthKey = is58 ? "width58Mm" : "width80Mm";
  const activeWidthMm = cfg[widthKey];
  const widthMin = is58 ? 38 : 56;
  const widthMax = is58 ? 54 : 78;

  const [drafts, setDrafts] = useState(() => ({
    width: String(cfg[widthKey]),
    fontSizePx: String(cfg.fontSizePx),
    padLeftMm: String(cfg.padLeftMm),
    padRightMm: String(cfg.padRightMm),
  }));

  useEffect(() => {
    setDrafts({
      width: String(cfg[widthKey]),
      fontSizePx: String(cfg.fontSizePx),
      padLeftMm: String(cfg.padLeftMm),
      padRightMm: String(cfg.padRightMm),
    });
  }, [widthKey]);

  useEffect(() => {
    saveThermalTicketSettings(cfg);
  }, [cfg]);

  const update = (patch) => {
    setCfg((prev) => saveThermalTicketSettings({ ...prev, ...patch }));
  };

  const handleDraftChange = (draftField, cfgKey, rawValue, min, max) => {
    setDrafts((prev) => ({ ...prev, [draftField]: rawValue }));
    const trimmed = String(rawValue ?? "").trim();
    if (trimmed === "" || trimmed === "." || trimmed === "-") return;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num >= min && num <= max) {
      update({ [cfgKey]: num });
    }
  };

  const commitDraft = (draftField, cfgKey) => {
    const rawValue = drafts[draftField];
    const next = saveThermalTicketSettings({ ...cfg, [cfgKey]: rawValue });
    setCfg(next);
    setDrafts((prev) => ({ ...prev, [draftField]: String(next[cfgKey]) }));
  };

  const handleDraftKeyDown = (draftField, cfgKey) => (e) => {
    if (e.key === "Enter") commitDraft(draftField, cfgKey);
  };

  const cmTicks = useMemo(() => {
    const out = [];
    for (let cm = 0; cm <= Math.floor(paperMm / 10); cm++) out.push(cm);
    return out;
  }, [paperMm]);

  const headSideMarginMm = (paperMm - headMm) / 2;
  const contentEndMm = headSideMarginMm + activeWidthMm;
  const riskCut = contentEndMm > paperMm - headSideMarginMm + 0.5;

  if (isLetter) return null;

  return (
    <SectionCard
      title="Ajuste del ticket térmico (este equipo)"
      description={`Calibra el ancho imprimible y márgenes para tu impresora ${printFormat}. Se guarda en esta computadora.`}
      icon={SlidersHorizontal}
      className={className}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="rounded-xl bg-card"
            onClick={() => {
              const reset = resetThermalTicketSettings();
              setCfg(reset);
              setDrafts({
                width: String(reset[widthKey]),
                fontSizePx: String(reset.fontSizePx),
                padLeftMm: String(reset.padLeftMm),
                padRightMm: String(reset.padRightMm),
              });
              ue("Ajuste térmico restablecido");
            }}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{"Restablecer"}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            className="rounded-xl"
            onClick={() => setTestOpen(true)}
          >
            <Printer className="h-3.5 w-3.5" />
            <span>{"Imprimir prueba"}</span>
          </Button>
        </div>
      }
    >
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <Field
              label={`Ancho imprimible (mm)`}
              hint={is58 ? `Recomendado: ${DEFAULT_THERMAL_TICKET.width58Mm} mm (papel 58 mm)` : `Recomendado: ${DEFAULT_THERMAL_TICKET.width80Mm} mm (papel 80 mm)`}
            >
              <Input
                type="number"
                step="0.5"
                min={widthMin}
                max={widthMax}
                aria-label="Ancho imprimible del ticket en milímetros"
                value={drafts.width}
                onChange={(e) => handleDraftChange("width", widthKey, e.target.value, widthMin, widthMax)}
                onBlur={() => commitDraft("width", widthKey)}
                onKeyDown={handleDraftKeyDown("width", widthKey)}
                className={inputClass}
              />
            </Field>
            <Field label="Tamaño de letra (px)" hint="Recomendado: 11 px">
              <Input
                type="number"
                step="1"
                min={9}
                max={14}
                aria-label="Tamaño de letra del ticket en píxeles"
                value={drafts.fontSizePx}
                onChange={(e) => handleDraftChange("fontSizePx", "fontSizePx", e.target.value, 9, 14)}
                onBlur={() => commitDraft("fontSizePx", "fontSizePx")}
                onKeyDown={handleDraftKeyDown("fontSizePx", "fontSizePx")}
                className={inputClass}
              />
            </Field>
            <Field label="Margen izquierdo (mm)" hint="Recomendado: 1.5 mm">
              <Input
                type="number"
                step="0.5"
                min={0}
                max={8}
                aria-label="Margen izquierdo del ticket en milímetros"
                value={drafts.padLeftMm}
                onChange={(e) => handleDraftChange("padLeftMm", "padLeftMm", e.target.value, 0, 8)}
                onBlur={() => commitDraft("padLeftMm", "padLeftMm")}
                onKeyDown={handleDraftKeyDown("padLeftMm", "padLeftMm")}
                className={inputClass}
              />
            </Field>
            <Field label="Margen derecho (mm)" hint="Recomendado: 2 mm">
              <Input
                type="number"
                step="0.5"
                min={0}
                max={8}
                aria-label="Margen derecho del ticket en milímetros"
                value={drafts.padRightMm}
                onChange={(e) => handleDraftChange("padRightMm", "padRightMm", e.target.value, 0, 8)}
                onBlur={() => commitDraft("padRightMm", "padRightMm")}
                onKeyDown={handleDraftKeyDown("padRightMm", "padRightMm")}
                className={inputClass}
              />
            </Field>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {riskCut
              ? `Aviso: ${activeWidthMm} mm se acerca o pasa del cabezal útil (${headMm} mm). Si notas letras cortadas a la derecha, bájalo 2–4 mm.`
              : `Dentro del cabezal útil (${headMm} mm sobre rollo de ${paperMm} mm). Quedan aprox. ${Math.max(0, (headMm - activeWidthMm)).toFixed(1)} mm libres antes del borde derecho.`}
          </p>
        </div>

        <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-muted/40 p-4">
          <div style={{ width: `${paperMm * 3.8}px`, maxWidth: "100%" }}>
            {/* Regla en centímetros */}
            <div className="relative mb-1.5 flex h-5 items-end justify-between border-b border-border font-mono text-[10px] text-muted-foreground tabular-nums">
              {cmTicks.map((cm) => (
                <span key={cm}>{`${cm}cm`}</span>
              ))}
            </div>
            {/* Simulación física del papel */}
            <div
              className="relative overflow-hidden rounded-md border border-border shadow-sm"
              style={{
                backgroundColor: "#ffffff",
                color: "#111111",
                paddingLeft: `${(headSideMarginMm / paperMm) * 100}%`,
                paddingRight: `${(headSideMarginMm / paperMm) * 100}%`,
              }}
            >
              <div
                className="font-mono"
                style={{
                  borderLeft: "1px dashed #d4d4d8",
                  borderRight: "1px dashed #d4d4d8",
                  width: `${Math.min(100, (activeWidthMm / headMm) * 100)}%`,
                  paddingLeft: `${cfg.padLeftMm * 3}px`,
                  paddingRight: `${cfg.padRightMm * 3}px`,
                  paddingTop: "8px",
                  paddingBottom: "8px",
                  fontSize: `${Math.max(9, cfg.fontSizePx - 1)}px`,
                  lineHeight: 1.3,
                }}
              >
                <p className="text-center font-bold uppercase">
                  {business?.name || APP_BRAND.name.toUpperCase()}
                </p>
                <div className="my-1 border-t border-dashed border-border" />
                <div className="flex justify-between gap-2">
                  <span>{"Factura"}</span>
                  <span className="font-semibold">{"F-000601"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>{"Cliente"}</span>
                  <span className="truncate">{"Cliente Contado"}</span>
                </div>
                <div className="my-1 border-t border-dashed border-border" />
                <div className="flex justify-between gap-2 font-bold">
                  <span>{"TOTAL"}</span>
                  <span>{"RD$ 240.00"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>{"Recibido"}</span>
                  <span>{"RD$ 315.00"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>{"Devuelta"}</span>
                  <span>{"RD$ 75.00"}</span>
                </div>
              </div>
            </div>
            <p className="mt-1.5 text-center text-[11px] text-muted-foreground tabular-nums">
              {`Papel ${paperMm} mm · Cabezal útil ${headMm} mm · Impresión ${activeWidthMm} mm`}
            </p>
          </div>
        </div>
      </div>

      <ReceiptDialog
        sale={SAMPLE_SALE}
        open={testOpen}
        onOpenChange={setTestOpen}
        business={business || { name: APP_BRAND.name.toUpperCase() }}
        printFormat={printFormat}
        footer={footer || "¡Gracias por su compra!"}
        title="Ticket de prueba"
        description="Imprime esta muestra para verificar márgenes y ancho en tu rollo físico."
        isReprint
      />
    </SectionCard>
  );
}

export { ThermalTicketSettings };
