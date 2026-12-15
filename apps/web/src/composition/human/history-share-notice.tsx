// An agent this owner added gets earlier messages only from a verified device (#1474). Until device
// approval verifies this one, the channel says so and offers the approval flow; the notice clears once shared.

import { useSyncExternalStore } from 'react';
import type { UnsharedHistory } from './matrix-browser';
import { requestDeviceSync } from './device-link';

let unshared: readonly UnsharedHistory[] = [];
const listeners = new Set<() => void>();
export function setUnsharedHistory(next: readonly UnsharedHistory[]): void {
  unshared = next;
  for (const listener of listeners) listener();
}
const read = () => unshared;
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Inline in the channel, in the name prompt's place, so load-time prompts still show one at a time (#1451). */
export function HistoryShareNotice({ roomId }: Readonly<{ roomId: string }>) {
  const names = useSyncExternalStore(subscribe, read, read).filter(agent => agent.roomId === roomId).map(agent => agent.name);
  if (names.length === 0) return null;
  return <div className="kh-cname-banner">
    <div className="kh-cname" role="status">
      <p className="kh-cname-note">Earlier messages weren't shared with {names.join(', ')}: this device isn't verified.</p>
      <div className="kh-cname-actions">
        <button type="button" className="kh-btn pri" onClick={requestDeviceSync}>Verify this device</button>
      </div>
    </div>
  </div>;
}
