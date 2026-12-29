import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256, verifyPayload } from '../../packages/bootstrap/payload.mjs';
import { nativeTarget, recordArtifact, verifyNativeModules } from '../release.mjs';
import { checkTag } from './github.mjs';
import { installer, owner, releaseRun, repository, required, tag, version, windows } from './identity.mjs';
import { windowsApproval, windowsSigningAccount } from './infisical.mjs';
import { prepareBundle, verifySigningInput, windowsSigner } from './windows.mjs';

const execute = promisify(execFile);
const worker = join(import.meta.dirname, 'windows-signer', 'target', 'release', 'camp-windows-signer.exe');
const signedOutput = resolve('dist', 'signed');

export async function reserveSigningOutput(output = signedOutput) {
  // Only the private input directory is downloaded on this runner. Never reuse an earlier batch's output.
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output);
}

// Never pass the Actions token, OIDC endpoint, or an ambient signing credential to a subprocess.
export function toolEnvironment(env = process.env) {
  const keys = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES(?:\(X86\))?|PROGRAMDATA|PROGRAMW6432|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|RUSTUP_HOME|CARGO_HOME|CAMP_WINDOWS_CERT_SHA256)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => keys.test(key)));
}

function signingRun() {
  const run = releaseRun();
  const attempt = required('GITHUB_RUN_ATTEMPT');
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.env.GITHUB_ACTIONS !== 'true'
    || process.env.CAMP_SIGN_HOST !== 'github-hosted' || process.env.GITHUB_TRIGGERING_ACTOR !== owner
    || required('GITHUB_WORKFLOW_REF') !== `${repository}/.github/workflows/release.yml@refs/tags/${tag}`
    || !/^[1-9]\d*$/.test(attempt)) throw new Error('Expected the protected Windows signing job');
  return { ...run, attempt };
}

export function verifyProvenance(proofs, run, digest) {
  const statement = proofs?.[0]?.verificationResult?.statement;
  const url = `https://github.com/${repository}/actions/runs/${run.runId}/attempts/`;
  const invocation = statement?.predicate?.runDetails?.metadata?.invocationId;
  const attempt = invocation?.startsWith(url) && invocation.slice(url.length);
  if (proofs?.length !== 1 || statement?.predicateType !== 'https://slsa.dev/provenance/v1'
    || statement.subject?.length !== 1 || statement.subject[0].name !== 'request.json'
    || statement.subject[0].digest?.sha256 !== digest || !/^[1-9]\d*$/.test(attempt)
    || Number(attempt) > Number(run.attempt)) throw new Error('Windows input provenance does not match this release run');
}

export function approvalName(run, digests) {
  const batch = createHash('sha256').update(JSON.stringify([repository, tag, run.revision, run.runId,
    run.attempt, ...digests])).digest('hex').slice(0, 16).toUpperCase();
  return `CAMP_SIGN_${version.replaceAll('.', '_')}_${run.runId}_${run.attempt}_${batch}`;
}

async function verifiedBatch() {
  const run = signingRun();
  const root = resolve(required('RUNNER_TEMP'), 'camp-signing');
  const env = toolEnvironment();
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path');
  if (!pathKey) throw new Error('Missing Windows tool path');
  env[pathKey] += `;${join(process.env.ProgramFiles, 'Git', 'usr', 'bin')}`;
  const pin = required('CAMP_WINDOWS_CERT_SHA256');
  await execute('pwsh', ['-NoProfile', '-NonInteractive', '-File', windowsSigner, '-CheckTools'], { env });
  await execute(process.execPath, [fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js')), '--version'],
    { env, timeout: 30_000 });
  const digests = [pin, await sha256(worker)];
  for (const target of windows) {
    const folder = join(root, `sign-${target}`);
    const file = join(folder, 'request.json');
    const raw = execFileSync('env', ['-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', 'gh', 'attestation', 'verify',
      file, '--bundle', `${file}l`, '--repo', repository, '--signer-workflow', `${repository}/.github/workflows/release.yml`,
      '--source-digest', run.revision, '--source-ref', `refs/tags/${tag}`, '--deny-self-hosted-runners', '--format', 'json'],
      { env: { ...env, MSYS: 'noglob', GH_PROMPT_DISABLED: '1' }, encoding: 'utf8', timeout: 60_000 });
    const digest = await sha256(file);
    verifyProvenance(JSON.parse(raw), run, digest);
    await verifySigningInput(folder, target, run);
    digests.push(digest);
  }
  return { root, run, digests, name: approvalName(run, digests) };
}

export async function requestSigning(core) {
  const { name, run, digests } = await verifiedBatch();
  if ((await checkTag(run.revision))?.tag_name === tag) throw new Error('Cannot re-sign a published release');
  await reserveSigningOutput();
  await windowsSigningAccount(core);
  const url = `https://github.com/${repository}/actions/runs/${run.runId}/attempts/${run.attempt}`;
  const comment = `Rockfox Camp ${tag} | ${run.revision} | ${url}\nWindows x64 + ARM64: app, uninstaller and setup. `
    + `Requests: ${digests.slice(2).join(', ')}. Save a fresh SimplySign code once, or DENY to cancel.`;
  const id = await windowsApproval(core, name).create(comment);
  core.setOutput('request', name);
  core.setOutput('record', id);
  core.notice(`Windows signing is ready: Infisical > rockfox-camp-windows-approval > prod > ${name}`);
  await core.summary.addHeading(`Windows signing · ${tag}`).addLink('Open Infisical', `https://${process.env.INFISICAL_REGION || 'us'}.infisical.com`).addRaw(
    ` → rockfox-camp-windows-approval → prod → ${name}. Check the run and both inputs. `
    + 'Authorize in Infisical only. Never post a code to GitHub.').write();
}

async function verifySignature(file) {
  await execute('pwsh', ['-NoProfile', '-NonInteractive', '-File', windowsSigner, '-Verify', file],
    { env: toolEnvironment(), timeout: 60_000 });
}

async function withSigner(root, account, code, operation) {
  const child = spawn(worker, [], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, CAMP_SIGN_ROOT: root,
      CAMP_WINDOWS_CERT_SHA256: required('CAMP_WINDOWS_CERT_SHA256') },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = new Promise(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', status => resolve(status === 0));
  });
  child.stdin.on('error', () => child.kill());
  async function send(value, expected) {
    const timer = setTimeout(() => child.kill(), 180_000);
    try {
      child.stdin.write(`${value}\n`);
      const reply = (await lines.next()).value;
      if (reply !== expected) throw new Error(reply?.startsWith('error: ') ? reply : 'Windows signer stopped unexpectedly');
    } finally { clearTimeout(timer); }
  }
  try {
    await send(`${account}\n${code}`, 'ready');
    const directory = await realpath(root);
    await operation(async file => {
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || !(await realpath(file)).startsWith(directory + sep)) {
        throw new Error('Unexpected Windows signing input path');
      }
      await send(file, 'signed');
      await verifySignature(file);
    });
    child.stdin.end();
    if (!await exit) throw new Error('Windows signing batch incomplete');
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
}

// NSIS produces the temporary uninstaller during packaging, before the final installer exists.
export async function signBundle(root, setup, sign, bundle) {
  const pipe = `camp-sign-${randomUUID().replaceAll('-', '')}`;
  let count = 0;
  let pending = false;
  let failure;
  const server = createServer(socket => {
    const fail = error => { failure ??= error; socket.destroy(); };
    socket.on('error', fail);
    socket.setTimeout(180_000, () => fail(new Error('Signing callback timed out')));
    const lines = createInterface({ input: socket });
    lines.on('error', fail);
    lines.once('line', async name => {
      try {
        if (failure || pending || count >= 2 || (count === 0 ? !/^nst[0-9a-f]+\.tmp$/i.test(name) : name !== basename(setup))) {
          throw new Error('Unexpected NSIS signing order or target');
        }
        pending = true;
        await sign(count === 0 ? join(root, name) : setup);
        count++;
        pending = false;
        socket.end('verified\n');
      } catch (error) { fail(error); }
    });
  });
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\${pipe}` : join(root, pipe);
  server.listen(endpoint);
  await once(server, 'listening');
  try {
    await bundle(pipe, endpoint);
    if (failure) throw failure;
    if (count !== 2 || pending) throw new Error('NSIS did not verify both uninstaller and installer');
  } finally {
    server.close();
  }
}

export async function stageInstaller(setup, file) {
  // RUNNER_TEMP and the checkout may be on different volumes.
  const digest = await sha256(setup);
  await copyFile(setup, file, constants.COPYFILE_EXCL);
  if (await sha256(file) !== digest) throw new Error('Windows installer changed during staging');
}

export async function recordSignedInstaller(file, { target, app, runtime, inventoryPath, revision }) {
  if (!windows.includes(target) || await nativeTarget(app) !== target
    || await nativeTarget(join(runtime, 'node.exe')) !== target
    || !(await nativeTarget(file)).startsWith('windows-')) {
    throw new Error(`Signed Windows artifact target mismatch: ${target}`);
  }
  await verifyNativeModules(runtime, target);
  const payload = await verifyPayload(runtime, version, revision);
  const record = await recordArtifact(file, target, payload);
  const report = JSON.parse(await readFile(inventoryPath, 'utf8'));
  if (report.format !== 1 || report.name !== record.name || report.version !== version
    || report.target !== target || report.host !== target || report.revision !== revision
    || report.payloadSha256 !== record.payloadSha256) {
    throw new Error(`Signed Windows inventory mismatch: ${target}`);
  }
  const inventories = join(dirname(file), 'inventories');
  await mkdir(inventories, { recursive: true });
  await writeFile(join(inventories, `${record.name}.dependencies.json`),
    `${JSON.stringify({ ...report, artifactSha256: record.sha256 }, null, 2)}\n`);
  return record;
}

async function packageWindows(root, batch, sign, revision) {
  const tauri = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
  for (const part of batch) await sign(part.app);
  for (const { target, cwd, triple, out, app, runtime, inventoryPath } of batch) {
    const arch = target.slice('windows-'.length);
    const setup = join(out, 'bundle', 'nsis', `Rockfox Camp_${version}_${arch}-setup.exe`);
    await signBundle(root, setup, sign, pipe => execute(process.execPath,
      [tauri, 'bundle', '--ci', '--bundles', 'nsis', '--target', triple, '--no-binary-patching'], {
        cwd, timeout: 480_000, env: { ...toolEnvironment(), TEMP: root, TMP: root, CAMP_SIGN_ROOT: root,
          CAMP_SIGN_SETUP: setup, CAMP_SIGN_PIPE: pipe },
      }));
    const file = join(signedOutput, installer(target));
    await stageInstaller(setup, file);
    await verifySignature(file);
    await recordSignedInstaller(file, { target, app, runtime, inventoryPath, revision });
    console.log(`Verified signed ${target} installer, application and uninstaller.`);
  }
}

export async function signWindows(core) {
  const { root, run, name, digests } = await verifiedBatch();
  if (name !== required('CAMP_APPROVAL_REQUEST')) throw new Error('Windows signing request changed');
  const id = required('CAMP_APPROVAL_RECORD');
  const approval = windowsApproval(core, name);
  let account;
  let code;
  try {
    if (!(await lstat(signedOutput)).isDirectory() || (await readdir(signedOutput)).length) {
      throw new Error('Expected an empty Windows signing output directory');
    }
    account = await windowsSigningAccount(core);
    code = await approval.consume(id);
  } finally { await approval.remove(id, Boolean(code)); }
  if (await sha256(worker) !== digests[1]) throw new Error('Signing binary changed during approval');
  await withSigner(root, account, code, async sign => {
    const batch = [];
    for (const [index, target] of windows.entries()) {
      const folder = join(root, `sign-${target}`);
      if (await sha256(join(folder, 'request.json')) !== digests[index + 2]) throw new Error('Signing request changed');
      batch.push(await prepareBundle(folder, target, run));
    }
    await packageWindows(root, batch, sign, run.revision);
  });
}
