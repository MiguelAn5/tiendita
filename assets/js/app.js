/**
 * Controlador principal de Tiendita (Fase 4 — Aplicación Completa).
 * Conecta Punto de Venta Multi-Cuenta, Verificador/Escáner, Catálogo/Inventario,
 * Módulo de Fiados/Abonos y Reportes de Caja Online/Offline.
 */

import {
  openDB,
  getAll,
  ensureOpenSalesInitialized,
  listOpenSales,
  createOpenSale,
  saveOpenSale,
  removeOpenSale,
  getLocalDiagnostics,
  getMeta,
  setMeta
} from './db.js';
import {
  initSyncLifecycle,
  onSyncStatusChange,
  onSyncDataUpdated,
  syncNow
} from './sync.js';
import {
  formatQty,
  showToast,
  flushQueuedToasts
} from './utils.js';
import { initUsbBarcodeListener } from './scanner.js';
import {
  initProductosModule,
  reloadProductsData,
  lookupBarcodeInVerifier,
  stopVerifierCamera
} from './productos.js';
import {
  initPosModule,
  reloadPosCatalogAndClients,
  renderActiveTicketPanel,
  addOrIncrementLineInActiveSale,
  handlePosProductSelection,
  stopPosCamera,
  setPosMobilePane
} from './pos.js';
import {
  initFiadosModule,
  reloadFiadosData,
  openClienteDialog
} from './fiados.js';
import {
  initReportesModule,
  reloadReportesData
} from './reportes.js';
import {
  initAuthGate,
  isAppAuthenticated
} from './auth.js';

const VIEW_CONFIG = {
  venta: {
    title: 'Punto de Venta',
    subtitle: 'Múltiples cuentas abiertas · Efectivo y Fiado'
  },
  verificador: {
    title: 'Verificador de Precios',
    subtitle: 'Escaneo rápido por código de barras USB o cámara'
  },
  productos: {
    title: 'Productos e Inventario',
    subtitle: 'Catálogo por pieza, peso o ambos y existencias'
  },
  fiados: {
    title: 'Módulo de Fiados',
    subtitle: 'Personas con saldo pendiente y registro de abonos'
  },
  reportes: {
    title: 'Reportes de Ventas',
    subtitle: 'Ingresos en efectivo, abonos y tickets históricos'
  }
};

let activeView = 'venta';
let openSales = [];
let activeOpenSaleId = null;

function applyViewDomUpdate(viewName) {
  if (activeView === 'verificador' && viewName !== 'verificador') {
    stopVerifierCamera();
  }
  if (activeView === 'venta' && viewName !== 'venta') {
    stopPosCamera();
  }
  activeView = viewName;

  for (const btn of document.querySelectorAll('.nav-btn')) {
    if (btn.dataset.nav === viewName) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  }

  for (const sec of document.querySelectorAll('.view-panel')) {
    sec.hidden = sec.dataset.view !== viewName;
  }

  const cfg = VIEW_CONFIG[viewName];
  const titleEl = document.getElementById('view-title');
  const subEl = document.getElementById('view-subtitle');
  if (titleEl) titleEl.textContent = cfg.title;
  if (subEl) subEl.textContent = cfg.subtitle;
  document.title = `${cfg.title} | Tiendita`;
}

export function switchView(viewName) {
  if (!VIEW_CONFIG[viewName] || viewName === activeView) return;

  const focusHeading = () => {
    document.getElementById('view-title')?.focus();
  };

  if (typeof document.startViewTransition !== 'function') {
    applyViewDomUpdate(viewName);
    focusHeading();
    return;
  }

  const transition = document.startViewTransition(() => {
    applyViewDomUpdate(viewName);
  });
  transition.finished.finally(focusHeading);
}

function getActiveOpenSale() {
  return openSales.find((s) => s.id === activeOpenSaleId) || openSales[0] || null;
}

async function renderOpenSalesTabs() {
  openSales = await listOpenSales();
  if (openSales.length === 0) {
    openSales = await ensureOpenSalesInitialized();
  }

  const savedActive = await getMeta('active_open_sale_id', null);
  if (!activeOpenSaleId || !openSales.some((s) => s.id === activeOpenSaleId)) {
    activeOpenSaleId = openSales.some((s) => s.id === savedActive) ? savedActive : openSales[0].id;
    await setMeta('active_open_sale_id', activeOpenSaleId);
  }

  const tabsContainer = document.getElementById('open-sales-tabs');
  let activeBtnEl = null;

  const tabElements = openSales.map((sale) => {
    const isAct = sale.id === activeOpenSaleId;
    const count = Array.isArray(sale.items) ? sale.items.length : 0;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sale-tab';
    btn.dataset.saleId = sale.id;
    btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    if (isAct) activeBtnEl = btn;

    const labelSpan = document.createElement('span');
    labelSpan.textContent = sale.nombre;

    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'sale-tab-badge';
    badgeSpan.textContent = String(count);

    btn.append(labelSpan, badgeSpan);
    btn.addEventListener('click', async () => {
      if (activeOpenSaleId === sale.id) return;
      activeOpenSaleId = sale.id;
      await setMeta('active_open_sale_id', activeOpenSaleId);
      await renderOpenSalesTabs();
      renderActiveTicketPanel();
    });

    return btn;
  });

  tabsContainer.replaceChildren(...tabElements);
  if (activeBtnEl) {
    activeBtnEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  renderActiveTicketPanel();
  await refreshDiagnosticsPanel();
}

async function reloadAllViewsData() {
  await Promise.all([
    reloadProductsData(),
    reloadPosCatalogAndClients(),
    reloadFiadosData(),
    reloadReportesData()
  ]);
  await refreshDiagnosticsPanel();
}

async function refreshDiagnosticsPanel() {
  const diag = await getLocalDiagnostics();

  const chip = document.getElementById('device-id-chip');
  if (chip) chip.textContent = `ID: ${diag.deviceId}`;

  const idbEl = document.getElementById('diag-idb-state');
  if (idbEl) idbEl.textContent = 'Activo (tiendita_idb v1)';

  const syncEl = document.getElementById('diag-last-sync');
  if (syncEl) syncEl.textContent = diag.lastSync ? `Última sync: ${diag.lastSync}` : 'Última sync: pendiente';

  const openEl = document.getElementById('diag-open-sales');
  if (openEl) openEl.textContent = `${diag.ventasAbiertas}`;

  const countsEl = document.getElementById('diag-counts');
  if (countsEl) countsEl.textContent = `${diag.productos} prod · ${diag.pendientes} en cola`;

  const cvEl = document.getElementById('diag-clientes-ventas');
  if (cvEl) cvEl.textContent = `${diag.clientes} clientes · ${diag.ventas} ventas`;
}

async function registerServiceWorker() {
  const swEl = document.getElementById('diag-sw-state');
  if (!('serviceWorker' in navigator)) {
    if (swEl) swEl.textContent = 'No soportado en este navegador';
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register('./service-worker.js', { scope: './' });
    if (reg.waiting || reg.installing) {
      await reg.update().catch(() => {});
    }
    if (swEl) {
      swEl.textContent = reg.active || reg.installing || reg.waiting
        ? 'Registrado y listo offline'
        : 'Registrado';
    }
  } catch (_) {
    if (swEl) swEl.textContent = 'Sin SW (requiere HTTPS o localhost)';
  }
}

function installDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;

  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e, dialog)) {
        dialog.close();
      }
    });
  }
}

function bindOpenSaleDialogs() {
  const renameDialog = document.getElementById('dialog-rename-sale');
  const renameInput = document.getElementById('input-sale-name');
  const discardDialog = document.getElementById('dialog-confirm-discard');
  const discardMsg = document.getElementById('discard-dialog-message');

  document.getElementById('btn-rename-open-sale').addEventListener('click', () => {
    const actual = getActiveOpenSale();
    if (!actual || !(renameDialog instanceof HTMLDialogElement)) return;
    renameDialog.returnValue = '';
    renameInput.value = actual.nombre;
    renameDialog.showModal();
    renameInput.select();
  });

  renameDialog.addEventListener('close', async () => {
    const action = renameDialog.returnValue;
    renameDialog.returnValue = '';
    flushQueuedToasts();

    if (action !== 'save') return;

    const nuevoNombre = renameInput.value.trim();
    const actual = getActiveOpenSale();
    if (actual && nuevoNombre && nuevoNombre !== actual.nombre) {
      await saveOpenSale({ ...actual, nombre: nuevoNombre });
      await renderOpenSalesTabs();
      await reloadProductsData();
      showToast(`Cuenta renombrada a "${nuevoNombre}"`, 'success');
    }
  });

  document.getElementById('btn-close-open-sale').addEventListener('click', () => {
    const actual = getActiveOpenSale();
    if (!actual || !(discardDialog instanceof HTMLDialogElement)) return;
    discardDialog.returnValue = '';
    if (discardMsg) {
      discardMsg.textContent = `¿Deseas descartar "${actual.nombre}"? Se quitarán los artículos capturados en esta pestaña.`;
    }
    discardDialog.showModal();
  });

  discardDialog.addEventListener('close', async () => {
    const action = discardDialog.returnValue;
    discardDialog.returnValue = '';
    flushQueuedToasts();

    if (action !== 'discard') return;

    const actual = getActiveOpenSale();
    if (!actual) return;
    await removeOpenSale(actual.id);
    activeOpenSaleId = null;
    setPosMobilePane('catalogo', { scrollTop: true });
    await renderOpenSalesTabs();
    await reloadProductsData();
    showToast(`Cuenta "${actual.nombre}" descartada`, 'info');
  });
}

function bindEvents() {
  for (const btn of document.querySelectorAll('.nav-btn')) {
    btn.addEventListener('click', () => switchView(btn.dataset.nav));
  }

  document.getElementById('btn-sync-now').addEventListener('click', async () => {
    const res = await syncNow({ forceCheck: true });
    if (res.ok) {
      if (!res.unchanged) {
        await reloadAllViewsData();
      }
      showToast('Datos sincronizados con el servidor', 'success');
    } else if (res.offline) {
      showToast('Trabajando sin conexión. Se sincronizará al volver la red.', 'info');
    } else if (!res.skipped) {
      showToast(`No se pudo sincronizar: ${res.error || 'Verifica conexión'}`, 'error');
    }
  });

  document.getElementById('btn-new-open-sale').addEventListener('click', async () => {
    const nueva = await createOpenSale();
    activeOpenSaleId = nueva.id;
    await setMeta('active_open_sale_id', activeOpenSaleId);
    setPosMobilePane('catalogo', { scrollTop: true });
    await renderOpenSalesTabs();
    await reloadProductsData();
    showToast(`${nueva.nombre} abierta en espera`, 'success');
  });

  bindOpenSaleDialogs();

  initPosModule({
    getActiveSale: getActiveOpenSale,
    onPatchSaleInMemory: (updatedSale) => {
      openSales = openSales.map((s) => (s.id === updatedSale.id ? updatedSale : s));
    },
    onOpenSalesChanged: async () => {
      openSales = await listOpenSales();
      await renderOpenSalesTabs();
    },
    onSaleCompleted: async () => {
      activeOpenSaleId = null;
      await renderOpenSalesTabs();
      await reloadAllViewsData();
    },
    onOpenNewClienteDialog: (onSavedCb) => {
      openClienteDialog({ onSaved: onSavedCb });
    }
  });

  initProductosModule({
    onAddToActiveSale: async (prod, modalidad, cantidad) => {
      await addOrIncrementLineInActiveSale({ prod, modalidad, cantidad });
      showToast(
        `Agregado a "${getActiveOpenSale()?.nombre || 'cuenta'}": ${formatQty(cantidad, modalidad === 'peso' ? 'kg' : 'pieza')} de ${prod.nombre}`,
        'success'
      );
    },
    getActiveSaleName: () => getActiveOpenSale()?.nombre || 'cuenta activa',
    onNavigateView: switchView,
    onCatalogChanged: reloadAllViewsData
  });

  initFiadosModule({
    onClientesChanged: async () => {
      await reloadPosCatalogAndClients();
      await reloadReportesData();
      await refreshDiagnosticsPanel();
    }
  });

  initReportesModule({
    onVentaCancelled: reloadAllViewsData
  });

  // Lector láser USB global: si está en POS agrega directo a la venta; en otras vistas abre Verificador
  initUsbBarcodeListener({
    onScan: async (code) => {
      if (!isAppAuthenticated()) return;
      const prodDialog = document.getElementById('dialog-producto');
      if (prodDialog instanceof HTMLDialogElement && prodDialog.open) {
        const cbInput = document.getElementById('prod-codigo-barras');
        if (cbInput instanceof HTMLInputElement) {
          cbInput.value = code;
          cbInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }

      if (activeView === 'venta') {
        const prods = await getAll('productos');
        const found = prods.find(
          (p) => Number(p.activo ?? 1) === 1 && p.codigo_barras && p.codigo_barras.toLowerCase() === code.toLowerCase()
        );
        if (found) {
          await handlePosProductSelection(found);
          return;
        }
      }

      lookupBarcodeInVerifier(code, { switchToVerifier: true });
      showToast(`Código leído: ${code}`, 'info');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopVerifierCamera();
      stopPosCamera();
    }
  });

  installDialogLightDismissFallback();

  onSyncStatusChange((status) => {
    const pill = document.getElementById('sync-status-pill');
    const text = document.getElementById('sync-status-text');
    if (pill) pill.dataset.state = status.state;
    if (text) text.textContent = status.message;
  });

  onSyncDataUpdated(async () => {
    await reloadAllViewsData();
  });
}

let appUnlockedInitialized = false;

async function onAppUnlocked() {
  await openDB();
  await ensureOpenSalesInitialized();
  if (!appUnlockedInitialized) {
    appUnlockedInitialized = true;
    initSyncLifecycle();
  }
  await renderOpenSalesTabs();
  await reloadAllViewsData();
  if (isAppAuthenticated()) {
    await syncNow();
  }
}

async function bootstrap() {
  bindEvents();
  registerServiceWorker();

  await initAuthGate({
    onUnlocked: onAppUnlocked,
    onBeforeLock: () => {
      stopVerifierCamera();
      stopPosCamera();
      for (const dlg of document.querySelectorAll('dialog[open]')) {
        if (dlg instanceof HTMLDialogElement) dlg.close();
      }
    }
  });
}

bootstrap().catch((err) => {
  console.error('Error al iniciar Tiendita:', err);
  showToast('Error al inicializar base de datos local', 'error');
});
