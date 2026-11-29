import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSmartNotifications,
  computeRecentOutOfStock,
  detectPostSaleStockCrossings,
  formatRestockOrderText,
} from "../frontend/src/data/smart-notifications.js";
import {
  detectLiveArrivals,
  emptyNotificationState,
  markAlertSeen,
  markAllAlertsSeen,
  partitionNotifications,
  recordAlertDetections,
  snoozeAlertUntilTomorrow,
  unsnoozeAlert,
} from "../frontend/src/data/notification-state.js";
import { formatAlertTime } from "../frontend/src/lib/dates.js";

const NOW = new Date("2026-11-24T15:00:00-04:00");

test("inventario inteligente: separa agotados con demanda, quiebre inminente por rotación, bajo mínimo y precio <= costo", () => {
  const products = [
    { id: 1, code: "BUJ-01", name: "Bujía NGK", stock: 0, minStock: 5, cost: 80, prices: { p1: 150 }, notifyMinStock: true },
    { id: 2, code: "COR-02", name: "Correa Bando", stock: 3, minStock: 2, cost: 200, prices: { p1: 400 }, notifyMinStock: true },
    { id: 3, code: "ESP-03", name: "Espejo Viejo", stock: 0, minStock: 3, cost: 100, prices: { p1: 250 }, notifyMinStock: true },
    { id: 4, code: "FIL-04", name: "Filtro Aire", stock: 2, minStock: 5, cost: 150, prices: { p1: 300 }, notifyMinStock: true },
    { id: 5, code: "ACE-05", name: "Aceite 20W50", stock: 10, minStock: 5, cost: 320, prices: { p1: 300 }, notifyMinStock: true },
    { id: 6, code: "SIL-06", name: "Sin Alerta", stock: 0, minStock: 5, cost: 50, prices: { p1: 100 }, notifyMinStock: false },
  ];
  const sales = [
    // Bujía vendió 6 en los últimos 30 días -> agotada con alta rotación
    { id: 101, date: "2026-11-20T10:00:00-04:00", status: "pagada", total: 900, lines: [{ productId: 1, quantity: 6 }] },
    // Correa vendió 60 en los últimos 30 días (2/día) y quedan 3 -> ~1.5 días (crítico!) aunque stock (3) > minStock (2)
    { id: 102, date: "2026-11-18T11:00:00-04:00", status: "pagada", total: 24000, lines: [{ productId: 2, quantity: 60 }] },
    // Anulada no debe contar
    { id: 103, date: "2026-11-22T11:00:00-04:00", status: "anulada", total: 2500, lines: [{ productId: 3, quantity: 10 }] },
  ];

  const ownerAlerts = buildSmartNotifications({ now: NOW, isOwner: true, products, sales });
  const byId = new Map(ownerAlerts.map((a) => [a.id, a]));

  assert.equal(byId.get("stock-out-hot")?.severity, "critical");
  assert.match(byId.get("stock-out-hot")?.items?.[0]?.label ?? "", /Bujía NGK/);

  assert.equal(byId.get("stock-velocity")?.severity, "critical");
  assert.match(byId.get("stock-velocity")?.items?.[0]?.label ?? "", /Correa Bando/);

  assert.equal(byId.get("price-below-cost")?.severity, "critical");
  assert.match(byId.get("price-below-cost")?.items?.[0]?.label ?? "", /Aceite 20W50/);

  assert.equal(byId.get("stock-out-other")?.severity, "warning");
  assert.match(byId.get("stock-out-other")?.description ?? "", /Espejo Viejo/);
  assert.doesNotMatch(byId.get("stock-out-other")?.description ?? "", /Sin Alerta/);

  assert.equal(byId.get("stock-low")?.severity, "warning");
  assert.match(byId.get("stock-low")?.description ?? "", /Filtro Aire/);
  assert.doesNotMatch(byId.get("stock-low")?.description ?? "", /Correa Bando/);

  // Cajero NO ve precio <= costo ni enlace a /compras
  const cashierAlerts = buildSmartNotifications({ now: NOW, isOwner: false, products, sales });
  const cashierIds = new Set(cashierAlerts.map((a) => a.id));
  assert.equal(cashierIds.has("price-below-cost"), false);
  assert.equal(cashierAlerts.find((a) => a.id === "stock-velocity")?.to, "/inventario?existencia=reposicion");
});

test("cuentas por cobrar, límite de crédito y cuentas por pagar respetan vencimientos y roles", () => {
  const customers = [
    { id: 10, name: "Taller El Primo", isCashCustomer: false, creditLimit: 10000, balance: 9500 },
    { id: 11, name: "Moto Express", isCashCustomer: false, creditLimit: 5000, balance: 5400 },
    { id: 12, name: "Cliente Contado", isCashCustomer: true, creditLimit: 0, balance: 0 },
  ];
  const receivables = [
    { id: 1, partyId: 10, dueDate: "2026-11-19", amount: 3000, paid: 500 },
    { id: 2, partyId: 11, partyName: "Moto Express", dueDate: "2026-11-26", amount: 1800, paid: 0 },
    { id: 3, partyId: 11, partyName: "Moto Express", dueDate: "2026-11-10", amount: 1000, paid: 1000 }, // ya saldada
  ];
  const suppliers = [
    { id: 50, name: "Importadora Cibao" },
    { id: 51, name: "Distribuidora Sur" },
  ];
  const payables = [
    { id: 20, partyId: 50, dueDate: "2026-11-20", amount: 12500, paid: 0 },
    { id: 21, partyId: 51, dueDate: "2026-11-24", amount: 4200, paid: 200 },
  ];

  const owner = buildSmartNotifications({ now: NOW, isOwner: true, customers, suppliers, receivables, payables });
  const map = new Map(owner.map((a) => [a.id, a]));
  assert.equal(map.get("cxc-overdue")?.severity, "critical");
  assert.equal(map.get("cxc-overdue")?.to, "/cuentas-por-cobrar?filtro=vencidas");
  assert.match(map.get("cxc-overdue")?.description ?? "", /2,500\.00/);
  assert.equal(map.get("cxc-overdue")?.items?.[0]?.label, "Taller El Primo");

  assert.equal(map.get("cxc-due-soon")?.severity, "warning");
  assert.match(map.get("cxc-due-soon")?.description ?? "", /1,800\.00/);

  assert.equal(map.get("credit-limit")?.severity, "warning");
  assert.equal(map.get("credit-limit")?.items?.length, 2);

  assert.equal(map.get("cxp-overdue")?.severity, "critical");
  assert.equal(map.get("cxp-overdue")?.to, "/cuentas-por-pagar?filtro=vencidas");
  assert.equal(map.get("cxp-overdue")?.items?.[0]?.label, "Importadora Cibao");
  assert.equal(map.get("cxp-due-soon")?.severity, "warning");

  // Cajero ve CxC y límite de crédito, pero NO CxP
  const cashier = buildSmartNotifications({ now: NOW, isOwner: false, customers, receivables, payables });
  const cIds = new Set(cashier.map((a) => a.id));
  assert.equal(cIds.has("cxc-overdue"), true);
  assert.equal(cIds.has("credit-limit"), true);
  assert.equal(cIds.has("cxp-overdue"), false);
  assert.equal(cIds.has("cxp-due-soon"), false);
});

test("caja de día anterior, NCF por vencer/agotarse, taller > 24h, sync conflicto y meta diaria", () => {
  const settings = {
    dailyGoal: 5000,
    ncf: [
      { type: "B01", active: true, start: 1, end: 100, current: 96, expiresAt: "2026-12-04" }, // vence en 10 d + quedan 4 (crítico)
      { type: "B02", active: true, start: 1, end: 100, current: 10, expiresAt: "2026-11-20" }, // vencida
      { type: "B14", active: false, start: 1, end: 10, current: 10, expiresAt: "2026-11-01" }, // inactiva -> ignorar
    ],
  };
  const sales = [
    { id: 1, date: "2026-11-24T09:30:00-04:00", status: "pagada", total: 5600, lines: [] },
  ];
  const workshopAccounts = [
    {
      id: 7,
      status: "abierta",
      customerName: "Carlos Mecánico",
      vehicle: "CG-150 Roja",
      openedAt: "2026-11-22T10:00:00-04:00",
      items: [{ netQuantity: 2, price: 650 }],
    },
    {
      id: 8,
      status: "abierta",
      customerName: "Reciente",
      vehicle: "AX-100",
      openedAt: "2026-11-24T12:00:00-04:00",
      items: [{ netQuantity: 1, price: 300 }],
    },
  ];

  const alerts = buildSmartNotifications({
    now: NOW,
    hasRuntime: true,
    isOwner: true,
    sales,
    settings,
    workshopAccounts,
    cashSession: { id: 3, open: true, openedAt: "2026-11-23T08:15:00-04:00" },
    desktopStatus: { connection: "conflict", pending: 2 },
  });
  const byId = new Map(alerts.map((a) => [a.id, a]));

  assert.equal(byId.get("sync-conflict")?.snoozeable, false);
  assert.equal(byId.get("cash-stale")?.severity, "critical");
  assert.equal(byId.has("cash-closed"), false);
  assert.equal(byId.get("ncf-exp-B02")?.severity, "critical");
  assert.equal(byId.get("ncf-exp-soon-B01")?.severity, "warning");
  assert.equal(byId.get("ncf-low-B01")?.severity, "critical");
  assert.equal(byId.has("ncf-exp-B14"), false);
  assert.equal(byId.get("workshop-stale")?.severity, "warning");
  assert.match(byId.get("workshop-stale")?.description ?? "", /1,300\.00/);
  assert.equal(byId.get("daily-goal-hit")?.severity, "info");
  assert.equal(byId.get("daily-goal-hit")?.metric, "112%");

  // Primera alerta debe ser sync-conflict (prioridad 100) y última daily-goal-hit
  assert.equal(alerts[0].id, "sync-conflict");
  assert.equal(alerts[alerts.length - 1].id, "daily-goal-hit");
});

test("estado inteligente: posponer oculta hasta mañana y se reactiva sola si cambia la huella", () => {
  const baseAlerts = [
    { id: "sync-conflict", severity: "critical", fingerprint: "sync:1", snoozeable: false },
    { id: "cxc-overdue", severity: "critical", fingerprint: "cxc:1:2500.00", snoozeable: true },
    { id: "stock-low", severity: "warning", fingerprint: "low:2", snoozeable: true },
  ];

  let state = emptyNotificationState();
  let view = partitionNotifications(baseAlerts, state, NOW);
  assert.equal(view.unreadCount, 3);
  assert.equal(view.unreadCriticalCount, 2);

  // Marcar leída una alerta
  state = markAlertSeen(state, baseAlerts[1]);
  view = partitionNotifications(baseAlerts, state, NOW);
  assert.equal(view.unreadCount, 2);

  // Posponer stock-low hasta mañana
  state = snoozeAlertUntilTomorrow(state, baseAlerts[2], NOW);
  view = partitionNotifications(baseAlerts, state, NOW);
  assert.equal(view.active.length, 2);
  assert.equal(view.snoozed.length, 1);
  assert.equal(view.unreadCount, 1); // sync-conflict no se marca como vista

  // Marcar todas leídas no borra sync-conflict (snoozeable: false)
  state = markAllAlertsSeen(state, baseAlerts);
  view = partitionNotifications(baseAlerts, state, NOW);
  assert.equal(view.unreadCount, 1);

  // Si empeora stock-low (cambia fingerprint), se reactiva sola aunque sea el mismo día
  const worsened = [
    baseAlerts[0],
    baseAlerts[1],
    { id: "stock-low", severity: "warning", fingerprint: "low:4", snoozeable: true },
  ];
  view = partitionNotifications(worsened, state, NOW);
  assert.equal(view.snoozed.length, 0);
  assert.equal(view.active.length, 3);
  assert.equal(view.unreadCount, 2);

  // Al día siguiente vence el snooze automáticamente
  const tomorrow = new Date("2026-11-25T09:00:00-04:00");
  view = partitionNotifications(baseAlerts, state, tomorrow);
  assert.equal(view.snoozed.length, 0);

  // Unsnooze manual funciona el mismo día
  const resnoozed = snoozeAlertUntilTomorrow(state, baseAlerts[2], NOW);
  const restored = unsnoozeAlert(resnoozed, "stock-low");
  assert.equal(partitionNotifications(baseAlerts, restored, NOW).snoozed.length, 0);
});

test("detectPostSaleStockCrossings solo avisa cuando la venta cruza el umbral", () => {
  const soldItems = [
    { product: { id: 1, name: "Bujía", stock: 2, minStock: 5, notifyMinStock: true } }, // ya estaba bajo -> cruza a 0!
    { product: { id: 2, name: "Filtro", stock: 6, minStock: 5, notifyMinStock: true } }, // cruza de 6 a 4 -> nuevo bajo!
    { product: { id: 3, name: "Cadena", stock: 4, minStock: 5, notifyMinStock: true } }, // ya estaba bajo (4 -> 3) -> NO repetir
    { product: { id: 4, name: "Tornillo", stock: 1, minStock: 5, notifyMinStock: false } }, // notifyMinStock false -> ignorar
  ];
  const updatedProducts = [
    { id: 1, nombre: "Bujía", stock: 0, stockMinimo: 5, notificarMinimo: true },
    { id: 2, nombre: "Filtro", stock: 4, stockMinimo: 5, notificarMinimo: true },
    { id: 3, nombre: "Cadena", stock: 3, stockMinimo: 5, notificarMinimo: true },
    { id: 4, nombre: "Tornillo", stock: 0, stockMinimo: 5, notificarMinimo: false },
  ];

  const { newlyOut, newlyLow } = detectPostSaleStockCrossings(soldItems, updatedProducts);
  assert.deepEqual(newlyOut.map((x) => x.id), [1]);
  assert.deepEqual(newlyLow.map((x) => x.id), [2]);
});

test("detectLiveArrivals fija línea base sin disparar al inicio y solo emite toast para críticas o meta diaria", () => {
  const initial = [
    { id: "cxc-overdue", severity: "critical", fingerprint: "cxc:1", seen: false },
    { id: "stock-low", severity: "warning", fingerprint: "low:2", seen: false },
  ];

  // Primer ciclo (arranque): guarda huellas pero NO dispara ni pulso ni toast
  const first = detectLiveArrivals(initial, null);
  assert.equal(first.arrived.length, 0);
  assert.equal(first.toastCandidates.length, 0);

  // Llega solo una alerta warning -> pulso (arrived), pero SIN toast intrusivo
  const withWarn = [
    ...initial,
    { id: "cxc-due-soon", severity: "warning", fingerprint: "soon:1", seen: false },
  ];
  const second = detectLiveArrivals(withWarn, first.nextFingerprints);
  assert.deepEqual(second.arrived.map((a) => a.id), ["cxc-due-soon"]);
  assert.equal(second.toastCandidates.length, 0);

  // Llega stock-out-hot con supresión activa (venta propia) + meta diaria alcanzada -> solo sale meta diaria
  const withSaleEffects = [
    ...withWarn,
    { id: "stock-out-hot", severity: "critical", fingerprint: "hot:9", seen: false },
    { id: "daily-goal-hit", severity: "info", fingerprint: "goal:2026-11-24", seen: false },
  ];
  const third = detectLiveArrivals(withSaleEffects, second.nextFingerprints, { suppressStockToast: true });
  assert.deepEqual(third.arrived.map((a) => a.id), ["stock-out-hot", "daily-goal-hit"]);
  assert.deepEqual(third.toastCandidates.map((a) => a.id), ["daily-goal-hit"]);

  // Si un evento crítico llega desde otra PC (sin supresión), sí genera toast
  const fourth = detectLiveArrivals(withSaleEffects, second.nextFingerprints, { suppressStockToast: false });
  assert.deepEqual(fourth.toastCandidates.map((a) => a.id), ["stock-out-hot", "daily-goal-hit"]);
});

test("agotados recientes: orden más reciente primero, hora real, sin recorte > 4, stock negativo y copia WhatsApp", () => {
  const products = [
    { id: 1, code: "BUJ-01", reference: "CR8E", name: "Bujía NGK", stock: 0, minStock: 4, notifyMinStock: true },
    { id: 2, code: "CAD-02", reference: "428H", name: "Cadena Dorada", stock: -1, minStock: 3, notifyMinStock: true },
    { id: 3, code: "FIL-03", reference: "", name: "Filtro Aceite", stock: 0, minStock: 5, notifyMinStock: true },
    { id: 4, code: "PAS-04", reference: "", name: "Pastilla Freno", stock: 0, minStock: 2, notifyMinStock: true },
    { id: 5, code: "GOM-05", reference: "", name: "Goma 300-18", stock: 0, minStock: 2, notifyMinStock: true },
    { id: 6, code: "VIE-06", reference: "", name: "Pieza Vieja Sin Venta", stock: 0, minStock: 2, notifyMinStock: true },
    { id: 7, code: "BAJ-07", reference: "", name: "Cable Clutch", stock: 1, minStock: 5, notifyMinStock: true },
  ];
  const sales = [
    { id: 10, date: "2026-11-20", createdAt: "2026-11-20T14:00:00Z", status: "pagada", total: 1000, lines: [{ productId: 1, quantity: 20 }] },
    { id: 11, date: "2026-11-24", createdAt: "2026-11-24T18:30:00Z", status: "pagada", total: 800, lines: [{ productId: 2, quantity: 2 }] },
    { id: 12, date: "2026-11-23", createdAt: "2026-11-23T15:10:00Z", status: "pagada", total: 500, lines: [{ productId: 3, quantity: 3 }] },
    { id: 13, date: "2026-11-22", createdAt: "2026-11-22T15:10:00Z", status: "pagada", total: 500, lines: [{ productId: 4, quantity: 1 }] },
    { id: 14, date: "2026-11-21", createdAt: "2026-11-21T15:10:00Z", status: "pagada", total: 500, lines: [{ productId: 5, quantity: 1 }] },
  ];

  const recent = computeRecentOutOfStock({ products, sales, now: NOW });
  assert.deepEqual(recent.items.map((x) => x.product.code), ["CAD-02", "FIL-03", "PAS-04", "GOM-05", "BUJ-01"]);

  const alerts = buildSmartNotifications({ now: NOW, isOwner: true, products, sales });
  const byId = new Map(alerts.map((a) => [a.id, a]));
  const hot = byId.get("stock-out-hot");
  assert.equal(hot.to, "/inventario?existencia=out-recientes");
  assert.equal(hot.notifiedAt, "2026-11-24T18:30:00Z");
  assert.equal(hot.items.length, 5);
  assert.equal(hot.items[0].code, "CAD-02");
  assert.match(hot.items[0].meta, /Hoy /);
  assert.match(hot.items[1].meta, /Ayer /);

  // Agotados sin ventas y bajo mínimo también tienen Ver detalle + copyTitle
  assert.equal(byId.get("stock-out-other")?.items?.length, 1);
  assert.equal(byId.get("stock-out-other")?.items?.[0]?.code, "VIE-06");
  assert.equal(byId.get("stock-low")?.items?.length, 1);
  assert.equal(byId.get("stock-low")?.items?.[0]?.code, "BAJ-07");

  // recordAlertDetections guarda hora de primera detección y actualiza si cambia fingerprint
  let state = emptyNotificationState();
  state = recordAlertDetections(state, alerts, NOW);
  const view1 = partitionNotifications(alerts, state, NOW);
  const otherAlert = view1.active.find((a) => a.id === "stock-out-other");
  assert.equal(otherAlert.detectedAt, NOW.toISOString());
  const hotAlert = view1.active.find((a) => a.id === "stock-out-hot");
  assert.equal(hotAlert.detectedAt, "2026-11-24T18:30:00Z");

  // Lista WhatsApp formateada
  const whatsappText = formatRestockOrderText({ title: hot.copyTitle, items: hot.items, now: NOW });
  assert.match(whatsappText, /Pedido de reposición — Repuestos Félix/);
  assert.match(whatsappText, /CAD-02 \(Ref: 428H\) — Cadena Dorada/);
  assert.match(whatsappText, /Pedir:/);

  // formatAlertTime en America/Santo_Domingo no inventa hora en fecha pura
  assert.equal(formatAlertTime("2026-11-24", NOW), "Hoy");
  assert.equal(formatAlertTime("2026-11-23", NOW), "Ayer");
  assert.match(formatAlertTime("2026-11-24T18:30:00Z", NOW), /^Hoy 2:30 p\.\s?m\.$/);
});
