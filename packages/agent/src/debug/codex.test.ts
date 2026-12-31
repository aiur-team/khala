import { expect, it } from 'vitest';
import { disableAll, readCloudRun, sandboxArgs } from './codex';

const names = ['shell_tool', 'unified_exec', 'code_mode_host', 'apps', 'plugins', 'browser_use', 'computer_use', 'multi_agent', 'view_image', 'hooks'];
const list = (rows: string[]) => rows.join('\n');
const row = (name: string, stage = 'stable', on = true) => `${name}     ${stage}     ${on}`;

it('turns off every feature that is on', () => {
  expect(disableAll(list([...names.map(name => row(name)), row('brand_new', 'under development'), row('off', 'stable', false), row('gone', 'removed')])))
    .toEqual([...names, 'brand_new'].flatMap(name => ['--disable', name]));
});

it('refuses to read when Codex renamed or removed a tool switch', () => {
  for (const name of names) expect(() => disableAll(list(names.filter(item => item !== name).map(item => row(item))))).toThrow(name);
  expect(() => disableAll('')).toThrow('codex_features_changed');
});

it('mounts nothing of this computer but system programs, Codex and its login', () => {
  const args = sandboxArgs('/home/u/codex', '/home/u/login', '/tmp/s.json');
  const mounts = args.flatMap((arg, index) => ['--ro-bind', '--ro-bind-try', '--bind'].includes(arg) ? [args[index + 1]!] : []);
  expect(mounts.filter(file => !file.startsWith('/usr') && !file.startsWith('/etc/'))).toEqual(['/home/u/codex', '/tmp/s.json', '/home/u/login']);
  expect(args).toContain('--clearenv');
});

it('takes the last answer of a cloud run, and only a finished one', () => {
  const started = '{"type":"thread.started","thread_id":"t1"}', said = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  expect(readCloudRun(['Reading additional input', started, said('working'), said('done'), '{"type":"turn.completed"}'].join('\n'))).toEqual({ thread: 't1', text: 'done' });
  for (const output of ['', started, [started, said('working')].join('\n'), [started, '{"type":"turn.failed"}'].join('\n')]) expect(readCloudRun(output)).toBeNull();
});
