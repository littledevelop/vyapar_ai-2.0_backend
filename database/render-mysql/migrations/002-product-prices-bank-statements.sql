ALTER TABLE products
  ADD COLUMN unit_cost DECIMAL(14,2) NULL,
  ADD COLUMN sale_price DECIMAL(14,2) NULL;

ALTER TABLE business_transactions
  MODIFY transaction_type
    ENUM('SALE','PURCHASE','EXPENSE','BANK_IN','BANK_OUT') NOT NULL,
  ADD COLUMN unit_price DECIMAL(14,2) NULL,
  ADD COLUMN cost_basis DECIMAL(14,2) NULL,
  ADD COLUMN import_key CHAR(64) NULL,
  ADD UNIQUE KEY uq_transactions_user_import_key (user_id, import_key);
