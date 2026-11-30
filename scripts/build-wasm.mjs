import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const crateDir = resolve(root, "rust", "omr-cv");
const outFile = resolve(root, "public", "omr-assets", "omr-cv.wasm");
const cargoBin =
  process.platform === "win32" &&
  existsSync(resolve(process.env.USERPROFILE ?? "", ".cargo", "bin", "cargo.exe"))
    ? resolve(process.env.USERPROFILE ?? "", ".cargo", "bin", "cargo.exe")
    : "cargo";

// Windows MinGW ld cannot link object files inside non-ASCII paths (e.g. Thai folders).
const targetDir =
  process.env.CARGO_TARGET_DIR ||
  (/[^\x00-\x7F]/.test(crateDir)
    ? resolve(tmpdir(), "scansob-omr-cv-target")
    : resolve(crateDir, "target"));

execFileSync(
  cargoBin,
  ["build", "--release", "--target", "wasm32-unknown-unknown"],
  {
    cwd: crateDir,
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: targetDir },
  },
);

const built = resolve(
  targetDir,
  "wasm32-unknown-unknown",
  "release",
  "scansob_omr_cv.wasm",
);
if (!existsSync(built)) {
  throw new Error(`Expected built WASM at ${built}`);
}

mkdirSync(dirname(outFile), { recursive: true });
copyFileSync(built, outFile);
const bytes = statSync(outFile).size;
console.log(
  `Built ${outFile} (${(bytes / 1024).toFixed(1)} KB uncompressed).`,
);
