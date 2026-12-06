import type { HumanChannelLinkResult, PersonalChannelLinkResult, RoomId } from '@khala/contracts/messaging/index';

/** The signed-in browser's channel-link endpoints. Results never grant admission. */
export interface HumanChannelLinks {
  resolve(channelUrl: string, signal?: AbortSignal): Promise<HumanChannelLinkResult>;
  /** With `lifetimeMs` (at most 7 days) the server mints a new link; without it, it reuses an unexpired one. */
  personal(roomId: RoomId, signal?: AbortSignal, lifetimeMs?: number): Promise<PersonalChannelLinkResult>;
}
