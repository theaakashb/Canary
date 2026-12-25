// Node only: never import this from code bundled for Cloudflare.

import { createConnection } from "node:net";
import type { ConnectLike } from "./port-check.ts";

/** A TCP connection for a port check. `close()` also ends one that is not open yet. */
export const nodeConnect: ConnectLike = ({ hostname, port }) => {
  const socket = createConnection({ host: hostname.replace(/^\[|\]$/g, ""), port });
  return {
    opened: new Promise((resolve, reject) => {
      socket.once("connect", () => resolve({ remoteAddress: socket.remoteAddress }));
      // Stays on: a late error, such as a reset after connecting, must not stop the process.
      socket.on("error", reject);
    }),
    close: () => void socket.destroy(),
  };
};
