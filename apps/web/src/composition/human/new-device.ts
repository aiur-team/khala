// Kept apart from browser-api.ts, which must never reach the local bundle.
export const deviceIdKey = (ownerId: string): string => `khala.matrix.device.v1:${ownerId}`;
const replacementKey = (ownerId: string): string => `khala.matrix.replace.v1:${ownerId}`;

/**
 * The signed-in owner chose to start over in this browser. The next load enrols a new, unlinked device, exactly as a
 * new browser profile would. The old crypto store stays on disk untouched.
 */
export function requestNewDevice(ownerId: string): void {
  globalThis.sessionStorage.setItem(replacementKey(ownerId), '1');
  globalThis.localStorage.removeItem(deviceIdKey(ownerId));
}

/** True once per request: a later loss asks the owner again. */
export function takeNewDeviceRequest(ownerId: string): boolean {
  const requested = globalThis.sessionStorage?.getItem(replacementKey(ownerId)) === '1';
  globalThis.sessionStorage?.removeItem(replacementKey(ownerId));
  return requested;
}
