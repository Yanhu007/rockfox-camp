import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ProxyError, writePrivate } from '../../state.mjs';
import { runPowerShell } from '../../windows.mjs';
import { stateId } from '../control-client/index.mjs';
import { CONTROL_VERSION, STATE_FORMAT } from '../contracts/operations.mjs';
import { CLI_PACKAGE, moveRuntime, sha256, verifyPayload } from './payload.mjs';
import manifest from '../../package.json' with { type: 'json' };

const windows = process.platform === 'win32';
const executable = windows ? 'node.exe' : 'node';
const source = resolve(import.meta.dirname, '..', '..');
export const packaged = manifest.name === CLI_PACKAGE && !manifest.private;

export async function runtimeRoot(directory, { home = homedir(), env = process.env } = {}) {
  const base = windows ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.local', 'share');
  if (!isAbsolute(base)) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  return join(base, 'Rockfox', 'CampServer', await stateId(directory));
}

async function privateRoot(root) {
  if (windows) {
    await mkdir(dirname(root), { recursive: true });
    const allowed = await runPowerShell(`
      $path = $env:CAMP_RUNTIME_ROOT
      $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
      if (![IO.Directory]::Exists($path)) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true, $false)
        $acl.SetOwner($sid)
        foreach ($principal in @($sid, $system)) {
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        }
        [void][IO.Directory]::CreateDirectory($path, $acl)
      }
      $current = Get-Acl -LiteralPath $path
      $rules = $current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      $current.AreAccessRulesProtected -and $current.GetOwner([Security.Principal.SecurityIdentifier]) -eq $sid -and
        @($rules | Where-Object { $_.IdentityReference.Value -notin @($sid.Value, $system.Value) }).Count -eq 0
    `, { vars: { CAMP_RUNTIME_ROOT: root } });
    if (allowed !== 'True') throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  } else {
    await mkdir(root, { recursive: true, mode: 0o700 });
  }
  const info = await lstat(root);
  if (!info.isDirectory() || (!windows && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
    throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  }
}

async function optionalInfo(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function slotName(meta) {
  return createHash('sha256').update(JSON.stringify([
    meta.version, meta.revision, meta.payloadSha256, meta.nodeSha256, meta.platform, meta.arch, meta.port,
    ...(meta.repairId ? [meta.repairId] : []),
  ])).digest('hex').slice(0, 32);
}

export function launcherPaths(slot) {
  return { node: join(slot, executable), launcher: join(slot, 'packages', 'bootstrap', 'launcher.mjs') };
}

function verifyBroker(slot) {
  if (!windows) return;
  const require = createRequire(join(slot, 'auth.mjs'));
  let module;
  try { module = require.resolve('@azure/msal-node-extensions'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new ProxyError('M365_BROKER_NOT_INSTALLED', 503);
  }
  const path = relative(join(slot, 'node_modules'), module);
  if (isAbsolute(path) || path.startsWith('..')) throw new ProxyError('M365_BROKER_NOT_INSTALLED', 503);
}

export async function inspectRuntime(slot, directory, { metadataOnly = false } = {}) {
  try {
    const meta = JSON.parse(await readFile(join(slot, 'camp-runtime.json'), 'utf8'));
    if (meta.format !== 1 || meta.platform !== process.platform || meta.arch !== process.arch
      || meta.protocol !== CONTROL_VERSION || meta.stateFormat !== STATE_FORMAT) {
      throw new ProxyError('RUNTIME_INCOMPATIBLE', 409);
    }
    if (slotName(meta) !== basename(slot) || !isAbsolute(meta.directory) || !Number.isInteger(meta.port)
      || meta.port < 1 || meta.port > 65535 || await stateId(meta.directory) !== basename(dirname(dirname(slot)))
      || (directory && await stateId(directory) !== await stateId(meta.directory))) {
      throw new ProxyError('RUNTIME_IDENTITY_INVALID', 409);
    }
    if (metadataOnly) return { ...meta, slot };
    const payload = await verifyPayload(slot, meta.version, meta.revision);
    const paths = launcherPaths(slot);
    if (payload.payloadSha256 !== meta.payloadSha256 || await sha256(paths.node) !== meta.nodeSha256) {
      throw new ProxyError('RUNTIME_DAMAGED', 409);
    }
    verifyBroker(slot);
    return { ...meta, ...paths, slot };
  } catch (error) {
    if (error instanceof ProxyError) throw error;
    throw new ProxyError('RUNTIME_DAMAGED', 409);
  }
}

export async function activeRuntime(root, directory, options) {
  const link = join(root, 'current');
  const info = await optionalInfo(link);
  if (!info && await optionalInfo(join(root, 'switch-back'))) throw new ProxyError('RUNTIME_SWITCH_INTERRUPTED', 409);
  if (!info) return null;
  if (!info.isSymbolicLink()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  await privateRoot(root);
  let slot;
  try { slot = await realpath(link); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ProxyError('RUNTIME_DAMAGED', 409);
    throw error;
  }
  if (!/^[a-f0-9]{32}$/.test(basename(slot)) || relative(await realpath(root), dirname(slot)) !== 'versions') {
    throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  }
  return inspectRuntime(slot, directory, options);
}

export async function stageRuntime(root, directory, port, { repair = false } = {}) {
  if (!packaged || process.release.name !== 'node' || process.versions.electron || process.config.variables.node_shared) {
    throw new ProxyError('STANDALONE_RUNTIME_REQUIRED', 409);
  }
  await privateRoot(root);
  const versions = join(root, 'versions');
  await mkdir(versions, { recursive: true, mode: 0o700 });
  if (!(await lstat(versions)).isDirectory()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  const { revision, protocol, stateFormat, payloadSha256, files } = await verifyPayload(source, manifest.version);
  const meta = { format: 1, directory: await realpath(directory), port, platform: process.platform, arch: process.arch,
    ...(repair ? { repairId: randomUUID() } : {}),
    version: manifest.version, revision, protocol, stateFormat, payloadSha256, nodeSha256: await sha256(process.execPath) };
  const slot = join(versions, slotName(meta));
  const existing = await optionalInfo(slot);
  if (existing && !existing.isDirectory()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  if (!existing) {
    const staging = await mkdtemp(join(versions, 'stage-'));
    try {
      for (const path of [...files, 'package.json']) {
        const output = join(staging, path);
        await mkdir(dirname(output), { recursive: true, mode: 0o700 });
        await copyFile(join(source, path), output);
      }
      if (windows) {
        verifyBroker(source);
        await cp(join(source, 'node_modules'), join(staging, 'node_modules'), {
          recursive: true,
          async filter(path) {
            if (basename(path).startsWith('.')) return false;
            const info = await lstat(path);
            if (!info.isDirectory() && !info.isFile()) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
            return true;
          },
        });
      }
      await copyFile(process.execPath, join(staging, executable));
      if (!windows) await chmod(join(staging, executable), 0o700);
      await writePrivate(join(staging, 'camp-runtime.json'), JSON.stringify(meta), { exclusive: true });
      await moveRuntime(staging, slot);
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  return inspectRuntime(slot, directory);
}

export async function linkRuntime(root, slot) {
  if (relative(resolve(root), dirname(slot)) !== 'versions'
    || !/^[a-f0-9]{32}$/.test(basename(slot))) throw new ProxyError('RUNTIME_DIRECTORY_UNSAFE', 403);
  await symlink(slot, join(root, 'current'), windows ? 'junction' : 'dir');
}

export async function previousRuntime(root, active) {
  const file = join(root, `previous-${basename(active.slot)}`);
  if (!(await optionalInfo(file))?.isFile()) throw new ProxyError('RUNTIME_NO_ROLLBACK', 409);
  const name = await readFile(file, 'utf8');
  if (!/^[a-f0-9]{32}$/.test(name)) throw new ProxyError('RUNTIME_DAMAGED', 409);
  const slot = join(root, 'versions', name);
  if (!(await optionalInfo(slot))?.isDirectory()) throw new ProxyError('RUNTIME_DAMAGED', 409);
  const previous = await inspectRuntime(slot, active.directory);
  if (previous.port !== active.port) throw new ProxyError('SERVER_PORT_MISMATCH', 409);
  return previous;
}

export async function switchRuntime(root, active, candidate, accept, { repair = false } = {}) {
  const current = join(root, 'current');
  const undo = join(root, 'switch-back');
  if (await optionalInfo(undo)) throw new ProxyError('RUNTIME_SWITCH_INTERRUPTED', 409);
  if (await realpath(current) !== await realpath(active.slot)) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
  if (!repair) await writePrivate(join(root, `previous-${basename(candidate.slot)}`), basename(active.slot));
  // Windows cannot rename a junction over an existing junction. Retain the verified old link until activation.
  await rename(current, undo);
  let linked = false;
  try {
    await linkRuntime(root, candidate.slot);
    linked = true;
    await accept();
  } catch (error) {
    if (linked) {
      if (await realpath(current) !== await realpath(candidate.slot)) throw new ProxyError('SERVER_INSTANCE_CHANGED', 409);
      await unlink(current);
    }
    await rename(undo, current);
    throw error;
  }
  await unlink(undo);
}
