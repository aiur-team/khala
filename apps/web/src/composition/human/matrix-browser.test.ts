import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientEvent, EventStatus, EventType, Filter, SyncState, MatrixEvent, MatrixEventEvent, Preset, RoomEvent, RoomMemberEvent, Visibility, type EventTimeline, type MatrixClient, type Room } from 'matrix-js-sdk';
import { CryptoEvent, DecryptionFailureCode, EventShieldColour, EventShieldReason, type CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { decodeContentLimits, type MessageContent, type ParticipantView, type RoomId, type EventId } from '@khala/contracts/messaging/index';
import { encodeChannelEvent } from '@khala/contracts/m1/channel-event';
import type { ConversationSummary } from '../../ui/conversation';
import { createSharedConversationIndex, markMatrixRoomRead, memberPresence, hasReadEvent, subscribeTyping, sendTyping, memberSince, departedName, readChannelColors, setOwnArchived, viewerArchived, migrateLegacyArchives, setOwnChannelColors, setOwnChannelName, canRenameChannel, renameChannel, createMatrixRoomRequest, ensureCrossSigning, shareHistoryWithAddedAgents, isPreJoinUndecryptable, decryptTimelineEvents, paginateHistoricalEvents, projectJoinedEncryptedRooms, projectMatrixTimelineEvent, sendApproval, sendRoomMessage, startMatrixClient, subscribeConversationIndex, subscribeRoomDecryption, waitForEncryptedRoom, MatrixSubstrate, SYNC_TIMELINE_LIMIT, observeMembership } from './matrix-browser';

describe('Matrix browser safety boundaries', () => {
  it('sends hosted read markers and clears counts without erasing a newer arrival', async () => {
    const event = new MatrixEvent({ event_id: '$latest', room_id: '!room:example.test', type: EventType.RoomMessage });
    const events = [event];
    const room = { getMyMembership: () => 'join', getLiveTimeline: () => ({ getEvents: () => events }), setUnreadNotificationCount: vi.fn() } as unknown as Room;
    const client = { getRoom: () => room, setRoomReadMarkers: vi.fn(async () => ({})) };
    await markMatrixRoomRead(client, '!room:example.test' as RoomId, '$latest' as EventId);
    expect(client.setRoomReadMarkers).toHaveBeenCalledExactlyOnceWith('!room:example.test', '$latest', event);
    expect(room.setUnreadNotificationCount).toHaveBeenCalledWith('total', 0);
    room.setUnreadNotificationCount = vi.fn();
    client.setRoomReadMarkers.mockImplementationOnce(async () => {
      events.push(new MatrixEvent({ event_id: '$new', type: EventType.RoomMessage })); return {};
    });
    await markMatrixRoomRead(client, '!room:example.test' as RoomId, '$latest' as EventId);
    expect(room.setUnreadNotificationCount).not.toHaveBeenCalled();
  });

  it('attempts all initial ciphertext and keeps a failed event available for later key recovery', async () => {
    const encrypted = (id: string) => new MatrixEvent({
      event_id: id, room_id: '!room:example.test', sender: '@sender:example.test',
      type: 'm.room.encrypted', content: { algorithm: 'm.megolm.v1.aes-sha2' }, origin_server_ts: 1,
    });
    const first = encrypted('$first');
    const second = encrypted('$second');
    const decryptEvent = vi.fn(async (event: MatrixEvent) => {
      if (event === second) throw new Error('historical key unavailable');
      return { clearEvent: { type: EventType.RoomMessage, content: { body: 'First message', msgtype: 'm.text' } } };
    });
    const client = { decryptEventIfNeeded: vi.fn((event: MatrixEvent) =>
      event.attemptDecryption({ decryptEvent } as never)) } as unknown as MatrixClient;

    await expect(decryptTimelineEvents(client, [first, second])).resolves.toBeUndefined();
    expect(first.getType()).toBe(EventType.RoomMessage);
    expect(first.getContent().body).toBe('First message');
    expect(second.isDecryptionFailure()).toBe(true);
    expect(client.decryptEventIfNeeded).toHaveBeenCalledTimes(2);
    await decryptTimelineEvents(client, [first, second]);
    expect(client.decryptEventIfNeeded).toHaveBeenCalledTimes(2);
    expect(decryptEvent).toHaveBeenCalledTimes(2);
  });

  it('keeps a concurrent live arrival out of a backward history page', async () => {
    const event = (id: string) => new MatrixEvent({
      event_id: id, room_id: '!room:example.test', sender: '@sender:example.test',
      type: 'm.room.encrypted', content: {}, origin_server_ts: 1,
    });
    const old = event('$old');
    const anchor = event('$anchor');
    const live = event('$live');
    const events = [anchor];
    let receive: ((event: MatrixEvent, room: Room, toStart: boolean) => void) | undefined;
    const room = { roomId: '!room:example.test' } as Room;
    const timeline = { getEvents: () => events } as EventTimeline;
    const client = {
      on: vi.fn((kind: RoomEvent, callback: typeof receive) => { if (kind === RoomEvent.Timeline) receive = callback; }),
      off: vi.fn((kind: RoomEvent) => { if (kind === RoomEvent.Timeline) receive = undefined; }),
      paginateEventTimeline: vi.fn(async () => {
        events.push(live);
        receive?.(live, room, false);
        events.unshift(old);
        receive?.(old, room, true);
        return true;
      }),
    } as unknown as MatrixClient;

    const page = await paginateHistoricalEvents(client, timeline, room.roomId as never, 20);
    expect(page.events).toEqual([old]);
    expect(page.hasMore).toBe(true);
    expect(client.off).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
  });

  it('creates encrypted invite-only rooms', () => {
    const request = createMatrixRoomRequest({ operationId: 'create_1', title: 'Private room' });

    expect(request.initial_state).toContainEqual({ type: EventType.RoomHistoryVisibility, state_key: '', content: { history_visibility: 'shared' } });
    expect(request.visibility).toBe(Visibility.Private);
    expect(request.preset).toBe(Preset.PrivateChat);
    expect(request.initial_state).toContainEqual({
      type: EventType.RoomEncryption,
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    });
  });

  it('stops a client whose initial sync fails', async () => {
    const stopClient = vi.fn();
    const listeners = new Map<string, (...args: never[]) => void>();
    const client = {
      on: vi.fn((event: string, listener: (...args: never[]) => void) => listeners.set(event, listener)),
      off: vi.fn((event: string) => listeners.delete(event)),
      getUserId: () => '@me:hs',
      startClient: vi.fn(async () => { throw new Error('sync failed'); }),
      stopClient,
    } as unknown as MatrixClient;

    await expect(startMatrixClient(client, new AbortController().signal)).rejects.toThrow('sync failed');
    expect(client.on).toHaveBeenCalledWith(ClientEvent.Sync, expect.any(Function));
    expect(stopClient).toHaveBeenCalledOnce();
    // Every incremental sync carries a returning reader's backlog, not the homeserver's 10-event default.
    const [{ filter }] = vi.mocked(client.startClient).mock.calls[0]! as [{ filter: Filter }];
    expect(filter.getDefinition().room?.timeline?.limit).toBe(SYNC_TIMELINE_LIMIT);
  });

  it('indexes only joined encrypted rooms and previews decrypted text', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const event = {
      getType: () => EventType.RoomMessage,
      isDecryptionFailure: () => false,
      getClearContent: () => ({ body: 'Verified plaintext' }),
      getContent: () => ({ body: 'Verified plaintext', msgtype: 'm.text' }),
      getTs: () => Date.parse('2026-09-28T12:00:00.000Z'),
      getId: () => '$event',
      getSender: () => '@me:example.test',
    };
    const candidate = (id: string, membership: string, encrypted: boolean) => ({
      roomId: id, name: `Title ${id}`,
      getMember: () => null,
      getJoinedMembers: () => [],
      getMyMembership: () => membership,
      hasEncryptionStateEvent: () => encrypted, getAccountData: () => undefined,
      getLastLiveEvent: () => event,
      hasUserReadEvent: () => false, getUnreadNotificationCount: () => 0,
      getLiveTimeline: () => ({ getEvents: () => [event, new MatrixEvent({ event_id: '$channel-event', sender: '@agent:test',
        type: 'com.khala.event.v1', content: { v: 1, kind: 'deploy.finished', summary: 'deployed', body: 'deployed' },
        origin_server_ts: Date.parse('2026-10-01T00:00:00Z') })] }),
    }) as unknown as Room;
    const client = { getUserId: () => '@me:example.test', getRooms: () => [candidate('room_1', 'join', true), candidate('room_2', 'invite', true), candidate('room_3', 'join', false)] } as Pick<MatrixClient, 'getRooms' | 'getUserId'>;
    expect(projectJoinedEncryptedRooms(client, limits.value)).toEqual([{
      id: 'room_1', title: 'Title room_1', preview: 'Verified plaintext', timestamp: '2026-09-28T12:00:00.000Z', unreadCount: null,
      members: [], lastSender: { label: 'me', isViewer: true },
    }]);
  });

  it('lists non-viewer members in member order, classifies C4 agents and labels the last sender', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const agentId = '@agent-1a2b3c4d-x9y8z7:khala.local';
    const joined = [
      { userId: '@maya:khala.local', name: 'Maya Chen' },
      { userId: '@me:khala.local', name: 'Kevin' },
      { userId: agentId, name: 'Sonnet · Kai' },
      // Not a C4 username: an uppercase hash, so a human.
      { userId: '@agent-1A2B3C4D-x9y8z7:khala.local', name: '@agent-1A2B3C4D-x9y8z7:khala.local' },
    ];
    const message = (sender: string) => ({
      getType: () => EventType.RoomMessage,
      isDecryptionFailure: () => false,
      getClearContent: () => ({ body: 'Pushing both fixes now.' }),
      getContent: () => ({ body: 'Pushing both fixes now.', msgtype: 'm.text' }),
      getTs: () => Date.parse('2026-10-02T17:11:00Z'),
      getId: () => `$from-${sender}`,
      getSender: () => sender,
    });
    const room = (sender: string, read = false) => ({
      roomId: '!r1:khala.local', name: 'Release 0.9 go / no-go',
      getMember: (userId: string) => { const found = joined.find(member => member.userId === userId); return found ? { ...found, events: {} } : null; },
      getJoinedMembers: () => joined,
      getMyMembership: () => 'join', hasEncryptionStateEvent: () => true, getAccountData: () => undefined,
      getLastLiveEvent: () => null, hasUserReadEvent: () => read, getUnreadNotificationCount: () => 3,
      getLiveTimeline: () => ({ getEvents: () => [message(sender)] }),
    }) as unknown as Room;
    const archivedRoom = { ...room(agentId), getMember: (userId: string) => userId === '@me:khala.local'
      ? { events: { member: { getContent: () => ({ membership: 'join', 'com.khala.archived': true }) } } } : null } as unknown as Room;
    expect(projectJoinedEncryptedRooms({ getUserId: () => '@me:khala.local', getRooms: () => [archivedRoom] }, limits.value)[0]?.archived).toBe(true);
    expect(projectJoinedEncryptedRooms({ getUserId: () => '@me:khala.local', getRooms: () => [room(agentId)] }, limits.value)[0]).not.toHaveProperty('archived');
    const project = (sender: string) => projectJoinedEncryptedRooms({ getUserId: () => '@me:khala.local', getRooms: () => [room(sender)] }, limits.value)[0]!;

    expect(projectJoinedEncryptedRooms({ getUserId: () => '@me:khala.local', getRooms: () => [room(agentId, true)] }, limits.value)[0]?.unreadCount).toBeNull();
    expect(project(agentId)).toMatchObject({
      members: [
        { id: '@maya:khala.local', kind: 'human', displayName: 'Maya Chen' },
        { id: agentId, kind: 'agent', displayName: 'Sonnet · Kai' },
        { id: '@agent-1A2B3C4D-x9y8z7:khala.local', kind: 'human', displayName: 'agent-1A2B3C4D-x9y8z7' },
      ],
      lastSender: { label: 'Sonnet', isViewer: false },
      unreadCount: 3,
    });
    expect(project(agentId).members!.some(member => member.id === '@me:khala.local')).toBe(false);
    expect(project('@maya:khala.local').lastSender).toEqual({ label: 'Maya', isViewer: false });
    expect(project('@me:khala.local').lastSender).toEqual({ label: 'Kevin', isViewer: true });
    expect(project('@gone:khala.local').lastSender).toEqual({ label: 'gone', isViewer: false });
  });

  it('refreshes a late decrypted preview without another sync and fences old generations', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    let decrypted = false;
    let current = true;
    const decryptListeners = new Set<() => void>();
    const event = {
      getType: () => decrypted ? EventType.RoomMessage : 'm.room.encrypted',
      isDecryptionFailure: () => false,
      getClearContent: () => decrypted ? { body: 'Recovered plaintext' } : {},
      getContent: () => decrypted ? { body: 'Recovered plaintext', msgtype: 'm.text' } : {},
      getTs: () => Date.parse('2026-09-28T12:00:00.000Z'),
      getId: () => '$late',
      getSender: () => '@sender:example.test',
      on: vi.fn((kind: string, callback: () => void) => { if (kind === MatrixEventEvent.Decrypted) decryptListeners.add(callback); }),
      off: vi.fn((kind: string, callback: () => void) => { if (kind === MatrixEventEvent.Decrypted) decryptListeners.delete(callback); }),
    };
    const room = {
      roomId: 'room_1', name: 'Recovered channel',
      getMember: () => null, getJoinedMembers: () => [], getMyMembership: () => 'join', hasEncryptionStateEvent: () => true, getAccountData: () => undefined,
      getLastLiveEvent: () => event, hasUserReadEvent: () => false, getUnreadNotificationCount: () => 1,
      getLiveTimeline: () => ({ getEvents: () => [event] }),
    } as unknown as Room;
    const client = {
      getUserId: () => '@me:example.test', getRooms: () => [room], on: vi.fn(), off: vi.fn(),
    } as unknown as MatrixClient;
    const notify = vi.fn();
    const dispose = subscribeConversationIndex(client, () => current, notify);
    expect(projectJoinedEncryptedRooms(client, limits.value)[0]).toMatchObject({
      preview: null, timestamp: '2026-09-28T12:00:00.000Z',
    });
    expect(decryptListeners.size).toBe(1);
    expect(client.on).toHaveBeenCalledWith(RoomEvent.Receipt, expect.any(Function));
    expect(client.on).toHaveBeenCalledWith(RoomEvent.Name, expect.any(Function));
    notify.mockClear();
    decrypted = true;
    for (const callback of decryptListeners) callback();
    expect(notify).toHaveBeenCalledOnce();
    expect(projectJoinedEncryptedRooms(client, limits.value)[0]).toMatchObject({
      preview: 'Recovered plaintext', timestamp: '2026-09-28T12:00:00.000Z', unreadCount: 1,
    });
    current = false;
    for (const callback of decryptListeners) callback();
    expect(notify).toHaveBeenCalledOnce();
    dispose();
    expect(decryptListeners.size).toBe(0);
  });

  it('counts approvals waiting for the viewer in the loaded timeline, and posts a decision', async () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const event = (id: string, sender: string, input: Record<string, unknown>) => {
      const encoded = encodeChannelEvent(input);
      if (!encoded.ok) throw new Error('invalid fixture');
      return { getId: () => id, getSender: () => sender, getType: () => 'com.khala.event.v1', getContent: () => encoded.value, isDecryptionFailure: () => false, getTs: () => 1 };
    };
    const ask = (id: string, to: string) => event(id, '@agent:s', { kind: 'approval_request', summary: 'Deploy it', data: { to } });
    const reply = (id: string, sender: string, request: string) => event(id, sender, { kind: 'approval', data: { request, decision: 'approved' } });
    let events = [ask('$1', '@me:s'), ask('$2', '@me:s'), ask('$3', '@other:s'), reply('$4', '@agent:s', '$1'), reply('$5', '@me:s', '$2')];
    const room = { roomId: '!r:s', name: 'R', getMember: () => null, getJoinedMembers: () => [], getMyMembership: () => 'join', hasEncryptionStateEvent: () => true,
      getAccountData: () => undefined, getLastLiveEvent: () => undefined, hasUserReadEvent: () => true, getUnreadNotificationCount: () => 0,
      getLiveTimeline: () => ({ getEvents: () => events }) };
    const sendEvent = vi.fn(async () => ({ event_id: '$x' }));
    const client = { getUserId: () => '@me:s', getRooms: () => [room], getRoom: () => room, sendEvent } as unknown as MatrixClient;
    expect(projectJoinedEncryptedRooms(client, limits.value)[0]).toMatchObject({ approvalsWaiting: 1 });
    events = [...events, reply('$6', '@me:s', '$1')];
    expect(projectJoinedEncryptedRooms(client, limits.value)[0]).not.toHaveProperty('approvalsWaiting');
    expect(await sendApproval(client, '!r:s', '$1', 'denied', 'txn')).toBe('sent');
    expect(sendEvent).toHaveBeenCalledWith('!r:s', 'com.khala.event.v1', expect.objectContaining({ kind: 'approval', data: { request: '$1', decision: 'denied' } }), 'txn');
    sendEvent.mockRejectedValueOnce(new Error('offline'));
    expect(await sendApproval(client, '!r:s', '$1', 'denied', 'txn')).toBe('failed');
  });

  it('republishes only the current room when an existing event decrypts after sync', () => {
    const listeners = new Map<string, (event: { getRoomId(): string }) => void>();
    const client = {
      on: vi.fn((kind: string, listener: (event: { getRoomId(): string }) => void) => listeners.set(kind, listener)),
      off: vi.fn((kind: string) => listeners.delete(kind)),
    } as unknown as MatrixClient;
    let current = true;
    const publish = vi.fn();
    const dispose = subscribeRoomDecryption(client, '!current:example.test' as never, () => current, publish);
    const decrypted = listeners.get(MatrixEventEvent.Decrypted);
    expect(decrypted).toBeDefined();
    decrypted!({ getRoomId: () => '!other:example.test' });
    expect(publish).not.toHaveBeenCalled();
    decrypted!({ getRoomId: () => '!current:example.test' });
    expect(publish).toHaveBeenCalledOnce();
    current = false;
    decrypted!({ getRoomId: () => '!current:example.test' });
    expect(publish).toHaveBeenCalledOnce();
    dispose();
    expect(listeners.has(MatrixEventEvent.Decrypted)).toBe(false);
  });

  it('retains an encrypted event identity until the same event decrypts', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const participant: ParticipantView = {
      participantId: 'participant_1' as never, kind: 'human', ownerId: 'owner_1' as never,
      displayName: 'Owner', deviceIds: [],
    };
    let decrypted = false;
    const event = {
      getId: () => '$same', getSender: () => '@owner:example.test', getTs: () => Date.parse('2026-09-29T23:00:00Z'),
      isDecryptionFailure: () => false,
      getType: () => decrypted ? EventType.RoomMessage : 'm.room.encrypted',
      getContent: () => decrypted ? { msgtype: 'm.text', body: 'Recovered text' } : {},
      getUnsigned: () => ({}),
    } as unknown as MatrixEvent;
    expect(projectMatrixTimelineEvent(event, participant, null, limits.value)).toMatchObject({
      kind: 'undecryptable', eventId: '$same', authorParticipantId: participant.participantId,
    });
    decrypted = true;
    expect(projectMatrixTimelineEvent(event, participant, 'DEVICE_1' as never, limits.value)).toMatchObject({
      kind: 'message', eventId: '$same', content: { body: 'Recovered text' },
    });
  });

  it('drops a malformed notice target before participant target resolution', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const participant: ParticipantView = { participantId: 'human_one' as never, ownerId: 'owner_one' as never,
      kind: 'human', displayName: 'Maya', deviceIds: [] };
    const event = { getId: () => '$bad', getSender: () => '@maya:example.test', getTs: () => 0,
      isDecryptionFailure: () => false, getType: () => EventType.RoomMessage, getUnsigned: () => ({}),
      getContent: () => ({ msgtype: 'm.notice', body: 'Dolan', 'com.khala.agent_participant_id': '' }),
    } as unknown as MatrixEvent;
    expect(projectMatrixTimelineEvent(event, participant, 'DEVICE_ONE' as never, limits.value)).toBeNull();
  });

  it.each(['agent_rename', 'agent_name_snapshot'] as const)('preserves %s metadata in the shared Matrix event projection', kind => {
    const limits = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid test limits');
    const participant: ParticipantView = { participantId: 'human_one' as never, ownerId: 'owner_one' as never,
      kind: 'human', displayName: 'Maya', deviceIds: [] };
    const event = { getId: () => '$name', getSender: () => '@maya:example.test', getTs: () => 0,
      isDecryptionFailure: () => false, getType: () => EventType.RoomMessage, getUnsigned: () => ({}),
      getContent: () => ({ msgtype: 'm.notice', body: 'Dolan', 'com.khala.agent_participant_id': 'agent_one',
        ...(kind === 'agent_name_snapshot' ? { 'com.khala.name_snapshot': true, 'com.khala.name_source_event_id': '$prior' } : {}) }),
    } as unknown as MatrixEvent;
    expect(projectMatrixTimelineEvent(event, participant, 'DEVICE_ONE' as never, limits.value)).toMatchObject({
      kind: 'message', content: { kind, agentParticipantId: 'agent_one', body: 'Dolan',
        ...(kind === 'agent_name_snapshot' ? { sourceEventId: '$prior' } : {}) },
    });
  });

});

describe('plain encrypted channel send', () => {
  afterEach(() => vi.unstubAllGlobals());

  const input = {
    roomId: '!channel:example.test' as RoomId,
    clientTxnId: 'txn_1',
    content: { v: 1, kind: 'text', body: 'hello' } as MessageContent,
  };
  const clientFor = (room: Room | null = { hasEncryptionStateEvent: () => true, getEventForTxnId: () => undefined } as unknown as Room) => ({
    getRoom: vi.fn(() => room),
    sendEvent: vi.fn(async () => ({ event_id: '$evt1' })),
    getDeviceId: vi.fn(() => 'KH_WEB_ONE'),
    resendEvent: vi.fn(async () => ({ event_id: '$evt1' })),
  }) as unknown as Pick<MatrixClient, 'getRoom' | 'sendEvent' | 'resendEvent' | 'getDeviceId'>;

  it('sends once with the transaction ID and performs no control request', async () => {
    const fetch = vi.fn(() => { throw new Error('unexpected control request'); });
    vi.stubGlobal('fetch', fetch);
    const client = clientFor();
    await expect(sendRoomMessage(client, input)).resolves.toEqual({
      kind: 'done', value: { eventId: '$evt1', authorDeviceId: 'KH_WEB_ONE' },
    });
    expect(client.sendEvent).toHaveBeenCalledExactlyOnceWith(
      input.roomId, EventType.RoomMessage, { msgtype: 'm.text', body: 'hello' }, 'txn_1',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('retries a failed send by resending its event, which keeps the transaction ID', async () => {
    const failed = { status: EventStatus.NOT_SENT } as MatrixEvent;
    const room = { hasEncryptionStateEvent: () => true, getEventForTxnId: vi.fn(() => failed) } as unknown as Room;
    const client = clientFor(room);
    await expect(sendRoomMessage(client, input)).resolves.toMatchObject({ kind: 'done', value: { eventId: '$evt1' } });
    expect(room.getEventForTxnId).toHaveBeenCalledWith('txn_1');
    expect(client.resendEvent).toHaveBeenCalledExactlyOnceWith(failed, room);
    expect(client.sendEvent).not.toHaveBeenCalled();
  });

  it.each([null, { hasEncryptionStateEvent: () => false } as Room])('does not send without an encrypted channel (%s)', async room => {
    const client = clientFor(room);
    await expect(sendRoomMessage(client, input)).resolves.toEqual({ kind: 'unavailable' });
    expect(client.sendEvent).not.toHaveBeenCalled();
  });

  it.each([
    [{ errcode: 'M_FORBIDDEN' }, { kind: 'rejected', code: 'forbidden' }],
    [{ httpStatus: 404 }, { kind: 'rejected', code: 'not_found' }],
    [new Error('network timeout'), { kind: 'unknown' }],
  ])('preserves send failure classification (%s)', async (error, result) => {
    const client = clientFor();
    vi.mocked(client.sendEvent).mockRejectedValueOnce(error);
    await expect(sendRoomMessage(client, input)).resolves.toEqual(result);
    expect(client.sendEvent).toHaveBeenCalledOnce();
  });

  it.each(['agent_rename', 'agent_name_snapshot'] as const)('retains the %s payload mapping', async kind => {
    const client = clientFor();
    const content = { v: 1, kind, body: 'Dolan', agentParticipantId: 'agent_one',
      ...(kind === 'agent_name_snapshot' ? { sourceEventId: '$prior' } : {}) } as MessageContent;
    await sendRoomMessage(client, { ...input, content });
    expect(client.sendEvent).toHaveBeenCalledExactlyOnceWith(input.roomId, EventType.RoomMessage, {
      msgtype: 'm.notice', body: 'Dolan', 'com.khala.agent_participant_id': 'agent_one',
      ...(kind === 'agent_name_snapshot' ? { 'com.khala.name_snapshot': true, 'com.khala.name_source_event_id': '$prior' } : {}),
    }, 'txn_1');
  });
});

describe('setOwnChannelName', () => {
  const me = '@me:hs';
  function client(content: Record<string, unknown> | null = { membership: 'join', displayname: 'alice', avatar_url: 'mxc://hs/a' }) {
    const members = [{ userId: me, rawDisplayName: 'alice' }, { userId: '@other:hs', rawDisplayName: 'alice' }];
    return {
      getUserId: () => me,
      getRoom: vi.fn(() => ({
        currentState: { getStateEvents: (type: string, key: string) => type === EventType.RoomMember && key === me && content
          ? { getContent: () => content, getTs: () => 42 } : null },
        getJoinedMembers: () => members,
      } as unknown as Room)),
      getStateEvent: vi.fn(async () => { if (!content) throw new Error('M_NOT_FOUND'); return content; }),
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: '$e' }),
    };
  }
  it('sends the viewer’s own room-scoped member event, keeping the rest of its content', async () => {
    const sdk = client();
    expect(await setOwnChannelName(sdk as unknown as MatrixClient, '!r', 'alice2')).toEqual({ kind: 'ok', name: 'alice2' });
    expect(sdk.sendStateEvent).toHaveBeenCalledExactlyOnceWith('!r', EventType.RoomMember,
      { membership: 'join', displayname: 'alice2', avatar_url: 'mxc://hs/a' }, me);
    expect(memberSince(sdk as unknown as MatrixClient, '!r', me)).toBe(42);
  });
  it('refuses a name another member holds here, invalid names and non-members without sending', async () => {
    const sdk = client();
    expect(await setOwnChannelName(sdk as unknown as MatrixClient, '!r', 'ALICE')).toEqual({ kind: 'error', code: 'name_taken' });
    expect(await setOwnChannelName(sdk as unknown as MatrixClient, '!r', 'a b')).toMatchObject({ kind: 'error', code: 'invalid_name' });
    const left = client({ membership: 'leave', displayname: 'alice' });
    expect(await setOwnChannelName(left as unknown as MatrixClient, '!r', 'alice2')).toEqual({ kind: 'error', code: 'unavailable' });
    expect(sdk.sendStateEvent).not.toHaveBeenCalled();
    expect(left.sendStateEvent).not.toHaveBeenCalled();
  });
  it('reports unavailable when the homeserver refuses', async () => {
    const sdk = client(); sdk.sendStateEvent.mockRejectedValue(new Error('M_FORBIDDEN'));
    expect(await setOwnChannelName(sdk as unknown as MatrixClient, '!r', 'alice2')).toEqual({ kind: 'error', code: 'unavailable' });
  });
});

describe('renameChannel', () => {
  const me = '@me:hs';
  const titleLimits = { maxRoomTitleBytes: 16 };
  function client({ allowed = true, membership = 'join' } = {}) {
    return {
      getUserId: () => me,
      getRoom: vi.fn(() => ({ getMyMembership: () => membership,
        currentState: { maySendStateEvent: (type: string, userId: string) => allowed && type === EventType.RoomName && userId === me } } as unknown as Room)),
      setRoomName: vi.fn().mockResolvedValue({ event_id: '$n' }),
    };
  }
  it('sends a trimmed m.room.name when the power levels allow it', async () => {
    const sdk = client();
    expect(canRenameChannel(sdk as unknown as MatrixClient, '!r')).toBe(true);
    expect(await renameChannel(sdk as unknown as MatrixClient, '!r', '  Launch  ', titleLimits)).toEqual({ kind: 'ok', title: 'Launch' });
    expect(sdk.setRoomName).toHaveBeenCalledExactlyOnceWith('!r', 'Launch');
  });
  it('applies the channel-creation title rules without sending', async () => {
    const sdk = client();
    expect(await renameChannel(sdk as unknown as MatrixClient, '!r', 'x'.repeat(17), titleLimits)).toEqual({ kind: 'error', code: 'title_too_long' });
    expect(await renameChannel(sdk as unknown as MatrixClient, '!r', 'a\u202Eb', titleLimits)).toEqual({ kind: 'error', code: 'title_invalid' });
    expect(await renameChannel(sdk as unknown as MatrixClient, '!r', '   ', titleLimits)).toEqual({ kind: 'error', code: 'title_invalid' });
    expect(sdk.setRoomName).not.toHaveBeenCalled();
  });
  it('refuses members below the power level or not joined, and maps a homeserver refusal', async () => {
    for (const sdk of [client({ allowed: false }), client({ membership: 'leave' })]) {
      expect(canRenameChannel(sdk as unknown as MatrixClient, '!r')).toBe(false);
      expect(await renameChannel(sdk as unknown as MatrixClient, '!r', 'Launch', titleLimits)).toEqual({ kind: 'error', code: 'forbidden' });
      expect(sdk.setRoomName).not.toHaveBeenCalled();
    }
    const refused = client(); refused.setRoomName.mockRejectedValue({ errcode: 'M_FORBIDDEN' });
    expect(await renameChannel(refused as unknown as MatrixClient, '!r', 'Launch', titleLimits)).toEqual({ kind: 'error', code: 'forbidden' });
    const down = client(); down.setRoomName.mockRejectedValue(new Error('network'));
    expect(await renameChannel(down as unknown as MatrixClient, '!r', 'Launch', titleLimits)).toEqual({ kind: 'error', code: 'unavailable' });
  });
});

describe('setOwnArchived', () => {
  const me = '@me:hs';
  function client(content: Record<string, unknown> | null, data: Record<string, unknown> = {}) {
    const room = {
      currentState: { getStateEvents: (type: string, key: string) => type === EventType.RoomMember && key === me && content ? { getContent: () => content } : null },
      getAccountData: (type: string) => type === 'com.khala.archived' ? { getContent: () => data } : undefined,
      getMember: () => (content ? { events: { member: { getContent: () => content } } } : null),
    };
    return {
      getUserId: () => me, room,
      getRoom: vi.fn(() => room as unknown as Room), getRooms: () => [{ roomId: '!r', ...room }] as unknown as Room[],
      getStateEvent: vi.fn(async () => { if (!content) throw new Error('M_NOT_FOUND'); return content; }),
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: '$e' }),
      setRoomAccountData: vi.fn().mockResolvedValue({}),
      sendToDevice: vi.fn().mockResolvedValue({}),
    };
  }
  it('keeps the flag in private account data and tells only the given own agents, never the member event', async () => {
    const sdk = client({ membership: 'join', displayname: 'alice' });
    expect(await setOwnArchived(sdk as unknown as MatrixClient, '!r', true, ['@agent-a:hs'])).toBe('sent');
    expect(sdk.setRoomAccountData).toHaveBeenCalledWith('!r', 'com.khala.archived', { archived: true });
    expect(sdk.sendToDevice).toHaveBeenCalledWith('com.khala.archive.v1', new Map([['@agent-a:hs', new Map([['*', { v: 1, room_id: '!r', archived: true }]])]]));
    expect(sdk.sendStateEvent).not.toHaveBeenCalled();
    expect(viewerArchived(client({ membership: 'join' }, { archived: true }).room as unknown as Room, me)).toBe(true);
    const back = client({ membership: 'join' }, { archived: true });
    expect(await setOwnArchived(back as unknown as MatrixClient, '!r', false, [])).toBe('sent');
    expect(back.setRoomAccountData).toHaveBeenCalledWith('!r', 'com.khala.archived', {});
    expect(back.sendToDevice).not.toHaveBeenCalled();
  });
  it('migrates a legacy member flag once: account data, agent notice, then strips it keeping other content', async () => {
    const legacy = client({ membership: 'join', displayname: 'alice', 'com.khala.colors': { agents: {} }, 'com.khala.archived': true });
    expect(viewerArchived(legacy.room as unknown as Room, me)).toBe(true);
    const started = new Set<string>(); const agentsOf = vi.fn().mockResolvedValue(['@agent-a:hs']);
    migrateLegacyArchives(legacy as unknown as MatrixClient, started, agentsOf);
    migrateLegacyArchives(legacy as unknown as MatrixClient, started, agentsOf);
    await vi.waitFor(() => expect(legacy.sendStateEvent).toHaveBeenCalledOnce());
    expect(agentsOf).toHaveBeenCalledOnce();
    expect(legacy.setRoomAccountData).toHaveBeenCalledWith('!r', 'com.khala.archived', { archived: true });
    expect(legacy.sendToDevice).toHaveBeenCalledOnce();
    expect(legacy.sendStateEvent.mock.calls[0]![2]).toEqual({ membership: 'join', displayname: 'alice', 'com.khala.colors': { agents: {} } });
  });
  it('refuses when not joined', async () => {
    const left = client({ membership: 'leave' });
    expect(await setOwnArchived(left as unknown as MatrixClient, '!r', true, [])).toBe('failed');
    expect(left.setRoomAccountData).not.toHaveBeenCalled();
  });
});

describe('setOwnChannelColors (#1308)', () => {
  const me = '@me:hs';
  function client(content: Record<string, unknown> | null = { membership: 'join', displayname: 'alice', 'com.khala.listening_mode': 'sync' }) {
    return {
      getUserId: () => me,
      getRoom: vi.fn(() => ({ currentState: { getStateEvents: (type: string, key: string) => type === EventType.RoomMember && key === me && content
        ? { getContent: () => content } : null } } as unknown as Room)),
      getStateEvent: vi.fn(async () => { if (!content) throw new Error('M_NOT_FOUND'); return content; }),
      sendStateEvent: vi.fn().mockResolvedValue({ event_id: '$e' }),
    };
  }
  it('writes the viewer\'s own member event, keeping its other content, and reads it back', async () => {
    const sdk = client();
    expect(await setOwnChannelColors(sdk as unknown as MatrixClient, '!r', { color: 'teal', agents: { '@a:hs': 'teal.2' } })).toBe('sent');
    expect(sdk.sendStateEvent).toHaveBeenCalledExactlyOnceWith('!r', EventType.RoomMember, { membership: 'join', displayname: 'alice',
      'com.khala.listening_mode': 'sync', 'com.khala.colors': { color: 'teal', agents: { '@a:hs': 'teal.2' } } }, me);
    const saved = client({ membership: 'join', 'com.khala.colors': { agents: { '@a:hs': 'red' } } });
    expect(readChannelColors(saved as unknown as MatrixClient, '!r', me)).toEqual({ agents: { '@a:hs': 'red' } });
  });
  it('drops invalid parts and refuses when not joined', async () => {
    const sdk = client();
    await setOwnChannelColors(sdk as unknown as MatrixClient, '!r', { color: 'nope' as never, agents: { '@a:hs': 0 as never } });
    expect(sdk.sendStateEvent.mock.calls[0]![2]).toMatchObject({ 'com.khala.colors': { agents: {} } });
    const left = client({ membership: 'leave' });
    expect(await setOwnChannelColors(left as unknown as MatrixClient, '!r', { agents: {} })).toBe('failed');
    expect(left.sendStateEvent).not.toHaveBeenCalled();
  });
  it('merges back-to-back writes to the member event instead of overwriting one with the other', async () => {
    let server: Record<string, unknown> = { membership: 'join', displayname: 'alice' };
    const sdk = {
      getUserId: () => me,
      getRoom: vi.fn(() => ({ getJoinedMembers: () => [] } as unknown as Room)), // local state never sees the echoes
      getStateEvent: vi.fn(async () => server),
      sendStateEvent: vi.fn(async (_r: string, _t: string, content: Record<string, unknown>) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        server = content;
        return { event_id: '$e' };
      }),
    } as unknown as MatrixClient;
    await Promise.all([setOwnChannelColors(sdk, '!r', { color: 'teal', agents: {} }), setOwnChannelName(sdk, '!r', 'bob')]);
    expect(server).toEqual({ membership: 'join', displayname: 'bob', 'com.khala.colors': { color: 'teal', agents: {} } });
  });
});

describe('channel event decoding', () => {
  const participant: ParticipantView = { participantId: 'agent_1' as never, ownerId: 'owner_1' as never,
    kind: 'agent', displayName: 'Claude · Kevin', deviceIds: [] };
  const limits = decodeContentLimits({ maxBodyBytes: 32768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!limits.ok) throw new Error('invalid limits');
  const content = { v: 1, body: 'review requested', kind: 'pr.ready_for_review', summary: 'review requested' };
  function event(raw: object) {
    return new MatrixEvent({ event_id: '$event', sender: '@agent:test', room_id: '!room:test',
      origin_server_ts: Date.parse('2026-10-01T10:09:30Z'), type: 'com.khala.event.v1', content: raw });
  }
  it('decodes without message device attribution', () => {
    expect(projectMatrixTimelineEvent(event(content), participant, null, limits.value)).toEqual({
      kind: 'channel_event', eventId: '$event', participant, content, receivedAt: '2026-10-01T10:09:30.000Z',
    });
  });
  it.each([{ ...content, url: 'javascript:alert(1)' }, { ...content, summary: '' }, {}])('drops malformed content %j', raw => {
    expect(projectMatrixTimelineEvent(event(raw), participant, null, limits.value)).toBeNull();
  });
});

describe('browser cross-signing and shared history', () => {
  afterEach(() => vi.useRealTimers());
  const cryptoMock = (cached = false, server = false) => ({
    getCrossSigningStatus: vi.fn(async () => ({ privateKeysCachedLocally: { masterKey: cached, selfSigningKey: cached, userSigningKey: cached } })),
    userHasCrossSigningKeys: vi.fn(async () => server),
    bootstrapCrossSigning: vi.fn<CryptoApi['bootstrapCrossSigning']>(async () => {}),
  });
  it('keeps locally cached signing keys', async () => {
    const crypto = cryptoMock(true);
    expect(await ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test')).toBe('present');
    expect(crypto.userHasCrossSigningKeys).not.toHaveBeenCalled();
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });
  it('never resets an identity held by another device', async () => {
    const crypto = cryptoMock(false, true);
    expect(await ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test')).toBe('foreign');
    expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith('@me:test', true);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });
  it('bootstraps the first identity with no UIA', async () => {
    const crypto = cryptoMock();
    expect(await ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test')).toBe('bootstrapped');
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledOnce();
    const upload = vi.fn(async () => {});
    await crypto.bootstrapCrossSigning.mock.calls[0]![0]!.authUploadDeviceSigningKeys!(upload);
    expect(upload).toHaveBeenCalledWith(null);
  });
  it.each(['getCrossSigningStatus', 'userHasCrossSigningKeys', 'bootstrapCrossSigning'] as const)('swallows %s failures', async method => {
    const crypto = cryptoMock();
    crypto[method].mockRejectedValueOnce(new Error('offline'));
    expect(await ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test')).toBe('failed');
  });
  it.each(['getCrossSigningStatus', 'userHasCrossSigningKeys', 'bootstrapCrossSigning'] as const)('bounds a hanging %s', async method => {
    vi.useFakeTimers();
    const crypto = cryptoMock();
    crypto[method].mockImplementationOnce(() => new Promise(() => {}) as never);
    const attempt = ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not bootstrap when a server lookup completes after the deadline', async () => {
    vi.useFakeTimers();
    const crypto = cryptoMock();
    let resolve!: (exists: boolean) => void;
    crypto.userHasCrossSigningKeys.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done; }));
    const attempt = ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt).toBe('failed');
    resolve(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });
  it('stops maintenance when the device generation closes', async () => {
    vi.useFakeTimers();
    const crypto = cryptoMock();
    crypto.getCrossSigningStatus.mockImplementationOnce(() => new Promise(() => {}));
    const abort = new AbortController();
    const attempt = ensureCrossSigning(crypto as unknown as CryptoApi, '@me:test', abort.signal);
    abort.abort();
    expect(await attempt).toBe('failed');
    expect(vi.getTimerCount()).toBe(0);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });
  it.each([
    [true, 'm.room.encrypted', 900, null, 1000, true],
    [true, 'm.room.encrypted', 950, DecryptionFailureCode.HISTORICAL_MESSAGE_USER_NOT_JOINED, null, true],
    [true, 'm.room.encrypted', 1100, null, 1000, false],
    [true, 'm.room.encrypted', 1000, null, 1000, false],
    [false, EventType.RoomMessage, 900, null, 1000, false],
    [false, 'm.room.encrypted', 900, null, null, false],
  ])('filters only pre-join undecryptable events (%s, %s, %s)', (failed, type, ts, reason, joinTs, expected) => {
    const event = { isDecryptionFailure: () => failed, getType: () => type, getTs: () => ts, decryptionFailureReason: reason } as unknown as MatrixEvent;
    expect(isPreJoinUndecryptable(event, joinTs as number | null)).toBe(expected);
  });
  it('omits pre-join ciphertext from conversation previews', () => {
    const limits = decodeContentLimits({ maxBodyBytes: 32768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!limits.ok) throw new Error('invalid limits');
    const event = new MatrixEvent({ event_id: '$old', type: 'm.room.encrypted', content: {}, origin_server_ts: 900 });
    const room = { roomId: '!room:test', name: 'Room', getMyMembership: () => 'join', hasEncryptionStateEvent: () => true, getAccountData: () => undefined,
      getMember: () => ({ membership: 'join', events: { member: { getTs: () => 1000, getContent: () => ({ membership: 'join' }) } } }), getJoinedMembers: () => [],
      getLastLiveEvent: () => event, hasUserReadEvent: () => false, getUnreadNotificationCount: () => 0, getLiveTimeline: () => ({ getEvents: () => [event] }),
    } as unknown as Room;
    expect(projectJoinedEncryptedRooms({ getRooms: () => [room], getUserId: () => '@me:test' }, limits.value)[0])
      .toMatchObject({ preview: null, timestamp: null });
  });
  describe('shareHistoryWithAddedAgents (MSC4268)', () => {
    const agent = '@agent-0123abcd-abc123:test';
    const member = (userId: string, membership: string, sender: string, ts: number, content: Record<string, unknown> = {}) =>
      ({ roomId: '!room:test', userId, membership, events: { member: { getSender: () => sender, getTs: () => ts, getContent: () => content } } });
    const setup = (members: ReturnType<typeof member>[], verified = true) => {
      const emitter = new EventEmitter();
      const client = { getUserId: () => '@me:test', getRooms: () => [{ roomId: '!room:test', getMyMembership: () => 'join', getMembers: () => members }],
        on: emitter.on.bind(emitter), off: emitter.off.bind(emitter) } as unknown as Parameters<typeof shareHistoryWithAddedAgents>[0];
      const status = { verified };
      const crypto = { shareRoomHistoryWithUser: vi.fn(async () => {}),
        getUserVerificationStatus: vi.fn(async () => ({ isVerified: () => status.verified })) };
      return { emitter, client, crypto, status };
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    it('shares with an agent this user invites, once', async () => {
      const { emitter, client, crypto } = setup([]);
      const onUnshared = vi.fn();
      const stop = shareHistoryWithAddedAgents(client, crypto, () => 2000, onUnshared);
      const invited = member(agent, 'invite', '@me:test', 1000);
      emitter.emit(RoomMemberEvent.Membership, {}, invited);
      emitter.emit(RoomMemberEvent.Membership, {}, invited);
      await settle();
      emitter.emit(RoomMemberEvent.Membership, {}, invited);
      await settle();
      expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledExactlyOnceWith('!room:test', agent);
      expect(onUnshared).not.toHaveBeenCalled();
      stop();
      expect(emitter.listenerCount(RoomMemberEvent.Membership)).toBe(0);
      expect(emitter.listenerCount(CryptoEvent.UserTrustStatusChanged)).toBe(0);
    });
    it('shares on load with a recently joined agent this user added', async () => {
      const { client, crypto } = setup([member(agent, 'join', agent, 1000, { 'com.khala.invited_by': '@me:test' })]);
      shareHistoryWithAddedAgents(client, crypto, () => 2000);
      await settle();
      expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledExactlyOnceWith('!room:test', agent);
    });
    it('reports, not shares, from an unverified device, then shares once device approval verifies it', async () => {
      const added = { ...member(agent, 'invite', '@me:test', 1000), name: 'Claude · Kevin' };
      const { emitter, client, crypto, status } = setup([], false);
      const onUnshared = vi.fn();
      shareHistoryWithAddedAgents(client, crypto, () => 2000, onUnshared);
      emitter.emit(RoomMemberEvent.Membership, {}, added);
      await settle();
      expect(crypto.shareRoomHistoryWithUser).not.toHaveBeenCalled();
      expect(onUnshared).toHaveBeenLastCalledWith([{ roomId: '!room:test', userId: agent, name: 'Claude' }]);
      // Not marked shared: a repeat membership event checks again rather than skipping.
      emitter.emit(RoomMemberEvent.Membership, {}, added);
      await settle();
      expect(crypto.getUserVerificationStatus).toHaveBeenCalledTimes(2);
      expect(onUnshared).toHaveBeenCalledOnce();
      // Another user's trust change is not this device's approval.
      emitter.emit(CryptoEvent.UserTrustStatusChanged, '@other:test', { isVerified: () => true });
      await settle();
      expect(crypto.shareRoomHistoryWithUser).not.toHaveBeenCalled();
      status.verified = true;
      emitter.emit(CryptoEvent.UserTrustStatusChanged, '@me:test', { isVerified: () => true });
      await settle();
      expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledExactlyOnceWith('!room:test', agent);
      expect(onUnshared).toHaveBeenLastCalledWith([]);
      emitter.emit(CryptoEvent.UserTrustStatusChanged, '@me:test', { isVerified: () => true });
      await settle();
      expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledOnce();
    });
    it.each([
      ['another human invited it', member(agent, 'invite', '@other:test', 1000)],
      ['another human added it', member(agent, 'join', agent, 1000, { 'com.khala.invited_by': '@other:test' })],
      ['a human', member('@bob:test', 'invite', '@me:test', 1000)],
      ['past the 24 h acceptance window', member(agent, 'invite', '@me:test', 1000)],
    ])('skips when %s', async (name, candidate) => {
      const { client, crypto } = setup([candidate]);
      shareHistoryWithAddedAgents(client, crypto, () => name.startsWith('past') ? 1000 + 24 * 60 * 60_000 + 1 : 2000);
      await settle();
      expect(crypto.shareRoomHistoryWithUser).not.toHaveBeenCalled();
    });
    it('retries after a failed share', async () => {
      const { emitter, client, crypto } = setup([]);
      crypto.shareRoomHistoryWithUser.mockRejectedValueOnce(new Error('offline'));
      shareHistoryWithAddedAgents(client, crypto, () => 2000);
      const invited = member(agent, 'invite', '@me:test', 1000);
      emitter.emit(RoomMemberEvent.Membership, {}, invited);
      await vi.waitFor(() => expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledOnce());
      await settle();
      emitter.emit(RoomMemberEvent.Membership, {}, invited);
      await settle();
      expect(crypto.shareRoomHistoryWithUser).toHaveBeenCalledTimes(2);
    });
  });
});

describe('waiting for the first room sync', () => {
  it('waits for an encrypted room that appears late after joining', async () => {
    vi.useFakeTimers();
    try {
      let room: Room | null = null;
      const client = { getRoom: () => room } as unknown as MatrixClient;
      const waiting = waitForEncryptedRoom(client, '!late:hs');
      await vi.advanceTimersByTimeAsync(100);
      room = { hasEncryptionStateEvent: () => true } as unknown as Room;
      await vi.advanceTimersByTimeAsync(25);
      expect(await waiting).toBe(room);
    } finally { vi.useRealTimers(); }
  });
  it('honors cancellation before the room sync arrives', async () => {
    vi.useFakeTimers();
    try {
      const client = { getRoom: () => null } as unknown as MatrixClient;
      const abort = new AbortController();
      const waiting = waitForEncryptedRoom(client, '!late:hs', abort.signal);
      const rejected = expect(waiting).rejects.toThrow();
      abort.abort();
      await rejected;
    } finally { vi.useRealTimers(); }
  });
});

it('times out an unsynced encrypted room after ten seconds', { timeout: 12_000 }, async () => {
  const client = { getRoom: () => null } as unknown as MatrixClient;
  await expect(waitForEncryptedRoom(client, '!missing:hs')).rejects.toMatchObject({ name: 'TimeoutError' });
});

it.each(['leave', 'ban'])('publishes definite %s without waiting for revoked participant attribution', async membership => {
  const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!decoded.ok) throw new Error('limits');
  const roomId = '!room:example.test' as RoomId;
  const room = { roomId, name: 'Channel', hasEncryptionStateEvent: () => true,
    getMyMembership: () => membership, getLastLiveEvent: () => undefined } as unknown as Room;
  const client = { getRoom: () => room, on: vi.fn(), off: vi.fn(), getSyncState: () => SyncState.Syncing, getSyncStateData: () => null } as unknown as MatrixClient;
  const participants = { resolve: vi.fn(async () => null) };
  const substrate = new MatrixSubstrate({ active: { client, generation: 1 } } as never, decoded.value, participants);
  const listener = vi.fn();
  const dispose = substrate.subscribe(roomId, listener);
  await Promise.resolve();
  expect(listener).toHaveBeenCalledWith({ generation: 1, room: expect.objectContaining({
    membership: membership === 'ban' ? 'revoked' : 'left' }), events: [] });
  expect(participants.resolve).not.toHaveBeenCalled();
  dispose();
  expect(client.off).toHaveBeenCalledWith(RoomEvent.MyMembership, expect.any(Function));
});

it('holds a reconnect backlog until catch-up ends, then publishes it in one update', async () => {
  const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!decoded.ok) throw new Error('limits');
  const roomId = '!room:example.test' as RoomId;
  const backlog = Array.from({ length: 120 }, (_, index) => new MatrixEvent({ event_id: `$e${index}`, type: 'm.room.message' }));
  const live: MatrixEvent[] = [];
  const room = { roomId, name: 'Channel', hasEncryptionStateEvent: () => true, getMyMembership: () => 'join',
    getLastLiveEvent: () => live.at(-1), getLiveTimeline: () => ({ getEvents: () => live }) } as unknown as Room;
  const bus = new EventEmitter();
  let state: SyncState = SyncState.Reconnecting;
  let catchingUp = true;
  const client = Object.assign(bus, { getRoom: () => room, getSyncState: () => state,
    getSyncStateData: () => ({ catchingUp }) }) as unknown as MatrixClient;
  const substrate = new MatrixSubstrate({ active: { client, generation: 1 } } as never, decoded.value, { resolve: vi.fn() });
  // Projection is covered elsewhere; this pins only when it is published.
  const project = vi.spyOn(substrate as unknown as { events: (events: readonly MatrixEvent[]) => Promise<unknown[]> }, 'events')
    .mockImplementation(async events => events.map(event => event.getId()));
  const listener = vi.fn();
  const dispose = substrate.subscribe(roomId, listener);
  for (const [index, event] of backlog.entries()) {
    live.push(event);
    bus.emit(RoomEvent.Timeline, event, room);
    // Several zero-timeout syncs replay the backlog; each still reports catching up.
    if (index % 40 === 39) { state = SyncState.Syncing; bus.emit(ClientEvent.Sync, state); }
  }
  await vi.waitFor(() => expect(project).not.toHaveBeenCalled());
  expect(listener).not.toHaveBeenCalled();
  catchingUp = false;
  bus.emit(ClientEvent.Sync, SyncState.Syncing);
  await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
  expect(listener.mock.calls[0]![0].events).toHaveLength(120);
  dispose();
  expect(bus.listenerCount(ClientEvent.Sync)).toBe(0);
});

describe('member presence and read receipts', () => {
  const user = (presence: string, content: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    presence, lastPresenceTs: 10_000_000, lastActiveAgo: 7_200_000, events: { presence: { getContent: () => content } }, ...extra });
  it('maps Matrix presence to roster connection, away since the last heartbeat', () => {
    const users: Record<string, unknown> = { '@off:hs': user('offline', { status_msg: 'session ended' }), '@idle:hs': user('unavailable', {}),
      '@away:hs': user('unavailable', { status_msg: 'usage limit' }), '@killed:hs': user('offline', { status_msg: 'usage limit' }),
      '@none:hs': { presence: 'offline', events: { presence: null } } };
    const client = { getUser: (id: string) => users[id] ?? null } as unknown as MatrixClient;
    expect(memberPresence(client, '@off:hs')).toEqual({ connection: 'offline', since: 2_800_000 });
    expect(memberPresence(client, '@away:hs')).toEqual({ connection: 'offline', since: 2_800_000, reason: 'usage limit' });
    // Hard-killed while away: Synapse keeps the old reason, but offline means not running.
    expect(memberPresence(client, '@killed:hs')).toEqual({ connection: 'offline', since: 2_800_000 });
    expect(memberPresence(client, '@idle:hs')).toEqual({ connection: 'connected' });
    expect(memberPresence(client, '@none:hs')).toBeNull();
    expect(memberPresence(client, '@missing:hs')).toBeNull();
  });
  it('reports a read only for loaded events', () => {
    const room = { findEventById: (id: string) => id === '$loaded' ? {} : undefined, hasUserReadEvent: () => true };
    const client = { getRoom: () => room } as unknown as MatrixClient;
    expect(hasReadEvent(client, '!r', '@a:hs', '$loaded')).toBe(true);
    expect(hasReadEvent(client, '!r', '@a:hs', '$old')).toBe(false);
  });
});

describe('typing', () => {
  it('reports other members typing in the room, on each change in that room only, until unsubscribed', () => {
    const bus = new EventEmitter();
    const members = [{ userId: '@me:hs', name: 'Me', typing: true }, { userId: '@a:hs', name: 'Alice', typing: true },
      { userId: '@b:hs', name: 'claude-1', typing: false }];
    const client = { getRoom: (id: string) => id === '!r' ? { getMembers: () => members } : null, getUserId: () => '@me:hs',
      on: bus.on.bind(bus), off: bus.off.bind(bus) } as unknown as MatrixClient;
    const seen: (readonly string[])[] = [];
    const stop = subscribeTyping(client, '!r', names => seen.push(names));
    members[2]!.typing = true;
    bus.emit(RoomMemberEvent.Typing, {}, { roomId: '!other' });
    bus.emit(RoomMemberEvent.Typing, {}, { roomId: '!r' });
    stop();
    bus.emit(RoomMemberEvent.Typing, {}, { roomId: '!r' });
    expect(seen).toEqual([['Alice'], ['Alice', 'claude-1']]);
  });
  it('relabels a typing member as soon as they are renamed', () => {
    const bus = new EventEmitter();
    const members = [{ userId: '@b:hs', name: 'everdred-Claude', typing: true }];
    const client = { getRoom: () => ({ getMembers: () => members }), getUserId: () => '@me:hs',
      on: bus.on.bind(bus), off: bus.off.bind(bus) } as unknown as MatrixClient;
    const seen: (readonly string[])[] = [];
    subscribeTyping(client, '!r', names => seen.push(names));
    members[0]!.name = 'PC-Khala';
    bus.emit(RoomMemberEvent.Name, {}, { roomId: '!r' }, 'everdred-Claude');
    expect(seen).toEqual([['everdred-Claude'], ['PC-Khala']]);
  });
  it('sends typing at most every 20 s and stops only after it started', () => {
    const client = { sendTyping: vi.fn().mockResolvedValue({}) };
    const sent = new Map<string, number>();
    sendTyping(client as unknown as MatrixClient, sent, '!r', false, 0);
    sendTyping(client as unknown as MatrixClient, sent, '!r', true, 0);
    sendTyping(client as unknown as MatrixClient, sent, '!r', true, 19_000);
    sendTyping(client as unknown as MatrixClient, sent, '!r', true, 21_000);
    sendTyping(client as unknown as MatrixClient, sent, '!r', false, 22_000);
    sendTyping(client as unknown as MatrixClient, sent, '!r', false, 23_000);
    expect(client.sendTyping.mock.calls).toEqual([['!r', true, 30_000], ['!r', true, 30_000], ['!r', false, 30_000]]);
  });
});

describe('departedName', () => {
  const agent = '@agent-a74c46a5-4wspzp:hs';
  const sdk = (event: MatrixEvent | null) => ({ getRoom: () => ({ currentState: { getStateEvents: () => event } }) }) as unknown as MatrixClient;
  const leave = (prev: Record<string, unknown>) => new MatrixEvent({ type: EventType.RoomMember, state_key: agent, sender: '@kevin:hs',
    content: { membership: 'leave' }, unsigned: { prev_content: prev } });
  it('keeps a removed agent’s last name from the leave event’s previous content', () => {
    expect(departedName(sdk(leave({ membership: 'join', displayname: 'Opus · Kevin' })), '!r', agent, 'agent')).toBe('Opus · Kevin');
  });
  it('falls back to a fixed label, never the raw Matrix id', () => {
    expect(departedName(sdk(leave({ membership: 'join', displayname: agent })), '!r', agent, 'agent')).toBe('Removed agent');
    expect(departedName(sdk(null), '!r', agent, 'agent')).toBe('Removed agent');
    expect(departedName(sdk(null), '!r', '@bob:hs', 'human')).toBe('Former member');
  });
});

describe('device rotation (#1416)', () => {
  const agent = '@agent-0123abcd-abc123:example.test';
  const message = (id: string, device: string, key: string) => {
    const event = new MatrixEvent({ event_id: id, type: 'm.room.message', sender: agent, origin_server_ts: 1,
      content: { msgtype: 'm.text', body: id, device_id: device } });
    vi.spyOn(event, 'getClaimedEd25519Key').mockReturnValue(key);
    return event;
  };
  async function project(shieldReason: EventShieldReason | null, extra: readonly MatrixEvent[] = []) {
    const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
    if (!decoded.ok) throw new Error('limits');
    const roomId = '!room:example.test' as RoomId;
    const crypto = {
      // Only the agent's current device is listed; the old one was logged out when it rejoined.
      getUserDeviceInfo: vi.fn(async () => new Map([[agent, new Map([['KH_AGENT_NEW', { deviceId: 'KH_AGENT_NEW', getFingerprint: () => 'new-key' }]])]])),
      getEncryptionInfoForEvent: vi.fn(async () => ({ shieldColour: EventShieldColour.GREY, shieldReason })),
    };
    const client = { getRoom: () => null, getUserId: () => '@owner:example.test', getDeviceId: () => 'KH_WEB_1',
      getAccessToken: () => 'token', decryptEventIfNeeded: vi.fn(), getCrypto: () => crypto } as unknown as MatrixClient;
    const participant: ParticipantView = { participantId: 'agent_1' as never, ownerId: 'owner_1' as never,
      kind: 'agent', displayName: 'Claude', deviceIds: [] };
    const substrate = new MatrixSubstrate({ active: { client, generation: 1, principal: { verifiedEmail: 'o@example.test' } } } as never,
      decoded.value, { resolve: vi.fn(async () => new Map([[agent, participant]])) });
    return (substrate as unknown as { events: (events: readonly MatrixEvent[], roomId: RoomId) => Promise<readonly { kind: string; authorDeviceId?: string }[]> })
      .events([message('$old', 'KH_AGENT_OLD', 'old-key'), message('$new', 'KH_AGENT_NEW', 'new-key'), ...extra], roomId);
  }

  it('keeps projecting a channel whose earlier messages came from a since-deleted agent device', async () => {
    const events = await project(EventShieldReason.UNKNOWN_DEVICE);
    expect(events.map(event => [event.kind, event.authorDeviceId])).toEqual([['message', 'KH_AGENT_OLD'], ['message', 'KH_AGENT_NEW']]);
  });

  it("leaves out the SDK's local copy of a message being sent, which the timeline already shows as pending", async () => {
    const events = await project(EventShieldReason.UNKNOWN_DEVICE, [message('~!room:example.test:txn_1', 'KH_AGENT_NEW', 'new-key')]);
    expect(events).toHaveLength(2);
  });

  it('shows a placeholder, not a failed page, when the SDK reports a sender mismatch', async () => {
    const events = await project(EventShieldReason.MISMATCHED_SENDER);
    expect(events.map(event => event.kind)).toEqual(['undecryptable', 'message']);
  });
});

it('projects a history page once and asks control only for new senders (#1452)', async () => {
  const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!decoded.ok) throw new Error('limits');
  const roomId = '!room:example.test' as RoomId;
  const senders = ['@agent-0123abcd-abc123:example.test', '@agent-0123abcd-def456:example.test'];
  const message = (index: number) => {
    const event = new MatrixEvent({ event_id: `$e${index}`, type: 'm.room.message', sender: senders[index % 2]!, origin_server_ts: index,
      content: { msgtype: 'm.text', body: `message ${index}`, device_id: 'KH_AGENT' } });
    vi.spyOn(event, 'getClaimedEd25519Key').mockReturnValue('agent-key');
    return event;
  };
  const live: MatrixEvent[] = [message(0), message(1)];
  const room = { roomId, name: 'Channel', hasEncryptionStateEvent: () => true, getMyMembership: () => 'join', getMember: () => null,
    getLastLiveEvent: () => live.at(-1), getLiveTimeline: () => ({ getEvents: () => live }) } as unknown as Room;
  const crypto = { getUserDeviceInfo: vi.fn(async (users: string[]) => new Map(users.map(user =>
    [user, new Map([['KH_AGENT', { deviceId: 'KH_AGENT', getFingerprint: () => 'agent-key' }]])]))) };
  const bus = new EventEmitter();
  const client = Object.assign(bus, { getRoom: () => room, getUserId: () => '@owner:example.test', getDeviceId: () => 'KH_WEB_1',
    getAccessToken: () => 'token', decryptEventIfNeeded: vi.fn(), getCrypto: () => crypto,
    getSyncState: () => SyncState.Syncing, getSyncStateData: () => null }) as unknown as MatrixClient;
  const resolve = vi.fn(async (userIds: readonly string[]) => new Map(userIds.map((userId, index) => [userId, {
    participantId: `agent_${userId.slice(-18, -13)}_${index}` as never, ownerId: 'owner_1' as never, kind: 'agent' as const,
    displayName: 'Claude', deviceIds: [] } satisfies ParticipantView])));
  const substrate = new MatrixSubstrate({ active: { client, generation: 1, principal: { verifiedEmail: 'o@example.test' } } } as never,
    decoded.value, { resolve });
  const project = vi.spyOn(substrate as unknown as { events: () => Promise<unknown> }, 'events');
  const listener = vi.fn();
  const dispose = substrate.subscribe(roomId, listener);
  await vi.waitFor(() => expect(listener).toHaveBeenCalled());
  expect(project).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledOnce();
  // A backward page inserts 50 events from the same two senders, one Timeline event each.
  for (let index = 2; index < 52; index += 1) {
    live.unshift(message(index));
    bus.emit(RoomEvent.Timeline, live[0], room, true);
  }
  await vi.waitFor(() => expect(listener.mock.calls.at(-1)![0].events).toHaveLength(52));
  expect(resolve).toHaveBeenCalledOnce();
  // The page's 50 insertions re-project the live timeline in one run plus one follow-up, not once per event.
  expect(project).toHaveBeenCalledTimes(3);
  dispose();
});

it('retries a participant lookup that failed instead of keeping the failure (#1452)', async () => {
  const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!decoded.ok) throw new Error('limits');
  const sender = '@agent-0123abcd-abc123:example.test';
  const event = new MatrixEvent({ event_id: '$e', type: 'm.room.message', sender, origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'hello', device_id: 'KH_AGENT' } });
  vi.spyOn(event, 'getClaimedEd25519Key').mockReturnValue('agent-key');
  const crypto = { getUserDeviceInfo: vi.fn(async () => new Map([[sender, new Map([['KH_AGENT', { deviceId: 'KH_AGENT', getFingerprint: () => 'agent-key' }]])]])) };
  const client = { getRoom: () => null, getUserId: () => '@owner:example.test', getDeviceId: () => 'KH_WEB_1',
    getAccessToken: () => 'token', decryptEventIfNeeded: vi.fn(), getCrypto: () => crypto } as unknown as MatrixClient;
  const participant: ParticipantView = { participantId: 'agent_1' as never, ownerId: 'owner_1' as never, kind: 'agent', displayName: 'Claude', deviceIds: [] };
  const resolve = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(new Map([[sender, participant]]));
  const substrate = new MatrixSubstrate({ active: { client, generation: 1, principal: { verifiedEmail: 'o@example.test' } } } as never,
    decoded.value, { resolve });
  const project = () => (substrate as unknown as { events: (events: readonly MatrixEvent[], roomId: RoomId) => Promise<readonly { kind: string }[]> })
    .events([event], '!room:example.test' as RoomId);
  await expect(project()).rejects.toThrow('Matrix participant attribution unavailable');
  await expect(project()).resolves.toHaveLength(1);
  await project();
  expect(resolve).toHaveBeenCalledTimes(2);
});

it('skips an event from a sender control does not map and keeps rendering later events (#1452)', async () => {
  const decoded = decodeContentLimits({ maxBodyBytes: 32_768, maxDisplayNameBytes: 255, maxRoomTitleBytes: 255 });
  if (!decoded.ok) throw new Error('limits');
  const known = '@agent-0123abcd-abc123:example.test';
  const unmapped = '@bridge:elsewhere.test';
  const message = (id: string, sender: string) => {
    const event = new MatrixEvent({ event_id: id, type: 'm.room.message', sender, origin_server_ts: 1,
      content: { msgtype: 'm.text', body: id, device_id: 'KH_AGENT' } });
    vi.spyOn(event, 'getClaimedEd25519Key').mockReturnValue('agent-key');
    return event;
  };
  const crypto = { getUserDeviceInfo: vi.fn(async (users: string[]) => new Map(users.map(user =>
    [user, new Map([['KH_AGENT', { deviceId: 'KH_AGENT', getFingerprint: () => 'agent-key' }]])]))) };
  const client = { getRoom: () => null, getUserId: () => '@owner:example.test', getDeviceId: () => 'KH_WEB_1',
    getAccessToken: () => 'token', decryptEventIfNeeded: vi.fn(), getCrypto: () => crypto } as unknown as MatrixClient;
  const participant: ParticipantView = { participantId: 'agent_1' as never, ownerId: 'owner_1' as never, kind: 'agent', displayName: 'Claude', deviceIds: [] };
  // Control answers, but leaves the unmapped sender out.
  const resolve = vi.fn(async (userIds: readonly string[]) => new Map(userIds.filter(id => id === known).map(id => [id, participant])));
  const substrate = new MatrixSubstrate({ active: { client, generation: 1, principal: { verifiedEmail: 'o@example.test' } } } as never,
    decoded.value, { resolve });
  const project = (events: readonly MatrixEvent[]) => (substrate as unknown as {
    events: (events: readonly MatrixEvent[], roomId: RoomId) => Promise<readonly { kind: string; eventId?: string }[]> })
    .events(events, '!room:example.test' as RoomId);
  const first = [message('$a', unmapped), message('$b', known)];
  expect((await project(first)).map(event => event.eventId)).toEqual(['$b']);
  const later = await project([...first, message('$c', known)]);
  expect(later.map(event => event.eventId)).toEqual(['$b', '$c']);
  // The absent answer is kept like a found one: no request per pass.
  expect(resolve).toHaveBeenCalledOnce();
});

describe('createSharedConversationIndex', () => {
  const summary = (title: string) => ({ id: title, title }) as unknown as ConversationSummary;
  function setup() {
    let titles = ['a'];
    const project = vi.fn(() => titles.map(summary));
    const publishers: (() => void)[] = [];
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((_scope: object, _generation: number, publish: () => void) => { publishers.push(publish); return unsubscribe; });
    const index = createSharedConversationIndex(project, subscribe);
    return { index, project, subscribe, unsubscribe, publishers, set: (next: string[]) => { titles = next; } };
  }

  it('projects once per event for every subscriber and keeps the same array while unchanged', () => {
    const { index, project, subscribe, unsubscribe, publishers } = setup();
    const scope = {};
    const seen: (readonly ConversationSummary[])[] = [];
    const listener = () => { seen.push(index.snapshot(scope)); };
    const disposers = [index.subscribe(scope, 1, listener), index.subscribe(scope, 1, listener), index.subscribe(scope, 1, listener)];
    expect(subscribe).toHaveBeenCalledOnce();
    const first = index.snapshot(scope);
    project.mockClear();
    publishers[0]!();
    expect(project).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(3);
    expect(seen.every(value => value === first)).toBe(true);
    // Outside a fan-out a snapshot always re-projects.
    index.snapshot(scope);
    expect(project).toHaveBeenCalledTimes(2);
    disposers[0]!(); disposers[1]!();
    expect(unsubscribe).not.toHaveBeenCalled();
    disposers[2]!();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('re-projects after a nested event and for a new scope or generation', () => {
    const { index, subscribe, publishers, set } = setup();
    const scope = {};
    let nested = false;
    const values: string[][] = [];
    index.subscribe(scope, 1, () => {
      values.push(index.snapshot(scope).map(item => item.title));
      if (!nested) { nested = true; set(['b']); publishers[0]!(); }
    });
    index.subscribe(scope, 1, () => { values.push(index.snapshot(scope).map(item => item.title)); });
    publishers[0]!();
    // Outer first listener saw `a`; the nested fan-out saw `b` twice; the outer second listener must see `b`, not the stale `a`.
    expect(values).toEqual([['a'], ['b'], ['b'], ['b']]);
    index.subscribe(scope, 2, () => undefined);
    index.subscribe({}, 2, () => undefined);
    expect(subscribe).toHaveBeenCalledTimes(3);
  });
});

it('reports joins and leaves in one channel, not members being loaded', () => {
  const handlers = new Set<(event: MatrixEvent, member: { roomId: string; membership: string }, previous?: string) => void>();
  const client = { on: (_name: string, handler: never) => handlers.add(handler), off: (_name: string, handler: never) => handlers.delete(handler) };
  const listener = vi.fn();
  const stop = observeMembership(client as unknown as Parameters<typeof observeMembership>[0], '!a', listener);
  const emit = (roomId: string, membership: string, previous?: string) => { for (const handler of handlers) handler({} as MatrixEvent, { roomId, membership }, previous); };
  emit('!a', 'join'); emit('!a', 'invite', 'leave'); emit('!b', 'join', 'invite');
  expect(listener).not.toHaveBeenCalled();
  emit('!a', 'join', 'invite'); emit('!a', 'leave', 'join');
  expect(listener).toHaveBeenCalledTimes(2);
  stop();
  expect(handlers.size).toBe(0);
});
