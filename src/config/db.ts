
import mysql from "mysql2/promise";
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
  const [rows] = await pool.execute(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND table_name = 'users'
       AND column_name = 'is_demo'
     LIMIT 1`,
  );

  if (!Array.isArray(rows) || rows.length === 0) {
    await pool.execute(
      "ALTER TABLE users ADD COLUMN is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER email",
    );
  }
}

export default pool;

