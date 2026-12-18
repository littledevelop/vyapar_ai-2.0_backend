import assert from "node:assert/strict";
import { test } from "node:test";
import { getAssistantErrorResponse } from "../src/services/openai.js";

test("explains exhausted OpenAI credits without returning a generic server error", () => {
  const result = getAssistantErrorResponse({
    status: 429,
    code: "credit_balance_exhausted",
    type: "insufficient_quota",
  }, "Voice Munim");

  assert.equal(result.status, 503);
  assert.match(result.message, /no remaining credits/i);
  assert.match(result.message, /OPENAI_API_KEY/);
});

test("labels exhausted credits with the assistant that failed", () => {
  const result = getAssistantErrorResponse({
    status: 429,
    code: "credit_balance_exhausted",
  }, "Business Health Copilot");

  assert.equal(result.status, 503);
  assert.match(result.message, /Business Health Copilot is unavailable/i);
  assert.doesNotMatch(result.message, /Voice Munim/);
});

test("explains invalid AI credentials", () => {
  const result = getAssistantErrorResponse({ status: 401 }, "Voice Munim");

  assert.equal(result.status, 503);
  assert.match(result.message, /API key was rejected/i);
});
