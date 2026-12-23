import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A self-signed certificate for 127.0.0.1 and 127.0.0.2, made by openssl for
 * this test run. The key is read into memory and its temporary directory
 * removed at once; nothing is committed.
 */
export function makeCertificate(bits = 2048): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "canary-tls-"));
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", `rsa:${bits}`, "-nodes", "-sha256", "-days", "1",
        "-subj", "/CN=self-signed.example",
        "-addext", "subjectAltName=DNS:self-signed.example,IP:127.0.0.1,IP:127.0.0.2",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
