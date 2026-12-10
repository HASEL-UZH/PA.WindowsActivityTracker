// Builds the long-lived macOS active window helper (native/macos/active-window.swift) into a
// universal binary at bin/active-window. On other platforms this script does nothing.
//
// If the build fails on a developer machine (for example, without the Xcode command line tools),
// the tracker falls back to get-windows. On CI the build must succeed, so a failure exits non-zero.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "native", "macos", "active-window.swift");
const output = path.join(root, "bin", "active-window");
// Matches LSMinimumSystemVersion of the PersonalAnalytics app.
const minimumMacOS = "13.0";
const architectures = ["arm64", "x86_64"];

const workDir = mkdtempSync(path.join(tmpdir(), "active-window-"));
try {
  const slices = architectures.map((arch) => {
    const slice = path.join(workDir, `active-window-${arch}`);
    execFileSync(
      "xcrun",
      ["swiftc", "-O", "-target", `${arch}-apple-macos${minimumMacOS}`, source, "-o", slice],
      { stdio: "inherit" }
    );
    return slice;
  });

  mkdirSync(path.dirname(output), { recursive: true });
  execFileSync("lipo", ["-create", ...slices, "-output", output], { stdio: "inherit" });
  console.log(`Built macOS active window helper: ${output}`);
} catch (error) {
  console.error("Failed to build the macOS active window helper:", error.message);
  if (process.env.CI) {
    process.exit(1);
  }
  console.warn("Falling back to get-windows, which leaks WindowServer ports on recent macOS versions.");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
