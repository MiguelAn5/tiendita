<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    $body = $method === 'POST' ? read_json_body() : [];

    $since = isset($body['since']) ? (string) $body['since'] : (string) ($_GET['since'] ?? '');
    $clientToken = trim((string) ($body['sync_token'] ?? $_GET['sync_token'] ?? ''));
    $forceCheck = !empty($body['force_check']) || !empty($_GET['force_check']);
    $operaciones = ($method === 'POST' && isset($body['operaciones']) && is_array($body['operaciones']))
        ? $body['operaciones']
        : [];

    // RUTA RÁPIDA HÍBRIDA (0 conexiones y 0 consultas a TiDB/MySQL):
    // Si el dispositivo no trae operaciones pendientes, ya tiene un punto incremental `since`
    // y su `sync_token` coincide con el estado actual del servidor, responder en < 1 ms sin tocar la BD.
    if (count($operaciones) === 0 && !$forceCheck && trim($since) !== '' && $clientToken !== '') {
        $cachedState = get_sync_state();
        if ($cachedState !== null && hash_equals((string) $cachedState['token'], $clientToken)) {
            json_response([
                'ok'           => true,
                'unchanged'    => true,
                'sync_token'   => $cachedState['token'],
                'server_time'  => date('Y-m-d H:i:s'),
                'push_results' => [],
            ]);
        }
    }

    ensure_schema_installed();
    $pdo = get_db(true);

    $resultadosPush = [];
    if (count($operaciones) > 0) {
        foreach ($operaciones as $op) {
            $opId = (string) ($op['op_id'] ?? generate_uuid_v4());
            $tipo = (string) ($op['tipo'] ?? '');
            $payload = is_array($op['payload'] ?? null) ? $op['payload'] : [];

            try {
                switch ($tipo) {
                    case 'producto_upsert':
                        $res = producto_upsert($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => false, 'id' => $res['id']];
                        break;

                    case 'inventario_movimiento':
                        $res = inventario_aplicar_movimiento($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                        break;

                    case 'cliente_upsert':
                        $res = cliente_upsert($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => false, 'id' => $res['id']];
                        break;

                    case 'cargo_fiado_registrar':
                        $res = cargo_fiado_registrar($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                        break;

                    case 'abono_registrar':
                        $res = abono_registrar($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                        break;

                    case 'venta_registrar':
                        $res = venta_registrar($pdo, $payload);
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                        break;

                    case 'venta_cancelar':
                        $res = venta_cancelar(
                            $pdo,
                            normalize_uuid($payload['id'] ?? ''),
                            (string) ($payload['motivo'] ?? 'Cancelación sincronizada'),
                            (string) ($payload['dispositivo_origen'] ?? 'sync')
                        );
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => true, 'duplicate_ignored' => $res['duplicate_ignored']];
                        break;

                    default:
                        $resultadosPush[] = ['op_id' => $opId, 'ok' => false, 'error' => "Operación desconocida: {$tipo}"];
                }
            } catch (Throwable $opErr) {
                $resultadosPush[] = [
                    'op_id' => $opId,
                    'ok'    => false,
                    'error' => $opErr->getMessage(),
                ];
            }
        }
    }

    $serverTime = date('Y-m-d H:i:s');
    $hasSince = trim($since) !== '' && strtotime($since) !== false;
    // Margen de 2 segundos para evitar pérdida por transacciones concurrentes en el mismo segundo en TiDB
    $sinceNorm = $hasSince ? date('Y-m-d H:i:s', max(0, strtotime($since) - 2)) : null;

    if ($sinceNorm !== null) {
        $pStmt = $pdo->prepare('SELECT * FROM productos WHERE updated_at >= :since ORDER BY nombre ASC');
        $pStmt->execute([':since' => $sinceNorm]);
        $productos = $pStmt->fetchAll();

        $cStmt = $pdo->prepare('SELECT * FROM clientes WHERE updated_at >= :since ORDER BY nombre ASC');
        $cStmt->execute([':since' => $sinceNorm]);
        $clientes = $cStmt->fetchAll();

        $vStmt = $pdo->prepare('SELECT * FROM ventas WHERE updated_at >= :since ORDER BY fecha_venta DESC LIMIT 300');
        $vStmt->execute([':since' => $sinceNorm]);
        $ventas = $vStmt->fetchAll();

        $aStmt = $pdo->prepare('SELECT * FROM abonos_fiado WHERE created_at >= :since ORDER BY fecha DESC LIMIT 300');
        $aStmt->execute([':since' => $sinceNorm]);
        $abonos = $aStmt->fetchAll();

        $cfStmt = $pdo->prepare('SELECT * FROM cargos_fiado WHERE updated_at >= :since ORDER BY fecha DESC LIMIT 300');
        $cfStmt->execute([':since' => $sinceNorm]);
        $cargosFiado = $cfStmt->fetchAll();

        $hStmt = $pdo->prepare('SELECT * FROM historial_precios WHERE vigente_desde >= :since OR vigente_hasta >= :since2 ORDER BY id ASC');
        $hStmt->execute([':since' => $sinceNorm, ':since2' => $sinceNorm]);
        $historialPrecios = $hStmt->fetchAll();
    } else {
        $productos = $pdo->query('SELECT * FROM productos ORDER BY nombre ASC')->fetchAll();
        $clientes = $pdo->query('SELECT * FROM clientes ORDER BY nombre ASC')->fetchAll();
        $ventas = $pdo->query('SELECT * FROM ventas ORDER BY fecha_venta DESC LIMIT 300')->fetchAll();
        $abonos = $pdo->query('SELECT * FROM abonos_fiado ORDER BY fecha DESC LIMIT 300')->fetchAll();
        $cargosFiado = $pdo->query('SELECT * FROM cargos_fiado ORDER BY fecha DESC LIMIT 300')->fetchAll();
        $historialPrecios = $pdo->query('SELECT * FROM historial_precios ORDER BY id ASC LIMIT 1000')->fetchAll();
    }

    if ($ventas) {
        $ids = array_column($ventas, 'id');
        $ph = implode(',', array_fill(0, count($ids), '?'));
        $dStmt = $pdo->prepare("SELECT * FROM venta_detalles WHERE venta_id IN ({$ph}) ORDER BY id ASC");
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

    // Evitar 4 escaneos SELECT COUNT(*) completos en TiDB:
    // Si ya vinieron filas, sabemos en memoria que la BD no está vacía; si vinieron 0 deltas, 1 solo EXISTS con LIMIT 1 basta.
    $hasPulledRows = count($productos) > 0 || count($clientes) > 0 || count($ventas) > 0 || count($abonos) > 0 || count($cargosFiado) > 0;
    if ($hasPulledRows) {
        $serverCounts = [
            'productos' => max(1, count($productos)),
            'clientes'  => max(count($clientes), count($cargosFiado) > 0 ? 1 : 0),
            'ventas'    => count($ventas),
            'abonos'    => count($abonos),
            'cargos'    => count($cargosFiado),
        ];
    } else {
        $existsRow = $pdo->query(
            'SELECT
                EXISTS(SELECT 1 FROM productos LIMIT 1) AS has_p,
                EXISTS(SELECT 1 FROM clientes LIMIT 1) AS has_c,
                EXISTS(SELECT 1 FROM ventas LIMIT 1) AS has_v,
                EXISTS(SELECT 1 FROM abonos_fiado LIMIT 1) AS has_a,
                EXISTS(SELECT 1 FROM cargos_fiado LIMIT 1) AS has_cf'
        )->fetch() ?: [];

        $serverCounts = [
            'productos' => (int) ($existsRow['has_p'] ?? 0),
            'clientes'  => (int) ($existsRow['has_c'] ?? 0),
            'ventas'    => (int) ($existsRow['has_v'] ?? 0),
            'abonos'    => (int) ($existsRow['has_a'] ?? 0),
            'cargos'    => (int) ($existsRow['has_cf'] ?? 0),
        ];
    }

    $syncState = $forceCheck
        ? rotate_sync_state($serverTime)
        : (get_sync_state() ?? rotate_sync_state($serverTime));

    json_response([
        'ok'                => true,
        'unchanged'         => false,
        'sync_token'        => $syncState['token'],
        'server_time'       => $serverTime,
        'is_full_sync'      => $sinceNorm === null,
        'server_counts'     => $serverCounts,
        'push_results'      => $resultadosPush,
        'productos'         => $productos,
        'historial_precios' => $historialPrecios,
        'clientes'          => $clientes,
        'ventas'            => $ventas,
        'abonos_fiado'      => $abonos,
        'cargos_fiado'      => $cargosFiado,
    ]);
} catch (Throwable $e) {
    json_error('Error en sincronización: ' . $e->getMessage(), 500);
}
