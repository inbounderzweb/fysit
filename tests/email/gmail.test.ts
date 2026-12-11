// The real Nodemailer code runs here against a local fake SMTP server.
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createGmailSender, readGmailConfig } from "@/lib/email/gmail";
import { EmailError, type EmailErrorCode } from "@/lib/email/errors";

const config = { user: "sender@example.com", appPassword: "testapppassword" };
const message = { to: "customer@example.com", subject: "Hello", text: "Hi there" };

/** `replies` overrides the server's answer to a command (AUTH, MAIL, or END for the message body). */
async function fakeSmtp(t: TestContext, replies: { AUTH?: string; MAIL?: string; END?: string } = {}) {
  const received = { recipients: [] as string[], mime: "", messages: 0 };
  const server = createServer((socket) => {
    let buffer = "";
    let inData = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 fake ESMTP");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            received.messages += 1;
            say(replies.END ?? "250 OK");
          } else received.mime += `${line}\r\n`;
          continue;
        }
        const command = line.split(" ")[0].toUpperCase();
        if (command === "EHLO") say("250-fake\r\n250 AUTH PLAIN");
        else if (command === "AUTH") say(replies.AUTH ?? "235 Accepted");
        else if (command === "MAIL") say(replies.MAIL ?? "250 OK");
        else if (command === "RCPT") {
          received.recipients.push(line.slice(line.indexOf("<") + 1, line.indexOf(">")));
          say("250 OK");
        } else if (command === "DATA") {
          inData = true;
          say("354 Go ahead");
        } else if (command === "QUIT") socket.end("221 Bye\r\n");
        else say("250 OK");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => void server.close());

  const { port } = server.address() as AddressInfo;
  return { received, send: createGmailSender(config, { host: "127.0.0.1", port, secure: false, ignoreTLS: true }) };
}

const rejectsWith = (promise: Promise<unknown>, code: EmailErrorCode) =>
  assert.rejects(promise, (error) => error instanceof EmailError && error.code === code);

let logs: unknown[][] = [];
beforeEach(() => {
  logs = [];
  for (const level of ["info", "error"] as const) {
    mock.method(console, level, (...args: unknown[]) => void logs.push(args));
  }
});

describe("Gmail sender", () => {
  it("sends to every recipient and returns the message ID", async (t) => {
    const smtp = await fakeSmtp(t);
    const result = await smtp.send({
      ...message,
      to: ["a@example.com", "b@example.com"],
      cc: "c@example.com",
      bcc: "hidden@example.com",
      replyTo: "reply@example.com",
      html: "<h1>Hi there</h1>",
    });

    assert.match(result.messageId, /^<.+>$/);
    const { mime, recipients } = smtp.received;
    assert.deepEqual(recipients, ["a@example.com", "b@example.com", "c@example.com", "hidden@example.com"]);
    assert.match(mime, /^From: .*<sender@example\.com>\r$/m);
    assert.match(mime, /^Reply-To: reply@example\.com\r$/m);
    assert.match(mime, /multipart\/alternative/);
    assert.doesNotMatch(mime, /hidden@example\.com/);
  });

  const failures: [string, Parameters<typeof fakeSmtp>[1], EmailErrorCode][] = [
    ["a wrong app password", { AUTH: "535 5.7.8 Username and Password not accepted" }, "AUTH_FAILED"],
    ["too many logins", { AUTH: "454 4.7.0 Too many login attempts" }, "RATE_LIMITED"],
    ["the daily limit", { MAIL: "550 5.4.5 Daily user sending limit exceeded" }, "RATE_LIMITED"],
    ["a refused message", { END: "552 5.7.0 Message refused" }, "INVALID_MESSAGE"],
  ];

  for (const [name, replies, code] of failures) {
    it(`reports ${name} as ${code}`, async (t) => {
      const smtp = await fakeSmtp(t, replies);
      await rejectsWith(smtp.send(message), code);
    });
  }

  it("reports an unreachable server", async () => {
    const send = createGmailSender(config, { host: "127.0.0.1", port: 1, secure: false });
    await rejectsWith(send(message), "PROVIDER_UNAVAILABLE");
  });

  it("rejects header injection before sending", async (t) => {
    const smtp = await fakeSmtp(t);
    for (const bad of [
      { subject: "Hello\r\nBcc: victim@example.com" },
      { to: "a@example.com\r\nBcc: victim@example.com" },
      { replyTo: "a@example.com, victim@example.com" },
    ]) {
      await rejectsWith(smtp.send({ ...message, ...bad }), "INVALID_MESSAGE");
    }
    assert.equal(smtp.received.messages, 0);
  });

  it("keeps credentials and content out of errors and logs", async (t) => {
    const smtp = await fakeSmtp(t, { END: `554 failed for ${message.to}` });
    const error = await smtp.send(message).catch((caught: unknown) => caught);
    const output = JSON.stringify([logs, error, (error as Error).stack]);
    for (const secret of [config.appPassword, message.to, message.text]) {
      assert.ok(!output.includes(secret), `leaked: ${secret}`);
    }
  });

  it("ignores the spaces in a pasted app password", () => {
    const read = readGmailConfig({ GMAIL_USER: config.user, GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop" });
    assert.equal(read.appPassword, "abcdefghijklmnop");
  });

  it("reports missing configuration", () => {
    assert.throws(() => readGmailConfig({}), (error) => error instanceof EmailError && error.code === "NOT_CONFIGURED");
  });
});
