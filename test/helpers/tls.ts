import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      // Some versions of openssl refuse negative days; `ca` takes dates in every version.
      const date = (ms: number) => new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, "").slice(2);
      writeFileSync(join(dir, "index.txt"), "");
      writeFileSync(
        join(dir, "ca.cnf"),
        `[ca]\ndefault_ca=own\n[own]\ndatabase=${dir}/index.txt\nnew_certs_dir=${dir}\nrand_serial=yes\ndefault_md=sha256\npolicy=any\nx509_extensions=names\n` +
          "[any]\ncommonName=supplied\n[names]\nsubjectAltName=DNS:self-signed.example,IP:127.0.0.1,IP:127.0.0.2\n",
      );
      const end = Date.now() + days * 86_400_000;
      execFileSync(
        "openssl",
        [
          "ca", "-batch", "-notext", "-selfsign", "-config", join(dir, "ca.cnf"), "-keyfile", join(dir, "key.pem"),
          "-cert", join(dir, "cert.pem"), "-ss_cert", join(dir, "cert.pem"), "-startdate", date(end - 86_400_000), "-enddate", date(end), "-out", join(dir, "expired.pem"),
        ],
        { stdio: "ignore" },
      );
      return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "expired.pem"), "utf8") };
    }
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
