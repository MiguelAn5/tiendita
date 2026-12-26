<?php
declare(strict_types=1);

date_default_timezone_set('America/Mexico_City');

return [
    'db_host'             => getenv('TIENDITA_DB_HOST') ?: '127.0.0.1',
    'db_port'             => (int) (getenv('TIENDITA_DB_PORT') ?: 3306),
    'db_name'             => getenv('TIENDITA_DB_NAME') ?: 'tiendita_db',
    'db_user'             => getenv('TIENDITA_DB_USER') ?: 'root',
    'db_pass'             => getenv('TIENDITA_DB_PASS') !== false ? getenv('TIENDITA_DB_PASS') : 'root',
    'db_charset'          => 'utf8mb4',
    'db_ssl'              => filter_var(getenv('TIENDITA_DB_SSL') ?: 'false', FILTER_VALIDATE_BOOLEAN),
    'db_ssl_ca'           => getenv('TIENDITA_DB_SSL_CA') ?: '',
    'access_pin'               => getenv('TIENDITA_ACCESS_PIN') ?: '0811',
    'max_pin_attempts'         => 3,
    'pin_lockout_seconds'      => 900,   // 15 minutos de bloqueo tras fallar los 3 intentos
    'session_lifetime_seconds' => (int) (getenv('TIENDITA_SESSION_LIFETIME') ?: 43200), // 12 horas de turno
];
