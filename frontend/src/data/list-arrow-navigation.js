// Navegación universal con flechas ↑↓ (y Enter) en tablas, listas y diálogos multi-línea.
// Respeta menús/selects abiertos y componentes que ya gestionan ↑↓ (defaultPrevented).

function isElementVisible(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (el.getClientRects().length === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

function isPopupOpen() {
  const popups = document.querySelectorAll(
    '[role="listbox"], [role="menu"], [data-radix-select-viewport], [data-radix-popper-content-wrapper]',
  );
  for (let i = 0; i < popups.length; i++) {
    if (isElementVisible(popups[i])) return true;
  }
  return false;
}

function getActiveScope() {
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  for (let i = dialogs.length - 1; i >= 0; i--) {
    if (isElementVisible(dialogs[i])) return dialogs[i];
  }
  return document.querySelector("main") || document.body;
}

function getNavigableRows(container) {
  if (!isElementVisible(container)) return [];
  if (container.hasAttribute("data-arrow-list")) {
    const candidates = container.querySelectorAll("[data-arrow-row]");
    const out = [];
    for (let i = 0; i < candidates.length; i++) {
      const row = candidates[i];
      if (row.closest("[data-arrow-list]") !== container) continue;
      if (row.hasAttribute("data-arrow-ignore")) continue;
      if (isElementVisible(row)) out.push(row);
    }
    return out;
  }
  if (container.tagName === "TBODY") {
    const out = [];
    const children = container.children;
    for (let i = 0; i < children.length; i++) {
      const tr = children[i];
      if (tr.tagName !== "TR") continue;
      if (tr.hasAttribute("data-arrow-ignore")) continue;
      if (tr.children.length === 1 && Number(tr.children[0].getAttribute("colspan") || 1) > 1) continue;
      if (isElementVisible(tr)) out.push(tr);
    }
    return out;
  }
  return [];
}

function getEditableInputsInRow(row) {
  const all = row.querySelectorAll("input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit'])");
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const inp = all[i];
    if (!inp.disabled && !inp.readOnly && isElementVisible(inp)) out.push(inp);
  }
  return out;
}

function focusRowElement(row, options = {}) {
  const { preferInput = false, colName = null, colIndex = 0 } = options;
  if (preferInput) {
    let targetInput = null;
    if (colName) {
      const byCol = row.querySelector(`input[data-arrow-col="${colName}"]:not(:disabled)`);
      if (byCol && isElementVisible(byCol)) targetInput = byCol;
    }
    if (!targetInput) {
      const inputs = getEditableInputsInRow(row);
      targetInput = inputs[Math.min(colIndex, inputs.length - 1)] || inputs[0] || null;
    }
    if (targetInput) {
      targetInput.focus({ preventScroll: true });
      if (typeof targetInput.select === "function") targetInput.select();
      targetInput.scrollIntoView({ block: "nearest" });
      return true;
    }
  }
  if (!row.hasAttribute("tabindex")) row.setAttribute("tabindex", "-1");
  row.setAttribute("data-arrow-focus", "true");
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: "nearest" });
  return true;
}

function findPrimaryMultiLineContainer(scope) {
  const candidates = scope.querySelectorAll("[data-arrow-list], tbody");
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (el.hasAttribute("data-arrow-ignore")) continue;
    const rows = getNavigableRows(el);
    if (rows.length > 1) return { container: el, rows };
  }
  return null;
}

export function handleGlobalListArrowKeyDown(event) {
  if (event.defaultPrevented) return;
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;

  const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
  if (!(target instanceof HTMLElement)) return;

  // Enter sobre una fila enfocada con ↑↓ ejecuta su acción principal
  if (event.key === "Enter" && target.getAttribute("data-arrow-focus") === "true") {
    event.preventDefault();
    if (event.repeat) return;
    const primary = target.querySelector("[data-row-primary-action]:not(:disabled)");
    if (primary instanceof HTMLElement && isElementVisible(primary)) {
      primary.click();
      return;
    }
    if (
      target.classList.contains("cursor-pointer") ||
      target.hasAttribute("data-clickable-row")
    ) {
      target.click();
      return;
    }
    const fallback = target.querySelector("button:not(:disabled), a[href]");
    if (fallback instanceof HTMLElement && isElementVisible(fallback)) {
      fallback.click();
    }
    return;
  }

  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  if (isPopupOpen()) return;
  if (target.closest('[data-arrow-native="true"]')) return;

  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
  if (tag === "INPUT") {
    const type = (target.getAttribute("type") || "text").toLowerCase();
    if (type === "range" || type === "date" || type === "time" || type === "datetime-local") return;
  }

  const delta = event.key === "ArrowDown" ? 1 : -1;

  // 1. Si el foco ya está dentro de una fila de tabla o lista marcada
  const currentRow = target.closest("[data-arrow-row], tbody > tr");
  if (currentRow instanceof HTMLElement) {
    const container = currentRow.closest("[data-arrow-list]") || currentRow.closest("tbody");
    if (container instanceof HTMLElement && !container.hasAttribute("data-arrow-ignore")) {
      const rows = getNavigableRows(container);
      if (rows.length > 1) {
        const idx = rows.indexOf(currentRow);
        if (idx !== -1) {
          const nextIdx = Math.max(0, Math.min(rows.length - 1, idx + delta));
          const isInput = tag === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((target.getAttribute("type") || "text").toLowerCase());
          if (isInput) {
            event.preventDefault();
            if (nextIdx !== idx) {
              const colName = target.getAttribute("data-arrow-col");
              const rowInputs = getEditableInputsInRow(currentRow);
              const colIndex = Math.max(0, rowInputs.indexOf(target));
              focusRowElement(rows[nextIdx], { preferInput: true, colName, colIndex });
            }
            return;
          }
          event.preventDefault();
          if (nextIdx !== idx) {
            focusRowElement(rows[nextIdx]);
          } else if (target !== currentRow) {
            focusRowElement(currentRow);
          }
          return;
        }
      }
    }
    return;
  }

  // 2. Si el foco está en un buscador o fuera de la tabla/lista, saltar a la lista principal con > 1 línea
  if (tag === "INPUT") {
    const type = (target.getAttribute("type") || "text").toLowerCase();
    // No interceptar inputs numéricos sueltos (Monto recibido, Monto a abonar, Costo, etc.)
    if (type === "number") return;
    // En el buscador de Ventas, solo saltar al carrito si está vacío y hay > 1 línea en el carrito
    if (target.hasAttribute("data-sale-search")) {
      if (target.value.trim() !== "") return;
      const cartInputs = Array.from(document.querySelectorAll(".sale-cart-qty-input")).filter(isElementVisible);
      if (cartInputs.length > 1) {
        event.preventDefault();
        const dest = delta > 0 ? cartInputs[0] : cartInputs[cartInputs.length - 1];
        dest.focus();
        dest.select?.();
      }
      return;
    }
    // No saltar si es un campo de formulario normal que no sea buscador ni esté dentro de un diálogo con lista
    const isSearchLike =
      type === "search" ||
      target.hasAttribute("data-shortcut-search") ||
      target.hasAttribute("data-list-search") ||
      /buscar|filtrar|nombre o referencia/i.test(
        `${target.getAttribute("placeholder") || ""} ${target.getAttribute("aria-label") || ""}`,
      );
    if (!isSearchLike) return;
  }

  const scope = getActiveScope();
  const found = findPrimaryMultiLineContainer(scope);
  if (!found) return;
  event.preventDefault();
  const destRow = delta > 0 ? found.rows[0] : found.rows[found.rows.length - 1];
  const preferInput = found.container.getAttribute("data-arrow-list") === "inputs";
  focusRowElement(destRow, { preferInput });
}
