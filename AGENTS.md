# Directrices de Desarrollo — Tiendita (Adaptación Karpathy)

Reglas operativas inspiradas en `andrej-karpathy-skills`, adaptadas al dominio POS Offline-First de **Tiendita**.

## 1. Pensar Antes de Codificar (Think Before Coding)
- **Cero supuestos silenciosos**: Si una regla de precios por fecha, conversión `pieza/peso`, redondeo o saldo de fiados admite dos interpretaciones, explícitalas o pregunta antes de implementar.
- **Cuestionar la complejidad**: Si existe una forma más directa y confiable de resolver un flujo online/offline, proponla.
- **Detenerse ante inconsistencias**: Si el entorno local (rutas, BD, permisos) difiere de lo esperado, verificar primero antes de asumir configuraciones.

## 2. Simplicidad Primero (Simplicity First)
- **100% Nativo**: PHP 8+ con PDO, MySQL, HTML5, CSS3, JavaScript ES6 modular e `IndexedDB` / `Service Worker`. Prohibido introducir frameworks, compiladores o librerías no acordadas.
- **Código mínimo necesario**: No crear capas de abstracción para un solo uso, ni opciones configurables no solicitadas, ni manejo para escenarios imposibles.

## 3. Cambios Quirúrgicos (Surgical Changes)
- Modificar únicamente los archivos requeridos por la fase o tarea en curso.
- No reformatear, renombrar ni refactorizar módulos vecinos que ya funcionan.
- Eliminar código muerto únicamente si fue generado por el propio cambio actual.

## 4. Ejecución Guiada por Metas Verificables (Goal-Driven Execution)
- Ninguna fase o corrección está terminada hasta superar una prueba verificable y reproducible (script o flujo comprobado).

## 5. Invariantes Críticas de Tiendita
- **Exactitud numérica**: Prohibido usar `FLOAT`/`DOUBLE` para dinero o cantidades/peso. Usar `DECIMAL` en SQL y redondeo explícito a centavos (`2` decimales) y kilogramos (`3` decimales).
- **Inmutabilidad histórica**: `venta_detalles.precio_unitario` congela el precio cobrado; actualizar un producto jamás modifica ventas ni deudas previas.
- **Sincronización idempotente**: Ventas, abonos y movimientos de inventario usan `UUID` generados en el cliente y aplican deltas una sola vez aunque se reenvíen al reconectar.
