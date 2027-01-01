-- Run as a MySQL administrator, for example:
--   mysql -u root -p < server/schema.sql

CREATE DATABASE IF NOT EXISTS code_editor
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE code_editor;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(32) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
