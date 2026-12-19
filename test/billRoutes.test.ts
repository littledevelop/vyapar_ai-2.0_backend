import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseBillText,
  reviewStatusForConfidence,
} from "../src/routes/billRoutes.js";

test("holds bills below the review confidence threshold out of totals", () => {
  assert.equal(reviewStatusForConfidence(40), "PENDING");
  assert.equal(reviewStatusForConfidence(69), "PENDING");
  assert.equal(reviewStatusForConfidence(70), "APPROVED");
});

test("parses an OCR-damaged Indian amount in words", () => {
  const text = [
    "Ace Mobile Manufacturer Pvt Ltd",
    "Tax invoice",
    "INR Tem Lak Thi Two Thousand Only",
  ].join("\n");

  assert.equal(parseBillText(text, 90).totalAmount, 1_032_000);
});

test("parses a standard amount in words", () => {
  const text = [
    "Ace Mobile Manufacturer Pvt Ltd",
    "INR One Lakh Thirty Two Thousand Only",
  ].join("\n");

  assert.equal(parseBillText(text, 90).totalAmount, 132_000);
});

test("continues to parse a labeled numeric total", () => {
  const text = [
    "Ace Mobile Manufacturer Pvt Ltd",
    "Grand Total 1,032,000",
  ].join("\n");

  assert.equal(parseBillText(text, 90).totalAmount, 1_032_000);
});

test("parses an AED total without confusing the invoice quantity", () => {
  const text = [
    "Jehan Electronics",
    "Total",
    "1 nos",
    "AED 20,000.00",
  ].join("\n");

  assert.equal(parseBillText(text, 90).totalAmount, 20_000);
});
