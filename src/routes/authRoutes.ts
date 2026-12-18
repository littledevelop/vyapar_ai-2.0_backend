import {
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../config/db.js";
import {
  isDemoLoginEnabled,
  PUBLIC_DEMO_EMAIL,
} from "../config/demoAccess.js";
import {
  hashSessionToken,
  requireAuth,
} from "../middleware/auth.js";

const router = Router();
const SESSION_TTL_HOURS = 12;

type UserRow = RowDataPacket & {
  id: number | string;
  name: string;
  email: string;
  business_name: string | null;
  password_hash: string | null;
  is_demo: number | string | boolean;
};

type AuthUser = {
  id: string;
  name: string;
  businessName: string;
  email: string;
  isDemo: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(key);
    });
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derivedKey = await deriveKey(password, salt);
  return `scrypt$${salt.toString("hex")}$${derivedKey.toString("hex")}`;
}

async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const [algorithm, saltHex, keyHex] = storedHash.split("$");
  if (
    algorithm !== "scrypt" ||
    !saltHex ||
    !keyHex ||
    !/^[a-f\d]+$/i.test(saltHex) ||
    !/^[a-f\d]+$/i.test(keyHex)
  ) {
    return false;
  }

  const expectedKey = Buffer.from(keyHex, "hex");
  const actualKey = await deriveKey(password, Buffer.from(saltHex, "hex"));
  return (
    expectedKey.length === actualKey.length &&
    timingSafeEqual(expectedKey, actualKey)
  );
}

function toAuthUser(row: UserRow): AuthUser {
  return {
    id: String(row.id),
    name: row.name,
    businessName: row.business_name || "My Shop",
    email: row.email,
    isDemo: Number(row.is_demo) === 1,
  };
}

async function createSession(
  connection: PoolConnection,
  userId: number
): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await connection.execute(
    `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
     VALUES (?, ?, DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ? HOUR))`,
    [userId, hashSessionToken(token), SESSION_TTL_HOURS]
  );
  return token;
}

async function seedDemoWorkspace(
  connection: PoolConnection,
  userId: number
): Promise<void> {
  const [teaProduct] = await connection.execute<ResultSetHeader>(
    `INSERT INTO products (user_id, name, unit, opening_stock, low_stock_at)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, "Tea packets", "packets", 8, 10]
  );
  const [riceProduct] = await connection.execute<ResultSetHeader>(
    `INSERT INTO products (user_id, name, unit, opening_stock, low_stock_at)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, "Rice bags", "bags", 20, 5]
  );

  await connection.execute(
    `INSERT INTO business_transactions
       (user_id, product_id, transaction_type, transaction_date, amount, description, quantity)
     VALUES (?, ?, 'SALE', CURRENT_DATE(), ?, ?, ?)`,
    [userId, riceProduct.insertId, 12000, "Daily shop sales", 2]
  );
  await connection.execute(
    `INSERT INTO business_transactions
       (user_id, product_id, transaction_type, transaction_date, amount, description, quantity)
     VALUES (?, ?, 'PURCHASE', CURRENT_DATE(), ?, ?, ?)`,
    [userId, teaProduct.insertId, 4500, "Tea stock purchase", 10]
  );
  await connection.execute(
    `INSERT INTO business_transactions
       (user_id, product_id, transaction_type, transaction_date, amount, description)
     VALUES (?, NULL, 'EXPENSE', CURRENT_DATE(), ?, ?)`,
    [userId, 750, "Electricity bill"]
  );
  await connection.execute(
    `INSERT INTO cash_settings (user_id, opening_balance, effective_date)
     VALUES (?, ?, CURRENT_DATE())`,
    [userId, 10000]
  );
}

function isDuplicateEmail(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.code === "ER_DUP_ENTRY"
  );
}

router.post("/auth/register", async (req: Request, res: Response) => {
  const body: unknown = req.body;
  if (!isRecord(body)) {
    res.status(400).json({ success: false, message: "Registration details are invalid." });
    return;
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const businessName =
    typeof body.businessName === "string" ? body.businessName.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";

  if (
    name.length < 3 ||
    name.length > 120 ||
    (businessName.length > 150) ||
    email.length > 191 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    password.length < 8 ||
    password.length > 128
  ) {
    res.status(400).json({
      success: false,
      message: "Enter a valid name, email, shop name, and password (8–128 characters).",
    });
    return;
  }

  if (email === PUBLIC_DEMO_EMAIL) {
    res.status(409).json({
      success: false,
      message: "That email address is reserved for the read-only demo account.",
    });
    return;
  }

  let connection: PoolConnection | undefined;
  let transactionStarted = false;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const passwordHash = await hashPassword(password);
    const [insertResult] = await connection.execute<ResultSetHeader>(
      `INSERT INTO users (name, email, password_hash, business_name)
       VALUES (?, ?, ?, ?)`,
      [name, email, passwordHash, businessName || null]
    );
    const userId = Number(insertResult.insertId);
    const token = await createSession(connection, userId);

    await connection.commit();
    transactionStarted = false;

    res.status(201).json({
      success: true,
      data: {
        token,
        user: {
          id: String(userId),
          name,
          businessName: businessName || "My Shop",
          email,
          isDemo: false,
        },
      },
    });
  } catch (error) {
    if (transactionStarted && connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Account registration rollback failed:", rollbackError);
      }
    }
    if (isDuplicateEmail(error)) {
      res.status(409).json({
        success: false,
        message: "An account with that email already exists.",
      });
      return;
    }
    console.error("Account registration failed:", error);
    res.status(500).json({
      success: false,
      message: "Unable to create the account.",
    });
  } finally {
    connection?.release();
  }
});

router.post("/auth/login", async (req: Request, res: Response) => {
  const body: unknown = req.body;
  if (
    !isRecord(body) ||
    typeof body.email !== "string" ||
    typeof body.password !== "string"
  ) {
    res.status(400).json({ success: false, message: "Email and password are required." });
    return;
  }

  const email = body.email.trim().toLowerCase();
  if (email.length > 191 || body.password.length > 128) {
    res.status(400).json({ success: false, message: "Email or password is invalid." });
    return;
  }

  let connection: PoolConnection | undefined;
  try {
    connection = await pool.getConnection();
    const [rows] = await connection.execute<UserRow[]>(
      `SELECT id, name, email, business_name, password_hash, is_demo
       FROM users WHERE email = ? LIMIT 1`,
      [email]
    );

    const user = rows[0];
    if (
      !user ||
      !user.password_hash ||
      !(await verifyPassword(body.password, user.password_hash))
    ) {
      res.status(401).json({
        success: false,
        message: "Email or password is incorrect.",
      });
      return;
    }

    const userId = Number(user.id);
    const token = await createSession(connection, userId);
    res.json({
      success: true,
      data: { token, user: toAuthUser(user) },
    });
  } catch (error) {
    console.error("Account login failed:", error);
    res.status(500).json({
      success: false,
      message: "Unable to sign in.",
    });
  } finally {
    connection?.release();
  }
});

router.post("/auth/demo", async (_req: Request, res: Response) => {
  if (!isDemoLoginEnabled()) {
    res.status(404).json({ success: false, message: "Demo login is unavailable." });
    return;
  }

  const email = PUBLIC_DEMO_EMAIL;
  let connection: PoolConnection | undefined;
  let transactionStarted = false;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;

    const [rows] = await connection.execute<UserRow[]>(
      `SELECT id, name, email, business_name, password_hash, is_demo
       FROM users WHERE email = ? LIMIT 1 FOR UPDATE`,
      [email]
    );

    let user = rows[0];
    if (user && Number(user.is_demo) !== 1) {
      await connection.rollback();
      transactionStarted = false;
      res.status(503).json({
        success: false,
        message: "Demo sign-in is temporarily unavailable. Please contact the site owner.",
      });
      return;
    }

    if (!user) {
      const passwordHash = await hashPassword(randomBytes(32).toString("hex"));
      const [insertResult] = await connection.execute<ResultSetHeader>(
        `INSERT INTO users (name, email, password_hash, business_name, is_demo)
         VALUES (?, ?, ?, ?, 1)`,
        ["Demo User", email, passwordHash, "Demo Kirana"]
      );
      const [createdUsers] = await connection.execute<UserRow[]>(
        `SELECT id, name, email, business_name, password_hash, is_demo
         FROM users WHERE id = ? LIMIT 1`,
        [insertResult.insertId]
      );
      user = createdUsers[0];
      if (!user) {
        throw new Error("Unable to load the demo account.");
      }
      await seedDemoWorkspace(connection, Number(user.id));
    }

    const userId = Number(user.id);
    const token = await createSession(connection, userId);
    await connection.commit();
    transactionStarted = false;

    res.json({
      success: true,
      data: { token, user: toAuthUser(user) },
    });
  } catch (error) {
    if (transactionStarted && connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("Demo login rollback failed:", rollbackError);
      }
    }
    console.error("Demo login failed:", error);
    res.status(500).json({
      success: false,
      message: "Unable to start a demo session.",
    });
  } finally {
    connection?.release();
  }
});

router.get("/auth/me", requireAuth, async (_req, res) => {
  try {
    const [rows] = await pool.execute<UserRow[]>(
      `SELECT id, name, email, business_name, password_hash, is_demo
       FROM users WHERE id = ? LIMIT 1`,
      [res.locals.authUserId]
    );
    if (!rows[0]) {
      res.status(401).json({ success: false, message: "Account not found." });
      return;
    }

    res.json({ success: true, data: { user: toAuthUser(rows[0]) } });
  } catch (error) {
    console.error("Unable to load account:", error);
    res.status(500).json({ success: false, message: "Unable to load account details." });
  }
});

router.post("/auth/logout", requireAuth, async (_req, res) => {
  try {
    await pool.execute(
      "DELETE FROM auth_sessions WHERE token_hash = ?",
      [res.locals.authTokenHash]
    );
    res.json({ success: true, message: "Signed out." });
  } catch (error) {
    console.error("Unable to revoke account session:", error);
    res.status(500).json({ success: false, message: "Unable to sign out." });
  }
});

export default router;
