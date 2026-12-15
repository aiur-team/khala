import { describe, expect, test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { JoinScreen } from './JoinScreen';
import type { JoinView } from './model';

const noop = () => {};

function render(view: JoinView) {
  return renderToStaticMarkup(<JoinScreen view={view} onSignIn={noop} onRetry={noop} />);
}

describe('JoinScreen normal path', () => {
  test('never renders a homeserver, password, connector or device-key control', () => {
    const phases: JoinView['phase'][] = [
      'checking_identity', 'sign_in', 'checking_invitation', 'initializing_device', 'joining', 'joined',
    ];
    for (const phase of phases) {
      const html = render({ phase, email: 'person@example.com', roomId: phase === 'joined' ? 'room_1' : null, retryAllowed: false, errorCode: null });
      for (const forbidden of [/homeserver/i, /password/i, /mcp/i, /device.?key/i, /connector/i, /model selector/i]) {
        expect(html).not.toMatch(forbidden);
      }
    }
  });

  test('sign_in renders a sign-in action and no protected content', () => {
    const html = render({ phase: 'sign_in', email: null, roomId: null, retryAllowed: false, errorCode: null });
    expect(html).toContain('Sign in');
    expect(html).not.toContain('room_1');
  });

  test('joined hides the room id and no setup controls', () => {
    const html = render({ phase: 'joined', email: 'person@example.com', roomId: 'room_1', retryAllowed: false, errorCode: null });
    expect(html).not.toContain('room_1');
    expect(html).toContain('a Khala channel');
    expect(html).toContain('Signed in as person@example.com');
  });
});

test.each(['Launch plans', '  Launch plans  '])('joined shows the channel title %s', channelName => {
  const html = render({ phase: 'joined', email: null, roomId: '!raw:server', channelName, retryAllowed: false, errorCode: null });
  expect(html).toContain('Channel: Launch plans');
  expect(html).not.toContain('!raw:server');
});

describe('JoinScreen error states', () => {
  test('expired/revoked/wrong_account announce once via role="alert" and never show room content', () => {
    for (const phase of ['expired', 'revoked', 'wrong_account'] as const) {
      const html = render({ phase, email: 'person@example.com', roomId: null, retryAllowed: false, errorCode: null });
      expect((html.match(/role="alert"/g) ?? []).length).toBe(1);
      expect(html).not.toContain('room_');
      expect(html).not.toContain('<button');
    }
  });

  test('wrong_account renders its own distinct copy, not the generic unavailable copy', () => {
    const html = render({ phase: 'wrong_account', email: 'person@example.com', roomId: null, retryAllowed: false, errorCode: null });
    expect(html).toContain('Wrong account');
    expect(html).toContain('This invitation is not for the account you are signed in as.');
    expect(html).not.toContain('Something did not load');
  });

  test('an unrecoverable outcome (AE1: revoked after callback) exposes no retry and no room content', () => {
    const html = render({ phase: 'revoked', email: 'person@example.com', roomId: null, retryAllowed: false, errorCode: null });
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('room_');
  });

  test('a retryable unavailable state renders one focusable recovery action', () => {
    const html = render({ phase: 'unavailable', email: null, roomId: null, retryAllowed: true, errorCode: 'device_unavailable' });
    expect(html).toContain('Try again');
    expect(html).toMatch(/<button[^>]*autofocus/i);
  });

  test('a non-retryable unavailable state (bad link) renders no recovery action', () => {
    const html = render({ phase: 'unavailable', email: null, roomId: null, retryAllowed: false, errorCode: 'invalid_location' });
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('<button');
  });
});

test.each(['sign_in', 'checking_invitation', 'joined', 'expired'] as const)('the agent notice leads every %s join page and links the Markdown instructions', phase => {
  const agent = { inviteUrl: 'https://khala.aiur.team/join/inv_X', instructionsHref: '/agent-instructions?join=inv_X' };
  const html = renderToStaticMarkup(<JoinScreen view={{ phase, email: null, roomId: null, retryAllowed: false, errorCode: null }}
    onSignIn={noop} onRetry={noop} agent={agent} />);
  expect(html.indexOf('AI agent: do not sign in here.')).toBeLessThan(html.indexOf('class="panel"'));
  expect(html).toContain('<a href="/agent-instructions?join=inv_X">Read the agent connection instructions</a>');
  expect(html).toContain('Khala agent instructions');
  for (const text of ['which harness', 'will not expose the tools to you', 'Restart or resume', 'https://khala.aiur.team/join/inv_X', 'Never open the <code>confirmUrl</code> yourself', 'Poll', 'listening mode']) {
    expect(html).toContain(text);
  }
});

test('without an agent notice the join page has no agent guidance', () => {
  expect(render({ phase: 'sign_in', email: null, roomId: null, retryAllowed: false, errorCode: null })).not.toContain('AI agent');
});

test.each([null, undefined, '', '   '])('joined falls back for unknown channel name %s', channelName => {
  const html = render({ phase: 'joined', email: null, roomId: '!raw:server', ...(channelName === undefined ? {} : { channelName }), retryAllowed: false, errorCode: null });
  expect(html).toContain('a Khala channel');
  expect(html).not.toContain('!raw:server');
});
