// @summary Resolve the ripgrep binary path, preferring an explicit env override then a bundled asset
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

const windows = process.platform === "win32";
const rgName = windows ? "rg.exe" : "rg";
const aliasDirs = new Map<string, string>();

/**
 * Resolve the `rg` executable to invoke.
 *
 * Resolution order:
 * 1. `DILIGENT_RG_PATH` — an explicit path to the binary.
 * 2. A binary bundled next to the running executable at `assets/bin/rg[.exe]`.
 * 3. Bare `rg`, resolved from `PATH`.
 */
export function resolveRgBinary(): string {
  const fromEnv = process.env.DILIGENT_RG_PATH;
  if (fromEnv) return fromEnv;

  const bundled = join(dirname(process.execPath), "assets", "bin", rgName);
  if (existsSync(bundled)) return bundled;

  return "rg";
}

/** Append a fallback only to the shell child's environment, never to the host's PATH. */
export function addRgToShellPath(env: NodeJS.ProcessEnv, cwd: string): void {
  const rg = resolveRgBinary();
  if (rg === "rg") return;
  const binary = resolve(rg);
  const key = (windows && Object.keys(env).find((name) => name.toUpperCase() === "PATH")) || "PATH";
  // POSIX executables still have a default search path when PATH is unset.
  const path = env[key] ?? (windows ? undefined : "/usr/bin:/bin");
  if (path !== undefined) {
    const searchPath = path
      .split(delimiter)
      .map((dir) => resolve(cwd, dir))
      .join(delimiter);
    if (Bun.which("rg", { PATH: searchPath, cwd })) return;
  }
  try {
    if (!statSync(binary, { throwIfNoEntry: false })?.isFile()) return;
    const name = windows ? basename(binary).toLowerCase() : basename(binary);
    const parent = dirname(binary);
    const dir = name === rgName && !parent.includes(delimiter) ? parent : aliasDirectory(binary);
    if (!dir.includes(delimiter)) env[key] = path === undefined ? dir : `${path}${delimiter}${dir}`;
  } catch {
    // An unreadable binary or unavailable temp directory must not disable unrelated shell commands.
  }
}

function aliasDirectory(binary: string): string {
  const existing = aliasDirs.get(binary);
  if (existing) return existing;
  // Setup is synchronous: concurrent shells cannot observe a half-created entry.
  const dir = mkdtempSync(join(tmpdir(), "diligent-rg-"));
  const alias = join(dir, rgName);
  try {
    // Windows symlinks can require elevated privileges.
    if (windows) copyFileSync(binary, alias);
    else symlinkSync(binary, alias);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  aliasDirs.set(binary, dir);
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may still have the executable open during shutdown.
    }
  });
  return dir;
}
