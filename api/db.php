<?php
declare(strict_types=1);

function get_db(bool $withDatabase = true): PDO
{
    static $pdo = null;

    if ($pdo instanceof PDO && $withDatabase) {
        return $pdo;
    }

    $cfg = require __DIR__ . '/config.php';
    $dsn = sprintf(
        'mysql:host=%s;port=%d;%scharset=%s',
        $cfg['db_host'],
        $cfg['db_port'],
        $withDatabase ? 'dbname=' . $cfg['db_name'] . ';' : '',
        $cfg['db_charset']
    );

    $options = [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES   => false,
    ];

    $useSsl = !empty($cfg['db_ssl']) || stripos((string) $cfg['db_host'], 'tidbcloud.com') !== false;
    if ($useSsl) {
        $caPath = (string) ($cfg['db_ssl_ca'] ?? '');
        if ($caPath === '') {
            foreach ([
                '/etc/ssl/certs/ca-certificates.crt',
                '/etc/ssl/cert.pem',
                '/etc/pki/tls/certs/ca-bundle.crt',
            ] as $candidateCa) {
                if (is_file($candidateCa)) {
                    $caPath = $candidateCa;
                    break;
                }
            }
        }
        if ($caPath !== '' && is_file($caPath)) {
            $options[PDO::MYSQL_ATTR_SSL_CA] = $caPath;
        } else {
            $options[PDO::MYSQL_ATTR_SSL_VERIFY_SERVER_CERT] = false;
        }
    }

    $conn = new PDO($dsn, $cfg['db_user'], $cfg['db_pass'], $options);

    $conn->exec("SET time_zone = '-06:00'");

    if ($withDatabase) {
        $pdo = $conn;
    }

    return $conn;
}

function ensure_schema_installed(): void
{
    static $verified = false;
    if ($verified) {
        return;
    }

    require_once __DIR__ . '/helpers.php';
    $flagPath = schema_verified_flag_path();
    if (is_file($flagPath)) {
        $verified = true;
        return;
    }

    $cfg = require __DIR__ . '/config.php';

    try {
        $pdo = get_db(true);
    } catch (PDOException $e) {
        $driverCode = (int) ($e->errorInfo[1] ?? 0);
        if ($driverCode !== 1049 && stripos($e->getMessage(), 'Unknown database') === false) {
            throw $e;
        }
        $serverPdo = get_db(false);
        $dbName = str_replace('`', '``', $cfg['db_name']);
        $serverPdo->exec("CREATE DATABASE IF NOT EXISTS `{$dbName}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
        $pdo = get_db(true);
    }

    $hasProductos = (bool) $pdo->query("SHOW TABLES LIKE 'productos'")->fetchColumn();
    $hasAuth = (bool) $pdo->query("SHOW TABLES LIKE 'auth_intentos'")->fetchColumn();
    $hasCargos = (bool) $pdo->query("SHOW TABLES LIKE 'cargos_fiado'")->fetchColumn();
    if ($hasProductos && $hasAuth && $hasCargos) {
        @file_put_contents($flagPath, '1', LOCK_EX);
        $verified = true;
        return;
    }

    $schemaPath = dirname(__DIR__) . '/sql/schema.sql';
    if (!is_file($schemaPath)) {
        throw new RuntimeException('No se encontró sql/schema.sql');
    }

    $sql = (string) file_get_contents($schemaPath);
    $statements = array_filter(array_map('trim', explode(';', $sql)));
    foreach ($statements as $stmt) {
        if ($stmt === '' || stripos($stmt, 'CREATE DATABASE') === 0 || stripos($stmt, 'USE ') === 0) {
            continue;
        }
        $pdo->exec($stmt);
    }
    @file_put_contents($flagPath, '1', LOCK_EX);
    $verified = true;
}
