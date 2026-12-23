---
name: fase2-pwa-offline
description: >-
  Arquitectura, protocolo IndexedDB, Service Worker y motor de sincronización bidireccional
  para la Fase 2 de Tiendita. Activar al crear o modificar manifest.json, service-worker.js,
  assets/js/db.js, assets/js/sync.js o el cascarón visual en index.html.
---

# Skill Fase 2: Núcleo PWA, IndexedDB y Sincronización Offline-First

## Estructura de Archivos de Fase 2
```text
index.html                  # App Shell responsiva (navegación PC/Móvil + semáforo de sincronización)
manifest.json               # Web App Manifest con rutas relativas (./)
service-worker.js           # Cache-First para App Shell estático; Network-Only para ./api/*
assets/
├── icons/
│   └── icon.svg            # Icono vectorial de Tiendita
├── css/
│   └── app.css             # Diseño adaptativo (Sidebar/Header en PC, barra inferior táctil en Móvil)
└── js/
    ├── utils.js            # UUID v4 (con fallback HTTP), redondeo exacto, formato moneda y notificaciones
    ├── db.js               # Wrapper nativo IndexedDB (tiendita_idb v1) y operaciones optimistas locales
    ├── sync.js             # Cola sync_queue -> POST ./api/sync.php (push + pull incremental)
    └── app.js              # Controlador principal del App Shell, vistas y estado online/offline
tests/
└── verify_fase2.php        # Prueba verificable del endpoint sync.php (push por lotes, pull incremental, 0 duplicados)
```

## Reglas Quirúrgicas de Implementación

1. **Portabilidad de Rutas (`./`)**:
   - Usar siempre rutas relativas (`./api/sync.php`, `./assets/...`, `./service-worker.js`) para que la PWA funcione tanto en subdirectorios (`http://localhost/otros/tiendita/`) como en dominio raíz (`http://127.0.0.1:PORT/`).
2. **Almacenes Obligatorios en `IndexedDB` (`tiendita_idb` v1)**:
   - `productos` (`keyPath: 'id'`, índices: `codigo_barras`, `nombre`)
   - `historial_precios` (`keyPath: 'key'`, índice: `producto_id`)
   - `clientes` (`keyPath: 'id'`, índice: `nombre`)
   - `ventas` (`keyPath: 'id'`, índices: `fecha_venta`, `cliente_id`)
   - `abonos_fiado` (`keyPath: 'id'`, índices: `cliente_id`, `fecha`)
   - `ventas_abiertas` (`keyPath: 'id'`, índice: `orden`) — persiste localmente múltiples carritos abiertos simultáneos.
   - `sync_queue` (`keyPath: 'op_id'`, índice: `created_at`) — cola FIFO `{ op_id, tipo, payload, created_at, intentos, ultimo_error }`.
   - `meta` (`keyPath: 'clave'`) — almacena `device_id` y cursor `last_sync_since`.
3. **Flujo Offline-First (Escritura Local -> Cola -> Push/Pull)**:
   - Toda mutación escribe primero en `IndexedDB` y registra su comando en `sync_queue` con el mismo `UUID` definitivo del registro.
   - `syncNow()` evita ejecuciones concurrentes (mutex en memoria), envía `operaciones` pendientes junto con `since` a `./api/sync.php`, limpia de `sync_queue` únicamente las operaciones confirmadas (`ok: true`) e hidrata `IndexedDB` con la respuesta del servidor.
   - El indicador visual en el encabezado debe reflejar siempre 1 de 4 estados reales: `En línea (Sincronizado)`, `Sincronizando...`, `Pendientes (N)` o `Sin conexión (Modo Offline)`.
4. **Service Worker Predecible**:
   - Cachear únicamente la lista explícita de archivos del App Shell.
   - Excluir cualquier petición que contenga `/api/` del caché para no servir respuestas JSON obsoletas.

## Criterio Verificable de Cierre
1. Ejecutar `php tests/verify_fase2.php`: enviar un lote de operaciones offline (`producto_upsert`, `cliente_upsert`, `venta_registrar`, `abono_registrar`) a `api/sync.php`, reenviar el mismo lote por segunda vez (simulando corte de red tras recibir el servidor) y comprobar `duplicate_ignored: true`, `0` duplicados y pull incremental exacto.
2. Abrir la interfaz real en el navegador, comprobar que el App Shell carga sin errores de consola, inicializa `IndexedDB` (`tiendita_idb`), registra el `Service Worker`, crea la primera venta abierta local y muestra el semáforo **En línea · Sincronizado**.
