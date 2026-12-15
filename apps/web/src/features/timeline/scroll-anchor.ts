// Pure scroll-anchor math. The screen captures/measures real DOM offsets;
// this module only computes the scrollTop that keeps one anchored event at
// its prior viewport offset after items are prepended (pagination) or
// appended (live arrivals) — never a global sequence number (KTD1).

import type { EventId } from '@khala/contracts/messaging/ids';
import type { ReaderAnchor } from './model';

/** Within this distance of the end, the reader is at latest and stays pinned there. */
export const NEAR_BOTTOM_PX = 80;

/** Older history is requested once the reader is this close to the top of what is loaded: two screens ahead. */
export const prefetchDistancePx = (viewportHeight: number) => Math.max(2 * viewportHeight, 800);

/**
 * Whether the reader is pinned to the latest message after a scroll. Reaching
 * the end pins; only moving up away from it un-pins. Downward glides and our
 * own adjustments keep the current state, so background work never un-pins.
 */
export function pinAfterScroll(pinned: boolean, move: Readonly<{ previousTop: number; top: number; distanceFromEnd: number }>): boolean {
  if (move.distanceFromEnd < NEAR_BOTTOM_PX) return true;
  return move.top < move.previousTop ? false : pinned;
}

/** The first of `count` rows (in document order) whose bottom edge is below `viewTop`, or -1. */
export function firstVisibleIndex(count: number, bottomOf: (index: number) => number, viewTop: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (bottomOf(middle) > viewTop) high = middle;
    else low = middle + 1;
  }
  return low < count ? low : -1;
}

export function anchorToTopVisible(eventId: EventId | null, offsetPx: number): ReaderAnchor {
  return eventId ? { eventId, offsetPx } : { atLatest: true };
}

/**
 * Given the anchor captured before a mutation and a way to measure the same
 * event's current offset, returns the scrollTop that restores that offset.
 * Returns `null` when the anchor is `atLatest` (the caller scrolls to the end
 * itself) or the anchored event can no longer be measured (removed/never
 * rendered) — never a discontinuous jump to zero.
 */
export function restoreScrollTop(anchor: ReaderAnchor, measureOffsetTop: (eventId: EventId) => number | null): number | null {
  if ('atLatest' in anchor) return null;
  const offsetTop = measureOffsetTop(anchor.eventId);
  return offsetTop === null ? null : offsetTop - anchor.offsetPx;
}
