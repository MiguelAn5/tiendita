/**
 * Módulo de Punto de Venta (POS) Multi-Venta (Fase 4):
 * - Varias cuentas abiertas simultáneas aisladas en IndexedDB.
 * - Buscador rápido + catálogo táctil + escáner de cámara directo en mostrador.
 * - Calculadora bidireccional Peso (kg) ↔ Monto en pesos ($) y edición de línea/precio.
 * - Resolución automática de precios históricos al activar Fecha de Venta específica.
 * - Cobro en Efectivo (con cálculo de cambio) o Fiado (con alta rápida de persona y pago inicial opcional).
 */

import {
  getAll,
  getById,
  saveOpenSale,
  removeOpenSale,
  resolveProductPriceAtDate,
  registerVentaOffline
} from './db.js';
import { syncNow } from './sync.js';
import {
  uuidv4,
  formatMoney,
  formatQty,
  roundMoneyNum,
  roundMoneyStr,
  roundQtyNum,
  roundQtyStr,
  sqlToDatetimeLocalInput,
  datetimeLocalInputToSql,
  toSqlDatetime,
  showToast,
  flushQueuedToasts
} from './utils.js';
import {
  createCameraScanner,
  populateCameraSelect,
  setSavedCameraId
} from './scanner.js';

let posProducts = [];
let posClientes = [];
let selectedCategory = '';
let activeMobilePane = 'catalogo'; // 'catalogo' | 'ticket'
let calcTargetProduct = null;
let editingLineId = null;
let lastCalcDriver = 'qty'; // 'qty' | 'amount'
const posCamera = createCameraScanner();

export function setPosMobilePane(paneName, { scrollTop = false } = {}) {
  activeMobilePane = paneName === 'ticket' ? 'ticket' : 'catalogo';
  const gridLayout = document.getElementById('pos-grid-layout');
  if (gridLayout) {
    gridLayout.dataset.mobilePane = activeMobilePane;
  }

  const btnCat = document.getElementById('btn-pos-pane-catalogo');
  const btnTic = document.getElementById('btn-pos-pane-ticket');
  if (btnCat) btnCat.setAttribute('aria-pressed', activeMobilePane === 'catalogo' ? 'true' : 'false');
  if (btnTic) btnTic.setAttribute('aria-pressed', activeMobilePane === 'ticket' ? 'true' : 'false');

  syncMobileCheckoutBar();

  if (scrollTop) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function syncMobileCheckoutBar() {
  const bar = document.getElementById('pos-mobile-checkout-bar');
  const tabBadge = document.getElementById('pos-mobile-tab-badge');
  const countEl = document.getElementById('pos-mobile-bar-count');
  const totalEl = document.getElementById('pos-mobile-bar-total');

  const sale = deps.getActiveSale();
  const items = Array.isArray(sale?.items) ? sale.items : [];

  let totalCentavos = 0;
  let totalLines = items.length;
  let pieceUnits = 0;
  for (const it of items) {
    totalCentavos += Math.round(roundMoneyNum(it.subtotal) * 100);
    if (it.modalidad_venta === 'pieza') {
      pieceUnits += roundQtyNum(it.cantidad);
    } else {
      pieceUnits += 1;
    }
  }
  const totalNum = totalCentavos / 100;

  if (tabBadge) {
    tabBadge.dataset.hasItems = totalLines > 0 ? 'true' : 'false';
    tabBadge.textContent = totalLines > 0
      ? `${pieceUnits} · ${formatMoney(totalNum)}`
      : '0';
  }

  if (countEl && sale) {
    const labelArts = pieceUnits === 1 ? '1 artículo' : `${pieceUnits} artículos`;
    countEl.textContent = `${sale.nombre} · ${labelArts}`;
  }
  if (totalEl) {
    totalEl.textContent = formatMoney(totalNum);
  }

  if (bar) {
    bar.hidden = !(activeMobilePane === 'catalogo' && totalLines > 0);
  }
}

let deps = {
  getActiveSale: () => null,
  onOpenSalesChanged: async () => {},
  onPatchSaleInMemory: () => {},
  onSaleCompleted: async () => {},
  onOpenNewClienteDialog: () => {}
};

function getEffectiveSaleDatetime(sale) {
  return sale?.fecha_venta ? sale.fecha_venta : toSqlDatetime();
}

export async function reloadPosCatalogAndClients() {
  const [rawProds, rawClients] = await Promise.all([
    getAll('productos'),
    getAll('clientes')
  ]);

  posProducts = rawProds
    .filter((p) => Number(p.activo ?? 1) === 1)
    .toSorted((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));

  posClientes = rawClients
    .filter((c) => Number(c.activo ?? 1) === 1)
    .toSorted((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));

  renderPosCategoryPills();
  renderPosClientesSelect();
  renderActiveTicketPanel();
}

function renderPosCategoryPills() {
  const container = document.getElementById('pos-category-pills');
  if (!container) return;

  const categorias = [...new Set(posProducts.map((p) => p.categoria || 'General'))]
    .toSorted((a, b) => a.localeCompare(b, 'es'));

  if (selectedCategory && !categorias.includes(selectedCategory)) {
    selectedCategory = '';
  }

  const makePill = (label, val) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cat-pill';
    btn.textContent = label;
    btn.setAttribute('aria-pressed', selectedCategory === val ? 'true' : 'false');
    btn.addEventListener('click', () => {
      selectedCategory = val;
      renderPosCategoryPills();
      renderPosProductsGrid();
    });
    return btn;
  };

  const pills = [makePill('Todos', ''), ...categorias.map((c) => makePill(c, c))];
  container.replaceChildren(...pills);
}

function renderPosProductsGrid() {
  const grid = document.getElementById('pos-products-grid');
  if (!grid) return;

  const q = (document.getElementById('pos-search-input')?.value || '').trim().toLowerCase();

  const filtered = posProducts.filter((p) => {
    if (selectedCategory && (p.categoria || 'General') !== selectedCategory) return false;
    if (!q) return true;
    return (
      String(p.nombre || '').toLowerCase().includes(q) ||
      String(p.codigo_barras || '').toLowerCase().includes(q) ||
      String(p.categoria || '').toLowerCase().includes(q)
    );
  });

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.gridColumn = '1 / -1';
    empty.textContent = posProducts.length === 0
      ? 'Registra productos en la sección "Productos" para comenzar a vender.'
      : 'Sin productos que coincidan con la búsqueda.';
    grid.replaceChildren(empty);
    return;
  }

  const sale = deps.getActiveSale();
  const saleItems = Array.isArray(sale?.items) ? sale.items : [];

  const cards = filtered.map((prod) => {
    const prodLines = saleItems.filter((it) => it.producto_id === prod.id);
    const inCart = prodLines.length > 0;

    const card = document.createElement('article');
    card.className = 'pos-prod-card';
    card.dataset.inCart = inCart ? 'true' : 'false';

    // Área principal táctil (nombre + precio grande + existencia)
    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'pos-prod-main';
    mainBtn.addEventListener('click', () => handlePosProductSelection(prod));

    const nameSpan = document.createElement('span');
    nameSpan.className = 'pos-prod-name';
    nameSpan.textContent = prod.nombre;

    const priceRow = document.createElement('div');
    priceRow.className = 'pos-prod-price-row';

    if (prod.precio_pieza !== null && prod.precio_pieza !== undefined) {
      const pWrap = document.createElement('span');
      const pVal = document.createElement('strong');
      pVal.className = 'pos-prod-price';
      pVal.textContent = formatMoney(prod.precio_pieza);
      const pUnit = document.createElement('span');
      pUnit.className = 'pos-prod-unit';
      pUnit.textContent = ' / pza';
      pWrap.append(pVal, pUnit);
      priceRow.appendChild(pWrap);
    }
    if (prod.precio_kilo !== null && prod.precio_kilo !== undefined) {
      const kWrap = document.createElement('span');
      const kVal = document.createElement('strong');
      kVal.className = 'pos-prod-price';
      kVal.textContent = formatMoney(prod.precio_kilo);
      const kUnit = document.createElement('span');
      kUnit.className = 'pos-prod-unit';
      kUnit.textContent = ' / kg';
      kWrap.append(kVal, kUnit);
      priceRow.appendChild(kWrap);
    }

    const metaRow = document.createElement('div');
    metaRow.className = 'pos-prod-meta';

    const stockNum = roundQtyNum(prod.stock_actual);
    const minNum = roundQtyNum(prod.stock_minimo ?? 0);
    const stockSpan = document.createElement('span');
    if (stockNum <= 0) {
      stockSpan.className = 'pos-stock-out';
      stockSpan.textContent = 'Sin stock';
    } else if (minNum > 0 && stockNum <= minNum) {
      stockSpan.className = 'pos-stock-low';
      stockSpan.textContent = `Quedan ${formatQty(prod.stock_actual, prod.unidad_inventario)}`;
    } else {
      stockSpan.textContent = `${formatQty(prod.stock_actual, prod.unidad_inventario)} disp.`;
    }
    metaRow.appendChild(stockSpan);

    if (prod.categoria) {
      const catSpan = document.createElement('span');
      catSpan.textContent = `· ${prod.categoria}`;
      metaRow.appendChild(catSpan);
    }

    // Si está en la cuenta como peso o múltiples líneas, mostrar resumen claro en la tarjeta
    const isSinglePieceLine =
      prod.tipo_venta === 'pieza' &&
      prodLines.length === 1 &&
      prodLines[0].modalidad_venta === 'pieza';

    if (inCart && !isSinglePieceLine) {
      let subCents = 0;
      let totalKg = 0;
      let totalPza = 0;
      for (const ln of prodLines) {
        subCents += Math.round(roundMoneyNum(ln.subtotal) * 100);
        if (ln.modalidad_venta === 'peso') totalKg += roundQtyNum(ln.cantidad);
        else totalPza += roundQtyNum(ln.cantidad);
      }
      const parts = [];
      if (totalPza > 0) parts.push(formatQty(totalPza, 'pieza'));
      if (totalKg > 0) parts.push(formatQty(totalKg, 'kg'));

      const cartPill = document.createElement('span');
      cartPill.className = 'pos-cart-pill';
      cartPill.textContent = `${parts.join(' + ')} · ${formatMoney(subCents / 100)}`;
      metaRow.appendChild(cartPill);
    }

    mainBtn.append(nameSpan, priceRow, metaRow);

    // Zona derecha de acción rápida (+ o control − / cantidad / +)
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'pos-prod-ctrl';

    if (!inCart) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'pos-qty-btn pos-qty-add';
      addBtn.textContent = '+';
      addBtn.setAttribute('aria-label', `Agregar ${prod.nombre} a la cuenta`);
      addBtn.addEventListener('click', () => handlePosProductSelection(prod));
      ctrlWrap.appendChild(addBtn);
    } else if (isSinglePieceLine) {
      const targetLine = prodLines[0];
      const currQty = roundQtyNum(targetLine.cantidad);

      const minusBtn = document.createElement('button');
      minusBtn.type = 'button';
      minusBtn.className = 'pos-qty-btn pos-qty-minus';
      minusBtn.textContent = '−';
      minusBtn.setAttribute('aria-label', `Restar 1 de ${prod.nombre}`);
      minusBtn.addEventListener('click', async () => {
        const currentSale = deps.getActiveSale();
        if (!currentSale) return;
        const curItems = Array.isArray(currentSale.items) ? currentSale.items : [];
        const nextQty = currQty - 1;
        const nextItems = nextQty <= 0
          ? curItems.filter((x) => x.line_id !== targetLine.line_id)
          : curItems.map((x) =>
              x.line_id === targetLine.line_id
                ? {
                    ...x,
                    cantidad: roundQtyStr(nextQty),
                    subtotal: roundMoneyStr(roundMoneyNum(Number(x.precio_unitario) * nextQty))
                  }
                : x
            );
        await saveOpenSale({ ...currentSale, items: nextItems });
        await deps.onOpenSalesChanged();
        renderActiveTicketPanel();
      });

      const qtyBadge = document.createElement('span');
      qtyBadge.className = 'pos-qty-count';
      qtyBadge.textContent = String(currQty);

      const plusBtn = document.createElement('button');
      plusBtn.type = 'button';
      plusBtn.className = 'pos-qty-btn pos-qty-plus';
      plusBtn.textContent = '+';
      plusBtn.setAttribute('aria-label', `Sumar 1 de ${prod.nombre}`);
      plusBtn.addEventListener('click', () => handlePosProductSelection(prod));

      ctrlWrap.append(minusBtn, qtyBadge, plusBtn);
    } else {
      // Producto por peso o ambos ya en cuenta: botón − para quitar última línea / editar y + para calculadora
      const lastLine = prodLines[prodLines.length - 1];

      const editOrRemoveBtn = document.createElement('button');
      editOrRemoveBtn.type = 'button';
      editOrRemoveBtn.className = 'pos-qty-btn pos-qty-minus';
      editOrRemoveBtn.textContent = '−';
      editOrRemoveBtn.setAttribute('aria-label', `Quitar ${prod.nombre} de la cuenta`);
      editOrRemoveBtn.addEventListener('click', async () => {
        const currentSale = deps.getActiveSale();
        if (!currentSale) return;
        const curItems = Array.isArray(currentSale.items) ? currentSale.items : [];
        const nextItems = curItems.filter((x) => x.line_id !== lastLine.line_id);
        await saveOpenSale({ ...currentSale, items: nextItems });
        await deps.onOpenSalesChanged();
        renderActiveTicketPanel();
      });

      const plusBtn = document.createElement('button');
      plusBtn.type = 'button';
      plusBtn.className = 'pos-qty-btn pos-qty-plus';
      plusBtn.textContent = '+';
      plusBtn.setAttribute('aria-label', `Editar o agregar más de ${prod.nombre}`);
      plusBtn.addEventListener('click', () =>
        openQuantityCalculatorDialog({
          prod,
          existingLine: prodLines.length === 1 ? lastLine : null
        })
      );

      ctrlWrap.append(editOrRemoveBtn, plusBtn);
    }

    card.append(mainBtn, ctrlWrap);
    return card;
  });

  grid.replaceChildren(...cards);
}

/**
 * Al tocar o escanear un producto en el POS:
 * - Si solo es por pieza -> agrega +1 pieza de inmediato con el precio vigente en la fecha de la venta.
 * - Si es por peso o ambos -> abre la calculadora rápida Pieza / Peso (kg) ↔ Monto ($).
 */
export async function handlePosProductSelection(prod) {
  if (prod.tipo_venta === 'pieza') {
    await addOrIncrementLineInActiveSale({
      prod,
      modalidad: 'pieza',
      cantidad: 1
    });
    return;
  }
  await openQuantityCalculatorDialog({ prod });
}

export async function addOrIncrementLineInActiveSale({
  prod,
  modalidad = 'pieza',
  cantidad = 1,
  customUnitPrice = null,
  exactSubtotal = null,
  replaceLineId = null
}) {
  const sale = deps.getActiveSale();
  if (!sale) return;

  const fechaVenta = getEffectiveSaleDatetime(sale);
  const resolvedPrice = customUnitPrice !== null && customUnitPrice !== ''
    ? roundMoneyStr(customUnitPrice)
    : (await resolveProductPriceAtDate(prod.id, modalidad, fechaVenta)) ||
      roundMoneyStr(modalidad === 'peso' ? prod.precio_kilo : prod.precio_pieza);

  const manualPriceLocked = customUnitPrice !== null && customUnitPrice !== '';
  const items = Array.isArray(sale.items) ? [...sale.items] : [];

  if (replaceLineId) {
    const idx = items.findIndex((x) => x.line_id === replaceLineId);
    if (idx >= 0) {
      const cantNum = roundQtyNum(cantidad);
      const calcSub = exactSubtotal !== null
        ? roundMoneyNum(exactSubtotal)
        : roundMoneyNum(Number(resolvedPrice) * cantNum);

      items[idx] = {
        ...items[idx],
        modalidad_venta: modalidad,
        precio_unitario: resolvedPrice,
        precio_manual: manualPriceLocked,
        cantidad: roundQtyStr(cantNum),
        subtotal: roundMoneyStr(calcSub)
      };
      await saveOpenSale({ ...sale, items });
      await deps.onOpenSalesChanged();
      renderActiveTicketPanel();
      return;
    }
  }

  // Si es la misma modalidad, mismo precio y sin subtotal especial pactado, acumular cantidad
  const existingIdx = exactSubtotal === null
    ? items.findIndex(
        (it) =>
          it.producto_id === prod.id &&
          it.modalidad_venta === modalidad &&
          it.precio_unitario === resolvedPrice
      )
    : -1;

  if (existingIdx >= 0) {
    const prev = items[existingIdx];
    const nuevaCant = roundQtyNum(prev.cantidad) + roundQtyNum(cantidad);
    items[existingIdx] = {
      ...prev,
      cantidad: roundQtyStr(nuevaCant),
      subtotal: roundMoneyStr(roundMoneyNum(Number(resolvedPrice) * nuevaCant))
    };
  } else {
    const cantNum = roundQtyNum(cantidad);
    const subNum = exactSubtotal !== null
      ? roundMoneyNum(exactSubtotal)
      : roundMoneyNum(Number(resolvedPrice) * cantNum);

    items.push({
      line_id: uuidv4(),
      producto_id: prod.id,
      codigo_barras: prod.codigo_barras || null,
      nombre_producto: prod.nombre,
      modalidad_venta: modalidad,
      precio_unitario: resolvedPrice,
      precio_manual: manualPriceLocked,
      cantidad: roundQtyStr(cantNum),
      subtotal: roundMoneyStr(subNum)
    });
  }

  await saveOpenSale({ ...sale, items });
  await deps.onOpenSalesChanged();
  renderActiveTicketPanel();
}

/**
 * Recalcula los precios unitarios de la cuenta activa cuando el cajero cambia la fecha de la venta.
 */
async function recalculateTicketPricesForDate(sale, newFechaSql) {
  const fechaTarget = newFechaSql || toSqlDatetime();
  const items = Array.isArray(sale.items) ? [...sale.items] : [];
  let changedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.precio_manual) continue;
    const precioHistorico = await resolveProductPriceAtDate(
      item.producto_id,
      item.modalidad_venta,
      fechaTarget
    );
    if (precioHistorico && precioHistorico !== item.precio_unitario) {
      changedCount++;
      const sub = roundMoneyNum(Number(precioHistorico) * roundQtyNum(item.cantidad));
      items[i] = {
        ...item,
        precio_unitario: precioHistorico,
        subtotal: roundMoneyStr(sub)
      };
    }
  }

  await saveOpenSale({
    ...sale,
    fecha_venta: newFechaSql,
    items
  });
  await deps.onOpenSalesChanged();
  renderActiveTicketPanel();

  if (changedCount > 0) {
    showToast(`Se actualizaron ${changedCount} precio(s) según la fecha seleccionada`, 'info');
  }
}

/**
 * Diálogo de Calculadora Peso (kg) ↔ Monto ($) y Edición de Línea
 */
async function openQuantityCalculatorDialog({ prod, existingLine = null }) {
  const dialog = document.getElementById('dialog-pos-cantidad');
  const form = document.getElementById('form-pos-cantidad');
  if (!(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  calcTargetProduct = prod;
  editingLineId = existingLine ? existingLine.line_id : null;
  dialog.returnValue = '';

  const sale = deps.getActiveSale();
  const fechaVenta = getEffectiveSaleDatetime(sale);

  document.getElementById('pos-calc-title').textContent = existingLine
    ? `Editar en cuenta: ${prod.nombre}`
    : `Agregar: ${prod.nombre}`;

  const fieldsetMod = document.getElementById('pos-calc-modalidad-group');
  const radioPieza = document.getElementById('pos-calc-mod-pieza');
  const radioPeso = document.getElementById('pos-calc-mod-peso');

  let initialMod = existingLine
    ? existingLine.modalidad_venta
    : (prod.tipo_venta === 'peso' ? 'peso' : (prod.tipo_venta === 'ambos' ? 'peso' : 'pieza'));

  if (prod.tipo_venta === 'ambos') {
    fieldsetMod.hidden = false;
  } else {
    fieldsetMod.hidden = true;
    initialMod = prod.tipo_venta;
  }

  radioPieza.checked = initialMod === 'pieza';
  radioPeso.checked = initialMod === 'peso';

  const priceInput = document.getElementById('pos-calc-precio');
  const qtyInput = document.getElementById('pos-calc-cantidad');
  const amtInput = document.getElementById('pos-calc-importe');
  const amtGroup = document.getElementById('pos-calc-importe-group');
  const weightPresets = document.getElementById('pos-calc-weight-presets');
  const qtyLabel = document.getElementById('pos-calc-cantidad-label');

  const syncCalculatorMode = async (preserveExistingValues = false) => {
    const mod = radioPeso.checked ? 'peso' : 'pieza';
    let unitPrice = existingLine && preserveExistingValues
      ? existingLine.precio_unitario
      : await resolveProductPriceAtDate(prod.id, mod, fechaVenta);

    if (!unitPrice) {
      unitPrice = roundMoneyStr(mod === 'peso' ? prod.precio_kilo : prod.precio_pieza);
    }
    priceInput.value = unitPrice;

    if (mod === 'peso') {
      qtyLabel.textContent = 'Peso en kilogramos (kg)';
      qtyInput.step = '0.001';
      qtyInput.min = '0.001';
      amtGroup.hidden = false;
      weightPresets.hidden = false;
      if (!preserveExistingValues) {
        qtyInput.value = '0.500';
        lastCalcDriver = 'qty';
      }
    } else {
      qtyLabel.textContent = 'Cantidad de piezas';
      qtyInput.step = '1';
      qtyInput.min = '1';
      amtGroup.hidden = true;
      weightPresets.hidden = true;
      if (!preserveExistingValues) {
        qtyInput.value = '1';
        lastCalcDriver = 'qty';
      }
    }

    if (preserveExistingValues && existingLine) {
      qtyInput.value = mod === 'pieza'
        ? String(roundQtyNum(existingLine.cantidad))
        : roundQtyStr(existingLine.cantidad);
      amtInput.value = roundMoneyStr(existingLine.subtotal);
      lastCalcDriver = 'qty';
    } else {
      recomputeFromQty();
    }
  };

  const recomputeFromQty = () => {
    lastCalcDriver = 'qty';
    const price = roundMoneyNum(priceInput.value);
    const qty = roundQtyNum(qtyInput.value);
    const sub = roundMoneyNum(price * qty);
    amtInput.value = sub > 0 ? roundMoneyStr(sub) : '';
    updateBanner(qty, sub);
  };

  const recomputeFromAmount = () => {
    lastCalcDriver = 'amount';
    const price = roundMoneyNum(priceInput.value);
    const amt = roundMoneyNum(amtInput.value);
    if (price > 0 && amt > 0) {
      const qty = roundQtyNum(amt / price);
      qtyInput.value = roundQtyStr(qty);
      updateBanner(qty, amt);
    } else {
      qtyInput.value = '';
      updateBanner(0, 0);
    }
  };

  const updateBanner = (qty, sub) => {
    const mod = radioPeso.checked ? 'kg' : 'pieza';
    const banner = document.getElementById('pos-calc-summary');
    if (banner) {
      banner.textContent = `Se cobrará: ${formatQty(qty, mod)} × ${formatMoney(priceInput.value)} = ${formatMoney(sub)}`;
    }
  };

  radioPieza.onchange = () => syncCalculatorMode(false);
  radioPeso.onchange = () => syncCalculatorMode(false);
  qtyInput.oninput = recomputeFromQty;
  amtInput.oninput = recomputeFromAmount;
  priceInput.oninput = () => {
    if (lastCalcDriver === 'amount' && radioPeso.checked) {
      recomputeFromAmount();
    } else {
      recomputeFromQty();
    }
  };

  // Botones rápidos de peso (250g, 500g, 1kg) y de monto ($20, $30, $50)
  for (const btn of form.querySelectorAll('[data-preset-kg]')) {
    btn.onclick = () => {
      qtyInput.value = btn.dataset.presetKg;
      recomputeFromQty();
    };
  }
  for (const btn of form.querySelectorAll('[data-preset-mxn]')) {
    btn.onclick = () => {
      amtInput.value = btn.dataset.presetMxn;
      recomputeFromAmount();
    };
  }

  await syncCalculatorMode(Boolean(existingLine));
  dialog.showModal();
  if (radioPeso.checked) {
    amtInput.focus();
    amtInput.select();
  } else {
    qtyInput.focus();
    qtyInput.select();
  }
}

export function renderPosClientesSelect(selectedIdOverride = null) {
  const sel = document.getElementById('pos-cliente-id');
  if (!(sel instanceof HTMLSelectElement)) return;

  const sale = deps.getActiveSale();
  const targetVal = selectedIdOverride ?? sale?.cliente_id ?? '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = posClientes.length === 0
    ? '— Registra una persona con "+ Nueva persona" —'
    : '— Selecciona a quién se le fía —';

  const opts = posClientes.map((c) => {
    const o = document.createElement('option');
    o.value = c.id;
    const deuda = roundMoneyNum(c.saldo_pendiente);
    o.textContent = deuda > 0
      ? `${c.nombre} (Debe ${formatMoney(deuda)})`
      : `${c.nombre} (Sin adeudo)`;
    return o;
  });

  sel.replaceChildren(placeholder, ...opts);
  if (targetVal && posClientes.some((c) => c.id === targetVal)) {
    sel.value = targetVal;
  }
}

export function renderActiveTicketPanel() {
  const sale = deps.getActiveSale();
  if (!sale) return;

  const heading = document.getElementById('active-sale-heading');
  if (heading) heading.textContent = sale.nombre;

  // Sincronizar control de fecha histórica
  const chkFecha = document.getElementById('pos-usar-fecha-especifica');
  const wrapFecha = document.getElementById('pos-fecha-especifica-wrap');
  const inputFecha = document.getElementById('pos-fecha-venta');

  const hasCustomDate = Boolean(sale.fecha_venta);
  if (chkFecha instanceof HTMLInputElement) chkFecha.checked = hasCustomDate;
  if (wrapFecha) wrapFecha.hidden = !hasCustomDate;
  if (inputFecha instanceof HTMLInputElement && hasCustomDate) {
    inputFecha.value = sqlToDatetimeLocalInput(sale.fecha_venta);
  }

  // Renderizar líneas del carrito
  const cartList = document.getElementById('pos-cart-items');
  const emptyCart = document.getElementById('pos-cart-empty');
  const items = Array.isArray(sale.items) ? sale.items : [];

  let totalCentavos = 0;
  for (const it of items) {
    totalCentavos += Math.round(roundMoneyNum(it.subtotal) * 100);
  }
  const totalNum = totalCentavos / 100;

  if (items.length === 0) {
    cartList?.replaceChildren();
    if (cartList) cartList.hidden = true;
    if (emptyCart) emptyCart.hidden = false;
  } else {
    if (cartList) cartList.hidden = false;
    if (emptyCart) emptyCart.hidden = true;

    const lineNodes = items.map((item) => {
      const li = document.createElement('li');
      li.className = 'cart-line';

      const info = document.createElement('div');
      info.className = 'cart-line-info';

      const title = document.createElement('span');
      title.className = 'cart-line-title';
      title.textContent = item.nombre_producto;

      const sub = document.createElement('span');
      sub.className = 'cart-line-sub';
      const unitLbl = item.modalidad_venta === 'peso' ? 'kg' : 'pieza';
      sub.textContent = `${formatQty(item.cantidad, unitLbl)} × ${formatMoney(item.precio_unitario)}${item.precio_manual ? ' (precio ajustado)' : ''}`;

      info.append(title, sub);

      const controls = document.createElement('div');
      controls.className = 'cart-line-controls';

      if (item.modalidad_venta === 'pieza') {
        const btnMinus = document.createElement('button');
        btnMinus.type = 'button';
        btnMinus.className = 'btn btn-ghost btn-sm';
        btnMinus.textContent = '−';
        btnMinus.setAttribute('aria-label', `Restar 1 pieza de ${item.nombre_producto}`);
        btnMinus.addEventListener('click', async () => {
          const nextQty = roundQtyNum(item.cantidad) - 1;
          const nextItems = nextQty <= 0
            ? items.filter((x) => x.line_id !== item.line_id)
            : items.map((x) =>
                x.line_id === item.line_id
                  ? {
                      ...x,
                      cantidad: roundQtyStr(nextQty),
                      subtotal: roundMoneyStr(roundMoneyNum(Number(x.precio_unitario) * nextQty))
                    }
                  : x
              );
          await saveOpenSale({ ...sale, items: nextItems });
          await deps.onOpenSalesChanged();
          renderActiveTicketPanel();
        });

        const btnPlus = document.createElement('button');
        btnPlus.type = 'button';
        btnPlus.className = 'btn btn-tonal btn-sm';
        btnPlus.textContent = '+';
        btnPlus.setAttribute('aria-label', `Sumar 1 pieza de ${item.nombre_producto}`);
        btnPlus.addEventListener('click', async () => {
          const nextQty = roundQtyNum(item.cantidad) + 1;
          const nextItems = items.map((x) =>
            x.line_id === item.line_id
              ? {
                  ...x,
                  cantidad: roundQtyStr(nextQty),
                  subtotal: roundMoneyStr(roundMoneyNum(Number(x.precio_unitario) * nextQty))
                }
              : x
          );
          await saveOpenSale({ ...sale, items: nextItems });
          await deps.onOpenSalesChanged();
          renderActiveTicketPanel();
        });

        controls.append(btnMinus, btnPlus);
      }

      const btnEditLine = document.createElement('button');
      btnEditLine.type = 'button';
      btnEditLine.className = 'btn btn-ghost btn-sm';
      btnEditLine.textContent = 'Editar';
      btnEditLine.setAttribute('aria-label', `Editar cantidad o precio de ${item.nombre_producto}`);
      btnEditLine.addEventListener('click', async () => {
        const prod = await getById('productos', item.producto_id);
        if (prod) {
          await openQuantityCalculatorDialog({ prod, existingLine: item });
        }
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-danger-outline btn-sm';
      btnDel.textContent = '×';
      btnDel.setAttribute('aria-label', `Quitar ${item.nombre_producto} de la venta`);
      btnDel.addEventListener('click', async () => {
        const nextItems = items.filter((x) => x.line_id !== item.line_id);
        await saveOpenSale({ ...sale, items: nextItems });
        await deps.onOpenSalesChanged();
        renderActiveTicketPanel();
      });

      controls.append(btnEditLine, btnDel);

      const amt = document.createElement('strong');
      amt.className = 'cart-line-amount';
      amt.textContent = formatMoney(item.subtotal);

      li.append(info, controls, amt);
      return li;
    });

    cartList?.replaceChildren(...lineNodes);
  }

  // Actualizar Total y Panel de Pago (Efectivo vs Fiado)
  const totalEl = document.getElementById('pos-total-amount');
  if (totalEl) totalEl.textContent = formatMoney(totalNum);

  const tipoPago = sale.tipo_pago === 'fiado' ? 'fiado' : 'efectivo';
  const radioEf = document.getElementById('pos-pago-efectivo');
  const radioFi = document.getElementById('pos-pago-fiado');
  if (radioEf instanceof HTMLInputElement) radioEf.checked = tipoPago === 'efectivo';
  if (radioFi instanceof HTMLInputElement) radioFi.checked = tipoPago === 'fiado';

  const panelEf = document.getElementById('pos-panel-efectivo');
  const panelFi = document.getElementById('pos-panel-fiado');
  if (panelEf) panelEf.hidden = tipoPago !== 'efectivo';
  if (panelFi) panelFi.hidden = tipoPago !== 'fiado';

  const inputRecibido = document.getElementById('pos-efectivo-recibido');
  if (inputRecibido instanceof HTMLInputElement && document.activeElement !== inputRecibido) {
    inputRecibido.value = sale.efectivo_recibido ?? '';
  }

  const inputPagoInicial = document.getElementById('pos-pago-inicial');
  if (inputPagoInicial instanceof HTMLInputElement && document.activeElement !== inputPagoInicial) {
    inputPagoInicial.value = sale.pago_inicial ?? '';
  }

  const inputNotas = document.getElementById('pos-notas');
  if (inputNotas instanceof HTMLInputElement && document.activeElement !== inputNotas) {
    inputNotas.value = sale.notas ?? '';
  }

  const selCliente = document.getElementById('pos-cliente-id');
  if (selCliente instanceof HTMLSelectElement) {
    selCliente.value = sale.cliente_id || '';
  }

  updateCheckoutCalculations(totalNum, tipoPago);
  syncMobileCheckoutBar();
  renderPosProductsGrid();
}

function updateCheckoutCalculations(totalNum, tipoPago) {
  const btnSubmit = document.getElementById('btn-completar-venta');
  if (btnSubmit) {
    btnSubmit.disabled = totalNum <= 0;
    btnSubmit.textContent = tipoPago === 'fiado'
      ? `Registrar venta fiada (${formatMoney(totalNum)})`
      : `Cobrar en efectivo (${formatMoney(totalNum)})`;
  }

  if (tipoPago === 'efectivo') {
    const rawRec = document.getElementById('pos-efectivo-recibido')?.value;
    const recibido = rawRec !== '' && rawRec !== undefined ? roundMoneyNum(rawRec) : totalNum;
    const banner = document.getElementById('pos-cambio-output');
    if (banner) {
      if (totalNum <= 0) {
        banner.textContent = 'Cambio a entregar: $0.00';
      } else if (recibido + 0.001 < totalNum) {
        banner.textContent = `Faltan ${formatMoney(totalNum - recibido)} para cubrir el total`;
      } else {
        banner.textContent = `Cambio a entregar: ${formatMoney(recibido - totalNum)}`;
      }
    }
  } else {
    const rawIni = document.getElementById('pos-pago-inicial')?.value;
    const inicial = rawIni !== '' && rawIni !== undefined ? roundMoneyNum(rawIni) : 0;
    const resta = Math.max(0, roundMoneyNum(totalNum - inicial));
    const banner = document.getElementById('pos-fiado-restante-output');
    if (banner) {
      banner.textContent = `Saldo que quedará fiado: ${formatMoney(resta)}`;
    }
  }
}

export function stopPosCamera() {
  posCamera.stop();
  const dlg = document.getElementById('dialog-pos-camara');
  if (dlg instanceof HTMLDialogElement && dlg.open) {
    dlg.close();
  }
}

export function initPosModule(options = {}) {
  deps = { ...deps, ...options };

  // Conmutador móvil Catálogo <-> Cuenta y barra inferior de cobro rápido
  document.getElementById('btn-pos-pane-catalogo')?.addEventListener('click', () => {
    setPosMobilePane('catalogo');
  });
  document.getElementById('btn-pos-pane-ticket')?.addEventListener('click', () => {
    setPosMobilePane('ticket', { scrollTop: true });
  });
  document.getElementById('btn-pos-mobile-go-ticket')?.addEventListener('click', () => {
    setPosMobilePane('ticket', { scrollTop: true });
  });
  document.getElementById('btn-pos-back-catalog')?.addEventListener('click', () => {
    setPosMobilePane('catalogo', { scrollTop: true });
  });

  // Buscador / lector rápido en POS
  const searchForm = document.getElementById('form-pos-search');
  const searchInput = document.getElementById('pos-search-input');

  searchInput?.addEventListener('input', () => renderPosProductsGrid());

  searchForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (searchInput?.value || '').trim();
    if (!val) return;

    const exact = posProducts.find(
      (p) => p.codigo_barras && p.codigo_barras.toLowerCase() === val.toLowerCase()
    );
    if (exact) {
      searchInput.value = '';
      renderPosProductsGrid();
      await handlePosProductSelection(exact);
      return;
    }

    const qLower = val.toLowerCase();
    const matches = posProducts.filter(
      (p) =>
        String(p.nombre || '').toLowerCase().includes(qLower) ||
        String(p.codigo_barras || '').toLowerCase().includes(qLower)
    );
    if (matches.length === 1) {
      searchInput.value = '';
      renderPosProductsGrid();
      await handlePosProductSelection(matches[0]);
    } else if (matches.length === 0) {
      showToast(`No se encontró ningún producto con "${val}"`, 'error');
    }
  });

  // Cámara rápida dentro del POS
  const btnPosCam = document.getElementById('btn-pos-camera');
  const dlgPosCam = document.getElementById('dialog-pos-camara');
  const posCamSelect = document.getElementById('pos-select-camera-device');
  const posCamSelectWrap = document.getElementById('pos-cam-select-wrap');

  const startPosCameraStream = async (preferredId = '') => {
    await posCamera.start({
      videoEl: document.getElementById('pos-camera-video'),
      statusEl: document.getElementById('pos-camera-status'),
      deviceId: preferredId,
      onCamerasListed: (cams, activeDevId) => {
        populateCameraSelect(posCamSelect, cams, activeDevId);
        if (posCamSelectWrap) posCamSelectWrap.hidden = cams.length <= 1;
      },
      onDetected: async (code) => {
        stopPosCamera();
        const prod = posProducts.find(
          (p) => p.codigo_barras && p.codigo_barras.toLowerCase() === code.toLowerCase()
        );
        if (prod) {
          await handlePosProductSelection(prod);
        } else {
          showToast(`Código "${code}" no registrado en catálogo`, 'error');
        }
      }
    });
  };

  btnPosCam?.addEventListener('click', async () => {
    if (!(dlgPosCam instanceof HTMLDialogElement)) return;
    dlgPosCam.showModal();
    await startPosCameraStream();
  });

  posCamSelect?.addEventListener('change', async () => {
    if (posCamSelect instanceof HTMLSelectElement) {
      setSavedCameraId(posCamSelect.value);
      if (posCamera.isRunning()) {
        await startPosCameraStream(posCamSelect.value);
      }
    }
  });

  dlgPosCam?.addEventListener('close', () => {
    posCamera.stop();
    flushQueuedToasts();
  });

  // Guardar calculadora de cantidad / peso / monto
  const calcDialog = document.getElementById('dialog-pos-cantidad');
  const calcForm = document.getElementById('form-pos-cantidad');

  calcForm?.addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.getAttribute('value') === 'cancel') return;
    e.preventDefault();
    if (!calcTargetProduct) return;

    const mod = document.getElementById('pos-calc-mod-peso').checked ? 'peso' : 'pieza';
    const priceVal = roundMoneyNum(document.getElementById('pos-calc-precio').value);
    const qtyVal = roundQtyNum(document.getElementById('pos-calc-cantidad').value);
    const amtVal = roundMoneyNum(document.getElementById('pos-calc-importe').value);

    if (priceVal <= 0 || qtyVal <= 0) {
      showToast('Verifica que la cantidad y el precio sean mayores a cero.', 'error');
      return;
    }

    const defaultHistorical = await resolveProductPriceAtDate(
      calcTargetProduct.id,
      mod,
      getEffectiveSaleDatetime(deps.getActiveSale())
    );
    const isCustomPrice = defaultHistorical && roundMoneyStr(priceVal) !== defaultHistorical;

    await addOrIncrementLineInActiveSale({
      prod: calcTargetProduct,
      modalidad: mod,
      cantidad: qtyVal,
      customUnitPrice: isCustomPrice ? roundMoneyStr(priceVal) : null,
      exactSubtotal: mod === 'peso' && lastCalcDriver === 'amount' && amtVal > 0 ? amtVal : null,
      replaceLineId: editingLineId
    });

    calcDialog.close('saved');
  });

  calcDialog?.addEventListener('close', () => {
    calcDialog.returnValue = '';
    editingLineId = null;
    flushQueuedToasts();
  });

  // Fecha histórica de la venta
  const chkFecha = document.getElementById('pos-usar-fecha-especifica');
  const inputFecha = document.getElementById('pos-fecha-venta');

  chkFecha?.addEventListener('change', async () => {
    const sale = deps.getActiveSale();
    if (!sale) return;
    if (chkFecha.checked) {
      const nowSql = toSqlDatetime();
      if (inputFecha instanceof HTMLInputElement) {
        inputFecha.value = sqlToDatetimeLocalInput(nowSql);
      }
      await recalculateTicketPricesForDate(sale, nowSql);
    } else {
      await recalculateTicketPricesForDate(sale, null);
    }
  });

  inputFecha?.addEventListener('change', async () => {
    const sale = deps.getActiveSale();
    if (!sale || !inputFecha.value) return;
    const sqlDt = datetimeLocalInputToSql(inputFecha.value);
    await recalculateTicketPricesForDate(sale, sqlDt);
  });

  // Tipo de pago (Efectivo vs Fiado) e inputs del ticket
  for (const r of document.querySelectorAll('input[name="pos_tipo_pago"]')) {
    r.addEventListener('change', async (e) => {
      const sale = deps.getActiveSale();
      if (!sale) return;
      await saveOpenSale({ ...sale, tipo_pago: e.target.value });
      await deps.onOpenSalesChanged();
      renderActiveTicketPanel();
    });
  }

  document.getElementById('pos-efectivo-recibido')?.addEventListener('input', async (e) => {
    const sale = deps.getActiveSale();
    if (!sale) return;
    const updated = await saveOpenSale({ ...sale, efectivo_recibido: e.target.value });
    deps.onPatchSaleInMemory(updated);
    const total = (updated.items || []).reduce((acc, x) => acc + roundMoneyNum(x.subtotal), 0);
    updateCheckoutCalculations(roundMoneyNum(total), 'efectivo');
  });

  for (const chip of document.querySelectorAll('[data-cash-preset]')) {
    chip.addEventListener('click', async () => {
      const sale = deps.getActiveSale();
      if (!sale) return;
      const total = roundMoneyNum((sale.items || []).reduce((acc, x) => acc + roundMoneyNum(x.subtotal), 0));
      const val = chip.dataset.cashPreset === 'exact' ? roundMoneyStr(total) : chip.dataset.cashPreset;
      const input = document.getElementById('pos-efectivo-recibido');
      if (input instanceof HTMLInputElement) input.value = val;
      const updated = await saveOpenSale({ ...sale, efectivo_recibido: val });
      deps.onPatchSaleInMemory(updated);
      updateCheckoutCalculations(total, 'efectivo');
    });
  }

  document.getElementById('pos-cliente-id')?.addEventListener('change', async (e) => {
    const sale = deps.getActiveSale();
    if (!sale) return;
    const updated = await saveOpenSale({ ...sale, cliente_id: e.target.value });
    deps.onPatchSaleInMemory(updated);
  });

  document.getElementById('pos-pago-inicial')?.addEventListener('input', async (e) => {
    const sale = deps.getActiveSale();
    if (!sale) return;
    const updated = await saveOpenSale({ ...sale, pago_inicial: e.target.value });
    deps.onPatchSaleInMemory(updated);
    const total = (updated.items || []).reduce((acc, x) => acc + roundMoneyNum(x.subtotal), 0);
    updateCheckoutCalculations(roundMoneyNum(total), 'fiado');
  });

  document.getElementById('pos-notas')?.addEventListener('input', async (e) => {
    const sale = deps.getActiveSale();
    if (!sale) return;
    const updated = await saveOpenSale({ ...sale, notas: e.target.value });
    deps.onPatchSaleInMemory(updated);
  });

  document.getElementById('btn-pos-nuevo-cliente')?.addEventListener('click', () => {
    deps.onOpenNewClienteDialog(async (nuevoCliente) => {
      await reloadPosCatalogAndClients();
      const sale = deps.getActiveSale();
      if (sale && nuevoCliente?.id) {
        await saveOpenSale({ ...sale, cliente_id: nuevoCliente.id, tipo_pago: 'fiado' });
        await deps.onOpenSalesChanged();
        renderPosClientesSelect(nuevoCliente.id);
        renderActiveTicketPanel();
      }
    });
  });

  // Cobrar / Completar Venta
  document.getElementById('form-pos-checkout')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sale = deps.getActiveSale();
    if (!sale || !Array.isArray(sale.items) || sale.items.length === 0) {
      showToast('Agrega al menos un producto a la cuenta antes de cobrar.', 'error');
      return;
    }

    const btn = document.getElementById('btn-completar-venta');
    try {
      if (btn) btn.disabled = true;

      const ventaRegistrada = await registerVentaOffline({
        fecha_venta: sale.fecha_venta || toSqlDatetime(),
        tipo_pago: sale.tipo_pago,
        cliente_id: sale.tipo_pago === 'fiado' ? sale.cliente_id : null,
        efectivo_recibido: sale.efectivo_recibido,
        pago_inicial: sale.pago_inicial,
        notas: sale.notas,
        detalles: sale.items
      });

      // Cerrar esta cuenta abierta (si era la única, removeOpenSale crea automáticamente una nueva limpia)
      await removeOpenSale(sale.id);
      setPosMobilePane('catalogo', { scrollTop: true });
      await deps.onSaleCompleted(ventaRegistrada);

      const cambioNum = roundMoneyNum(ventaRegistrada.cambio_entregado);
      if (ventaRegistrada.tipo_pago === 'efectivo') {
        showToast(
          cambioNum > 0
            ? `Venta ${ventaRegistrada.folio} cobrada · Cambio: ${formatMoney(cambioNum)}`
            : `Venta ${ventaRegistrada.folio} cobrada (${formatMoney(ventaRegistrada.total)})`,
          'success'
        );
      } else {
        showToast(
          `Venta fiada registrada a ${ventaRegistrada.cliente_nombre || 'cliente'} · Pendiente: ${formatMoney(ventaRegistrada.saldo_pendiente)}`,
          'success'
        );
      }

      syncNow();
    } catch (err) {
      showToast(err.message || 'No se pudo completar la venta', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}
