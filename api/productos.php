<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    $pdo = get_db(true);
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    if ($method === 'GET') {
        $accion = (string) ($_GET['accion'] ?? '');

        if ($accion === 'precio_en_fecha') {
            $id = normalize_uuid($_GET['id'] ?? '');
            $modalidad = (string) ($_GET['modalidad'] ?? 'pieza');
            $fecha = (string) ($_GET['fecha'] ?? date('Y-m-d H:i:s'));
            $precio = producto_precio_en_fecha($pdo, $id, $modalidad, $fecha);
            if ($precio === null) {
                json_error('No se encontró precio para el producto y modalidad indicados.', 404);
            }
            json_response([
                'ok'              => true,
                'producto_id'     => $id,
                'modalidad'       => $modalidad,
                'fecha'           => normalize_datetime($fecha),
                'precio_unitario' => $precio,
            ]);
        }

        if (!empty($_GET['id'])) {
            $prod = producto_obtener($pdo, normalize_uuid((string) $_GET['id']), true);
            if (!$prod) {
                json_error('Producto no encontrado.', 404);
            }
            json_response(['ok' => true, 'producto' => $prod]);
        }

        if (isset($_GET['codigo_barras']) && trim((string) $_GET['codigo_barras']) !== '') {
            $cb = trim((string) $_GET['codigo_barras']);
            $stmt = $pdo->prepare('SELECT * FROM productos WHERE codigo_barras = :cb AND activo = 1 LIMIT 1');
            $stmt->execute([':cb' => $cb]);
            $prod = $stmt->fetch();
            if (!$prod) {
                json_error('Código de barras no registrado.', 404, ['codigo_barras' => $cb]);
            }
            if (!empty($_GET['fecha'])) {
                $fechaConsulta = (string) $_GET['fecha'];
                if ($prod['precio_pieza'] !== null) {
                    $prod['precio_pieza_en_fecha'] = producto_precio_en_fecha($pdo, $prod['id'], 'pieza', $fechaConsulta);
                }
                if ($prod['precio_kilo'] !== null) {
                    $prod['precio_kilo_en_fecha'] = producto_precio_en_fecha($pdo, $prod['id'], 'peso', $fechaConsulta);
                }
            }
            json_response(['ok' => true, 'producto' => $prod]);
        }

        $incluirInactivos = !empty($_GET['incluir_inactivos']);
        $q = trim((string) ($_GET['q'] ?? ''));

        $sql = 'SELECT * FROM productos WHERE 1=1';
        $params = [];

        if (!$incluirInactivos) {
            $sql .= ' AND activo = 1';
        }
        if ($q !== '') {
            $sql .= ' AND (nombre LIKE :q1 OR codigo_barras LIKE :q2 OR categoria LIKE :q3)';
            $like = '%' . $q . '%';
            $params[':q1'] = $like;
            $params[':q2'] = $like;
            $params[':q3'] = $like;
        }
        $sql .= ' ORDER BY nombre ASC';

        $stmt = $pdo->prepare($sql);
        $stmt->execute($params);
        json_response(['ok' => true, 'productos' => $stmt->fetchAll()]);
    }

    if ($method === 'POST' || $method === 'PUT') {
        $body = read_json_body();
        $producto = producto_upsert($pdo, $body);
        json_response(['ok' => true, 'producto' => $producto]);
    }

    if ($method === 'DELETE') {
        $id = normalize_uuid($_GET['id'] ?? (read_json_body()['id'] ?? ''));
        $stmt = $pdo->prepare('UPDATE productos SET activo = 0 WHERE id = :id');
        $stmt->execute([':id' => $id]);
        rotate_sync_state();
        json_response(['ok' => true, 'deleted_id' => $id]);
    }

    json_error('Método no permitido.', 405);
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    json_error('Error en servidor: ' . $e->getMessage(), 500);
}
