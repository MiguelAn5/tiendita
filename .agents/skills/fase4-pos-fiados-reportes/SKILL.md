---
name: fase4-pos-fiados-reportes
description: >-
  Reglas funcionales, contables y criterios de verificación para la Fase 4 de Tiendita:
  Punto de Venta (POS) con múltiples cuentas abiertas, calculadora bidireccional peso/monto ($),
  precios históricos por fecha de venta, módulo de Fiados/Abonos y Reportes de Caja.
---

# Skill Fase 4: POS Multi-Venta, Fiados/Abonos y Reportes

## Estructura Modular de Fase 4
```text
assets/js/
├── pos.js        # Punto de Venta: buscador/catálogo táctil, calculadora peso ↔ $, fecha de venta, cobro efectivo/fiado
├── fiados.js     # Directorio de personas, alta rápida, registro de abonos FIFO y estado de cuenta detallado
└── reportes.js   # Corte de efectivo y reportes offline-first por rango de fechas, detalle de tickets y cancelación
```

## Invariantes Quirúrgicas de Negocio

1. **Múltiples Ventas Abiertas Aisladas (`ventas_abiertas` en `IndexedDB`)**:
   - Cada pestaña conserva de forma independiente sus `items`, `fecha_venta` opcional, `tipo_pago`, `cliente_id`, `efectivo_recibido`, `pago_inicial` y `notas`.
   - Al completar una venta (`registerVentaOffline`), si hay más cuentas abiertas se cierra la pestaña cobrada; si era la única, se reinicia limpia para el siguiente cliente.
2. **Calculadora Bidireccional `Peso (kg) ↔ Importe ($)`**:
   - En modalidad `peso`, editar el campo **Peso (kg)** recalcula `Importe ($) = round(peso * precio_kilo, 2)`.
   - Editar el campo **Importe ($)** (ej. *"dame $25 de queso"*) recalcula `Peso (kg) = round(importe / precio_kilo, 3)` y fija `subtotal = round(importe, 2)` para evitar diferencias de `±$0.01` al cobrar.
3. **Precios por Fecha de Venta**:
   - Si el cajero especifica una `fecha_venta` distinta a la actual, cada línea sin precio manual bloqueado resuelve su `precio_unitario` con `resolveProductPriceAtDate(producto_id, modalidad, fechaSql)` usando `historial_precios`.
   - También se permite ajustar manualmente el `precio_unitario` de un renglón puntual en la venta.
4. **Cuadre Exacto de Caja y Fiados (Cero Doble Conteo)**:
   - `Efectivo en Ventas` del periodo = suma de `(efectivo_recibido - cambio_entregado)` de las ventas no canceladas en ese rango (`total` en ventas en efectivo; `pago_inicial` en ventas fiadas).
   - `Efectivo por Abonos` del periodo = suma de `abonos_fiado.monto` cuya `fecha` cae en ese rango.
   - `Efectivo Total en Caja` = `Efectivo en Ventas + Efectivo por Abonos`.
   - Cancelar una venta restaura el `stock_descontado` de cada renglón y descuenta del cliente únicamente el `saldo_pendiente` no pagado de ese ticket.

## Criterio Verificable de Cierre
1. Manejar **2 ventas abiertas simultáneas** en el POS (`Mostrador Lupita` y `Venta 2`) sin mezclar sus productos.
2. Probar en una venta la calculadora por monto en dinero (ej. `$35.00` de *Queso Oaxaca* a `$140/kg` → `0.250 kg`) y cobrarla en **Efectivo** verificando cálculo de cambio y descuento de inventario.
3. Probar en la segunda venta una compra **Fiada** asignada a una persona nueva con pago inicial parcial, verificar su saldo pendiente en el módulo **Fiados**, consultar su **Estado de cuenta** y registrar un **Abono** en efectivo.
4. Verificar en **Reportes** que `Efectivo en Ventas + Efectivo de Abonos = Efectivo Total en Caja` cuadre al centavo tanto en la UI como en MySQL, con `0` errores de consola JS.
