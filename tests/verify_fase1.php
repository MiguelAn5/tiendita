<?php
declare(strict_types=1);

require_once dirname(__DIR__) . '/api/services.php';

function assert_eq($actual, $expected, string $label): void
{
    if ((string) $actual !== (string) $expected) {
        fwrite(STDERR, "[FALLO] {$label}: esperado '{$expected}', obtenido '{$actual}'\n");
        exit(1);
    }
    echo "[OK] {$label} => {$actual}\n";
}

try {
    echo "=== 0. Instalando esquema limpio en base principal (tiendita_db) ===\n";
    ensure_schema_installed();
    echo "[OK] Esquema instalado en tiendita_db\n\n";

    // Conectar a BD temporal aislada para no ensuciar tiendita_db
    $serverPdo = get_db(false);
    $tmpDb = 'tiendita_verify_tmp';
    $serverPdo->exec("DROP DATABASE IF EXISTS `{$tmpDb}`");
    $serverPdo->exec("CREATE DATABASE `{$tmpDb}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");

    $cfg = require dirname(__DIR__) . '/api/config.php';
    $dsn = sprintf('mysql:host=%s;port=%d;dbname=%s;charset=utf8mb4', $cfg['db_host'], $cfg['db_port'], $tmpDb);
    $pdo = new PDO($dsn, $cfg['db_user'], $cfg['db_pass'], [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
    ]);
    $pdo->exec("SET time_zone = '-06:00'");

    $sql = (string) file_get_contents(dirname(__DIR__) . '/sql/schema.sql');
    foreach (array_filter(array_map('trim', explode(';', $sql))) as $stmt) {
        if ($stmt === '' || stripos($stmt, 'CREATE DATABASE') === 0 || stripos($stmt, 'USE ') === 0) {
            continue;
        }
        $pdo->exec($stmt);
    }

    echo "=== 1. Alta de producto modalidad AMBOS (pieza + peso) ===\n";
    $prodId = generate_uuid_v4();
    $prod = producto_upsert($pdo, [
        'id'                => $prodId,
        'codigo_barras'     => '7501000111222',
        'nombre'            => 'Salchicha Viena',
        'categoria'         => 'Cremería',
        'tipo_venta'        => 'ambos',
        'precio_pieza'      => '3.50',
        'precio_kilo'       => '68.00',
        'unidad_inventario' => 'kg',
        'piezas_por_kilo'   => '20.000',
        'stock_inicial'     => '10.000',
        'stock_minimo'      => '2.000',
        'fecha_vigencia'    => '2026-12-01 08:00:00',
    ]);
    assert_eq($prod['stock_actual'], '10.000', 'Stock inicial en kg');
    assert_eq(count($prod['historial_precios']), 2, 'Registros iniciales en historial_precios');

    echo "\n=== 2. Venta con precio histórico y cambio posterior de precios ===\n";
    $venta1Id = generate_uuid_v4();
    $resV1 = venta_registrar($pdo, [
        'id'          => $venta1Id,
        'fecha_venta' => '2026-12-05 12:00:00',
        'tipo_pago'   => 'efectivo',
        'detalles'    => [
            [
                'producto_id'     => $prodId,
                'modalidad_venta' => 'pieza',
                'cantidad'        => '4',
            ],
        ],
    ]);
    assert_eq($resV1['venta']['total'], '14.00', 'Total venta 1 (4 piezas x $3.50)');
    assert_eq(producto_obtener($pdo, $prodId)['stock_actual'], '9.800', 'Stock tras vender 4 piezas (0.200 kg)');

    // Subir precio el 15 de diciembre
    producto_upsert($pdo, [
        'id'                => $prodId,
        'codigo_barras'     => '7501000111222',
        'nombre'            => 'Salchicha Viena',
        'categoria'         => 'Cremería',
        'tipo_venta'        => 'ambos',
        'precio_pieza'      => '4.00',
        'precio_kilo'       => '76.00',
        'unidad_inventario' => 'kg',
        'piezas_por_kilo'   => '20.000',
        'stock_minimo'      => '2.000',
        'fecha_vigencia'    => '2026-12-15 09:00:00',
    ]);

    $v1Reload = venta_obtener($pdo, $venta1Id);
    assert_eq($v1Reload['detalles'][0]['precio_unitario'], '3.50', 'Ticket antiguo conserva precio $3.50');
    assert_eq(producto_precio_en_fecha($pdo, $prodId, 'pieza', '2026-12-10 10:00:00'), '3.50', 'Precio consultado al 10-dic');
    assert_eq(producto_precio_en_fecha($pdo, $prodId, 'pieza', '2026-12-20 10:00:00'), '4.00', 'Precio consultado al 20-dic');
    assert_eq(producto_precio_en_fecha($pdo, $prodId, 'peso', '2026-12-10 10:00:00'), '68.00', 'Precio kilo al 10-dic');
    assert_eq(producto_precio_en_fecha($pdo, $prodId, 'peso', '2026-12-20 10:00:00'), '76.00', 'Precio kilo al 20-dic');

    echo "\n=== 3. Venta mixta en Fiado con pago parcial, Abono y Reporte de Caja ===\n";
    $clienteId = generate_uuid_v4();
    cliente_upsert($pdo, [
        'id'         => $clienteId,
        'nombre'     => 'Doña María',
        'referencia' => 'Casa azul esquina',
    ]);

    $venta2Id = generate_uuid_v4();
    $resV2 = venta_registrar($pdo, [
        'id'           => $venta2Id,
        'cliente_id'   => $clienteId,
        'fecha_venta'  => '2026-12-20 14:00:00',
        'tipo_pago'    => 'fiado',
        'pago_inicial' => '18.00',
        'detalles'     => [
            [
                'producto_id'     => $prodId,
                'modalidad_venta' => 'peso',
                'cantidad'        => '0.500', // $38.00
            ],
            [
                'producto_id'     => $prodId,
                'modalidad_venta' => 'pieza',
                'cantidad'        => '5',     // $20.00 (0.250 kg)
            ],
        ],
    ]);
    assert_eq($resV2['venta']['total'], '58.00', 'Total venta fiada ($38 + $20)');
    assert_eq($resV2['venta']['saldo_pendiente'], '40.00', 'Saldo pendiente tras dejar $18');
    assert_eq(producto_obtener($pdo, $prodId)['stock_actual'], '9.050', 'Stock tras descontar 0.750 kg');
    assert_eq(cliente_obtener($pdo, $clienteId)['saldo_pendiente'], '40.00', 'Deuda acumulada de Doña María');

    $abonoId = generate_uuid_v4();
    abono_registrar($pdo, [
        'id'         => $abonoId,
        'cliente_id' => $clienteId,
        'monto'      => '25.00',
        'fecha'      => '2026-12-21 11:00:00',
        'notas'      => 'Abono en efectivo',
    ]);
    assert_eq(cliente_obtener($pdo, $clienteId)['saldo_pendiente'], '15.00', 'Deuda tras abono de $25');
    assert_eq(venta_obtener($pdo, $venta2Id)['saldo_pendiente'], '15.00', 'Saldo en ticket tras abono FIFO');

    $rep = reporte_obtener($pdo, '2026-12-20', '2026-12-21');
    assert_eq($rep['resumen']['total_vendido'], '58.00', 'Reporte: total vendido periodo');
    assert_eq($rep['resumen']['efectivo_en_ventas'], '18.00', 'Reporte: efectivo cobrado al vender');
    assert_eq($rep['resumen']['efectivo_abonos'], '25.00', 'Reporte: efectivo de abonos');
    assert_eq($rep['resumen']['efectivo_total_caja'], '43.00', 'Reporte: cuadre exacto de efectivo en caja ($18 + $25)');

    echo "\n=== 4. Idempotencia Offline (Reenvío de mismos UUIDs) ===\n";
    $dupVenta = venta_registrar($pdo, [
        'id'           => $venta2Id,
        'cliente_id'   => $clienteId,
        'tipo_pago'    => 'fiado',
        'detalles'     => [['producto_id' => $prodId, 'modalidad_venta' => 'pieza', 'cantidad' => '5']],
    ]);
    $dupAbono = abono_registrar($pdo, [
        'id'         => $abonoId,
        'cliente_id' => $clienteId,
        'monto'      => '25.00',
    ]);
    assert_eq($dupVenta['duplicate_ignored'] ? '1' : '0', '1', 'Reenvío de venta ignorado sin duplicar');
    assert_eq($dupAbono['duplicate_ignored'] ? '1' : '0', '1', 'Reenvío de abono ignorado sin duplicar');
    assert_eq(producto_obtener($pdo, $prodId)['stock_actual'], '9.050', 'Stock intacto tras reenvío offline');
    assert_eq(cliente_obtener($pdo, $clienteId)['saldo_pendiente'], '15.00', 'Deuda intacta tras reenvío offline');

    echo "\n=== 5. Cancelación de venta revirtiendo stock y saldo pendiente ===\n";
    venta_cancelar($pdo, $venta2Id, 'Prueba de cancelación');
    assert_eq(producto_obtener($pdo, $prodId)['stock_actual'], '9.800', 'Stock restaurado (+0.750 kg)');
    assert_eq(cliente_obtener($pdo, $clienteId)['saldo_pendiente'], '0.00', 'Saldo pendiente perdonado al cancelar');

    $serverPdo->exec("DROP DATABASE IF EXISTS `{$tmpDb}`");
    echo "\n>>> VERIFICACIÓN FASE 1 COMPLETADA AL 100% SIN ERRORES <<<\n";
} catch (Throwable $e) {
    fwrite(STDERR, "\n[ERROR FATAL] " . $e->getMessage() . "\n" . $e->getTraceAsString() . "\n");
    exit(1);
}
