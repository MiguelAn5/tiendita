/**
 * Utilidades de Tiendita: UUID, exactitud decimal (centavos/gramos), fechas locales
 * y notificaciones accesibles en Top Layer (Popover API manual + ariaNotify / live region).
 */

export function uuidv4() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function roundMoneyNum(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function roundMoneyStr(val) {
  return roundMoneyNum(val).toFixed(2);
}

export function roundQtyNum(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

export function roundQtyStr(val) {
  return roundQtyNum(val).toFixed(3);
}

const currencyFmt = new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency: 'MXN',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

export function formatMoney(val) {
  return currencyFmt.format(roundMoneyNum(val));
}

export function formatQty(val, unidad = 'pieza') {
  const n = roundQtyNum(val);
  if (unidad === 'pieza') {
    return Number.isInteger(n) ? `${n} pza` : `${n.toFixed(2)} pza`;
  }
  return `${n.toFixed(3)} kg`;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toSqlDatetime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function todayIsoDate() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function sqlToDatetimeLocalInput(sqlDt) {
  if (!sqlDt) return toSqlDatetime().slice(0, 16).replace(' ', 'T');
  return String(sqlDt).trim().slice(0, 16).replace(' ', 'T');
}

export function datetimeLocalInputToSql(inputVal) {
  if (!inputVal) return toSqlDatetime();
  const clean = String(inputVal).trim().replace('T', ' ');
  return clean.length === 16 ? `${clean}:00` : clean;
}

export function calculateStockDelta(modalidadVenta, cantidad, unidadInventario, piezasPorKilo) {
  const cant = roundQtyNum(cantidad);
  const ppk = Number(piezasPorKilo) || 0;

  if (modalidadVenta === unidadInventario || (modalidadVenta === 'peso' && unidadInventario === 'kg')) {
    return roundQtyStr(-cant);
  }
  if (unidadInventario === 'pieza' && modalidadVenta === 'peso') {
    if (ppk <= 0) return '0.000';
    return roundQtyStr(-(cant * ppk));
  }
  if (unidadInventario === 'kg' && modalidadVenta === 'pieza') {
    if (ppk <= 0) return '0.000';
    return roundQtyStr(-(cant / ppk));
  }
  return roundQtyStr(-cant);
}

/**
 * Anuncia un mensaje de estado a tecnologías de asistencia usando ariaNotify()
 * o la región aria-live preexistente en el documento.
 */
export function announcePolite(message) {
  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
    return;
  }
  const region = document.getElementById('sr-announcer');
  if (region) {
    region.replaceChildren(String(message));
  }
}

const pendingModalToasts = [];

export function flushQueuedToasts() {
  if (document.querySelector('dialog:modal')) return;
  while (pendingModalToasts.length > 0) {
    const next = pendingModalToasts.shift();
    showToast(next.message, next.type);
  }
}

/**
 * Notificación Toast accesible usando Popover API (popover="manual") en Top Layer.
 * Pausa el cierre automático mientras tenga foco de teclado y suprime toasts detrás de un <dialog> modal abierto.
 */
export function showToast(message, type = 'info') {
  if (document.querySelector('dialog:modal')) {
    pendingModalToasts.push({ message, type });
    return;
  }

  const region = document.getElementById('toast-region');
  if (!region) return;

  const priorFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const toastId = `toast-${uuidv4().slice(0, 8)}`;

  const toast = document.createElement('div');
  toast.id = toastId;
  toast.className = `toast toast-${type}`;
  toast.setAttribute('popover', 'manual');

  const msgSpan = document.createElement('span');
  msgSpan.className = 'toast-text';
  msgSpan.textContent = message;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.setAttribute('popovertarget', toastId);
  closeBtn.setAttribute('popovertargetaction', 'hide');
  closeBtn.setAttribute('aria-label', 'Cerrar notificación');
  closeBtn.textContent = '×';

  toast.append(msgSpan, closeBtn);
  region.appendChild(toast);

  if (typeof toast.showPopover === 'function') {
    toast.showPopover();
  } else {
    toast.classList.add('is-fallback-open');
  }

  announcePolite(message);

  let timerId = null;
  let removed = false;

  const dismissToast = (manual = false) => {
    if (removed) return;
    if (!manual && toast.contains(document.activeElement)) {
      scheduleDismiss();
      return;
    }
    removed = true;
    clearTimeout(timerId);

    const hadFocus = toast.contains(document.activeElement);
    if (typeof toast.hidePopover === 'function' && toast.matches(':popover-open')) {
      toast.hidePopover();
    }
    toast.remove();

    if (manual && hadFocus) {
      const nextToastBtn = region.querySelector('.toast-close');
      if (nextToastBtn instanceof HTMLElement) {
        nextToastBtn.focus();
      } else if (priorFocus && priorFocus.isConnected) {
        priorFocus.focus();
      }
    }
  };

  const scheduleDismiss = () => {
    clearTimeout(timerId);
    timerId = setTimeout(() => dismissToast(false), 3800);
  };

  closeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    dismissToast(true);
  });

  toast.addEventListener('toggle', (e) => {
    if (e.newState === 'closed' && !removed) {
      dismissToast(true);
    }
  });

  toast.addEventListener('focusin', () => clearTimeout(timerId));
  toast.addEventListener('focusout', () => {
    if (!toast.contains(document.activeElement)) {
      scheduleDismiss();
    }
  });

  scheduleDismiss();
}
