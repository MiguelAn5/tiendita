<?php
declare(strict_types=1);

function send_cors_headers(): void
{
    if (PHP_SAPI === 'cli') {
        return;
    }
    header('Content-Type: application/json; charset=utf-8');
    header('X-Content-Type-Options: nosniff');
    header('X-Frame-Options: SAMEORIGIN');
    header("Content-Security-Policy: frame-ancestors 'self'");
    header('Referrer-Policy: strict-origin-when-cross-origin');

    if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
        http_response_code(204);
        exit;
    }
}

function start_secure_session(): void
{
    if (PHP_SAPI === 'cli' || session_status() === PHP_SESSION_ACTIVE) {
        return;
    }

    $isHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
        || ((int) ($_SERVER['SERVER_PORT'] ?? 80) === 443)
        || (strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https');

    ini_set('session.use_strict_mode', '1');
    session_name($isHttps ? '__Host-tiendita_sid' : 'tiendita_sid');
    session_set_cookie_params([
        'lifetime' => 0,
        'path'     => '/',
        'secure'   => $isHttps,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    session_start();
}

function require_api_auth(): void
{
    if (PHP_SAPI === 'cli') {
        return;
    }
    start_secure_session();
    if (empty($_SESSION['tiendita_authenticated'])) {
        json_response([
            'ok'            => false,
            'auth_required' => true,
            'error'         => 'Sesión bloqueada. Ingresa la clave de acceso.',
        ], 401);
    }
}

function json_response(array $payload, int $status = 200): void
{
    if (PHP_SAPI !== 'cli') {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
    }
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION);
    exit;
}

function json_error(string $message, int $status = 400, array $extra = []): void
{
    json_response(array_merge(['ok' => false, 'error' => $message], $extra), $status);
}

function read_json_body(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || trim($raw) === '') {
        return [];
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded)) {
        json_error('El cuerpo de la petición no es un JSON válido.', 400);
    }
    return $decoded;
}

function generate_uuid_v4(): string
{
    $bytes = random_bytes(16);
    $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x40);
    $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
    return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($bytes), 4));
}

function deterministic_uuid(string $seed): string
{
    $hash = md5($seed);
    return sprintf(
        '%s-%s-4%s-a%s-%s',
        substr($hash, 0, 8),
        substr($hash, 8, 4),
        substr($hash, 13, 3),
        substr($hash, 17, 3),
        substr($hash, 20, 12)
    );
}

function normalize_uuid(?string $id): string
{
    $trimmed = trim((string) $id);
    if ($trimmed === '') {
        return generate_uuid_v4();
    }
    if (!preg_match('/^[a-f0-9\-]{8,36}$/i', $trimmed)) {
        throw new InvalidArgumentException('Identificador UUID inválido.');
    }
    return strtolower($trimmed);
}

function round_money($value): string
{
    if ($value === null || $value === '' || !is_numeric($value)) {
        throw new InvalidArgumentException('Monto numérico inválido.');
    }
    return number_format(round((float) $value, 2), 2, '.', '');
}

function round_qty($value): string
{
    if ($value === null || $value === '' || !is_numeric($value)) {
        throw new InvalidArgumentException('Cantidad numérica inválida.');
    }
    return number_format(round((float) $value, 3), 3, '.', '');
}

function normalize_datetime(?string $dt): string
{
    $raw = trim((string) $dt);
    if ($raw === '') {
        return date('Y-m-d H:i:s');
    }
    $ts = strtotime($raw);
    if ($ts === false) {
        throw new InvalidArgumentException("Fecha inválida: {$raw}");
    }
    return date('Y-m-d H:i:s', $ts);
}

function calculate_stock_delta(
    string $modalidadVenta,
    string $cantidadStr,
    string $unidadInventario,
    ?string $piezasPorKiloStr
): string {
    $cantidad = (float) $cantidadStr;
    $ppk = $piezasPorKiloStr !== null ? (float) $piezasPorKiloStr : 0.0;

    if ($modalidadVenta === $unidadInventario || ($modalidadVenta === 'peso' && $unidadInventario === 'kg')) {
        return number_format(-round($cantidad, 3), 3, '.', '');
    }

    if ($unidadInventario === 'pieza' && $modalidadVenta === 'peso') {
        if ($ppk <= 0) {
            return '0.000';
        }
        return number_format(-round($cantidad * $ppk, 3), 3, '.', '');
    }

    if ($unidadInventario === 'kg' && $modalidadVenta === 'pieza') {
        if ($ppk <= 0) {
            return '0.000';
        }
        return number_format(-round($cantidad / $ppk, 3), 3, '.', '');
    }

    return number_format(-round($cantidad, 3), 3, '.', '');
}
