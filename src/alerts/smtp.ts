// The smallest SMTP client an alert needs. The password and the message only
// travel on an encrypted connection whose certificate was checked. What the
// server says is never shown, because it can repeat what was sent: only its
// number, in Canary's own words.

import { SMTPS_PORT, type MailSettings } from "./address.ts";

/** A connection to a mail server: `worker-mail.ts` makes one on Cloudflare, `node-mail.ts` on Docker/Node. */
export interface MailSocket {
  /** Resolves when the connection is open and, on port 465, encrypted. */
  opened: Promise<unknown>;
  /** The next bytes, or null at the end. */
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  /** Encrypts the connection; resolves once the certificate and host name were checked. */
  startTls(): Promise<void>;
  /** Resolves when the connection is gone. On a Worker that waits for one that is still being opened. */
  close(): Promise<unknown>;
}

/** `encrypted` means from the start; otherwise `startTls` follows. An IPv6 `hostname` is in brackets. */
export type MailConnect = (
  address: { hostname: string; port: number; encrypted: boolean },
  signal: AbortSignal,
) => MailSocket | Promise<MailSocket>;

/**
 * At most `max` connections at once. A place is free again when its connection
 * is gone, so on a Worker a silent mail server keeps one until the tick ends
 * and can never take those of the other alerts and the heartbeat.
 */
export function limitConnections(connect: MailConnect, max: number): MailConnect {
  let open = 0;
  const waiting = new Set<() => void>();
  const free = (): void => {
    open -= 1;
    waiting.values().next().value?.();
  };
  return async (address, signal) => {
    while (open >= max) {
      await new Promise<void>((resolve, reject) => {
        const next = (): void => {
          waiting.delete(next);
          resolve();
        };
        waiting.add(next);
        signal.addEventListener("abort", () => {
          waiting.delete(next);
          reject(new Error("stopped"));
        }, { once: true });
      });
    }
    open += 1;
    try {
      const socket = await connect(address, signal);
      const close = (): Promise<unknown> => {
        const gone = socket.close();
        gone.then(free, free);
        return gone;
      };
      return { ...socket, close };
    } catch (error) {
      free();
      throw error;
    }
  };
}

const encoder = new TextEncoder();

function base64(text: string): string {
  return btoa(Array.from(encoder.encode(text), (byte) => String.fromCharCode(byte)).join(""));
}

/** RFC 2047: text that is not plain ASCII, or looks encoded already, goes in encoded words. 39 bytes each keep every line, with `Subject: `, within its 76 characters. */
function encodeHeader(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text) && !text.includes("=?")) return text;
  const words: string[] = [];
  let word = "";
  for (const point of text) {
    if (encoder.encode(word + point).length > 39) {
      words.push(word);
      word = "";
    }
    word += point;
  }
  return [...words, word].map((part) => `=?UTF-8?B?${base64(part)}?=`).join("\r\n ");
}

/** The message as DATA sends it, dots stuffed and ended. `id` is the part of the Message-ID before the `@`. */
export function mailMessage(mail: MailSettings, content: { subject: string; text: string }, id: string, now: Date): string {
  const lines = content.text.split("\n").map((line) => line.replace(/\p{Cc}/gu, " "));
  const plain = lines.every((line) => /^[\x20-\x7e]{0,998}$/.test(line));
  const body = plain ? lines.join("\r\n") : base64(lines.join("\r\n")).replace(/.{76}(?=.)/g, "$&\r\n");
  const message = [
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${id}@${mail.from.split("@")[1]}>`,
    `From: Canary <${mail.from}>`,
    `To: <${mail.to}>`,
    `Subject: ${encodeHeader(content.subject.replace(/\p{Cc}/gu, " "))}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Transfer-Encoding: ${plain ? "7bit" : "base64"}`,
    // Keeps out-of-office replies away.
    "Auto-Submitted: auto-generated",
    "",
    body,
  ].join("\r\n");
  return `${message.replace(/^\./gm, "..")}\r\n.`;
}

/** Why a message was not accepted. The text is safe to store and show. */
export class MailError extends Error {
  permanent: boolean;
  constructor(message: string, permanent: boolean) {
    super(message);
    this.permanent = permanent;
  }
}

/** RFC 5321, 4.5.3.1.4: the longest command a server must take, without its CRLF. */
const COMMAND_LIMIT = 510;

/** The longest answer read, all its lines together. */
const ANSWER_LIMIT = 16 * 1024;

/**
 * One message over `socket`, which the caller closes. Resolves once the server
 * took it; throws a `MailError`, or anything at all after `signal`.
 */
export async function sendMail(
  socket: MailSocket,
  mail: MailSettings,
  password: string | null,
  message: string,
  signal: AbortSignal,
): Promise<void> {
  const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
  stopped.catch(() => undefined);
  /** A step of the connection, with what to say when it fails. */
  const io = async <T>(work: Promise<T>, failed: string): Promise<T> => {
    try {
      return await Promise.race([work, stopped]);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      throw new MailError(typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? `${failed} (${code})` : failed, false);
    }
  };
  const BROKEN = "the connection to the mail server broke off";

  let unread = "";
  let decoder = new TextDecoder();
  /** One answer: its number, and the text of its lines. */
  const answer = async (): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = [];
    let size = 0;
    for (;;) {
      const end = unread.indexOf("\n");
      if (end === -1) {
        const bytes = await io(socket.read(), BROKEN);
        if (bytes === null) throw new MailError(BROKEN, false);
        size += bytes.byteLength;
        if (size > ANSWER_LIMIT) throw new MailError("the server did not answer like a mail server", false);
        unread += decoder.decode(bytes, { stream: true });
        continue;
      }
      const line = /^(\d{3})(?:([ -])(.*))?$/.exec(unread.slice(0, end).replace(/\r$/, ""));
      unread = unread.slice(end + 1);
      if (line === null) throw new MailError("the server did not answer like a mail server", false);
      lines.push(line[3] ?? "");
      if (line[2] !== "-") return { code: Number(line[1]), lines };
    }
  };
  const write = (text: string): Promise<void> => io(socket.write(encoder.encode(`${text}\r\n`)), BROKEN);
  /** Send a command and take only `wanted` for an answer. A 5xx will not change by trying again. */
  const ask = async (text: string | null, wanted: number, refused: string): Promise<string[]> => {
    if (text !== null) await write(text);
    const { code, lines } = await answer();
    // 251 is a recipient the server passes on.
    if (code !== wanted && !(wanted === 250 && code === 251)) throw new MailError(`the mail server answered ${code}: ${refused}`, code >= 500);
    return lines;
  };
  // An address literal: a Worker has no host name, and a real one would only tell the server about the home network.
  const hello = async (): Promise<string[]> => (await ask("EHLO [127.0.0.1]", 250, "it refused the greeting")).slice(1);

  const encrypted = mail.port === SMTPS_PORT;
  await io(socket.opened, `could not connect to the mail server${encrypted ? ", or its certificate was not accepted" : ""}`);
  await ask(null, 220, "it refused the connection");
  if (!encrypted) {
    if (!(await hello()).some((line) => /^STARTTLS\s*$/i.test(line))) {
      throw new MailError("the mail server does not offer STARTTLS on this port, so nothing was sent", true);
    }
    await ask("STARTTLS", 220, "it refused to start encryption");
    // Whatever came before the encryption could be from anybody on the way.
    if (unread !== "") throw new MailError("the mail server sent more than it should before encryption, so nothing was sent", false);
    decoder = new TextDecoder();
    await io(socket.startTls(), "the connection could not be encrypted, or the mail server's certificate was not accepted");
  }
  const offers = await hello();
  if (password !== null) {
    const methods = offers.flatMap((line) => /^AUTH[ =](.*)$/i.exec(line)?.[1].toUpperCase().split(/\s+/) ?? []);
    const refused = "it refused the user name or password";
    if (methods.includes("PLAIN")) {
      const response = base64(`\0${mail.user}\0${password}`);
      const command = `AUTH PLAIN ${response}`;
      if (command.length <= COMMAND_LIMIT) await ask(command, 235, refused);
      else {
        // RFC 4954, 4: a response too long for the command follows on its own line, of up to 12,288 characters.
        await ask("AUTH PLAIN", 334, refused);
        await ask(response, 235, refused);
      }
    } else if (methods.includes("LOGIN")) {
      await ask("AUTH LOGIN", 334, refused);
      await ask(base64(mail.user), 334, refused);
      await ask(base64(password), 235, refused);
    } else throw new MailError("the mail server offers no sign-in with a password that Canary knows (PLAIN or LOGIN)", true);
  }
  await ask(`MAIL FROM:<${mail.from}>`, 250, "it refused the sender");
  await ask(`RCPT TO:<${mail.to}>`, 250, "it refused the recipient");
  await ask("DATA", 354, "it refused the message");
  await ask(message, 250, "it refused the message");
  // The message is delivered; how the goodbye goes changes nothing.
  await write("QUIT").catch(() => undefined);
}
