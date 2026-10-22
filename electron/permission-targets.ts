import { basename } from 'node:path';

export interface PermissionTarget {
  /** Name macOS shows in the privacy list. */
  name: string;
  /** Exact bundle that has to be in the list. */
  path: string;
}

/** The `.app` bundle containing an executable, e.g. /x/Electron.app for /x/Electron.app/Contents/MacOS/Electron. */
export function bundleOfExecutable(executablePath: string): string | null {
  const index = executablePath.indexOf('.app/');
  return index === -1 ? null : executablePath.slice(0, index + 4);
}

function target(executablePath: string): PermissionTarget | null {
  const path = bundleOfExecutable(executablePath);
  return path ? { name: basename(path, '.app'), path } : null;
}

/**
 * The two programs a user has to allow in System Settings: the app itself (Accessibility, for auto-paste) and the hotkey
 * helper (Input Monitoring, for the key press). The privacy list shows only names, and a development machine has several
 * different `Electron.app` copies, so the list can look enabled while this copy is not; the full paths settle which one.
 */
export function permissionTargets(appExecutable: string, helperExecutable: string) {
  return { app: target(appExecutable), helper: target(helperExecutable) };
}
