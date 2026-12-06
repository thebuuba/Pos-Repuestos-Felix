import { useCallback, useEffect, useState } from "react";
import { Cable, Inbox, Laptop, Printer, RefreshCw, Save, Smartphone, Unplug, Usb, Wifi } from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { Button } from "../ui/button.jsx";
import { Switch } from "../ui/switch.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import {
  fetchDrawerSettings,
  isDesktopHardware,
  openPhysicalCashDrawer,
  printWebTestTicket,
  saveDrawerSettings,
} from "../../data/cash-drawer.js";
import {
  connectWebSerialPrinter,
  connectWebUsbPrinter,
  connectWindowsBridge,
  disconnectWebPrinter,
  getWebPrinterStatus,
  loadWebPrinterConfig,
  probeWindowsBridge,
  saveWebPrinterConfig,
  selectRawBtIntent,
  selectRawBtWebSocket,
  subscribeWebPrinter,
  webHardwareCapabilities,
} from "../../data/web-printer.js";

const DEFAULT_PRINTER_VALUE = "__default__";

const TRANSPORT_LABELS = {
  "rawbt-intent": "RawBT (App / Intent)",
  "rawbt-ws": "RawBT WebSocket (40213)",
  "windows-bridge": "Puente Windows local",
  usb: "WebUSB directo",
  serial: "Web Serial / COM",
};

function WebThermalHardwareCard({ business, printFormat = "Térmica 80 mm", footer }) {
  const [cfg, setCfg] = useState(() => loadWebPrinterConfig());
  const [status, setStatus] = useState(() => ({
    paired: false,
    ready: false,
    transport: "none",
    label: "",
    bridge: null,
    capabilities: webHardwareCapabilities(),
  }));
  const [bridgePrinters, setBridgePrinters] = useState([]);
  const [bridgeDefault, setBridgeDefault] = useState(null);
  const [connecting, setConnecting] = useState(false);
  const [testingDrawer, setTestingDrawer] = useState(false);
  const [testingPrint, setTestingPrint] = useState(false);

  const refresh = useCallback(async () => {
    const next = await getWebPrinterStatus();
    setCfg(next.config);
    setStatus(next);
    if (next.bridge?.available) {
      setBridgePrinters(next.bridge.printers || []);
      setBridgeDefault(next.bridge.defaultPrinter || null);
    }
  }, []);

  useEffect(() => {
    refresh();
    return subscribeWebPrinter(() => {
      refresh();
    });
  }, [refresh]);

  const update = (patch) => {
    const saved = saveWebPrinterConfig(patch);
    setCfg(saved);
  };

  const handleSelectRawBtIntent = () => {
    selectRawBtIntent();
    ue.success("Modo RawBT activado en este equipo", {
      description: "Usa «Probar gaveta» o «Imprimir ticket de prueba» y permite abrir RawBT.",
    });
  };

  const handleSelectRawBtWs = () => {
    selectRawBtWebSocket();
    ue.success("Modo RawBT WebSocket activado (127.0.0.1:40213)", {
      description: "Asegúrate de tener el servidor WebSocket encendido dentro de RawBT.",
    });
  };

  const handleConnectWindowsBridge = async () => {
    setConnecting(true);
    try {
      const res = await connectWindowsBridge();
      setBridgePrinters(res.probe.printers || []);
      setBridgeDefault(res.probe.defaultPrinter || null);
      ue.success("Puente Windows conectado", {
        description: res.probe.defaultPrinter
          ? `Impresora predeterminada: ${res.probe.defaultPrinter}`
          : "Listo para abrir gaveta e imprimir directo desde Chrome/Edge.",
      });
      await refresh();
    } catch (err) {
      ue.error(err?.message || "No se pudo detectar el Puente Windows local.");
    } finally {
      setConnecting(false);
    }
  };

  const handleRefreshBridgePrinters = async () => {
    setConnecting(true);
    try {
      const probe = await probeWindowsBridge();
      if (!probe.available) {
        ue.error("Puente Windows no responde en 127.0.0.1:19421. Verifica que la app de Windows esté abierta o minimizada.");
      } else {
        setBridgePrinters(probe.printers || []);
        setBridgeDefault(probe.defaultPrinter || null);
        ue.success("Lista de impresoras de Windows actualizada");
      }
      await refresh();
    } finally {
      setConnecting(false);
    }
  };

  const handleConnectUsb = async (allDevices = false) => {
    setConnecting(true);
    try {
      const res = await connectWebUsbPrinter({ allDevices });
      ue.success("Impresora USB conectada", { description: res.label });
      await refresh();
    } catch (err) {
      ue.error(err?.message || "No se pudo conectar la impresora USB.");
    } finally {
      setConnecting(false);
    }
  };

  const handleConnectSerial = async () => {
    setConnecting(true);
    try {
      const res = await connectWebSerialPrinter({ baudRate: cfg.baudRate });
      ue.success("Puerto Serial / COM conectado", { description: res.label });
      await refresh();
    } catch (err) {
      ue.error(err?.message || "No se pudo conectar el puerto Serial / COM.");
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    setConnecting(true);
    try {
      await disconnectWebPrinter();
      ue("Impresora web desactivada en este navegador");
      await refresh();
    } finally {
      setConnecting(false);
    }
  };

  const handleTestDrawer = async () => {
    setTestingDrawer(true);
    try {
      const res = await openPhysicalCashDrawer({ pin: cfg.pin });
      if (res.ok) {
        ue.success("Pulso enviado a la gaveta", {
          description: res.printer ? `Dispositivo: ${res.printer}` : undefined,
        });
      } else {
        ue.error(res.error || "No se pudo abrir la gaveta.");
      }
    } catch (err) {
      ue.error(err?.message || "No se pudo abrir la gaveta.");
    } finally {
      setTestingDrawer(false);
    }
  };

  const handleTestTicket = async () => {
    setTestingPrint(true);
    try {
      const res = await printWebTestTicket({ business, printFormat, footer });
      ue.success("Ticket de prueba enviado", {
        description: res.printer ? `Impresora: ${res.printer}` : undefined,
      });
    } catch (err) {
      ue.error(err?.message || "No se pudo imprimir el ticket de prueba.");
    } finally {
      setTestingPrint(false);
    }
  };

  const caps = status.capabilities || webHardwareCapabilities();
  const busy = connecting || testingDrawer || testingPrint;
  const knownBridgePrinters = cfg.bridgePrinter && !bridgePrinters.includes(cfg.bridgePrinter)
    ? [cfg.bridgePrinter, ...bridgePrinters]
    : bridgePrinters;
  const bridgeSelectValue = cfg.bridgePrinter ? cfg.bridgePrinter : DEFAULT_PRINTER_VALUE;

  return (
    <SectionCard
      title="Impresora térmica y gaveta RJ11 (Web / Chromebook / Windows)"
      description="Elige cómo se conecta este navegador a tu impresora térmica para imprimir tickets directo y abrir la gaveta RJ11 con F12 o al cobrar en efectivo."
      icon={Inbox}
      className="mt-6"
    >
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-muted/50 p-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={
                  status.paired && status.ready
                    ? "rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300"
                    : status.paired
                      ? "rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300"
                      : "rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
                }
              >
                {status.paired && status.ready
                  ? "Conectada y lista"
                  : status.paired
                    ? cfg.transport === "windows-bridge"
                      ? "Puente Windows sin detectar (abre la app)"
                      : "Vinculada (reconectar cable/permiso)"
                    : "Sin configurar"}
              </span>
              {status.paired && TRANSPORT_LABELS[status.transport] && (
                <span className="text-xs text-muted-foreground">
                  {TRANSPORT_LABELS[status.transport]}
                </span>
              )}
            </div>
            <p className="text-sm font-medium text-foreground">
              {status.paired ? status.label : "Usando impresión normal del navegador (sin gaveta RJ11)"}
            </p>
          </div>
          {status.paired && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-10 rounded-xl bg-card"
              disabled={busy}
              onClick={handleDisconnect}
            >
              <Unplug className="h-4 w-4" />
              {"Desactivar"}
            </Button>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">
            {"Método de conexión en este equipo"}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={cfg.transport === "rawbt-intent" ? "default" : "outline"}
              className={cfg.transport === "rawbt-intent" ? "h-10 rounded-xl" : "h-10 rounded-xl bg-card"}
              disabled={busy}
              onClick={handleSelectRawBtIntent}
            >
              <Smartphone className="h-4 w-4" />
              {"RawBT (Chromebook / Android)"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={cfg.transport === "rawbt-ws" ? "default" : "outline"}
              className={cfg.transport === "rawbt-ws" ? "h-10 rounded-xl" : "h-10 rounded-xl bg-card"}
              disabled={busy}
              onClick={handleSelectRawBtWs}
            >
              <Wifi className="h-4 w-4" />
              {"RawBT WebSocket (40213)"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={cfg.transport === "windows-bridge" ? "default" : "outline"}
              className={cfg.transport === "windows-bridge" ? "h-10 rounded-xl" : "h-10 rounded-xl bg-card"}
              disabled={busy}
              onClick={handleConnectWindowsBridge}
            >
              <Laptop className="h-4 w-4" />
              {connecting && cfg.transport !== "usb" && cfg.transport !== "serial"
                ? "Detectando…"
                : "Puente Windows (local)"}
            </Button>
            {caps.usb && (
              <Button
                type="button"
                size="sm"
                variant={cfg.transport === "usb" ? "default" : "outline"}
                className={cfg.transport === "usb" ? "h-10 rounded-xl" : "h-10 rounded-xl bg-card"}
                disabled={busy}
                onClick={() => handleConnectUsb(false)}
              >
                <Usb className="h-4 w-4" />
                {cfg.transport === "usb" ? "Cambiar USB" : "Conectar impresora USB"}
              </Button>
            )}
            {caps.usb && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-10 rounded-xl bg-card"
                disabled={busy}
                onClick={() => handleConnectUsb(true)}
                title="Muestra todos los dispositivos USB si tu impresora no se anuncia como clase Impresora"
              >
                {"Buscar todos los USB"}
              </Button>
            )}
            {caps.serial && (
              <Button
                type="button"
                size="sm"
                variant={cfg.transport === "serial" ? "default" : "outline"}
                className={cfg.transport === "serial" ? "h-10 rounded-xl" : "h-10 rounded-xl bg-card"}
                disabled={busy}
                onClick={handleConnectSerial}
              >
                <Cable className="h-4 w-4" />
                {"Puerto Serial / COM"}
              </Button>
            )}
          </div>
        </div>

        {cfg.transport === "windows-bridge" && (
          <div className="max-w-3xl">
            <Field
              label="Impresora de Windows (Puente local)"
              htmlFor="web-bridge-printer"
              hint={bridgeDefault ? `Predeterminada en Windows: ${bridgeDefault}` : "Usa la impresora configurada en la app de Windows"}
            >
              <div className="flex items-center gap-2">
                <Select
                  disabled={busy}
                  value={bridgeSelectValue}
                  onValueChange={(v) => update({ bridgePrinter: v === DEFAULT_PRINTER_VALUE ? "" : v })}
                >
                  <SelectTrigger id="web-bridge-printer" className={inputClass}>
                    <SelectValue placeholder="Impresora predeterminada de Windows" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={DEFAULT_PRINTER_VALUE}>
                      {bridgeDefault ? `Predeterminada (${bridgeDefault})` : "Usar impresora de la app de Windows"}
                    </SelectItem>
                    {knownBridgePrinters.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="h-11 w-11 shrink-0 rounded-xl"
                  disabled={busy}
                  onClick={handleRefreshBridgePrinters}
                  title="Actualizar impresoras del Puente Windows"
                  aria-label="Actualizar impresoras del Puente Windows"
                >
                  <RefreshCw className={`h-4 w-4 ${connecting ? "animate-spin" : ""}`} />
                </Button>
              </div>
            </Field>
          </div>
        )}

        <div className="grid min-w-0 max-w-3xl gap-4 sm:grid-cols-3">
          <Field label="Pulso RJ11 (ESC/POS)" htmlFor="web-drawer-pin">
            <Select disabled={busy} value={cfg.pin} onValueChange={(v) => update({ pin: v })}>
              <SelectTrigger id="web-drawer-pin" className={inputClass}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="both">Pin 2 y Pin 5 (recomendado)</SelectItem>
                <SelectItem value="pin2">Solo Pin 2 (Epson / Xprinter)</SelectItem>
                <SelectItem value="pin5">Solo Pin 5</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Ancho en 80 mm" htmlFor="web-printer-cols">
            <Select
              disabled={busy}
              value={String(cfg.cols80)}
              onValueChange={(v) => update({ cols80: Number(v) })}
            >
              <SelectTrigger id="web-printer-cols" className={inputClass}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="42">42 columnas (universal)</SelectItem>
                <SelectItem value="48">48 columnas (rollo ancho)</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Caracteres" htmlFor="web-printer-charset">
            <Select disabled={busy} value={cfg.charset} onValueChange={(v) => update({ charset: v })}>
              <SelectTrigger id="web-printer-charset" className={inputClass}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="cp850">Español (CP850 · tildes/ñ)</SelectItem>
                <SelectItem value="ascii">ASCII simple (sin tildes)</SelectItem>
              </SelectContent>
            </Select>
          </Field>

          {cfg.transport === "serial" && (
            <Field label="Velocidad serial (bps)" htmlFor="web-serial-baud" className="sm:col-span-3">
              <Select
                disabled={busy}
                value={String(cfg.baudRate)}
                onValueChange={(v) => update({ baudRate: Number(v) })}
              >
                <SelectTrigger id="web-serial-baud" className={inputClass}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="9600">9600 bps (predeterminado)</SelectItem>
                  <SelectItem value="19200">19200 bps</SelectItem>
                  <SelectItem value="38400">38400 bps</SelectItem>
                  <SelectItem value="57600">57600 bps</SelectItem>
                  <SelectItem value="115200">115200 bps</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}

          <label className="flex items-center justify-between gap-4 rounded-xl border border-border p-4 sm:col-span-3">
            <div>
              <p className="text-sm font-medium">{"Imprimir tickets directo en la térmica (sin diálogo)"}</p>
              <p className="text-xs text-muted-foreground">
                {"Envía facturas, reimpresiones, cotizaciones y recibos de abono directo a RawBT, Puente Windows o USB en 1 clic. Si el formato es Carta, se usa la impresión del navegador."}
              </p>
            </div>
            <Switch
              disabled={busy}
              checked={cfg.directPrintReceipts}
              onCheckedChange={(v) => update({ directPrintReceipts: v })}
            />
          </label>

          <label className="flex items-center justify-between gap-4 rounded-xl border border-border p-4 sm:col-span-3">
            <div>
              <p className="text-sm font-medium">{"Cortar papel automáticamente"}</p>
              <p className="text-xs text-muted-foreground">
                {"Envía corte parcial ESC/POS al finalizar cada ticket."}
              </p>
            </div>
            <Switch
              disabled={busy}
              checked={cfg.autoCut}
              onCheckedChange={(v) => update({ autoCut: v })}
            />
          </label>

          <label className="flex items-center justify-between gap-4 rounded-xl border border-border p-4 sm:col-span-3">
            <div>
              <p className="text-sm font-medium">{"Abrir gaveta automáticamente al cobrar"}</p>
              <p className="text-xs text-muted-foreground">
                {"Dispara el pulso RJ11 al confirmar ventas al contado en efectivo, abonos iniciales y cobros en Cuentas x cobrar (además de F12)."}
              </p>
            </div>
            <Switch
              disabled={busy}
              checked={cfg.autoOpenOnCash}
              onCheckedChange={(v) => update({ autoOpenOnCash: v })}
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="rounded-xl bg-card"
            disabled={!status.paired || busy}
            onClick={handleTestDrawer}
          >
            <Inbox className="h-4 w-4" />
            {testingDrawer ? "Enviando pulso…" : "Probar gaveta (F12)"}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="rounded-xl bg-card"
            disabled={!status.paired || busy}
            onClick={handleTestTicket}
          >
            <Printer className="h-4 w-4" />
            {testingPrint ? "Imprimiendo…" : "Imprimir ticket de prueba"}
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          {cfg.transport === "rawbt-intent"
            ? "Chromebook / Android con RawBT: al imprimir o abrir gaveta se envía el comando ESC/POS directo a RawBT (la primera vez marca «Recordar siempre» en Chrome)."
            : cfg.transport === "rawbt-ws"
              ? "RawBT WebSocket: imprime y abre la gaveta en segundo plano vía ws://127.0.0.1:40213 sin cambiar de ventana."
              : cfg.transport === "windows-bridge"
                ? "Puente Windows local: funciona en Chrome/Edge mientras la app instalada de Repuestos Félix v1.2.59+ esté abierta o minimizada en esta misma PC (puerto local 127.0.0.1:19421)."
                : "Chromebook con RawBT: elige «RawBT (Chromebook / Android)» o «RawBT WebSocket». PCs con Windows en la web: elige «Puente Windows (local)» con la app abierta/minimizada, o «Puerto Serial / COM»."}
        </p>
      </div>
    </SectionCard>
  );
}

export function CashDrawerSettings({ business, printFormat = "Térmica 80 mm", footer } = {}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [printers, setPrinters] = useState([]);
  const [defaultPrinter, setDefaultPrinter] = useState(null);
  const [printer, setPrinter] = useState("");
  const [pin, setPin] = useState("both");
  const [autoOpenOnCash, setAutoOpenOnCash] = useState(true);

  const desktop = isDesktopHardware();

  const load = async () => {
    setLoading(true);
    try {
      const info = await fetchDrawerSettings();
      setPrinters(info.printers || []);
      setDefaultPrinter(info.defaultPrinter || null);
      setPrinter(info.config?.printer || "");
      setPin(info.config?.pin || "both");
      setAutoOpenOnCash(info.config?.autoOpenOnCash !== false);
    } catch (err) {
      ue.error(err?.message || "No se pudo consultar las impresoras de Windows.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (desktop) load();
  }, [desktop]);

  if (!desktop) {
    return <WebThermalHardwareCard business={business} printFormat={printFormat} footer={footer} />;
  }

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveDrawerSettings({ printer, pin, autoOpenOnCash });
      ue.success("Configuración de gaveta guardada en este equipo");
    } catch (err) {
      ue.error(err?.message || "No se pudo guardar la configuración de gaveta.");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await openPhysicalCashDrawer({ printer, pin });
      if (res.ok) {
        ue.success("Pulso enviado a la gaveta", {
          description: res.printer ? `Impresora: ${res.printer}` : undefined,
        });
      } else {
        ue.error(res.error || "No se pudo abrir la gaveta.");
      }
    } catch (err) {
      ue.error(err?.message || "No se pudo abrir la gaveta.");
    } finally {
      setTesting(false);
    }
  };

  const selectValue = printer ? printer : DEFAULT_PRINTER_VALUE;
  const knownPrinters = printer && !printers.includes(printer) ? [printer, ...printers] : printers;

  return (
    <SectionCard
      title="Caja registradora física (RJ11 · este equipo)"
      description="Abre la gaveta conectada por cable RJ11 a tu impresora térmica usando F12 o al cobrar en efectivo, sin imprimir papel. También habilita el puente local (127.0.0.1:19421) para Chrome/Edge en esta PC."
      icon={Inbox}
      className="mt-6"
    >
      <div className="grid min-w-0 max-w-3xl gap-4 sm:grid-cols-3">
        <Field
          label="Impresora térmica de la gaveta"
          htmlFor="drawer-printer"
          hint={defaultPrinter ? `Predeterminada en Windows: ${defaultPrinter}` : "Usa la predeterminada de Windows"}
          className="sm:col-span-2"
        >
          <div className="flex items-center gap-2">
            <Select
              disabled={loading || saving}
              value={selectValue}
              onValueChange={(v) => setPrinter(v === DEFAULT_PRINTER_VALUE ? "" : v)}
            >
              <SelectTrigger id="drawer-printer" className={inputClass}>
                <SelectValue placeholder="Impresora predeterminada de Windows" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_PRINTER_VALUE}>
                  {defaultPrinter ? `Predeterminada (${defaultPrinter})` : "Impresora predeterminada de Windows"}
                </SelectItem>
                {knownPrinters.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="h-11 w-11 shrink-0 rounded-xl"
              disabled={loading}
              onClick={load}
              title="Actualizar impresoras de Windows"
              aria-label="Actualizar impresoras de Windows"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </Field>
        <Field label="Pulso RJ11 (ESC/POS)" htmlFor="drawer-pin">
          <Select disabled={loading || saving} value={pin} onValueChange={setPin}>
            <SelectTrigger id="drawer-pin" className={inputClass}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="both">Pin 2 y Pin 5 (recomendado)</SelectItem>
              <SelectItem value="pin2">Solo Pin 2 (Epson / Xprinter)</SelectItem>
              <SelectItem value="pin5">Solo Pin 5</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <label className="flex items-center justify-between gap-4 rounded-xl border border-border p-4 sm:col-span-3">
          <div>
            <p className="text-sm font-medium">Abrir gaveta automáticamente al cobrar</p>
            <p className="text-xs text-muted-foreground">
              Envía el pulso de apertura al confirmar ventas al contado en efectivo, abonos iniciales a crédito y cobros/abonos en Cuentas x cobrar (además de F12 en cualquier momento).
            </p>
          </div>
          <Switch disabled={loading || saving} checked={autoOpenOnCash} onCheckedChange={setAutoOpenOnCash} />
        </label>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button type="button" className="rounded-xl" disabled={loading || saving} onClick={handleSave}>
          <Save className="h-4 w-4" />
          {saving ? "Guardando…" : "Guardar gaveta"}
        </Button>
        <Button type="button" variant="outline" className="rounded-xl" disabled={loading || testing} onClick={handleTest}>
          <Inbox className="h-4 w-4" />
          {testing ? "Enviando pulso…" : "Probar gaveta (F12)"}
        </Button>
      </div>
    </SectionCard>
  );
}
