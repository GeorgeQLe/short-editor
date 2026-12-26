import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const jobs = (memory: string, cpus: string) => execFileSync("bash", ["-c", `
  source scripts/release/common.sh
  sysctl() {
    case "$2" in
      hw.memsize) value="$TEST_MEMORY" ;;
      hw.logicalcpu) value="$TEST_CPUS" ;;
      *) return 1 ;;
    esac
    echo "$value"
    [[ "$value" != "fail" ]]
  }
  release_jobs
`], { encoding: "utf8", env: { ...process.env, TEST_MEMORY: memory, TEST_CPUS: cpus } }).trim();

it.skipIf(process.platform === "win32")("selects one compile job on small hosts and preserves larger hosts", () => {
  expect(jobs("4294967296", "4")).toBe("1");
  expect(jobs("8589934592", "8")).toBe("1");
  expect(jobs("17179869184", "12")).toBe("12");
});

it.skipIf(process.platform === "win32")("always supplies a positive job count when hardware detection fails", () => {
  for (const value of ["fail", "", "0", "unknown"]) {
    expect(jobs(value, "8")).toBe("1");
    expect(jobs("17179869184", value)).toBe("1");
  }
});
