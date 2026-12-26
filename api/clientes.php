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
            $id = normalize_uuid((string) $_GET['id']);
            if (!empty($_GET['estado_cuenta'])) {
                $estadoCuenta = cliente_estado_cuenta($pdo, $id);
                json_response(array_merge(['ok' => true], $estadoCuenta));
            }
            $cliente = cliente_obtener($pdo, $id);
            if (!$cliente) {
                json_error('Cliente no encontrado.', 404);
            }
            json_response(['ok' => true, 'cliente' => $cliente]);
        }

        $q = trim((string) ($_GET['q'] ?? ''));
        $sql = 'SELECT * FROM clientes WHERE activo = 1';
        $params = [];
        if ($q !== '') {
            $sql .= ' AND (nombre LIKE :q1 OR referencia LIKE :q2 OR telefono LIKE :q3)';
            $like = '%' . $q . '%';
            $params[':q1'] = $like;
            $params[':q2'] = $like;
            $params[':q3'] = $like;
        }
        $sql .= ' ORDER BY saldo_pendiente DESC, nombre ASC';

        $stmt = $pdo->prepare($sql);
        $stmt->execute($params);
        $clientes = $stmt->fetchAll();

        $totalPorCobrar = 0.0;
        foreach ($clientes as $c) {
            $totalPorCobrar += (float) $c['saldo_pendiente'];
        }

        json_response([
            'ok'               => true,
            'total_por_cobrar' => number_format(round($totalPorCobrar, 2), 2, '.', ''),
            'clientes'         => $clientes,
        ]);
    }

    if ($method === 'POST' || $method === 'PUT') {
        $body = read_json_body();
        $accion = (string) ($body['accion'] ?? 'upsert');

        if ($accion === 'abono') {
            $res = abono_registrar($pdo, $body);
            json_response(array_merge(['ok' => true], $res));
        }

        if ($accion === 'cargo') {
            $res = cargo_fiado_registrar($pdo, $body);
            json_response(array_merge(['ok' => true], $res));
        }

        $cliente = cliente_upsert($pdo, $body);
        json_response(['ok' => true, 'cliente' => $cliente]);
    }

    if ($method === 'DELETE') {
        $id = normalize_uuid($_GET['id'] ?? (read_json_body()['id'] ?? ''));
        $cliente = cliente_obtener($pdo, $id);
        if ($cliente && (float) $cliente['saldo_pendiente'] > 0.00) {
            json_error('No se puede dar de baja a una persona con saldo pendiente de fiado.', 422);
        }
        $pdo->prepare('UPDATE clientes SET activo = 0 WHERE id = :id')->execute([':id' => $id]);
        rotate_sync_state();
        json_response(['ok' => true, 'deleted_id' => $id]);
    }

    json_error('Método no permitido.', 405);
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    json_error('Error en servidor: ' . $e->getMessage(), 500);
}
