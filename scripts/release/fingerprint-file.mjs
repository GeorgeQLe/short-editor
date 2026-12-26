import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export async function fingerprintFile(path) {
  const { size, sha256 } = await scanFile(path);
  return { size, sha256 };
}

// Scan literal byte patterns in the same pass as the digest. Only the longest
// possible partial match needs to survive a read, including a short read.
export async function scanFile(path, patterns = [], { checksum = true } = {}) {
  const hash = checksum ? createHash("sha256") : null;
  const matches = patterns.map(() => false);
  const overlap = Math.max(0, ...patterns.map(pattern => pattern.length - 1));
  const chunk = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(chunk + overlap);
  const file = await open(path, "r");
  let size = 0;
  let retained = 0;
  try {
    for (;;) {
      const { bytesRead } = await file.read(buffer, retained, chunk, null);
      if (!bytesRead) break;
      const window = buffer.subarray(0, retained + bytesRead);
      hash?.update(window.subarray(retained));
      size += bytesRead;
      for (const [index, pattern] of patterns.entries()) {
        if (!matches[index] && window.includes(pattern)) matches[index] = true;
      }
      retained = Math.min(overlap, window.length);
      if (retained) window.copy(buffer, 0, window.length - retained);
    }
    return { size, sha256: hash?.digest("hex"), matches };
  } finally {
    await file.close();
  }
}
