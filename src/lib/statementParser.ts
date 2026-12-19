export type BankFlowKind = "BANK_IN" | "BANK_OUT";

export type ParsedStatementRow = {
  rowNumber: number;
  date: string;
  description: string;
  amount: number;
  kind: BankFlowKind;
};

function parseDate(value: string): string | null {
  const normalized = value.trim();
  const iso = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const [, year, month, day] = iso;
    return validDate(Number(year), Number(month), Number(day));
  }

  const numeric = normalized.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (numeric) {
    const [, day, month, year] = numeric;
    let numericYear = Number(year);
    if (numericYear < 100) numericYear += numericYear < 70 ? 2000 : 1900;
    return validDate(numericYear, Number(month), Number(day));
  }

  const named = normalized.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s](\d{2,4})$/);
  if (named) {
    const month = new Date(`${named[2]} 1, 2000`).getMonth() + 1;
    let year = Number(named[3]);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    return validDate(year, month, Number(named[1]));
  }
  return null;
}

function validDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function parseAmount(value: string): number | null {
  const cleaned = value.replace(/[^\d.,()-]/g, "").trim();
  if (!/\d/.test(cleaned)) return null;
  const negative = cleaned.includes("(") || cleaned.startsWith("-");
  const numeric = cleaned.replace(/[()-]/g, "");
  const separator = Math.max(numeric.lastIndexOf("."), numeric.lastIndexOf(","));
  let normalized = numeric;
  if (separator >= 0 && numeric.length - separator - 1 <= 2) {
    normalized =
      numeric.slice(0, separator).replace(/[.,]/g, "") +
      "." +
      numeric.slice(separator + 1);
  } else {
    normalized = numeric.replace(/[.,]/g, "");
  }
  const amount = Number(normalized);
  return Number.isFinite(amount) && amount >= 0
    ? negative
      ? -amount
      : amount
    : null;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const source = text.replace(/^\uFEFF/, "");

  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '"') {
      if (quoted && source[index + 1] === '"') {
        field += '"';
        index++;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      row.push(field.trim());
      field = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && source[index + 1] === "\n") index++;
      row.push(field.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  row.push(field.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

function normalizedHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z]/g, "");
}

function findHeader(
  headers: string[],
  alternatives: string[],
): number {
  return headers.findIndex((header) => alternatives.includes(header));
}

const DATE_HEADERS = ["date", "transactiondate", "valuedate", "postingdate"];
const DESCRIPTION_HEADERS = [
  "description",
  "narration",
  "particulars",
  "details",
  "remarks",
  "transactiondescription",
];
const DEBIT_HEADERS = [
  "debit",
  "withdrawal",
  "withdrawals",
  "withdrawaldr",
  "dr",
  "dramount",
  "paid",
];
const CREDIT_HEADERS = [
  "credit",
  "deposit",
  "deposits",
  "depositcr",
  "cr",
  "cramount",
  "received",
];
const AMOUNT_HEADERS = ["amount", "transactionamount"];
const TYPE_HEADERS = [
  "type",
  "transactiontype",
  "drcr",
  "crdr",
  "withdrawaldeposit",
];

export function parseBankStatementCsv(text: string): ParsedStatementRow[] {
  const rows = parseCsvRows(text);
  const headerRowIndex = rows.findIndex((row) => {
    const headers = row.map(normalizedHeader);
    return (
      findHeader(headers, DATE_HEADERS) >= 0 &&
      findHeader(headers, DESCRIPTION_HEADERS) >= 0 &&
      (findHeader(headers, AMOUNT_HEADERS) >= 0 ||
        findHeader(headers, DEBIT_HEADERS) >= 0 ||
        findHeader(headers, CREDIT_HEADERS) >= 0)
    );
  });
  if (headerRowIndex < 0) {
    throw new Error(
      "Could not recognize statement columns. Include Date, Description, and Amount or Debit/Credit columns.",
    );
  }

  const headers = rows[headerRowIndex].map(normalizedHeader);
  const dateIndex = findHeader(headers, DATE_HEADERS);
  const descriptionIndex = findHeader(headers, DESCRIPTION_HEADERS);
  const debitIndex = findHeader(headers, DEBIT_HEADERS);
  const creditIndex = findHeader(headers, CREDIT_HEADERS);
  const amountIndex = findHeader(headers, AMOUNT_HEADERS);
  const typeIndex = findHeader(headers, TYPE_HEADERS);
  const parsed: ParsedStatementRow[] = [];

  rows.slice(headerRowIndex + 1).forEach((row, offset) => {
    const date = parseDate(row[dateIndex] || "");
    const description = (row[descriptionIndex] || "").trim().slice(0, 255);
    const debit = debitIndex >= 0 ? parseAmount(row[debitIndex] || "") : null;
    const credit = creditIndex >= 0 ? parseAmount(row[creditIndex] || "") : null;
    const rawAmount = amountIndex >= 0 ? parseAmount(row[amountIndex] || "") : null;
    if (!date || !description) return;

    let amount: number | null = null;
    let kind: BankFlowKind = "BANK_OUT";
    if ((debit ?? 0) !== 0 || (credit ?? 0) !== 0) {
      if ((debit ?? 0) !== 0 && (credit ?? 0) !== 0) return;
      if ((credit ?? 0) !== 0) {
        kind = "BANK_IN";
        amount = Math.abs(credit as number);
      } else {
        amount = Math.abs(debit as number);
      }
    } else if (rawAmount !== null) {
      const type = (row[typeIndex] || "").toLowerCase();
      kind =
        rawAmount >= 0 && /\b(cr|credit|deposit|received)\b/.test(type)
          ? "BANK_IN"
          : "BANK_OUT";
      amount = Math.abs(rawAmount);
    }
    if (amount === null || amount <= 0) return;
    parsed.push({
      rowNumber: headerRowIndex + offset + 2,
      date,
      description,
      amount: Number(amount.toFixed(2)),
      kind,
    });
  });

  if (parsed.length === 0) {
    throw new Error("No usable transactions were found in this statement.");
  }
  return parsed;
}


export function parseBankStatementText(text: string): ParsedStatementRow[] {
  const parsed: ParsedStatementRow[] = [];

  const lines = text.split(/\r?\n/);
  const datePattern =
    /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{1,2}[-\s][A-Za-z]{3}[-\s]\d{2,4})/;

  const amountPattern = /^[\d,]+(?:\.\d{1,2})?$/;

  // First handle position-preserved PDF rows.
  lines.forEach((line, index) => {
    if (!line.includes("\t")) return;

    const columns = line.split("\t").map((value) => value.trim());
    const date = parseDate(columns[0] || "");
    if (!date) return;

    const description = (columns[1] || "").slice(0, 255);
    const debit = parseAmount(columns[2] || "");
    const credit = parseAmount(columns[3] || "");

    if (!description) return;

    if ((debit ?? 0) > 0 && (credit ?? 0) > 0) return;

    let amount: number;
    let kind: BankFlowKind;

    if ((credit ?? 0) > 0) {
      amount = Math.abs(credit as number);
      kind = "BANK_IN";
    } else if ((debit ?? 0) > 0) {
      amount = Math.abs(debit as number);
      kind = "BANK_OUT";
    } else {
      return;
    }

    parsed.push({
      rowNumber: index + 1,
      date,
      description,
      amount: Number(amount.toFixed(2)),
      kind,
    });
  });

  if (parsed.length > 0) return parsed;

  // Fallback for OCR text and other PDFs without positioned columns.
  const hasDebitColumns = /\b(debit|withdrawal|withdrawals)\b/i.test(text);
  const hasCreditColumns = /\b(credit|deposit|deposits)\b/i.test(text);

  lines.forEach((line, index) => {
    const dateMatch = datePattern.exec(line);
    if (!dateMatch) return;

    const date = parseDate(dateMatch[1]);
    if (!date) return;

    const afterDate = line.slice(dateMatch[0].length).trim();
    const amounts = [...afterDate.matchAll(
      /-?\d[\d,]*(?:\.\d{1,2})?/g,
    )];

    if (!amounts.length) return;

    const description = afterDate
      .slice(0, amounts[0].index)
      .trim()
      .slice(0, 255);

    if (!description) return;

    const marker = afterDate.toLowerCase();
    const hasCredit = /\b(cr|credited|credit|deposit|received)\b/.test(marker);
    const hasDebit = /\b(dr|debited|debit|withdrawal|withdrawn|paid)\b/.test(marker);

    let amount: number | null = null;
    let kind: BankFlowKind = "BANK_OUT";

    if (hasCredit && !hasDebit) {
      amount = parseAmount(amounts[0][0]);
      kind = "BANK_IN";
    } else if (hasDebit && !hasCredit) {
      amount = parseAmount(amounts[0][0]);
      kind = "BANK_OUT";
    } else if (hasDebitColumns && hasCreditColumns && amounts.length >= 2) {
      const debit = parseAmount(amounts[0][0]);
      const credit = parseAmount(amounts[1][0]);

      if (debit !== null && credit !== null) {
        if (credit > 0 && debit === 0) {
          amount = credit;
          kind = "BANK_IN";
        } else if (debit > 0 && credit === 0) {
          amount = debit;
          kind = "BANK_OUT";
        }
      }
    }

    if (amount === null || amount <= 0) return;

    parsed.push({
      rowNumber: index + 1,
      date,
      description,
      amount: Number(Math.abs(amount).toFixed(2)),
      kind,
    });
  });

  if (!parsed.length) {
    throw new Error(
      "No statement rows could be read. Check that transaction dates, descriptions, and debit/credit amounts are visible.",
    );
  }

  return parsed;
}
