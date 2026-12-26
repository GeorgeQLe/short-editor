import { readFile } from "node:fs/promises";
import { fingerprintFile } from "./fingerprint-file.mjs";

const [manifestPath, archivePath] = process.argv.slice(2);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const actual = await fingerprintFile(archivePath);
if (actual.size !== manifest.archive.size || actual.sha256 !== manifest.archive.sha256) {
  throw new Error("Staged model archive does not match its manifest");
}
