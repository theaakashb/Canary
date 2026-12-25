import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A self-signed certificate for 127.0.0.1 and 127.0.0.2, made by openssl for
 * this test run, ending `days` from now
 * (in the past when negative). The key is read into memory and its temporary directory
 * removed at once; nothing is committed.
 */
export function makeCertificate(bits = 2048, days = 1): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "canary-tls-"));
  try {
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", `rsa:${bits}`, "-nodes", "-sha256", "-days", String(Math.max(days, 1)),
        "-subj", "/CN=self-signed.example",
        "-addext", "subjectAltName=DNS:self-signed.example,IP:127.0.0.1,IP:127.0.0.2",
        "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    if (days < 0) {
      // `req` refuses a past end date; signing it again does not.
      const signed = execFileSync("openssl", ["x509", "-in", join(dir, "cert.pem"), "-signkey", join(dir, "key.pem"), "-days", String(days)], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      });
      return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: signed };
    }
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
