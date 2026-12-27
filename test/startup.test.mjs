import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runPowerShell } from '../windows.mjs';
import { classifyAgent, classifyTask, launchAgentContent, SERVICE_LABEL, startupAdapter } from '../packages/bootstrap/startup.mjs';
import { servicePath } from '../packages/bootstrap/dependencies.mjs';
import { nativeConfirmation } from '../packages/server/system.mjs';

test('GUI service paths keep an explicit CLI first and include system installation locations', () => {
  assert.equal(servicePath({ Path: 'C:\\Tools', ProgramFiles: 'C:\\Programs' }, 'win32'),
    'C:\\Tools;C:\\Programs\\GitHub CLI');
  assert.equal(servicePath({ PATH: '/opt/homebrew/bin:/usr/bin' }, 'darwin'),
    '/opt/homebrew/bin:/usr/bin:/usr/local/bin');
});

test('only an affirmative native answer allows a browser startup request on either platform', async () => {
  for (const [platform, yes, no, timeout] of [['win32', '6', '7', '-1'], ['darwin', 'approved', 'cancelled', 'timeout']]) {
    const answer = result => nativeConfirmation(true, {
      platform, windows: async () => result, mac: async () => ({ stdout: `${result}\n` }),
    });
    assert.equal(await answer(yes), true);
    assert.equal(await answer(no), false);
    await assert.rejects(answer(timeout), { code: 'STARTUP_CONFIRMATION_TIMEOUT' });
    await assert.rejects(answer(''), { code: 'STARTUP_CONFIRMATION_FAILED' });
  }
});

test('Windows only recognizes the current user’s fixed Camp launcher for this state', () => {
  const options = { root: 'C:\\Rockfox\\Camp\\Server\\fixture', systemRoot: 'C:\\Windows' };
  const task = { owned: true, enabled: false, xml: '<fixture/>', busy: false,
    executable: 'C:\\Windows\\System32\\wscript.exe', cwd: `${options.root}\\current`,
    args: `//B //NoLogo "${options.root}\\current\\start-camp-server.vbs"` };
  assert.equal(classifyTask(task, options).kind, 'managed');
  assert.equal(classifyTask(task, { ...options, root: 'C:\\Other' }).kind, 'unverified');
  for (const change of [{ owned: false }, { executable: 'unknown.exe' }, { cwd: 'C:\\Other' },
    { args: task.args.replace('fixture', 'Unrelated') }, { args: `${task.args} --extra` },
    { executable: 'C:\\Tools\\node.exe', args: '"C:\\Apps\\node_modules\\rockfox-camp\\cli.mjs" serve --port 23456' }]) {
    assert.equal(classifyTask({ ...task, ...change }, options).kind, 'unverified');
  }
});

test('only the update handoff recognizes the exact pre-0.1.4 managed login entries', async () => {
  const root = 'C:\\Rockfox\\CampServer\\fixture';
  const options = { root, systemRoot: 'C:\\Windows', legacy: true };
  const task = { owned: true, enabled: true, xml: '<fixture/>', busy: true,
    executable: 'C:\\Windows\\System32\\wscript.exe', cwd: `${root}\\current`,
    args: `//B //NoLogo "${root}\\current\\start-gateway-hidden.vbs" --managed` };
  assert.equal(classifyTask(task, { ...options, legacy: false }).kind, 'unverified');
  assert.equal(classifyTask(task, options).kind, 'managed');
  assert.equal(classifyTask({ ...task, args: task.args.replace(' --managed', '') }, options).kind, 'unverified');
  const adapter = startupAdapter(root, { platform: 'win32', legacy: true, env: {}, taskRunner: async (_, { vars }) => {
    assert.equal(vars.CAMP_TASK, 'Rockfox M365 LLM Gateway');
    if (!vars.CAMP_MODE) return JSON.stringify(task);
    assert.equal(vars.CAMP_MODE, 'disable');
    assert.equal(vars.CAMP_STAMP, classifyTask(task, options).stamp);
  } });
  const record = await adapter.read();
  await assert.rejects(adapter.write(record, 'enable'), { code: 'STARTUP_UNVERIFIED' });
  await adapter.write(record, 'disable');

  const mac = { root: '/private/test/CampServer/fixture', directory: '/private/test/old', legacy: true };
  const agent = { Label: 'com.kosmos.copilot-llm-proxy', RunAtLoad: true, KeepAlive: { SuccessfulExit: false },
    EnvironmentVariables: { COPILOT_PROXY_HOME: mac.directory, PATH: '/usr/bin:/bin' },
    StandardOutPath: `${mac.directory}/service.stdout.log`, StandardErrorPath: `${mac.directory}/service.stderr.log`,
    ProgramArguments: [`${mac.root}/current/node`, `${mac.root}/current/packages/bootstrap/launcher.mjs`] };
  assert.equal(classifyAgent(agent, { ...mac, legacy: false }).kind, 'unverified');
  assert.equal(classifyAgent(agent, mac).kind, 'managed');
  assert.equal(classifyAgent({ ...agent, KeepAlive: true }, mac).kind, 'unverified');
});

test('LaunchAgent binds the Camp label, private state and fixed launcher, restarting only on failure', () => {
  const options = { directory: '/private/test/Camp & data', root: '/private/test/server' };
  const agent = { Label: 'com.rockfox.camp.server', RunAtLoad: true, KeepAlive: { SuccessfulExit: false },
    EnvironmentVariables: { ROCKFOX_CAMP_HOME: options.directory, PATH: '/usr/bin:/bin' },
    StandardOutPath: `${options.directory}/service.stdout.log`, StandardErrorPath: `${options.directory}/service.stderr.log`,
    ProgramArguments: ['/private/test/server/current/node', '/private/test/server/current/packages/bootstrap/launcher.mjs'] };
  assert.equal(classifyAgent(agent, options).kind, 'managed');
  const plist = launchAgentContent(options.root, options.directory);
  assert(plist.includes('<key>Label</key><string>com.rockfox.camp.server</string>'));
  assert(plist.includes('<key>ROCKFOX_CAMP_HOME</key><string>/private/test/Camp &amp; data</string>'));
  assert(plist.includes('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'));
  for (const arg of agent.ProgramArguments) assert(plist.includes(`<string>${arg}</string>`));
  for (const change of [{ Label: 'other' }, { UserName: 'other' }, { Program: '/other' },
    { KeepAlive: true }, { RunAtLoad: false }, { Disabled: true },
    { EnvironmentVariables: { ...agent.EnvironmentVariables, ROCKFOX_CAMP_HOME: '/other' } },
    { ProgramArguments: [...agent.ProgramArguments, '--extra'] },
    { ProgramArguments: ['/tools/node', '/node_modules/rockfox-camp/cli.mjs', 'serve', '--port', '24001'] }]) {
    assert.equal(classifyAgent({ ...agent, ...change }, options).kind, 'unverified');
  }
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
    const file = join(home, 'Library', 'LaunchAgents', 'com.rockfox.camp.server.plist');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(adapter.write(missing, 'enable'), { code: 'STARTUP_CHANGED' });
    await adapter.write(current, 'disable');
    assert.equal((await adapter.read()).kind, 'none');
    await writeFile(file, launchAgentContent(join(home, 'Other'), directory), { mode: 0o600 });
    const other = await adapter.read();
    assert.equal(other.kind, 'unverified');
    await assert.rejects(adapter.write(other, 'disable'), { code: 'STARTUP_UNVERIFIED' });
  });

test('Windows task adapter registers, toggles and detects changes without accessing Task Scheduler',
  { skip: process.platform !== 'win32' }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'camp-scheduler-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, 'action.json');
    const taskRunner = (script, { vars }) => runPowerShell(`
      function Export-ScheduledTask { [IO.File]::ReadAllText($env:FIXTURE_ACTION) }
      function Get-ScheduledTask {
        if ([IO.File]::Exists($env:FIXTURE_ACTION)) { Export-ScheduledTask | ConvertFrom-Json }
      }
      function New-ScheduledTaskAction { param($Execute, $Argument, $WorkingDirectory)
        @{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory;CimClass=@{CimClassName='MSFT_TaskExecAction'}} }
      function New-ScheduledTaskTrigger { param([switch]$AtLogOn, $User)
        @{Enabled=$AtLogOn.IsPresent; UserId=$User; CimClass=@{CimClassName='MSFT_TaskLogonTrigger'}} }
      function New-ScheduledTaskPrincipal { param($UserId, $LogonType, $RunLevel)
        @{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel} }
      function New-ScheduledTaskSettingsSet { @{Enabled=$true} }
      function Save-Fixture($item) {
        [IO.File]::WriteAllText($env:FIXTURE_ACTION, ($item | ConvertTo-Json -Depth 6 -Compress))
      }
      function Register-ScheduledTask { param($TaskPath, $TaskName, $Action, $Trigger, $Principal, $Settings)
        if (Get-ScheduledTask) { throw 'Unexpected replacement' }
        Save-Fixture @{TaskName=$TaskName;Settings=$Settings;Actions=@($Action);Triggers=@($Trigger);Principal=$Principal}
      }
      function Enable-ScheduledTask { $item = Get-ScheduledTask; $item.Settings.Enabled=$true; Save-Fixture $item }
      function Disable-ScheduledTask { $item = Get-ScheduledTask; $item.Settings.Enabled=$false; Save-Fixture $item }
      ${script}
    `, { vars: { ...vars, FIXTURE_ACTION: file } });
    const root = join(directory, 'versions');
    await mkdir(join(root, 'current'), { recursive: true });
    await copyFile('start-camp-server.vbs', join(root, 'current', 'start-camp-server.vbs'));
    const adapter = startupAdapter(root, { directory, taskRunner });
    const missing = await adapter.read();
    assert.equal(missing.kind, 'none');
    await adapter.write(missing, 'enable');
    const managed = await adapter.read();
    assert.equal(managed.kind, 'managed');
    assert.equal(managed.enabled, true);
    const task = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(task.TaskName, 'Rockfox Camp Server');
    assert.equal(task.Actions[0].Execute, win32.join(process.env.SystemRoot, 'System32', 'wscript.exe'));
    assert.equal(task.Actions[0].Arguments, `//B //NoLogo "${join(root, 'current', 'start-camp-server.vbs')}"`);
    await adapter.write(managed, 'disable');
    const disabled = await adapter.read();
    assert.equal(disabled.enabled, false);
    await assert.rejects(adapter.write(managed, 'disable'), { code: 'STARTUP_CHANGED' });
    await adapter.write(disabled, 'enable');
    assert.equal((await adapter.read()).enabled, true);
    for (const change of [{ Actions: [...task.Actions, ...task.Actions] }, { Principal: { ...task.Principal, RunLevel: 'Highest' } },
      { Triggers: [{ ...task.Triggers[0], UserId: '' }] }, { Triggers: [{ ...task.Triggers[0], Enabled: false }] }]) {
      const foreign = JSON.stringify({ ...task, ...change });
      await writeFile(file, foreign);
      const unknown = await adapter.read();
      assert.equal(unknown.kind, 'unverified');
      await assert.rejects(adapter.write(unknown, 'disable'), { code: 'STARTUP_UNVERIFIED' });
      assert.equal(await readFile(file, 'utf8'), foreign);
    }
  });

async function loginFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'camp login-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const slot = join(root, 'versions', 'fixture');
  const folder = join(slot, 'packages', 'bootstrap');
  await mkdir(folder, { recursive: true });
  const windows = process.platform === 'win32';
  await copyFile(process.execPath, join(slot, windows ? 'node.exe' : 'node'));
  if (windows) {
    await copyFile('start-camp-server.vbs', join(slot, 'start-camp-server.vbs'));
    await writeFile(join(slot, 'camp-runtime.json'), '{}');
  }
  await writeFile(join(folder, 'launcher.mjs'), `
    import { writeFile } from 'node:fs/promises';
    if (process.platform === 'darwin' && process.env.ROCKFOX_CAMP_HOME !== ${JSON.stringify(root)}) {
      throw new Error('Unexpected state directory');
    }
    await writeFile(new URL('started.json', import.meta.url), JSON.stringify(process.argv.slice(2)));
  `);
  await symlink(slot, join(root, 'current'), windows ? 'junction' : 'dir');
  return { root, receipt: join(folder, 'started.json') };
}

test('opt-in macOS launchd loads and removes an isolated RunAtLoad agent', {
  skip: process.platform !== 'darwin' || process.env.CAMP_TEST_LOGIN_TASK !== '1',
}, async t => {
  const { root, receipt } = await loginFixture(t);
  const label = `${SERVICE_LABEL}.test.${randomUUID()}`;
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${label}`;
  const file = join(root, `${label}.plist`);
  const run = (command, ...args) => execFileSync(command, args,
    { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const launchctl = (...args) => run('/bin/launchctl', ...args);
  // Only the temporary copy gets a test label. Never load or unload the product label.
  await writeFile(file, launchAgentContent(root, root), { mode: 0o600 });
  run('/usr/bin/plutil', '-replace', 'Label', '-string', label, file);
  assert.equal(run('/usr/bin/plutil', '-extract', 'Label', 'raw', '-o', '-', file).trim(), label);
  assert.throws(() => launchctl('print', target), { status: 113 });
  launchctl('bootstrap', domain, file);
  try {
    for (let i = 0; i < 60; i++) {
      if (/^\s*last exit code = 0$/m.test(launchctl('print', target))) break;
      await delay(250);
    }
    const status = launchctl('print', target);
    assert(/^\s*last exit code = 0$/m.test(status), 'The login launcher did not exit successfully');
    assert(/^\s*runs = 1$/m.test(status), 'The login launcher did not run exactly once');
    assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), []);
  } finally {
    launchctl('bootout', target);
    assert.throws(() => launchctl('print', target), { status: 113 });
  }
});

test('Windows login shim invokes only the adjacent managed launcher with no external arguments',
  { skip: process.platform !== 'win32' }, async t => {
    const { root, receipt } = await loginFixture(t);
    const run = (...args) => execFileSync(join(process.env.SystemRoot, 'System32', 'cscript.exe'),
      ['//NoLogo', join(root, 'current', 'start-camp-server.vbs'), ...args],
      { cwd: root, windowsHide: true, timeout: 15_000, env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root } });
    assert.throws(() => run('other.exe'), { status: 1 });
    await assert.rejects(readFile(receipt), { code: 'ENOENT' });
    run();
    assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), []);
  });

test('opt-in Windows scheduler smoke test runs and removes one isolated login task', {
  skip: process.platform !== 'win32' || process.env.CAMP_TEST_LOGIN_TASK !== '1',
}, async t => {
  const { root, receipt } = await loginFixture(t);
  const name = `Rockfox Camp Server - test ${randomUUID()}`;
  const taskRunner = (script, { vars }) => runPowerShell(script, { vars: { ...vars, CAMP_TASK: name } });
  const adapter = startupAdapter(root, { directory: root, taskRunner });
  const missing = await adapter.read();
  assert.equal(missing.kind, 'none');
  try {
    await adapter.write(missing, 'enable');
    const current = await adapter.read();
    assert.equal(current.kind, 'managed');
    assert.equal(current.enabled, true);
    await adapter.write(current, 'disable');
    const disabled = await adapter.read();
    assert.equal(disabled.enabled, false);
    await adapter.write(disabled, 'enable');
    assert.equal((await adapter.read()).enabled, true);
    await taskRunner(String.raw`Start-ScheduledTask -TaskPath '\' -TaskName $env:CAMP_TASK`, {});
    for (let i = 0; i < 60; i++) {
      try { await stat(receipt); break; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      await delay(250);
    }
    for (let i = 0; i < 10 && (await adapter.read()).busy; i++) await delay(250);
    assert.equal((await adapter.read()).busy, false);
    assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), []);
  } finally {
    await taskRunner(String.raw`
      $task = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $env:CAMP_TASK
      if ($task) { Unregister-ScheduledTask -TaskPath '\' -TaskName $env:CAMP_TASK -Confirm:$false }
    `, {});
    assert.equal((await adapter.read()).kind, 'none');
  }
});
