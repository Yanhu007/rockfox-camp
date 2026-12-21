import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { SERVICE_LABEL } from '../clients.mjs';
import { runPowerShell } from '../windows.mjs';
import { classifyAgent, classifyTask, startupAdapter } from '../packages/bootstrap/startup.mjs';
import { servicePath } from '../packages/bootstrap/dependencies.mjs';

test('GUI service paths keep an explicit CLI first and include system installation locations', () => {
  assert.equal(servicePath({ Path: 'C:\\Tools', ProgramFiles: 'C:\\Programs' }, 'win32'),
    'C:\\Tools;C:\\Programs\\GitHub CLI');
  assert.equal(servicePath({ PATH: '/opt/homebrew/bin:/usr/bin' }, 'darwin'),
    '/opt/homebrew/bin:/usr/bin:/usr/local/bin');
});

test('only the current user’s known Windows startup actions can be migrated', () => {
  const options = { directory: 'C:\\Camp Data', root: 'C:\\Apps\\CampServer', systemRoot: 'C:\\Windows' };
  const task = { owned: true, enabled: false, xml: '<fixture/>', busy: false, executable: 'C:\\Tools\\node.exe',
    args: '"C:\\Camp Data\\app\\node_modules\\rockfox-camp\\cli.mjs" serve --port 23456' };
  assert.equal(classifyTask(task, options).port, 23456);
  for (const change of [{ owned: false }, { executable: 'unknown.exe' },
    { args: task.args.replace('Camp Data', 'Unrelated') }, { args: `${task.args} --extra` }]) {
    assert.equal(classifyTask({ ...task, ...change }, options).kind, 'unverified');
  }
  const executable = 'C:\\Windows\\System32\\wscript.exe';
  const hidden = { ...task, executable, args: '//B //NoLogo "C:\\Camp Data\\start-gateway-hidden.vbs"' };
  assert.equal(classifyTask(hidden, options).supervisor, true);
  const managed = { ...task, executable, args: '//B //NoLogo "C:\\Apps\\CampServer\\current\\start-gateway-hidden.vbs" --managed' };
  assert.equal(classifyTask(managed, options).kind, 'managed');
  assert.equal(classifyTask(managed, { ...options, root: 'C:\\Other' }).kind, 'unverified');
});

test('LaunchAgent recognition binds the label, current state, port and fixed launcher', () => {
  const options = { directory: '/private/test/camp', root: '/private/test/server' };
  const agent = { Label: SERVICE_LABEL, RunAtLoad: true, KeepAlive: true,
    EnvironmentVariables: { COPILOT_PROXY_HOME: options.directory },
    ProgramArguments: ['/tools/node', '/private/test/camp/app/node_modules/rockfox-camp/cli.mjs', 'serve', '--port', '24001'] };
  assert.equal(classifyAgent(agent, options).port, 24001);
  for (const change of [{ Label: 'other' }, { UserName: 'other' }, { Program: '/other' },
    { EnvironmentVariables: { COPILOT_PROXY_HOME: '/other' } }, { ProgramArguments: [...agent.ProgramArguments, '--extra'] },
    { ProgramArguments: ['/tools/node', '/other/cli.mjs', 'serve', '--port', '24001'] }]) {
    assert.equal(classifyAgent({ ...agent, ...change }, options).kind, 'unverified');
  }
  const current = { ...agent, ProgramArguments: ['/private/test/server/current/node',
    '/private/test/server/current/packages/bootstrap/launcher.mjs'] };
  assert.equal(classifyAgent(current, options).kind, 'managed');
});

test('macOS startup writes a private plist in the injected home and rejects stale changes',
  { skip: process.platform !== 'darwin' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'camp-plist-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const directory = join(home, 'Data & state');
    const adapter = startupAdapter(join(home, 'Server'), { directory, home, env: {} });
    const missing = await adapter.read();
    assert.equal(missing.kind, 'none');
    await adapter.write(missing, 'enable');
    const current = await adapter.read();
    assert.equal(current.kind, 'managed');
    await assert.rejects(adapter.write(missing, 'enable'), { code: 'STARTUP_CHANGED' });
    await adapter.write(current, 'disable');
    assert.equal((await adapter.read()).kind, 'none');
  });

test('Windows task adapter replaces only the action and detects changes without accessing Task Scheduler',
  { skip: process.platform !== 'win32' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'camp-scheduler-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'action.json');
    const before = { Execute: win32.join(process.env.SystemRoot, 'System32', 'wscript.exe'),
      Arguments: `//B //NoLogo "${join(directory, 'start-gateway-hidden.vbs')}"`, WorkingDirectory: directory };
    await writeFile(file, JSON.stringify(before));
    await writeFile(join(directory, 'start-gateway.ps1'), '$env:COPILOT_PROXY_HOME = $PSScriptRoot\n# serve --port 20890\n');
    const taskRunner = (script, { vars }) => runPowerShell(`
      function Export-ScheduledTask { [IO.File]::ReadAllText($env:FIXTURE_ACTION) }
      function Get-ScheduledTask {
        [pscustomobject]@{
          TaskName=$env:CAMP_TASK; State='Ready'; Settings=@{Enabled=$true}
          Principal=@{ LogonType='Interactive'; RunLevel='Limited'; UserId=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
          Actions=@((Export-ScheduledTask | ConvertFrom-Json))
          Triggers=@(@{Enabled=$true; CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}})
        }
      }
      function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory)
        @{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory} }
      function Set-ScheduledTask { param($TaskPath, $TaskName, $Action)
        [IO.File]::WriteAllText($env:FIXTURE_ACTION, ($Action | ConvertTo-Json -Compress)) }
      function Register-ScheduledTask { throw 'Unexpected registration' }
      function Enable-ScheduledTask { throw 'Unexpected toggle' }
      function Disable-ScheduledTask { throw 'Unexpected toggle' }
      ${script}
    `, { vars: { ...vars, FIXTURE_ACTION: file } });
    const root = join(directory, 'versions');
    await mkdir(join(root, 'current'), { recursive: true });
    await copyFile('start-gateway-hidden.vbs', join(root, 'current', 'start-gateway-hidden.vbs'));
    const adapter = startupAdapter(root, { directory, taskRunner });
    const old = await adapter.read();
    assert.equal(old.port, 20890);
    await adapter.write(old, 'migrate');
    const managed = await adapter.read();
    assert.equal(managed.kind, 'managed');
    await assert.rejects(adapter.write(old, 'migrate'), { code: 'STARTUP_CHANGED' });
    await adapter.write(managed, 'restore', old);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), before);
  });

test('Windows login shim invokes the adjacent managed launcher with no external arguments',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'camp login-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const folder = join(root, 'packages', 'bootstrap');
    await mkdir(folder, { recursive: true });
    await copyFile(process.execPath, join(root, 'node.exe'));
    await copyFile('start-gateway-hidden.vbs', join(root, 'start-gateway-hidden.vbs'));
    await writeFile(join(root, 'camp-runtime.json'), '{}');
    await writeFile(join(folder, 'launcher.mjs'), `
      import { writeFile } from 'node:fs/promises';
      await writeFile(new URL('started.json', import.meta.url), JSON.stringify(process.argv.slice(2)));
    `);
    execFileSync(join(process.env.SystemRoot, 'System32', 'cscript.exe'),
      ['//NoLogo', join(root, 'start-gateway-hidden.vbs'), '--managed'],
      { cwd: root, windowsHide: true, timeout: 15_000, env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root } });
    assert.deepEqual(JSON.parse(await readFile(join(folder, 'started.json'), 'utf8')), []);
  });
