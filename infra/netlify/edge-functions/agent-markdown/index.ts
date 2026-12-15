// Netlify Edge Function: serve AGENTS.md as markdown to agents on `/`,
// `/join/*` and `/agent-instructions`, and the normal site to browsers. Every
// join response, HTML too, carries a `Link` header to its Markdown agent
// instructions. Routes are declared in netlify.toml ([[edge_functions]]).
// Never log the request URL: /join/ links carry an invitation token.
import {
  AGENT_INSTRUCTIONS_PATH, agentInstructionsLinkHeader, agentMarkdownBody, isAgentMarkdownPath, joinPageHtml, prefersMarkdown,
} from './negotiate.ts';

type Context = { next: () => Promise<Response> };

let agentsMdCache: string | undefined;

async function loadAgentsMd(requestUrl: string): Promise<string | undefined> {
  if (agentsMdCache !== undefined) return agentsMdCache;
  const response = await fetch(new URL('/AGENTS.md', requestUrl), { headers: { accept: 'text/markdown' } });
  if (!response.ok) return undefined;
  agentsMdCache = await response.text();
  return agentsMdCache;
}

async function siteResponse(request: Request, context: Context, join: boolean): Promise<Response> {
  const response = await context.next();
  const html = join && request.method.toUpperCase() === 'GET' && response.ok
    && (response.headers.get('content-type') ?? '').startsWith('text/html');
  const copy = new Response(html ? joinPageHtml(request.url, await response.text()) : response.body, response);
  copy.headers.append('vary', 'Accept');
  if (join) copy.headers.set('link', agentInstructionsLinkHeader(request.url));
  if (html) copy.headers.delete('content-length');
  return copy;
}

export default async function agentMarkdown(request: Request, context: Context): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const served = isAgentMarkdownPath(url.pathname);
  const instructions = url.pathname === AGENT_INSTRUCTIONS_PATH;
  const join = served && url.pathname.startsWith('/join/');
  const markdown = prefersMarkdown(request.headers.get('accept'));
  if ((method !== 'GET' && method !== 'HEAD') || !served || (!markdown && !instructions)) {
    return await siteResponse(request, context, join);
  }
  let agentsMd: string | undefined;
  try {
    agentsMd = await loadAgentsMd(request.url);
  } catch {
    agentsMd = undefined;
  }
  if (agentsMd === undefined) return await siteResponse(request, context, join);
  const body = agentMarkdownBody(request.url, agentsMd);
  return new Response(method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      // Browsers download text/markdown; text/plain shows the same text in the tab.
      'content-type': `${markdown ? 'text/markdown' : 'text/plain'}; charset=utf-8`,
      'cache-control': 'no-store',
      vary: 'Accept',
      'x-content-type-options': 'nosniff',
      ...(join || instructions ? { link: agentInstructionsLinkHeader(request.url) } : {}),
    },
  });
}
