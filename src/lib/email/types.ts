/** The rendered parts of an email, as produced by the templates. */
export type EmailContent = {
  subject: string;
  html: string;
  text: string;
};

export type SendEmailResult = {
  /** The Message-ID header of the sent email. */
  messageId: string;
};

export type GmailConfig = {
  /** The sending mailbox; used to sign in and as the From address. */
  user: string;
  appPassword: string;
};

export type SendEmailResponse =
  | { success: true; message: string; messageId: string }
  | { success: false; message: string; code: string; errors?: Record<string, string[]> };
