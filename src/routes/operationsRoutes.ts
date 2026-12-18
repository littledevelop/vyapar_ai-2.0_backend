import { Router, type Request, type Response } from "express";
import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import pool from "../config/db.js";
import {
  requireAuth,
  requireWritableAccount,
} from "../middleware/auth.js";

const router = Router();

type ProductRow = RowDataPacket & {
  id: number | string;
  name: string;
  unit: string;
  opening_stock: number | string;
  low_stock_at: number | string;
};

type TransactionRow = RowDataPacket & {
  id: number | string;
  product_id: number | string | null;
  transaction_type: "SALE" | "PURCHASE" | "EXPENSE";
  transaction_date: string;
  amount: number | string;
  description: string;
  quantity: number | string | null;
};

type StockRow = RowDataPacket & {
  stock_adjustment: number | string;
};

type CashSettingRow = RowDataPacket & {
  opening_balance: number | string;
  effective_date: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPositiveNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0
  );
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function userIdFrom(res: Response): number {
  const userId = Number(res.locals.authUserId);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("Authenticated user context is invalid.");
  }
  return userId;
}

function duplicateEntry(error: unknown): boolean {
  return isRecord(error) && error.code === "ER_DUP_ENTRY";
}

function numberValue(value: number | string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

router.get(
  "/operations",
  requireAuth,
  async (_req: Request, res: Response): Promise<void> => {
    try {
      const userId = userIdFrom(res);
      const [productRows, transactionRows, cashSettingRows] = await Promise.all([
        pool.execute<ProductRow[]>(
          `SELECT id, name, unit, opening_stock, low_stock_at
           FROM products WHERE user_id = ? ORDER BY name`,
          [userId]
        ),
        pool.execute<TransactionRow[]>(
          `SELECT id, product_id, transaction_type,
                  DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
                  amount, description, quantity
           FROM business_transactions
           WHERE user_id = ?
           ORDER BY transaction_date DESC, id DESC
           LIMIT 5000`,
          [userId]
        ),
        pool.execute<CashSettingRow[]>(
          `SELECT opening_balance,
                  DATE_FORMAT(effective_date, '%Y-%m-%d') AS effective_date
           FROM cash_settings WHERE user_id = ? LIMIT 1`,
          [userId]
        ),
      ]);

      const cashSetting = cashSettingRows[0][0];
      res.json({
        success: true,
        data: {
          cashBalance: cashSetting
            ? {
                openingBalance: Number(cashSetting.opening_balance),
                effectiveDate: cashSetting.effective_date,
              }
            : {
                openingBalance: 0,
                effectiveDate: new Date().toISOString().slice(0, 10),
              },
          products: productRows[0].map((product) => ({
            id: Number(product.id),
            name: product.name,
            unit: product.unit,
            openingStock: Number(product.opening_stock),
            lowStockAt: Number(product.low_stock_at),
          })),
          transactions: transactionRows[0].map((transaction) => ({
            id: Number(transaction.id),
            kind: transaction.transaction_type,
            amount: Number(transaction.amount),
            description: transaction.description,
            date: transaction.transaction_date,
            productId:
              transaction.product_id === null
                ? null
                : Number(transaction.product_id),
            quantity: numberValue(transaction.quantity),
          })),
        },
      });
    } catch (error) {
      console.error("Unable to load business operations:", error);
      res.status(500).json({
        success: false,
        message: "Unable to load transactions and inventory.",
      });
    }
  }
);

router.put(
  "/cash-balance",
  requireAuth,
  requireWritableAccount,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;
    if (!isRecord(body)) {
      res.status(400).json({ success: false, message: "Cash balance details are invalid." });
      return;
    }

    const openingBalance = body.openingBalance;
    const effectiveDate = body.effectiveDate;
    if (
      typeof openingBalance !== "number" ||
      !Number.isFinite(openingBalance) ||
      openingBalance < 0 ||
      openingBalance > 999_999_999_999.99 ||
      !validDate(effectiveDate)
    ) {
      res.status(400).json({ success: false, message: "Enter a valid opening balance and date." });
      return;
    }

    try {
      await pool.execute(
        `INSERT INTO cash_settings (user_id, opening_balance, effective_date)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           opening_balance = VALUES(opening_balance),
           effective_date = VALUES(effective_date)`,
        [userIdFrom(res), openingBalance, effectiveDate]
      );
      res.json({
        success: true,
        data: { openingBalance, effectiveDate },
      });
    } catch (error) {
      console.error("Unable to save opening cash balance:", error);
      res.status(500).json({
        success: false,
        message: "Unable to save the opening cash balance.",
      });
    }
  }
);

router.post(
  "/products",
  requireAuth,
  requireWritableAccount,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;
    if (!isRecord(body)) {
      res.status(400).json({ success: false, message: "Product details are invalid." });
      return;
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const unit = typeof body.unit === "string" ? body.unit.trim() : "";
    const openingStock = body.openingStock;
    const lowStockAt = body.lowStockAt;
    if (
      name.length === 0 ||
      name.length > 120 ||
      unit.length === 0 ||
      unit.length > 30 ||
      typeof openingStock !== "number" ||
      !Number.isFinite(openingStock) ||
      openingStock < 0 ||
      typeof lowStockAt !== "number" ||
      !Number.isFinite(lowStockAt) ||
      lowStockAt < 0
    ) {
      res.status(400).json({ success: false, message: "Product details are invalid." });
      return;
    }

    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO products (user_id, name, unit, opening_stock, low_stock_at)
         VALUES (?, ?, ?, ?, ?)`,
        [userIdFrom(res), name, unit, openingStock, lowStockAt]
      );
      res.status(201).json({
        success: true,
        data: { id: Number(result.insertId) },
      });
    } catch (error) {
      if (duplicateEntry(error)) {
        res.status(409).json({
          success: false,
          message: "A product with that name already exists.",
        });
        return;
      }
      console.error("Unable to add product:", error);
      res.status(500).json({ success: false, message: "Unable to add product." });
    }
  }
);

router.post(
  "/transactions",
  requireAuth,
  requireWritableAccount,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;
    if (!isRecord(body)) {
      res.status(400).json({ success: false, message: "Transaction details are invalid." });
      return;
    }

    const kind = body.kind;
    const amount = body.amount;
    const description =
      typeof body.description === "string" ? body.description.trim() : "";
    const date = body.date;
    const productId =
      body.productId === undefined || body.productId === null || body.productId === ""
        ? null
        : Number(body.productId);
    const quantity = body.quantity === undefined ? null : body.quantity;

    if (
      (kind !== "SALE" && kind !== "PURCHASE" && kind !== "EXPENSE") ||
      !isPositiveNumber(amount) ||
      description.length === 0 ||
      description.length > 255 ||
      !validDate(date) ||
      (productId !== null &&
        (!Number.isSafeInteger(productId) || productId <= 0)) ||
      (quantity !== null &&
        (typeof quantity !== "number" ||
          !Number.isFinite(quantity) ||
          quantity <= 0)) ||
      ((productId === null) !== (quantity === null)) ||
      (kind === "EXPENSE" && productId !== null)
    ) {
      res.status(400).json({ success: false, message: "Transaction details are invalid." });
      return;
    }

    let connection: PoolConnection | undefined;
    let transactionStarted = false;
    try {
      const userId = userIdFrom(res);
      connection = await pool.getConnection();
      await connection.beginTransaction();
      transactionStarted = true;

      if (productId !== null && quantity !== null) {
        const [products] = await connection.execute<ProductRow[]>(
          `SELECT id, name, unit, opening_stock, low_stock_at
           FROM products WHERE id = ? AND user_id = ? FOR UPDATE`,
          [productId, userId]
        );
        if (products.length === 0) {
          await connection.rollback();
          transactionStarted = false;
          res.status(404).json({
            success: false,
            message: "The selected product was not found.",
          });
          return;
        }

        if (kind === "SALE") {
          const [stockRows] = await connection.execute<StockRow[]>(
            `SELECT COALESCE(
               SUM(
                 CASE
                   WHEN transaction_type = 'PURCHASE' THEN quantity
                   WHEN transaction_type = 'SALE' THEN -quantity
                   ELSE 0
                 END
               ),
               0
             ) AS stock_adjustment
             FROM business_transactions
             WHERE user_id = ? AND product_id = ?`,
            [userId, productId]
          );
          const available =
            Number(products[0].opening_stock) +
            Number(stockRows[0]?.stock_adjustment ?? 0);
          if (quantity > available) {
            try {
              await connection.rollback();
              transactionStarted = false;
            } catch (rollbackError) {
              console.error("Insufficient-stock rollback failed:", rollbackError);
              throw rollbackError;
            }
            res.status(409).json({
              success: false,
              message: `Insufficient stock. ${available} ${products[0].unit} available.`,
            });
            return;
          }
        }
      }

      const [result] = await connection.execute<ResultSetHeader>(
        `INSERT INTO business_transactions
          (user_id, product_id, transaction_type, transaction_date,
           amount, description, quantity)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          productId,
          kind,
          date,
          amount,
          description,
          quantity,
        ]
      );

      await connection.commit();
      transactionStarted = false;
      res.status(201).json({
        success: true,
        data: { id: Number(result.insertId) },
      });
    } catch (error) {
      if (transactionStarted && connection) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error("Transaction rollback failed:", rollbackError);
        }
      }
      console.error("Unable to save transaction:", error);
      res.status(500).json({ success: false, message: "Unable to save transaction." });
    } finally {
      connection?.release();
    }
  }
);

export default router;
