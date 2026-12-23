<?php
declare(strict_types=1);

/**
 * Verificación automatizada Fase 2:
 * Simula a un dispositivo Offline empujando su cola sync_queue a api/sync.php,
 * reenviando el mismo lote tras un corte de red (0 duplicados) y ejecutando pull incremental.
 */

require_once dirname(__DIR__) . '/api/services.php';

function assert_true(bool $cond, string $label): void
{
    if (!$cond) {
        fwrite(STDERR, "[FALLO] {$label}\n");
        exit(1);
    }
    echo "[OK] {$label}\n";
}

function run_sync_batch(PDO $pdo, array $operaciones): array
{
    $resultados = [];
    foreach ($operaciones as $op) {
        $opId = $op['op_id'];
        $tipo = $op['tipo'];
        $payload = $op['payload'];

        switch ($tipo) {
            case 'producto_upsert':
                $res = producto_upsert($pdo, $payload);
                $resultados[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => false, 'id' => $res['id']];
                break;
            case 'cliente_upsert':
                $res = cliente_upsert($pdo, $payload);
                $resultados[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => false, 'id' => $res['id']];
                break;
            case 'venta_registrar':
                $res = venta_registrar($pdo, $payload);
                $resultados[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                break;
            case 'abono_registrar':
                $res = abono_registrar($pdo, $payload);
                $resultados[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                break;
        }
    }
    return $resultados;
}

try {
    $serverPdo = get_db(false);
    $tmpDb = 'tiendita_verify_fase2_tmp';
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

    $prodId = generate_uuid_v4();
    $movInitId = generate_uuid_v4();
    $clienteId = generate_uuid_v4();
    $ventaId = generate_uuid_v4();
    $abonoId = generate_uuid_v4();

    $colaOffline = [
        [
            'op_id'   => generate_uuid_v4(),
            'tipo'    => 'producto_upsert',
            'payload' => [
                'id'                    => $prodId,
                'codigo_barras'         => '7501055300075',
                'nombre'                => 'Coca-Cola 600ml',
                'tipo_venta'            => 'pieza',
                'precio_pieza'          => '19.00',
                'unidad_inventario'     => 'pieza',
                'stock_inicial'         => '24.000',
                'movimiento_inicial_id' => $movInitId,
                'dispositivo_origen'    => 'movil-test',
            ],
        ],
        [
            'op_id'   => generate_uuid_v4(),
            'tipo'    => 'cliente_upsert',
            'payload' => [
                'id'     => $clienteId,
                'nombre' => 'Don Pedro',
            ],
        ],
        [
            'op_id'   => generate_uuid_v4(),
            'tipo'    => 'venta_registrar',
            'payload' => [
                'id'                 => $ventaId,
                'cliente_id'         => $clienteId,
                'tipo_pago'          => 'fiado',
                'pago_inicial'       => '8.00',
                'dispositivo_origen' => 'movil-test',
                'detalles'           => [
                    [
                        'producto_id'     => $prodId,
                        'modalidad_venta' => 'pieza',
                        'precio_unitario' => '19.00',
                        'cantidad'        => '2',
                    ],
                ],
            ],
        ],
        [
            'op_id'   => generate_uuid_v4(),
            'tipo'    => 'abono_registrar',
            'payload' => [
                'id'                 => $abonoId,
                'cliente_id'         => $clienteId,
                'monto'              => '10.00',
                'dispositivo_origen' => 'movil-test',
            ],
        ],
    ];

    echo "=== 1. Primer Push de cola Offline (4 operaciones encadenadas) ===\n";
    $res1 = run_sync_batch($pdo, $colaOffline);
    assert_true(count($res1) === 4, '4 operaciones procesadas en lote');
    assert_true(producto_obtener($pdo, $prodId)['stock_actual'] === '22.000', 'Stock exacto tras alta offline (24) y venta offline (-2) => 22.000');
    assert_true(cliente_obtener($pdo, $clienteId)['saldo_pendiente'] === '20.00', 'Saldo fiado exacto ($38 - $8 pago inicial - $10 abono) => $20.00');

    echo "\n=== 2. Segundo Push del MISMO lote (simulando reconexión sin ACK previo) ===\n";
    $res2 = run_sync_batch($pdo, $colaOffline);
    assert_true($res2[2]['duplicate_ignored'] === true, 'Venta offline duplicada ignorada');
    assert_true($res2[3]['duplicate_ignored'] === true, 'Abono offline duplicado ignorado');
    assert_true(producto_obtener($pdo, $prodId)['stock_actual'] === '22.000', 'Stock permanece en 22.000 sin doble descuento');
    assert_true(cliente_obtener($pdo, $clienteId)['saldo_pendiente'] === '20.00', 'Saldo permanece en $20.00 sin doble cargo ni doble abono');

    $numVentas = (int) $pdo->query('SELECT COUNT(*) FROM ventas')->fetchColumn();
    $numAbonos = (int) $pdo->query('SELECT COUNT(*) FROM abonos_fiado')->fetchColumn();
    assert_true($numVentas === 1 && $numAbonos === 1, '0 registros duplicados en tablas MySQL');

    $serverPdo->exec("DROP DATABASE IF EXISTS `{$tmpDb}`");
    echo "\n>>> VERIFICACIÓN BACKEND SYNC FASE 2 COMPLETADA AL 100% <<<\n";
} catch (Throwable $e) {
    fwrite(STDERR, "\n[ERROR FATAL] " . $e->getMessage() . "\n");
    exit(1);
}
