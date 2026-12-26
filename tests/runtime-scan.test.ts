import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const modulePath = "../scripts/release/fingerprint-file.mjs";
const chunk = 1024 * 1024;
const patterns = ["fixture-path", "path", "missing", "edgetail", "tail", "fixture-path"].map(s => Buffer.from(s));

it("matches whole-file checksums and literal searches across read boundaries", async () => {
  const { scanFile } = await import(modulePath);
  const root = mkdtempSync(join(tmpdir(), "resource-scan-"));
  try {
    const path = join(root, "binary");
    const multi = Buffer.alloc(2 * chunk + 4, 0xff);
    multi.write("fixture-path", chunk - 1);
    multi.write("edge", chunk * 2 - 4);
    multi.write("tail", chunk * 2);
    for (const bytes of [Buffer.alloc(0), Buffer.from("path"), multi.subarray(0, chunk), multi]) {
      writeFileSync(path, bytes);
      const matches = patterns.map(pattern => bytes.includes(pattern));
      expect(await scanFile(path, patterns)).toEqual({
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        matches
      });
      const scanOnly = await scanFile(path, patterns, { checksum: false });
      expect(scanOnly.matches).toEqual(matches);
      expect(scanOnly.sha256).toBeUndefined();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
