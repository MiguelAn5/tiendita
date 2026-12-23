/**
 * Escáner de Códigos de Barras de Tiendita:
 * 1. Detector global de ráfagas rápidas (< 45 ms) para lectores físicos láser USB / Bluetooth.
 * 2. Lector por cámara híbrido optimizado para webcams de laptop y cámaras móviles:
 *    - Usa BarcodeDetector nativo cuando soporta 1D (Android/macOS) o ZXing local offline (Windows/iOS/Firefox).
 *    - Evita cámaras virtuales (OBS / Virtual Camera) por defecto priorizando la cámara física integrada y recordando la elección del usuario.
 *    - Decodifica en múltiples pasadas (recorte central 1:1 de alta nitidez + cuadro completo + espejo horizontal).
 */

const BARCODE_FORMATS = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'itf',
  'qr_code'
];

const SAVED_CAM_KEY = 'tiendita_preferred_camera_id';

let zxingLoadPromise = null;

function getSavedCameraId() {
  try {
    return localStorage.getItem(SAVED_CAM_KEY) || '';
  } catch (_) {
    return '';
  }
}

export function setSavedCameraId(deviceId) {
  try {
    if (deviceId) {
      localStorage.setItem(SAVED_CAM_KEY, deviceId);
    }
  } catch (_) {
    // Ignorar si almacenamiento restringido
  }
}

function isVirtualCameraLabel(label = '') {
  return /virtual|obs\b|snap camera|manycam|xsplit|droidcam|epoccam|ndi/i.test(label);
}

function loadLocalZxing() {
  if (typeof window !== 'undefined' && window.ZXing) {
    return Promise.resolve(window.ZXing);
  }
  if (zxingLoadPromise) {
    return zxingLoadPromise;
  }

  zxingLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './assets/js/vendor/zxing.min.js';
    script.async = true;
    script.onload = () => {
      if (window.ZXing) {
        resolve(window.ZXing);
      } else {
        zxingLoadPromise = null;
        reject(new Error('No se inicializó el motor ZXing local.'));
      }
    };
    script.onerror = () => {
      zxingLoadPromise = null;
      reject(new Error('No se pudo cargar ./assets/js/vendor/zxing.min.js'));
    };
    document.head.appendChild(script);
  });

  return zxingLoadPromise;
}

/**
 * Helper reutilizable para poblar un <select> de cámaras de video.
 */
export function populateCameraSelect(selectEl, cams, activeDevId) {
  if (!(selectEl instanceof HTMLSelectElement)) return;
  if (!Array.isArray(cams) || cams.length <= 1) {
    selectEl.hidden = true;
    return;
  }

  const opts = cams.map((cam, idx) => {
    const o = document.createElement('option');
    o.value = cam.deviceId;
    o.textContent = cam.label || `Cámara ${idx + 1}`;
    return o;
  });

  selectEl.replaceChildren(...opts);
  if (activeDevId && cams.some((c) => c.deviceId === activeDevId)) {
    selectEl.value = activeDevId;
  }
  selectEl.hidden = false;
}

/**
 * Detector global para lectores de códigos de barras USB/Bluetooth (emulación de teclado rápido + Enter).
 */
export function initUsbBarcodeListener({ onScan }) {
  let buffer = '';
  let lastKeyTime = 0;
  let intervals = [];

  window.addEventListener('keydown', (event) => {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }

    const now = performance.now();
    const delta = lastKeyTime > 0 ? now - lastKeyTime : 0;

    if (delta > 85) {
      buffer = '';
      intervals = [];
    }

    if (event.key === 'Enter') {
      if (buffer.length >= 4 && intervals.length >= 3) {
        const avgInterval = intervals.reduce((acc, n) => acc + n, 0) / intervals.length;
        if (avgInterval <= 45) {
          const scannedCode = buffer.trim();
          buffer = '';
          intervals = [];
          lastKeyTime = 0;

          const activeEl = document.activeElement;
          const isBarcodeInput = activeEl instanceof HTMLInputElement &&
            (activeEl.id === 'prod-codigo-barras' || activeEl.id === 'input-verificador-codigo');

          if (!isBarcodeInput) {
            event.preventDefault();
          }

          onScan(scannedCode, { source: 'usb', activeElement: activeEl });
          return;
        }
      }
      buffer = '';
      intervals = [];
      lastKeyTime = 0;
      return;
    }

    if (event.key.length === 1) {
      if (buffer.length > 0) {
        intervals.push(delta);
      }
      buffer += event.key;
      lastKeyTime = now;
    }
  }, true);
}

/**
 * Controlador de cámara compatible con laptops Windows, Android, iOS y cualquier navegador moderno.
 */
export function createCameraScanner() {
  let stream = null;
  let scanTimer = null;
  let activeVideo = null;
  let nativeDetector = null;
  let zxingReader = null;
  let cropCanvas = null;
  let cropCtx = null;
  let fullCanvas = null;
  let fullCtx = null;
  let running = false;
  let busyFrame = false;
  let tickCount = 0;

  function stop() {
    running = false;
    busyFrame = false;
    if (scanTimer) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      stream = null;
    }
    if (activeVideo) {
      activeVideo.pause();
      activeVideo.srcObject = null;
      activeVideo = null;
    }
  }

  async function ensureNative1DDetector() {
    if (nativeDetector) return nativeDetector;
    if (!('BarcodeDetector' in window)) return null;

    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        if (!supported.includes('ean_13')) {
          return null;
        }
        const formats = BARCODE_FORMATS.filter((f) => supported.includes(f));
        nativeDetector = new window.BarcodeDetector({ formats });
        return nativeDetector;
      }
      nativeDetector = new window.BarcodeDetector({ formats: BARCODE_FORMATS });
      return nativeDetector;
    } catch (_) {
      return null;
    }
  }

  async function ensureZxingFrameDecoder() {
    if (zxingReader) return zxingReader;
    const ZXing = await loadLocalZxing();

    const hints = new Map();
    const formats = [
      ZXing.BarcodeFormat.EAN_13,
      ZXing.BarcodeFormat.EAN_8,
      ZXing.BarcodeFormat.UPC_A,
      ZXing.BarcodeFormat.UPC_E,
      ZXing.BarcodeFormat.CODE_128,
      ZXing.BarcodeFormat.CODE_39,
      ZXing.BarcodeFormat.ITF,
      ZXing.BarcodeFormat.QR_CODE
    ].filter((f) => f !== undefined);

    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, formats);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);

    const reader = new ZXing.MultiFormatReader();
    reader.setHints(hints);

    if (!cropCanvas) {
      cropCanvas = document.createElement('canvas');
      cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!fullCanvas) {
      fullCanvas = document.createElement('canvas');
      fullCtx = fullCanvas.getContext('2d', { willReadFrequently: true });
    }

    const tryDecodeCanvas = (canvas) => {
      try {
        const luminance = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
        const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(luminance));
        const result = reader.decodeWithState(bitmap);
        return result ? String(result.getText() || '').trim() : null;
      } catch (_) {
        return null;
      } finally {
        reader.reset();
      }
    };

    zxingReader = {
      decodeVideo(videoEl, tryMirrored = false) {
        const vw = videoEl.videoWidth;
        const vh = videoEl.videoHeight;
        if (!vw || !vh || !cropCtx || !fullCtx) return null;

        // Pasada 1: Recorte central a resolución nativa 1:1 (máxima nitidez para barras finas EAN-13 en webcam)
        const sx = Math.round(vw * 0.1);
        const sy = Math.round(vh * 0.15);
        const sw = Math.max(1, Math.round(vw * 0.8));
        const sh = Math.max(1, Math.round(vh * 0.7));

        if (cropCanvas.width !== sw || cropCanvas.height !== sh) {
          cropCanvas.width = sw;
          cropCanvas.height = sh;
        }

        cropCtx.save();
        if (tryMirrored) {
          cropCtx.translate(sw, 0);
          cropCtx.scale(-1, 1);
        }
        cropCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, sw, sh);
        cropCtx.restore();

        const fromCrop = tryDecodeCanvas(cropCanvas);
        if (fromCrop) return fromCrop;

        // Pasada 2: Fotograma completo (por si el código está cerca de las orillas)
        const maxW = 1024;
        const scale = vw > maxW ? maxW / vw : 1;
        const cw = Math.max(1, Math.round(vw * scale));
        const ch = Math.max(1, Math.round(vh * scale));

        if (fullCanvas.width !== cw || fullCanvas.height !== ch) {
          fullCanvas.width = cw;
          fullCanvas.height = ch;
        }

        fullCtx.drawImage(videoEl, 0, 0, cw, ch);
        return tryDecodeCanvas(fullCanvas);
      }
    };

    return zxingReader;
  }

  async function listVideoCameras() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'videoinput');
    } catch (_) {
      return [];
    }
  }

  async function openCameraStream(preferredDeviceId = '') {
    const primaryConstraints = preferredDeviceId
      ? {
          video: {
            deviceId: { exact: preferredDeviceId },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        }
      : {
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        };

    let mediaStream;
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia(primaryConstraints);
    } catch (err) {
      if (
        err &&
        (err.name === 'OverconstrainedError' ||
          err.name === 'ConstraintNotSatisfiedError' ||
          err.name === 'NotFoundError')
      ) {
        mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } else {
        throw err;
      }
    }

    // Activar enfoque continuo cuando la cámara lo soporte
    const track = mediaStream.getVideoTracks()[0];
    const caps = track?.getCapabilities?.();
    if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }

    return mediaStream;
  }

  async function start({ videoEl, statusEl, onDetected, deviceId = '', onCamerasListed = null }) {
    stop();

    const setStatus = (msg) => {
      if (statusEl) statusEl.textContent = msg;
    };

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      setStatus('La cámara requiere abrir Tiendita en localhost o mediante conexión segura HTTPS.');
      return { ok: false, reason: 'insecure_or_unsupported' };
    }

    try {
      setStatus('Preparando lector e iniciando cámara...');
      let detectorEngine = await ensureNative1DDetector();
      let useZxing = false;

      if (!detectorEngine) {
        detectorEngine = await ensureZxingFrameDecoder();
        useZxing = true;
      }

      const explicitOrSavedId = deviceId || getSavedCameraId();
      stream = await openCameraStream(explicitOrSavedId);

      const cams = await listVideoCameras();
      let activeTrack = stream.getVideoTracks()[0];
      let activeDevId = activeTrack?.getSettings?.()?.deviceId || explicitOrSavedId;

      // Si no se pidió una cámara explícita y Windows abrió por defecto una cámara virtual (OBS / Virtual Camera),
      // cambiar automáticamente a la cámara física integrada o USB disponible.
      if (!explicitOrSavedId && cams.length > 1 && isVirtualCameraLabel(activeTrack?.label || '')) {
        const physicalCam = cams.find((c) => c.deviceId && !isVirtualCameraLabel(c.label));
        if (physicalCam) {
          for (const t of stream.getTracks()) t.stop();
          stream = await openCameraStream(physicalCam.deviceId);
          activeTrack = stream.getVideoTracks()[0];
          activeDevId = activeTrack?.getSettings?.()?.deviceId || physicalCam.deviceId;
        }
      }

      if (deviceId) {
        setSavedCameraId(activeDevId);
      }

      if (typeof onCamerasListed === 'function') {
        onCamerasListed(cams, activeDevId);
      }

      activeVideo = videoEl;
      videoEl.srcObject = stream;
      await videoEl.play();
      running = true;
      tickCount = 0;

      const camLabel = activeTrack?.label ? ` (${activeTrack.label})` : '';
      setStatus(`Cámara activa${camLabel} · Centra el código de barras en el recuadro amarillo...`);

      scanTimer = setInterval(async () => {
        if (!running || busyFrame || !activeVideo || activeVideo.readyState < 2) {
          return;
        }
        busyFrame = true;
        tickCount++;
        try {
          let rawValue = '';
          if (!useZxing) {
            const codes = await detectorEngine.detect(activeVideo);
            if (Array.isArray(codes) && codes.length > 0) {
              rawValue = String(codes[0].rawValue || '').trim();
            }
          } else {
            rawValue = detectorEngine.decodeVideo(activeVideo, tickCount % 3 === 0) || '';
          }

          if (rawValue) {
            setStatus(`Código detectado: ${rawValue}`);
            stop();
            onDetected(rawValue);
          }
        } catch (_) {
          // Fotograma sin código enfocado todavía
        } finally {
          busyFrame = false;
        }
      }, 150);

      return { ok: true, engine: useZxing ? 'zxing-local' : 'native' };
    } catch (err) {
      stop();
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
      const notFound = err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError');
      const inUse = err && (err.name === 'NotReadableError' || err.name === 'TrackStartError');
      if (denied) {
        setStatus('Permiso de cámara denegado. Autorízalo en la barra de direcciones del navegador.');
      } else if (notFound) {
        setStatus('No se detectó ninguna cámara disponible en este equipo.');
      } else if (inUse) {
        setStatus('La cámara está ocupada por otra aplicación o virtual. Prueba elegir otra cámara en el selector.');
      } else {
        setStatus(`No fue posible iniciar la cámara (${err?.message || 'verifica permisos'}).`);
      }
      return { ok: false, reason: err?.name || 'camera_error' };
    }
  }

  return {
    start,
    stop,
    isRunning: () => running
  };
}
