import { owner, repository, version } from './identity.mjs';
import { checkReleaseIdentities } from './infisical.mjs';
import { npmObservation, registryPackage } from './registry.mjs';

export async function preflight({ api, gh, git, revision, remote, email, registry = registryPackage }) {
  const issues = [];
  if (gh('api', 'user', '--jq', '.login') !== owner) throw new Error(`Sign in to GitHub as ${owner}`);
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:)Yanhu007\/rockfox-camp(?:\.git)?$/.test(git('remote', 'get-url', '--push', 'origin'))) {
    throw new Error(`Expected origin to point to ${repository}`);
  }
  if (git('status', '--porcelain')) issues.push('工作区有未提交的变更');
  if (!email?.trim()) issues.push('本机缺少 CERTUM_EMAIL');
  const main = api('branches/main');
  if (!remote && main.commit.sha !== revision) issues.push('当前提交与远端 main 不一致');
  if (!main.protected) issues.push('main 尚未受保护');
  if (!api('rulesets').some(rule => rule.target === 'tag' && rule.enforcement === 'active')) {
    issues.push('缺少生效的 v* 标签保护规则');
  }
  if (!api('immutable-releases').enabled) issues.push('未开启不可变 Release');
  if (!api('actions/workflows').workflows.some(w => w.path === '.github/workflows/release.yml' && w.state === 'active')) {
    issues.push('远端尚未启用 release.yml');
  }

  const environments = api('environments').environments;
  for (const name of ['production', 'production-macos', 'production-cdn']) {
    const found = environments.find(item => item.name === name);
    if (!found) issues.push(`缺少发布环境 ${name}`);
    else if (!found.deployment_branch_policy?.custom_branch_policies) issues.push(`${name} 未限制为指定标签部署`);
  }
  const names = (kind, ...options) => JSON.parse(gh(kind, 'list', '--repo', repository, '--json', 'name', ...options))
    .map(item => item.name);
  const variables = names('variable');
  const variable = name => variables.includes(name) ? gh('variable', 'get', name, '--repo', repository) : '';
  const cert = variable('CAMP_WINDOWS_CERT_SHA256');
  if (!/^[a-fA-F0-9]{64}$/.test(cert)) issues.push('缺少或无效的 CAMP_WINDOWS_CERT_SHA256');
  if (!variable('TAURI_SIGNING_PUBLIC_KEY')) issues.push('缺少 TAURI_SIGNING_PUBLIC_KEY');
  try {
    checkReleaseIdentities({
      INFISICAL_CDN_PROJECT_ID: variable('INFISICAL_CDN_PROJECT_ID'),
      INFISICAL_CDN_IDENTITY_ID: variable('INFISICAL_CDN_IDENTITY_ID'),
      INFISICAL_MACOS_PROJECT_ID: variable('INFISICAL_MACOS_PROJECT_ID'),
      INFISICAL_MACOS_IDENTITY_ID: variable('INFISICAL_MACOS_IDENTITY_ID'),
      INFISICAL_REGION: variable('INFISICAL_REGION') || 'us',
    });
  } catch (error) {
    issues.push(`Infisical：${error.message}`);
  }
  const secrets = names('secret');
  if (environments.some(item => item.name === 'production')) secrets.push(...names('secret', '--env', 'production'));
  const wanted = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'];
  const pkg = await registry();
  if (!pkg) {
    if (variable('CAMP_FIRST_VERSION') !== version) issues.push(`npm 首发需设置 CAMP_FIRST_VERSION=${version}`);
    wanted.push('CAMP_FIRST_PUBLISH_TOKEN');
  } else if (!remote && npmObservation(pkg)) issues.push(`npm 已有版本 ${version}，禁止重新发布`);
  const missing = wanted.filter(name => !secrets.includes(name));
  if (missing.length) issues.push(`缺少生产密钥：${missing.join('、')}`);
  if (variable('CAMP_RELEASE_ENABLED') !== 'true') issues.push('完成配置及首发验收后才能开启 CAMP_RELEASE_ENABLED');
  return { issues, cert };
}
