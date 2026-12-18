import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { isDemoLoginEnabled } from "../src/config/demoAccess.js";
import { requireWritableAccount } from "../src/middleware/auth.js";

test("demo login is disabled in production unless explicitly enabled", () => {
  assert.equal(isDemoLoginEnabled({ NODE_ENV: "production" }), false);
  assert.equal(
    isDemoLoginEnabled({
      NODE_ENV: "production",
      ENABLE_DEMO_LOGIN: "true",
    }),
    true,
  );
  assert.equal(
    isDemoLoginEnabled({
      NODE_ENV: "development",
      ENABLE_DEMO_LOGIN: "false",
    }),
    false,
  );
});

test("demo accounts are denied writes while normal accounts may write", () => {
  const runMiddleware = (authIsDemo: boolean | undefined) => {
    let statusCode = 200;
    let body: unknown;
    let nextCalled = false;
    const response = {
      locals: { authIsDemo },
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(value: unknown) {
        body = value;
        return this;
      },
    } as unknown as Response;

    requireWritableAccount({} as Request, response, () => {
      nextCalled = true;
    });

    return { statusCode, body, nextCalled };
  };

  const demo = runMiddleware(true);
  assert.equal(demo.statusCode, 403);
  assert.equal(demo.nextCalled, false);
  assert.deepEqual(demo.body, {
    success: false,
    message: "Demo accounts are read-only. Changes are not saved.",
  });

  const regular = runMiddleware(false);
  assert.equal(regular.statusCode, 200);
  assert.equal(regular.nextCalled, true);

  const unverified = runMiddleware(undefined);
  assert.equal(unverified.statusCode, 403);
  assert.equal(unverified.nextCalled, false);
});
