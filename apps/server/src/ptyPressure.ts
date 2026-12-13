import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export function ptyWarning(limit: number, listing: string): string | undefined {
  // lsof reports a raw device number per open descriptor. Count shared masters once.
  const used = new Set(listing.match(/^r0x[0-9a-f]+$/gim)).size;
  if (!(limit > 0) || used < limit * 0.8) return;
  return `[termany] High macOS PTY usage (${used}/${limit}). Close unused terminal sessions to free PTYs.`;
}

export async function readPtyWarning() {
  const options = { timeout: 3000 };
  const [limit, listing] = await Promise.all([
    run("/usr/sbin/sysctl", ["-n", "kern.tty.ptmx_max"], options),
    run("/usr/sbin/lsof", ["-nP", "-Fr", "/dev/ptmx"], options),
  ]);
  return ptyWarning(Number(limit.stdout), listing.stdout);
}

let pending = false;
let lastCheck = 0;
let warned = false;

// Coalesce pane restores and retry bursts. Never block spawning or poll idle servers.
export function checkPtyPressure(notify: (message: string) => void) {
  if (process.platform !== "darwin" || pending) return;
  pending = true;
  setTimeout(async () => {
    lastCheck = Date.now();
    try {
      const warning = await readPtyWarning();
      if (warning && !warned) {
        console.warn(warning);
        notify(warning);
      }
      warned = !!warning;
    } catch {
      // lsof can return no matches after the last short-lived PTY exits.
    } finally {
      pending = false;
    }
  }, Math.max(250, lastCheck + 10_000 - Date.now())).unref();
}
