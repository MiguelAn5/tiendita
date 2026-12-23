---
name: fase1-api-mysql
description: >-
  Procedimiento, reglas de negocio y criterios de verificación para la Fase 1 de Tiendita
  (esquema MySQL y API REST en PHP PDO). Activar al crear o editar tablas SQL, conexión PDO
  o endpoints backend en sql/ y api/.
---

# Skill Fase 1: Base de Datos MySQL y API REST (PHP PDO)

## Estructura Mínima Requerida
```text
sql/
└── schema.sql            # Tablas InnoDB utf8mb4 con DECIMAL e índices UUID/código de barras
api/
├── config.php            # Credenciales locales MySQL y zona horaria
├── db.php                # Conexión PDO única (ERRMODE_EXCEPTION, EMULATE_PREPARES = false)
├── helpers.php           # Respuestas JSON, lectura de body, validación UUID y redondeo decimal
├── productos.php         # CRUD productos + historial_precios automático + consulta precio por fecha
├── inventario.php        # Entradas y ajustes por delta idempotente (UUID)
├── clientes.php          # CRUD clientes de fiado + estado de cuenta + registro de abonos (UUID)
├── ventas.php            # Registro atómico de ventas (efectivo/fiado), cancelación y consulta
├── reportes.php          # Resumen por rango de fechas (efectivo ventas, abonos fiado, por cobrar)
└── sync.php              # Pull incremental por updated_at y Push por lotes idempotente
tests/
└── verify_fase1.php      # Verificación automatizada de invariantes contra MySQL
```

## Reglas Quirúrgicas de Implementación

1. **Tipos numéricos exactos**:
   - Precios, totales, pagos y saldos: `DECIMAL(12,2)`.
   - Cantidades, stock y equivalencia `piezas_por_kilo`: `DECIMAL(12,3)`.
2. **Vigencia de precios por fecha (`historial_precios`)**:
   - Al crear producto o cambiar `precio_pieza` / `precio_kilo`, en la misma transacción:
     1. Cerrar vigencia previa: `UPDATE historial_precios SET vigente_hasta = :ahora WHERE producto_id = :id AND tipo_precio = :tipo AND vigente_hasta IS NULL`.
     2. Abrir nueva vigencia: `INSERT INTO historial_precios (producto_id, tipo_precio, precio, vigente_desde, vigente_hasta) VALUES (:id, :tipo, :precio, :ahora, NULL)`.
   - Consulta de precio sugerido para `fecha_venta`: buscar el registro donde `vigente_desde <= :fecha AND (vigente_hasta IS NULL OR vigente_hasta > :fecha)` (si la fecha es anterior al primer registro, usar el registro más antiguo del producto).
3. **Descuento de inventario en `pieza | peso | ambos`**:
   - Si `modalidad_venta === unidad_inventario`: `delta = -cantidad`.
   - Si `unidad_inventario === 'pieza'` y `modalidad_venta === 'peso'` con `piezas_por_kilo > 0`: `delta = -ROUND(cantidad * piezas_por_kilo, 3)`.
   - Si `unidad_inventario === 'kg'` y `modalidad_venta === 'pieza'` con `piezas_por_kilo > 0`: `delta = -ROUND(cantidad / piezas_por_kilo, 3)`.
4. **Idempotencia Offline por `UUID`**:
   - Antes de procesar una nueva `venta`, `abono_fiado` o `movimiento_inventario`, verificar si su `id` (`UUID`) ya existe.
   - Si ya existe, devolver `200 OK` con `"duplicate_ignored": true` sin volver a alterar `stock_actual` ni `saldo_pendiente`.
5. **Cuadre de Fiados y Abonos**:
   - Venta `tipo_pago = 'fiado'` requiere `cliente_id`. `saldo_pendiente = total - monto_pagado`. Suma `saldo_pendiente` a `clientes.saldo_pendiente`.
   - Un registro en `abonos_fiado` resta `monto` de `clientes.saldo_pendiente` (y si incluye `venta_id`, reduce `ventas.saldo_pendiente` y pasa `estado` a `'completada'` cuando llega a `0.00`).

## Criterio Verificable de Cierre (Ejecución Obligatoria)
Ejecutar `php tests/verify_fase1.php` y comprobar que pasen al 100%:
1. Alta de producto `ambos` (pieza + kilo) y generación inicial en `historial_precios`.
2. Venta histórica seguida de actualización de precio: el ticket anterior conserva el precio viejo y la consulta por fecha devuelve el precio correspondiente a cada momento.
3. Descuento correcto de stock vendiendo por pieza y por peso.
4. Venta fiada con pago parcial + abono posterior: cuadre exacto de `clientes.saldo_pendiente` y del reporte de caja (`efectivo_ventas + abonos_fiados`).
5. Reenvío del mismo `UUID` de venta y de abono: `0` duplicados, `stock_actual` y `saldo_pendiente` intactos.
