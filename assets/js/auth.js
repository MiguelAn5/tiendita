/**
 * Control de Acceso por Clave (PIN) de Tiendita con límite estricto de 3 intentos.
 * - Online: valida contra ./api/auth.php (sesión PHP HttpOnly + registro de intentos en MySQL).
 * - Offline: respalda la validación con digest SHA-256 salado (sin exponer la clave en texto plano)
 *   y conserva el mismo límite de 3 intentos y bloqueo temporal en almacenamiento local.
 */

const OFFLINE_PIN_SHA256 = '3ca0123ccebae53568de250aeecdbaf209c1c9e2dc567beb09c9e8b43ba9159b';
const MAX_ATTEMPTS = 3;
const LOCKOUT_SECONDS = 900; // 15 minutos

const LS_UNLOCKED_KEY = 'tiendita_offline_unlocked';
const LS_OFFLINE_ATTEMPTS_KEY = 'tiendita_offline_pin_attempts';
const LS_OFFLINE_LOCK_UNTIL_KEY = 'tiendita_offline_pin_lock_until';

let countdownInterval = null;
let unlockedCallback = async () => {};
let beforeLockCallback = () => {};
let isAuthenticated = false;

async function sha256Hex(text) {
  if (!crypto?.subtle) return '';
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatCountdown(totalSeconds) {
  const sec = Math.max(0, Math.ceil(totalSeconds));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function getLocalOfflineAttemptStatus() {
  const nowSec = Math.floor(Date.now() / 1000);
  let used = Number(localStorage.getItem(LS_OFFLINE_ATTEMPTS_KEY) || '0');
  let lockUntil = Number(localStorage.getItem(LS_OFFLINE_LOCK_UNTIL_KEY) || '0');

  if (lockUntil > 0 && lockUntil <= nowSec) {
    used = 0;
    lockUntil = 0;
    localStorage.removeItem(LS_OFFLINE_ATTEMPTS_KEY);
    localStorage.removeItem(LS_OFFLINE_LOCK_UNTIL_KEY);
  }

  if (lockUntil > nowSec) {
    return {
      locked: true,
      remaining_attempts: 0,
      lock_remaining_seconds: lockUntil - nowSec
    };
  }

  return {
    locked: false,
    remaining_attempts: Math.max(0, MAX_ATTEMPTS - used),
    lock_remaining_seconds: 0
  };
}

function recordLocalFailedAttempt() {
  const nowSec = Math.floor(Date.now() / 1000);
  const used = Number(localStorage.getItem(LS_OFFLINE_ATTEMPTS_KEY) || '0') + 1;
  localStorage.setItem(LS_OFFLINE_ATTEMPTS_KEY, String(used));

  if (used >= MAX_ATTEMPTS) {
    const until = nowSec + LOCKOUT_SECONDS;
    localStorage.setItem(LS_OFFLINE_LOCK_UNTIL_KEY, String(until));
    return {
      locked: true,
      remaining_attempts: 0,
      lock_remaining_seconds: LOCKOUT_SECONDS,
      error: 'Acceso bloqueado: superaste el límite de 3 intentos.'
    };
  }

  const rem = MAX_ATTEMPTS - used;
  return {
    locked: false,
    remaining_attempts: rem,
    lock_remaining_seconds: 0,
    error: `Clave incorrecta. ${rem === 1 ? 'Te queda 1 intento.' : `Te quedan ${rem} intentos.`}`
  };
}

function clearLocalAttempts() {
  localStorage.removeItem(LS_OFFLINE_ATTEMPTS_KEY);
  localStorage.removeItem(LS_OFFLINE_LOCK_UNTIL_KEY);
}

function setControlsDisabled(disabled) {
  const input = document.getElementById('input-access-pin');
  const submitBtn = document.getElementById('btn-submit-pin');
  const toggleBtn = document.getElementById('btn-toggle-pin');
  if (input instanceof HTMLInputElement) input.disabled = disabled;
  if (submitBtn instanceof HTMLButtonElement) submitBtn.disabled = disabled;
  if (toggleBtn instanceof HTMLButtonElement) toggleBtn.disabled = disabled;

  for (const keyBtn of document.querySelectorAll('[data-pin-key]')) {
    if (keyBtn instanceof HTMLButtonElement) keyBtn.disabled = disabled;
  }
}

function updateAttemptsUi({ remaining_attempts = MAX_ATTEMPTS, locked = false, lock_remaining_seconds = 0, error = '' }) {
  const badge = document.getElementById('auth-attempts-badge');
  const errEl = document.getElementById('auth-error-msg');

  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }

  if (locked) {
    setControlsDisabled(true);
    let left = Math.max(1, Number(lock_remaining_seconds) || LOCKOUT_SECONDS);

    const renderLockTick = () => {
      if (badge) {
        badge.className = 'badge badge-danger';
        badge.textContent = `Bloqueado (0 de ${MAX_ATTEMPTS} intentos)`;
      }
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = `Acceso bloqueado por superar los 3 intentos permitidos. Espera ${formatCountdown(left)} para volver a intentar.`;
      }
    };

    renderLockTick();
    countdownInterval = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(countdownInterval);
        countdownInterval = null;
        clearLocalAttempts();
        setControlsDisabled(false);
        updateAttemptsUi({ remaining_attempts: MAX_ATTEMPTS, locked: false });
        document.getElementById('input-access-pin')?.focus();
      } else {
        renderLockTick();
      }
    }, 1000);
    return;
  }

  setControlsDisabled(false);

  if (badge) {
    if (remaining_attempts === MAX_ATTEMPTS) {
      badge.className = 'badge badge-blue';
      badge.textContent = `${MAX_ATTEMPTS} intentos disponibles`;
    } else if (remaining_attempts === 2) {
      badge.className = 'badge badge-yellow';
      badge.textContent = '2 intentos restantes';
    } else {
      badge.className = 'badge badge-both';
      badge.textContent = 'Último intento disponible (1 de 3)';
    }
  }

  if (errEl) {
    if (error) {
      errEl.hidden = false;
      errEl.textContent = error;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }
  }
}

function showLockScreen() {
  isAuthenticated = false;
  beforeLockCallback();

  const shell = document.getElementById('app-shell-container');
  const lockScreen = document.getElementById('auth-lock-screen');
  const pinInput = document.getElementById('input-access-pin');

  if (shell) {
    shell.hidden = true;
    shell.setAttribute('inert', '');
  }
  if (lockScreen) {
    lockScreen.hidden = false;
  }
  if (pinInput instanceof HTMLInputElement) {
    pinInput.value = '';
    pinInput.type = 'password';
    const toggleBtn = document.getElementById('btn-toggle-pin');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', 'false');
      toggleBtn.textContent = 'Mostrar';
    }
    setTimeout(() => {
      if (!pinInput.disabled) pinInput.focus();
    }, 40);
  }
}

async function revealUnlockedApp() {
  isAuthenticated = true;
  localStorage.setItem(LS_UNLOCKED_KEY, '1');
  clearLocalAttempts();

  if (countdownInterval) {
    clearInterval(countdownInterval);
    countdownInterval = null;
  }

  const lockScreen = document.getElementById('auth-lock-screen');
  const shell = document.getElementById('app-shell-container');

  if (lockScreen) lockScreen.hidden = true;
  if (shell) {
    shell.hidden = false;
    shell.removeAttribute('inert');
  }

  await unlockedCallback();
  document.getElementById('view-title')?.focus();
}

export async function lockAppSession() {
  localStorage.removeItem(LS_UNLOCKED_KEY);
  try {
    if (navigator.onLine) {
      await fetch('./api/auth.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accion: 'logout' })
      });
    }
  } catch (_) {
    // Si no hay red, el bloqueo local se aplica igualmente
  }

  updateAttemptsUi({ remaining_attempts: MAX_ATTEMPTS, locked: false });
  showLockScreen();
}

async function verifyPinSubmission(pin) {
  const cleanPin = String(pin || '').trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    updateAttemptsUi({
      ...getLocalOfflineAttemptStatus(),
      error: 'Ingresa los 4 dígitos numéricos de la clave.'
    });
    return;
  }

  // Intentar validación autoritativa contra el servidor cuando haya red
  if (navigator.onLine) {
    try {
      const resp = await fetch('./api/auth.php', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accion: 'login', pin: cleanPin })
      });
      const data = await resp.json();

      if (resp.ok && data.authenticated) {
        await revealUnlockedApp();
        return;
      }

      const pinInput = document.getElementById('input-access-pin');
      if (pinInput instanceof HTMLInputElement) {
        pinInput.value = '';
      }

      updateAttemptsUi({
        remaining_attempts: data.remaining_attempts ?? 0,
        locked: Boolean(data.locked),
        lock_remaining_seconds: data.lock_remaining_seconds ?? 0,
        error: data.error || 'Clave incorrecta.'
      });
      if (!data.locked) {
        pinInput?.focus();
      }
      return;
    } catch (_) {
      // Si el servidor no responde (modo offline real), caer al verificador local SHA-256
    }
  }

  // Verificación Offline con el mismo límite de 3 intentos
  const localStatus = getLocalOfflineAttemptStatus();
  if (localStatus.locked) {
    updateAttemptsUi({
      ...localStatus,
      error: 'Acceso bloqueado: superaste el límite de 3 intentos.'
    });
    return;
  }

  const candidateHash = await sha256Hex(`tiendita-pin-v1:${cleanPin}`);
  if (candidateHash === OFFLINE_PIN_SHA256) {
    await revealUnlockedApp();
    return;
  }

  const pinInput = document.getElementById('input-access-pin');
  if (pinInput instanceof HTMLInputElement) {
    pinInput.value = '';
  }

  const failState = recordLocalFailedAttempt();
  updateAttemptsUi(failState);
  if (!failState.locked) {
    pinInput?.focus();
  }
}

export function isAppAuthenticated() {
  return isAuthenticated;
}

export async function initAuthGate({ onUnlocked, onBeforeLock }) {
  if (typeof onUnlocked === 'function') unlockedCallback = onUnlocked;
  if (typeof onBeforeLock === 'function') beforeLockCallback = onBeforeLock;

  const form = document.getElementById('form-pin-unlock');
  const pinInput = document.getElementById('input-access-pin');
  const toggleBtn = document.getElementById('btn-toggle-pin');

  // Restringir entrada a dígitos numéricos
  pinInput?.addEventListener('input', () => {
    const clean = pinInput.value.replace(/\D+/g, '').slice(0, 4);
    if (pinInput.value !== clean) {
      pinInput.value = clean;
    }
  });

  toggleBtn?.addEventListener('click', () => {
    if (!(pinInput instanceof HTMLInputElement)) return;
    const showing = pinInput.type === 'text';
    pinInput.type = showing ? 'password' : 'text';
    toggleBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    toggleBtn.textContent = showing ? 'Mostrar' : 'Ocultar';
    pinInput.focus();
  });

  // Teclado numérico táctil en pantalla
  for (const keyBtn of document.querySelectorAll('[data-pin-key]')) {
    keyBtn.addEventListener('click', () => {
      if (!(pinInput instanceof HTMLInputElement) || pinInput.disabled) return;
      const key = keyBtn.dataset.pinKey;
      if (key === 'clear') {
        pinInput.value = '';
      } else if (key === 'back') {
        pinInput.value = pinInput.value.slice(0, -1);
      } else if (/^\d$/.test(key) && pinInput.value.length < 4) {
        pinInput.value += key;
      }
      pinInput.focus();
    });
  }

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById('btn-submit-pin');
    if (submitBtn instanceof HTMLButtonElement) submitBtn.disabled = true;
    try {
      await verifyPinSubmission(pinInput?.value || '');
    } finally {
      const lockScreen = document.getElementById('auth-lock-screen');
      if (lockScreen && !lockScreen.hidden && pinInput && !pinInput.disabled && submitBtn) {
        submitBtn.disabled = false;
      }
    }
  });

  document.getElementById('btn-lock-app')?.addEventListener('click', () => {
    lockAppSession();
  });

  window.addEventListener('tiendita:auth-required', () => {
    localStorage.removeItem(LS_UNLOCKED_KEY);
    updateAttemptsUi({
      remaining_attempts: MAX_ATTEMPTS,
      locked: false,
      error: 'Tu sesión expiró. Ingresa nuevamente la clave.'
    });
    showLockScreen();
  });

  // Comprobar sesión activa al cargar la aplicación
  if (navigator.onLine) {
    try {
      const resp = await fetch('./api/auth.php', {
        method: 'GET',
        credentials: 'same-origin'
      });
      const data = await resp.json();
      if (resp.ok && data.authenticated) {
        await revealUnlockedApp();
        return;
      }
      showLockScreen();
      updateAttemptsUi({
        remaining_attempts: data.remaining_attempts ?? MAX_ATTEMPTS,
        locked: Boolean(data.locked),
        lock_remaining_seconds: data.lock_remaining_seconds ?? 0
      });
      return;
    } catch (_) {
      // Continuar con evaluación offline
    }
  }

  if (localStorage.getItem(LS_UNLOCKED_KEY) === '1') {
    await revealUnlockedApp();
    return;
  }

  showLockScreen();
  updateAttemptsUi(getLocalOfflineAttemptStatus());
}
