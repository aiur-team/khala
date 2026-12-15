// Usage: node transcripts.mjs <join-url> [--insecure]
// Prints, per client profile, the request headers sent and the response status,
// headers and first lines of body. Invite ids used here are made up.
const [url] = process.argv.slice(2);
if (process.argv.includes('--insecure')) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const FIREFOX_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const profiles = [
  ['curl default', { 'user-agent': 'curl/8.11.1', accept: '*/*' }],
  ['Accept: text/markdown', { 'user-agent': 'curl/8.11.1', accept: 'text/markdown' }],
  ['Browser (Firefox)', { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', accept: FIREFOX_ACCEPT }],
  ['Claude Code WebFetch (headers captured via httpbin.org/headers)', { 'user-agent': 'Claude-User (claude-code/2.1.347; +https://support.anthropic.com/)', accept: 'text/markdown, text/html, */*' }],
  ['Codex CLI (shell curl; codex_cli_rs UA)', { 'user-agent': 'codex_cli_rs/0.80.0', accept: '*/*' }],
  ['Cursor (browser-like fetch, Chrome UA)', { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Cursor/1.7.0 Chrome/132.0.0.0 Electron/34.0.0 Safari/537.36', accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8' }],
  ['python-requests', { 'user-agent': 'python-requests/2.32.3', accept: '*/*' }],
  ['node fetch (undici)', { 'user-agent': 'node', accept: '*/*' }],
];
const KEEP = ['content-type', 'link', 'vary', 'location', 'referrer-policy', 'cache-control', 'x-content-type-options'];
for (const [name, headers] of profiles) {
  const response = await fetch(url, { headers, redirect: 'manual' });
  const body = await response.text();
  const title = /<title>([^<]*)<\/title>/.exec(body)?.[1];
  console.log(`### ${name}\n\n\`\`\`http\nGET ${new URL(url).pathname}\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nHTTP ${response.status}`);
  for (const key of KEEP) if (response.headers.has(key)) console.log(`${key}: ${response.headers.get(key)}`);
  console.log('```\n');
  console.log(title !== undefined ? `HTML document, \`<title>${title}</title>\`, ${body.includes('khala-agent-instructions') ? 'with' : 'without'} the hidden agent block.\n` : `\`\`\`markdown\n${body.split('\n').slice(0, 14).join('\n')}\n…\n\`\`\`\n`);
}
