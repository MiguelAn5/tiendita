CREATE DATABASE IF NOT EXISTS tiendita_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE tiendita_db;

CREATE TABLE IF NOT EXISTS productos (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    codigo_barras VARCHAR(64) NULL UNIQUE,
    nombre VARCHAR(150) NOT NULL,
    categoria VARCHAR(80) NOT NULL DEFAULT 'General',
    tipo_venta ENUM('pieza', 'peso', 'ambos') NOT NULL DEFAULT 'pieza',
    precio_pieza DECIMAL(12,2) NULL,
    precio_kilo DECIMAL(12,2) NULL,
    unidad_inventario ENUM('pieza', 'kg') NOT NULL DEFAULT 'pieza',
    piezas_por_kilo DECIMAL(12,3) NULL,
    costo_actual DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    stock_actual DECIMAL(12,3) NOT NULL DEFAULT 0.000,
    stock_minimo DECIMAL(12,3) NOT NULL DEFAULT 0.000,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_productos_activo_nombre (activo, nombre),
    INDEX idx_productos_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS historial_precios (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    producto_id VARCHAR(36) NOT NULL,
    tipo_precio ENUM('pieza', 'kilo') NOT NULL,
    precio DECIMAL(12,2) NOT NULL,
    vigente_desde DATETIME NOT NULL,
    vigente_hasta DATETIME NULL,
    CONSTRAINT fk_historial_producto
        FOREIGN KEY (producto_id) REFERENCES productos(id) ON DELETE CASCADE,
    INDEX idx_historial_vigencia (producto_id, tipo_precio, vigente_desde, vigente_hasta)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS clientes (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    nombre VARCHAR(120) NOT NULL,
    referencia VARCHAR(100) NULL,
    telefono VARCHAR(30) NULL,
    limite_credito DECIMAL(12,2) NULL,
    saldo_pendiente DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    activo TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_clientes_activo_nombre (activo, nombre),
    INDEX idx_clientes_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ventas (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    folio VARCHAR(40) NOT NULL UNIQUE,
    cliente_id VARCHAR(36) NULL,
    fecha_venta DATETIME NOT NULL,
    total DECIMAL(12,2) NOT NULL,
    tipo_pago ENUM('efectivo', 'fiado') NOT NULL DEFAULT 'efectivo',
    efectivo_recibido DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    cambio_entregado DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    monto_pagado DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    saldo_pendiente DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    estado ENUM('completada', 'pendiente_pago', 'cancelada') NOT NULL DEFAULT 'completada',
    notas VARCHAR(255) NULL,
    dispositivo_origen VARCHAR(60) NOT NULL DEFAULT 'local',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_ventas_cliente
        FOREIGN KEY (cliente_id) REFERENCES clientes(id) ON DELETE RESTRICT,
    INDEX idx_ventas_fecha (fecha_venta),
    INDEX idx_ventas_cliente_estado (cliente_id, estado),
    INDEX idx_ventas_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS venta_detalles (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    venta_id VARCHAR(36) NOT NULL,
    producto_id VARCHAR(36) NOT NULL,
    nombre_producto VARCHAR(150) NOT NULL,
    modalidad_venta ENUM('pieza', 'peso') NOT NULL,
    precio_unitario DECIMAL(12,2) NOT NULL,
    cantidad DECIMAL(12,3) NOT NULL,
    subtotal DECIMAL(12,2) NOT NULL,
    stock_descontado DECIMAL(12,3) NOT NULL DEFAULT 0.000,
    CONSTRAINT fk_detalles_venta
        FOREIGN KEY (venta_id) REFERENCES ventas(id) ON DELETE CASCADE,
    CONSTRAINT fk_detalles_producto
        FOREIGN KEY (producto_id) REFERENCES productos(id) ON DELETE RESTRICT,
    INDEX idx_detalles_venta (venta_id),
    INDEX idx_detalles_producto (producto_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS abonos_fiado (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    cliente_id VARCHAR(36) NOT NULL,
    venta_id VARCHAR(36) NULL,
    monto DECIMAL(12,2) NOT NULL,
    notas VARCHAR(255) NULL,
    fecha DATETIME NOT NULL,
    dispositivo_origen VARCHAR(60) NOT NULL DEFAULT 'local',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_abonos_cliente
        FOREIGN KEY (cliente_id) REFERENCES clientes(id) ON DELETE RESTRICT,
    CONSTRAINT fk_abonos_venta
        FOREIGN KEY (venta_id) REFERENCES ventas(id) ON DELETE SET NULL,
    INDEX idx_abonos_cliente_fecha (cliente_id, fecha),
    INDEX idx_abonos_fecha (fecha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cargos_fiado (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    cliente_id VARCHAR(36) NOT NULL,
    monto DECIMAL(12,2) NOT NULL,
    saldo_pendiente DECIMAL(12,2) NOT NULL,
    concepto VARCHAR(255) NOT NULL DEFAULT 'Adeudo anterior al sistema',
    fecha DATETIME NOT NULL,
    dispositivo_origen VARCHAR(60) NOT NULL DEFAULT 'local',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT fk_cargos_cliente
        FOREIGN KEY (cliente_id) REFERENCES clientes(id) ON DELETE RESTRICT,
    INDEX idx_cargos_cliente_estado (cliente_id, saldo_pendiente, fecha),
    INDEX idx_cargos_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS movimientos_inventario (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    producto_id VARCHAR(36) NOT NULL,
    tipo ENUM('entrada', 'venta', 'cancelacion', 'ajuste') NOT NULL,
    cantidad_delta DECIMAL(12,3) NOT NULL,
    referencia_id VARCHAR(36) NULL,
    motivo VARCHAR(255) NULL,
    dispositivo_origen VARCHAR(60) NOT NULL DEFAULT 'local',
    fecha DATETIME NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_movimientos_producto
        FOREIGN KEY (producto_id) REFERENCES productos(id) ON DELETE CASCADE,
    INDEX idx_movimientos_producto_fecha (producto_id, fecha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_intentos (
    ip_key VARCHAR(64) NOT NULL PRIMARY KEY,
    intentos INT NOT NULL DEFAULT 0,
    bloqueado_hasta DATETIME NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
