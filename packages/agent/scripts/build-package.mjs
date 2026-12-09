// Builds the publishable package in packages/agent/npm: the CLI bundled to plain ESM
// (with @khala/contracts inlined, no tsx) plus the local web app. npm/package.json is the
// single source of truth for the published name and version; run sync-release.mjs after
// changing either so the Claude plugin pins match.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';

const agent = fileURLToPath(new URL('..', import.meta.url));
const npmDir = `${agent}npm`;
const dist = `${npmDir}/dist`;
const manifest = JSON.parse(await fs.readFile(`${npmDir}/package.json`, 'utf8'));
const workspace = JSON.parse(await fs.readFile(`${agent}package.json`, 'utf8'));

// The published external dependencies must match the checkout. The Node IndexedDB shim
// and its JavaScript dependencies are bundled; only its SQLite native binding stays external.
// This excludes the shim package's unused canvas and static-server install dependencies.
for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
  if (workspace.dependencies?.[name] !== version) {
    throw new Error(`npm/package.json pins ${name}@${version} but packages/agent uses ${workspace.dependencies?.[name]}`);
  }
}

await fs.rm(dist, { recursive: true, force: true });
const external = Object.keys(manifest.dependencies ?? {}).flatMap(name => [name, `${name}/*`]);
const result = await build({
  absWorkingDir: agent,
  entryPoints: { khala: 'src/cli-bundle.ts' },
  outdir: dist,
  outExtension: { '.js': '.mjs' },
  // Chunks sit flat beside khala.mjs: lifecycle.ts and serve.ts resolve ./khala.mjs and ./web/.
  chunkNames: 'chunk-[hash]',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  conditions: ['khala-source'],
  external,
  define: { __KHALA_BUNDLE__: JSON.stringify({ name: manifest.name, version: manifest.version }) },
  banner: { js: "import { createRequire as __khalaCreateRequire } from 'node:module'; const require = __khalaCreateRequire(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'warning',
  metafile: true,
});
await fs.copyFile(`${agent}src/wake/terminal/iterm2_send.py`, `${dist}/iterm2_send.py`);
// These package-level dependencies are irrelevant to the Node shim and must never ship.
for (const input of Object.keys(result.metafile.inputs)) {
  if (/node_modules\/(?:canvas|@node-static\/node-static)\//.test(input)) {
    throw new Error(`unexpected bundled browser/server dependency ${input}`);
  }
}
// Preserve the license notices of third-party JavaScript now inlined into the package.
const bundledPackages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.includes('node_modules/')) continue;
  let directory = path.dirname(path.resolve(agent, input));
  while (directory !== path.dirname(directory)) {
    if (bundledPackages.has(directory)) break;
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
      bundledPackages.set(directory, pkg);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      directory = path.dirname(directory);
    }
  }
}
const notices = [];
for (const [directory, pkg] of [...bundledPackages].sort(([a], [b]) => a.localeCompare(b))) {
  for (const name of (await fs.readdir(directory)).sort()) {
    if (!/^(?:licen[sc]e|notice)(?:[-.]|$)/i.test(name)) continue;
    if (!(await fs.stat(path.join(directory, name))).isFile()) continue;
    notices.push(`${pkg.name}@${pkg.version} — ${name}\n\n${await fs.readFile(path.join(directory, name), 'utf8')}`);
  }
}
await fs.writeFile(`${dist}/THIRD_PARTY_NOTICES.txt`, notices.join('\n\n'));
const entry = `${dist}/khala.mjs`;
await fs.writeFile(entry, '#!/usr/bin/env node\n' + await fs.readFile(entry, 'utf8'));
await fs.chmod(entry, 0o755);

// Nothing outside the declared dependencies and node: built-ins may stay unbundled.
for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports) {
    if (!imported.external || imported.path.startsWith('node:') || imported.path.startsWith('./')) continue;
    if (!external.some(pattern => imported.path === pattern || (pattern.endsWith('/*') && imported.path.startsWith(pattern.slice(0, -1))))) {
      throw new Error(`unbundled import ${imported.path}`);
    }
  }
}

// The local web app that `khala local serve` hosts (src/local/serve.ts defaultWebDir).
const web = spawnSync('pnpm', ['--filter', '@khala/web', 'build:local'], { cwd: agent, stdio: 'inherit' });
if (web.status !== 0) throw new Error('pnpm --filter @khala/web build:local failed');
await fs.cp(fileURLToPath(new URL('../../../apps/web/dist-local', import.meta.url)), `${dist}/web`, { recursive: true });

// The companion editor extension ships inside the package for `khala install companion`.
const companion = spawnSync('pnpm', ['--filter', '@khala/companion-vscode', 'build'], { cwd: agent, stdio: 'inherit' });
if (companion.status !== 0) throw new Error('pnpm --filter @khala/companion-vscode build failed');
await fs.copyFile(fileURLToPath(new URL('../../companion-vscode/dist/khala-companion.vsix', import.meta.url)), `${dist}/khala-companion.vsix`);

console.log(`built ${manifest.name}@${manifest.version} into ${dist}`);
