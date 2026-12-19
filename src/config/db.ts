
import mysql from "mysql2/promise";
import type { RowDataPacket } from "mysql2/promise";
import dotenv from "dotenv";

dotenv.config();

const port = Number(process.env.DB_PORT || "3306");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("DB_PORT must be a valid TCP port.");
}

const ssl = process.env.DB_SSL_CA
  ? { ca: process.env.DB_SSL_CA }
  : process.env.DB_SSL === "true"
    ? {}
    : undefined;

const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "vyaparai_db",
  ssl,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});

export async function ensureDatabaseSchema(): Promise<void> {
  const hasColumn = async (table: string, column: string): Promise<boolean> => {
    const [rows] = await pool.execute<(RowDataPacket & { column_name: string })[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
       LIMIT 1`,
      [table, column],
    );
    return rows.length > 0;
  };

  const addColumn = async (
    table: string,
    column: string,
    definition: string,
  ): Promise<void> => {
    if (!(await hasColumn(table, column))) {
      await pool.execute(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    }
  };

  await addColumn("users", "is_demo", "is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER email");
  await addColumn("products", "unit_cost", "unit_cost DECIMAL(14,2) NULL AFTER low_stock_at");
  await addColumn("products", "sale_price", "sale_price DECIMAL(14,2) NULL AFTER unit_cost");
  await addColumn(
    "business_transactions",
    "unit_price",
    "unit_price DECIMAL(14,2) NULL AFTER quantity",
  );
  await addColumn(
    "business_transactions",
    "cost_basis",
    "cost_basis DECIMAL(14,2) NULL AFTER unit_price",
  );
  await addColumn(
    "business_transactions",
    "import_key",
    "import_key CHAR(64) NULL AFTER cost_basis",
  );

  const [typeRows] = await pool.execute<
    (RowDataPacket & { column_type: string })[]
  >(
    `SELECT column_type FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'business_transactions'
       AND column_name = 'transaction_type'
     LIMIT 1`,
  );
  if (
    typeRows[0] &&
    !typeRows[0].column_type.toUpperCase().includes("BANK_IN")
  ) {
    await pool.execute(
      `ALTER TABLE business_transactions
       MODIFY transaction_type
       ENUM('SALE','PURCHASE','EXPENSE','BANK_IN','BANK_OUT') NOT NULL`,
    );
  }

  const [indexes] = await pool.execute<
    (RowDataPacket & { index_name: string })[]
  >(
    `SELECT index_name FROM information_schema.statistics
     WHERE table_schema = DATABASE()
       AND table_name = 'business_transactions'
       AND index_name = 'uq_transactions_user_import_key'
     LIMIT 1`,
  );
  if (indexes.length === 0) {
    await pool.execute(
      `ALTER TABLE business_transactions
       ADD UNIQUE KEY uq_transactions_user_import_key (user_id, import_key)`,
    );
  }
}

export default pool;

