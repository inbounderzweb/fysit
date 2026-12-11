import "server-only";
import nodemailer from "nodemailer";
import { z } from "zod";
import { siteConfig } from "@/config/site";
import { emailMessageSchema, type EmailMessageInput } from "@/validations/email.schema";
import { EmailError, toEmailError, validationError } from "@/lib/email/errors";
import type { GmailConfig, SendEmailResult } from "@/lib/email/types";

const REQUEST_TIMEOUT_MS = 20_000;

export function readGmailConfig(env: Record<string, string | undefined> = process.env): GmailConfig {
  const config = {
    user: env.GMAIL_USER?.trim() ?? "",
    // Google shows app passwords in groups of four; the spaces are not part of it.
    appPassword: env.GMAIL_APP_PASSWORD?.replace(/\s/g, "") ?? "",
  };

  const missing = [
    !z.email().safeParse(config.user).success && "GMAIL_USER",
    !config.appPassword && "GMAIL_APP_PASSWORD",
  ].filter(Boolean);

  if (missing.length > 0) {
    console.error(`Email: missing or invalid environment variables: ${missing.join(", ")}`);
    throw new EmailError("NOT_CONFIGURED");
  }
  return config;
}

/** Whether every setting needed to send is present (not whether Google accepts them). */
export function isEmailConfigured(): boolean {
  const { GMAIL_USER, GMAIL_APP_PASSWORD } = process.env;
  return [GMAIL_USER, GMAIL_APP_PASSWORD].every((value) => value?.trim());
}

/** Sends over Gmail's SMTP server, signing in with an app password. */
export function createGmailSender(
  config: GmailConfig,
  // Lets the tests point at a local SMTP server.
  server: { host: string; port: number; secure: boolean; ignoreTLS?: boolean } = {
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
  }
) {
  const transport = nodemailer.createTransport({
    ...server,
    auth: { user: config.user, pass: config.appPassword },
    connectionTimeout: REQUEST_TIMEOUT_MS,
    greetingTimeout: REQUEST_TIMEOUT_MS,
    socketTimeout: REQUEST_TIMEOUT_MS,
  });

  return async function send(input: EmailMessageInput): Promise<SendEmailResult> {
    // Validated here as well as at the API, so server code that calls the
    // service directly gets the same header-injection protection.
    const parsed = emailMessageSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error);
    const message = parsed.data;
    const recipients = message.to.length + (message.cc?.length ?? 0) + (message.bcc?.length ?? 0);

    try {
      // Never retried automatically: a repeated send is a duplicate email.
      const info = await transport.sendMail({
        from: { name: siteConfig.name, address: config.user },
        to: message.to,
        cc: message.cc,
        bcc: message.bcc,
        replyTo: message.replyTo,
        subject: message.subject,
        html: message.html,
        text: message.text,
        disableFileAccess: true,
        disableUrlAccess: true,
      });

      // The send succeeds if at least one recipient is accepted.
      const rejected = info.rejected.length;
      console.info("Email sent", { messageId: info.messageId, recipients, rejected });
      return { messageId: info.messageId };
    } catch (error) {
      const failure = toEmailError(error);
      console.error("Email failed", { code: failure.code, reason: failure.reason, recipients });
      throw failure;
    }
  };
}

let defaultSender: ReturnType<typeof createGmailSender> | undefined;

/** Sends through the account configured in the environment. Throws EmailError. */
export async function sendEmail(input: EmailMessageInput): Promise<SendEmailResult> {
  defaultSender ??= createGmailSender(readGmailConfig());
  return defaultSender(input);
}
