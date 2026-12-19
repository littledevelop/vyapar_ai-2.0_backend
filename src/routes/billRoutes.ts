import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { createWorker, PSM } from "tesseract.js";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createCanvas } from "@napi-rs/canvas";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../config/db.js";
import {
  requireAuth,
  requireWritableAccount,
} from "../middleware/auth.js";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const ALLOWED_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
]);

type Category = "Sales" | "Purchase" | "Kharch";
type ReviewStatus = "PENDING" | "APPROVED";

export const BILL_REVIEW_CONFIDENCE_THRESHOLD = 70;

export function reviewStatusForConfidence(confidence: number): ReviewStatus {
  return confidence < BILL_REVIEW_CONFIDENCE_THRESHOLD ? "PENDING" : "APPROVED";
}

type ExtractedBill = {
  shopName: string;
  date: string;
  totalAmount: number;
  items: string[];
  category: Category;
  confidence: number;
};



function parseAmount(value: string): number | null {
  const cleaned = value.replace(/[^\d.,]/g, "");
if (!/\d/.test(cleaned)) {
  return null;
}
  if (!cleaned) return null;

  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  const lastSeparator = Math.max(lastDot, lastComma);

  if (lastSeparator === -1) {
    return Number(cleaned);
  }

  const decimalDigits =
    cleaned.length - lastSeparator - 1;

  // Treat 1 or 2 digits after the last separator as decimals.
  if (decimalDigits === 1 || decimalDigits === 2) {
    const normalized =
      cleaned.slice(0, lastSeparator).replace(/[.,]/g, "") +
      "." +
      cleaned.slice(lastSeparator + 1);

    return Number(normalized);
  }

  // Otherwise, treat separators as thousands separators.
  return Number(cleaned.replace(/[.,]/g, ""));
}


function parseAmountInWords(text: string): number | null {
  const phrases = [
    ...text.matchAll(
      /\b(?:INR|UAE\s+Dirham|AED)\b([\s\S]{0,120}?)\bonly\b/gi
    ),
  ];

  // Tesseract often truncates "ten" and "thirty" to "tem" and "thi".
  const smallNumbers: Record<string, number> = {
    zero: 0, one: 1, two: 2, three: 3, four: 4,
    five: 5, six: 6, seven: 7, eight: 8, nine: 9,
    ten: 10, eleven: 11, twelve: 12, thirteen: 13,
    fourteen: 14, fifteen: 15, sixteen: 16,
    seventeen: 17, eighteen: 18, nineteen: 19,
    tem: 10,
  };

  const tens: Record<string, number> = {
    twenty: 20, thirty: 30, forty: 40, fifty: 50,
    sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    thi: 30,
  };

  for (const phrase of phrases) {
    const tokens = phrase[1].toLowerCase().match(/[a-z]+/g) || [];

    let group = 0;
    let total = 0;
    let recognized = 0;
    let hasScale = false;

    for (const word of tokens) {
      if (smallNumbers[word] !== undefined) {
        group += smallNumbers[word];
        recognized++;
      } else if (tens[word] !== undefined) {
        group += tens[word];
        recognized++;
      } else if (word === "hundred") {
        group = Math.max(group, 1) * 100;
        recognized++;
        hasScale = true;
      } else if (["thousand", "lakh", "lakhs", "lak", "lac", "lacs", "crore"].includes(word)) {
        const scale =
          word === "thousand" ? 1_000 :
          ["lakh", "lakhs", "lak", "lac", "lacs"].includes(word) ? 100_000 :
          10_000_000;

        total += Math.max(group, 1) * scale;
        group = 0;
        recognized++;
        hasScale = true;
      } else if (word !== "and" && word !== "rupees") {
        recognized = 0;
        break;
      }
    }

    if (hasScale && recognized >= 2) {
      const amount = total + group;

      if (Number.isSafeInteger(amount) && amount > 0) {
        return amount;
      }
    }
  }

  return null;
}




export function parseBillText(text: string, ocrConfidence: number): ExtractedBill {
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error("No readable text found in the bill.");
  }

  // Identify shop name from the first few meaningful lines.
  const shopName =
  lines.slice(0, 6)
    .find(line =>
      /[a-zA-Z]/.test(line) &&
      !/tax invoice|bill|purchase order/i.test(line)
    )
    ?.split(/[\u0900-\u097F\u0A80-\u0AFF]/)[0]
    .trim() || "";

  // Extract date without inventing a date when missing.
  
  // Extract dates including OCR variations like 18.4pr2019




const dateMatch = text.match(
  /\b(\d{1,2}[./-](?:\d{1,2}[A-Za-z]{0,3}|[A-Za-z]{3,4}\d{0,2}|[A-Za-z]{3,4})[./-]?\d{4}|\d{1,2}-[A-Za-z]{3}-\d{2,4}|\d{4}-\d{2}-\d{2})\b/i
);

console.log("DATE MATCH:", dateMatch?.[1] || "Not found");


 
let date = "";

if (dateMatch) {
  const raw = dateMatch[1].trim();

  let day = 0;
  let month = 0;
  let year = 0;

  // Format: YYYY-MM-DD
  const isoDate = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  // Format: 18.04.2019 or 18/04/2019
  const numericDate = raw.match(
    /^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/
  );

  // OCR format: 18.4pr2019
  const ocrDate = raw.match(
    /^(\d{1,2})[./-](\d{1,2})[a-z]{1,4}[./-]?(\d{4})$/i
  );

  // Format: 18-Apr-2019 or 7-Mar-18
  const namedDate = raw.match(
    /^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/
  );

  if (isoDate) {
    year = Number(isoDate[1]);
    month = Number(isoDate[2]);
    day = Number(isoDate[3]);
  } else if (numericDate) {
    day = Number(numericDate[1]);
    month = Number(numericDate[2]);
    year = Number(numericDate[3]);
  } else if (ocrDate) {
    day = Number(ocrDate[1]);
    month = Number(ocrDate[2]);
    year = Number(ocrDate[3]);
  } else if (namedDate) {
    day = Number(namedDate[1]);
    month = new Date(
      `${namedDate[2]} 1, 2000`
    ).getMonth() + 1;
    year = Number(namedDate[3]);
  }

  if (year < 100 && year > 0) {
    year += 2000;
  }

  const parsed = new Date(year, month - 1, day);

  if (
    year > 0 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= 31 &&
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  ) {
    date = [
      year,
      String(month).padStart(2, "0"),
      String(day).padStart(2, "0"),
    ].join("-");
  }
}

console.log("FINAL PARSED DATE:", date || "Not found");

  // Search for explicit final-total labels first.
  const totalPatterns = [
      /grand\s*total/i,
  /amount\s*payable/i,
  /net\s*amount/i,
  /total\s*payable/i,
  /amount\s*chargeable/i,
  /invoice\s*total/i,
  /total\s*amount/i,
  /total\s+([\d,]+(?:\.\d{1,2})?)/i,
  /^\s*total\b/i,
  ];
const amountRegex =
  /(?:₹|rs\.?|inr|aed|usd)\s*(\d[\d.,]*)|(?:^|\s)(\d[\d.,]*)/i;

  // First priority: amount written in words.
// This prevents quantity values such as "1 nos"
// from being mistaken for the invoice total.
let totalAmount: number | null = parseAmountInWords(text);

  if (totalAmount === null) {
  for (const pattern of totalPatterns) {
    for (let i = 0; i < lines.length; i++) {
      if (pattern.test(lines[i])) {
        const candidates = [
          lines[i],
          lines[i + 1] || "",
          lines[i + 2] || "",
          lines[i + 3] || "",
        ];

        for (const candidate of candidates) {
          const match = candidate.match(amountRegex);

          if (match) {
            const amount = parseAmount(match[1] || match[2] || "");

            // Ignore quantity-only values like "1 nos".
            if (
              amount !== null &&
              amount > 0 &&
              !/^\s*\d+\s*(nos?|pcs?|units?)\s*$/i.test(candidate)
            ) {
              totalAmount = amount;
              break;
            }
          }
        }
      }

      if (totalAmount !== null) break;
    }

    if (totalAmount !== null) break;
  }
}

  if (!shopName) {
    throw new Error(
      "Shop name could not be identified. Please enter it manually."
    );
  }

  if (totalAmount === null) {
    totalAmount = parseAmountInWords(text);
  }

  if (totalAmount === null) {
    throw new Error(
      "Bill total could not be identified. Please enter it manually."
    );
  }


  const descriptionStart = lines.findIndex(line =>
    /description\s+of\s+goods/i.test(line)
  );

  const descriptionEnd = lines.findIndex((line, index) =>
    index > descriptionStart &&
    /amount\s+chargeable|declaration/i.test(line)
  );

  const productLines =
    descriptionStart >= 0
      ? lines.slice(
          descriptionStart + 1,
          descriptionEnd > descriptionStart
            ? descriptionEnd
            : lines.length
        )
      : [];

  const items: string[] = [];

  for (const line of productLines) {
    // Match product names even when OCR separates price into another line.
    const cleaned = line
      .replace(/^[\s|[\]'"‘’]+/, "")
      .replace(/^\d+\s*/, "")
      .replace(/[|[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (
      /[a-zA-Z]/.test(cleaned) &&
      !/\d[\d,]*\.?\d*/.test(cleaned) &&
      !/^(description|quantity|rate|per|amount|vat|no|nos|total|output|cgst|sgst)$/i.test(cleaned)
    ) {
      const item = cleaned
        .replace(/[^\w\s&+().-]/g, "")
        .trim();

      if (
        item.length > 2 &&
        !items.some(existing => existing.toLowerCase() === item.toLowerCase())
      ) {
        items.push(item);
      }
    }
  }

  let category: Category = "Purchase";

  if (/electricity|rent|transport|repair|stationery|packaging|expense/i.test(text)) {
    category = "Kharch";
  } else if (/tax invoice|customer|sold to/i.test(text)) {
    category = "Sales";
  }

  const confidence = Math.max(
    0,
    Math.min(100, Math.round(ocrConfidence))
  );

  return {
    shopName,
    date,
    totalAmount,
    items,
    category,
    confidence,
  };
}



async function extractTextFromImage(
  buffer: Buffer
): Promise<{ text: string; confidence: number }> {
  const worker = await createWorker("eng");

  try {
    await worker.setParameters({
  tessedit_pageseg_mode: PSM.SPARSE_TEXT,
  preserve_interword_spaces: "1",
});

    const result = await worker.recognize(buffer);

    return {
      text: result.data.text,
      confidence: result.data.confidence,
    };
  } finally {
    await worker.terminate();
  }
}


async function extractTextFromPdf(buffer: Buffer): Promise<{ text: string; confidence: number }> {
  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  }).promise;

  const worker = await createWorker("eng+hin+guj");
  const extractedPages: string[] = [];
  const confidenceScores: number[] = [];

  try {
    const pageCount = Math.min(pdf.numPages, 5);

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 2 });

      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height)
      );

      const context = canvas.getContext("2d");

      await page.render({
        canvas: canvas as never,
        canvasContext: context as never,
        viewport,
      }).promise;

      const imageBuffer = canvas.toBuffer("image/png");
      const result = await worker.recognize(imageBuffer);

      extractedPages.push(result.data.text);
      confidenceScores.push(result.data.confidence);
    }
  } finally {
    await worker.terminate();
  }

  const averageConfidence = confidenceScores.length
    ? confidenceScores.reduce((sum, value) => sum + value, 0) / confidenceScores.length
    : 0;

  return {
    text: extractedPages.join("\n"),
    confidence: averageConfidence,
  };
}

router.post(
  "/extract-bill",
  upload.single("file"),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const file = req.file;

      if (!file) {
        res.status(400).json({
          success: false,
          message: "No bill file was uploaded.",
        });
        return;
      }

      if (!ALLOWED_TYPES.has(file.mimetype)) {
        res.status(400).json({
          success: false,
          message: "Only JPG, PNG, WEBP or PDF files are supported.",
        });
        return;
      }

      const result =
        file.mimetype === "application/pdf"
          ? await extractTextFromPdf(file.buffer)
          : await extractTextFromImage(file.buffer);


          console.log("RAW OCR TEXT:\n", result.text);

          const bill = parseBillText(result.text, result.confidence);

          console.log("OCR extracted text:",result.text);

          res.json({
            success: true,
            data: bill,
          });

    } catch (error) {
      console.error("Bill OCR error:", error);

      const message =
        error instanceof Error
          ? error.message
          : "Unable to process bill.";

      res.status(500).json({
        success: false,
        message,
      });
    }
  }
);


type SavedBillRow = RowDataPacket & {
  id: number | string;
  shop_name: string;
  bill_date: string;
  total_amount: number | string;
  category: Category;
  confidence: number | string;
  review_status: ReviewStatus;
  extracted_data: unknown;
  items?: unknown;
};

type BillSchemaColumn = RowDataPacket & {
  column_name: string;
  extra: string;
};

let billSchemaPromise:
  | Promise<{ idAutoIncrement: boolean; hasLegacyItems: boolean }>
  | undefined;

async function getBillSchema(): Promise<{
  idAutoIncrement: boolean;
  hasLegacyItems: boolean;
}> {
  if (!billSchemaPromise) {
    const schemaLookup = pool
      .execute<BillSchemaColumn[]>(
        `SELECT column_name, extra
         FROM information_schema.columns
         WHERE table_schema = DATABASE()
           AND table_name = 'bills'
           AND column_name IN ('id', 'items')`
      )
      .then(([columns]) => {
        const idColumn = columns.find((column) => column.column_name === "id");
        if (!idColumn) throw new Error("The bills table has no id column.");
        return {
          idAutoIncrement: idColumn.extra.toLowerCase().includes("auto_increment"),
          hasLegacyItems: columns.some((column) => column.column_name === "items"),
        };
      });
    billSchemaPromise = schemaLookup.catch((error: unknown) => {
      billSchemaPromise = undefined;
      throw error;
    });
  }
  return billSchemaPromise;
}

function isBillCategory(value: unknown): value is Category {
  return value === "Sales" || value === "Purchase" || value === "Kharch";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidBillDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function extractSavedItems(value: unknown, legacyItems?: unknown): string[] {
  let extracted = value;
  if (typeof value === "string") {
    try {
      extracted = JSON.parse(value) as unknown;
    } catch {
      extracted = null;
    }
  }
  if (typeof extracted === "object" && extracted !== null) {
    const items = (extracted as { items?: unknown }).items;
    if (Array.isArray(items)) {
      return items.filter((item): item is string => typeof item === "string");
    }
  }
  let items = legacyItems;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items) as unknown;
    } catch {
      return [];
    }
  }
  return Array.isArray(items)
    ? items.filter((item): item is string => typeof item === "string")
    : [];
}

// Save bill to MySQL
router.post("/bills", requireAuth, requireWritableAccount, async (req, res) => {
  try {
    const {
      shopName,
      date,
      totalAmount,
      items,
      category,
      confidence,
    } = req.body;

    if (
      typeof shopName !== "string" ||
      !shopName.trim() ||
      shopName.length > 255 ||
      typeof date !== "string" ||
      !isValidBillDate(date) ||
      typeof totalAmount !== "number" ||
      !Number.isFinite(totalAmount) ||
      totalAmount < 0 ||
      !Array.isArray(items) ||
      !items.every((item: unknown) => typeof item === "string") ||
      !isBillCategory(category)
    ) {
      return res.status(400).json({
        success: false,
        message: "Required bill details are missing",
      });
    }

    const extractedData = {
      shopName: shopName.trim(),
      date,
      totalAmount,
      items,
      category,
      confidence:
        typeof confidence === "number" && Number.isFinite(confidence)
          ? Math.max(0, Math.min(100, Math.round(confidence)))
          : 0,
    };
    const reviewStatus = reviewStatusForConfidence(extractedData.confidence);
    const billSchema = await getBillSchema();
    const id = billSchema.idAutoIncrement ? null : randomUUID();
    const columns = [
      "user_id",
      "shop_name",
      "bill_date",
      "total_amount",
      "category",
      "confidence",
      "review_status",
      "extracted_data",
    ];
    
    const values: Array<string | number> = [
      res.locals.authUserId,
      shopName.trim(),
      date,
      totalAmount,
      category,
      extractedData.confidence,
      reviewStatus,
      JSON.stringify(extractedData),
    ];

    if (id !== null) {
      columns.unshift("id");
      values.unshift(id);
    }
    if (billSchema.hasLegacyItems) {
      columns.push("items");
      values.push(JSON.stringify(items));
    }
    const [result] = await pool.execute<ResultSetHeader>(
      `INSERT INTO bills (${columns.join(", ")})
       VALUES (${values.map(() => "?").join(", ")})`,
      values
    );

    res.status(201).json({
      success: true,
      message: "Bill saved successfully",
      data: { id: id ?? String(result.insertId) },
    });
  } catch (error) {
    console.error("Save bill error:", error);

    res.status(500).json({
      success: false,
      message: "Unable to save bill",
    });
  }
});

// Get saved bills
router.get("/bills", requireAuth, async (_req, res) => {
  try {
    const billSchema = await getBillSchema();
    const legacyItemsColumn = billSchema.hasLegacyItems ? ", items" : "";
    const [rows] = await pool.execute<SavedBillRow[]>(
      `SELECT id, shop_name, DATE_FORMAT(bill_date, '%Y-%m-%d') AS bill_date,
              total_amount, category, confidence, review_status,
              extracted_data${legacyItemsColumn}
       FROM bills
       WHERE user_id = ?
       ORDER BY bill_date DESC, id DESC`,
      [res.locals.authUserId]
    );

    res.json({
      success: true,
      data: rows.map((row) => ({
        id: String(row.id),
        shopName: row.shop_name,
        date: row.bill_date,
        totalAmount: Number(row.total_amount),
        items: extractSavedItems(row.extracted_data, row.items),
        category: row.category,
        confidence: Number(row.confidence),
        reviewStatus: row.review_status,
      })),
    });
  } catch (error) {
    console.error("Get bills error:", error);

    res.status(500).json({
      success: false,
      message: "Unable to fetch bills",
    });
  }
});

router.patch(
  "/bills/:id/review",
  requireAuth,
  requireWritableAccount,
  async (req, res) => {
    const billId = req.params.id;
    const body: unknown = req.body;
    if (!/^[\w-]{1,100}$/.test(billId) || !isRecord(body)) {
      res.status(400).json({
        success: false,
        message: "Bill review details are invalid.",
      });
      return;
    }

    const { shopName, date, totalAmount, category } = body;
    if (
      typeof shopName !== "string" ||
      !shopName.trim() ||
      shopName.length > 255 ||
      typeof date !== "string" ||
      !isValidBillDate(date) ||
      typeof totalAmount !== "number" ||
      !Number.isFinite(totalAmount) ||
      totalAmount < 0 ||
      !isBillCategory(category)
    ) {
      res.status(400).json({
        success: false,
        message: "Correct the bill details before confirming.",
      });
      return;
    }

    const normalizedShopName = shopName.trim();
    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `UPDATE bills
         SET shop_name = ?,
             bill_date = ?,
             total_amount = ?,
             category = ?,
             review_status = 'APPROVED',
             extracted_data = JSON_SET(
               COALESCE(extracted_data, JSON_OBJECT()),
               '$.shopName', ?,
               '$.date', ?,
               '$.totalAmount', ?,
               '$.category', ?
             )
         WHERE id = ? AND user_id = ? AND review_status = 'PENDING'`,
        [
          normalizedShopName,
          date,
          totalAmount,
          category,
          normalizedShopName,
          date,
          totalAmount,
          category,
          billId,
          res.locals.authUserId,
        ]
      );
      if (result.affectedRows === 0) {
        res.status(409).json({
          success: false,
          message: "This bill is no longer waiting for review.",
        });
        return;
      }
      res.json({
        success: true,
        message: "Bill reviewed and included in totals.",
      });
    } catch (error) {
      console.error("Review bill error:", error);
      res.status(500).json({
        success: false,
        message: "Unable to confirm this bill review.",
      });
    }
  }
);

router.patch(
  "/bills/:id",
  requireAuth,
  requireWritableAccount,
  async (req, res) => {
    const billId = req.params.id;
    const category: unknown = req.body?.category;
    if (!/^[\w-]{1,100}$/.test(billId) || !isBillCategory(category)) {
      res.status(400).json({
        success: false,
        message: "Bill update is invalid.",
      });
      return;
    }

    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `UPDATE bills
         SET category = ?
         WHERE id = ? AND user_id = ?`,
        [category, billId, res.locals.authUserId]
      );
      if (result.affectedRows === 0) {
        res.status(404).json({ success: false, message: "Bill not found." });
        return;
      }
      res.json({ success: true, message: "Bill updated." });
    } catch (error) {
      console.error("Update bill error:", error);
      res.status(500).json({ success: false, message: "Unable to update bill." });
    }
  }
);

router.delete(
  "/bills/:id",
  requireAuth,
  requireWritableAccount,
  async (req, res) => {
    const billId = req.params.id;
    if (!/^[\w-]{1,100}$/.test(billId)) {
      res.status(400).json({
        success: false,
        message: "Bill ID is invalid.",
      });
      return;
    }

    try {
      const [result] = await pool.execute<ResultSetHeader>(
        "DELETE FROM bills WHERE id = ? AND user_id = ? AND review_status = 'APPROVED'",
        [billId, res.locals.authUserId]
      );
      if (result.affectedRows === 0) {
        res.status(404).json({
          success: false,
          message: "Bill not found or is still awaiting review.",
        });
        return;
      }
      res.json({ success: true, message: "Bill deleted." });
    } catch (error) {
      console.error("Delete bill error:", error);
      res.status(500).json({ success: false, message: "Unable to delete bill." });
    }
  }
);


export default router;
