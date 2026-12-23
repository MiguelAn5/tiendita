<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    $pdo = get_db(true);
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    if ($method === 'GET') {
        if (!empty($_GET['id'])) {
            $venta = venta_obtener($pdo, normalize_uuid((string) $_GET['id']));
            if (!$venta) {
                json_error('Venta no encontrada.', 404);
            }
            json_response(['ok' => true, 'venta' => $venta]);
        }

        $desde = substr(trim((string) ($_GET['desde'] ?? date('Y-m-d'))), 0, 10) . ' 00:00:00';
        $hasta = substr(trim((string) ($_GET['hasta'] ?? date('Y-m-d'))), 0, 10) . ' 23:59:59';

        $sql = 'SELECT v.*, c.nombre AS cliente_nombre
                FROM ventas v
                LEFT JOIN clientes c ON c.id = v.cliente_id
                WHERE v.fecha_venta BETWEEN :desde AND :hasta';
        $params = [':desde' => $desde, ':hasta' => $hasta];

        if (!empty($_GET['cliente_id'])) {
            $sql .= ' AND v.cliente_id = :cid';
            $params[':cid'] = normalize_uuid((string) $_GET['cliente_id']);
        }
        $sql .= ' ORDER BY v.fecha_venta DESC, v.created_at DESC LIMIT 200';

        $stmt = $pdo->prepare($sql);
        $stmt->execute($params);
        $ventas = $stmt->fetchAll();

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

        json_response(['ok' => true, 'ventas' => $ventas]);
    }

    if ($method === 'POST') {
        $body = read_json_body();
        $accion = (string) ($body['accion'] ?? 'registrar');

        if ($accion === 'cancelar') {
            $id = normalize_uuid($body['id'] ?? '');
            $motivo = trim((string) ($body['motivo'] ?? 'Cancelación de venta')) ?: 'Cancelación de venta';
            $disp = trim((string) ($body['dispositivo_origen'] ?? 'local')) ?: 'local';
            $res = venta_cancelar($pdo, $id, $motivo, $disp);
            json_response(array_merge(['ok' => true], $res));
        }

        $res = venta_registrar($pdo, $body);
        json_response(array_merge(['ok' => true], $res), $res['duplicate_ignored'] ? 200 : 201);
    }

    json_error('Método no permitido.', 405);
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    json_error('Error en servidor: ' . $e->getMessage(), 500);
}
