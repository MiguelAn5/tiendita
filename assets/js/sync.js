/**
 * Motor de sincronización bidireccional (Push sync_queue -> Pull incremental desde ./api/sync.php).
 */

import {
  getPendingSyncOps,
  deleteRecord,
  putRecord,
  getMeta,
  setMeta,
  applyServerPull,
  countStore
} from './db.js';

let isSyncing = false;
let lastSyncCheckMs = 0;
const statusListeners = new Set();
const dataListeners = new Set();

let currentStatus = {
  state: navigator.onLine ? 'online' : 'offline',
  pendingCount: 0,
  lastSync: null,
  message: navigator.onLine ? 'En línea' : 'Sin conexión · Modo Offline'
};

function emitStatus(patch) {
  currentStatus = { ...currentStatus, ...patch };
  for (const cb of statusListeners) {
    try {
      cb(currentStatus);
    } catch (_) {
      // Ignorar errores en listeners de UI
    }
  }
}

function emitDataUpdated() {
  for (const cb of dataListeners) {
    try {
      cb();
    } catch (_) {
      // Ignorar errores en listeners de UI
    }
  }
}

export function onSyncStatusChange(callback) {
  statusListeners.add(callback);
  callback(currentStatus);
  return () => statusListeners.delete(callback);
}

export function onSyncDataUpdated(callback) {
  dataListeners.add(callback);
  return () => dataListeners.delete(callback);
}

export async function refreshPendingBadge() {
  const pendingCount = await countStore('sync_queue');
  const lastSync = await getMeta('last_sync_since', null);

  if (!navigator.onLine) {
    emitStatus({
      state: 'offline',
      pendingCount,
      lastSync,
      message: pendingCount > 0
        ? `Offline · ${pendingCount} pendiente${pendingCount === 1 ? '' : 's'}`
        : 'Sin conexión · Modo Offline'
    });
    return currentStatus;
  }

  if (pendingCount > 0 && !isSyncing) {
    emitStatus({
      state: 'pending',
      pendingCount,
      lastSync,
      message: `${pendingCount} cambio${pendingCount === 1 ? '' : 's'} por sincronizar`
    });
  } else if (!isSyncing) {
    emitStatus({
      state: 'online',
      pendingCount: 0,
      lastSync,
      message: 'En línea · Sincronizado'
    });
  }
  return currentStatus;
}

export async function syncNow({ forceFull = false, forceCheck = false, minIdleIntervalMs = 0 } = {}) {
  if (isSyncing) return { ok: false, skipped: true };

  const pendingOps = await getPendingSyncOps();
  if (!navigator.onLine) {
    await refreshPendingBadge();
    return { ok: false, offline: true };
  }

  // En modo híbrido, evitar ráfagas repetidas al cambiar rápido de ventana si no hay cola pendiente
  if (
    pendingOps.length === 0 &&
    !forceFull &&
    !forceCheck &&
    minIdleIntervalMs > 0 &&
    Date.now() - lastSyncCheckMs < minIdleIntervalMs
  ) {
    return { ok: true, skipped: true, unchanged: true };
  }

  isSyncing = true;
  if (pendingOps.length > 0 || forceFull || forceCheck) {
    emitStatus({
      state: 'syncing',
      pendingCount: pendingOps.length,
      message: pendingOps.length > 0
        ? `Sincronizando ${pendingOps.length} cambio${pendingOps.length === 1 ? '' : 's'}...`
        : 'Verificando servidor...'
    });
  }

  try {
    const since = forceFull ? '' : (await getMeta('last_sync_since', '')) || '';
    const syncToken = (forceFull || forceCheck) ? '' : (await getMeta('last_sync_token', '')) || '';
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(12000)
      : undefined;

    const response = await fetch('./api/sync.php', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json'
      },
      signal,
      body: JSON.stringify({
        since,
        sync_token: syncToken,
        force_check: Boolean(forceCheck),
        operaciones: pendingOps.map((op) => ({
          op_id: op.op_id,
          tipo: op.tipo,
          payload: op.payload
        }))
      })
    });

    if (response.status === 401) {
      isSyncing = false;
      window.dispatchEvent(new CustomEvent('tiendita:auth-required'));
      return { ok: false, authRequired: true };
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();
    if (!data || !data.ok) {
      throw new Error(data?.error || 'Respuesta inválida del servidor');
    }

    lastSyncCheckMs = Date.now();

    // Respuesta rápida híbrida (0 consultas SQL en TiDB): no hubo cambios desde nuestro sync_token
    if (data.unchanged === true && pendingOps.length === 0) {
      if (data.sync_token) {
        await setMeta('last_sync_token', data.sync_token);
      }
      isSyncing = false;
      emitStatus({
        state: 'online',
        pendingCount: 0,
        lastSync: currentStatus.lastSync || data.server_time,
        message: 'En línea · Sincronizado'
      });
      return { ok: true, unchanged: true, data };
    }

    let failedOps = 0;
    for (const res of data.push_results || []) {
      if (res.ok) {
        await deleteRecord('sync_queue', res.op_id);
      } else {
        failedOps++;
        const original = pendingOps.find((o) => o.op_id === res.op_id);
        if (original) {
          await putRecord('sync_queue', {
            ...original,
            intentos: (original.intentos || 0) + 1,
            ultimo_error: res.error || 'Error al sincronizar operación'
          });
        }
      }
    }

    const remainingPending = await countStore('sync_queue');
    let pullChanged = false;
    if (remainingPending === 0) {
      const pullRes = await applyServerPull(data);
      pullChanged = Boolean(pullRes?.changed);
    }

    isSyncing = false;

    if (failedOps > 0) {
      emitStatus({
        state: 'error',
        pendingCount: remainingPending,
        lastSync: data.server_time || currentStatus.lastSync,
        message: `Atención: ${failedOps} operación con error`
      });
    } else {
      emitStatus({
        state: 'online',
        pendingCount: 0,
        lastSync: data.server_time,
        message: 'En línea · Sincronizado'
      });
    }

    if (pullChanged || pendingOps.length > 0) {
      emitDataUpdated();
    }
    return { ok: true, unchanged: !pullChanged && pendingOps.length === 0, data };
  } catch (err) {
    isSyncing = false;
    const remainingPending = await countStore('sync_queue');
    const isTimeout = err instanceof DOMException && err.name === 'TimeoutError';
    const isOfflineLike = !navigator.onLine || err instanceof TypeError || isTimeout;

    emitStatus({
      state: isOfflineLike ? 'offline' : 'error',
      pendingCount: remainingPending,
      message: isOfflineLike
        ? (remainingPending > 0 ? `Offline · ${remainingPending} pendiente(s)` : 'Sin conexión · Modo Offline')
        : `Sin conexión al servidor (${remainingPending} pend.)`
    });
    return {
      ok: false,
      error: isTimeout ? 'Tiempo de espera agotado al conectar con el servidor' : err.message
    };
  }
}

export function initSyncLifecycle() {
  const isLocked = () => {
    const lockEl = document.getElementById('auth-lock-screen');
    return Boolean(lockEl && !lockEl.hidden);
  };

  window.addEventListener('online', () => {
    if (!isLocked()) syncNow();
  });

  window.addEventListener('offline', () => {
    if (!isLocked()) refreshPendingBadge();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine && !isLocked()) {
      syncNow({ minIdleIntervalMs: 20000 });
    }
  });

  // Respaldo híbrido espaciado (cada 4 minutos): verifica el marcador ligero en < 1 ms con 0 consultas a TiDB
  setInterval(() => {
    if (navigator.onLine && document.visibilityState === 'visible' && !isLocked()) {
      syncNow({ minIdleIntervalMs: 60000 });
    }
  }, 240000);

  refreshPendingBadge();
}
