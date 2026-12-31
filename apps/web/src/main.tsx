import { decodeContentLimits } from '@khala/contracts/messaging/index';
import { createHumanApplication } from './composition/human/application';
import { mountAgentConfirmPage } from './composition/human/confirm-page';
import { createBrowserTabHandoff } from './composition/human/tab-handoff';
import { createHumanBrowserApi } from './composition/human/browser-api';
import { readHumanEntry } from './composition/human/entry';
import { readHostedConfig } from './composition/human/hosted-config';
import { createMatrixBrowserPorts } from './composition/human/matrix-browser';
import { mountKhalaContent } from './composition/human/mount';
import { renderHumanRoom } from './composition/human/room';
import { createHumanRouteCodec } from './composition/human/routes';
import { mountHostedUnavailable } from './composition/human/unavailable';
import './brand/tokens.css';
import './shell/shell.css';
import './features/create-channel/create-channel.css';
import './features/timeline/timeline.css';
import './features/channel/channel.css';
import './features/join/join.css';
import './main.css';

const target = document.querySelector('#app');
if (!target) throw new Error('missing Khala application mount');

// A deployment without its public origins renders an explicit unavailable
// screen; throwing here would leave the visitor a blank page.
const config = readHostedConfig(import.meta.env);
if (config.ok) startHostedApplication(target, config.appOrigin, config.homeserverOrigin, config.localDev);
else mountHostedUnavailable(target, config.missing);

function startHostedApplication(target: Element, appOrigin: string, homeserverOrigin: string, localDev: boolean): void {
  const decodedLimits = decodeContentLimits({
    maxBodyBytes: 32_768,
    maxDisplayNameBytes: 255,
    maxRoomTitleBytes: 255,
  });
  if (!decodedLimits.ok) throw new Error('invalid Matrix content limits');

  const entry = readHumanEntry(location);
  if (entry.path !== `${location.pathname}${location.search}`) history.replaceState(null, '', entry.path);

  const api = createHumanBrowserApi({ origin: appOrigin, homeserverOrigin, limits: decodedLimits.value, allowInsecureLoopback: localDev });
  const routes = createHumanRouteCodec({ origin: appOrigin, basePath: '/', allowInsecureLoopback: localDev });
  const route = routes.parse(entry.path);
  // Agent confirmation is its own light page: no Matrix client or device lock, so any tab or browser works.
  if (route.kind === 'agent_confirm') {
    mountAgentConfirmPage(target, { identity: api.identity, agentJoin: api.agentJoin, profile: api.profile, routes, joinId: route.joinId, path: entry.path });
    return;
  }
  const matrix = createMatrixBrowserPorts({
    identity: api.identity,
    credentials: api.credentials,
    participants: api.participants,
    limits: decodedLimits.value,
    publishSigningKeys: api.publishSigningKeys,
  });
  const application = createHumanApplication({
    describeParticipant: api.participants.describe,
    describeMatrixUser: api.participants.describeUser,
    identity: api.identity,
    device: matrix.device,
    room: { ...matrix.room, administration: api.administration },
    conversations: matrix.conversations,
    syncStatus: matrix.syncStatus,
    admission: api.admission,
    channelLinks: api.channelLinks,
    agentNames: api.agentNames,
    profile: api.profile,
    listeningMode: matrix.listeningMode,
    modeLocked: matrix.modeLocked,
    idleMute: matrix.idleMute,
    subscribeListeningModes: matrix.subscribeListeningModes,
    subscribeMembership: matrix.subscribeMembership,
    setListeningMode: matrix.setListeningMode,
    decideApproval: matrix.decideApproval,
    isJoined: matrix.isJoined,
    participant: matrix.participant,
    roomParticipants: matrix.roomParticipants,
    channelNames: matrix.channelNames,
    channelTitles: matrix.channelTitles,
    memberSince: matrix.memberSince,
    channelColors: matrix.channelColors,
    setChannelColors: matrix.setChannelColors,
    setArchived: matrix.setArchived,
    presence: matrix.presence,
    hasRead: matrix.hasRead,
    typing: matrix.typing,
    media: matrix.media,
    limits: decodedLimits.value,
  }, { initialPath: entry.path, tabHandoff: createBrowserTabHandoff() });
  const mounted = mountKhalaContent({
    target,
    application,
    identity: api.identity,
    routes,
    mode: entry.mode,
    renderRoom: renderHumanRoom,
    navigateRoute(path) {
      history.pushState(null, '', path);
      application.navigate(path);
    },
  });

  const onPopState = () => {
    application.navigate(`${location.pathname}${location.search}`);
  };
  addEventListener('popstate', onPopState);
  addEventListener('pagehide', () => {
    removeEventListener('popstate', onPopState);
    mounted.dispose();
    application.dispose();
  }, { once: true });
}
