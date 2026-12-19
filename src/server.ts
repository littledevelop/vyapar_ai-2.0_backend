import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import billRoutes from "./routes/billRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import operationsRoutes from "./routes/operationsRoutes.js";
import assistantRoutes from "./routes/assistantRoutes.js";
dotenv.config();
import pool, { ensureDatabaseSchema } from "./config/db.js";

const app = express();
const PORT = Number(process.env.PORT || "5000");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

const frontendOrigin = process.env.FRONTEND_URL
  ? new URL(process.env.FRONTEND_URL).origin
  : process.env.NODE_ENV === "production"
    ? undefined
    : "http://localhost:5173";
if (!frontendOrigin) {
  throw new Error("FRONTEND_URL is required in production.");
}

app.use(
  cors({
    origin: frontendOrigin,
  })
);

app.use(express.json({ limit: "64kb" }));
app.use("/api", authRoutes);
app.use("/api", operationsRoutes);
app.use("/api", assistantRoutes);
app.use("/api", billRoutes);

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      success: true,
      message: "Backend and MySQL connected successfully",
    });
  } catch (error) {
    console.error("Database connection error:", error);

    res.status(500).json({
      success: false,
      message: "MySQL connection failed",
    });
  }
});

try {
  await ensureDatabaseSchema();
  app.listen(PORT, () => {
    console.log(`VyaparAI PRO backend is running on port ${PORT}`);
  });
} catch (error) {
  console.error("Database schema initialization failed:", error);
  throw new Error(
    "Database startup blocked: required account, inventory, or statement schema could not be prepared.",
  );
}
