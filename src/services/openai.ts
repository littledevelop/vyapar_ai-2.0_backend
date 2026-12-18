import OpenAI from "openai";

type AssistantErrorResponse = {
  status: number;
  message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createOpenAIClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured.");
  }
  return new OpenAI({ apiKey });
}

export function getOpenAIModel(): string {
  return process.env.OPENAI_MODEL || "gpt-4o-mini";
}

export function getAssistantErrorResponse(
  error: unknown,
  assistantName: string
): AssistantErrorResponse {
  if (!isRecord(error)) {
    return {
      status: 500,
      message: `${assistantName} could not complete this request. Please try again.`,
    };
  }

  const status = typeof error.status === "number" ? error.status : 0;
  const code = typeof error.code === "string" ? error.code : "";
  const type = typeof error.type === "string" ? error.type : "";

  if (
    code === "credit_balance_exhausted" ||
    code === "insufficient_quota" ||
    type === "insufficient_quota"
  ) {
    return {
      status: 503,
      message:
        `${assistantName} is unavailable because the OpenAI API account has no remaining credits. Add API credits or configure a funded OPENAI_API_KEY in backend/.env.`,
    };
  }

  if (status === 401) {
    return {
      status: 503,
      message:
        `${assistantName} could not connect because the AI service API key was rejected. Check OPENAI_API_KEY in backend/.env.`,
    };
  }

  if (status === 429) {
    return {
      status: 503,
      message:
        `${assistantName} is receiving too many AI requests. Wait a little and try again.`,
    };
  }

  return {
    status: 500,
    message: `${assistantName} could not complete this request. Please try again.`,
  };
}
