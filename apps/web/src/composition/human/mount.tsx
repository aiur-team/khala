import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { IdentityPort } from '@khala/contracts/messaging/index';
import { KhalaPageFrame } from '../../shell/KhalaPageFrame';
import { Panel } from '../../shell/Panel';
import type { ShellMode } from '../../shell/types';
import { createJoinController } from '../../features/join/controller';
import { JoinScreen, type AgentJoinNotice } from '../../features/join/JoinScreen';
import type { JoinView } from '../../features/join/model';
import type { HumanApplicationHandle, HumanRouteContext } from './application';
import { requestNewDevice } from './new-device';
import type { HumanRoute, HumanRouteCodec } from './routes';
import { HumanScreen, type HumanShellChrome } from './screen';
import { ConversationIndexRoute } from './ConversationIndexRoute';
import { useConversationIndex } from './ConversationIndexRoute';
import { ConversationList, type ConversationSummary } from '../../ui/conversation';
import { archiveChannel, ArchivedChannelsRoute } from './ArchivedChannelsRoute';
import { KhalaApp } from '../../ui/khala/KhalaApp';
import { CopyIcon, LogOutIcon, PlusIcon } from '../../ui/khala/icons';
import { NewChannelPopover } from '../../ui/khala/NewChannelPopover';
import { SettingsMenu } from '../../ui/khala/SettingsMenu';
import { ActiveDeviceLinkPrompt, linkDevice, useDeviceLinked } from './device-link';
import { useToast } from '../../ui/khala/Toast';
import { copyShareLink } from '../../ui/share-link';
import { ProfileProvider, useProfile } from '../../features/profile/ProfileProvider';
import { ProfileDialog } from '../../features/profile/ProfileDialog';
import { createMentionNotificationPreference, observeMentionNotifications } from './mention-notifications';
import { UsernameGate } from '../../features/profile/UsernameGate';

export type HumanAccountMode = 'oauth' | 'local_owner';
export const HumanAccountContext = createContext<HumanAccountMode>('oauth');
/** How the human signed in: hosted OAuth, or the one local owner served by `khala local serve`. */
export function useHumanAccount(): HumanAccountMode { return useContext(HumanAccountContext); }
const LOCAL_OPEN_COMMAND = 'khala local open';

export type HumanRoomRenderer = (context: HumanRouteContext, route: Extract<HumanRoute, { kind: 'channel' }>, navigate?: (path: string) => void, routes?: HumanRouteCodec) => ReactNode;

export type HumanApplicationScreenProps = Readonly<{
  application: HumanApplicationHandle;
  identity: IdentityPort;
  routes: HumanRouteCodec;
  mode?: ShellMode;
  navigateExternal?: (url: string) => void;
  navigateRoute?: (path: string) => void;
  /** Binds the live room screens; production supplies `renderHumanRoom`. */
  renderRoom: HumanRoomRenderer;
  /** `local_owner` (the local app) has no sign-in and no Log out. Default `oauth`. */
  account?: HumanAccountMode;
}>;

export type MountKhalaContentOptions = HumanApplicationScreenProps & Readonly<{ target: Element }>;

export type KhalaContentHandle = Readonly<{ dispose(): void }>;

function JoinRoute({ context, routes, navigateExternal, navigateRoute, local }: {
  context: HumanRouteContext;
  routes: HumanRouteCodec;
  navigateExternal: (url: string) => void;
  navigateRoute: (path: string) => void;
  local: boolean;
}) {
  const controller = useMemo(() => createJoinController({
    identity: context.identity,
    device: context.device,
    admission: context.admission,
    ...(context.channelLinks ? { channelLinks: context.channelLinks } : {}),
    codec: routes,
    navigate: navigateExternal,
  }), [context, navigateExternal, routes]);
  const [view, setView] = useState<JoinView>(() => controller.getView());

  useEffect(() => controller.subscribe(setView), [controller]);
  useEffect(() => {
    controller.start(context.path);
  }, [context.path, controller]);

  return (
    <JoinScreen
      view={view}
      onSignIn={() => void controller.signIn()}
      onRetry={() => controller.retry()}
      onOpenRoom={roomId => navigateRoute(routes.roomPath(roomId))}
      {...(local ? {} : { agent: agentJoinNotice(routes, context.path) })}
    />
  );
}

/** The exact share link and its Markdown agent instructions, for the agent notice on every join page. */
function agentJoinNotice(routes: HumanRouteCodec, path: string): AgentJoinNotice | undefined {
  const route = routes.parse(path);
  if (route.kind !== 'join') return undefined;
  const ref = encodeURIComponent(route.inviteRef);
  return { inviteUrl: new URL(`/join/${ref}`, globalThis.location?.origin ?? 'https://khala.invalid').href, instructionsHref: `/agent-instructions?join=${ref}` };
}

/**
 * A signed-out share link does not redirect to OAuth: agents given the link
 * stop on the agent notice, and a human signs in with one click. Membership
 * and history stay behind sign-in and admission (JoinRoute).
 */
function SignedOutJoin({ identity, routes, path, navigateExternal }: {
  identity: IdentityPort;
  routes: HumanRouteCodec;
  path: string;
  navigateExternal: (url: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const view: JoinView = failed
    ? { phase: 'unavailable', email: null, roomId: null, retryAllowed: true, errorCode: 'identity_unavailable' }
    : { phase: 'sign_in', email: null, roomId: null, retryAllowed: false, errorCode: null };
  const signIn = () => {
    setFailed(false);
    void redirectToSignIn(identity, path, navigateExternal).then(ok => { if (!ok) setFailed(true); });
  };
  return <JoinScreen view={view} onSignIn={signIn} onRetry={signIn} agent={agentJoinNotice(routes, path)} />;
}

/** Starts sign-in that returns to `path` and leaves the page; false when sign-in cannot start. */
export async function redirectToSignIn(identity: IdentityPort, path: string,
  navigateExternal: (url: string) => void): Promise<boolean> {
  try {
    const result = await identity.beginSignIn(path);
    if (result.kind !== 'ok') return false;
    navigateExternal(result.value.url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every signed-out route except a share link (SignedOutJoin) goes straight to sign-in and back to the same path.
 * Cancelled and failed sign-ins return to the landing page, which reports them.
 */
export function SignInRedirect({ identity, path, navigateExternal }: {
  identity: IdentityPort;
  path: string;
  navigateExternal: (url: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const started = useRef(false);
  const signIn = useCallback(() => {
    setFailed(false);
    void redirectToSignIn(identity, path, navigateExternal).then(ok => { if (!ok) setFailed(true); });
  }, [identity, navigateExternal, path]);

  useEffect(() => {
    // StrictMode replays effects; one mount starts one sign-in.
    if (started.current) return;
    started.current = true;
    signIn();
  }, [signIn]);

  if (failed) {
    return (
      <div className="kh-state-c" role="alert">
        <b>Sign-in is unavailable right now.</b>
        <button type="button" className="kh-btn" onClick={signIn}>Try again</button>
      </div>
    );
  }
  return (
    <section className="kh-state" aria-label="Signing in">
      <SigningIn />
    </section>
  );
}

export function SigningIn() {
  return <div className="kh-state-c"><span className="kh-spin" aria-hidden="true"></span><b>Signing in…</b></div>;
}

/** The local owner has no session: the helper is down, or this browser has no owner cookie yet. */
function LocalOwnerUnavailable() {
  const toast = useToast();
  return <div className="kh-state-c" role="alert">
    <b>Not connected</b>
    <div className="kh-oneliner">
      <code>{LOCAL_OPEN_COMMAND}</code>
      <button type="button" className="kh-ib sm" data-tip="Copy" aria-label="Copy command"
        onClick={() => void copyShareLink(LOCAL_OPEN_COMMAND).then(result => { if (result.ok) toast('Copied'); })}><CopyIcon /></button>
    </div>
  </div>;
}

function LostDevicePanel({ identity }: { identity: IdentityPort }) {
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  async function startOver() {
    setState('busy');
    try {
      const current = await identity.current();
      if (current.kind !== 'signed_in') { setState('failed'); return; }
      requestNewDevice(current.principal.ownerId);
      globalThis.location.reload();
    } catch { setState('failed'); }
  }
  return (
      <Panel heading="Device keys unavailable">
        <p role="alert">Khala cannot open this device's encrypted messages or channels with the keys available here.</p>
        <p>You can keep using Khala in this browser as a new device. You stay in your channels and can read and send new messages.</p>
        <p>To read earlier messages here too, link this browser from another device or browser that still opens them. If no device can open them, earlier history cannot be recovered.</p>
        <button type="button" className="kh-btn pri" disabled={state === 'busy'} onClick={() => void startOver()}>Use this browser as a new device</button>
        {state === 'failed' ? <p role="alert">That did not work. Check your connection and try again.</p> : null}
      </Panel>
  );
}

type SignOut = Readonly<{ signOut(): void; signingOut: boolean; failed: boolean }>;

/** Signs out once at a time; in the standalone shell the URL returns to create. */
function useSignOut(application: HumanApplicationHandle, routes: HumanRouteCodec, mode: ShellMode): SignOut {
  const [signingOut, setSigningOut] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);

  async function run() {
    if (inFlight.current) return;
    inFlight.current = true;
    setSigningOut(true);
    setFailed(false);
    try {
      const result = await application.signOut();
      if (result.kind !== 'ok') setFailed(true);
      else if (mode === 'standalone') globalThis.history?.replaceState(null, '', routes.createPath());
    } finally {
      inFlight.current = false;
      setSigningOut(false);
    }
  }

  return { signOut: () => void run(), signingOut, failed };
}

/** The brand row's sign-out messages, kept beside the control that started it. */
function SignOutStatus({ signingOut, failed }: Pick<SignOut, 'signingOut' | 'failed'>) {
  return <>
    {failed ? <span className="kh-brand-status" role="alert">Log out failed. Try again.</span> : null}
    {signingOut ? <span className="kh-brand-status" role="status">Logging out…</span> : null}
  </>;
}

/** The standalone Log out button, for signed-in failure screens outside the owner shell. */
export function LogoutAction({ application, routes, mode }: {
  application: HumanApplicationHandle;
  routes: HumanRouteCodec;
  mode: ShellMode;
}) {
  const { signOut, signingOut, failed } = useSignOut(application, routes, mode);
  return <>
    <SignOutStatus signingOut={signingOut} failed={failed} />
    <button type="button" className="tool-btn icon-only" aria-label="Log out" title="Log out"
      disabled={signingOut} onClick={signOut}><LogOutIcon /></button>
  </>;
}

function PendingOwnerShell({ application, routes, chrome, phase, local, children }: {
  application: HumanApplicationHandle;
  routes: HumanRouteCodec;
  chrome: HumanShellChrome;
  phase: 'checking_identity' | 'initializing_device' | 'inactive' | 'unavailable';
  local: boolean;
  children: ReactNode;
}) {
  const { signOut, signingOut, failed } = useSignOut(application, routes, chrome.mode);
  // No Log out while identity is still being checked, nor ever for the local owner; the theme stays switchable.
  const checking = phase === 'checking_identity';
  const noSignOut = checking || local;
  // While loading, only the list skeleton shows. A failed or paused device's status and retry stay
  // reachable on a phone: the pending frame stacks the list above the status instead of hiding either.
  const loading = checking || phase === 'initializing_device';
  return <KhalaApp className={`khala-owner-shell${loading ? '' : ' khala-pending'}`} theme={chrome.theme.theme} onThemeChange={chrome.theme.onThemeChange}
    homeHref={routes.conversationsPath()} brandActions={noSignOut ? null : <SignOutStatus signingOut={signingOut} failed={failed} />}
    brandMenu={<SettingsMenu theme={chrome.theme.theme} onThemeChange={chrome.theme.onThemeChange}
      username={null} {...(noSignOut ? {} : { onSignOut: signOut, signingOut })} />}
    list={<ConversationList conversations={[]} selectedId={null} query="" onQueryChange={() => undefined} onSelect={() => undefined}
      showSearch={false} status={loading ? 'loading' : 'ready'}
      emptyLabel={phase === 'inactive' ? 'Channels are paused in this tab.' : 'Channels are unavailable on this device.'}
      action={<button type="button" className="kh-ib sm" aria-label="New channel" disabled><PlusIcon /></button>} />}
    main={children} />;
}

/**
 * Adds what a room has resolved about each member: an agent's harness, owner and owner's chosen initials, and a
 * human's chosen initials. The list shows the logo, owner badge and initials (§4.1).
 */
function withHarnesses(conversations: readonly ConversationSummary[], describe: HumanRouteContext['describeMatrixUser']): readonly ConversationSummary[] {
  if (!describe) return conversations;
  return conversations.map(item => item.members ? { ...item, members: item.members.map(member => {
    const detail = describe(member.id);
    if (member.kind === 'agent' && detail?.kind === 'agent') {
      return { ...member, harness: detail.harness, ownerId: detail.ownerId, ...(detail.ownerInitials ? { ownerInitials: detail.ownerInitials } : {}) };
    }
    return member.kind === 'human' && detail?.kind === 'human' && detail.initials ? { ...member, initials: detail.initials } : member;
  }) } : item);
}

function OwnerShell({ application, routes, chrome, context, navigateRoute, local, children }: {
  application: HumanApplicationHandle;
  routes: HumanRouteCodec;
  chrome: HumanShellChrome;
  context: HumanRouteContext;
  navigateRoute(path: string): void;
  local: boolean;
  children: ReactNode;
}) {
  const route = routes.parse(chrome.path);
  const [notificationPreference] = useState(createMentionNotificationPreference);
  const notificationState = useSyncExternalStore(notificationPreference.subscribe, notificationPreference.state, () => 'off' as const);
  const notificationContext = useRef(context);
  notificationContext.current = context;
  const openMessage = (roomId: string, eventId: string) => {
    navigateRoute(routes.roomPath(roomId));
    window.location.hash = `message=${encodeURIComponent(eventId)}`;
  };
  const openNotification = useRef(openMessage);
  openNotification.current = openMessage;
  useEffect(() => notificationState === 'on' ? observeMentionNotifications(notificationContext.current, notificationPreference,
    (roomId, eventId) => openNotification.current(roomId, eventId)) : undefined,
  [context.principal.ownerId, context.generation, context.room, context.conversations, context.observeNotificationEntries, notificationPreference, notificationState]);
  const conversations = useConversationIndex(context);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const closeCreate = useCallback(() => setCreating(false), []);
  const openCreatedRoom = useCallback((roomId: string) => navigateRoute(routes.roomPath(roomId)), [navigateRoute, routes]);
  const [archiveFailed, setArchiveFailed] = useState(false);
  useEffect(() => { setCreating(false); setArchiveFailed(false); }, [chrome.path]);
  const { username, color, initials: viewerInitials } = useProfile();
  const [editingProfile, setEditingProfile] = useState(false);
  const closeProfile = useCallback(() => setEditingProfile(false), []);
  const { signOut, signingOut, failed } = useSignOut(application, routes, chrome.mode);
  const deviceLinked = useDeviceLinked();
  const inThread = route.kind === 'channel' || route.kind === 'join' || route.kind === 'archived';
  const setArchived = context.setArchived;
  const openArchived = setArchived ? () => navigateRoute(routes.archivedPath()) : undefined;
  return <KhalaApp className="khala-owner-shell" theme={chrome.theme.theme} onThemeChange={chrome.theme.onThemeChange}
    homeHref={routes.conversationsPath()} inThread={inThread}
    brandActions={<>
      {archiveFailed ? <span className="kh-brand-status" role="alert">Archive failed. Try again.</span> : null}
      {local ? null : <SignOutStatus signingOut={signingOut} failed={failed} />}
    </>}
    brandMenu={<SettingsMenu theme={chrome.theme.theme} onThemeChange={chrome.theme.onThemeChange}
      mentionNotifications={{ state: notificationState, toggle: () => void notificationPreference.toggle() }}
      username={username} color={color} onEditProfile={() => setEditingProfile(true)}
      {...(openArchived ? { onOpenArchived: openArchived } : {})}
      {...(local ? {} : { onSignOut: signOut, signingOut })} />}
    overlay={<>
      <ActiveDeviceLinkPrompt />
      {editingProfile ? <ProfileDialog ownerId={context.principal.ownerId} onClose={closeProfile} /> : null}
    </>}
    list={<ConversationList conversations={withHarnesses(conversations ?? [], context.describeMatrixUser)} selectedId={route.kind === 'channel' ? route.roomId : null}
      query={query} onQueryChange={setQuery} viewerOwnerId={context.principal.ownerId} viewerInitials={viewerInitials}
      {...(setArchived && openArchived ? { onArchive: (id: string) => { setArchiveFailed(false); void archiveChannel(setArchived, id, true).then(ok => setArchiveFailed(!ok)); }, onOpenArchived: openArchived } : {})}
      {...(local ? {} : { onLinkDevice: linkDevice, deviceLinked })}
      status={!context.conversations || conversations === null ? 'error' : conversations === undefined ? 'loading' : 'ready'}
      action={<>
        <button ref={createButton} type="button" className="kh-ib sm" data-tip="New channel" aria-label="New channel" aria-expanded="false"
          onClick={() => setCreating(open => !open)}><PlusIcon /></button>
        <NewChannelPopover anchor={createButton} open={creating} onClose={closeCreate} ports={context} onOpenRoom={openCreatedRoom} />
      </>}
      onSelect={id => { if (conversations?.some(item => item.id === id)) navigateRoute(routes.roomPath(id)); }} />}
    main={children} />;
}

/** The human application: create, join and channel routes, behind OAuth sign-in or, for `local_owner`, the local helper's owner session. */
export function HumanApplicationScreen({
  application,
  identity,
  routes,
  mode = 'hosted-content',
  navigateExternal = url => globalThis.location?.assign(url),
  navigateRoute = path => application.navigate(path),
  renderRoom,
  account = 'oauth',
}: HumanApplicationScreenProps) {
  const local = account === 'local_owner';
  const renderRoute = (context: HumanRouteContext, route: HumanRoute): ReactNode => {
    switch (route.kind) {
      case 'conversations':
        return <ConversationIndexRoute />;
      case 'archived':
        return <ArchivedChannelsRoute context={context} routes={routes} navigateRoute={navigateRoute} />;
      case 'join':
        return <JoinRoute context={context} routes={routes} navigateExternal={navigateExternal} navigateRoute={navigateRoute} local={local} />;
      case 'agent_confirm':
        // The hosted entry serves this path as its own page (confirm-page.tsx); reaching it in-app needs a full load.
        return (
          <KhalaPageFrame model={{ title: 'Agent confirmation', labelledBy: 'khala-agent-confirm' }}>
            <p><a href={route.path}>Open the agent confirmation</a></p>
          </KhalaPageFrame>
        );
      case 'channel':
        return renderRoom(context, route, navigateRoute, routes);
      case 'not_found':
        return (
          <KhalaPageFrame model={{ title: 'Page not found', labelledBy: 'khala-not-found' }}>
            <p role="alert">This Khala link is not valid. Check that you copied the whole link, or ask the person who shared it for a new one.</p>
          </KhalaPageFrame>
        );
    }
  };
  const renderAppShell = (context: HumanRouteContext, chrome: HumanShellChrome, children: ReactNode) =>
    <OwnerShell key={context.principal.ownerId} application={application} routes={routes} chrome={chrome} context={context} navigateRoute={navigateRoute} local={local}>
      {children}
    </OwnerShell>;
  // A human without a username chooses one before any app route.
  // The URL is left alone, so saving lands on the asked-for route.
  const renderReadyShell = (context: HumanRouteContext, chrome: HumanShellChrome, children: ReactNode) => {
    const pending = <PendingOwnerShell application={application} routes={routes} chrome={chrome} phase="checking_identity" local={local}>{null}</PendingOwnerShell>;
    return <ProfileProvider key={context.principal.ownerId} ports={context}>
      <UsernameGate pending={pending} theme={chrome.theme.theme} onThemeChange={chrome.theme.onThemeChange} homeHref={routes.conversationsPath()}
        brandActions={local ? null : <LogoutAction application={application} routes={routes} mode={chrome.mode} />}>
        {renderAppShell(context, chrome, children)}
      </UsernameGate>
    </ProfileProvider>;
  };
  const renderPendingShell = (chrome: HumanShellChrome, phase: 'checking_identity' | 'initializing_device' | 'inactive' | 'unavailable',
    children: ReactNode) => <PendingOwnerShell application={application} routes={routes} chrome={chrome} phase={phase} local={local}>{children}</PendingOwnerShell>;

  return (
    <HumanAccountContext.Provider value={account}>
      <HumanScreen
        application={application}
        routes={routes}
        mode={mode}
        renderRoute={renderRoute}
        renderSignedOut={local ? () => <LocalOwnerUnavailable />
          : path => routes.parse(path).kind === 'join'
            ? <SignedOutJoin key={path} identity={identity} routes={routes} path={path} navigateExternal={navigateExternal} />
            : <SignInRedirect key={path} identity={identity} path={path} navigateExternal={navigateExternal} />}
        renderDeviceLoss={() => <LostDevicePanel identity={identity} />}
        renderReadyShell={renderReadyShell}
        renderPendingShell={renderPendingShell}
        renderSignedInAction={local ? () => null : shellMode => <LogoutAction application={application} routes={routes} mode={shellMode} />}
        {...(local ? { renderIdentityUnavailable: () => <LocalOwnerUnavailable /> } : {})}
      />
    </HumanAccountContext.Provider>
  );
}

export function mountKhalaContent(options: MountKhalaContentOptions): KhalaContentHandle {
  const root: Root = createRoot(options.target);
  root.render(<HumanApplicationScreen {...options} />);
  return { dispose: () => root.unmount() };
}
