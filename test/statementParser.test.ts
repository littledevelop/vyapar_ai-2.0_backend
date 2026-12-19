import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseBankStatementCsv,
  parseBankStatementText,
} from "../src/lib/statementParser.js";

test("parses CSV debit and credit columns without counting balance values", () => {
  const rows = parseBankStatementCsv(
    [
      "Date,Description,Debit,Credit,Balance",
      "2026-12-01,\"UPI, customer payment\",,\"1,500.00\",\"10,500.00\"",
      "02/12/2026,Book supplier,\"800.00\",,\"9,700.00\"",
    ].join("\n"),
  );

  assert.deepEqual(rows, [
    {
      rowNumber: 2,
      date: "2026-12-01",
      description: "UPI, customer payment",
      amount: 1500,
      kind: "BANK_IN",
    },
    {
      rowNumber: 3,
      date: "2026-12-02",
      description: "Book supplier",
      amount: 800,
      kind: "BANK_OUT",
    },
  ]);
});

test("parses a statement CSV with amount and transaction-type columns", () => {
  const rows = parseBankStatementCsv(
    [
      "Posting Date,Narration,Amount,Type",
      "7-Mar-26,Customer deposit,2500.00,CREDIT",
      "8-Mar-26,Monthly account fee,-25.00,DEBIT",
    ].join("\n"),
  );

  assert.deepEqual(
    rows.map(({ date, amount, kind }) => ({ date, amount, kind })),
    [
      { date: "2026-03-07", amount: 2500, kind: "BANK_IN" },
      { date: "2026-03-08", amount: 25, kind: "BANK_OUT" },
    ],
  );
});

test("extracts OCR statement lines only when debit or credit is indicated", () => {
  const rows = parseBankStatementText(
    [
      "01/12/2026 UPI customer CR 1,500.00 10,500.00",
      "02/12/2026 Book supplier DR 800.00 9,700.00",
    ].join("\n"),
  );

  assert.deepEqual(
    rows.map(({ date, amount, kind }) => ({ date, amount, kind })),
    [
      { date: "2026-12-01", amount: 1500, kind: "BANK_IN" },
      { date: "2026-12-02", amount: 800, kind: "BANK_OUT" },
    ],
  );
});

test("uses OCR table headers to distinguish debit, credit and balance columns", () => {
  const rows = parseBankStatementText(
    [
      "Txn Date Description Withdrawals Deposits Balance",
      "01/12/2026 Book supplier 800.00 0.00 9,700.00",
      "02/12/2026 Customer UPI 0.00 1,500.00 11,200.00",
    ].join("\n"),
  );

  assert.deepEqual(
    rows.map(({ date, amount, kind }) => ({ date, amount, kind })),
    [
      { date: "2026-12-01", amount: 800, kind: "BANK_OUT" },
      { date: "2026-12-02", amount: 1500, kind: "BANK_IN" },
    ],
  );
});

test("rejects CSVs without recognizable transaction columns", () => {
  assert.throws(
    () => parseBankStatementCsv("Memo,Value\nLunch,20"),
    /Could not recognize statement columns/,
  );
});
