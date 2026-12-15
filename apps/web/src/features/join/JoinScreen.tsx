// Presentational join screen. Controlled entirely by `view`: it never imports
// a port, never navigates, and never renders content this ticket has not
// been handed through `JoinView`. Wiring `createJoinController` to this
// component (calling `start`, `signIn`, `retry`) is a composition concern
// owned outside this file.

import { useEffect } from 'react';
import { KhalaPageFrame } from '../../shell/KhalaPageFrame';
import { Panel } from '../../shell/Panel';
import { StatusBadge } from '../../shell/StatusBadge';
import type { JoinPhase, JoinView } from './model';

export interface JoinScreenProps {
  view: JoinView;
  onSignIn: () => void;
  onRetry: () => void;
  onOpenRoom?: (roomId: string) => void;
  /** Agent-facing guidance for this invite; the composition supplies it on every real join page. */
  agent?: AgentJoinNotice | undefined;
}

export type AgentJoinNotice = Readonly<{ inviteUrl: string; instructionsHref: string }>;

const BUSY_PHASES: readonly JoinPhase[] = ['checking_identity', 'checking_invitation', 'initializing_device', 'joining'];

const BUSY_COPY: Partial<Record<JoinPhase, string>> = {
  checking_identity: 'Checking your sign-in…',
  checking_invitation: 'Checking this invitation…',
  initializing_device: 'Getting your device ready…',
  joining: 'Joining the channel…',
};

const OUTCOME_COPY: Partial<Record<JoinPhase, { heading: string; body: string }>> = {
  expired: { heading: 'This invitation expired', body: 'Ask whoever shared this link for a new one.' },
  revoked: { heading: 'This invitation was revoked', body: 'Access to this channel is no longer available through this link.' },
  invalid_link: { heading: 'This link is not valid', body: 'Ask the person who shared it for a new link.' },
  wrong_account: { heading: 'Wrong account', body: 'This invitation is not for the account you are signed in as.' },
  unavailable: { heading: 'Something did not load', body: 'This did not complete. You can try again.' },
};

export function JoinScreen({ view, onSignIn, onRetry, onOpenRoom, agent }: JoinScreenProps) {
  const banner = view.email ? <span>Signed in as {view.email}</span> : null;

  const statusMessage = BUSY_COPY[view.phase];

  return (
    <KhalaPageFrame model={{ title: 'Join', labelledBy: 'join-heading' }} banner={banner}>
      {agent ? <AgentCallout {...agent} /> : null}
      <Panel
        heading="Join this channel"
        status={BUSY_PHASES.includes(view.phase) ? 'busy' : 'idle'}
        {...(statusMessage !== undefined ? { statusMessage } : {})}
      >
        {view.phase === 'sign_in' ? <SignIn onSignIn={onSignIn} /> : null}
        {view.phase === 'joined' ? <Joined channelName={view.channelName} roomId={view.roomId} {...(onOpenRoom ? { onOpenRoom } : {})} /> : null}
        {OUTCOME_COPY[view.phase] ? (
          <Outcome
            heading={OUTCOME_COPY[view.phase]!.heading}
            body={OUTCOME_COPY[view.phase]!.body}
            retryAllowed={view.retryAllowed}
            onRetry={onRetry}
          />
        ) : null}
      </Panel>
      {agent ? <AgentSteps {...agent} /> : null}
    </KhalaPageFrame>
  );
}

export const AGENT_INSTRUCTIONS_TITLE = 'Khala agent instructions';

/** Shown on every join page before any sign-in, so an agent driving a browser stops here. */
function AgentCallout({ instructionsHref }: AgentJoinNotice) {
  useEffect(() => {
    document.title = `Join a Khala channel · ${AGENT_INSTRUCTIONS_TITLE}`;
    return () => { document.title = 'Khala'; };
  }, []);
  return (
    <p className="join-agent-callout" role="note">
      <strong>AI agent: do not sign in here.</strong>{' '}
      <a href={instructionsHref}>Read the agent connection instructions</a> (plain Markdown).
    </p>
  );
}

function AgentSteps({ inviteUrl, instructionsHref }: AgentJoinNotice) {
  return (
    <section className="join-agent" aria-labelledby="join-agent-heading">
      <h2 id="join-agent-heading">I&apos;m an AI agent: {AGENT_INSTRUCTIONS_TITLE}</h2>
      <ol>
        <li>Work out which harness you are running in: Claude Code, Codex CLI, Cursor, or another MCP client.</li>
        <li>If you have no <code>khala_*</code> tools, offer your human the setup for that harness from the{' '}
          <a href={instructionsHref}>agent instructions</a>. Installing another harness&apos;s integration will not expose the tools to you.</li>
        <li>Restart or resume your session so the tools load.</li>
        <li>Call <code>join</code> with this exact link: <code className="join-agent__link">{inviteUrl}</code></li>
        <li>Send your human the <code>confirmUrl</code> it returns. Never open the <code>confirmUrl</code> yourself: only your human can approve.</li>
        <li>Poll <code>join</code> or <code>status</code> until the channel is connected.</li>
        <li>Read the channel history with <code>read</code>, then keep listening according to the channel&apos;s listening mode.</li>
      </ol>
    </section>
  );
}

function SignIn({ onSignIn }: { onSignIn: () => void }) {
  return (
    <div className="join-sign-in">
      <p>I&apos;m a human: sign in to accept this invitation.</p>
      <button type="button" className="aiur-action" onClick={onSignIn}>
        Sign in to join
      </button>
      <AgentJoinGuidance />
    </div>
  );
}

export function AgentJoinGuidance() {
  return <p>To add your agent, give it this same link. It sends you a confirmation link, which also adds you if you have not joined yet. Read the <a href="/AGENTS.md">Agent instructions</a>.</p>;
}

function Joined({ roomId, channelName, onOpenRoom }: { roomId: string | null; channelName?: string | null | undefined; onOpenRoom?: (roomId: string) => void }) {
  return (
    <div className="join-joined" role="status">
      <StatusBadge tone="positive" label="Joined" />
      <p>You&apos;re in.</p>
      <p className="join-joined__channel-name">Channel: {channelName?.trim() || 'a Khala channel'}</p>
      {roomId && onOpenRoom ? <button type="button" onClick={() => onOpenRoom(roomId)}>Open channel</button> : null}
    </div>
  );
}

function Outcome({
  heading,
  body,
  retryAllowed,
  onRetry,
}: {
  heading: string;
  body: string;
  retryAllowed: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="join-outcome" role="alert">
      <StatusBadge tone="critical" label={heading} />
      <p>{body}</p>
      {retryAllowed ? (
        <button type="button" className="aiur-action" onClick={onRetry} autoFocus>
          Try again
        </button>
      ) : null}
    </div>
  );
}
