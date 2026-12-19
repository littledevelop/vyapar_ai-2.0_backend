-- Standalone copy of docs/schema.sql for the backend-only deployment repository.
-- Vyapar AI 2.0 - MySQL 8.0 schema for the Express backend

CREATE TABLE users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 0,
  password_hash VARCHAR(255) NULL,
  phone VARCHAR(20),
  business_name VARCHAR(255),
  preferred_lang ENUM('EN','HI','GU') DEFAULT 'EN',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE auth_sessions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_auth_sessions_expiry (expires_at),
  INDEX idx_auth_sessions_user (user_id)
);

CREATE TABLE bills (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  shop_name VARCHAR(255) NOT NULL,
  bill_date DATE NOT NULL,
  total_amount DECIMAL(10,2) NOT NULL,
  category ENUM('Sales','Purchase','Kharch') NOT NULL,
  confidence INT DEFAULT 95,
  review_status ENUM('PENDING','APPROVED') NOT NULL DEFAULT 'APPROVED',
  image_path VARCHAR(500),
  extracted_data JSON NOT NULL COMMENT 'Stores {items[], shopName, date, amount, category, confidence}',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_user_date (user_id, bill_date),
  INDEX idx_category (category)
);

CREATE TABLE products (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  unit VARCHAR(30) NOT NULL,
  opening_stock DECIMAL(12,3) NOT NULL DEFAULT 0,
  low_stock_at DECIMAL(12,3) NOT NULL DEFAULT 5,
  unit_cost DECIMAL(14,2) NULL,
  sale_price DECIMAL(14,2) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE KEY uq_products_user_name (user_id, name)
);

CREATE TABLE business_transactions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NULL,
  transaction_type ENUM('SALE','PURCHASE','EXPENSE','BANK_IN','BANK_OUT') NOT NULL,
  transaction_date DATE NOT NULL,
  amount DECIMAL(14,2) NOT NULL,
  description VARCHAR(255) NOT NULL,
  quantity DECIMAL(12,3) NULL,
  unit_price DECIMAL(14,2) NULL,
  cost_basis DECIMAL(14,2) NULL,
  import_key CHAR(64) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  INDEX idx_transactions_user_date (user_id, transaction_date),
  INDEX idx_transactions_product (user_id, product_id),
  UNIQUE KEY uq_transactions_user_import_key (user_id, import_key)
);

CREATE TABLE cash_settings (
  user_id BIGINT UNSIGNED PRIMARY KEY,
  opening_balance DECIMAL(14,2) NOT NULL DEFAULT 0,
  effective_date DATE NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
