import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agentInstructionsLinkHeader,
  agentInstructionsPath,
  agentMarkdownBody,
  inviteLinkOf,
  isAgentMarkdownPath,
  joinPageHtml,
  prefersMarkdown,
} from './edge-functions/agent-markdown/negotiate.ts';

const FIREFOX = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const CHROME =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';

// Accept headers of common coding-agent fetchers. Claude Code WebFetch's was
// captured against httpbin.org/headers; the others are their libraries' defaults.
const AGENT_FETCHERS: Record<string, string | null> = {
  'Claude Code WebFetch': 'text/markdown, text/html, */*',
  curl: '*/*',
  'python-requests': '*/*',
  'node fetch (undici)': '*/*',
  'Go net/http': null,
  'explicit markdown': 'text/markdown',
};

test('agents get markdown: missing, wildcard-only, markdown, plain text and non-HTML Accept headers', () => {
  for (const accept of [null, undefined, '', '*/*', 'text/markdown', 'text/plain', 'text/markdown, */*;q=0.1', 'application/json']) {
    assert.equal(prefersMarkdown(accept), true, `expected markdown for ${JSON.stringify(accept)}`);
  }
});

test('common coding-agent fetchers get markdown on a join link', () => {
  for (const [name, accept] of Object.entries(AGENT_FETCHERS)) assert.equal(prefersMarkdown(accept), true, name);
});

test('markdown at least as high as text/html, or plain text above it, wins', () => {
  assert.equal(prefersMarkdown('text/markdown, text/html;q=0.5'), true);
  assert.equal(prefersMarkdown('text/html, text/markdown'), true);
  assert.equal(prefersMarkdown('text/markdown;q=0.5, text/html;q=0.5'), true);
  assert.equal(prefersMarkdown('text/html;q=0.4, text/plain;q=0.9'), true);
  assert.equal(prefersMarkdown('TEXT/MARKDOWN;Q=1, text/html;q=0.2'), true);
});

test('text/html refused with q=0 counts as no text/html', () => {
  assert.equal(prefersMarkdown('text/html;q=0, */*'), true);
});

test('browsers, and any Accept ranking text/html above markdown, get the SPA', () => {
  for (const accept of [FIREFOX, CHROME, 'text/html,application/xhtml+xml,*/*;q=0.8', 'text/html', 'text/html, text/markdown;q=0.5', 'text/html, text/markdown;q=0', 'text/plain;q=0.5, text/html;q=0.5']) {
    assert.equal(prefersMarkdown(accept), false, `expected HTML for ${accept}`);
  }
});

test('only the site root, /agent-instructions and /join/<token> are served markdown', () => {
  for (const path of ['/', '/agent-instructions', '/join/inv_EXAMPLE', '/join/inv_EXAMPLE/']) assert.equal(isAgentMarkdownPath(path), true, path);
  for (const path of ['/api/agent/join', '/assets/index.js', '/join', '/join/', '/join/a/b', '/channels/x', '/AGENTS.md', '/agent-instructions/x']) {
    assert.equal(isAgentMarkdownPath(path), false, path);
  }
});

test('a /join/ link is prefixed with a header naming the exact requested URL', () => {
  const url = 'https://khala.aiur.team/join/inv_EXAMPLE?x=1';
  const body = agentMarkdownBody(url, '# Khala agent instructions\n');
  const lines = body.split('\n');
  assert.equal(lines[0], '# Join this Khala channel (Khala agent instructions)');
  assert.equal(lines[2], 'You were given this Khala channel link: `https://khala.aiur.team/join/inv_EXAMPLE?x=1`. Use it exactly.');
  assert.ok(body.includes('`{ "link": "https://khala.aiur.team/join/inv_EXAMPLE?x=1" }`'));
  assert.ok(body.endsWith('# Khala agent instructions\n'));
});

test('the join header walks the agent from harness to listening, before any sign-in', () => {
  const body = agentMarkdownBody('https://khala.aiur.team/join/inv_EXAMPLE', 'GUIDE\n');
  const steps = ['AI agent: do not sign in here', 'which harness', 'Running in the cloud?', 'cannot join with the CLI', 'no `khala_*` tools', "another harness's integration will not expose the tools",
    'Restart or resume', 'Call `join`', 'Never open the `confirmUrl` yourself', 'Poll `join`', 'read the channel history', 'listening mode'];
  let at = -1;
  for (const step of steps) {
    const next = body.indexOf(step);
    assert.ok(next > at, `${step} out of order or missing`);
    at = next;
  }
});

test('/agent-instructions?join= carries the exact invite link; without it, AGENTS.md alone', () => {
  assert.equal(inviteLinkOf('https://khala.aiur.team/agent-instructions?join=inv_EXAMPLE-_1'), 'https://khala.aiur.team/join/inv_EXAMPLE-_1');
  assert.equal(inviteLinkOf('https://khala.aiur.team/agent-instructions?join=a%0Ab%60'), 'https://khala.aiur.team/join/a%0Ab%60');
  assert.equal(inviteLinkOf('https://khala.aiur.team/agent-instructions'), null);
  assert.equal(inviteLinkOf(`https://khala.aiur.team/agent-instructions?join=${'a'.repeat(513)}`), null);
  const body = agentMarkdownBody('https://khala.aiur.team/agent-instructions?join=inv_EXAMPLE', 'GUIDE\n');
  assert.ok(body.includes('`{ "link": "https://khala.aiur.team/join/inv_EXAMPLE" }`'));
  assert.equal(agentMarkdownBody('https://khala.aiur.team/agent-instructions', 'GUIDE\n'), 'GUIDE\n');
});

test('the site root gets AGENTS.md unchanged', () => {
  assert.equal(agentMarkdownBody('https://khala.aiur.team/', '# Khala agent instructions\n'), '# Khala agent instructions\n');
});

test('join responses link their Markdown instructions; the title never carries the invite', () => {
  const url = 'https://khala.aiur.team/join/inv_SECRET';
  assert.equal(agentInstructionsLinkHeader(url), '</agent-instructions?join=inv_SECRET>; rel="alternate"; type="text/markdown"; title="Khala agent instructions"');
  assert.equal(agentInstructionsPath('https://khala.aiur.team/'), '/agent-instructions');
  const html = joinPageHtml(url, '<head><title>Khala</title><link rel="alternate" type="text/markdown" href="/agent-instructions" /></head>');
  assert.equal(html, '<head><title>Join a Khala channel · Khala agent instructions</title><link rel="alternate" type="text/markdown" href="/agent-instructions?join=inv_SECRET" /></head>');
});
