<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';
require_once __DIR__ . '/helpers.php';

/**
 * Obtiene un producto por ID o código de barras, incluyendo su historial reciente de precios.
 */
function producto_obtener(PDO $pdo, string $id, bool $incluirHistorial = false): ?array
{
    $stmt = $pdo->prepare('SELECT * FROM productos WHERE id = :id LIMIT 1');
    $stmt->execute([':id' => $id]);
    $prod = $stmt->fetch();
    if (!$prod) {
        return null;
    }
    if ($incluirHistorial) {
        $hStmt = $pdo->prepare(
            'SELECT id, tipo_precio, precio, vigente_desde, vigente_hasta
             FROM historial_precios
             WHERE producto_id = :id
             ORDER BY vigente_desde DESC, id DESC
             LIMIT 30'
        );
        $hStmt->execute([':id' => $id]);
        $prod['historial_precios'] = $hStmt->fetchAll();
    }
    return $prod;
}

/**
 * Consulta el precio vigente de un producto en una fecha/hora específica según la modalidad (pieza | peso).
 */
function producto_precio_en_fecha(PDO $pdo, string $productoId, string $modalidad, string $fecha): ?string
{
    $tipoPrecio = ($modalidad === 'peso' || $modalidad === 'kilo') ? 'kilo' : 'pieza';
    $fechaNorm = normalize_datetime($fecha);

    $stmt = $pdo->prepare(
        'SELECT precio
         FROM historial_precios
         WHERE producto_id = :id
           AND tipo_precio = :tipo
           AND vigente_desde <= :fecha1
           AND (vigente_hasta IS NULL OR vigente_hasta > :fecha2)
         ORDER BY vigente_desde DESC, id DESC
         LIMIT 1'
    );
    $stmt->execute([
        ':id'     => $productoId,
        ':tipo'   => $tipoPrecio,
        ':fecha1' => $fechaNorm,
        ':fecha2' => $fechaNorm,
    ]);
    $row = $stmt->fetch();
    if ($row) {
        return round_money($row['precio']);
    }

    // Si la fecha solicitada es anterior al primer cambio registrado, tomar el precio más antiguo conocido
    $oldestStmt = $pdo->prepare(
        'SELECT precio
         FROM historial_precios
         WHERE producto_id = :id AND tipo_precio = :tipo
         ORDER BY vigente_desde ASC, id ASC
         LIMIT 1'
    );
    $oldestStmt->execute([':id' => $productoId, ':tipo' => $tipoPrecio]);
    $oldest = $oldestStmt->fetch();
    if ($oldest) {
        return round_money($oldest['precio']);
    }

    $prod = producto_obtener($pdo, $productoId);
    if (!$prod) {
        return null;
    }
    $col = $tipoPrecio === 'kilo' ? 'precio_kilo' : 'precio_pieza';
    return $prod[$col] !== null ? round_money($prod[$col]) : null;
}

/**
 * Registra un cambio en historial_precios cerrando la vigencia abierta anterior.
 */
function registrar_cambio_precio(PDO $pdo, string $productoId, string $tipoPrecio, string $nuevoPrecio, string $ahora): void
{
    $closeStmt = $pdo->prepare(
        'UPDATE historial_precios
         SET vigente_hasta = :ahora
         WHERE producto_id = :id AND tipo_precio = :tipo AND vigente_hasta IS NULL'
    );
    $closeStmt->execute([
        ':ahora' => $ahora,
        ':id'    => $productoId,
        ':tipo'  => $tipoPrecio,
    ]);

    $insStmt = $pdo->prepare(
        'INSERT INTO historial_precios (producto_id, tipo_precio, precio, vigente_desde, vigente_hasta)
         VALUES (:id, :tipo, :precio, :ahora, NULL)'
    );
    $insStmt->execute([
        ':id'     => $productoId,
        ':tipo'   => $tipoPrecio,
        ':precio' => $nuevoPrecio,
        ':ahora'  => $ahora,
    ]);
}

/**
 * Crea o actualiza un producto registrando automáticamente cambios en historial_precios.
 */
function producto_upsert(PDO $pdo, array $data): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $id = normalize_uuid($data['id'] ?? null);
        $nombre = trim((string) ($data['nombre'] ?? ''));
        if ($nombre === '') {
            throw new InvalidArgumentException('El nombre del producto es obligatorio.');
        }

        $codigoBarrasRaw = trim((string) ($data['codigo_barras'] ?? ''));
        $codigoBarras = $codigoBarrasRaw === '' ? null : $codigoBarrasRaw;
        $categoria = trim((string) ($data['categoria'] ?? 'General')) ?: 'General';

        $tipoVenta = (string) ($data['tipo_venta'] ?? 'pieza');
        if (!in_array($tipoVenta, ['pieza', 'peso', 'ambos'], true)) {
            throw new InvalidArgumentException('tipo_venta debe ser pieza, peso o ambos.');
        }

        $precioPieza = isset($data['precio_pieza']) && $data['precio_pieza'] !== '' && $data['precio_pieza'] !== null
            ? round_money($data['precio_pieza'])
            : null;
        $precioKilo = isset($data['precio_kilo']) && $data['precio_kilo'] !== '' && $data['precio_kilo'] !== null
            ? round_money($data['precio_kilo'])
            : null;

        if (in_array($tipoVenta, ['pieza', 'ambos'], true) && ($precioPieza === null || (float) $precioPieza < 0)) {
            throw new InvalidArgumentException('precio_pieza es obligatorio cuando el producto se vende por pieza.');
        }
        if (in_array($tipoVenta, ['peso', 'ambos'], true) && ($precioKilo === null || (float) $precioKilo < 0)) {
            throw new InvalidArgumentException('precio_kilo es obligatorio cuando el producto se vende por peso.');
        }
        if ($tipoVenta === 'pieza') {
            $precioKilo = null;
        } elseif ($tipoVenta === 'peso') {
            $precioPieza = null;
        }

        $unidadDefecto = $tipoVenta === 'peso' ? 'kg' : 'pieza';
        $unidadInventario = (string) ($data['unidad_inventario'] ?? $unidadDefecto);
        if (!in_array($unidadInventario, ['pieza', 'kg'], true)) {
            throw new InvalidArgumentException('unidad_inventario debe ser pieza o kg.');
        }

        $piezasPorKilo = isset($data['piezas_por_kilo']) && $data['piezas_por_kilo'] !== '' && $data['piezas_por_kilo'] !== null
            ? round_qty($data['piezas_por_kilo'])
            : null;
        if ($piezasPorKilo !== null && (float) $piezasPorKilo <= 0) {
            $piezasPorKilo = null;
        }

        $costoActual = isset($data['costo_actual']) && $data['costo_actual'] !== '' ? round_money($data['costo_actual']) : '0.00';
        $stockMinimo = isset($data['stock_minimo']) && $data['stock_minimo'] !== '' ? round_qty($data['stock_minimo']) : '0.000';
        $activo = isset($data['activo']) ? ((int) (bool) $data['activo']) : 1;
        $fechaVigencia = normalize_datetime($data['fecha_vigencia'] ?? null);

        // Validar que el código de barras no esté ocupado por otro producto distinto
        if ($codigoBarras !== null) {
            $dupStmt = $pdo->prepare('SELECT id, nombre FROM productos WHERE codigo_barras = :cb AND id <> :id LIMIT 1');
            $dupStmt->execute([':cb' => $codigoBarras, ':id' => $id]);
            $dup = $dupStmt->fetch();
            if ($dup) {
                throw new InvalidArgumentException("El código de barras {$codigoBarras} ya pertenece a '{$dup['nombre']}'.");
            }
        }

        $existing = producto_obtener($pdo, $id);

        if (!$existing) {
            $ins = $pdo->prepare(
                'INSERT INTO productos (
                    id, codigo_barras, nombre, categoria, tipo_venta,
                    precio_pieza, precio_kilo, unidad_inventario, piezas_por_kilo,
                    costo_actual, stock_actual, stock_minimo, activo
                ) VALUES (
                    :id, :cb, :nombre, :cat, :tv,
                    :pp, :pk, :ui, :ppk,
                    :costo, 0.000, :smin, :activo
                )'
            );
            $ins->execute([
                ':id'     => $id,
                ':cb'     => $codigoBarras,
                ':nombre' => $nombre,
                ':cat'    => $categoria,
                ':tv'     => $tipoVenta,
                ':pp'     => $precioPieza,
                ':pk'     => $precioKilo,
                ':ui'     => $unidadInventario,
                ':ppk'    => $piezasPorKilo,
                ':costo'  => $costoActual,
                ':smin'   => $stockMinimo,
                ':activo' => $activo,
            ]);

            if ($precioPieza !== null) {
                registrar_cambio_precio($pdo, $id, 'pieza', $precioPieza, $fechaVigencia);
            }
            if ($precioKilo !== null) {
                registrar_cambio_precio($pdo, $id, 'kilo', $precioKilo, $fechaVigencia);
            }

            // Si viene stock_inicial al dar de alta el producto, registrarlo como movimiento idempotente
            $stockInicialRaw = $data['stock_inicial'] ?? ($data['stock_actual'] ?? null);
            if ($stockInicialRaw !== null && $stockInicialRaw !== '' && (float) $stockInicialRaw != 0.0) {
                $movId = isset($data['movimiento_inicial_id'])
                    ? normalize_uuid((string) $data['movimiento_inicial_id'])
                    : deterministic_uuid('init:' . $id);
                inventario_aplicar_movimiento($pdo, [
                    'id'                 => $movId,
                    'producto_id'        => $id,
                    'tipo'               => 'entrada',
                    'cantidad_delta'     => round_qty($stockInicialRaw),
                    'motivo'             => 'Inventario inicial',
                    'dispositivo_origen' => $data['dispositivo_origen'] ?? 'local',
                    'fecha'              => $fechaVigencia,
                ]);
            }
        } else {
            $upd = $pdo->prepare(
                'UPDATE productos SET
                    codigo_barras = :cb,
                    nombre = :nombre,
                    categoria = :cat,
                    tipo_venta = :tv,
                    precio_pieza = :pp,
                    precio_kilo = :pk,
                    unidad_inventario = :ui,
                    piezas_por_kilo = :ppk,
                    costo_actual = :costo,
                    stock_minimo = :smin,
                    activo = :activo
                 WHERE id = :id'
            );
            $upd->execute([
                ':cb'     => $codigoBarras,
                ':nombre' => $nombre,
                ':cat'    => $categoria,
                ':tv'     => $tipoVenta,
                ':pp'     => $precioPieza,
                ':pk'     => $precioKilo,
                ':ui'     => $unidadInventario,
                ':ppk'    => $piezasPorKilo,
                ':costo'  => $costoActual,
                ':smin'   => $stockMinimo,
                ':activo' => $activo,
                ':id'     => $id,
            ]);

            $prevPieza = $existing['precio_pieza'] !== null ? round_money($existing['precio_pieza']) : null;
            $prevKilo = $existing['precio_kilo'] !== null ? round_money($existing['precio_kilo']) : null;

            if ($precioPieza !== null && $precioPieza !== $prevPieza) {
                registrar_cambio_precio($pdo, $id, 'pieza', $precioPieza, $fechaVigencia);
            } elseif ($precioPieza === null && $prevPieza !== null) {
                $pdo->prepare(
                    "UPDATE historial_precios SET vigente_hasta = :ahora WHERE producto_id = :id AND tipo_precio = 'pieza' AND vigente_hasta IS NULL"
                )->execute([':ahora' => $fechaVigencia, ':id' => $id]);
            }

            if ($precioKilo !== null && $precioKilo !== $prevKilo) {
                registrar_cambio_precio($pdo, $id, 'kilo', $precioKilo, $fechaVigencia);
            } elseif ($precioKilo === null && $prevKilo !== null) {
                $pdo->prepare(
                    "UPDATE historial_precios SET vigente_hasta = :ahora WHERE producto_id = :id AND tipo_precio = 'kilo' AND vigente_hasta IS NULL"
                )->execute([':ahora' => $fechaVigencia, ':id' => $id]);
            }
        }

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();
        return producto_obtener($pdo, $id, true);
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Aplica un movimiento de inventario por delta de forma idempotente (UUID).
 */
function inventario_aplicar_movimiento(PDO $pdo, array $data): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $id = normalize_uuid($data['id'] ?? null);
        $productoId = normalize_uuid($data['producto_id'] ?? '');
        $tipo = (string) ($data['tipo'] ?? 'ajuste');
        if (!in_array($tipo, ['entrada', 'venta', 'cancelacion', 'ajuste'], true)) {
            throw new InvalidArgumentException('Tipo de movimiento de inventario inválido.');
        }

        // Verificación idempotente
        $chk = $pdo->prepare('SELECT id FROM movimientos_inventario WHERE id = :id LIMIT 1');
        $chk->execute([':id' => $id]);
        if ($chk->fetch()) {
            if ($ownTx) {
                $pdo->commit();
            }
            return [
                'duplicate_ignored' => true,
                'movimiento_id'     => $id,
                'producto'          => producto_obtener($pdo, $productoId),
            ];
        }

        $prod = producto_obtener($pdo, $productoId);
        if (!$prod) {
            throw new InvalidArgumentException('El producto indicado no existe.');
        }

        $delta = round_qty($data['cantidad_delta'] ?? 0);
        $fecha = normalize_datetime($data['fecha'] ?? null);
        $motivo = trim((string) ($data['motivo'] ?? '')) ?: null;
        $referenciaId = isset($data['referencia_id']) && trim((string) $data['referencia_id']) !== ''
            ? trim((string) $data['referencia_id'])
            : null;
        $dispositivo = trim((string) ($data['dispositivo_origen'] ?? 'local')) ?: 'local';

        $ins = $pdo->prepare(
            'INSERT INTO movimientos_inventario (
                id, producto_id, tipo, cantidad_delta, referencia_id, motivo, dispositivo_origen, fecha
            ) VALUES (
                :id, :pid, :tipo, :delta, :ref, :motivo, :disp, :fecha
            )'
        );
        $ins->execute([
            ':id'     => $id,
            ':pid'    => $productoId,
            ':tipo'   => $tipo,
            ':delta'  => $delta,
            ':ref'    => $referenciaId,
            ':motivo' => $motivo,
            ':disp'   => $dispositivo,
            ':fecha'  => $fecha,
        ]);

        $upd = $pdo->prepare('UPDATE productos SET stock_actual = stock_actual + :delta WHERE id = :pid');
        $upd->execute([':delta' => $delta, ':pid' => $productoId]);

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();
        return [
            'duplicate_ignored' => false,
            'movimiento_id'     => $id,
            'producto'          => producto_obtener($pdo, $productoId),
        ];
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Obtiene un cliente por UUID.
 */
function cliente_obtener(PDO $pdo, string $id): ?array
{
    $stmt = $pdo->prepare('SELECT * FROM clientes WHERE id = :id LIMIT 1');
    $stmt->execute([':id' => $id]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/**
 * Crea o actualiza un cliente para el módulo de fiados sin sobrescribir su saldo_pendiente acumulado.
 */
function cliente_upsert(PDO $pdo, array $data): array
{
    $id = normalize_uuid($data['id'] ?? null);
    $nombre = trim((string) ($data['nombre'] ?? ''));
    if ($nombre === '') {
        throw new InvalidArgumentException('El nombre de la persona es obligatorio.');
    }

    $referencia = trim((string) ($data['referencia'] ?? '')) ?: null;
    $telefono = trim((string) ($data['telefono'] ?? '')) ?: null;
    $limiteCredito = isset($data['limite_credito']) && $data['limite_credito'] !== '' && $data['limite_credito'] !== null
        ? round_money($data['limite_credito'])
        : null;
    $activo = isset($data['activo']) ? ((int) (bool) $data['activo']) : 1;

    $existing = cliente_obtener($pdo, $id);
    if (!$existing) {
        $ins = $pdo->prepare(
            'INSERT INTO clientes (id, nombre, referencia, telefono, limite_credito, saldo_pendiente, activo)
             VALUES (:id, :nombre, :ref, :tel, :lim, 0.00, :activo)'
        );
        $ins->execute([
            ':id'     => $id,
            ':nombre' => $nombre,
            ':ref'    => $referencia,
            ':tel'    => $telefono,
            ':lim'    => $limiteCredito,
            ':activo' => $activo,
        ]);
    } else {
        $upd = $pdo->prepare(
            'UPDATE clientes
             SET nombre = :nombre, referencia = :ref, telefono = :tel, limite_credito = :lim, activo = :activo
             WHERE id = :id'
        );
        $upd->execute([
            ':nombre' => $nombre,
            ':ref'    => $referencia,
            ':tel'    => $telefono,
            ':lim'    => $limiteCredito,
            ':activo' => $activo,
            ':id'     => $id,
        ]);
    }

    rotate_sync_state();
    return cliente_obtener($pdo, $id);
}

/**
 * Registra un adeudo previo al sistema (saldo inicial de libreta) de forma idempotente (UUID),
 * sin afectar inventario ni inflar las ventas del día en reportes.
 */
function cargo_fiado_registrar(PDO $pdo, array $data): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $id = normalize_uuid($data['id'] ?? null);
        $clienteId = normalize_uuid($data['cliente_id'] ?? '');

        $chk = $pdo->prepare('SELECT * FROM cargos_fiado WHERE id = :id LIMIT 1');
        $chk->execute([':id' => $id]);
        $existingCargo = $chk->fetch();
        if ($existingCargo) {
            if ($ownTx) {
                $pdo->commit();
            }
            return [
                'duplicate_ignored' => true,
                'cargo'             => $existingCargo,
                'cliente'           => cliente_obtener($pdo, $clienteId),
            ];
        }

        $cStmt = $pdo->prepare('SELECT * FROM clientes WHERE id = :id FOR UPDATE');
        $cStmt->execute([':id' => $clienteId]);
        $cliente = $cStmt->fetch();
        if (!$cliente) {
            throw new InvalidArgumentException('El cliente indicado no existe.');
        }

        $monto = round_money($data['monto'] ?? 0);
        if ((float) $monto <= 0) {
            throw new InvalidArgumentException('El monto del adeudo previo debe ser mayor a $0.00.');
        }

        $concepto = trim((string) ($data['concepto'] ?? '')) ?: 'Adeudo anterior al sistema';
        $fecha = normalize_datetime($data['fecha'] ?? null);
        $dispositivo = trim((string) ($data['dispositivo_origen'] ?? 'local')) ?: 'local';

        $ins = $pdo->prepare(
            'INSERT INTO cargos_fiado (id, cliente_id, monto, saldo_pendiente, concepto, fecha, dispositivo_origen)
             VALUES (:id, :cid, :monto, :saldo, :concepto, :fecha, :disp)'
        );
        $ins->execute([
            ':id'       => $id,
            ':cid'      => $clienteId,
            ':monto'    => $monto,
            ':saldo'    => $monto,
            ':concepto' => $concepto,
            ':fecha'    => $fecha,
            ':disp'     => $dispositivo,
        ]);

        $pdo->prepare('UPDATE clientes SET saldo_pendiente = saldo_pendiente + :monto WHERE id = :cid')
            ->execute([':monto' => $monto, ':cid' => $clienteId]);

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();

        $chk->execute([':id' => $id]);
        return [
            'duplicate_ignored' => false,
            'cargo'             => $chk->fetch(),
            'cliente'           => cliente_obtener($pdo, $clienteId),
        ];
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Registra un abono a cuenta de fiado de forma idempotente (UUID).
 */
function abono_registrar(PDO $pdo, array $data): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $id = normalize_uuid($data['id'] ?? null);
        $clienteId = normalize_uuid($data['cliente_id'] ?? '');

        $chk = $pdo->prepare('SELECT * FROM abonos_fiado WHERE id = :id LIMIT 1');
        $chk->execute([':id' => $id]);
        $existingAbono = $chk->fetch();
        if ($existingAbono) {
            if ($ownTx) {
                $pdo->commit();
            }
            return [
                'duplicate_ignored' => true,
                'abono'             => $existingAbono,
                'cliente'           => cliente_obtener($pdo, $clienteId),
            ];
        }

        $cStmt = $pdo->prepare('SELECT * FROM clientes WHERE id = :id FOR UPDATE');
        $cStmt->execute([':id' => $clienteId]);
        $cliente = $cStmt->fetch();
        if (!$cliente) {
            throw new InvalidArgumentException('El cliente indicado no existe.');
        }

        $monto = round_money($data['monto'] ?? 0);
        if ((float) $monto <= 0) {
            throw new InvalidArgumentException('El monto del abono debe ser mayor a 0.');
        }

        $ventaId = isset($data['venta_id']) && trim((string) $data['venta_id']) !== ''
            ? normalize_uuid((string) $data['venta_id'])
            : null;
        $notas = trim((string) ($data['notas'] ?? '')) ?: null;
        $fecha = normalize_datetime($data['fecha'] ?? null);
        $dispositivo = trim((string) ($data['dispositivo_origen'] ?? 'local')) ?: 'local';

        $ins = $pdo->prepare(
            'INSERT INTO abonos_fiado (id, cliente_id, venta_id, monto, notas, fecha, dispositivo_origen)
             VALUES (:id, :cid, :vid, :monto, :notas, :fecha, :disp)'
        );
        $ins->execute([
            ':id'    => $id,
            ':cid'   => $clienteId,
            ':vid'   => $ventaId,
            ':monto' => $monto,
            ':notas' => $notas,
            ':fecha' => $fecha,
            ':disp'  => $dispositivo,
        ]);

        // Delta conmutativo sobre el saldo del cliente
        $pdo->prepare('UPDATE clientes SET saldo_pendiente = saldo_pendiente - :monto WHERE id = :cid')
            ->execute([':monto' => $monto, ':cid' => $clienteId]);

        // Aplicar abono a una venta específica o en orden FIFO cronológico (adeudos previos + ventas fiadas)
        $restante = (float) $monto;
        if ($ventaId !== null) {
            $vStmt = $pdo->prepare(
                "SELECT id, saldo_pendiente, fecha_venta AS fecha_orden, created_at
                 FROM ventas
                 WHERE id = :vid AND cliente_id = :cid AND estado <> 'cancelada'
                 FOR UPDATE"
            );
            $vStmt->execute([':vid' => $ventaId, ':cid' => $clienteId]);
            $deudasPendientes = [];
            foreach ($vStmt->fetchAll() as $vp) {
                $deudasPendientes[] = ['origen' => 'venta', 'row' => $vp];
            }
        } else {
            $cfStmt = $pdo->prepare(
                'SELECT id, saldo_pendiente, fecha AS fecha_orden, created_at
                 FROM cargos_fiado
                 WHERE cliente_id = :cid AND saldo_pendiente > 0
                 ORDER BY fecha ASC, created_at ASC
                 FOR UPDATE'
            );
            $cfStmt->execute([':cid' => $clienteId]);

            $vStmt = $pdo->prepare(
                "SELECT id, saldo_pendiente, fecha_venta AS fecha_orden, created_at
                 FROM ventas
                 WHERE cliente_id = :cid AND estado = 'pendiente_pago' AND saldo_pendiente > 0
                 ORDER BY fecha_venta ASC, created_at ASC
                 FOR UPDATE"
            );
            $vStmt->execute([':cid' => $clienteId]);

            $deudasPendientes = [];
            foreach ($cfStmt->fetchAll() as $cf) {
                $deudasPendientes[] = ['origen' => 'cargo', 'row' => $cf];
            }
            foreach ($vStmt->fetchAll() as $vp) {
                $deudasPendientes[] = ['origen' => 'venta', 'row' => $vp];
            }

            usort($deudasPendientes, static function (array $a, array $b): int {
                $cmp = strcmp((string) $a['row']['fecha_orden'], (string) $b['row']['fecha_orden']);
                if ($cmp !== 0) {
                    return $cmp;
                }
                if ($a['origen'] !== $b['origen']) {
                    return $a['origen'] === 'cargo' ? -1 : 1;
                }
                return strcmp((string) $a['row']['created_at'], (string) $b['row']['created_at']);
            });
        }

        foreach ($deudasPendientes as $itemDeuda) {
            if ($restante <= 0.0001) {
                break;
            }
            $entry = $itemDeuda['row'];
            $saldoDeuda = (float) $entry['saldo_pendiente'];
            if ($saldoDeuda <= 0) {
                continue;
            }
            $aplicar = min($restante, $saldoDeuda);
            $nuevoSaldo = round($saldoDeuda - $aplicar, 2);

            if ($itemDeuda['origen'] === 'cargo') {
                $pdo->prepare(
                    'UPDATE cargos_fiado SET saldo_pendiente = :nuevo_saldo WHERE id = :cid_row'
                )->execute([
                    ':nuevo_saldo' => number_format($nuevoSaldo, 2, '.', ''),
                    ':cid_row'     => $entry['id'],
                ]);
            } else {
                $nuevoEstado = $nuevoSaldo <= 0.00 ? 'completada' : 'pendiente_pago';
                $pdo->prepare(
                    'UPDATE ventas
                     SET monto_pagado = monto_pagado + :aplicar,
                         saldo_pendiente = :nuevo_saldo,
                         estado = :estado
                     WHERE id = :vid'
                )->execute([
                    ':aplicar'     => number_format($aplicar, 2, '.', ''),
                    ':nuevo_saldo' => number_format($nuevoSaldo, 2, '.', ''),
                    ':estado'      => $nuevoEstado,
                    ':vid'         => $entry['id'],
                ]);
            }

            $restante = round($restante - $aplicar, 2);
        }

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();

        $chk->execute([':id' => $id]);
        return [
            'duplicate_ignored' => false,
            'abono'             => $chk->fetch(),
            'cliente'           => cliente_obtener($pdo, $clienteId),
        ];
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Obtiene una venta completa con sus detalles y nombre de cliente si aplica.
 */
function venta_obtener(PDO $pdo, string $id): ?array
{
    $stmt = $pdo->prepare(
        'SELECT v.*, c.nombre AS cliente_nombre
         FROM ventas v
         LEFT JOIN clientes c ON c.id = v.cliente_id
         WHERE v.id = :id
         LIMIT 1'
    );
    $stmt->execute([':id' => $id]);
    $venta = $stmt->fetch();
    if (!$venta) {
        return null;
    }

    $dStmt = $pdo->prepare('SELECT * FROM venta_detalles WHERE venta_id = :id ORDER BY id ASC');
    $dStmt->execute([':id' => $id]);
    $venta['detalles'] = $dStmt->fetchAll();

    return $venta;
}

/**
 * Registra una venta (efectivo o fiado) con precios históricos y descuento de inventario idempotente.
 */
function venta_registrar(PDO $pdo, array $data): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $id = normalize_uuid($data['id'] ?? null);

        $existing = venta_obtener($pdo, $id);
        if ($existing) {
            if ($ownTx) {
                $pdo->commit();
            }
            return [
                'duplicate_ignored' => true,
                'venta'             => $existing,
            ];
        }

        $detallesInput = $data['detalles'] ?? [];
        if (!is_array($detallesInput) || count($detallesInput) === 0) {
            throw new InvalidArgumentException('La venta debe incluir al menos un producto.');
        }

        $fechaVenta = normalize_datetime($data['fecha_venta'] ?? null);
        $tipoPago = (string) ($data['tipo_pago'] ?? 'efectivo');
        if (!in_array($tipoPago, ['efectivo', 'fiado'], true)) {
            throw new InvalidArgumentException('tipo_pago debe ser efectivo o fiado.');
        }

        $clienteId = isset($data['cliente_id']) && trim((string) $data['cliente_id']) !== ''
            ? normalize_uuid((string) $data['cliente_id'])
            : null;

        if ($tipoPago === 'fiado') {
            if ($clienteId === null) {
                throw new InvalidArgumentException('Para registrar una venta fiada debes seleccionar a la persona.');
            }
            $cStmt = $pdo->prepare('SELECT id FROM clientes WHERE id = :id FOR UPDATE');
            $cStmt->execute([':id' => $clienteId]);
            if (!$cStmt->fetch()) {
                throw new InvalidArgumentException('El cliente seleccionado para fiado no existe.');
            }
        }

        $dispositivo = trim((string) ($data['dispositivo_origen'] ?? 'local')) ?: 'local';
        $notas = trim((string) ($data['notas'] ?? '')) ?: null;
        $folio = trim((string) ($data['folio'] ?? ''));
        if ($folio === '') {
            $folio = 'V-' . date('Ymd-His', strtotime($fechaVenta)) . '-' . strtoupper(substr($id, 0, 4));
        }

        $lineasPreparadas = [];
        $totalCentavos = 0;

        foreach ($detallesInput as $idx => $item) {
            $prodId = normalize_uuid($item['producto_id'] ?? '');
            $pStmt = $pdo->prepare('SELECT * FROM productos WHERE id = :id FOR UPDATE');
            $pStmt->execute([':id' => $prodId]);
            $prod = $pStmt->fetch();
            if (!$prod) {
                throw new InvalidArgumentException("El producto en la línea " . ($idx + 1) . " no existe.");
            }

            $modalidad = (string) ($item['modalidad_venta'] ?? ($prod['tipo_venta'] === 'peso' ? 'peso' : 'pieza'));
            if (!in_array($modalidad, ['pieza', 'peso'], true)) {
                throw new InvalidArgumentException('modalidad_venta debe ser pieza o peso.');
            }
            if ($prod['tipo_venta'] !== 'ambos' && $prod['tipo_venta'] !== $modalidad) {
                throw new InvalidArgumentException("El producto '{$prod['nombre']}' solo se vende por {$prod['tipo_venta']}.");
            }

            $cantidad = round_qty($item['cantidad'] ?? 0);
            if ((float) $cantidad <= 0) {
                throw new InvalidArgumentException("La cantidad para '{$prod['nombre']}' debe ser mayor a 0.");
            }

            if (isset($item['precio_unitario']) && $item['precio_unitario'] !== '' && $item['precio_unitario'] !== null) {
                $precioUnitario = round_money($item['precio_unitario']);
            } else {
                $resuelto = producto_precio_en_fecha($pdo, $prodId, $modalidad, $fechaVenta);
                if ($resuelto === null) {
                    throw new InvalidArgumentException("No hay precio definido para '{$prod['nombre']}' en modalidad {$modalidad}.");
                }
                $precioUnitario = $resuelto;
            }

            // Si viene subtotal exacto pactado por monto en $ (ej. "$20 de queso"), respetarlo si difiere por < $0.05 de redondeo
            $subtotalCalculado = round(((float) $precioUnitario) * ((float) $cantidad), 2);
            if (isset($item['subtotal']) && $item['subtotal'] !== '' && is_numeric($item['subtotal'])) {
                $subPropuesto = round((float) $item['subtotal'], 2);
                if (abs($subPropuesto - $subtotalCalculado) <= 0.05) {
                    $subtotalCalculado = $subPropuesto;
                }
            }
            $subtotalStr = number_format($subtotalCalculado, 2, '.', '');
            $totalCentavos += (int) round($subtotalCalculado * 100);

            $stockDelta = calculate_stock_delta(
                $modalidad,
                $cantidad,
                (string) $prod['unidad_inventario'],
                $prod['piezas_por_kilo'] !== null ? (string) $prod['piezas_por_kilo'] : null
            );
            $stockDescontado = number_format(abs((float) $stockDelta), 3, '.', '');

            $lineasPreparadas[] = [
                'idx'              => $idx,
                'producto_id'      => $prodId,
                'nombre_producto'  => trim((string) ($item['nombre_producto'] ?? $prod['nombre'])) ?: $prod['nombre'],
                'modalidad_venta'  => $modalidad,
                'precio_unitario'  => $precioUnitario,
                'cantidad'         => $cantidad,
                'subtotal'         => $subtotalStr,
                'stock_delta'      => $stockDelta,
                'stock_descontado' => $stockDescontado,
            ];
        }

        $total = number_format($totalCentavos / 100, 2, '.', '');

        if ($tipoPago === 'efectivo') {
            $efectivoRecibidoRaw = isset($data['efectivo_recibido']) && $data['efectivo_recibido'] !== ''
                ? round((float) $data['efectivo_recibido'], 2)
                : ($totalCentavos / 100);
            if ($efectivoRecibidoRaw + 0.001 < ($totalCentavos / 100)) {
                throw new InvalidArgumentException('El efectivo recibido es menor al total de la venta.');
            }
            $cambio = round($efectivoRecibidoRaw - ($totalCentavos / 100), 2);
            $efectivoRecibido = number_format($efectivoRecibidoRaw, 2, '.', '');
            $cambioEntregado = number_format($cambio, 2, '.', '');
            $montoPagado = $total;
            $saldoPendiente = '0.00';
            $estado = 'completada';
        } else {
            // Fiado: puede dejar pago inicial parcial o $0.00
            $pagoInicialRaw = isset($data['pago_inicial']) && $data['pago_inicial'] !== ''
                ? round((float) $data['pago_inicial'], 2)
                : (isset($data['monto_pagado']) && $data['monto_pagado'] !== '' ? round((float) $data['monto_pagado'], 2) : 0.00);
            if ($pagoInicialRaw < 0 || $pagoInicialRaw > ($totalCentavos / 100)) {
                throw new InvalidArgumentException('El pago inicial en fiado debe estar entre 0 y el total de la venta.');
            }
            $saldoRaw = round(($totalCentavos / 100) - $pagoInicialRaw, 2);
            $efectivoRecibido = number_format($pagoInicialRaw, 2, '.', '');
            $cambioEntregado = '0.00';
            $montoPagado = number_format($pagoInicialRaw, 2, '.', '');
            $saldoPendiente = number_format($saldoRaw, 2, '.', '');
            $estado = $saldoRaw > 0.00 ? 'pendiente_pago' : 'completada';
        }

        $insVenta = $pdo->prepare(
            'INSERT INTO ventas (
                id, folio, cliente_id, fecha_venta, total, tipo_pago,
                efectivo_recibido, cambio_entregado, monto_pagado, saldo_pendiente,
                estado, notas, dispositivo_origen
            ) VALUES (
                :id, :folio, :cid, :fecha, :total, :tp,
                :erec, :cambio, :mpag, :saldo,
                :estado, :notas, :disp
            )'
        );
        $insVenta->execute([
            ':id'     => $id,
            ':folio'  => $folio,
            ':cid'    => $clienteId,
            ':fecha'  => $fechaVenta,
            ':total'  => $total,
            ':tp'     => $tipoPago,
            ':erec'   => $efectivoRecibido,
            ':cambio' => $cambioEntregado,
            ':mpag'   => $montoPagado,
            ':saldo'  => $saldoPendiente,
            ':estado' => $estado,
            ':notas'  => $notas,
            ':disp'   => $dispositivo,
        ]);

        $insDet = $pdo->prepare(
            'INSERT INTO venta_detalles (
                venta_id, producto_id, nombre_producto, modalidad_venta,
                precio_unitario, cantidad, subtotal, stock_descontado
            ) VALUES (
                :vid, :pid, :nom, :mod, :pu, :cant, :sub, :sdesc
            )'
        );

        foreach ($lineasPreparadas as $ln) {
            $insDet->execute([
                ':vid'   => $id,
                ':pid'   => $ln['producto_id'],
                ':nom'   => $ln['nombre_producto'],
                ':mod'   => $ln['modalidad_venta'],
                ':pu'    => $ln['precio_unitario'],
                ':cant'  => $ln['cantidad'],
                ':sub'   => $ln['subtotal'],
                ':sdesc' => $ln['stock_descontado'],
            ]);

            if ((float) $ln['stock_delta'] != 0.0) {
                $movId = deterministic_uuid('venta:' . $id . ':' . $ln['idx']);
                inventario_aplicar_movimiento($pdo, [
                    'id'                 => $movId,
                    'producto_id'        => $ln['producto_id'],
                    'tipo'               => 'venta',
                    'cantidad_delta'     => $ln['stock_delta'],
                    'referencia_id'      => $id,
                    'motivo'             => "Venta {$folio}",
                    'dispositivo_origen' => $dispositivo,
                    'fecha'              => $fechaVenta,
                ]);
            }
        }

        if ($tipoPago === 'fiado' && $clienteId !== null && (float) $saldoPendiente > 0) {
            $pdo->prepare('UPDATE clientes SET saldo_pendiente = saldo_pendiente + :saldo WHERE id = :cid')
                ->execute([':saldo' => $saldoPendiente, ':cid' => $clienteId]);
        }

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();
        return [
            'duplicate_ignored' => false,
            'venta'             => venta_obtener($pdo, $id),
        ];
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Cancela una venta revirtiendo el stock descontado y el saldo pendiente de fiado.
 */
function venta_cancelar(PDO $pdo, string $ventaId, string $motivo = 'Cancelación de venta', string $dispositivo = 'local'): array
{
    $ownTx = !$pdo->inTransaction();
    if ($ownTx) {
        $pdo->beginTransaction();
    }

    try {
        $vStmt = $pdo->prepare('SELECT * FROM ventas WHERE id = :id FOR UPDATE');
        $vStmt->execute([':id' => $ventaId]);
        $venta = $vStmt->fetch();
        if (!$venta) {
            throw new InvalidArgumentException('La venta a cancelar no existe.');
        }

        if ($venta['estado'] === 'cancelada') {
            if ($ownTx) {
                $pdo->commit();
            }
            return [
                'duplicate_ignored' => true,
                'venta'             => venta_obtener($pdo, $ventaId),
            ];
        }

        $dStmt = $pdo->prepare('SELECT * FROM venta_detalles WHERE venta_id = :id');
        $dStmt->execute([':id' => $ventaId]);
        $detalles = $dStmt->fetchAll();

        foreach ($detalles as $idx => $det) {
            if ((float) $det['stock_descontado'] > 0) {
                $movId = deterministic_uuid('cancel:' . $ventaId . ':' . $idx);
                inventario_aplicar_movimiento($pdo, [
                    'id'                 => $movId,
                    'producto_id'        => $det['producto_id'],
                    'tipo'               => 'cancelacion',
                    'cantidad_delta'     => $det['stock_descontado'],
                    'referencia_id'      => $ventaId,
                    'motivo'             => "{$motivo} ({$venta['folio']})",
                    'dispositivo_origen' => $dispositivo,
                    'fecha'              => date('Y-m-d H:i:s'),
                ]);
            }
        }

        if ($venta['tipo_pago'] === 'fiado' && $venta['cliente_id'] !== null && (float) $venta['saldo_pendiente'] > 0) {
            $pdo->prepare('UPDATE clientes SET saldo_pendiente = saldo_pendiente - :saldo WHERE id = :cid')
                ->execute([
                    ':saldo' => $venta['saldo_pendiente'],
                    ':cid'   => $venta['cliente_id'],
                ]);
        }

        $pdo->prepare(
            "UPDATE ventas SET estado = 'cancelada', saldo_pendiente = 0.00, notas = :notas WHERE id = :id"
        )->execute([
            ':notas' => trim(($venta['notas'] ? $venta['notas'] . ' | ' : '') . $motivo),
            ':id'    => $ventaId,
        ]);

        if ($ownTx) {
            $pdo->commit();
        }
        rotate_sync_state();
        return [
            'duplicate_ignored' => false,
            'venta'             => venta_obtener($pdo, $ventaId),
        ];
    } catch (Throwable $e) {
        if ($ownTx && $pdo->inTransaction()) {
            $pdo->rollBack();
        }
        throw $e;
    }
}

/**
 * Estado de cuenta completo de un cliente (datos, ventas fiadas con detalles históricos y abonos).
 */
function cliente_estado_cuenta(PDO $pdo, string $clienteId): array
{
    $cliente = cliente_obtener($pdo, $clienteId);
    if (!$cliente) {
        throw new InvalidArgumentException('El cliente no existe.');
    }

    $vStmt = $pdo->prepare(
        "SELECT * FROM ventas WHERE cliente_id = :cid ORDER BY fecha_venta DESC, created_at DESC LIMIT 100"
    );
    $vStmt->execute([':cid' => $clienteId]);
    $ventas = $vStmt->fetchAll();

    if ($ventas) {
        $ids = array_column($ventas, 'id');
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $dStmt = $pdo->prepare("SELECT * FROM venta_detalles WHERE venta_id IN ({$placeholders}) ORDER BY id ASC");
        $dStmt->execute($ids);
        $porVenta = [];
        foreach ($dStmt->fetchAll() as $d) {
            $porVenta[$d['venta_id']][] = $d;
        }
        foreach ($ventas as &$v) {
            $v['detalles'] = $porVenta[$v['id']] ?? [];
        }
        unset($v);
    }

    $cfStmt = $pdo->prepare(
        'SELECT * FROM cargos_fiado WHERE cliente_id = :cid ORDER BY fecha DESC, created_at DESC LIMIT 100'
    );
    $cfStmt->execute([':cid' => $clienteId]);

    $aStmt = $pdo->prepare(
        'SELECT * FROM abonos_fiado WHERE cliente_id = :cid ORDER BY fecha DESC, created_at DESC LIMIT 100'
    );
    $aStmt->execute([':cid' => $clienteId]);

    return [
        'cliente' => $cliente,
        'cargos'  => $cfStmt->fetchAll(),
        'ventas'  => $ventas,
        'abonos'  => $aStmt->fetchAll(),
    ];
}

/**
 * Reporte consolidado de ventas, ingresos en efectivo (ventas + abonos) y cuentas por cobrar en un rango.
 */
function reporte_obtener(PDO $pdo, string $desdeFecha, string $hastaFecha): array
{
    $desde = substr(trim($desdeFecha), 0, 10) . ' 00:00:00';
    $hasta = substr(trim($hastaFecha), 0, 10) . ' 23:59:59';

    // Totales de ventas no canceladas en el rango
    $resStmt = $pdo->prepare(
        "SELECT
            COUNT(*) AS num_ventas,
            COALESCE(SUM(total), 0.00) AS total_vendido,
            COALESCE(SUM(efectivo_recibido - cambio_entregado), 0.00) AS efectivo_en_ventas,
            COALESCE(SUM(CASE WHEN tipo_pago = 'fiado' THEN total - (efectivo_recibido - cambio_entregado) ELSE 0.00 END), 0.00) AS fiado_otorgado,
            COALESCE(SUM(saldo_pendiente), 0.00) AS fiado_pendiente_periodo
         FROM ventas
         WHERE fecha_venta BETWEEN :desde AND :hasta
           AND estado <> 'cancelada'"
    );
    $resStmt->execute([':desde' => $desde, ':hasta' => $hasta]);
    $res = $resStmt->fetch() ?: [];

    // Abonos cobrados en el rango
    $abStmt = $pdo->prepare(
        'SELECT COUNT(*) AS num_abonos, COALESCE(SUM(monto), 0.00) AS efectivo_abonos
         FROM abonos_fiado
         WHERE fecha BETWEEN :desde AND :hasta'
    );
    $abStmt->execute([':desde' => $desde, ':hasta' => $hasta]);
    $ab = $abStmt->fetch() ?: [];

    $numVentas = (int) ($res['num_ventas'] ?? 0);
    $totalVendido = (float) ($res['total_vendido'] ?? 0);
    $efectivoVentas = (float) ($res['efectivo_en_ventas'] ?? 0);
    $efectivoAbonos = (float) ($ab['efectivo_abonos'] ?? 0);
    $efectivoCaja = round($efectivoVentas + $efectivoAbonos, 2);

    // Productos más vendidos del periodo respetando su precio histórico real
    $topStmt = $pdo->prepare(
        "SELECT
            vd.producto_id,
            vd.nombre_producto,
            vd.modalidad_venta,
            SUM(vd.cantidad) AS cantidad_total,
            SUM(vd.subtotal) AS importe_total
         FROM venta_detalles vd
         INNER JOIN ventas v ON v.id = vd.venta_id
         WHERE v.fecha_venta BETWEEN :desde AND :hasta
           AND v.estado <> 'cancelada'
         GROUP BY vd.producto_id, vd.nombre_producto, vd.modalidad_venta
         ORDER BY importe_total DESC
         LIMIT 20"
    );
    $topStmt->execute([':desde' => $desde, ':hasta' => $hasta]);

    // Listado de ventas del rango con sus renglones
    $vListStmt = $pdo->prepare(
        'SELECT v.*, c.nombre AS cliente_nombre
         FROM ventas v
         LEFT JOIN clientes c ON c.id = v.cliente_id
         WHERE v.fecha_venta BETWEEN :desde AND :hasta
         ORDER BY v.fecha_venta DESC, v.created_at DESC
         LIMIT 200'
    );
    $vListStmt->execute([':desde' => $desde, ':hasta' => $hasta]);
    $ventas = $vListStmt->fetchAll();

    if ($ventas) {
        $ids = array_column($ventas, 'id');
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $dStmt = $pdo->prepare("SELECT * FROM venta_detalles WHERE venta_id IN ({$placeholders}) ORDER BY id ASC");
        $dStmt->execute($ids);
        $porVenta = [];
        foreach ($dStmt->fetchAll() as $d) {
            $porVenta[$d['venta_id']][] = $d;
        }
        foreach ($ventas as &$v) {
            $v['detalles'] = $porVenta[$v['id']] ?? [];
        }
        unset($v);
    }

    // Saldo total global por cobrar en toda la tienda
    $carteraTotal = (float) $pdo->query('SELECT COALESCE(SUM(saldo_pendiente), 0.00) FROM clientes WHERE activo = 1')->fetchColumn();

    return [
        'rango' => [
            'desde' => substr($desde, 0, 10),
            'hasta' => substr($hasta, 0, 10),
        ],
        'resumen' => [
            'num_ventas'              => $numVentas,
            'total_vendido'           => number_format($totalVendido, 2, '.', ''),
            'ticket_promedio'         => number_format($numVentas > 0 ? ($totalVendido / $numVentas) : 0, 2, '.', ''),
            'efectivo_en_ventas'      => number_format($efectivoVentas, 2, '.', ''),
            'num_abonos'              => (int) ($ab['num_abonos'] ?? 0),
            'efectivo_abonos'         => number_format($efectivoAbonos, 2, '.', ''),
            'efectivo_total_caja'     => number_format($efectivoCaja, 2, '.', ''),
            'fiado_otorgado'          => number_format((float) ($res['fiado_otorgado'] ?? 0), 2, '.', ''),
            'fiado_pendiente_periodo' => number_format((float) ($res['fiado_pendiente_periodo'] ?? 0), 2, '.', ''),
            'cartera_fiado_global'    => number_format($carteraTotal, 2, '.', ''),
        ],
        'productos_vendidos' => $topStmt->fetchAll(),
        'ventas'             => $ventas,
    ];
}
