import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { desktopEnvironment, desktopHome } from './desktop-environment.mjs';

if (process.platform !== 'win32') throw new Error('Run on Windows after npm run bundle:desktop');
const folder = resolve('apps', 'desktop', 'target', 'release', 'nsis', process.arch);
const source = (await readFile(join(folder, 'installer.nsi'), 'utf8')).replaceAll('\r\n', '\n');
const reinstall = (await readFile(join(folder, 'pages', 'reinstall.nsh'), 'utf8')).replaceAll('\r\n', '\n');
const compiler = join(process.env.NSIS_PATH || join(process.env.LOCALAPPDATA, 'tauri', 'NSIS-3.13'), 'makensis.exe');
const plugins = source.match(/^!addplugindir "([^"]+)"/m)?.[1];
assert(plugins && source.includes('!define UNINSTALLERSIGNCOMMAND ""'), 'Expected an unsigned Tauri build');
assert(source.includes(`!include "${resolve('apps', 'desktop', 'installer.nsh')}"`));

// Keep Tauri's page order, flag parsing and launch callbacks, not its registry, shortcut or file operations.
function block(begin, end, script = source) {
  const start = script.indexOf(begin);
  const stop = script.indexOf(end, start + begin.length);
  assert(start >= 0 && stop > start, `Review the Tauri installer template at ${begin}`);
  return script.slice(start, stop);
}

const home = await desktopHome('camp-setup-');
const env = { ...desktopEnvironment(home), TEMP: home, TMP: home };
function compile(script) {
  execFileSync(compiler, ['/V1', '/INPUTCHARSET', 'UTF8', '/X!pragma warning error 6000', '-'],
    { input: script, cwd: home, windowsHide: true, timeout: 30_000 });
}

try {
  compile(String.raw`
    Unicode true
    RequestExecutionLevel user
    SilentInstall silent
    OutFile "probe.exe"
    Section
      FileOpen $0 "$EXEDIR\launch.txt" a
      FileSeek $0 0 END
      FileWrite $0 "$CMDLINE$\n"
      FileClose $0
    SectionEnd`);

  // Supply the detected version instead of probing the host. An uninstall attempt must fail the test.
  const maintenance = String.raw`
    ${block('Var ReinstallPageCheck', 'Function FindWixInstall', reinstall)}
    Function PageReinstall
      StrCmp $VersionCompareResult "" 0 +2
      Abort
      ${block('; Skip showing the page if passive', '  reinst_uninstall:', reinstall)}
      reinst_uninstall:
        SetErrorLevel 3
        Quit
      reinst_done:
    FunctionEnd`;
  const pages = block('; Installer pages,', '; Uninstaller Pages')
    .replace('!include "pages\\reinstall.nsh"', () => maintenance);
  compile(String.raw`
    Unicode true
    RequestExecutionLevel user
    Name "Camp setup probe"
    OutFile "setup.exe"
    !addplugindir "${plugins}"
    !include MUI2.nsh
    !include FileFunc.nsh
    !include "${resolve('apps', 'desktop', 'installer.nsh')}"
    !define MAINBINARYNAME "probe"
    !define LICENSE ""
    !define INSTALLMODE "currentUser"
    !define STARTMENUFOLDER ""
    ${block('Var InstallerArgs', '; Macros and variables only')}
    ${pages}
    !insertmacro MUI_LANGUAGE "English"
    !insertmacro MUI_LANGUAGE "SimpChinese"
    LangString createDesktop 1033 "Desktop"
    LangString createDesktop 2052 "Desktop"
    Function CreateOrUpdateDesktopShortcut
      SetErrorLevel 3
      Quit
    FunctionEnd
    ${block('Function .onInit', '  !if "${DISPLAYLANGUAGESELECTOR}"')}
      StrCpy $INSTDIR "$EXEDIR\app"
      ReadEnvStr $VersionCompareResult "CAMP_TEST_COMPARE"
    FunctionEnd
    ${block('\nSection Install\n', '  !insertmacro CheckIfAppIsRunning')}
      System::Call 'user32::IsWindowVisible(p $mui.Button.Next) i.r1'
      System::Call 'user32::IsWindowVisible(p $mui.Button.Back) i.r2'
      System::Call 'user32::IsWindowVisible(p $mui.Button.Cancel) i.r3'
      System::Call 'user32::IsWindowVisible(p $mui.InstFilesPage.ShowLogButton) i.r4'
      System::Call 'user32::IsWindowVisible(p $mui.InstFilesPage.ProgressBar) i.r5'
      FileOpen $0 "$EXEDIR\progress.txt" w
      FileWrite $0 "next=$1 back=$2 cancel=$3 details=$4 progress=$5 update=$UpdateMode"
      FileClose $0
      File "probe.exe"
    ${block('  !ifmacrodef NSIS_HOOK_POSTINSTALL', 'Function un.onInit')}
    ${block('Function Skip\n', 'Function un.SkipIfPassive')}`);

  const launch = join(home, 'app', 'launch.txt');
  const progress = join(home, 'progress.txt');
  const setup = (args, compare) => execFileSync(join(home, 'setup.exe'), args,
    { cwd: home, env: { ...env, CAMP_TEST_COMPARE: compare }, timeout: 20_000 });
  async function attempts() {
    try { return (await readFile(launch, 'utf8')).trim().split(/\r?\n/); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  for (const [name, args, compare, opens] of [
    ['fresh', [], '', 1], ['reinstall', [], '0', 1], ['upgrade', [], '1', 1],
    ['explicit restart', ['/R'], '0', 1],
    ['updater', ['/P', '/UPDATE', '/R', '/ARGS', '--menu-only'], '1', 1],
    ['passive', ['/P'], '0', 0], ['silent', ['/S', '/NS'], '', 0], ['silent restart', ['/S', '/R'], '', 1],
  ]) {
    await rm(launch, { force: true });
    await rm(progress, { force: true });
    setup(args, compare);
    const state = await readFile(progress, 'utf8');
    const silent = args.includes('/S');
    const inPlace = !silent && name !== 'fresh';
    assert.equal(state, `next=0 back=0 cancel=0 details=0 progress=${silent ? 0 : 1} update=${inPlace ? '1' : ''}`, name);
    const deadline = Date.now() + 8000;
    while (opens && !(await attempts()).length && Date.now() < deadline) await delay(100);
    await delay(500);
    const lines = await attempts();
    assert.equal(lines.length, opens, name);
    if (name === 'updater') assert.match(lines[0], /--menu-only/);
  }
  await rm(launch);
  await rm(progress);
  assert.throws(() => setup(['/S', '/R'], '-1'), { status: 2 });
  assert.deepEqual(await attempts(), []);
  await assert.rejects(readFile(progress), { code: 'ENOENT' });
  console.log(`Windows ${process.arch}: unattended setup, in-place reinstall, updater restart and silent deployment passed.`);
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
