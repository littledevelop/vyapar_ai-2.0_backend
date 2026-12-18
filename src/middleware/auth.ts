import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { RowDataPacket } from "mysql2";
import pool from "../config/db.js";

type SessionRow = RowDataPacket & {
  user_id: number | string;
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
      `SELECT user_id
       FROM auth_sessions
       WHERE token_hash = ? AND expires_at > CURRENT_TIMESTAMP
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
