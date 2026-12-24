import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { githubEnvironment } from '../../auth.mjs';
import { checkRevision } from '../../packages/bootstrap/payload.mjs';
import { checkMainHead, checkVersions, owner, repository, tag } from './identity.mjs';
import { preflight } from './preflight.mjs';

const restoring = process.argv[2] === '--restore';
const checkOnly = restoring || process.argv[2] === '--check';
if (process.argv.length !== 3 || process.env.CI) {
  throw new Error('Run release:check or release:production -- vX.Y.Z from a clean local checkout');
}
await checkVersions(checkOnly ? tag : process.argv[2]);
const env = githubEnvironment();
if (process.platform === 'win32') {
  const path = Object.keys(env).find(key => key.toLowerCase() === 'path');
  env[path] += `;${join(process.env.ProgramFiles, 'Git', 'usr', 'bin')}`;
  env.MSYS = 'noglob';
}
env.GH_PROMPT_DISABLED = '1';
env.GIT_TERMINAL_PROMPT = '0';
const run = (tool, ...args) => execFileSync('env', ['-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', tool, ...args],
  { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }).trim();
const git = (...args) => run('git', '--no-pager', ...args);
const gh = (...args) => run('gh', ...args);
const api = path => JSON.parse(gh('api', `repos/${repository}/${path}`));
const revision = git('rev-parse', 'HEAD');
checkRevision(revision);
const ref = `refs/tags/${tag}`;
const remote = git('ls-remote', 'origin', ref, `${ref}^{}`);
const { issues, publishIssues } = await preflight({ api, gh, git, revision, remote, restoring });
if (remote && !remote.split(/\r?\n/).includes(`${revision}\t${ref}^{}`)) {
  (restoring ? publishIssues : issues).push('远端标签与当前提交不一致');
}
if (issues.length) {
  throw new Error(`Camp App ${tag} 发布预检未通过，未写入任何渠道：\n- ${issues.join('\n- ')}`);
}
if (checkOnly) {
  console.log(restoring ? '发布工具已恢复。Windows 签名由 Actions 执行。' : `Camp App ${tag} 配置预检通过。未打标、签名或发布。`);
  if (publishIssues.length) {
    console.error(`正式发布仍受以下条件阻止：\n- ${publishIssues.join('\n- ')}`);
    process.exitCode = 2;
  }
} else {
  if (remote) throw new Error('This tag already exists. Resume the original Actions run, not a new release.');
  checkMainHead(api('branches/main'), revision);
  if (git('rev-parse', 'HEAD') !== revision || git('status', '--porcelain')) {
    throw new Error('New tags require the clean, current main commit');
  }
  if (!git('tag', '--list', tag)) git('tag', '-a', tag, revision, '-m', `Rockfox Camp ${tag}`);
  if (git('cat-file', '-t', ref) !== 'tag' || git('rev-parse', `${ref}^{commit}`) !== revision) {
    throw new Error('Local release tag does not match the approved commit');
  }
  git('push', '--no-follow-tags', 'origin', `${ref}:${ref}`);
  console.log(`已推送 ${tag}。正在确认云端发布运行，不会在本机签名。`);
  let workflow;
  for (let attempt = 0; attempt < 20 && !workflow; attempt++) {
    if (attempt) await delay(6000);
    workflow = api(`actions/workflows/release.yml/runs?event=push&head_sha=${revision}&per_page=100`).workflow_runs
      .find(item => item.head_branch === tag && item.actor.login === owner && item.head_sha === revision);
  }
  if (!workflow) throw new Error('Tag pushed but no matching release run was found. Check Actions; do not push again.');
  console.log(workflow.html_url);
  console.log('已交给 Actions，可关闭本机。待 Windows 签名就绪时，仅在 Infisical 的本批授权项里填写验证码。');
}
