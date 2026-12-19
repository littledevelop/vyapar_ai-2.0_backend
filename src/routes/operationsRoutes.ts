import { createHash } from "node:crypto";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import pool from "../config/db.js";
import {
  extractTextFromImage,
  extractTextFromPdf,
} from "../lib/documentText.js";
import {
  parseBankStatementCsv,
  parseBankStatementText,
  type BankFlowKind,
  type ParsedStatementRow,
} from "../lib/statementParser.js";
import {
  requireAuth,
  requireWritableAccount,
} from "../middleware/auth.js";

const router = Router();
const statementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});
const statementMimeTypes = new Set([
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

type ProductRow = RowDataPacket & {
  id: number | string;
  name: string;
  unit: string;
  opening_stock: number | string;
  low_stock_at: number | string;
  unit_cost: number | string | null;
  sale_price: number | string | null;
};

type TransactionRow = RowDataPacket & {
  id: number | string;
  product_id: number | string | null;
  transaction_type: "SALE" | "PURCHASE" | "EXPENSE" | BankFlowKind;
  transaction_date: string;
  amount: number | string;
  description: string;
  quantity: number | string | null;
  unit_price: number | string | null;
  cost_basis: number | string | null;
  import_key: string | null;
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

type StatementImportRow = Omit<ParsedStatementRow, "kind"> & {
  kind: "SALE" | "PURCHASE" | "EXPENSE" | BankFlowKind;
  direction: BankFlowKind;
};

function validStatementRows(
  value: unknown,
): value is StatementImportRow[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 1000 &&
    value.every(
      (row) =>
        isRecord(row) &&
        Number.isSafeInteger(row.rowNumber) &&
        Number(row.rowNumber) > 0 &&
        validDate(row.date) &&
        typeof row.description === "string" &&
        row.description.trim().length > 0 &&
        row.description.length <= 255 &&
        isPositiveNumber(row.amount) &&
        row.amount <= 999_999_999_999.99 &&
        (row.direction === "BANK_IN" || row.direction === "BANK_OUT") &&
        (row.kind === "SALE" ||
          row.kind === "PURCHASE" ||
          row.kind === "EXPENSE" ||
          row.kind === "BANK_IN" ||
          row.kind === "BANK_OUT") &&
        ((row.direction === "BANK_IN" &&
          (row.kind === "BANK_IN" || row.kind === "SALE")) ||
          (row.direction === "BANK_OUT" &&
            (row.kind === "BANK_OUT" ||
              row.kind === "PURCHASE" ||
              row.kind === "EXPENSE"))),
    )
  );
}

router.post(
  "/bank-statement/preview",
  requireAuth,
  statementUpload.single("file"),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const file = req.file;
      if (!file) {
        res.status(400).json({
          success: false,
          message: "Choose a CSV, PDF, JPG, PNG, or WEBP bank statement.",
        });
        return;
      }

      const fileExtension = file.originalname.split(".").pop()?.toLowerCase();
      const isCsv =
        fileExtension === "csv" ||
        file.mimetype === "text/csv" ||
        file.mimetype === "application/csv" ||
        file.mimetype === "application/vnd.ms-excel";
      if (!isCsv && !statementMimeTypes.has(file.mimetype)) {
        res.status(400).json({
          success: false,
          message: "Only CSV, PDF, JPG, PNG, or WEBP statements are supported.",
        });
        return;
      }

      let parsed: ParsedStatementRow[];
      let ocrConfidence: number | null = null;
      let ocrWarning: string | null = null;
      if (isCsv) {
        try {
          parsed = parseBankStatementCsv(file.buffer.toString("utf8"));
        } catch (error) {
          res.status(422).json({
            success: false,
            message:
              error instanceof Error
                ? error.message
                : "No usable transactions were found in this CSV.",
          });
          return;
        }
      } else {
        let extracted: { text: string; confidence: number };
        let pdfPages: { pagesRead: number; totalPages: number } | null = null;
        try {
          if (file.mimetype === "application/pdf") {
            const pdfText = await extractTextFromPdf(file.buffer);
            extracted = pdfText;
            pdfPages = {
              pagesRead: pdfText.pagesRead,
              totalPages: pdfText.totalPages,
            };
          } else {
            extracted = await extractTextFromImage(file.buffer);
          }
        } catch (error) {
          console.error("Statement OCR failed:", error);
          res.status(500).json({
            success: false,
            message: "Unable to process this statement file.",
          });
          return;
        }
        ocrConfidence = Math.round(extracted.confidence);
        if (
          pdfPages &&
          pdfPages.pagesRead < pdfPages.totalPages
        ) {
          ocrWarning = `Only the first ${pdfPages.pagesRead} of ${pdfPages.totalPages} PDF pages were read. Import the remaining pages separately.`;
        }
        try {
          parsed = parseBankStatementText(extracted.text);
        } catch (error) {
          res.status(422).json({
            success: false,
            message:
              error instanceof Error
                ? error.message
                : "No usable transactions were found in this statement.",
          });
          return;
        }
      }

      if (parsed.length > 1000) {
        res.status(422).json({
          success: false,
          message:
            "This statement contains over 1,000 transactions. Export it in smaller date ranges and upload each part separately.",
        });
        return;
      }

            const batchId = createHash("sha256")
        .update(file.buffer)
        .digest("hex");

      const importKeys = parsed.map((row) =>
        createHash("sha256")
          .update(`${batchId}:${row.rowNumber}`)
          .digest("hex"),
      );

      const [existingRows] = await pool.execute<
        (RowDataPacket & {
          import_key: string;
          transaction_type: TransactionRow["transaction_type"];
        })[]
      >(
        `SELECT import_key, transaction_type
         FROM business_transactions
         WHERE user_id = ?
           AND import_key IN (${importKeys.map(() => "?").join(",")})`,
        [userIdFrom(res), ...importKeys],
      );

      const existingByKey = new Map(
        existingRows.map((row) => [row.import_key, row.transaction_type]),
      );

      const duplicateRows = parsed
        .map((row) => ({
          rowNumber: row.rowNumber,
          kind: existingByKey.get(
            createHash("sha256")
              .update(`${batchId}:${row.rowNumber}`)
              .digest("hex"),
          ),
        }))
        .filter((row) => row.kind !== undefined);

      res.json({
        success: true,
        data: {
          batchId,
          rows: parsed,
          ocrConfidence,
          ocrWarning,
          duplicateRows,
          duplicateCount: duplicateRows.length,
        },
      });
    } catch (error) {
      console.error("Unable to preview bank statement:", error);
      res.status(400).json({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Unable to read this bank statement.",
      });
    }
  },
);

router.post(
  "/bank-statement/import",
  requireAuth,
  requireWritableAccount,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;
    if (
      !isRecord(body) ||
      typeof body.batchId !== "string" ||
      !/^[a-f\d]{64}$/i.test(body.batchId) ||
      !validStatementRows(body.rows)
    ) {
      res.status(400).json({
        success: false,
        message: "Statement rows are invalid. Review the preview and try again.",
      });
      return;
    }

    const rowNumbers = new Set(body.rows.map((row) => row.rowNumber));
    if (rowNumbers.size !== body.rows.length) {
      res.status(400).json({
        success: false,
        message: "Statement rows must have unique source row numbers.",
      });
      return;
    }

    let connection: PoolConnection | undefined;
    let transactionStarted = false;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      transactionStarted = true;
      const userId = userIdFrom(res);
      let imported = 0;
      let duplicates = 0;

      for (const row of body.rows) {
        const importKey = createHash("sha256")
          .update(`${body.batchId}:${row.rowNumber}`)
          .digest("hex");
        try {
          await connection.execute<ResultSetHeader>(
            `INSERT INTO business_transactions
              (user_id, product_id, transaction_type, transaction_date,
               amount, description, quantity, unit_price, cost_basis, import_key)
             VALUES (?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
            [
              userId,
              row.kind,
              row.date,
              row.amount,
              row.description.trim(),
              importKey,
            ],
          );
          imported++;
        } catch (error) {
          if (!duplicateEntry(error)) throw error;
          duplicates++;
        }
      }

      await connection.commit();
      transactionStarted = false;
      res.status(201).json({
        success: true,
        data: { imported, duplicates },
      });
    } catch (error) {
      if (transactionStarted && connection) {
        try {
          await connection.rollback();
        } catch (rollbackError) {
          console.error("Statement import rollback failed:", rollbackError);
        }
      }
      console.error("Unable to import bank statement:", error);
      res.status(500).json({
        success: false,
        message: "Unable to import the reviewed statement.",
      });
    } finally {
      connection?.release();
    }
  },
);

router.get(
  "/operations",
  requireAuth,
  async (_req: Request, res: Response): Promise<void> => {
    try {
      const userId = userIdFrom(res);
      const [productRows, transactionRows, cashSettingRows] = await Promise.all([
        pool.execute<ProductRow[]>(
          `SELECT id, name, unit, opening_stock, low_stock_at,
                  unit_cost, sale_price
           FROM products WHERE user_id = ? ORDER BY name`,
          [userId]
        ),
        pool.execute<TransactionRow[]>(
          `SELECT id, product_id, transaction_type,
                  DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
                  amount, description, quantity, unit_price, cost_basis,
                  import_key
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
            unitCost: numberValue(product.unit_cost),
            salePrice: numberValue(product.sale_price),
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
            unitPrice: numberValue(transaction.unit_price),
            costBasis: numberValue(transaction.cost_basis),
            isBankImport: transaction.import_key !== null,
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

router.put(
  "/products/:id/prices",
  requireAuth,
  requireWritableAccount,
  async (req: Request, res: Response): Promise<void> => {
    const body: unknown = req.body;
    const productId = Number(req.params.id);
    if (
      !Number.isSafeInteger(productId) ||
      productId <= 0 ||
      !isRecord(body)
    ) {
      res.status(400).json({
        success: false,
        message: "Product pricing details are invalid.",
      });
      return;
    }

    const unitCost = body.unitCost;
    const salePrice = body.salePrice;
    if (
      (unitCost !== null &&
        (!isPositiveNumber(unitCost) || unitCost > 999_999_999_999.99)) ||
      (salePrice !== null &&
        (!isPositiveNumber(salePrice) || salePrice > 999_999_999_999.99))
    ) {
      res.status(400).json({
        success: false,
        message: "Enter a valid purchase cost and selling price.",
      });
      return;
    }

    try {
      const userId = userIdFrom(res);
      const [products] = await pool.execute<RowDataPacket[]>(
        "SELECT id FROM products WHERE id = ? AND user_id = ? LIMIT 1",
        [productId, userId],
      );
      if (products.length === 0) {
        res.status(404).json({
          success: false,
          message: "The selected product was not found.",
        });
        return;
      }

      await pool.execute(
        `UPDATE products SET unit_cost = ?, sale_price = ?
         WHERE id = ? AND user_id = ?`,
        [unitCost, salePrice, productId, userId],
      );
      res.json({
        success: true,
        data: { unitCost, salePrice },
      });
    } catch (error) {
      console.error("Unable to update product prices:", error);
      res.status(500).json({
        success: false,
        message: "Unable to update product prices.",
      });
    }
  },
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
    const unitCost =
      body.unitCost === undefined || body.unitCost === null || body.unitCost === ""
        ? null
        : body.unitCost;
    const salePrice =
      body.salePrice === undefined || body.salePrice === null || body.salePrice === ""
        ? null
        : body.salePrice;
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
      lowStockAt < 0 ||
      (unitCost !== null &&
        (!isPositiveNumber(unitCost) || unitCost > 999_999_999_999.99)) ||
      (salePrice !== null &&
        (!isPositiveNumber(salePrice) || salePrice > 999_999_999_999.99))
    ) {
      res.status(400).json({ success: false, message: "Product details are invalid." });
      return;
    }

    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO products
          (user_id, name, unit, opening_stock, low_stock_at, unit_cost, sale_price)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [userIdFrom(res), name, unit, openingStock, lowStockAt, unitCost, salePrice]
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
    const requestedUnitPrice =
      body.unitPrice === undefined || body.unitPrice === null
        ? null
        : body.unitPrice;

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
      (requestedUnitPrice !== null &&
        (!isPositiveNumber(requestedUnitPrice) ||
          requestedUnitPrice > 999_999_999_999.99)) ||
      ((productId === null) !== (quantity === null)) ||
      (productId === null && requestedUnitPrice !== null) ||
      (kind === "EXPENSE" && productId !== null)
    ) {
      res.status(400).json({ success: false, message: "Transaction details are invalid." });
      return;
    }
    if (
      typeof requestedUnitPrice === "number" &&
      typeof quantity === "number" &&
      typeof amount === "number" &&
      Math.abs(amount - quantity * requestedUnitPrice) > 0.02
    ) {
      res.status(400).json({
        success: false,
        message: "Total amount must match quantity multiplied by unit price.",
      });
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
          `SELECT id, name, unit, opening_stock, low_stock_at,
                  unit_cost, sale_price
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

        const product = products[0];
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
          [userId, productId],
        );
        const available =
          Number(product.opening_stock) +
          Number(stockRows[0]?.stock_adjustment ?? 0);
        if (kind === "SALE" && quantity > available) {
            try {
              await connection.rollback();
              transactionStarted = false;
            } catch (rollbackError) {
              console.error("Insufficient-stock rollback failed:", rollbackError);
              throw rollbackError;
            }
            res.status(409).json({
              success: false,
              message: `Insufficient stock. ${available} ${product.unit} available.`,
            });
            return;
        }

        const unitPrice =
          requestedUnitPrice ?? Number((amount / quantity).toFixed(2));
        const costBasis =
          kind === "SALE" ? numberValue(product.unit_cost) : null;

        if (kind === "PURCHASE") {
          const currentUnitCost = numberValue(product.unit_cost);
          const updatedUnitCost =
            available <= 0
              ? unitPrice
              : currentUnitCost === null
                ? null
                : (available * currentUnitCost + quantity * unitPrice) /
                (available + quantity);
          if (updatedUnitCost !== null) {
            await connection.execute(
              `UPDATE products SET unit_cost = ?
               WHERE id = ? AND user_id = ?`,
              [Number(updatedUnitCost.toFixed(2)), productId, userId],
            );
          }
        }

        const [result] = await connection.execute<ResultSetHeader>(
          `INSERT INTO business_transactions
            (user_id, product_id, transaction_type, transaction_date,
             amount, description, quantity, unit_price, cost_basis)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            productId,
            kind,
            date,
            amount,
            description,
            quantity,
            unitPrice,
            costBasis,
          ],
        );

        await connection.commit();
        transactionStarted = false;
        res.status(201).json({
          success: true,
          data: { id: Number(result.insertId) },
        });
        return;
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
