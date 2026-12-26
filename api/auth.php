<?php
declare(strict_types=1);

require_once __DIR__ . '/db.php';
require_once __DIR__ . '/helpers.php';

send_cors_headers();
start_secure_session();

function ensure_auth_table(PDO $pdo): void
{
    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS auth_intentos (
            ip_key VARCHAR(64) NOT NULL PRIMARY KEY,
            intentos INT NOT NULL DEFAULT 0,
            bloqueado_hasta DATETIME NULL,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
    );
}

function get_client_ip_key(): string
{
    $ip = '';
    if (!empty($_SERVER['HTTP_X_FORWARDED_FOR'])) {
        $parts = explode(',', (string) $_SERVER['HTTP_X_FORWARDED_FOR']);
        $candidate = trim($parts[0]);
        if (filter_var($candidate, FILTER_VALIDATE_IP) !== false) {
            $ip = $candidate;
        }
    }
    if ($ip === '') {
        $ip = (string) ($_SERVER['REMOTE_ADDR'] ?? 'local');
    }
    return hash('sha256', 'tiendita-auth:' . $ip);
}

function get_attempt_status(PDO $pdo, string $ipKey, int $maxAttempts): array
{
    $stmt = $pdo->prepare('SELECT intentos, bloqueado_hasta FROM auth_intentos WHERE ip_key = :k LIMIT 1');
    $stmt->execute([':k' => $ipKey]);
    $row = $stmt->fetch();

    if (!$row) {
        return [
            'intentos'               => 0,
            'remaining_attempts'     => $maxAttempts,
            'locked'                 => false,
            'lock_remaining_seconds' => 0,
        ];
    }

    $nowTs = time();
    $lockUntilTs = !empty($row['bloqueado_hasta']) ? strtotime((string) $row['bloqueado_hasta']) : false;

    if ($lockUntilTs !== false && $lockUntilTs > $nowTs) {
        return [
            'intentos'               => (int) $row['intentos'],
            'remaining_attempts'     => 0,
            'locked'                 => true,
            'lock_remaining_seconds' => max(1, $lockUntilTs - $nowTs),
        ];
    }

    // Si ya expiró un bloqueo previo, reiniciar contador
    if ($lockUntilTs !== false && $lockUntilTs <= $nowTs) {
        $pdo->prepare('DELETE FROM auth_intentos WHERE ip_key = :k')->execute([':k' => $ipKey]);
        return [
            'intentos'               => 0,
            'remaining_attempts'     => $maxAttempts,
            'locked'                 => false,
            'lock_remaining_seconds' => 0,
        ];
    }

    $used = (int) $row['intentos'];
    return [
        'intentos'               => $used,
        'remaining_attempts'     => max(0, $maxAttempts - $used),
        'locked'                 => false,
        'lock_remaining_seconds' => 0,
    ];
}

try {
    $cfg = require __DIR__ . '/config.php';
    $expectedPin = (string) ($cfg['access_pin'] ?? '0811');
    $maxAttempts = (int) ($cfg['max_pin_attempts'] ?? 3);
    $lockSeconds = (int) ($cfg['pin_lockout_seconds'] ?? 900);
    $ipKey = get_client_ip_key();
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

    // Ruta rápida sin tocar TiDB/MySQL cuando la sesión PHP ya está autenticada
    if ($method === 'GET' && !empty($_SESSION['tiendita_authenticated'])) {
        json_response([
            'ok'                     => true,
            'authenticated'          => true,
            'max_attempts'           => $maxAttempts,
            'remaining_attempts'     => $maxAttempts,
            'locked'                 => false,
            'lock_remaining_seconds' => 0,
        ]);
    }

    $body = $method === 'POST' ? read_json_body() : [];

    // Cerrar sesión tampoco requiere abrir conexión a TiDB/MySQL
    if ($method === 'POST' && (string) ($body['accion'] ?? 'login') === 'logout') {
        $_SESSION = [];
        if (ini_get('session.use_cookies')) {
            $params = session_get_cookie_params();
            setcookie(
                session_name(),
                '',
                time() - 42000,
                $params['path'],
                $params['domain'] ?? '',
                (bool) $params['secure'],
                (bool) $params['httponly']
            );
        }
        session_destroy();

        json_response([
            'ok'            => true,
            'authenticated' => false,
        ]);
    }

    ensure_schema_installed();
    $pdo = get_db(true);

    if ($method === 'GET') {
        $status = get_attempt_status($pdo, $ipKey, $maxAttempts);

        json_response([
            'ok'                     => true,
            'authenticated'          => false,
            'max_attempts'           => $maxAttempts,
            'remaining_attempts'     => $status['remaining_attempts'],
            'locked'                 => $status['locked'],
            'lock_remaining_seconds' => $status['lock_remaining_seconds'],
        ]);
    }

    if ($method === 'POST') {
        $status = get_attempt_status($pdo, $ipKey, $maxAttempts);
        if ($status['locked']) {
            json_response([
                'ok'                     => false,
                'authenticated'          => false,
                'locked'                 => true,
                'max_attempts'           => $maxAttempts,
                'remaining_attempts'     => 0,
                'lock_remaining_seconds' => $status['lock_remaining_seconds'],
                'error'                  => 'Acceso bloqueado: superaste el límite de 3 intentos.',
            ], 429);
        }

        $pin = trim((string) ($body['pin'] ?? ''));
        if ($pin !== '' && hash_equals($expectedPin, $pin)) {
            $pdo->prepare('DELETE FROM auth_intentos WHERE ip_key = :k')->execute([':k' => $ipKey]);
            session_regenerate_id(true);
            $_SESSION['tiendita_authenticated'] = true;

            json_response([
                'ok'                     => true,
                'authenticated'          => true,
                'locked'                 => false,
                'max_attempts'           => $maxAttempts,
                'remaining_attempts'     => $maxAttempts,
                'lock_remaining_seconds' => 0,
            ]);
        }

        $nuevosIntentos = $status['intentos'] + 1;
        if ($nuevosIntentos >= $maxAttempts) {
            $bloqueadoHasta = date('Y-m-d H:i:s', time() + $lockSeconds);
            $up = $pdo->prepare(
                'INSERT INTO auth_intentos (ip_key, intentos, bloqueado_hasta)
                 VALUES (:k, :i, :b)
                 ON DUPLICATE KEY UPDATE intentos = :i2, bloqueado_hasta = :b2'
            );
            $up->execute([
                ':k'  => $ipKey,
                ':i'  => $nuevosIntentos,
                ':b'  => $bloqueadoHasta,
                ':i2' => $nuevosIntentos,
                ':b2' => $bloqueadoHasta,
            ]);

            json_response([
                'ok'                     => false,
                'authenticated'          => false,
                'locked'                 => true,
                'max_attempts'           => $maxAttempts,
                'remaining_attempts'     => 0,
                'lock_remaining_seconds' => $lockSeconds,
                'error'                  => 'Acceso bloqueado: superaste el límite de 3 intentos.',
            ], 429);
        }

        $restantes = $maxAttempts - $nuevosIntentos;
        $up = $pdo->prepare(
            'INSERT INTO auth_intentos (ip_key, intentos, bloqueado_hasta)
             VALUES (:k, :i, NULL)
             ON DUPLICATE KEY UPDATE intentos = :i2, bloqueado_hasta = NULL'
        );
        $up->execute([
            ':k'  => $ipKey,
            ':i'  => $nuevosIntentos,
            ':i2' => $nuevosIntentos,
        ]);

        $msgRestantes = $restantes === 1 ? 'Te queda 1 intento.' : "Te quedan {$restantes} intentos.";
        json_response([
            'ok'                     => false,
            'authenticated'          => false,
            'locked'                 => false,
            'max_attempts'           => $maxAttempts,
            'remaining_attempts'     => $restantes,
            'lock_remaining_seconds' => 0,
            'error'                  => "Clave incorrecta. {$msgRestantes}",
        ], 401);
    }

    json_error('Método no permitido.', 405);
} catch (Throwable $e) {
    json_error('Error de autenticación: ' . $e->getMessage(), 500);
}
