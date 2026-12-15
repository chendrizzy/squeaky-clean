import { ensureAgentHome } from "./paths";
import { acquireLock, lockPath } from "./lock";

/** Manual clean/auto wait this long for a running thinning or other clean before refusing. */
export const CLEAN_LOCK_WAIT_MS = 30_000;

/**
 * Runs fn holding the shared agent lock (agent.lock). Busy past the wait: throws, nothing is touched.
 * Call only for the destructive part, never for --dry-run.
 * macOS only: the agent home and the runs the lock guards against (UB thinning, watch) exist only there.
 */
export async function withCleanLock<T>(
  fn: () => Promise<T>,
  waitMs: number = CLEAN_LOCK_WAIT_MS,
): Promise<T> {
  if (process.platform !== "darwin") return fn();
  const home = await ensureAgentHome();
  const lock = await acquireLock(home, { waitMs });
  if (!lock)
    throw new Error(
      `agent busy: another squeaky run holds ${lockPath(home)}; try again when it finishes`,
    );
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
