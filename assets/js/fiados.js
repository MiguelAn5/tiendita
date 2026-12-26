/**
 * Módulo de Fiados — Personas, Estado de Cuenta Histórico y Abonos en Efectivo (Fase 4).
 * Funciona 100% online y offline sobre IndexedDB + sync_queue.
 */

import {
  getAll,
  getById,
  getAllByIndex,
  saveClienteOffline,
  registerCargoFiadoOffline,
  registerAbonoOffline
} from './db.js';
import { syncNow } from './sync.js';
import {
  formatMoney,
  formatQty,
  roundMoneyNum,
  roundMoneyStr,
  todayIsoDate,
  toSqlDatetime,
  showToast,
  flushQueuedToasts
} from './utils.js';

let allClientes = [];
let filterDebtorsOnly = false;
let afterSaveClienteCallback = null;

let hooks = {
  onClientesChanged: async () => {}
};

function makeBadge(text, cls) {
  const span = document.createElement('span');
  span.className = `badge ${cls}`;
  span.textContent = text;
  return span;
}

export async function reloadFiadosData() {
  const raw = await getAll('clientes');
  allClientes = raw
    .filter((c) => Number(c.activo ?? 1) === 1)
    .toSorted((a, b) => {
      const diff = roundMoneyNum(b.saldo_pendiente) - roundMoneyNum(a.saldo_pendiente);
      if (Math.abs(diff) > 0.001) return diff;
      return String(a.nombre).localeCompare(String(b.nombre), 'es');
    });

  renderFiadosSummary();
  renderClientesTable();
}

function renderFiadosSummary() {
  let carteraTotal = 0;
  let conAdeudo = 0;

  for (const c of allClientes) {
    const saldo = roundMoneyNum(c.saldo_pendiente);
    if (saldo > 0) {
      carteraTotal = roundMoneyNum(carteraTotal + saldo);
      conAdeudo++;
    }
  }

  const elTotal = document.getElementById('fiados-stat-total');
  const elDeudores = document.getElementById('fiados-stat-deudores');
  const elClientes = document.getElementById('fiados-stat-clientes');

  if (elTotal) elTotal.textContent = formatMoney(carteraTotal);
  if (elDeudores) elDeudores.textContent = String(conAdeudo);
  if (elClientes) elClientes.textContent = String(allClientes.length);
}

function renderClientesTable() {
  const tbody = document.getElementById('tbody-clientes');
  const tableRegion = document.getElementById('clientes-table-region');
  const emptyBox = document.getElementById('clientes-empty-state');
  if (!tbody) return;

  const q = (document.getElementById('input-buscar-clientes')?.value || '').trim().toLowerCase();
  const list = allClientes.filter((c) => {
    if (filterDebtorsOnly && roundMoneyNum(c.saldo_pendiente) <= 0) return false;
    if (!q) return true;
    return (
      String(c.nombre || '').toLowerCase().includes(q) ||
      String(c.referencia || '').toLowerCase().includes(q) ||
      String(c.telefono || '').toLowerCase().includes(q)
    );
  });

  if (list.length === 0) {
    tbody.replaceChildren();
    if (tableRegion) tableRegion.hidden = true;
    if (emptyBox) {
      emptyBox.hidden = false;
      const msg = document.getElementById('clientes-empty-msg');
      if (msg) {
        msg.textContent = allClientes.length === 0
          ? 'Aún no hay personas registradas en el directorio de fiados.'
          : 'Ninguna persona coincide con el filtro actual.';
      }
    }
    return;
  }

  if (tableRegion) tableRegion.hidden = false;
  if (emptyBox) emptyBox.hidden = true;

  const rows = list.map((cli) => {
    const tr = document.createElement('tr');

    const th = document.createElement('th');
    th.scope = 'row';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = cli.nombre;
    const refSpan = document.createElement('span');
    refSpan.className = 'prod-cell-meta';
    refSpan.textContent = cli.referencia || 'Sin referencia adicional';
    th.append(nameSpan, refSpan);

    const tdContacto = document.createElement('td');
    const cStack = document.createElement('div');
    cStack.className = 'price-stack';
    const telSpan = document.createElement('span');
    telSpan.textContent = cli.telefono || 'Sin teléfono';
    cStack.appendChild(telSpan);
    if (cli.limite_credito !== null && cli.limite_credito !== undefined && Number(cli.limite_credito) > 0) {
      const limSpan = document.createElement('span');
      limSpan.className = 'price-unit';
      limSpan.textContent = `Límite sugerido: ${formatMoney(cli.limite_credito)}`;
      cStack.appendChild(limSpan);
    }
    tdContacto.appendChild(cStack);

    const tdSaldo = document.createElement('td');
    const saldoNum = roundMoneyNum(cli.saldo_pendiente);
    const sStack = document.createElement('div');
    sStack.className = 'price-stack';
    const saldoStrong = document.createElement('span');
    saldoStrong.className = 'price-tag';
    saldoStrong.textContent = formatMoney(saldoNum);
    sStack.appendChild(saldoStrong);

    if (saldoNum > 0) {
      sStack.appendChild(makeBadge('Saldo pendiente', 'badge-both'));
    } else {
      sStack.appendChild(makeBadge('Al corriente', 'badge-ok'));
    }
    tdSaldo.appendChild(sStack);

    const tdAcc = document.createElement('td');
    const actWrap = document.createElement('div');
    actWrap.className = 'row-actions';

    const btnAbono = document.createElement('button');
    btnAbono.type = 'button';
    btnAbono.className = saldoNum > 0 ? 'btn btn-accent btn-sm' : 'btn btn-tonal btn-sm';
    btnAbono.textContent = 'Registrar abono';
    btnAbono.setAttribute('aria-label', `Registrar abono de ${cli.nombre}`);
    btnAbono.addEventListener('click', () => openAbonoDialog(cli.id));

    const btnCargoPrevio = document.createElement('button');
    btnCargoPrevio.type = 'button';
    btnCargoPrevio.className = 'btn btn-tonal btn-sm';
    btnCargoPrevio.textContent = '+ Adeudo previo';
    btnCargoPrevio.setAttribute('aria-label', `Registrar adeudo previo de ${cli.nombre}`);
    btnCargoPrevio.addEventListener('click', () => openCargoPrevioDialog(cli.id));

    const btnCuenta = document.createElement('button');
    btnCuenta.type = 'button';
    btnCuenta.className = 'btn btn-ghost btn-sm';
    btnCuenta.textContent = 'Estado de cuenta';
    btnCuenta.setAttribute('aria-label', `Estado de cuenta de ${cli.nombre}`);
    btnCuenta.addEventListener('click', () => openEstadoCuentaDialog(cli.id));

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn btn-ghost btn-sm';
    btnEdit.textContent = 'Editar';
    btnEdit.setAttribute('aria-label', `Editar datos de ${cli.nombre}`);
    btnEdit.addEventListener('click', () => openClienteDialog({ clienteId: cli.id }));

    actWrap.append(btnAbono, btnCargoPrevio, btnCuenta, btnEdit);
    tdAcc.appendChild(actWrap);

    tr.append(th, tdContacto, tdSaldo, tdAcc);
    return tr;
  });

  tbody.replaceChildren(...rows);
}

export async function openClienteDialog({ clienteId = null, onSaved = null } = {}) {
  const dialog = document.getElementById('dialog-cliente');
  const form = document.getElementById('form-cliente');
  if (!(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  afterSaveClienteCallback = onSaved;
  form.reset();
  dialog.returnValue = '';

  const cli = clienteId ? await getById('clientes', clienteId) : null;
  document.getElementById('cli-id').value = cli ? cli.id : '';
  document.getElementById('cliente-dialog-title').textContent = cli
    ? `Editar persona: ${cli.nombre}`
    : 'Registrar persona para fiado';

  document.getElementById('cli-nombre').value = cli?.nombre || '';
  document.getElementById('cli-referencia').value = cli?.referencia || '';
  document.getElementById('cli-telefono').value = cli?.telefono || '';
  document.getElementById('cli-limite').value = cli?.limite_credito && Number(cli.limite_credito) > 0
    ? cli.limite_credito
    : '';

  // El campo de adeudo inicial se muestra en altas nuevas; para personas ya existentes está "+ Adeudo previo"
  const groupSaldoIni = document.getElementById('group-cli-saldo-inicial');
  const inputSaldoIni = document.getElementById('cli-saldo-inicial');
  const inputSaldoNota = document.getElementById('cli-saldo-nota');
  if (groupSaldoIni) groupSaldoIni.hidden = Boolean(cli);
  if (inputSaldoIni instanceof HTMLInputElement) inputSaldoIni.value = '';
  if (inputSaldoNota instanceof HTMLInputElement) inputSaldoNota.value = '';

  dialog.showModal();
  document.getElementById('cli-nombre')?.focus();
}

export async function openCargoPrevioDialog(clienteId) {
  const cli = await getById('clientes', clienteId);
  const dialog = document.getElementById('dialog-cargo-fiado');
  const form = document.getElementById('form-cargo-fiado');
  if (!cli || !(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  form.reset();
  dialog.returnValue = '';
  const deudaActual = roundMoneyNum(cli.saldo_pendiente);

  document.getElementById('cargo-cliente-id').value = cli.id;
  document.getElementById('cargo-dialog-title').textContent = `Adeudo previo: ${cli.nombre}`;
  document.getElementById('cargo-deuda-actual').textContent = formatMoney(deudaActual);

  const fechaInput = document.getElementById('cargo-fecha');
  if (fechaInput instanceof HTMLInputElement) {
    fechaInput.value = todayIsoDate();
  }

  const montoInput = document.getElementById('cargo-monto');
  const updatePreview = () => {
    const extra = roundMoneyNum(montoInput.value || 0);
    const nuevoTotal = roundMoneyNum(deudaActual + Math.max(0, extra));
    const banner = document.getElementById('cargo-preview-banner');
    if (banner) {
      banner.textContent = `Nuevo saldo pendiente total: ${formatMoney(nuevoTotal)}`;
    }
  };

  montoInput.oninput = updatePreview;
  updatePreview();

  dialog.showModal();
  montoInput.focus();
}

export async function openAbonoDialog(clienteId) {
  const cli = await getById('clientes', clienteId);
  const dialog = document.getElementById('dialog-abono');
  const form = document.getElementById('form-abono');
  if (!cli || !(dialog instanceof HTMLDialogElement) || !(form instanceof HTMLFormElement)) return;

  form.reset();
  dialog.returnValue = '';
  const deuda = roundMoneyNum(cli.saldo_pendiente);

  document.getElementById('abono-cliente-id').value = cli.id;
  document.getElementById('abono-dialog-title').textContent = `Abono de: ${cli.nombre}`;
  document.getElementById('abono-deuda-actual').textContent = formatMoney(deuda);

  const montoInput = document.getElementById('abono-monto');
  montoInput.value = deuda > 0 ? roundMoneyStr(deuda) : '';

  const btnLiquidar = document.getElementById('btn-abono-liquidar-todo');
  if (btnLiquidar) {
    btnLiquidar.hidden = deuda <= 0;
    btnLiquidar.textContent = `Liquidar total (${formatMoney(deuda)})`;
    btnLiquidar.onclick = () => {
      montoInput.value = roundMoneyStr(deuda);
      updatePreview();
    };
  }

  const updatePreview = () => {
    const capturado = roundMoneyNum(montoInput.value || 0);
    const restante = roundMoneyNum(deuda - capturado);
    const banner = document.getElementById('abono-preview-banner');
    if (banner) {
      banner.textContent = restante > 0
        ? `Saldo restante tras este abono: ${formatMoney(restante)}`
        : 'La cuenta quedará liquidada ($0.00)';
    }
  };

  montoInput.oninput = updatePreview;
  updatePreview();

  dialog.showModal();
  montoInput.focus();
  montoInput.select();
}

async function openEstadoCuentaDialog(clienteId) {
  const cli = await getById('clientes', clienteId);
  const dialog = document.getElementById('dialog-estado-cuenta');
  if (!cli || !(dialog instanceof HTMLDialogElement)) return;

  document.getElementById('estado-cuenta-title').textContent = `Estado de cuenta: ${cli.nombre}`;
  document.getElementById('estado-cuenta-saldo').textContent = formatMoney(cli.saldo_pendiente);

  const btnAbonarAqui = document.getElementById('btn-estado-registrar-abono');
  if (btnAbonarAqui) {
    btnAbonarAqui.onclick = () => {
      dialog.close();
      openAbonoDialog(cli.id);
    };
  }

  const btnCargoAqui = document.getElementById('btn-estado-registrar-cargo');
  if (btnCargoAqui) {
    btnCargoAqui.onclick = () => {
      dialog.close();
      openCargoPrevioDialog(cli.id);
    };
  }

  const [cargosCli, ventasCli, abonosCli] = await Promise.all([
    getAllByIndex('cargos_fiado', 'cliente_id', clienteId),
    getAllByIndex('ventas', 'cliente_id', clienteId),
    getAllByIndex('abonos_fiado', 'cliente_id', clienteId)
  ]);

  const cargosSorted = cargosCli.toSorted((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  const ventasSorted = ventasCli.toSorted((a, b) => String(b.fecha_venta).localeCompare(String(a.fecha_venta)));
  const abonosSorted = abonosCli.toSorted((a, b) => String(b.fecha).localeCompare(String(a.fecha)));

  // Renderizar adeudos previos de libreta si existen
  const cargosWrap = document.getElementById('estado-cuenta-cargos-wrap');
  const cargosList = document.getElementById('estado-cuenta-cargos-list');
  if (cargosWrap && cargosList) {
    if (cargosSorted.length === 0) {
      cargosWrap.hidden = true;
      cargosList.replaceChildren();
    } else {
      cargosWrap.hidden = false;
      const cargoNodes = cargosSorted.map((cf) => {
        const box = document.createElement('div');
        box.className = 'stat-box stat-box-accent';
        box.style.gridRow = 'auto';
        box.style.display = 'flex';
        box.style.justifyContent = 'space-between';
        box.style.alignItems = 'center';
        box.style.flexWrap = 'wrap';
        box.style.gap = '0.5rem';

        const infoDiv = document.createElement('div');
        const titleStrong = document.createElement('strong');
        titleStrong.textContent = cf.concepto || 'Adeudo anterior al sistema';
        const dateMeta = document.createElement('span');
        dateMeta.className = 'prod-cell-meta';
        dateMeta.textContent = `Registrado: ${cf.fecha}`;
        infoDiv.append(titleStrong, dateMeta);

        const pendNum = roundMoneyNum(cf.saldo_pendiente);
        const badge = pendNum > 0
          ? makeBadge(`Debe ${formatMoney(pendNum)} de ${formatMoney(cf.monto)}`, 'badge-both')
          : makeBadge(`Liquidado (${formatMoney(cf.monto)})`, 'badge-ok');

        box.append(infoDiv, badge);
        return box;
      });
      cargosList.replaceChildren(...cargoNodes);
    }
  }

  // Renderizar compras fiadas con desglose histórico de productos
  const ventasBox = document.getElementById('estado-cuenta-ventas-list');
  if (ventasSorted.length === 0) {
    const p = document.createElement('p');
    p.className = 'card-desc';
    p.textContent = 'Sin compras fiadas registradas para esta persona.';
    ventasBox.replaceChildren(p);
  } else {
    const cards = ventasSorted.map((v) => {
      const box = document.createElement('div');
      box.className = 'stat-box';
      box.style.gridRow = 'auto';
      box.style.display = 'flex';
      box.style.flexDirection = 'column';
      box.style.gap = '0.45rem';

      const head = document.createElement('div');
      head.style.display = 'flex';
      head.style.justifyContent = 'space-between';
      head.style.flexWrap = 'wrap';
      head.style.gap = '0.5rem';

      const folioStrong = document.createElement('strong');
      folioStrong.textContent = `${v.folio} · ${v.fecha_venta}`;

      const badge = v.estado === 'cancelada'
        ? makeBadge('Cancelada', 'badge-danger')
        : (roundMoneyNum(v.saldo_pendiente) > 0
            ? makeBadge(`Debe ${formatMoney(v.saldo_pendiente)} de ${formatMoney(v.total)}`, 'badge-both')
            : makeBadge(`Liquidada (${formatMoney(v.total)})`, 'badge-ok'));

      head.append(folioStrong, badge);

      const ul = document.createElement('ul');
      ul.style.margin = '0';
      ul.style.paddingInlineStart = '1.15rem';
      ul.style.fontSize = '0.84rem';

      for (const d of v.detalles || []) {
        const li = document.createElement('li');
        const unit = d.modalidad_venta === 'peso' ? 'kg' : 'pieza';
        li.textContent = `${d.nombre_producto}: ${formatQty(d.cantidad, unit)} × ${formatMoney(d.precio_unitario)} = ${formatMoney(d.subtotal)}`;
        ul.appendChild(li);
      }

      box.append(head, ul);
      return box;
    });

    ventasBox.replaceChildren(...cards);
  }

  // Renderizar abonos recibidos
  const tbodyAbonos = document.getElementById('tbody-estado-abonos');
  if (abonosSorted.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 3;
    td.textContent = 'Aún no se han registrado abonos.';
    tr.appendChild(td);
    tbodyAbonos.replaceChildren(tr);
  } else {
    const rows = abonosSorted.map((a) => {
      const tr = document.createElement('tr');
      const tdFecha = document.createElement('td');
      tdFecha.textContent = a.fecha;

      const tdMonto = document.createElement('td');
      tdMonto.className = 'price-tag';
      tdMonto.textContent = formatMoney(a.monto);

      const tdNotas = document.createElement('td');
      tdNotas.textContent = a.notas || 'Abono en efectivo';

      tr.append(tdFecha, tdMonto, tdNotas);
      return tr;
    });
    tbodyAbonos.replaceChildren(...rows);
  }

  dialog.showModal();
}

export function initFiadosModule(opts = {}) {
  hooks = { ...hooks, ...opts };

  document.getElementById('input-buscar-clientes')?.addEventListener('input', renderClientesTable);
  document.getElementById('form-buscar-clientes')?.addEventListener('submit', (e) => {
    e.preventDefault();
    renderClientesTable();
  });

  const btnDeudores = document.getElementById('btn-filtro-deudores');
  btnDeudores?.addEventListener('click', () => {
    filterDebtorsOnly = !filterDebtorsOnly;
    btnDeudores.setAttribute('aria-pressed', filterDebtorsOnly ? 'true' : 'false');
    renderClientesTable();
  });

  document.getElementById('btn-nuevo-cliente')?.addEventListener('click', () => openClienteDialog());
  document.getElementById('btn-empty-nuevo-cliente')?.addEventListener('click', () => openClienteDialog());

  const cliDialog = document.getElementById('dialog-cliente');
  const cliForm = document.getElementById('form-cliente');

  cliForm?.addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.getAttribute('value') === 'cancel') return;
    e.preventDefault();

    const idVal = document.getElementById('cli-id').value.trim() || undefined;
    const saldoIniRaw = !idVal ? document.getElementById('cli-saldo-inicial')?.value : '';
    const saldoNotaRaw = !idVal ? document.getElementById('cli-saldo-nota')?.value : '';

    const saved = await saveClienteOffline({
      id: idVal,
      nombre: document.getElementById('cli-nombre').value,
      referencia: document.getElementById('cli-referencia').value,
      telefono: document.getElementById('cli-telefono').value,
      limite_credito: document.getElementById('cli-limite').value,
      saldo_inicial: saldoIniRaw,
      saldo_nota: saldoNotaRaw
    });

    const cb = afterSaveClienteCallback;
    afterSaveClienteCallback = null;
    cliDialog.close('saved');

    await reloadFiadosData();
    await hooks.onClientesChanged(saved);
    if (typeof cb === 'function') {
      await cb(saved);
    }

    showToast(idVal ? `Datos de "${saved.nombre}" actualizados` : `"${saved.nombre}" agregado al directorio`, 'success');
    syncNow();
  });

  cliDialog?.addEventListener('close', () => {
    cliDialog.returnValue = '';
    afterSaveClienteCallback = null;
    flushQueuedToasts();
  });

  const abonoDialog = document.getElementById('dialog-abono');
  const abonoForm = document.getElementById('form-abono');

  abonoForm?.addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.getAttribute('value') === 'cancel') return;
    e.preventDefault();

    const cid = document.getElementById('abono-cliente-id').value;
    const montoVal = roundMoneyNum(document.getElementById('abono-monto').value);
    const notasVal = document.getElementById('abono-notas').value;

    if (montoVal <= 0) {
      showToast('Ingresa un monto de abono mayor a $0.00', 'error');
      return;
    }

    await registerAbonoOffline({
      cliente_id: cid,
      monto: montoVal,
      notas: notasVal
    });

    abonoDialog.close('saved');
    await reloadFiadosData();
    await hooks.onClientesChanged();
    showToast(`Abono de ${formatMoney(montoVal)} registrado en efectivo`, 'success');
    syncNow();
  });

  abonoDialog?.addEventListener('close', () => {
    abonoDialog.returnValue = '';
    flushQueuedToasts();
  });

  const cargoDialog = document.getElementById('dialog-cargo-fiado');
  const cargoForm = document.getElementById('form-cargo-fiado');

  cargoForm?.addEventListener('submit', async (e) => {
    if (e.submitter && e.submitter.getAttribute('value') === 'cancel') return;
    e.preventDefault();

    const cid = document.getElementById('cargo-cliente-id').value;
    const montoInput = document.getElementById('cargo-monto');
    const montoVal = roundMoneyNum(montoInput.value);
    const fechaDateVal = document.getElementById('cargo-fecha')?.value || '';
    const conceptoVal = document.getElementById('cargo-concepto')?.value || '';

    if (montoVal <= 0) {
      montoInput.setCustomValidity('Ingresa un monto mayor a $0.00');
      montoInput.reportValidity();
      return;
    }

    const nowTimePart = toSqlDatetime().slice(11);
    const fechaSql = fechaDateVal ? `${fechaDateVal} ${nowTimePart}` : toSqlDatetime();

    await registerCargoFiadoOffline({
      cliente_id: cid,
      monto: montoVal,
      concepto: conceptoVal,
      fecha: fechaSql
    });

    cargoDialog.close('saved');
    await reloadFiadosData();
    await hooks.onClientesChanged();
    showToast(`Adeudo previo de ${formatMoney(montoVal)} registrado en cuenta`, 'success');
    syncNow();
  });

  document.getElementById('cargo-monto')?.addEventListener('input', (e) => {
    e.target.setCustomValidity('');
  });

  cargoDialog?.addEventListener('close', () => {
    cargoDialog.returnValue = '';
    flushQueuedToasts();
  });

  document.getElementById('dialog-estado-cuenta')?.addEventListener('close', () => {
    flushQueuedToasts();
  });
}
