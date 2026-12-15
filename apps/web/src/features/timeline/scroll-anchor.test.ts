import { describe, expect, it } from 'vitest';
import type { EventId } from '@khala/contracts/messaging/ids';
import { anchorToTopVisible, firstVisibleIndex, NEAR_BOTTOM_PX, pinAfterScroll, prefetchDistancePx, restoreScrollTop } from './scroll-anchor';

describe('anchorToTopVisible', () => {
  it('anchors to the given event and offset', () => {
    expect(anchorToTopVisible('E1' as EventId, 42)).toEqual({ eventId: 'E1', offsetPx: 42 });
  });

  it('falls back to atLatest when there is no top-visible event', () => {
    expect(anchorToTopVisible(null, 0)).toEqual({ atLatest: true });
  });
});

describe('restoreScrollTop', () => {
  it('preserves a selected reading event after 30 rows are prepended', () => {
    const anchor = anchorToTopVisible('E31' as EventId, 12);
    // Before prepend, E31 sat at offsetTop 12 (viewport-relative 12). After 30 rows of
    // 40px each are prepended above it, its new offsetTop is 30 * 40 + 12.
    const measure = (eventId: EventId) => (eventId === 'E31' ? 30 * 40 + 12 : null);
    expect(restoreScrollTop(anchor, measure)).toBe(30 * 40 + 12 - 12);
  });

  it('returns null for an atLatest anchor so the caller scrolls to the end itself', () => {
    expect(restoreScrollTop({ atLatest: true }, () => 999)).toBeNull();
  });

  it('returns null when the anchored event can no longer be measured, never a jump to zero', () => {
    expect(restoreScrollTop(anchorToTopVisible('E1' as EventId, 5), () => null)).toBeNull();
  });

  it('a new live row appended at the end does not move the anchor for a reader scrolled away', () => {
    const anchor = anchorToTopVisible('E5' as EventId, 100);
    const beforeOffset = 500;
    const afterOffset = 500; // appending after E5 does not change E5's own offsetTop
    expect(restoreScrollTop(anchor, () => beforeOffset)).toBe(restoreScrollTop(anchor, () => afterOffset));
  });
});

describe('pinAfterScroll', () => {
  it('pins whenever the reader reaches the end', () => {
    expect(pinAfterScroll(false, { previousTop: 100, top: 900, distanceFromEnd: 0 })).toBe(true);
    expect(pinAfterScroll(false, { previousTop: 900, top: 880, distanceFromEnd: NEAR_BOTTOM_PX - 1 })).toBe(true);
  });

  it('un-pins only when the reader moves up away from the end', () => {
    expect(pinAfterScroll(true, { previousTop: 900, top: 600, distanceFromEnd: 300 })).toBe(false);
  });

  it('stays pinned through a downward glide that has not reached the end yet', () => {
    expect(pinAfterScroll(true, { previousTop: 100, top: 400, distanceFromEnd: 2_000 })).toBe(true);
  });

  it('stays pinned when content grows below without the reader scrolling', () => {
    // A late decrypt or image adds height: same scrollTop, larger distance.
    expect(pinAfterScroll(true, { previousTop: 900, top: 900, distanceFromEnd: 400 })).toBe(true);
  });

  it('keeps a reader who scrolled up unpinned while they scroll down short of the end', () => {
    expect(pinAfterScroll(false, { previousTop: 100, top: 400, distanceFromEnd: 2_000 })).toBe(false);
  });
});

describe('firstVisibleIndex', () => {
  const bottoms = [40, 80, 120, 160];
  it('finds the first row whose bottom is below the viewport top', () => {
    expect(firstVisibleIndex(bottoms.length, at => bottoms[at]!, 0)).toBe(0);
    expect(firstVisibleIndex(bottoms.length, at => bottoms[at]!, 80)).toBe(2);
    expect(firstVisibleIndex(bottoms.length, at => bottoms[at]!, 119)).toBe(2);
  });

  it('returns -1 past the last row or with no rows', () => {
    expect(firstVisibleIndex(bottoms.length, at => bottoms[at]!, 160)).toBe(-1);
    expect(firstVisibleIndex(0, () => 0, 0)).toBe(-1);
  });
});

describe('prefetchDistancePx', () => {
  it('requests older history two screens ahead, never less than 800px', () => {
    expect(prefetchDistancePx(300)).toBe(800);
    expect(prefetchDistancePx(900)).toBe(1_800);
  });
});
