<?php
declare(strict_types=1);

require_once __DIR__ . '/services.php';

send_cors_headers();
require_api_auth();

try {
    $pdo = get_db(true);
    if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'GET') {
        json_error('Método no permitido.', 405);
    }

    $hoy = date('Y-m-d');
    $desde = (string) ($_GET['desde'] ?? $hoy);
    $hasta = (string) ($_GET['hasta'] ?? $hoy);

    $reporte = reporte_obtener($pdo, $desde, $hasta);
    json_response(array_merge(['ok' => true], $reporte));
} catch (InvalidArgumentException $e) {
    json_error($e->getMessage(), 422);
} catch (Throwable $e) {
    json_error('Error en servidor: ' . $e->getMessage(), 500);
}
