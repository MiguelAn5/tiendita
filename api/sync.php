<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    ensure_schema_installed();
    $pdo = get_db(true);
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    $resultadosPush = [];
    $since = (string) ($_GET['since'] ?? '');

    if ($method === 'POST') {
        $body = read_json_body();
        if (isset($body['since'])) {
            $since = (string) $body['since'];
        }

        $operaciones = $body['operaciones'] ?? [];
        if (is_array($operaciones)) {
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
    }

    $serverTime = date('Y-m-d H:i:s');
    $hasSince = trim($since) !== '' && strtotime($since) !== false;
    $sinceNorm = $hasSince ? date('Y-m-d H:i:s', strtotime($since)) : null;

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

        $hStmt = $pdo->prepare('SELECT * FROM historial_precios WHERE vigente_desde >= :since OR vigente_hasta >= :since2 ORDER BY id ASC');
        $hStmt->execute([':since' => $sinceNorm, ':since2' => $sinceNorm]);
        $historialPrecios = $hStmt->fetchAll();
    } else {
        $productos = $pdo->query('SELECT * FROM productos ORDER BY nombre ASC')->fetchAll();
        $clientes = $pdo->query('SELECT * FROM clientes ORDER BY nombre ASC')->fetchAll();
        $ventas = $pdo->query('SELECT * FROM ventas ORDER BY fecha_venta DESC LIMIT 300')->fetchAll();
        $abonos = $pdo->query('SELECT * FROM abonos_fiado ORDER BY fecha DESC LIMIT 300')->fetchAll();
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

    $serverCounts = [
        'productos' => (int) $pdo->query('SELECT COUNT(*) FROM productos')->fetchColumn(),
        'clientes'  => (int) $pdo->query('SELECT COUNT(*) FROM clientes')->fetchColumn(),
        'ventas'    => (int) $pdo->query('SELECT COUNT(*) FROM ventas')->fetchColumn(),
        'abonos'    => (int) $pdo->query('SELECT COUNT(*) FROM abonos_fiado')->fetchColumn(),
    ];

    json_response([
        'ok'                => true,
        'server_time'       => $serverTime,
        'is_full_sync'      => $sinceNorm === null,
        'server_counts'     => $serverCounts,
        'push_results'      => $resultadosPush,
        'productos'         => $productos,
        'historial_precios' => $historialPrecios,
        'clientes'          => $clientes,
        'ventas'            => $ventas,
        'abonos_fiado'      => $abonos,
    ]);
} catch (Throwable $e) {
    json_error('Error en sincronización: ' . $e->getMessage(), 500);
}
