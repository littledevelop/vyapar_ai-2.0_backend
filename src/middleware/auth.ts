import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { RowDataPacket } from "mysql2";
import pool from "../config/db.js";

type SessionRow = RowDataPacket & {
  user_id: number | string;
  is_demo: number | string | boolean;
};

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authorization = req.header("authorization") || "";
  const match = authorization.match(/^Bearer ([a-f\d]{64})$/i);

  if (!match) {
    res.status(401).json({
      success: false,
      message: "Please sign in to continue.",
    });
    return;
  }

  const tokenHash = hashSessionToken(match[1]);

  try {
    const [rows] = await pool.execute<SessionRow[]>(
      `SELECT sessions.user_id, users.is_demo
       FROM auth_sessions AS sessions
       INNER JOIN users ON users.id = sessions.user_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > CURRENT_TIMESTAMP
       LIMIT 1`,
      [tokenHash]
    );

    if (rows.length === 0) {
      res.status(401).json({
        success: false,
        message: "Your session has expired. Please sign in again.",
      });
      return;
    }

    const userId = Number(rows[0].user_id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      res.status(401).json({
        success: false,
        message: "The account session is invalid.",
      });
      return;
    }

    res.locals.authUserId = userId;
    res.locals.authIsDemo = Number(rows[0].is_demo) === 1;
    res.locals.authTokenHash = tokenHash;
    next();
  } catch (error) {
    console.error("Authentication check failed:", error);
    res.status(500).json({
      success: false,
      message: "Unable to verify your session.",
    });
  }
}

export function requireWritableAccount(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.locals.authIsDemo !== false) {
    res.status(403).json({
      success: false,
      message: "Demo accounts are read-only. Changes are not saved.",
    });
    return;
  }

  next();
}
