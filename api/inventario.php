<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    $pdo = get_db(true);
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    if ($method === 'GET') {
        $params = [];
        $where = '';
        if (!empty($_GET['producto_id'])) {
            $where = 'WHERE m.producto_id = :pid';
            $params[':pid'] = normalize_uuid((string) $_GET['producto_id']);
        }

        $stmt = $pdo->prepare(
            "SELECT m.*, p.nombre AS producto_nombre, p.unidad_inventario
             FROM movimientos_inventario m
             INNER JOIN productos p ON p.id = m.producto_id
             {$where}
             ORDER BY m.fecha DESC, m.created_at DESC
             LIMIT 100"
        );
        $stmt->execute($params);

        $bajoStock = $pdo->query(
            'SELECT * FROM productos WHERE activo = 1 AND stock_actual <= stock_minimo ORDER BY stock_actual ASC, nombre ASC'
        )->fetchAll();

        json_response([
            'ok'          => true,
            'movimientos' => $stmt->fetchAll(),
            'bajo_stock'  => $bajoStock,
        ]);
    }

    if ($method === 'POST') {
        $body = read_json_body();
        $accion = (string) ($body['accion'] ?? 'movimiento');

        if ($accion === 'fijar_stock') {
            $pdo->beginTransaction();
            try {
                $prodId = normalize_uuid($body['producto_id'] ?? '');
                $pStmt = $pdo->prepare('SELECT * FROM productos WHERE id = :id FOR UPDATE');
                $pStmt->execute([':id' => $prodId]);
                $prod = $pStmt->fetch();
                if (!$prod) {
                    throw new InvalidArgumentException('El producto no existe.');
                }
                $nuevoStock = (float) round_qty($body['nuevo_stock'] ?? 0);
                $delta = number_format(round($nuevoStock - (float) $prod['stock_actual'], 3), 3, '.', '');

                $res = inventario_aplicar_movimiento($pdo, [
                    'id'                 => $body['id'] ?? null,
                    'producto_id'        => $prodId,
                    'tipo'               => 'ajuste',
                    'cantidad_delta'     => $delta,
                    'motivo'             => $body['motivo'] ?? 'Conteo físico / ajuste directo',
                    'dispositivo_origen' => $body['dispositivo_origen'] ?? 'local',
                    'fecha'              => $body['fecha'] ?? null,
                ]);
                $pdo->commit();
                json_response(array_merge(['ok' => true], $res));
            } catch (Throwable $e) {
                if ($pdo->inTransaction()) {
                    $pdo->rollBack();
                }
                throw $e;
            }
        }

        $res = inventario_aplicar_movimiento($pdo, $body);
        json_response(array_merge(['ok' => true], $res));
    }

    json_error('Método no permitido.', 405);
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    json_error('Error en servidor: ' . $e->getMessage(), 500);
}
