import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const bash = process.platform === "darwin" ? "/bin/bash" : "bash";
const jobs = (memory: string, cpus: string, failedProbe = "") => execFileSync(bash, ["-c", `
  source scripts/release/common.sh
  sysctl() {
    case "$2" in
      hw.memsize) value="$TEST_MEMORY" ;;
      hw.logicalcpu) value="$TEST_CPUS" ;;
      *) return 1 ;;
    esac
    echo "$value"
    [[ "$2" != "$TEST_FAILED_PROBE" ]]
  }
  release_jobs
`], { encoding: "utf8", env: { ...process.env, TEST_MEMORY: memory, TEST_CPUS: cpus, TEST_FAILED_PROBE: failedProbe } }).trim();

it.skipIf(process.platform === "win32")("selects one compile job on small hosts and preserves larger hosts", () => {
  expect(jobs("4294967296", "4")).toBe("1");
  expect(jobs("8589934592", "8")).toBe("1");
  expect(jobs("17179869184", "12")).toBe("12");
});

it.skipIf(process.platform === "win32")("always supplies a positive job count when hardware detection fails", () => {
  // Ignore even valid-looking output when the command reports a failure.
  expect(jobs("17179869184", "12", "hw.memsize")).toBe("1");
  expect(jobs("17179869184", "12", "hw.logicalcpu")).toBe("1");
  for (const value of ["", "0", "unknown"]) {
    expect(jobs(value, "8")).toBe("1");
    expect(jobs("17179869184", value)).toBe("1");
  }
});
