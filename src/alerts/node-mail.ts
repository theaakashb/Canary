// Node only: never import this from code bundled for Cloudflare.

import { createConnection, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { MailConnect } from "./smtp.ts";

export const nodeMail: MailConnect = ({ hostname, port, encrypted }) => {
  const host = hostname.replace(/^\[|\]$/g, "");
  let socket: Socket;
  let failed: Error | undefined;
  /** `event` of the current socket; rejects when that fails or closes first. */
  const once = (event: string): Promise<void> => {
    const current = socket;
    return new Promise((resolve, reject) => {
      const done = (): void => {
        current.off(event, done).off("end", done).off("close", done);
        if (failed) reject(failed);
        else resolve();
      };
      current.on(event, done).on("end", done).on("close", done);
    });
  };
  const use = (next: Socket): void => {
    socket = next;
    // Stays on: a late error must not stop the process. "close" always follows it.
    socket.on("error", (error) => (failed ??= error));
  };
  const secure = (options: { port: number } | { socket: Socket }): Promise<void> => {
    // `rejectUnauthorized` is the default, but an environment variable can change that.
    use(connectTls({ ...options, host, servername: isIP(host) ? "" : host, rejectUnauthorized: true }));
    return opened("secureConnect");
  };
  const opened = async (event: string): Promise<void> => {
    await once(event);
    if (socket.destroyed || socket.readableEnded) throw new Error("closed");
  };
  let ready: Promise<void>;
  if (encrypted) ready = secure({ port });
  else {
    use(createConnection({ host, port }));
    ready = opened("connect");
  }
  // Awaited later; an early failure must not count as unhandled.
  ready.catch(() => undefined);
  return {
    opened: ready,
    async read() {
      for (;;) {
        const bytes = socket.read() as Buffer | null;
        if (bytes !== null) return bytes;
        if (failed) throw failed;
        if (socket.readableEnded || socket.destroyed) return null;
        await once("readable");
      }
    },
    write: (bytes) => new Promise((resolve, reject) => socket.write(bytes, (error) => (error ? reject(error) : resolve()))),
    startTls: () => secure({ socket }),
    async close() {
      socket.destroy();
    },
  };
};
