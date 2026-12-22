/**
 * Real connectivity probe (D4 — offline full mode).
 *
 * `navigator.onLine` alone only says whether the browser thinks it has a
 * network interface; the server can still be down. The app is "online"
 * only when the browser is online AND the API answers /healthz. There is
 * no simulated-offline toggle anywhere in this module.
 */

export function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine;
}

export async function probeServerReachable(): Promise<boolean> {
  if (!isBrowserOnline()) return false;
  try {
    const res = await fetch('/healthz', { method: 'GET', cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  }
}
