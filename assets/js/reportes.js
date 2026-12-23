/**
 * Módulo de Reportes de Ventas, Ingresos en Efectivo (Ventas + Abonos) y Cancelaciones (Fase 4).
 * Calcula 100% desde IndexedDB local tras sincronizar, funcionando con y sin internet.
 */

import {
  getAll,
  getById,
  cancelVentaOffline
} from './db.js';
import { syncNow } from './sync.js';
import {
  formatMoney,
  formatQty,
  roundMoneyNum,
  roundQtyNum,
  pad2,
  todayIsoDate,
  showToast,
  flushQueuedToasts
} from './utils.js';

let targetCancelVentaId = null;
let hooks = {
  onVentaCancelled: async () => {}
};

function makeBadge(text, cls) {
  const span = document.createElement('span');
  span.className = `badge ${cls}`;
  span.textContent = text;
  return span;
}

function shiftIsoDate(daysDelta) {
  const d = new Date();
  d.setDate(d.getDate() + daysDelta);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function firstDayOfCurrentMonthIso() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;
}

export async function reloadReportesData() {
  const desdeInput = document.getElementById('rep-fecha-desde');
  const hastaInput = document.getElementById('rep-fecha-hasta');
  if (!(desdeInput instanceof HTMLInputElement) || !(hastaInput instanceof HTMLInputElement)) return;

  if (!desdeInput.value) desdeInput.value = todayIsoDate();
  if (!hastaInput.value) hastaInput.value = todayIsoDate();

  const desdeSql = `${desdeInput.value} 00:00:00`;
  const hastaSql = `${hastaInput.value} 23:59:59`;

  const [ventasAll, abonosAll, clientesAll] = await Promise.all([
    getAll('ventas'),
    getAll('abonos_fiado'),
    getAll('clientes')
  ]);

  const clienteMap = new Map(clientesAll.map((c) => [c.id, c.nombre]));

  const ventasRango = ventasAll
    .filter((v) => v.fecha_venta >= desdeSql && v.fecha_venta <= hastaSql)
    .toSorted((a, b) => String(b.fecha_venta).localeCompare(String(a.fecha_venta)));

  const abonosRango = abonosAll
    .filter((a) => a.fecha >= desdeSql && a.fecha <= hastaSql);

  let numVentasActivas = 0;
  let totalVendido = 0;
  let efectivoEnVentas = 0;
  let fiadoOtorgado = 0;
  const prodAgg = new Map();

  for (const v of ventasRango) {
    if (v.estado === 'cancelada') continue;
    numVentasActivas++;
    const tot = roundMoneyNum(v.total);
    const efNeto = roundMoneyNum(roundMoneyNum(v.efectivo_recibido) - roundMoneyNum(v.cambio_entregado));
    totalVendido = roundMoneyNum(totalVendido + tot);
    efectivoEnVentas = roundMoneyNum(efectivoEnVentas + efNeto);

    if (v.tipo_pago === 'fiado') {
      fiadoOtorgado = roundMoneyNum(fiadoOtorgado + Math.max(0, roundMoneyNum(tot - efNeto)));
    }

    for (const d of v.detalles || []) {
      const key = `${d.producto_id}|${d.modalidad_venta}`;
      const prev = prodAgg.get(key) || {
        nombre_producto: d.nombre_producto,
        modalidad_venta: d.modalidad_venta,
        cantidad: 0,
        importe: 0
      };
      prev.cantidad = roundQtyNum(prev.cantidad + roundQtyNum(d.cantidad));
      prev.importe = roundMoneyNum(prev.importe + roundMoneyNum(d.subtotal));
      prodAgg.set(key, prev);
    }
  }

  let efectivoAbonos = 0;
  for (const a of abonosRango) {
    efectivoAbonos = roundMoneyNum(efectivoAbonos + roundMoneyNum(a.monto));
  }

  const efectivoTotalCaja = roundMoneyNum(efectivoEnVentas + efectivoAbonos);
  const ticketPromedio = numVentasActivas > 0 ? roundMoneyNum(totalVendido / numVentasActivas) : 0;

  let carteraGlobal = 0;
  for (const c of clientesAll) {
    if (Number(c.activo ?? 1) === 1 && roundMoneyNum(c.saldo_pendiente) > 0) {
      carteraGlobal = roundMoneyNum(carteraGlobal + roundMoneyNum(c.saldo_pendiente));
    }
  }

  // Pintar KPIs
  document.getElementById('rep-stat-caja').textContent = formatMoney(efectivoTotalCaja);
  document.getElementById('rep-stat-caja-meta').textContent =
    `Ventas: ${formatMoney(efectivoEnVentas)} + Abonos: ${formatMoney(efectivoAbonos)}`;

  document.getElementById('rep-stat-vendido').textContent = formatMoney(totalVendido);
  document.getElementById('rep-stat-vendido-meta').textContent =
    `${numVentasActivas} venta${numVentasActivas === 1 ? '' : 's'} · Promedio ${formatMoney(ticketPromedio)}`;

  document.getElementById('rep-stat-abonos').textContent = formatMoney(efectivoAbonos);
  document.getElementById('rep-stat-abonos-meta').textContent =
    `${abonosRango.length} abono${abonosRango.length === 1 ? '' : 's'} recibido${abonosRango.length === 1 ? '' : 's'} en el rango`;

  document.getElementById('rep-stat-fiado').textContent = formatMoney(fiadoOtorgado);
  document.getElementById('rep-stat-fiado-meta').textContent =
    `Cartera total por cobrar: ${formatMoney(carteraGlobal)}`;

  renderTopProductosTable([...prodAgg.values()].toSorted((a, b) => b.importe - a.importe));
  renderTicketsTable(ventasRango, clienteMap);
}

function renderTopProductosTable(productosVendidos) {
  const tbody = document.getElementById('tbody-rep-productos');
  if (!tbody) return;

  if (productosVendidos.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = 'Sin productos vendidos en este rango de fechas.';
    tr.appendChild(td);
    tbody.replaceChildren(tr);
    return;
  }

  const rows = productosVendidos.map((item) => {
    const tr = document.createElement('tr');

    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = item.nombre_producto;

    const tdCant = document.createElement('td');
    const unit = item.modalidad_venta === 'peso' ? 'kg' : 'pieza';
    tdCant.textContent = formatQty(item.cantidad, unit);

    const tdImp = document.createElement('td');
    tdImp.className = 'price-tag';
    tdImp.textContent = formatMoney(item.importe);

    tr.append(th, tdCant, tdImp);
    return tr;
  });

  tbody.replaceChildren(...rows);
}

function renderTicketsTable(ventas, clienteMap) {
  const tbody = document.getElementById('tbody-rep-ventas');
  if (!tbody) return;

  if (ventas.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.textContent = 'No hay tickets registrados en las fechas seleccionadas.';
    tr.appendChild(td);
    tbody.replaceChildren(tr);
    return;
  }

  const rows = ventas.map((v) => {
    const tr = document.createElement('tr');

    const th = document.createElement('th');
    th.scope = 'row';
    const folioSpan = document.createElement('span');
    folioSpan.textContent = v.folio;
    const dateSpan = document.createElement('span');
    dateSpan.className = 'prod-cell-meta';
    dateSpan.textContent = v.fecha_venta;
    th.append(folioSpan, dateSpan);

    const tdTipo = document.createElement('td');
    const cliName = v.cliente_nombre || (v.cliente_id ? clienteMap.get(v.cliente_id) : null);
    if (v.tipo_pago === 'fiado') {
      tdTipo.appendChild(makeBadge(`Fiado · ${cliName || 'Cliente'}`, 'badge-yellow'));
    } else {
      tdTipo.appendChild(makeBadge('Efectivo', 'badge-blue'));
    }

    const tdTotal = document.createElement('td');
    const tStack = document.createElement('div');
    tStack.className = 'price-stack';
    const totStrong = document.createElement('span');
    totStrong.className = 'price-tag';
    totStrong.textContent = formatMoney(v.total);
    tStack.appendChild(totStrong);
    if (v.tipo_pago === 'fiado' && roundMoneyNum(v.saldo_pendiente) > 0 && v.estado !== 'cancelada') {
      const pend = document.createElement('span');
      pend.className = 'price-unit';
      pend.textContent = `Resta: ${formatMoney(v.saldo_pendiente)}`;
      tStack.appendChild(pend);
    }
    tdTotal.appendChild(tStack);

    const tdEstado = document.createElement('td');
    if (v.estado === 'cancelada') {
      tdEstado.appendChild(makeBadge('Cancelada', 'badge-danger'));
    } else if (v.estado === 'pendiente_pago') {
      tdEstado.appendChild(makeBadge('Pendiente cobro', 'badge-both'));
    } else {
      tdEstado.appendChild(makeBadge('Completada', 'badge-ok'));
    }

    const tdAcc = document.createElement('td');
    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const btnVer = document.createElement('button');
    btnVer.type = 'button';
    btnVer.className = 'btn btn-ghost btn-sm';
    btnVer.textContent = 'Ver ticket';
    btnVer.setAttribute('aria-label', `Ver ticket ${v.folio}`);
    btnVer.addEventListener('click', () => openTicketDetailDialog(v.id, clienteMap));
    actions.appendChild(btnVer);

    if (v.estado !== 'cancelada') {
      const btnCancel = document.createElement('button');
      btnCancel.type = 'button';
      btnCancel.className = 'btn btn-danger-outline btn-sm';
      btnCancel.textContent = 'Cancelar';
      btnCancel.setAttribute('aria-label', `Cancelar ticket ${v.folio}`);
      btnCancel.addEventListener('click', () => openCancelSaleDialog(v));
      actions.appendChild(btnCancel);
    }

    tdAcc.appendChild(actions);
    tr.append(th, tdTipo, tdTotal, tdEstado, tdAcc);
    return tr;
  });

  tbody.replaceChildren(...rows);
}

async function openTicketDetailDialog(ventaId, clienteMap) {
  const v = await getById('ventas', ventaId);
  const dialog = document.getElementById('dialog-detalle-venta');
  const tbody = document.getElementById('tbody-detalle-venta');
  if (!v || !(dialog instanceof HTMLDialogElement) || !tbody) return;

  const cliName = v.cliente_nombre || (v.cliente_id ? clienteMap.get(v.cliente_id) : null);
  document.getElementById('detalle-venta-title').textContent = `Ticket ${v.folio}`;
  document.getElementById('detalle-venta-meta').textContent =
    `Fecha: ${v.fecha_venta} · Pago: ${v.tipo_pago === 'fiado' ? `Fiado (${cliName || 'Cliente'})` : 'Efectivo'} · Total: ${formatMoney(v.total)}`;

  const rows = (v.detalles || []).map((d) => {
    const tr = document.createElement('tr');

    const tdProd = document.createElement('td');
    tdProd.textContent = d.nombre_producto;

    const tdCant = document.createElement('td');
    tdCant.textContent = formatQty(d.cantidad, d.modalidad_venta === 'peso' ? 'kg' : 'pieza');

    const tdPrecio = document.createElement('td');
    tdPrecio.textContent = formatMoney(d.precio_unitario);

    const tdSub = document.createElement('td');
    tdSub.className = 'price-tag';
    tdSub.textContent = formatMoney(d.subtotal);

    tr.append(tdProd, tdCant, tdPrecio, tdSub);
    return tr;
  });

  tbody.replaceChildren(...rows);
  dialog.showModal();
}

function openCancelSaleDialog(venta) {
  const dialog = document.getElementById('dialog-cancelar-venta');
  if (!(dialog instanceof HTMLDialogElement)) return;

  targetCancelVentaId = venta.id;
  dialog.returnValue = '';
  document.getElementById('cancelar-venta-msg').textContent =
    `¿Confirmas cancelar el ticket ${venta.folio} por ${formatMoney(venta.total)}? Se devolverán las existencias al inventario y se ajustará el saldo pendiente si era fiado.`;
  dialog.showModal();
}

export function initReportesModule(opts = {}) {
  hooks = { ...hooks, ...opts };

  const desdeInput = document.getElementById('rep-fecha-desde');
  const hastaInput = document.getElementById('rep-fecha-hasta');
  if (desdeInput instanceof HTMLInputElement) desdeInput.value = todayIsoDate();
  if (hastaInput instanceof HTMLInputElement) hastaInput.value = todayIsoDate();

  desdeInput?.addEventListener('change', reloadReportesData);
  hastaInput?.addEventListener('change', reloadReportesData);
  document.getElementById('form-reportes-rango')?.addEventListener('submit', (e) => {
    e.preventDefault();
    reloadReportesData();
  });

  for (const btn of document.querySelectorAll('[data-rep-range]')) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.repRange;
      const hoy = todayIsoDate();
      if (mode === 'hoy') {
        desdeInput.value = hoy;
        hastaInput.value = hoy;
      } else if (mode === 'ayer') {
        const ayer = shiftIsoDate(-1);
        desdeInput.value = ayer;
        hastaInput.value = ayer;
      } else if (mode === '7dias') {
        desdeInput.value = shiftIsoDate(-6);
        hastaInput.value = hoy;
      } else if (mode === 'mes') {
        desdeInput.value = firstDayOfCurrentMonthIso();
        hastaInput.value = hoy;
      }
      reloadReportesData();
    });
  }

  const cancelDialog = document.getElementById('dialog-cancelar-venta');
  cancelDialog?.addEventListener('close', async () => {
    const action = cancelDialog.returnValue;
    cancelDialog.returnValue = '';
    flushQueuedToasts();

    if (action !== 'confirm_cancel' || !targetCancelVentaId) return;

    const idToCancel = targetCancelVentaId;
    targetCancelVentaId = null;

    await cancelVentaOffline(idToCancel, 'Cancelada desde módulo de reportes');
    await reloadReportesData();
    await hooks.onVentaCancelled();
    showToast('Venta cancelada y existencias restauradas', 'info');
    syncNow();
  });

  document.getElementById('dialog-detalle-venta')?.addEventListener('close', () => {
    flushQueuedToasts();
  });
}
