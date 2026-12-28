import { createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { listen } from "./targets.ts";

export interface ReceivedMail {
  user: string | null;
  password: string | null;
  from: string;
  to: string[];
  /** The message with its dots unstuffed, headers and body. */
  data: string;
}

/**
 * A mail server on a free loopback port, with STARTTLS or, with `encrypted`,
 * TLS from the start. It takes any sign-in. `answers` replaces the answer to a
 * command (`greeting`, `EHLO`, `STARTTLS`, `AUTH`, `MAIL`, `RCPT`, `DATA`,
 * `message`, `QUIT`); an empty one leaves the client waiting.
 */
export interface FakeMail {
  port: number;
  mails: ReceivedMail[];
  /** Every command, with `TLS ` before those that came encrypted. */
  commands: string[];
  answers: Record<string, string>;
  /** What it offers after the encryption, one keyword a line. */
  offers: string[];
  /** Connections open now, and at the same time at most. */
  open(): number;
  maxOpen(): number;
  reset(): void;
  close(): Promise<void>;
}

const unbase64 = (text: string): string => Buffer.from(text, "base64").toString("utf8");

export async function startFakeMail(certificate: { key: string; cert: string }, encrypted = false): Promise<FakeMail> {
  const sockets = new Set<Socket>();
  const context = createSecureContext(certificate);
  let maxOpen = 0;

  const talk = (raw: Socket, socket: Socket, secure: boolean, greet: boolean): void => {
    let buffer = "";
    let mode: "command" | "message" | "login" | "password" | "plain" = "command";
    let mail: ReceivedMail = { user: null, password: null, from: "", to: [], data: "" };
    const say = (command: string, usual: string): boolean => {
      const answer = fake.answers[command] ?? usual;
      if (answer !== "") socket.write(`${answer}\r\n`);
      return answer === usual;
    };
    const command = (line: string): void => {
      if (mode === "plain") {
        [, mail.user, mail.password] = unbase64(line).split("\0");
        mode = "command";
        say("AUTH", "235 welcome");
        return;
      }
      if (mode === "login" || mode === "password") {
        mail[mode === "login" ? "user" : "password"] = unbase64(line);
        if (mode === "password") say("AUTH", "235 welcome");
        else socket.write("334 UGFzc3dvcmQ6\r\n");
        mode = mode === "login" ? "password" : "command";
        return;
      }
      fake.commands.push(`${secure ? "TLS " : ""}${line}`);
      const verb = line.split(" ")[0].toUpperCase();
      // RFC 5321, 4.5.3.1.4: 512 with the CRLF.
      if (line.length > 510) {
        socket.write("500 line too long\r\n");
        return;
      }
      if (verb === "EHLO") say("EHLO", ["mail.example.com", ...(secure ? fake.offers : ["PIPELINING", "STARTTLS"])].map((text, i, all) => `250${i === all.length - 1 ? " " : "-"}${text}`).join("\r\n"));
      else if (verb === "STARTTLS") {
        if (!say("STARTTLS", "220 go ahead")) return;
        socket.removeAllListeners("data");
        talk(raw, new TLSSocket(raw, { isServer: true, secureContext: context }), true, false);
      } else if (line === "AUTH LOGIN") {
        mode = "login";
        socket.write("334 VXNlcm5hbWU6\r\n");
      } else if (line === "AUTH PLAIN") {
        mode = "plain";
        socket.write("334 \r\n");
      } else if (verb === "AUTH") {
        [, mail.user, mail.password] = unbase64(line.split(" ")[2]).split("\0");
        say("AUTH", "235 welcome");
      } else if (verb === "MAIL") {
        mail.from = line.slice("MAIL FROM:".length);
        say("MAIL", "250 ok");
      } else if (verb === "RCPT") {
        mail.to.push(line.slice("RCPT TO:".length));
        say("RCPT", "250 ok");
      } else if (verb === "DATA") {
        if (say("DATA", "354 go on")) mode = "message";
      } else if (verb === "QUIT") say("QUIT", "221 bye");
      else socket.write("500 what\r\n");
    };
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const mark = mode === "message" ? "\r\n.\r\n" : "\r\n";
        const end = buffer.indexOf(mark);
        if (end === -1) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + mark.length);
        if (mode !== "message") {
          command(text);
          continue;
        }
        fake.mails.push({ ...mail, data: text.replace(/^\./gm, "") });
        mail = { ...mail, from: "", to: [], data: "" };
        mode = "command";
        say("message", "250 queued");
      }
    });
    if (greet) say("greeting", "220 mail.example.com ready");
  };

  const server = createServer((raw) => {
    sockets.add(raw);
    maxOpen = Math.max(maxOpen, sockets.size);
    raw.on("error", () => undefined);
    raw.once("close", () => sockets.delete(raw));
    talk(raw, encrypted ? new TLSSocket(raw, { isServer: true, secureContext: context }) : raw, encrypted, true);
  });
  const fake: FakeMail = {
    port: await listen(server),
    mails: [],
    commands: [],
    answers: {},
    offers: ["AUTH PLAIN LOGIN", "8BITMIME"],
    open: () => sockets.size,
    maxOpen: () => maxOpen,
    reset() {
      fake.mails.length = 0;
      fake.commands.length = 0;
      fake.answers = {};
      fake.offers = ["AUTH PLAIN LOGIN", "8BITMIME"];
      maxOpen = 0;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return fake;
}
