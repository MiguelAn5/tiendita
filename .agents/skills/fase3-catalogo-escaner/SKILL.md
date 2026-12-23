---
name: fase3-catalogo-escaner
description: >-
  Reglas funcionales, técnicas y de verificación para la Fase 3 de Tiendita:
  Catálogo de Productos (pieza, peso o ambos), Entradas y Ajustes de Inventario,
  y Verificador/Lector de Código de Barras (lector láser USB + cámara con BarcodeDetector/fallback).
---

# Skill Fase 3: Catálogo (Pieza / Peso / Ambos), Inventario y Escáner de Código de Barras

## Alcance Quirúrgico
Construir e integrar sobre el App Shell Offline-First existente (`index.html`, `assets/css/app.css`, `assets/js/`):
1. **Paleta Azul y Amarillo accesible**: Tokens de diseño en azul profundo/real y amarillo cálido cumpliendo contraste WCAG AA (`>= 4.5:1` en texto normal y `>= 3:1` en bordes/controles).
2. **Módulo de Productos (`#view-productos`)**:
   - Buscador instantáneo (`<search>`) por nombre, código de barras o categoría y filtro rápido (*Todos*, *Bajo stock*).
   - Tabla responsiva accesible (`<table>`, `<caption>`, `<th scope="col">`) con insignias de modalidad (`Pieza`, `Peso`, `Ambos`), precios vigentes, existencias y acciones rápidas (*Editar*, *Entrada / Ajuste*, *Historial de precios*).
   - Diálogo modal `<dialog>` de Alta / Edición de Producto con visibilidad condicional según `tipo_venta`:
     - `pieza`: solicita `precio_pieza`, unidad de inventario `pieza`.
     - `peso`: solicita `precio_kilo`, unidad de inventario `kg`.
     - `ambos`: solicita `precio_pieza` y `precio_kilo`, permite elegir `unidad_inventario` (`pieza` o `kg`) y `piezas_por_kilo` para conversión automática al vender.
   - Diálogo modal `<dialog>` de **Movimiento de Inventario**: soporta *Entrada de mercancía* (`+cantidad`), *Salida / Merma* (`-cantidad`) y *Conteo físico exacto* (calcula el delta automáticamente) vía `applyInventarioDeltaOffline` + `syncNow()`.
   - Diálogo modal `<dialog>` de **Historial de Precios por Fecha**: muestra la bitácora de `historial_precios` (vigencia desde/hasta por pieza y kilo).
3. **Verificador de Precio y Lector de Código de Barras (`#view-verificador` + escucha global USB)**:
   - **Lector físico USB / Bluetooth**: detector global de ráfagas de teclado (`intervalo promedio < 45 ms`, longitud `>= 4`, finalizado en `Enter`) que ignora escritura manual lenta en campos de formulario y abre/consulta el código al instante.
   - **Escáner con Cámara**: usa `navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })` con `BarcodeDetector` nativo (`ean_13`, `ean_8`, `upc_a`, `upc_e`, `code_128`, `code_39`, `qr_code`), deteniendo siempre las pistas de video (`track.stop()`) al detectar, cerrar o cambiar de vista; informa con claridad si el navegador requiere contexto seguro (`HTTPS` / `localhost`) o no soporta detección nativa.
   - **Resultado del Verificador**:
     - Si el código existe: tarjeta destacada azul/amarillo con nombre, precios grandes (`$ / pieza` y/o `$ / kg`), stock disponible, botón **"Agregar a cuenta activa"** (inserta/incrementa en la venta abierta actual de `IndexedDB`) y botón **"Editar producto"**.
     - Si el código no existe: aviso claro con botón **"+ Registrar producto con este código"** que abre el modal de alta prellenando `codigo_barras`.

## Criterio Verificable de Cierre
1. Crear desde la UI al menos 3 productos cubriendo las modalidades `pieza` (con código de barras), `peso` y `ambos` (`pieza` + `peso` con `piezas_por_kilo`), verificando que se guarden en `IndexedDB` y sincronicen con MySQL (`tiendita_db`).
2. Actualizar el precio de un producto desde la UI y comprobar que su bitácora `historial_precios` registre el precio anterior cerrado y el nuevo vigente.
3. Registrar una entrada de inventario desde la UI y verificar el incremento exacto de existencias en UI y MySQL.
4. Probar el **Verificador de Precios** tanto con un código existente (mostrando precio y agregándolo a la cuenta abierta activa) como con un código nuevo (abriendo el alta con el código prellenado), con `0` errores de consola JS.
