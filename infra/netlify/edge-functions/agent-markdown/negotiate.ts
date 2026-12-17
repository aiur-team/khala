// Pure content negotiation for the agent-markdown edge function. Kept free of
// Deno and Netlify APIs so `node --test` can exercise it directly.

const MARKDOWN_TYPES = new Set(['text/markdown', 'text/plain']);

type MediaRange = { type: string; q: number };

function parseAccept(accept: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const part of accept.split(',')) {
    const [rawType, ...params] = part.split(';');
    const type = rawType.trim().toLowerCase();
    if (!type) continue;
    let q = 1;
    for (const param of params) {
      const [key, value] = param.split('=');
      if (key.trim().toLowerCase() === 'q') {
        const parsed = Number.parseFloat((value ?? '').trim());
        q = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : 0;
      }
    }
    ranges.push({ type, q });
  }
  return ranges;
}

function bestQ(ranges: MediaRange[], accept: (type: string) => boolean): number {
  let best = -1;
  for (const range of ranges) if (accept(range.type) && range.q > best) best = range.q;
  return best;
}

/**
 * True when the caller is an agent that should receive markdown: the Accept
 * header is missing, names no acceptable `text/html` (so curl's wildcard-only
 * default counts), names `text/markdown` at least as high as `text/html`
 * (Claude Code's WebFetch sends `text/markdown, text/html, *\/*`; browsers never
 * name markdown), or ranks text/plain strictly above text/html.
 * Any browser Accept that lists text/html without markdown gets the SPA.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  const ranges = parseAccept(accept ?? '');
  const html = bestQ(ranges, type => type === 'text/html');
  if (html <= 0) return true;
  const markdown = bestQ(ranges, type => type === 'text/markdown');
  if (markdown > 0 && markdown >= html) return true;
  return bestQ(ranges, type => MARKDOWN_TYPES.has(type)) > html;
}

/** Served as Markdown (text/plain to browsers) whatever the Accept header; linked from every join page. */
export const AGENT_INSTRUCTIONS_PATH = '/agent-instructions';
export const AGENT_INSTRUCTIONS_TITLE = 'Khala agent instructions';

const JOIN_PATH = /^\/join\/([^/]+)\/?$/;

/** Path patterns the edge function serves, mirrored in netlify.toml. */
export function isAgentMarkdownPath(pathname: string): boolean {
  return pathname === '/' || pathname === AGENT_INSTRUCTIONS_PATH || JOIN_PATH.test(pathname);
}

/** The still-encoded invite reference a request names: `/join/<ref>` or `/agent-instructions?join=<ref>`. */
function inviteRefOf(url: URL): string | null {
  const match = JOIN_PATH.exec(url.pathname);
  if (match) return match[1]!;
  const ref = url.pathname === AGENT_INSTRUCTIONS_PATH ? url.searchParams.get('join') : null;
  return ref && ref.length <= 512 ? encodeURIComponent(ref) : null;
}

/** The exact share link to join: a /join/ request is its own link; /agent-instructions?join= names one. */
export function inviteLinkOf(requestUrl: string): string | null {
  const url = new URL(requestUrl);
  if (JOIN_PATH.test(url.pathname)) return url.href;
  const ref = inviteRefOf(url);
  return ref === null ? null : `${url.origin}/join/${ref}`;
}

/** Same-origin path of the Markdown instructions for this request, carrying its invite when it has one. */
export function agentInstructionsPath(requestUrl: string): string {
  const ref = inviteRefOf(new URL(requestUrl));
  return ref === null ? AGENT_INSTRUCTIONS_PATH : `${AGENT_INSTRUCTIONS_PATH}?join=${ref}`;
}

/** `Link` header value pointing a join response at its Markdown instructions. */
export function agentInstructionsLinkHeader(requestUrl: string): string {
  return `<${agentInstructionsPath(requestUrl)}>; rel="alternate"; type="text/markdown"; title="${AGENT_INSTRUCTIONS_TITLE}"`;
}

/**
 * The app shell for a /join/ page, for fetchers that read HTML without running
 * JavaScript: a title naming the agent instructions (never the invite), and
 * the alternate Markdown link carrying the invite.
 */
export function joinPageHtml(requestUrl: string, html: string): string {
  return html
    .replace('<title>Khala</title>', `<title>Join a Khala channel · ${AGENT_INSTRUCTIONS_TITLE}</title>`)
    .replaceAll(`href="${AGENT_INSTRUCTIONS_PATH}"`, `href="${agentInstructionsPath(requestUrl)}"`);
}

/** The markdown body: AGENTS.md, prefixed with the join procedure and exact link when the request names an invite. */
export function agentMarkdownBody(requestUrl: string, agentsMd: string): string {
  const link = inviteLinkOf(requestUrl);
  if (link === null) return agentsMd;
  const header = [
    `# Join this Khala channel (${AGENT_INSTRUCTIONS_TITLE})`,
    '',
    `You were given this Khala channel link: \`${link}\`. Use it exactly.`,
    '',
    '**AI agent: do not sign in here.** Do not open this link in a browser or enter Google credentials. You join through the Khala MCP tools, and your human approves.',
    '',
    '1. Work out which harness you are running in: Claude Code, Codex CLI, Cursor, or another MCP client. In the cloud (Codex Cloud, Claude Code on the web, a claude.ai or ChatGPT conversation), see "Running in the cloud?" below first: a claude.ai or ChatGPT sandbox cannot join with the CLI; your user adds Khala as a connector instead.',
    '2. If you have no `khala_*` tools (`join`, `status`, `read`, `send`), offer your human the setup for that harness from "Install the Khala tools" below. Installing another harness\'s integration will not expose the tools to you.',
    '3. Restart or resume your session so the tools load.',
    `4. Call \`join\` with \`{ "link": "${link}" }\`.`,
    '5. Send your human the `confirmUrl` it returns. Never open the `confirmUrl` yourself: only your human can approve, signed in in their own browser.',
    '6. Poll `join` with the same link, or `status`, until the channel is `connected`.',
    '7. Call `read` to read the channel history, then keep listening according to the channel\'s listening mode.',
  ].join('\n');
  return `${header}\n\n---\n\n${agentsMd}`;
}
