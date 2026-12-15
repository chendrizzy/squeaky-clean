// Device identity check before every batch (plan §9.3).
import * as fs from "fs";
import type { PlanDrive } from "./types";
import {
  defaultVolumeDeps,
  identityFromDiskutil,
  withTimeout,
  type VolumeDeps,
} from "./volumes";

const FS_TIMEOUT_MS = 2_000;
const DISKUTIL_TIMEOUT_MS = 5_000;

export interface IdentityDeps {
  lstat(p: string): Promise<{ dev: number; isSymbolicLink(): boolean }>;
  realpath(p: string): Promise<string>;
  /** `diskutil info -plist <mount>` stdout; throws on failure */
  diskutilInfo: VolumeDeps["diskutilInfo"];
  fsTimeoutMs?: number;
  diskutilTimeoutMs?: number;
}

export const defaultIdentityDeps: IdentityDeps = {
  lstat: (p) => fs.promises.lstat(p),
  realpath: (p) => fs.promises.realpath(p),
  diskutilInfo: defaultVolumeDeps.diskutilInfo,
};

export type IdentityResult = { ok: true } | { mismatch: string };

/** The mount is still the drive the plan was built for: same dev, realpath and VolumeUUID. Any error = mismatch. */
export async function checkIdentity(
  drive: PlanDrive,
  deps: IdentityDeps = defaultIdentityDeps,
): Promise<IdentityResult> {
  const fsMs = deps.fsTimeoutMs ?? FS_TIMEOUT_MS;
  const m = drive.mount;
  try {
    const st = await withTimeout(deps.lstat(m), fsMs, `lstat ${m}`);
    if (st.isSymbolicLink()) return { mismatch: `${m} is now a symlink` };
    if (st.dev !== drive.stDev)
      return { mismatch: `${m} device ${st.dev} != ${drive.stDev}` };
    const real = await withTimeout(deps.realpath(m), fsMs, `realpath ${m}`);
    if (real !== drive.mountRealpath)
      return { mismatch: `${m} resolves to ${real}` };
    const xml = await withTimeout(
      deps.diskutilInfo(m),
      deps.diskutilTimeoutMs ?? DISKUTIL_TIMEOUT_MS,
      `diskutil ${m}`,
    );
    const id = identityFromDiskutil(xml, m);
    if (id === "dropped" || id.uuid !== drive.uuid)
      return { mismatch: `${m} volume UUID changed` };
    return { ok: true };
  } catch (e) {
    return { mismatch: `${m}: ${(e as Error).message}` };
  }
}
