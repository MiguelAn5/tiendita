/**
 * Motor IndexedDB nativo de Tiendita (tiendita_idb v1).
 * Almacena catálogo, historial de precios por fecha, clientes/fiados, ventas,
 * múltiples ventas abiertas en mostrador y la cola FIFO sync_queue.
 */

import {
  uuidv4,
  roundMoneyNum,
  roundMoneyStr,
  roundQtyNum,
  roundQtyStr,
  toSqlDatetime,
  calculateStockDelta
} from './utils.js';

const DB_NAME = 'tiendita_idb';
const CARGOS_DB_NAME = 'tiendita_cargos_idb';

let dbPromise = null;
let cargosDbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    // Abrir sin forzar incremento de versión para nunca quedar bloqueado (onblocked)
    // por pestañas previas v1 abiertas en el navegador o PWA instalada.
    const req = indexedDB.open(DB_NAME);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains('productos')) {
        const s = db.createObjectStore('productos', { keyPath: 'id' });
        s.createIndex('codigo_barras', 'codigo_barras', { unique: false });
        s.createIndex('nombre', 'nombre', { unique: false });
      }

      if (!db.objectStoreNames.contains('historial_precios')) {
        const s = db.createObjectStore('historial_precios', { keyPath: 'key' });
        s.createIndex('producto_id', 'producto_id', { unique: false });
      }

      if (!db.objectStoreNames.contains('clientes')) {
        const s = db.createObjectStore('clientes', { keyPath: 'id' });
        s.createIndex('nombre', 'nombre', { unique: false });
      }

      if (!db.objectStoreNames.contains('ventas')) {
        const s = db.createObjectStore('ventas', { keyPath: 'id' });
        s.createIndex('fecha_venta', 'fecha_venta', { unique: false });
        s.createIndex('cliente_id', 'cliente_id', { unique: false });
      }

      if (!db.objectStoreNames.contains('abonos_fiado')) {
        const s = db.createObjectStore('abonos_fiado', { keyPath: 'id' });
        s.createIndex('cliente_id', 'cliente_id', { unique: false });
        s.createIndex('fecha', 'fecha', { unique: false });
      }

      if (!db.objectStoreNames.contains('ventas_abiertas')) {
        const s = db.createObjectStore('ventas_abiertas', { keyPath: 'id' });
        s.createIndex('orden', 'orden', { unique: false });
      }

      if (!db.objectStoreNames.contains('sync_queue')) {
        const s = db.createObjectStore('sync_queue', { keyPath: 'op_id' });
        s.createIndex('created_at', 'created_at', { unique: false });
      }

      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'clave' });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });

  return dbPromise;
}

function openCargosDB() {
  if (cargosDbPromise) return cargosDbPromise;

  cargosDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(CARGOS_DB_NAME, 1);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('cargos_fiado')) {
        const s = db.createObjectStore('cargos_fiado', { keyPath: 'id' });
        s.createIndex('cliente_id', 'cliente_id', { unique: false });
        s.createIndex('fecha', 'fecha', { unique: false });
      }
    };

    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        cargosDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });

  return cargosDbPromise;
}

function openStoreDB(storeName) {
  return storeName === 'cargos_fiado' ? openCargosDB() : openDB();
}

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transacción IndexedDB abortada'));
  });
}

export async function getAll(storeName) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readonly');
  return reqToPromise(tx.objectStore(storeName).getAll());
}

export async function getById(storeName, key) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readonly');
  return reqToPromise(tx.objectStore(storeName).get(key));
}

export async function getAllByIndex(storeName, indexName, value) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readonly');
  return reqToPromise(tx.objectStore(storeName).index(indexName).getAll(value));
}

export async function putRecord(storeName, record) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(record);
  await txDone(tx);
  return record;
}

export async function deleteRecord(storeName, key) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
}

export async function countStore(storeName) {
  const db = await openStoreDB(storeName);
  const tx = db.transaction(storeName, 'readonly');
  return reqToPromise(tx.objectStore(storeName).count());
}

export async function getMeta(clave, fallback = null) {
  const row = await getById('meta', clave);
  return row ? row.valor : fallback;
}

export async function setMeta(clave, valor) {
  await putRecord('meta', { clave, valor });
  return valor;
}

export async function getDeviceId() {
  let id = await getMeta('device_id');
  if (!id) {
    const platform = /Mobi|Android|iPhone/i.test(navigator.userAgent) ? 'movil' : 'pc';
    id = `${platform}-${uuidv4().slice(0, 8)}`;
    await setMeta('device_id', id);
  }
  return id;
}

/**
 * Gestión local de Múltiples Ventas Abiertas (Cuentas en Espera)
 */
export async function ensureOpenSalesInitialized() {
  const abiertas = await listOpenSales();
  if (abiertas.length > 0) {
    return abiertas;
  }
  const inicial = await createOpenSale('Venta 1');
  return [inicial];
}

export async function listOpenSales() {
  const all = await getAll('ventas_abiertas');
  return all.toSorted((a, b) => (a.orden || 0) - (b.orden || 0));
}

export async function createOpenSale(etiqueta = '') {
  const existentes = await listOpenSales();
  const maxOrden = existentes.reduce((m, s) => Math.max(m, s.orden || 0), 0);
  const numero = maxOrden + 1;
  const nueva = {
    id: uuidv4(),
    orden: numero,
    nombre: etiqueta.trim() || `Venta ${numero}`,
    fecha_venta: null, // null = usar fecha/hora actual al cobrar; string SQL = venta con fecha específica
    tipo_pago: 'efectivo',
    cliente_id: '',
    efectivo_recibido: '',
    pago_inicial: '',
    notas: '',
    items: [],
    updated_at: toSqlDatetime()
  };
  await putRecord('ventas_abiertas', nueva);
  return nueva;
}

export async function saveOpenSale(ventaAbierta) {
  const actualizada = {
    ...ventaAbierta,
    updated_at: toSqlDatetime()
  };
  await putRecord('ventas_abiertas', actualizada);
  return actualizada;
}

export async function removeOpenSale(id) {
  await deleteRecord('ventas_abiertas', id);
  const restantes = await listOpenSales();
  if (restantes.length === 0) {
    await createOpenSale('Venta 1');
  }
  return listOpenSales();
}

/**
 * Cola de Sincronización Offline (sync_queue)
 */
export async function getPendingSyncOps() {
  const ops = await getAll('sync_queue');
  return ops.toSorted((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

export async function enqueueSyncOp(tipo, payload) {
  const op = {
    op_id: uuidv4(),
    tipo,
    payload,
    created_at: toSqlDatetime(),
    intentos: 0,
    ultimo_error: null
  };
  await putRecord('sync_queue', op);
  return op;
}

/**
 * Resolución local de precio histórico por fecha (funciona 100% offline).
 */
export async function resolveProductPriceAtDate(productoId, modalidad = 'pieza', fechaSql = null) {
  const prod = await getById('productos', productoId);
  if (!prod) return null;

  const tipoPrecio = modalidad === 'peso' || modalidad === 'kilo' ? 'kilo' : 'pieza';
  const fechaObj = fechaSql ? String(fechaSql).trim() : toSqlDatetime();

  const registros = (await getAllByIndex('historial_precios', 'producto_id', productoId))
    .filter((r) => r.tipo_precio === tipoPrecio)
    .sort((a, b) => String(b.vigente_desde).localeCompare(String(a.vigente_desde)));

  const vigente = registros.find(
    (r) => r.vigente_desde <= fechaObj && (!r.vigente_hasta || r.vigente_hasta > fechaObj)
  );
  if (vigente) {
    return roundMoneyStr(vigente.precio);
  }

  if (registros.length > 0) {
    const masAntiguo = registros[registros.length - 1];
    return roundMoneyStr(masAntiguo.precio);
  }

  const col = tipoPrecio === 'kilo' ? 'precio_kilo' : 'precio_pieza';
  return prod[col] !== null && prod[col] !== undefined ? roundMoneyStr(prod[col]) : null;
}

/**
 * Operaciones Optimistas Offline-First (escriben en IndexedDB + encolan en sync_queue)
 */
export async function saveProductoOffline(input) {
  const deviceId = await getDeviceId();
  const id = input.id || uuidv4();
  const ahora = input.fecha_vigencia || toSqlDatetime();
  const previo = await getById('productos', id);

  const tipoVenta = input.tipo_venta || 'pieza';
  const precioPieza = ['pieza', 'ambos'].includes(tipoVenta) ? roundMoneyStr(input.precio_pieza) : null;
  const precioKilo = ['peso', 'ambos'].includes(tipoVenta) ? roundMoneyStr(input.precio_kilo) : null;
  const unidadInventario = input.unidad_inventario || (tipoVenta === 'peso' ? 'kg' : 'pieza');
  const piezasPorKilo = input.piezas_por_kilo && Number(input.piezas_por_kilo) > 0
    ? roundQtyStr(input.piezas_por_kilo)
    : null;

  const stockInicial = !previo && input.stock_inicial !== undefined && input.stock_inicial !== ''
    ? roundQtyStr(input.stock_inicial)
    : '0.000';
  const movInicialId = uuidv4();

  const prodRecord = {
    id,
    codigo_barras: (input.codigo_barras || '').trim() || null,
    nombre: (input.nombre || '').trim(),
    categoria: (input.categoria || 'General').trim() || 'General',
    tipo_venta: tipoVenta,
    precio_pieza: precioPieza,
    precio_kilo: precioKilo,
    unidad_inventario: unidadInventario,
    piezas_por_kilo: piezasPorKilo,
    costo_actual: input.costo_actual ? roundMoneyStr(input.costo_actual) : '0.00',
    stock_actual: previo ? previo.stock_actual : stockInicial,
    stock_minimo: input.stock_minimo ? roundQtyStr(input.stock_minimo) : '0.000',
    activo: input.activo !== undefined ? (input.activo ? 1 : 0) : 1,
    created_at: previo ? previo.created_at : ahora,
    updated_at: ahora
  };

  await putRecord('productos', prodRecord);

  // Actualizar bitácora local de historial_precios si cambió algún precio
  const actualizarHistorialLocal = async (tipoPrecio, nuevoPrecio, precioAnterior) => {
    if (nuevoPrecio === precioAnterior) return;
    const existentes = await getAllByIndex('historial_precios', 'producto_id', id);
    for (const h of existentes) {
      if (h.tipo_precio === tipoPrecio && !h.vigente_hasta) {
        await putRecord('historial_precios', { ...h, vigente_hasta: ahora });
      }
    }
    if (nuevoPrecio !== null) {
      await putRecord('historial_precios', {
        key: `l-${uuidv4()}`,
        producto_id: id,
        tipo_precio: tipoPrecio,
        precio: nuevoPrecio,
        vigente_desde: ahora,
        vigente_hasta: null
      });
    }
  };

  await actualizarHistorialLocal('pieza', precioPieza, previo ? previo.precio_pieza : null);
  await actualizarHistorialLocal('kilo', precioKilo, previo ? previo.precio_kilo : null);

  await enqueueSyncOp('producto_upsert', {
    ...prodRecord,
    stock_inicial: !previo ? stockInicial : undefined,
    movimiento_inicial_id: !previo ? movInicialId : undefined,
    fecha_vigencia: ahora,
    dispositivo_origen: deviceId
  });

  return prodRecord;
}

export async function applyInventarioDeltaOffline({ producto_id, tipo = 'entrada', cantidad_delta, motivo = '' }) {
  const prod = await getById('productos', producto_id);
  if (!prod) throw new Error('Producto no encontrado en almacenamiento local.');

  const deviceId = await getDeviceId();
  const movId = uuidv4();
  const deltaNum = roundQtyNum(cantidad_delta);
  const nuevoStock = roundQtyStr(roundQtyNum(prod.stock_actual) + deltaNum);
  const ahora = toSqlDatetime();

  const actualizado = {
    ...prod,
    stock_actual: nuevoStock,
    updated_at: ahora
  };
  await putRecord('productos', actualizado);

  await enqueueSyncOp('inventario_movimiento', {
    id: movId,
    producto_id,
    tipo,
    cantidad_delta: roundQtyStr(deltaNum),
    motivo,
    dispositivo_origen: deviceId,
    fecha: ahora
  });

  return actualizado;
}

export async function saveClienteOffline(input) {
  const id = input.id || uuidv4();
  const previo = await getById('clientes', id);
  const ahora = toSqlDatetime();

  const record = {
    id,
    nombre: (input.nombre || '').trim(),
    referencia: (input.referencia || '').trim() || null,
    telefono: (input.telefono || '').trim() || null,
    limite_credito: input.limite_credito !== '' && input.limite_credito !== null && input.limite_credito !== undefined
      ? roundMoneyStr(input.limite_credito)
      : null,
    saldo_pendiente: previo ? previo.saldo_pendiente : '0.00',
    activo: input.activo !== undefined ? (input.activo ? 1 : 0) : 1,
    created_at: previo ? previo.created_at : ahora,
    updated_at: ahora
  };

  await putRecord('clientes', record);
  await enqueueSyncOp('cliente_upsert', record);

  // Si es alta nueva y se capturó un adeudo previo al sistema, registrarlo como cargo idempotente
  const saldoInicialNum = !previo && input.saldo_inicial !== undefined && input.saldo_inicial !== ''
    ? roundMoneyNum(input.saldo_inicial)
    : 0;

  if (saldoInicialNum > 0) {
    await registerCargoFiadoOffline({
      cliente_id: id,
      monto: saldoInicialNum,
      concepto: (input.saldo_nota || '').trim() || 'Adeudo anterior al sistema',
      fecha: ahora
    });
    return (await getById('clientes', id)) || record;
  }

  return record;
}

export async function registerCargoFiadoOffline({ cliente_id, monto, concepto = '', fecha = null }) {
  const cliente = await getById('clientes', cliente_id);
  if (!cliente) throw new Error('Cliente no encontrado.');

  const montoNum = roundMoneyNum(monto);
  if (montoNum <= 0) throw new Error('El monto del adeudo previo debe ser mayor a $0.00');

  const deviceId = await getDeviceId();
  const id = uuidv4();
  const fechaCargo = fecha || toSqlDatetime();
  const montoStr = roundMoneyStr(montoNum);

  const cargoRecord = {
    id,
    cliente_id,
    monto: montoStr,
    saldo_pendiente: montoStr,
    concepto: (concepto || '').trim() || 'Adeudo anterior al sistema',
    fecha: fechaCargo,
    dispositivo_origen: deviceId,
    created_at: fechaCargo,
    updated_at: fechaCargo
  };

  await putRecord('cargos_fiado', cargoRecord);

  const nuevoSaldoCliente = roundMoneyStr(roundMoneyNum(cliente.saldo_pendiente) + montoNum);
  await putRecord('clientes', {
    ...cliente,
    saldo_pendiente: nuevoSaldoCliente,
    updated_at: fechaCargo
  });

  await enqueueSyncOp('cargo_fiado_registrar', cargoRecord);
  return cargoRecord;
}

export async function registerAbonoOffline({ cliente_id, venta_id = null, monto, notas = '', fecha = null }) {
  const cliente = await getById('clientes', cliente_id);
  if (!cliente) throw new Error('Cliente no encontrado.');

  const montoNum = roundMoneyNum(monto);
  if (montoNum <= 0) throw new Error('El monto del abono debe ser mayor a $0.00');

  const deviceId = await getDeviceId();
  const id = uuidv4();
  const fechaAbono = fecha || toSqlDatetime();

  const abonoRecord = {
    id,
    cliente_id,
    venta_id: venta_id || null,
    monto: roundMoneyStr(montoNum),
    notas: notas.trim() || null,
    fecha: fechaAbono,
    dispositivo_origen: deviceId,
    created_at: fechaAbono
  };

  await putRecord('abonos_fiado', abonoRecord);

  const nuevoSaldoCliente = roundMoneyStr(roundMoneyNum(cliente.saldo_pendiente) - montoNum);
  await putRecord('clientes', {
    ...cliente,
    saldo_pendiente: nuevoSaldoCliente,
    updated_at: fechaAbono
  });

  // Actualizar adeudos previos y ventas pendientes localmente en orden FIFO cronológico
  const ventasCliente = (await getAllByIndex('ventas', 'cliente_id', cliente_id))
    .filter((v) => v.estado === 'pendiente_pago' && roundMoneyNum(v.saldo_pendiente) > 0);

  let deudasOrdenadas = [];
  if (venta_id) {
    deudasOrdenadas = ventasCliente
      .filter((v) => v.id === venta_id)
      .map((v) => ({ origen: 'venta', fechaOrden: v.fecha_venta, record: v }));
  } else {
    const cargosCliente = (await getAllByIndex('cargos_fiado', 'cliente_id', cliente_id))
      .filter((cf) => roundMoneyNum(cf.saldo_pendiente) > 0);

    deudasOrdenadas = [
      ...cargosCliente.map((cf) => ({ origen: 'cargo', fechaOrden: cf.fecha, record: cf })),
      ...ventasCliente.map((v) => ({ origen: 'venta', fechaOrden: v.fecha_venta, record: v }))
    ].sort((a, b) => {
      const cmp = String(a.fechaOrden).localeCompare(String(b.fechaOrden));
      if (cmp !== 0) return cmp;
      if (a.origen !== b.origen) return a.origen === 'cargo' ? -1 : 1;
      return String(a.record.created_at || '').localeCompare(String(b.record.created_at || ''));
    });
  }

  let restante = montoNum;
  for (const itemDeuda of deudasOrdenadas) {
    if (restante <= 0) break;
    const rec = itemDeuda.record;
    const saldoActual = roundMoneyNum(rec.saldo_pendiente);
    const aplicar = Math.min(restante, saldoActual);
    const nuevoSaldo = roundMoneyNum(saldoActual - aplicar);

    if (itemDeuda.origen === 'cargo') {
      await putRecord('cargos_fiado', {
        ...rec,
        saldo_pendiente: roundMoneyStr(nuevoSaldo),
        updated_at: fechaAbono
      });
    } else {
      await putRecord('ventas', {
        ...rec,
        monto_pagado: roundMoneyStr(roundMoneyNum(rec.monto_pagado) + aplicar),
        saldo_pendiente: roundMoneyStr(nuevoSaldo),
        estado: nuevoSaldo <= 0 ? 'completada' : 'pendiente_pago',
        updated_at: fechaAbono
      });
    }
    restante = roundMoneyNum(restante - aplicar);
  }

  await enqueueSyncOp('abono_registrar', abonoRecord);
  return abonoRecord;
}

export async function registerVentaOffline(input) {
  const deviceId = await getDeviceId();
  const id = input.id || uuidv4();
  const fechaVenta = input.fecha_venta || toSqlDatetime();
  const folio = input.folio || `V-${fechaVenta.replace(/[-: ]/g, '').slice(0, 14)}-${id.slice(0, 4).toUpperCase()}`;
  const tipoPago = input.tipo_pago === 'fiado' ? 'fiado' : 'efectivo';
  const clienteId = tipoPago === 'fiado' ? input.cliente_id : null;

  if (tipoPago === 'fiado' && !clienteId) {
    throw new Error('Selecciona a la persona para registrar la venta fiada.');
  }

  let totalCentavos = 0;
  const detalles = [];

  for (const item of input.detalles || []) {
    const prod = await getById('productos', item.producto_id);
    if (!prod) throw new Error('Uno de los productos del carrito ya no existe.');

    const modalidad = item.modalidad_venta || (prod.tipo_venta === 'peso' ? 'peso' : 'pieza');
    const cantidad = roundQtyStr(item.cantidad);
    const precioUnitario = item.precio_unitario !== undefined && item.precio_unitario !== null && item.precio_unitario !== ''
      ? roundMoneyStr(item.precio_unitario)
      : await resolveProductPriceAtDate(prod.id, modalidad, fechaVenta);

    let subtotalNum = roundMoneyNum(Number(precioUnitario) * Number(cantidad));
    if (item.subtotal !== undefined && item.subtotal !== null && item.subtotal !== '') {
      const propuesto = roundMoneyNum(item.subtotal);
      if (Math.abs(propuesto - subtotalNum) <= 0.05) {
        subtotalNum = propuesto;
      }
    }

    const stockDelta = calculateStockDelta(modalidad, cantidad, prod.unidad_inventario, prod.piezas_por_kilo);
    const stockDescontado = roundQtyStr(Math.abs(Number(stockDelta)));

    // Descontar stock localmente
    await putRecord('productos', {
      ...prod,
      stock_actual: roundQtyStr(roundQtyNum(prod.stock_actual) + Number(stockDelta)),
      updated_at: fechaVenta
    });

    totalCentavos += Math.round(subtotalNum * 100);
    detalles.push({
      venta_id: id,
      producto_id: prod.id,
      nombre_producto: item.nombre_producto || prod.nombre,
      modalidad_venta: modalidad,
      precio_unitario: precioUnitario,
      cantidad,
      subtotal: roundMoneyStr(subtotalNum),
      stock_descontado: stockDescontado
    });
  }

  const totalNum = totalCentavos / 100;
  let efectivoRecibidoNum = totalNum;
  let cambioNum = 0;
  let montoPagadoNum = totalNum;
  let saldoPendienteNum = 0;
  let estado = 'completada';

  if (tipoPago === 'efectivo') {
    efectivoRecibidoNum = input.efectivo_recibido !== undefined && input.efectivo_recibido !== ''
      ? roundMoneyNum(input.efectivo_recibido)
      : totalNum;
    if (efectivoRecibidoNum + 0.001 < totalNum) {
      throw new Error('El efectivo recibido es menor al total a cobrar.');
    }
    cambioNum = roundMoneyNum(efectivoRecibidoNum - totalNum);
  } else {
    const pagoInicial = input.pago_inicial !== undefined && input.pago_inicial !== ''
      ? roundMoneyNum(input.pago_inicial)
      : 0;
    if (pagoInicial < 0 || pagoInicial > totalNum) {
      throw new Error('El pago inicial debe estar entre $0.00 y el total de la venta.');
    }
    efectivoRecibidoNum = pagoInicial;
    cambioNum = 0;
    montoPagadoNum = pagoInicial;
    saldoPendienteNum = roundMoneyNum(totalNum - pagoInicial);
    estado = saldoPendienteNum > 0 ? 'pendiente_pago' : 'completada';

    const cliente = await getById('clientes', clienteId);
    if (cliente && saldoPendienteNum > 0) {
      await putRecord('clientes', {
        ...cliente,
        saldo_pendiente: roundMoneyStr(roundMoneyNum(cliente.saldo_pendiente) + saldoPendienteNum),
        updated_at: fechaVenta
      });
    }
  }

  const clienteObj = clienteId ? await getById('clientes', clienteId) : null;
  const ventaRecord = {
    id,
    folio,
    cliente_id: clienteId,
    cliente_nombre: clienteObj ? clienteObj.nombre : null,
    fecha_venta: fechaVenta,
    total: roundMoneyStr(totalNum),
    tipo_pago: tipoPago,
    efectivo_recibido: roundMoneyStr(efectivoRecibidoNum),
    cambio_entregado: roundMoneyStr(cambioNum),
    monto_pagado: roundMoneyStr(montoPagadoNum),
    saldo_pendiente: roundMoneyStr(saldoPendienteNum),
    estado,
    notas: (input.notas || '').trim() || null,
    dispositivo_origen: deviceId,
    detalles,
    created_at: fechaVenta,
    updated_at: fechaVenta
  };

  await putRecord('ventas', ventaRecord);

  await enqueueSyncOp('venta_registrar', {
    id,
    folio,
    cliente_id: clienteId,
    fecha_venta: fechaVenta,
    tipo_pago: tipoPago,
    efectivo_recibido: ventaRecord.efectivo_recibido,
    pago_inicial: tipoPago === 'fiado' ? ventaRecord.monto_pagado : undefined,
    notas: ventaRecord.notas,
    dispositivo_origen: deviceId,
    detalles
  });

  return ventaRecord;
}

export async function cancelVentaOffline(ventaId, motivo = 'Cancelación de venta') {
  const venta = await getById('ventas', ventaId);
  if (!venta || venta.estado === 'cancelada') return venta;

  const deviceId = await getDeviceId();
  const ahora = toSqlDatetime();

  for (const det of venta.detalles || []) {
    const prod = await getById('productos', det.producto_id);
    if (prod && Number(det.stock_descontado) > 0) {
      await putRecord('productos', {
        ...prod,
        stock_actual: roundQtyStr(roundQtyNum(prod.stock_actual) + roundQtyNum(det.stock_descontado)),
        updated_at: ahora
      });
    }
  }

  if (venta.tipo_pago === 'fiado' && venta.cliente_id && roundMoneyNum(venta.saldo_pendiente) > 0) {
    const cliente = await getById('clientes', venta.cliente_id);
    if (cliente) {
      await putRecord('clientes', {
        ...cliente,
        saldo_pendiente: roundMoneyStr(roundMoneyNum(cliente.saldo_pendiente) - roundMoneyNum(venta.saldo_pendiente)),
        updated_at: ahora
      });
    }
  }

  const cancelada = {
    ...venta,
    estado: 'cancelada',
    saldo_pendiente: '0.00',
    updated_at: ahora
  };
  await putRecord('ventas', cancelada);

  await enqueueSyncOp('venta_cancelar', {
    id: ventaId,
    motivo,
    dispositivo_origen: deviceId
  });

  return cancelada;
}

/**
 * Hidrata IndexedDB con la respuesta consolidada del servidor (pull).
 */
export async function applyServerPull(data) {
  const db = await openDB();
  const sc = data.server_counts || null;
  const serverIsEmpty =
    sc &&
    sc.productos === 0 &&
    sc.clientes === 0 &&
    sc.ventas === 0 &&
    sc.abonos === 0 &&
    (sc.cargos ?? 0) === 0;

  if (serverIsEmpty) {
    const localProdCount = await countStore('productos');
    const localVentasCount = await countStore('ventas');
    const localClientesCount = await countStore('clientes');
    const hadSyncedData = localProdCount > 0 || localVentasCount > 0 || localClientesCount > 0;

    const cargosDb = await openCargosDB();
    const txResetCargos = cargosDb.transaction('cargos_fiado', 'readwrite');
    txResetCargos.objectStore('cargos_fiado').clear();
    await txDone(txResetCargos);

    const txReset = db.transaction(
      ['productos', 'historial_precios', 'clientes', 'ventas', 'abonos_fiado', 'ventas_abiertas', 'meta'],
      'readwrite'
    );
    txReset.objectStore('productos').clear();
    txReset.objectStore('historial_precios').clear();
    txReset.objectStore('clientes').clear();
    txReset.objectStore('ventas').clear();
    txReset.objectStore('abonos_fiado').clear();

    if (hadSyncedData) {
      txReset.objectStore('ventas_abiertas').clear();
      txReset.objectStore('ventas_abiertas').put({
        id: uuidv4(),
        orden: 1,
        nombre: 'Venta 1',
        fecha_venta: null,
        tipo_pago: 'efectivo',
        cliente_id: '',
        efectivo_recibido: '',
        pago_inicial: '',
        notas: '',
        items: [],
        updated_at: toSqlDatetime()
      });
    }

    if (data.server_time) {
      txReset.objectStore('meta').put({ clave: 'last_sync_since', valor: data.server_time });
    }
    if (data.sync_token) {
      txReset.objectStore('meta').put({ clave: 'last_sync_token', valor: data.sync_token });
    }
    await txDone(txReset);
    return { changed: hadSyncedData };
  }

  const pulledHist = data.historial_precios || [];
  const pulledProdIds = new Set(pulledHist.map((h) => h.producto_id));

  if (pulledProdIds.size > 0 && !data.is_full_sync) {
    const actuales = await getAll('historial_precios');
    const txClean = db.transaction('historial_precios', 'readwrite');
    const cleanStore = txClean.objectStore('historial_precios');
    for (const item of actuales) {
      if (String(item.key).startsWith('l-') && pulledProdIds.has(item.producto_id)) {
        cleanStore.delete(item.key);
      }
    }
    await txDone(txClean);
  }

  const pulledProds = data.productos || [];
  const pulledClientes = data.clientes || [];
  const pulledVentas = data.ventas || [];
  const pulledAbonos = data.abonos_fiado || [];
  const pulledCargos = data.cargos_fiado || [];
  const hasAnyDelta =
    Boolean(data.is_full_sync) ||
    pulledProds.length > 0 ||
    pulledHist.length > 0 ||
    pulledClientes.length > 0 ||
    pulledVentas.length > 0 ||
    pulledAbonos.length > 0 ||
    pulledCargos.length > 0;

  if (!hasAnyDelta) {
    const txMeta = db.transaction('meta', 'readwrite');
    if (data.server_time) {
      txMeta.objectStore('meta').put({ clave: 'last_sync_since', valor: data.server_time });
    }
    if (data.sync_token) {
      txMeta.objectStore('meta').put({ clave: 'last_sync_token', valor: data.sync_token });
    }
    await txDone(txMeta);
    return { changed: false };
  }

  if (data.is_full_sync || pulledCargos.length > 0) {
    const cargosDb = await openCargosDB();
    const txCargos = cargosDb.transaction('cargos_fiado', 'readwrite');
    if (data.is_full_sync) {
      txCargos.objectStore('cargos_fiado').clear();
    }
    for (const cf of pulledCargos) {
      txCargos.objectStore('cargos_fiado').put(cf);
    }
    await txDone(txCargos);
  }

  const tx = db.transaction(
    ['productos', 'historial_precios', 'clientes', 'ventas', 'abonos_fiado', 'meta'],
    'readwrite'
  );

  if (data.is_full_sync) {
    tx.objectStore('productos').clear();
    tx.objectStore('historial_precios').clear();
    tx.objectStore('clientes').clear();
    tx.objectStore('ventas').clear();
    tx.objectStore('abonos_fiado').clear();
  }

  for (const p of pulledProds) {
    tx.objectStore('productos').put(p);
  }
  for (const h of pulledHist) {
    tx.objectStore('historial_precios').put({
      ...h,
      key: `s-${h.id}`
    });
  }
  for (const c of pulledClientes) {
    tx.objectStore('clientes').put(c);
  }
  for (const v of pulledVentas) {
    tx.objectStore('ventas').put(v);
  }
  for (const a of pulledAbonos) {
    tx.objectStore('abonos_fiado').put(a);
  }
  if (data.server_time) {
    tx.objectStore('meta').put({ clave: 'last_sync_since', valor: data.server_time });
  }
  if (data.sync_token) {
    tx.objectStore('meta').put({ clave: 'last_sync_token', valor: data.sync_token });
  }

  await txDone(tx);
  return { changed: true };
}

export async function getLocalDiagnostics() {
  const [productos, clientes, ventas, ventasAbiertas, pendientes, lastSync, deviceId] = await Promise.all([
    countStore('productos'),
    countStore('clientes'),
    countStore('ventas'),
    countStore('ventas_abiertas'),
    countStore('sync_queue'),
    getMeta('last_sync_since', null),
    getDeviceId()
  ]);

  return {
    productos,
    clientes,
    ventas,
    ventasAbiertas,
    pendientes,
    lastSync,
    deviceId
  };
}
