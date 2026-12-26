import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

it("checks the complete member before packaging and fingerprints the on-disk archive", () => {
  // Run the actual CLI with a temporary model inventory next to its dependencies.
  const root = mkdtempSync(join(process.cwd(), ".model test #-"));
  try {
    const script = join(root, "scripts/release/package-model.mjs");
    const source = join(root, "source");
    const output = join(root, "output");
    for (const dir of ["scripts/release", "resources/models", "source"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    for (const name of ["package-model.mjs", "fingerprint-file.mjs", "verify-model-archive.mjs"]) {
      copyFileSync(join("scripts/release", name), join(root, "scripts/release", name));
    }
    // Use incompressible bytes so the archive also spans multiple chunks.
    const data = randomBytes(2 * 1024 * 1024 + 17);
    const file = { path: "model.bin", size: data.length, sha256: digest(data) };
    writeFileSync(join(root, "resources/models/model-upstream.json"),
      JSON.stringify({ repository: "fixture", revision: "test", files: [file] }));
    const member = join(source, file.path);
    const run = () => execFileSync(process.execPath, [script, source, output], { stdio: "pipe" });
    const corrupted = Buffer.from(data);
    corrupted[corrupted.length - 1] ^= 1;
    writeFileSync(member, data.subarray(0, -1));
    expect(run).toThrow(/Invalid model member/);
    writeFileSync(member, corrupted);
    expect(run).toThrow(/Checksum mismatch/);
    expect(readdirSync(output)).toEqual([]);

    writeFileSync(member, data);
    const archive = JSON.parse(run().toString());
    const bytes = readFileSync(join(output, archive.name));
    const manifestPath = readdirSync(output).find(name => name.endsWith(".manifest.json"))!;
    const manifest = JSON.parse(readFileSync(join(output, manifestPath), "utf8"));
    expect(bytes.length).toBeGreaterThan(1024 * 1024);
    expect(archive.size).toBe(bytes.length);
    expect(archive.sha256).toBe(digest(bytes));
    expect(manifest.archive).toEqual(archive);
    expect(manifest.contents).toEqual([{ ...file, path: "small.en/model.bin" }]);
    expect(gunzipSync(bytes).subarray(512, 512 + data.length).equals(data)).toBe(true);
    const verify = () => execFileSync(process.execPath, [
      join(root, "scripts/release/verify-model-archive.mjs"), join(output, manifestPath), join(output, archive.name)
    ], { stdio: "pipe" });
    verify();
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(join(output, archive.name), bytes);
    expect(verify).toThrow(/does not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
