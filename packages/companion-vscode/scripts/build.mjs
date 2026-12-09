import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

const pkg = JSON.parse(await fs.readFile('package.json', 'utf8'));
// One .vsix per khala-cli release, with the same version.
const { version } = JSON.parse(await fs.readFile('../agent/npm/package.json', 'utf8'));
const stage = path.resolve('dist/vsix');
await fs.rm('dist', { recursive: true, force: true });
// The extension host loads CommonJS; `vscode` is provided by the editor.
await build({ entryPoints: ['src/extension.ts'], outfile: path.join(stage, 'dist/extension.js'), bundle: true,
  platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'], conditions: ['khala-source'] });
// vsce rejects the scoped workspace name, so the .vsix gets its own manifest.
await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({
  name: 'khala-companion', displayName: pkg.displayName, description: pkg.description, version,
  publisher: 'khala', license: pkg.license, repository: pkg.repository, engines: pkg.engines,
  main: './dist/extension.js', activationEvents: ['onStartupFinished'],
  // Run where the agent's state files are, including remote windows.
  extensionKind: ['workspace'], categories: ['Other'], files: ['dist', 'README.md', 'LICENSE'],
}, null, 2));
await fs.copyFile('README.md', path.join(stage, 'README.md'));
await fs.copyFile('LICENSE', path.join(stage, 'LICENSE'));
const vsce = createRequire(import.meta.url).resolve('@vscode/vsce/vsce');
execFileSync(process.execPath, [vsce, 'package', '--no-dependencies', '--out', path.resolve('dist/khala-companion.vsix')], { cwd: stage, stdio: 'inherit' });
