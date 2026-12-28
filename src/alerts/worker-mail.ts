// Cloudflare only: connections to mail servers, over the Workers `connect()`.

import type { MailConnect, MailSocket } from "./smtp.ts";

/** What is used of the runtime's `Socket`. */
interface RuntimeSocket {
  readable: ReadableStream;
  writable: WritableStream;
  opened: Promise<unknown>;
  closed: Promise<unknown>;
  close(): Promise<void>;
  startTls(): RuntimeSocket;
}
type RuntimeConnect = (address: { hostname: string; port: number }, options: { secureTransport: "on" | "starttls"; allowHalfOpen: false }) => RuntimeSocket;

export function workerMail(connect: RuntimeConnect): MailConnect {
  return ({ hostname, port, encrypted }): MailSocket => {
    let socket: RuntimeSocket;
    let reader: ReadableStreamDefaultReader;
    let writer: WritableStreamDefaultWriter;
    const use = (next: RuntimeSocket): void => {
      socket = next;
      // Seen where they are awaited; an early failure must not count as unhandled.
      for (const promise of [socket.opened, socket.closed]) promise.catch(() => undefined);
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
    };
    // The runtime always checks the certificate and the host name.
    use(connect({ hostname, port }, { secureTransport: encrypted ? "on" : "starttls", allowHalfOpen: false }));
    return {
      opened: socket!.opened,
      read: async () => ((await reader.read()).value as Uint8Array | undefined) ?? null,
      write: (bytes) => writer.write(bytes),
      async startTls() {
        reader.releaseLock();
        writer.releaseLock();
        use(socket.startTls());
        await socket.opened;
      },
      close: () => socket.close(),
    };
  };
}
