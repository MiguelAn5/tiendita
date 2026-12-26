/**
 * Módulo de Fase 3:
 * - Catálogo de Productos (pieza, peso o ambos) con validación accesible y búsqueda en vivo.
 * - Entradas, salidas y conteo físico de Inventario (deltas Offline-First).
 * - Historial de precios por fecha.
 * - Verificador de Precios con lector USB, cámara y acción rápida hacia la cuenta abierta activa.
 */

import {
  getAll,
  getById,
  getAllByIndex,
  saveProductoOffline,
  applyInventarioDeltaOffline
} from './db.js';
import { syncNow } from './sync.js';
import {
  formatMoney,
  formatQty,
  roundMoneyStr,
  roundQtyNum,
  roundQtyStr,
  showToast,
  flushQueuedToasts
} from './utils.js';
import {
  createCameraScanner,
  populateCameraSelect,
  setSavedCameraId
} from './scanner.js';

const DEFAULT_CATEGORIES = [
  'General',
  'Abarrotes',
  'Bebidas',
  'Cremería y Salchichonería',
  'Frutas y Verduras',
  'Dulcería y Botanas',
  'Panadería y Tortillería',
  'Limpieza e Higiene'
];

const LS_PROD_PAGE_SIZE_KEY = 'tiendita_productos_page_size';
const ALLOWED_PAGE_SIZES = [10, 20, 50, 100];

function loadSavedProductsPageSize() {
  const saved = Number(localStorage.getItem(LS_PROD_PAGE_SIZE_KEY) || '10');
  return ALLOWED_PAGE_SIZES.includes(saved) ? saved : 10;
}

let allProducts = [];
let filterLowStockOnly = false;
let currentProductsPage = 1;
let productsPageSize = loadSavedProductsPageSize();
let currentVerifierProduct = null;
let lastSearchedCode = '';
const cameraScanner = createCameraScanner();
const prodCameraScanner = createCameraScanner();

let callbacks = {
  onAddToActiveSale: async () => {},
  getActiveSaleName: () => 'cuenta activa',
  onNavigateView: () => {},
  onCatalogChanged: async () => {}
};

function makeBadge(text, variantClass) {
  const span = document.createElement('span');
  span.className = `badge ${variantClass}`;
  span.textContent = text;
  return span;
}

function formatModalidadLabel(tipoVenta) {
  if (tipoVenta === 'ambos') return { text: 'Ambos (Pza + Kg)', cls: 'badge-both' };
  if (tipoVenta === 'peso') return { text: 'Por peso (kg)', cls: 'badge-yellow' };
  return { text: 'Por pieza', cls: 'badge-blue' };
}

export async function reloadProductsData() {
  const raw = await getAll('productos');
  allProducts = raw
    .filter((p) => Number(p.activo ?? 1) === 1)
    .toSorted((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));

  renderCatalogSummaryAndFilters();
  renderProductsTable();

  if (currentVerifierProduct) {
    const refreshed = allProducts.find((p) => p.id === currentVerifierProduct.id) || null;
    currentVerifierProduct = refreshed;
    renderVerifierResult({ product: refreshed, searchedCode: lastSearchedCode });
  }
}

function renderCatalogSummaryAndFilters() {
  const total = allProducts.length;
  const granelMixtos = allProducts.filter((p) => p.tipo_venta === 'peso' || p.tipo_venta === 'ambos').length;
  const bajoStock = allProducts.filter((p) => roundQtyNum(p.stock_actual) <= roundQtyNum(p.stock_minimo)).length;

  const elTotal = document.getElementById('cat-stat-total');
  const elMixtos = document.getElementById('cat-stat-mixtos');
  const elBajo = document.getElementById('cat-stat-bajo');
  if (elTotal) elTotal.textContent = String(total);
  if (elMixtos) elMixtos.textContent = String(granelMixtos);
  if (elBajo) elBajo.textContent = String(bajoStock);

  // Poblar selector de categorías conservando la selección actual
  const selectCat = document.getElementById('select-filtro-categoria');
  if (selectCat instanceof HTMLSelectElement) {
    const prev = selectCat.value;
    const categorias = [...new Set(allProducts.map((p) => p.categoria || 'General'))]
      .toSorted((a, b) => a.localeCompare(b, 'es'));

    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = 'Todas las categorías';

    const opts = categorias.map((cat) => {
      const o = document.createElement('option');
      o.value = cat;
      o.textContent = cat;
      return o;
    });

    selectCat.replaceChildren(optAll, ...opts);
    if (categorias.includes(prev)) {
      selectCat.value = prev;
    }
  }
}

function getFilteredProducts() {
  const q = (document.getElementById('input-buscar-productos')?.value || '').trim().toLowerCase();
  const cat = document.getElementById('select-filtro-categoria')?.value || '';

  return allProducts.filter((p) => {
    if (cat && (p.categoria || 'General') !== cat) return false;
    if (filterLowStockOnly && roundQtyNum(p.stock_actual) > roundQtyNum(p.stock_minimo)) return false;
    if (!q) return true;
    const nombre = String(p.nombre || '').toLowerCase();
    const codigo = String(p.codigo_barras || '').toLowerCase();
    const categoria = String(p.categoria || '').toLowerCase();
    return nombre.includes(q) || codigo.includes(q) || categoria.includes(q);
  });
}

function buildPaginationItems(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages = [1];
  if (current > 3) {
    pages.push('...');
  }
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  for (let p = start; p <= end; p++) {
    pages.push(p);
  }
  if (current < total - 2) {
    pages.push('...');
  }
  pages.push(total);
  return pages;
}

function goToProductsPage(nextPage, { scrollTable = true } = {}) {
  currentProductsPage = Math.max(1, nextPage);
  renderProductsTable();

  if (scrollTable) {
    const anchor = document.getElementById('form-buscar-productos') || document.getElementById('productos-table-region');
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      if (rect.top < 0 || rect.top > window.innerHeight * 0.6) {
        anchor.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }
}

function renderProductsPaginationBar({ totalItems, totalPages, startIdx, endIdx }) {
  const nav = document.getElementById('productos-pagination');
  if (!nav) return;

  if (totalItems === 0) {
    nav.hidden = true;
    return;
  }

  nav.hidden = false;

  const summaryEl = document.getElementById('productos-page-summary');
  if (summaryEl) {
    const noun = totalItems === 1 ? 'producto' : 'productos';
    summaryEl.textContent = `Mostrando ${startIdx + 1}–${endIdx} de ${totalItems} ${noun}`;
  }

  const sizeSelect = document.getElementById('select-productos-page-size');
  if (sizeSelect instanceof HTMLSelectElement) {
    sizeSelect.value = String(productsPageSize);
  }

  const prevBtn = document.getElementById('btn-prod-page-prev');
  const nextBtn = document.getElementById('btn-prod-page-next');
  if (prevBtn instanceof HTMLButtonElement) {
    prevBtn.disabled = currentProductsPage <= 1;
  }
  if (nextBtn instanceof HTMLButtonElement) {
    nextBtn.disabled = currentProductsPage >= totalPages;
  }

  const compactEl = document.getElementById('productos-page-compact');
  if (compactEl) {
    compactEl.textContent = `Pág. ${currentProductsPage} / ${totalPages}`;
  }

  const pagesContainer = document.getElementById('productos-page-numbers');
  if (pagesContainer) {
    const tokens = buildPaginationItems(currentProductsPage, totalPages);
    const nodes = tokens.map((tok) => {
      if (tok === '...') {
        const span = document.createElement('span');
        span.className = 'page-ellipsis';
        span.setAttribute('aria-hidden', 'true');
        span.textContent = '…';
        return span;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'page-num-btn';
      btn.textContent = String(tok);
      btn.setAttribute('aria-label', `Ir a la página ${tok}`);
      if (tok === currentProductsPage) {
        btn.setAttribute('aria-current', 'page');
      }
      btn.addEventListener('click', () => {
        if (tok !== currentProductsPage) {
          goToProductsPage(tok);
        }
      });
      return btn;
    });
    pagesContainer.replaceChildren(...nodes);
  }
}

function renderProductsTable() {
  const tbody = document.getElementById('tbody-productos');
  const emptyBox = document.getElementById('productos-empty-state');
  const tableRegion = document.getElementById('productos-table-region');
  const paginationNav = document.getElementById('productos-pagination');
  if (!tbody) return;

  const list = getFilteredProducts();

  if (list.length === 0) {
    tbody.replaceChildren();
    if (tableRegion) tableRegion.hidden = true;
    if (paginationNav) paginationNav.hidden = true;
    if (emptyBox) {
      emptyBox.hidden = false;
      const msg = document.getElementById('productos-empty-msg');
      if (msg) {
        msg.textContent = allProducts.length === 0
          ? 'Aún no hay productos registrados en el catálogo.'
          : 'Ningún producto coincide con los filtros actuales.';
      }
    }
    return;
  }

  const totalItems = list.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / productsPageSize));
  if (currentProductsPage > totalPages) {
    currentProductsPage = totalPages;
  }
  if (currentProductsPage < 1) {
    currentProductsPage = 1;
  }

  const startIdx = (currentProductsPage - 1) * productsPageSize;
  const endIdx = Math.min(startIdx + productsPageSize, totalItems);
  const pageItems = list.slice(startIdx, endIdx);

  if (tableRegion) tableRegion.hidden = false;
  if (emptyBox) emptyBox.hidden = true;

  const rows = pageItems.map((prod) => {
    const tr = document.createElement('tr');

    // Columna 1: Encabezado de fila (<th scope="row">)
    const th = document.createElement('th');
    th.scope = 'row';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = prod.nombre;
    const metaSpan = document.createElement('span');
    metaSpan.className = 'prod-cell-meta';
    metaSpan.textContent = prod.codigo_barras
      ? `${prod.categoria || 'General'} · Cód: ${prod.codigo_barras}`
      : `${prod.categoria || 'General'} · Sin código`;
    th.append(titleSpan, metaSpan);

    // Columna 2: Modalidad
    const tdMod = document.createElement('td');
    const modInfo = formatModalidadLabel(prod.tipo_venta);
    tdMod.appendChild(makeBadge(modInfo.text, modInfo.cls));

    // Columna 3: Precios vigentes
    const tdPrecios = document.createElement('td');
    const priceStack = document.createElement('div');
    priceStack.className = 'price-stack';
    if (prod.precio_pieza !== null && prod.precio_pieza !== undefined) {
      const line = document.createElement('span');
      line.className = 'price-tag';
      line.textContent = `${formatMoney(prod.precio_pieza)} `;
      const unit = document.createElement('span');
      unit.className = 'price-unit';
      unit.textContent = '/ pieza';
      line.appendChild(unit);
      priceStack.appendChild(line);
    }
    if (prod.precio_kilo !== null && prod.precio_kilo !== undefined) {
      const line = document.createElement('span');
      line.className = 'price-tag';
      line.textContent = `${formatMoney(prod.precio_kilo)} `;
      const unit = document.createElement('span');
      unit.className = 'price-unit';
      unit.textContent = '/ kg';
      line.appendChild(unit);
      priceStack.appendChild(line);
    }
    if (prod.tipo_venta === 'ambos' && Number(prod.piezas_por_kilo) > 0) {
      const eq = document.createElement('span');
      eq.className = 'price-unit';
      eq.textContent = `≈ ${roundQtyNum(prod.piezas_por_kilo)} pza/kg`;
      priceStack.appendChild(eq);
    }
    tdPrecios.appendChild(priceStack);

    // Columna 4: Inventario
    const tdStock = document.createElement('td');
    const stockWrap = document.createElement('div');
    stockWrap.className = 'price-stack';
    const stockVal = roundQtyNum(prod.stock_actual);
    const stockMin = roundQtyNum(prod.stock_minimo);
    const isLow = stockVal <= stockMin;

    const stockText = document.createElement('span');
    stockText.className = 'price-tag';
    stockText.textContent = formatQty(stockVal, prod.unidad_inventario);
    stockWrap.appendChild(stockText);

    if (stockVal <= 0) {
      stockWrap.appendChild(makeBadge('Agotado', 'badge-danger'));
    } else if (isLow) {
      stockWrap.appendChild(makeBadge('Bajo stock', 'badge-yellow'));
    } else {
      stockWrap.appendChild(makeBadge('Disponible', 'badge-ok'));
    }
    tdStock.appendChild(stockWrap);

    // Columna 5: Acciones desambiguadas accesiblemente
    const tdAcc = document.createElement('td');
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'row-actions';

    const btnStock = document.createElement('button');
    btnStock.type = 'button';
    btnStock.className = 'btn btn-tonal btn-sm';
    btnStock.textContent = 'Stock +/-';
    btnStock.setAttribute('aria-label', `Stock +/- de ${prod.nombre}`);
    btnStock.addEventListener('click', () => openInventoryDialog(prod.id));

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn btn-ghost btn-sm';
    btnEdit.textContent = 'Editar';
    btnEdit.setAttribute('aria-label', `Editar ${prod.nombre}`);
    btnEdit.addEventListener('click', () => openProductDialog({ productId: prod.id }));

    const btnHist = document.createElement('button');
    btnHist.type = 'button';
    btnHist.className = 'btn btn-ghost btn-sm';
    btnHist.textContent = 'Historial $';
    btnHist.setAttribute('aria-label', `Historial $ de ${prod.nombre}`);
    btnHist.addEventListener('click', () => openPriceHistoryDialog(prod.id));

    actionsDiv.append(btnStock, btnEdit, btnHist);
    tdAcc.appendChild(actionsDiv);

    tr.append(th, tdMod, tdPrecios, tdStock, tdAcc);
    return tr;
  });

  tbody.replaceChildren(...rows);
  renderProductsPaginationBar({ totalItems, totalPages, startIdx, endIdx });
}

/**
 * Sincroniza visibilidad y obligatoriedad de campos según tipo_venta (pieza | peso | ambos).
 */
function syncProductFormMode() {
  const form = document.getElementById('form-producto');
  if (!(form instanceof HTMLFormElement)) return;

  const selectedRadio = form.querySelector('input[name="tipo_venta"]:checked');
  const tipo = selectedRadio ? selectedRadio.value : 'pieza';

  const groupPieza = document.getElementById('group-precio-pieza');
  const inputPieza = document.getElementById('prod-precio-pieza');
  const groupKilo = document.getElementById('group-precio-kilo');
  const inputKilo = document.getElementById('prod-precio-kilo');
  const groupAmbos = document.getElementById('group-conversion-ambos');
  const selectUnidad = document.getElementById('prod-unidad-inventario');
  const stockUnitHints = document.querySelectorAll('.js-stock-unit-label');

  const usesPieza = tipo === 'pieza' || tipo === 'ambos';
  const usesKilo = tipo === 'peso' || tipo === 'ambos';

  if (groupPieza) groupPieza.hidden = !usesPieza;
  if (inputPieza instanceof HTMLInputElement) {
    inputPieza.required = usesPieza;
    if (!usesPieza) inputPieza.setCustomValidity('');
  }

  if (groupKilo) groupKilo.hidden = !usesKilo;
  if (inputKilo instanceof HTMLInputElement) {
    inputKilo.required = usesKilo;
    if (!usesKilo) inputKilo.setCustomValidity('');
  }

  if (groupAmbos) groupAmbos.hidden = tipo !== 'ambos';

  if (selectUnidad instanceof HTMLSelectElement) {
    if (tipo === 'pieza') selectUnidad.value = 'pieza';
    else if (tipo === 'peso') selectUnidad.value = 'kg';
  }

  const unitLabel = (selectUnidad?.value === 'kg' || tipo === 'peso') ? 'kg' : 'piezas';
  for (const el of stockUnitHints) {
    el.textContent = unitLabel;
  }
}

function populateProductCategorySelect(selectedCategory = 'General') {
  const sel = document.getElementById('prod-categoria');
  const nuevaGroup = document.getElementById('group-nueva-categoria');
  const nuevaInput = document.getElementById('prod-categoria-nueva');
  if (!(sel instanceof HTMLSelectElement)) return;

  const customCats = allProducts
    .map((p) => (p.categoria || '').trim())
    .filter((c) => c && !DEFAULT_CATEGORIES.includes(c));

  const merged = [...DEFAULT_CATEGORIES, ...new Set(customCats)];
  if (selectedCategory && selectedCategory !== '__nueva__' && !merged.includes(selectedCategory)) {
    merged.push(selectedCategory);
  }

  const opts = merged.map((cat) => {
    const o = document.createElement('option');
    o.value = cat;
    o.textContent = cat;
    return o;
  });

  const optNew = document.createElement('option');
  optNew.value = '__nueva__';
  optNew.textContent = '+ Agregar nueva categoría...';

  sel.replaceChildren(...opts, optNew);
  sel.value = merged.includes(selectedCategory) ? selectedCategory : 'General';

  if (nuevaGroup) nuevaGroup.hidden = true;
  if (nuevaInput instanceof HTMLInputElement) {
    nuevaInput.required = false;
    nuevaInput.value = '';
  }
}

function stopProductDialogCamera() {
  prodCameraScanner.stop();
  const wrap = document.getElementById('prod-camera-wrap');
  const btn = document.getElementById('btn-prod-camara');
  const sel = document.getElementById('prod-select-camera-device');
  if (wrap) wrap.hidden = true;
  if (sel) sel.hidden = true;
  if (btn) {
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = 'Escanear cámara';
  }
}

export async function openProductDialog({ productId = null, prefillBarcode = '' } = {}) {
  const dialog = document.getElementById('dialog-producto');
  const form = document.getElementById('form-producto');
  if (!(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  stopVerifierCamera();
  stopProductDialogCamera();
  form.reset();
  dialog.returnValue = '';

  const idInput = document.getElementById('prod-id');
  const titleEl = document.getElementById('producto-dialog-title');
  const groupStockInicial = document.getElementById('group-stock-inicial');
  const editStockNote = document.getElementById('edit-stock-readonly-note');

  let prod = null;
  if (productId) {
    prod = await getById('productos', productId);
  }

  if (prod) {
    if (titleEl) titleEl.textContent = `Editar: ${prod.nombre}`;
    idInput.value = prod.id;
    document.getElementById('prod-nombre').value = prod.nombre || '';
    document.getElementById('prod-codigo-barras').value = prod.codigo_barras || '';
    populateProductCategorySelect(prod.categoria || 'General');

    const radio = form.querySelector(`input[name="tipo_venta"][value="${prod.tipo_venta}"]`);
    if (radio instanceof HTMLInputElement) radio.checked = true;

    document.getElementById('prod-precio-pieza').value = prod.precio_pieza ?? '';
    document.getElementById('prod-precio-kilo').value = prod.precio_kilo ?? '';
    document.getElementById('prod-unidad-inventario').value = prod.unidad_inventario || 'pieza';
    document.getElementById('prod-piezas-por-kilo').value = prod.piezas_por_kilo ? roundQtyNum(prod.piezas_por_kilo) : '';
    document.getElementById('prod-costo').value = prod.costo_actual && Number(prod.costo_actual) > 0 ? prod.costo_actual : '';
    document.getElementById('prod-stock-minimo').value = roundQtyNum(prod.stock_minimo);

    if (groupStockInicial) groupStockInicial.hidden = true;
    if (editStockNote) {
      editStockNote.hidden = false;
      editStockNote.textContent = `Existencia actual: ${formatQty(prod.stock_actual, prod.unidad_inventario)}. Usa "Stock +/-" para registrar entradas o ajustes.`;
    }
  } else {
    if (titleEl) titleEl.textContent = 'Registrar nuevo producto';
    idInput.value = '';
    document.getElementById('prod-codigo-barras').value = prefillBarcode;
    populateProductCategorySelect('General');
    document.getElementById('prod-stock-inicial').value = '0';
    document.getElementById('prod-stock-minimo').value = '2';

    if (groupStockInicial) groupStockInicial.hidden = false;
    if (editStockNote) editStockNote.hidden = true;
  }

  syncProductFormMode();
  dialog.showModal();
  document.getElementById('prod-nombre')?.focus();
}

/**
 * Diálogo de Entradas y Ajustes de Inventario
 */
async function openInventoryDialog(productId) {
  const prod = await getById('productos', productId);
  const dialog = document.getElementById('dialog-inventario');
  const form = document.getElementById('form-inventario');
  if (!prod || !(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  form.reset();
  dialog.returnValue = '';
  document.getElementById('inv-producto-id').value = prod.id;
  document.getElementById('inv-dialog-title').textContent = `Inventario: ${prod.nombre}`;
  document.getElementById('inv-current-stock').textContent = formatQty(prod.stock_actual, prod.unidad_inventario);

  const qtyInput = document.getElementById('inv-cantidad');
  qtyInput.step = prod.unidad_inventario === 'kg' ? '0.001' : '1';
  qtyInput.value = '';

  const updatePreview = () => {
    const modo = form.querySelector('input[name="modo_movimiento"]:checked')?.value || 'entrada';
    const actual = roundQtyNum(prod.stock_actual);
    const capturado = roundQtyNum(qtyInput.value || 0);
    let resultante = actual;

    if (modo === 'entrada') resultante = roundQtyNum(actual + capturado);
    else if (modo === 'salida') resultante = roundQtyNum(actual - capturado);
    else if (modo === 'conteo') resultante = capturado;

    const banner = document.getElementById('inv-preview-banner');
    if (banner) {
      banner.textContent = `Existencia resultante: ${formatQty(actual, prod.unidad_inventario)} → ${formatQty(resultante, prod.unidad_inventario)}`;
    }
  };

  form.oninput = updatePreview;
  form.onchange = updatePreview;
  updatePreview();

  dialog.showModal();
  qtyInput.focus();
}

/**
 * Diálogo de Historial de Precios por Fecha
 */
async function openPriceHistoryDialog(productId) {
  const prod = await getById('productos', productId);
  const dialog = document.getElementById('dialog-historial-precios');
  const tbody = document.getElementById('tbody-historial-precios');
  if (!prod || !(dialog instanceof HTMLDialogElement) || !tbody) return;

  document.getElementById('historial-dialog-title').textContent = `Historial de precios: ${prod.nombre}`;

  const rawRegistros = (await getAllByIndex('historial_precios', 'producto_id', productId))
    .toSorted((a, b) => {
      const cmp = String(b.vigente_desde).localeCompare(String(a.vigente_desde));
      if (cmp !== 0) return cmp;
      // Preferir registro confirmado por servidor (s-) sobre temporal local (l-)
      return String(b.key).localeCompare(String(a.key));
    });

  const seenSignatures = new Set();
  const registros = rawRegistros.filter((r) => {
    const sig = `${r.tipo_precio}|${roundMoneyStr(r.precio)}|${r.vigente_desde}`;
    if (seenSignatures.has(sig)) return false;
    seenSignatures.add(sig);
    return true;
  });

  if (registros.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.textContent = 'Sin movimientos de precio registrados todavía.';
    tr.appendChild(td);
    tbody.replaceChildren(tr);
  } else {
    const rows = registros.map((r) => {
      const tr = document.createElement('tr');

      const tdTipo = document.createElement('td');
      tdTipo.appendChild(
        makeBadge(r.tipo_precio === 'kilo' ? 'Kilo (kg)' : 'Pieza', r.tipo_precio === 'kilo' ? 'badge-yellow' : 'badge-blue')
      );

      const tdPrecio = document.createElement('td');
      tdPrecio.className = 'price-tag';
      tdPrecio.textContent = formatMoney(r.precio);

      const tdDesde = document.createElement('td');
      tdDesde.textContent = r.vigente_desde || '—';

      const tdHasta = document.createElement('td');
      if (r.vigente_hasta) {
        tdHasta.textContent = r.vigente_hasta;
      } else {
        tdHasta.appendChild(makeBadge('Vigente actual', 'badge-ok'));
      }

      tr.append(tdTipo, tdPrecio, tdDesde, tdHasta);
      return tr;
    });
    tbody.replaceChildren(...rows);
  }

  dialog.showModal();
}

/**
 * Verificador de Precios y Búsqueda por Código de Barras
 */
export function lookupBarcodeInVerifier(rawQuery, { switchToVerifier = false } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return;

  if (switchToVerifier) {
    callbacks.onNavigateView('verificador');
  }

  const input = document.getElementById('input-verificador-codigo');
  if (input instanceof HTMLInputElement) {
    input.value = query;
  }

  lastSearchedCode = query;

  // 1. Coincidencia exacta por código de barras
  const exact = allProducts.find(
    (p) => p.codigo_barras && String(p.codigo_barras).toLowerCase() === query.toLowerCase()
  );

  if (exact) {
    currentVerifierProduct = exact;
    renderQuickMatches([]);
    renderVerifierResult({ product: exact, searchedCode: query });
    return;
  }

  // 2. Coincidencia por nombre o código parcial
  const qLower = query.toLowerCase();
  const matches = allProducts.filter(
    (p) =>
      String(p.nombre || '').toLowerCase().includes(qLower) ||
      String(p.codigo_barras || '').toLowerCase().includes(qLower)
  );

  if (matches.length === 1 && !/^\d{6,}$/.test(query)) {
    currentVerifierProduct = matches[0];
    renderQuickMatches([]);
    renderVerifierResult({ product: matches[0], searchedCode: query });
    return;
  }

  currentVerifierProduct = null;
  renderQuickMatches(matches.slice(0, 6));
  renderVerifierResult({ product: null, searchedCode: query, partialCount: matches.length });
}

function renderQuickMatches(matches) {
  const listEl = document.getElementById('verificador-quick-matches');
  if (!listEl) return;

  if (!matches || matches.length === 0) {
    listEl.replaceChildren();
    listEl.hidden = true;
    return;
  }

  const items = matches.map((p) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quick-match-btn';

    const left = document.createElement('span');
    left.textContent = p.codigo_barras ? `${p.nombre} (${p.codigo_barras})` : p.nombre;

    const right = document.createElement('span');
    right.className = 'badge badge-yellow';
    right.textContent = p.precio_pieza !== null
      ? `${formatMoney(p.precio_pieza)} / pza`
      : `${formatMoney(p.precio_kilo)} / kg`;

    btn.append(left, right);
    btn.addEventListener('click', () => {
      currentVerifierProduct = p;
      renderQuickMatches([]);
      renderVerifierResult({ product: p, searchedCode: p.codigo_barras || p.nombre });
    });

    li.appendChild(btn);
    return li;
  });

  listEl.replaceChildren(...items);
  listEl.hidden = false;
}

function renderVerifierResult({ product, searchedCode = '', partialCount = 0 }) {
  const container = document.getElementById('verificador-result-box');
  if (!container) return;

  if (!product && !searchedCode) {
    const empty = document.createElement('div');
    empty.className = 'surface-card empty-state';
    const title = document.createElement('strong');
    title.textContent = 'Listo para verificar precios';
    const p = document.createElement('p');
    p.textContent = 'Escanea un código con el lector láser USB, activa la cámara o escribe el nombre/código del producto.';
    empty.append(title, p);
    container.replaceChildren(empty);
    return;
  }

  if (!product) {
    const notFound = document.createElement('div');
    notFound.className = 'surface-card surface-card-highlight';

    const h3 = document.createElement('h3');
    h3.className = 'card-title';
    h3.textContent = partialCount > 0
      ? `Selecciona uno de los ${partialCount} productos encontrados`
      : `Código "${searchedCode}" no registrado`;

    const desc = document.createElement('p');
    desc.className = 'card-desc';
    desc.textContent = partialCount > 0
      ? 'Elige una coincidencia de la lista izquierda para consultar su precio.'
      : 'Puedes darlo de alta ahora mismo conservando el código escaneado.';

    const actions = document.createElement('div');
    actions.className = 'toolbar-actions';
    actions.style.marginBlockStart = '1rem';

    const btnAlta = document.createElement('button');
    btnAlta.type = 'button';
    btnAlta.className = 'btn btn-accent';
    btnAlta.textContent = `+ Registrar producto con código "${searchedCode}"`;
    btnAlta.addEventListener('click', () => {
      openProductDialog({ prefillBarcode: searchedCode });
    });

    actions.appendChild(btnAlta);
    notFound.append(h3, desc, actions);
    container.replaceChildren(notFound);
    return;
  }

  const card = document.createElement('article');
  card.className = 'price-checker-card';

  const kicker = document.createElement('div');
  kicker.className = 'checker-kicker';
  kicker.textContent = product.codigo_barras
    ? `${product.categoria || 'General'} · Código ${product.codigo_barras}`
    : `${product.categoria || 'General'} · Venta directa`;

  const nameH3 = document.createElement('h3');
  nameH3.className = 'checker-name';
  nameH3.textContent = product.nombre;

  const pricesGrid = document.createElement('div');
  pricesGrid.className = 'checker-prices';

  if (product.precio_pieza !== null && product.precio_pieza !== undefined) {
    const box = document.createElement('div');
    box.className = 'checker-price-box';
    const lbl = document.createElement('span');
    lbl.className = 'checker-price-label';
    lbl.textContent = 'Precio por Pieza';
    const amt = document.createElement('strong');
    amt.className = 'checker-price-amount';
    amt.textContent = formatMoney(product.precio_pieza);
    box.append(lbl, amt);
    pricesGrid.appendChild(box);
  }

  if (product.precio_kilo !== null && product.precio_kilo !== undefined) {
    const box = document.createElement('div');
    box.className = 'checker-price-box';
    const lbl = document.createElement('span');
    lbl.className = 'checker-price-label';
    lbl.textContent = 'Precio por Kilo (kg)';
    const amt = document.createElement('strong');
    amt.className = 'checker-price-amount';
    amt.textContent = formatMoney(product.precio_kilo);
    box.append(lbl, amt);
    pricesGrid.appendChild(box);
  }

  const footer = document.createElement('div');
  footer.className = 'checker-footer';

  const stockInfo = document.createElement('p');
  stockInfo.className = 'checker-stock';
  stockInfo.textContent = 'Existencias disponibles: ';
  const stockStrong = document.createElement('strong');
  stockStrong.textContent = formatQty(product.stock_actual, product.unidad_inventario);
  stockInfo.appendChild(stockStrong);

  const btnBar = document.createElement('div');
  btnBar.className = 'toolbar-actions';

  const activeSaleLabel = callbacks.getActiveSaleName();

  if (product.tipo_venta === 'pieza' || product.tipo_venta === 'ambos') {
    const btnAddPieza = document.createElement('button');
    btnAddPieza.type = 'button';
    btnAddPieza.className = 'btn btn-accent';
    btnAddPieza.textContent = `+ 1 pieza a ${activeSaleLabel}`;
    btnAddPieza.addEventListener('click', () => {
      callbacks.onAddToActiveSale(product, 'pieza', 1);
    });
    btnBar.appendChild(btnAddPieza);
  }

  if (product.tipo_venta === 'peso' || product.tipo_venta === 'ambos') {
    const btnAddHalfKg = document.createElement('button');
    btnAddHalfKg.type = 'button';
    btnAddHalfKg.className = 'btn btn-accent';
    btnAddHalfKg.textContent = `+ 0.500 kg a ${activeSaleLabel}`;
    btnAddHalfKg.addEventListener('click', () => {
      callbacks.onAddToActiveSale(product, 'peso', 0.5);
    });

    const btnAddKg = document.createElement('button');
    btnAddKg.type = 'button';
    btnAddKg.className = 'btn btn-tonal';
    btnAddKg.textContent = `+ 1 kg`;
    btnAddKg.addEventListener('click', () => {
      callbacks.onAddToActiveSale(product, 'peso', 1);
    });

    btnBar.append(btnAddHalfKg, btnAddKg);
  }

  const btnEdit = document.createElement('button');
  btnEdit.type = 'button';
  btnEdit.className = 'btn btn-ghost btn-sm';
  btnEdit.textContent = 'Editar producto';
  btnEdit.addEventListener('click', () => openProductDialog({ productId: product.id }));
  btnBar.appendChild(btnEdit);

  footer.append(stockInfo, btnBar);
  card.append(kicker, nameH3, pricesGrid, footer);
  container.replaceChildren(card);
}

export function stopVerifierCamera() {
  cameraScanner.stop();
  const stage = document.getElementById('camera-scanner-stage');
  const btn = document.getElementById('btn-toggle-camara');
  const camSelect = document.getElementById('select-camera-device');
  if (stage) stage.hidden = true;
  if (camSelect) camSelect.hidden = true;
  if (btn) {
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = 'Usar cámara';
  }
}

export function initProductosModule(opts = {}) {
  callbacks = { ...callbacks, ...opts };

  // Filtros, paginación y botones del catálogo
  const resetPageAndRender = () => {
    currentProductsPage = 1;
    renderProductsTable();
  };

  document.getElementById('input-buscar-productos')?.addEventListener('input', resetPageAndRender);
  document.getElementById('select-filtro-categoria')?.addEventListener('change', resetPageAndRender);
  document.getElementById('form-buscar-productos')?.addEventListener('submit', (e) => {
    e.preventDefault();
    resetPageAndRender();
  });

  const btnLowStock = document.getElementById('btn-filtro-bajo-stock');
  btnLowStock?.addEventListener('click', () => {
    filterLowStockOnly = !filterLowStockOnly;
    btnLowStock.setAttribute('aria-pressed', filterLowStockOnly ? 'true' : 'false');
    resetPageAndRender();
  });

  document.getElementById('select-productos-page-size')?.addEventListener('change', (e) => {
    const val = Number(e.target.value);
    if (ALLOWED_PAGE_SIZES.includes(val)) {
      productsPageSize = val;
      localStorage.setItem(LS_PROD_PAGE_SIZE_KEY, String(val));
      currentProductsPage = 1;
      renderProductsTable();
    }
  });

  document.getElementById('btn-prod-page-prev')?.addEventListener('click', () => {
    if (currentProductsPage > 1) {
      goToProductsPage(currentProductsPage - 1);
    }
  });

  document.getElementById('btn-prod-page-next')?.addEventListener('click', () => {
    goToProductsPage(currentProductsPage + 1);
  });

  document.getElementById('btn-nuevo-producto')?.addEventListener('click', () => openProductDialog());
  document.getElementById('btn-empty-nuevo-producto')?.addEventListener('click', () => openProductDialog());

  // Formulario Alta / Edición de Producto
  const prodDialog = document.getElementById('dialog-producto');
  const prodForm = document.getElementById('form-producto');

  prodForm?.querySelectorAll('input[name="tipo_venta"]').forEach((r) => {
    r.addEventListener('change', syncProductFormMode);
  });
  document.getElementById('prod-unidad-inventario')?.addEventListener('change', syncProductFormMode);

  document.getElementById('prod-categoria')?.addEventListener('change', (e) => {
    const isNew = e.target.value === '__nueva__';
    const grp = document.getElementById('group-nueva-categoria');
    const inp = document.getElementById('prod-categoria-nueva');
    if (grp) grp.hidden = !isNew;
    if (inp instanceof HTMLInputElement) {
      inp.required = isNew;
      if (isNew) inp.focus();
    }
  });

  // Cámara integrada directamente en el formulario de Alta / Edición de Producto
  const btnProdCamara = document.getElementById('btn-prod-camara');
  const prodCamSelect = document.getElementById('prod-select-camera-device');

  const launchProdCamera = async (preferredDeviceId = '') => {
    const wrap = document.getElementById('prod-camera-wrap');
    const videoEl = document.getElementById('prod-camera-video');
    const statusEl = document.getElementById('prod-camera-status');
    if (wrap) wrap.hidden = false;
    btnProdCamara.setAttribute('aria-pressed', 'true');
    btnProdCamara.textContent = 'Detener cámara';

    const res = await prodCameraScanner.start({
      videoEl,
      statusEl,
      deviceId: preferredDeviceId,
      onCamerasListed: (cams, activeDevId) => {
        populateCameraSelect(prodCamSelect, cams, activeDevId);
      },
      onDetected: (code) => {
        stopProductDialogCamera();
        const cbInput = document.getElementById('prod-codigo-barras');
        if (cbInput instanceof HTMLInputElement) {
          cbInput.value = code;
          cbInput.setCustomValidity('');
          cbInput.focus();
        }
      }
    });

    if (!res.ok) {
      btnProdCamara.setAttribute('aria-pressed', 'false');
      btnProdCamara.textContent = 'Escanear cámara';
    }
  };

  btnProdCamara?.addEventListener('click', async () => {
    if (prodCameraScanner.isRunning()) {
      stopProductDialogCamera();
      return;
    }
    const chosenId = prodCamSelect instanceof HTMLSelectElement && !prodCamSelect.hidden
      ? prodCamSelect.value
      : '';
    await launchProdCamera(chosenId);
  });

  prodCamSelect?.addEventListener('change', async () => {
    if (prodCamSelect instanceof HTMLSelectElement) {
      setSavedCameraId(prodCamSelect.value);
      if (prodCameraScanner.isRunning()) {
        await launchProdCamera(prodCamSelect.value);
      }
    }
  });

  document.getElementById('btn-generar-codigo')?.addEventListener('click', () => {
    const codeInput = document.getElementById('prod-codigo-barras');
    if (codeInput instanceof HTMLInputElement) {
      const stamp = String(Date.now()).slice(-8);
      codeInput.value = `2000${stamp}`;
      codeInput.setCustomValidity('');
    }
  });

  prodForm?.addEventListener('submit', async (e) => {
    const submitter = e.submitter;
    if (submitter && submitter.getAttribute('value') === 'cancel') {
      return;
    }
    e.preventDefault();

    const tipoVenta = prodForm.querySelector('input[name="tipo_venta"]:checked')?.value || 'pieza';
    const codigoVal = document.getElementById('prod-codigo-barras').value.trim();
    const currentId = document.getElementById('prod-id').value.trim() || null;

    if (codigoVal) {
      const dup = allProducts.find(
        (p) => p.id !== currentId && p.codigo_barras && p.codigo_barras.toLowerCase() === codigoVal.toLowerCase()
      );
      if (dup) {
        const cbInput = document.getElementById('prod-codigo-barras');
        cbInput.setCustomValidity(`Este código ya pertenece a "${dup.nombre}".`);
        cbInput.reportValidity();
        return;
      }
    }

    const precioPieza = document.getElementById('prod-precio-pieza').value;
    const precioKilo = document.getElementById('prod-precio-kilo').value;

    if ((tipoVenta === 'pieza' || tipoVenta === 'ambos') && (!precioPieza || Number(precioPieza) <= 0)) {
      const el = document.getElementById('prod-precio-pieza');
      el.setCustomValidity('Ingresa un precio por pieza mayor a $0.00');
      el.reportValidity();
      return;
    }
    if ((tipoVenta === 'peso' || tipoVenta === 'ambos') && (!precioKilo || Number(precioKilo) <= 0)) {
      const el = document.getElementById('prod-precio-kilo');
      el.setCustomValidity('Ingresa un precio por kilo mayor a $0.00');
      el.reportValidity();
      return;
    }

    const selCatVal = document.getElementById('prod-categoria').value;
    const categoriaFinal = selCatVal === '__nueva__'
      ? (document.getElementById('prod-categoria-nueva')?.value || '').trim() || 'General'
      : selCatVal;

    const saved = await saveProductoOffline({
      id: currentId || undefined,
      nombre: document.getElementById('prod-nombre').value,
      codigo_barras: codigoVal,
      categoria: categoriaFinal,
      tipo_venta: tipoVenta,
      precio_pieza: precioPieza,
      precio_kilo: precioKilo,
      unidad_inventario: document.getElementById('prod-unidad-inventario').value,
      piezas_por_kilo: tipoVenta === 'ambos' ? document.getElementById('prod-piezas-por-kilo').value : null,
      costo_actual: document.getElementById('prod-costo').value,
      stock_inicial: !currentId ? document.getElementById('prod-stock-inicial').value : undefined,
      stock_minimo: document.getElementById('prod-stock-minimo').value
    });

    prodDialog.close('saved');
    await reloadProductsData();
    await callbacks.onCatalogChanged();

    if (lastSearchedCode && saved.codigo_barras === lastSearchedCode) {
      currentVerifierProduct = saved;
      renderVerifierResult({ product: saved, searchedCode: lastSearchedCode });
    }

    showToast(
      currentId ? `Producto "${saved.nombre}" actualizado` : `Producto "${saved.nombre}" registrado`,
      'success'
    );
    syncNow();
  });

  // Limpiar errores personalizados al editar
  for (const id of ['prod-codigo-barras', 'prod-precio-pieza', 'prod-precio-kilo']) {
    document.getElementById(id)?.addEventListener('input', (e) => {
      e.target.setCustomValidity('');
    });
  }

  prodDialog?.addEventListener('close', () => {
    stopProductDialogCamera();
    prodDialog.returnValue = '';
    flushQueuedToasts();
  });

  // Formulario de Movimiento de Inventario
  const invDialog = document.getElementById('dialog-inventario');
  const invForm = document.getElementById('form-inventario');

  invForm?.addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.getAttribute('value') === 'cancel') {
      return;
    }
    e.preventDefault();

    const prodId = document.getElementById('inv-producto-id').value;
    const prod = await getById('productos', prodId);
    if (!prod) return;

    const modo = invForm.querySelector('input[name="modo_movimiento"]:checked')?.value || 'entrada';
    const cantRaw = roundQtyNum(document.getElementById('inv-cantidad').value);
    const motivoRaw = document.getElementById('inv-motivo').value.trim();

    if ((modo === 'entrada' || modo === 'salida') && cantRaw <= 0) {
      const qtyEl = document.getElementById('inv-cantidad');
      qtyEl.setCustomValidity('Ingresa una cantidad mayor a 0.');
      qtyEl.reportValidity();
      return;
    }

    let delta = cantRaw;
    let tipo = 'entrada';
    let motivoDefecto = 'Entrada de mercancía';

    if (modo === 'salida') {
      delta = -cantRaw;
      tipo = 'ajuste';
      motivoDefecto = 'Salida / merma';
    } else if (modo === 'conteo') {
      delta = roundQtyNum(cantRaw - roundQtyNum(prod.stock_actual));
      tipo = 'ajuste';
      motivoDefecto = 'Ajuste por conteo físico';
    }

    await applyInventarioDeltaOffline({
      producto_id: prodId,
      tipo,
      cantidad_delta: roundQtyStr(delta),
      motivo: motivoRaw || motivoDefecto
    });

    invDialog.close('saved');
    await reloadProductsData();
    await callbacks.onCatalogChanged();
    showToast(`Existencias actualizadas para "${prod.nombre}"`, 'success');
    syncNow();
  });

  document.getElementById('inv-cantidad')?.addEventListener('input', (e) => {
    e.target.setCustomValidity('');
  });

  invDialog?.addEventListener('close', () => {
    invDialog.returnValue = '';
    flushQueuedToasts();
  });

  document.getElementById('dialog-historial-precios')?.addEventListener('close', () => {
    flushQueuedToasts();
  });

  // Verificador de Precios y Cámara
  const verifForm = document.getElementById('form-verificador');
  const verifInput = document.getElementById('input-verificador-codigo');

  verifForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    lookupBarcodeInVerifier(verifInput.value);
  });

  verifInput?.addEventListener('input', () => {
    const val = verifInput.value.trim();
    if (!val) {
      renderQuickMatches([]);
      return;
    }
    const qLower = val.toLowerCase();
    const suggestions = allProducts
      .filter(
        (p) =>
          String(p.nombre || '').toLowerCase().includes(qLower) ||
          String(p.codigo_barras || '').toLowerCase().includes(qLower)
      )
      .slice(0, 5);
    renderQuickMatches(suggestions);
  });

  const btnCamara = document.getElementById('btn-toggle-camara');
  const camSelect = document.getElementById('select-camera-device');

  const launchCamera = async (preferredDeviceId = '') => {
    const stage = document.getElementById('camera-scanner-stage');
    const videoEl = document.getElementById('camera-scanner-video');
    const statusEl = document.getElementById('camera-scanner-status');
    if (stage) stage.hidden = false;
    btnCamara.setAttribute('aria-pressed', 'true');
    btnCamara.textContent = 'Detener cámara';

    const res = await cameraScanner.start({
      videoEl,
      statusEl,
      deviceId: preferredDeviceId,
      onCamerasListed: (cams, activeDevId) => {
        populateCameraSelect(camSelect, cams, activeDevId);
      },
      onDetected: (code) => {
        stopVerifierCamera();
        lookupBarcodeInVerifier(code);
        showToast(`Código escaneado: ${code}`, 'success');
      }
    });

    if (!res.ok) {
      btnCamara.setAttribute('aria-pressed', 'false');
      btnCamara.textContent = 'Usar cámara';
    }
  };

  btnCamara?.addEventListener('click', async () => {
    if (cameraScanner.isRunning()) {
      stopVerifierCamera();
      return;
    }
    const chosenId = camSelect instanceof HTMLSelectElement && !camSelect.hidden ? camSelect.value : '';
    await launchCamera(chosenId);
  });

  camSelect?.addEventListener('change', async () => {
    if (camSelect instanceof HTMLSelectElement) {
      setSavedCameraId(camSelect.value);
      if (cameraScanner.isRunning()) {
        await launchCamera(camSelect.value);
      }
    }
  });

  renderVerifierResult({ product: null, searchedCode: '' });
}
