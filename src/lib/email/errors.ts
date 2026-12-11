import type { z } from "zod";

const ERRORS = {
  INVALID_MESSAGE: { status: 400, message: "Failed to send email: the message is invalid" },
  NOT_CONFIGURED: { status: 503, message: "Failed to send email: email is not configured on the server" },
  AUTH_FAILED: { status: 502, message: "Failed to send email: Gmail rejected the username or app password" },
  RATE_LIMITED: { status: 429, message: "Failed to send email: Gmail sending limit reached, try again later" },
  PROVIDER_UNAVAILABLE: {
    status: 502,
    message: "Failed to send email: no confirmation from Gmail. Check the Sent folder before retrying",
  },
  SEND_FAILED: { status: 500, message: "Failed to send email" },
} as const;

export type EmailErrorCode = keyof typeof ERRORS;

/**
 * The only error the email module throws. It carries no cause on purpose:
 * SMTP errors can quote recipient addresses and the server's reply, which must
 * never reach a log or a response.
 */
export class EmailError extends Error {
  readonly code: EmailErrorCode;
  readonly status: number;
  readonly errors?: Record<string, string[]>;
  /** Nodemailer's error code and the SMTP status (e.g. "EAUTH 535"); safe to log. */
  readonly reason?: string;

  constructor(code: EmailErrorCode, details: { errors?: Record<string, string[]>; reason?: string } = {}) {
    super(ERRORS[code].message);
    this.name = "EmailError";
    this.code = code;
    this.status = ERRORS[code].status;
    this.errors = details.errors;
    this.reason = details.reason;
  }
}

export function validationError(error: z.ZodError): EmailError {
  const errors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const field = String(issue.path[0] ?? "body");
    (errors[field] ??= []).push(issue.message);
  }
  return new EmailError("INVALID_MESSAGE", { errors });
}

type SmtpErrorShape = {
  code?: string;
  responseCode?: number;
  response?: string;
};

const CONNECTION_CODES = new Set(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "EPROTOCOL"]);

/** Maps anything thrown while talking to Gmail's SMTP server onto an EmailError. */
export function toEmailError(error: unknown): EmailError {
  if (error instanceof EmailError) return error;

  const { code, responseCode, response } = (error ?? {}) as SmtpErrorShape;
  const reason = [code, responseCode].filter(Boolean).join(" ") || undefined;
  const as = (result: EmailErrorCode) => new EmailError(result, { reason });

  // 421 and 454 ask the client to slow down; 5.4.5 is the daily sending limit.
  if (responseCode === 421 || responseCode === 454 || /\b5\.4\.5\b/.test(response ?? "")) {
    return as("RATE_LIMITED");
  }
  if (code === "EAUTH") return as("AUTH_FAILED");
  if (code === "EENVELOPE" || code === "EMESSAGE") return as("INVALID_MESSAGE");
  if (code && CONNECTION_CODES.has(code)) return as("PROVIDER_UNAVAILABLE");
  return as("SEND_FAILED");
}
