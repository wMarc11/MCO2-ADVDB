CREATE DATABASE IF NOT EXISTS stadvdb_mco2 CHARACTER SET utf8mb4;
USE stadvdb_mco2;

CREATE TABLE IF NOT EXISTS trips (
  trip_id                   INT UNSIGNED NOT NULL AUTO_INCREMENT,
  vendor_name               VARCHAR(100) NOT NULL,
  tpep_pickup_datetime      DATETIME NOT NULL,
  tpep_dropoff_datetime     DATETIME NOT NULL,
  trip_distance             DOUBLE NOT NULL,
  total_amount              DECIMAL(10,2) NOT NULL,
  last_modified             BIGINT UNSIGNED NOT NULL DEFAULT 0,
  last_origin               VARCHAR(16) NOT NULL DEFAULT 'seed',
  is_deleted                TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (trip_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS outbox (
  note_id       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  origin_node   VARCHAR(16) NOT NULL,
  operation     ENUM('insert','update','delete') NOT NULL,
  trip_id       INT UNSIGNED NOT NULL,
  payload       JSON NOT NULL,
  target_node   VARCHAR(16) NOT NULL,
  status        ENUM('PENDING','APPLIED') NOT NULL DEFAULT 'PENDING',
  attempts      INT NOT NULL DEFAULT 0,
  last_error    VARCHAR(255) NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  applied_at    TIMESTAMP NULL,
  PRIMARY KEY (note_id),
  KEY idx_pending (status, target_node, note_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS replication_log (
  origin_node   VARCHAR(16) NOT NULL,
  note_id       BIGINT UNSIGNED NOT NULL,
  applied_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (origin_node, note_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS node_state (
  name          VARCHAR(50) NOT NULL,
  value         VARCHAR(50) NOT NULL,
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- CREATE TABLE IF NOT EXISTS does not add columns to a trips table created by
-- the old schema. These idempotent migrations upgrade such a table in place.
SET @ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trips' AND COLUMN_NAME = 'last_modified'),
  'SELECT 1',
  'ALTER TABLE trips ADD COLUMN last_modified BIGINT UNSIGNED NOT NULL DEFAULT 0'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trips' AND COLUMN_NAME = 'last_origin'),
  'SELECT 1',
  'ALTER TABLE trips ADD COLUMN last_origin VARCHAR(16) NOT NULL DEFAULT ''seed'''
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trips' AND COLUMN_NAME = 'is_deleted'),
  'SELECT 1',
  'ALTER TABLE trips ADD COLUMN is_deleted TINYINT(1) NOT NULL DEFAULT 0'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- The raw dataset dumps used an ENUM for vendor_name. The application accepts
-- arbitrary vendor names, so normalize an upgraded table to VARCHAR(100).
SET @ddl = IF(
  (SELECT DATA_TYPE FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'trips' AND COLUMN_NAME = 'vendor_name') = 'enum',
  'ALTER TABLE trips MODIFY COLUMN vendor_name VARCHAR(100) NOT NULL',
  'SELECT 1'
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
