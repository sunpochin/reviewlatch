// 檔案用途：驗證 src/adapters/contract.ts 的主機白名單、多平台儲存庫路徑、Schema v2 檢查簽發者、零 I/O 邊界與 Node strip-types 相容性；所在層：單元測試；主要關聯：src/adapters/contract.ts、docs/rfc-github-app-server-gate.md。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkIssuerMatchesPolicy,
  FORGE_KINDS,
  ForgeContractError,
  normalizeAllowedHost,
  parseForgeKind,
  policyIssuerFromLegacyAppId,
  snapshotIssuerFromLegacyAppId,
  validateCheckIssuer,
  validateRepositoryPath,
  type CheckIssuer,
} from '../../src/adapters/contract.ts';
import { InputError } from '../../src/model.ts';

function stripTsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function isAllowedHostsCandidate(value: unknown): value is Record<string, readonly string[]> {
  return typeof value === 'object' && value !== null;
}

function expectInputError(fn: () => unknown, expectedFieldPrefix?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(InputError);
  if (expectedFieldPrefix !== undefined && caught instanceof InputError) {
    expect(caught.field.startsWith(expectedFieldPrefix)).toBe(true);
  }
}

type NodeStripTypesInfo = {
  readonly supported: boolean;
  readonly argsPrefix: readonly string[];
};

function detectNodeStripTypes(): NodeStripTypesInfo {
  const probe = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  if (probe.status !== 0) return { supported: false, argsPrefix: [] };

  const parts = probe.stdout.trim().split('.').map((part) => Number(part));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  if (major < 22 || (major === 22 && minor < 6)) {
    return { supported: false, argsPrefix: [] };
  }
  // Node 22.6–22.17 與 23.0–23.5 需顯式傳入 --experimental-strip-types；22.18+ 與 23.6+ 預設啟用。
  const needsExperimentalFlag = (major === 22 && minor < 18) || (major === 23 && minor < 6);
  return {
    supported: true,
    argsPrefix: needsExperimentalFlag ? ['--experimental-strip-types'] : [],
  };
}

const NODE_STRIP_TYPES = detectNodeStripTypes();

describe('parseForgeKind', () => {
  test('exposes ForgeContractError with explicit fields for Node strip-types compatibility', () => {
    const err = new ForgeContractError('gitea', 'review.comments_count');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ForgeContractError');
    expect(err.forge).toBe('gitea');
    expect(err.field).toBe('review.comments_count');
  });

  test('accepts supported forge kinds and rejects invalid values', () => {
    expect(FORGE_KINDS).toEqual(['github', 'gitlab', 'gitea']);
    expect(parseForgeKind('github')).toBe('github');
    expect(parseForgeKind('gitlab')).toBe('gitlab');
    expect(parseForgeKind('gitea')).toBe('gitea');

    for (const invalid of ['GitHub', 'GITHUB', 'bitbucket', '', ' github ', null, undefined, 1, {}]) {
      expectInputError(() => parseForgeKind(invalid), 'forge');
    }
  });
});

describe('normalizeAllowedHost', () => {
  test('defaults strictly to github.com unless explicit allowedHosts is provided', () => {
    expect(normalizeAllowedHost('github.com')).toBe('github.com');
    expect(normalizeAllowedHost('GITHUB.COM')).toBe('github.com');

    // 未提供 allowedHosts 時不可默默放行 GHES、GitLab 或 Gitea 主機。
    expectInputError(() => normalizeAllowedHost('ghes.corp.example'), 'host');
    expectInputError(() => normalizeAllowedHost('gitlab.com'), 'host');
    expectInputError(() => normalizeAllowedHost('gitea.acme.corp'), 'host');
  });

  test('enforces explicit allowedHosts and rejects wildcards or unlisted hosts', () => {
    const enterpriseHosts = ['ghes.corp.example', 'GITLAB.CORP.EXAMPLE', 'gitea.acme.corp', 'acme.ghe.com'];
    expect(normalizeAllowedHost('ghes.corp.example', enterpriseHosts)).toBe('ghes.corp.example');
    expect(normalizeAllowedHost('GHES.Corp.Example', enterpriseHosts)).toBe('ghes.corp.example');
    expect(normalizeAllowedHost('gitlab.corp.example', enterpriseHosts)).toBe('gitlab.corp.example');
    expect(normalizeAllowedHost('gitea.acme.corp', enterpriseHosts)).toBe('gitea.acme.corp');
    expect(normalizeAllowedHost('acme.ghe.com', enterpriseHosts)).toBe('acme.ghe.com');

    // 明示 allowlist 不含 github.com 時，連 github.com 也必須拒絕。
    expectInputError(() => normalizeAllowedHost('github.com', enterpriseHosts), 'host');
    expectInputError(() => normalizeAllowedHost('other.corp.example', enterpriseHosts), 'host');
    expectInputError(() => normalizeAllowedHost('github.com', []), 'host');

    // 萬用字元主機無論出現在輸入或 allowlist 都必須拒絕。
    expectInputError(() => normalizeAllowedHost('sub.corp.example', ['*.corp.example']), 'host.allowedHosts');
    expectInputError(() => normalizeAllowedHost('github.com', ['*']), 'host.allowedHosts');
    expectInputError(() => normalizeAllowedHost('*.github.com', ['github.com']), 'host');
  });

  test('rejects URL components, IP literals, loopback, cloud/cluster metadata, .internal, wildcard IP reflectors, punycode, and invisibles', () => {
    const invalidHosts = [
      '',
      '   ',
      ' github.com',
      'github.com ',
      'https://github.com',
      'http://github.com',
      'github.com:443',
      'ghes.corp.example:8443',
      'user@github.com',
      'user:pass@github.com',
      'github.com/acme/app',
      'github.com\\acme',
      'github.com?x=1',
      'github.com#frag',
      'git%68ub.com',
      'ghes%2ecorp.example',
      'github.com.',
      '.github.com',
      'a..b.com',
      '-bad.corp.example',
      'bad-.corp.example',
      'singlelabel',
      `${'a'.repeat(64)}.example.com`,
      `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`,
      '127.0.0.1',
      '169.254.169.254',
      '10.0.0.1',
      '2130706433',
      '0x7f.0.0.1',
      '0177.0.0.1',
      '[::1]',
      '::1',
      '::ffff:127.0.0.1',
      'localhost',
      'sub.localhost',
      'dev.local',
      'dev.localdomain',
      'metadata.google.internal',
      'sub.metadata.google.internal',
      'metadata.goog',
      'instance-data',
      'instance-data.ec2.internal',
      'ip-10-0-0-1.us-east-1.compute.internal',
      'ghes.example.internal',
      'kubernetes.default.svc',
      'api.default.svc.cluster.local',
      '169.254.169.254.nip.io',
      'nip.io',
      'sslip.io',
      'xip.io',
      'lvh.me',
      'localtest.me',
      'traefik.me',
      'localhost.direct',
      'vcap.me',
      '1u.ms',
      'lacolhost.com',
      '127-0-0-1.traefik.me',
      '127-0-0-1.reflector.example',
      'ip-169-254-169-254.reflector.example',
      '7f000001.1u.ms',
      'a9fea9fe.reflector.example',
      'app.localhost.direct',
      'api.vcap.me',
      '0000177.0.0.1.example.com',
      '0x007f.0.0.1.example.com',
      '127-0-0-1.sslip.io',
      '10.0.0.1.xip.io',
      '127.0.0.1.lvh.me',
      'app.localtest.me',
      '169.254.169.254.reflector.example',
      '0177.0.0.1.reflector.example',
      '0x7f.0.0.1.reflector.example',
      '1.0.0.127.in-addr.arpa',
      'xn--gthub-8sa.com',
      'git\u212aub.com',
      '\u200bgithub.com',
      'github.com\u202e',
      'github.com\n',
    ];

    for (const candidate of invalidHosts) {
      expectInputError(() => normalizeAllowedHost(candidate), 'host');
      // 即使呼叫端誤將保留或萬用反射主機塞入 allowedHosts，語法防線仍須 fail closed。
      expectInputError(() => normalizeAllowedHost(candidate, [candidate]), 'host.allowedHosts');
    }

    // 稀疏陣列不可繞過 allowlist 驗證。
    const sparse: string[] = [];
    sparse[1] = 'github.com';
    expectInputError(() => normalizeAllowedHost('github.com', sparse), 'host.allowedHosts');
  });
});

describe('validateRepositoryPath', () => {
  test('enforces strict 2-segment owner/repo for GitHub including EMU owners and leading ./_ repo names', () => {
    const validGitHub = [
      'acme-corp/billing-api',
      'a/b',
      'Acme-Corp/Service_1.2-rc',
      'acme-corp/.github',
      'acme-corp/_site',
      'alice_acme/.well-known',
      'corp_team/_internal-tools',
    ];
    for (const candidate of validGitHub) {
      expect(validateRepositoryPath('github', candidate)).toBe(candidate);
    }

    const invalidGitHub = [
      '',
      'acme-corp',
      'acme-corp/platform/billing-api',
      '/acme-corp/billing-api',
      'acme-corp/billing-api/',
      'acme-corp//billing-api',
      './billing-api',
      '../billing-api',
      'acme-corp/..',
      'acme-corp/.',
      'acme-corp/a..b',
      'acme-corp/.git',
      'acme-corp/billing-api.git',
      'acme-corp/billing-api.GIT',
      'acme-corp/billing-api.',
      'acme-corp/-flag-repo',
      'acme-corp%2Fbilling-api',
      'acme-corp/%2e%2e',
      'acme-corp\\billing-api',
      '-acme/billing-api',
      '_acme/billing-api',
      'acme_/billing-api',
      'acme.org/billing-api',
      'acme-corp/\u200bbilling-api',
      'acme-corp/billing-api\u202e',
      'acme-corp/billing-api\n',
      'acmë/billing-api',
    ];
    for (const candidate of invalidGitHub) {
      expectInputError(() => validateRepositoryPath('github', candidate), 'repository');
    }
  });

  test('enforces strict 2-segment owner/repo for Gitea including _ and . in owners and leading ./_ repos', () => {
    const validGitea = [
      'acme-corp/billing-api',
      'acme_org/_ops',
      'acme.org/.gitea',
      'team.ops_1/Service_1.2-rc',
    ];
    for (const candidate of validGitea) {
      expect(validateRepositoryPath('gitea', candidate)).toBe(candidate);
    }

    const invalidGitea = [
      'acme-corp/platform/billing-api',
      'acme..org/app',
      '.acme/app',
      'acme./app',
      'acme.git/app',
      'acme/..',
      'acme/.',
      'acme/.git',
      'acme/app.git',
      'acme/-bad',
      'acme/app.',
      'acme%2Fapp',
      'acme\\app',
    ];
    for (const candidate of invalidGitea) {
      expectInputError(() => validateRepositoryPath('gitea', candidate), 'repository');
    }
  });

  test('supports >= 2 segment subgroups for GitLab including leading _ segments while rejecting traversal, encoding, .git/.atom, and invisibles', () => {
    const validGitLab = [
      'acme-corp/billing-api',
      'acme-corp/platform/billing-api',
      'acme_corp/platform/edge/v2/billing-api',
      'acme-corp/_platform/_tooling',
      '_shared/core/_lib',
    ];
    for (const candidate of validGitLab) {
      expect(validateRepositoryPath('gitlab', candidate)).toBe(candidate);
    }

    const tooDeep = Array.from({ length: 21 }, (_, idx) => `g${idx}`).join('/');
    const invalidGitLab = [
      '',
      'acme-corp',
      '/acme-corp/platform/app',
      'acme-corp/platform/app/',
      'acme-corp//platform/app',
      'acme-corp/./app',
      'acme-corp/../app',
      'acme-corp/.hidden/app',
      'acme-corp/-reserved/app',
      'acme-corp/platform/..',
      'acme-corp/sub..group/app',
      'acme-corp/platform/app.git',
      'acme-corp/platform.git/app',
      'acme-corp/platform/app.atom',
      'acme-corp/platform/app.',
      'acme-corp%2Fplatform%2Fapp',
      'acme-corp/platform\\app',
      'acme-corp/platform/\u200bapp',
      'acme-corp/platform/app\u202e',
      'acme-corp/platform/app\t',
      'acme-corp/plätform/app',
      tooDeep,
    ];
    for (const candidate of invalidGitLab) {
      expectInputError(() => validateRepositoryPath('gitlab', candidate), 'repository');
    }
  });
});

describe('validateCheckIssuer and checkIssuerMatchesPolicy', () => {
  test('validates all five Schema v2 CheckIssuer variants with instance host binding and ASCII normalization', () => {
    expect(
      validateCheckIssuer({ kind: 'github-app', forge: 'github', host: 'GITHUB.COM', appId: 15368 }, { expectedForge: 'github' }),
    ).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'github.com',
      appId: 15368,
    });
    expect(
      validateCheckIssuer(
        { kind: 'github-app', forge: 'github', host: 'GHES.Corp.Example', appId: 42, slug: 'GitHub-Actions' },
        { expectedForge: 'github', allowedHosts: ['ghes.corp.example'], expectedHost: 'ghes.corp.example' },
      ),
    ).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'ghes.corp.example',
      appId: 42,
      slug: 'github-actions',
    });
    expect(
      validateCheckIssuer({ kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: null }, { expectedForge: 'github' }),
    ).toEqual({
      kind: 'github-classic',
      forge: 'github',
      host: 'github.com',
      creatorLogin: null,
    });
    expect(
      validateCheckIssuer(
        { kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: 'CI-Bot[bot]' },
        { expectedForge: 'github' },
      ),
    ).toEqual({
      kind: 'github-classic',
      forge: 'github',
      host: 'github.com',
      creatorLogin: 'ci-bot[bot]',
    });
    expect(
      validateCheckIssuer(
        {
          kind: 'gitlab-job',
          forge: 'gitlab',
          host: 'gitlab.corp.example',
          projectPath: 'Acme-Corp/_Platform/Billing-Api',
          stage: 'verify',
        },
        { expectedForge: 'gitlab', allowedHosts: ['gitlab.corp.example'] },
      ),
    ).toEqual({
      kind: 'gitlab-job',
      forge: 'gitlab',
      host: 'gitlab.corp.example',
      projectPath: 'acme-corp/_platform/billing-api',
      stage: 'verify',
    });
    expect(
      validateCheckIssuer(
        { kind: 'gitlab-external', forge: 'gitlab', host: 'gitlab.com', issuerId: 'external-scanner' },
        { expectedForge: 'gitlab' },
      ),
    ).toEqual({
      kind: 'gitlab-external',
      forge: 'gitlab',
      host: 'gitlab.com',
      issuerId: 'external-scanner',
    });
    expect(
      validateCheckIssuer(
        { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: null },
        { expectedForge: 'gitea', allowedHosts: ['gitea.acme.corp'] },
      ),
    ).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      host: 'gitea.acme.corp',
      creatorLogin: null,
    });
    expect(
      validateCheckIssuer(
        { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: 'Drone-CI' },
        { expectedForge: 'gitea', allowedHosts: ['gitea.acme.corp'] },
      ),
    ).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      host: 'gitea.acme.corp',
      creatorLogin: 'drone-ci',
    });
  });

  test('rejects missing/extra own keys, own __proto__, invalid appId, unlisted/missing host, invisible chars, and cross-forge spoofing', () => {
    const protoFromJson: unknown = JSON.parse(
      '{"kind":"github-app","forge":"github","host":"github.com","appId":15368,"__proto__":{"polluted":true}}',
    );
    const nonEnumProto: Record<string, unknown> = {
      kind: 'github-app',
      forge: 'github',
      host: 'github.com',
      appId: 15368,
    };
    Object.defineProperty(nonEnumProto, '__proto__', { value: { polluted: true }, enumerable: false });

    const invalidIssuers: unknown[] = [
      null,
      undefined,
      'github-app',
      [],
      new Date(),
      protoFromJson,
      nonEnumProto,
      // 缺少必要欄位（含缺少 host）或夾帶多餘／undefined 欄位
      { kind: 'github-app', forge: 'github', appId: 15368 },
      { kind: 'github-app', forge: 'github', host: 'github.com' },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368, extra: true },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368, slug: undefined },
      { kind: 'github-classic', forge: 'github', host: 'github.com' },
      { kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: null, appId: 15368 },
      { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme-corp/app', appId: 15368 },
      { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme-corp/app', stage: undefined },
      { kind: 'gitlab-external', forge: 'gitlab', host: 'gitlab.com' },
      { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp' },
      // 非白名單或危險主機（含未提供 allowedHosts 的 GHES/Gitea）
      { kind: 'github-app', forge: 'github', host: 'ghes.corp.example', appId: 42 },
      { kind: 'github-app', forge: 'github', host: 'instance-data.ec2.internal', appId: 42 },
      { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: null },
      // 非正整數／非安全整數 appId
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: 0 },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: -1 },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368.5 },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: Number.NaN },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: Number.POSITIVE_INFINITY },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: Number.MAX_SAFE_INTEGER + 1 },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: '15368' },
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: null },
      // 隱形／雙向／控制字元
      { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368, slug: '\u200bactions' },
      { kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: 'bot\u202e' },
      { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme-corp/\u200bapp' },
      { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme-corp/app', stage: 'test\n' },
      { kind: 'gitlab-external', forge: 'gitlab', host: 'gitlab.com', issuerId: 'ci\u200b-bot' },
      { kind: 'gitlab-external', forge: 'gitlab', host: 'gitlab.com', issuerId: '   ' },
      // 跨平台偽造組合
      { kind: 'github-app', forge: 'gitlab', host: 'gitlab.com', appId: 15368 },
      { kind: 'github-app', forge: 'gitea', host: 'gitea.acme.corp', appId: 15368 },
      { kind: 'github-classic', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: null },
      { kind: 'gitlab-job', forge: 'github', host: 'github.com', projectPath: 'acme-corp/app' },
      { kind: 'gitlab-external', forge: 'github', host: 'github.com', issuerId: 'external-ci' },
      { kind: 'gitea-status', forge: 'github', host: 'github.com', creatorLogin: null },
      { kind: 'unknown-kind', forge: 'github', host: 'github.com' },
    ];

    for (const candidate of invalidIssuers) {
      expectInputError(() => validateCheckIssuer(candidate), 'issuer');
    }

    // 即使物件本身合法，若與目標平台 expectedForge 或 expectedHost 不符也必須 fail closed。
    expectInputError(
      () => validateCheckIssuer(
        { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368 },
        { expectedForge: 'gitlab' },
      ),
      'issuer.forge',
    );
    expectInputError(
      () => validateCheckIssuer(
        { kind: 'github-app', forge: 'github', host: 'github.com', appId: 42 },
        { expectedForge: 'github', allowedHosts: ['github.com', 'ghes.corp.example'], expectedHost: 'ghes.corp.example' },
      ),
      'issuer.host',
    );
    expectInputError(
      () => validateCheckIssuer(
        { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: 'ci\u202ebot' },
        { expectedForge: 'gitea', allowedHosts: ['gitea.acme.corp'] },
      ),
      'issuer.creatorLogin',
    );
  });

  test('enforces exact issuer pinning across forge, instance host, kind, and non-wildcard null', () => {
    const allowedHosts = ['github.com', 'ghes.corp.example', 'gitlab.com', 'gitlab.corp.example', 'gitea.acme.corp'];

    const ghActions: CheckIssuer = {
      kind: 'github-app',
      forge: 'github',
      host: 'github.com',
      appId: 15368,
      slug: 'github-actions',
    };
    const ghActionsNoSlug: CheckIssuer = { kind: 'github-app', forge: 'github', host: 'github.com', appId: 15368 };
    const ghApp42Cloud: CheckIssuer = { kind: 'github-app', forge: 'github', host: 'github.com', appId: 42 };
    const ghApp42Ghes: CheckIssuer = { kind: 'github-app', forge: 'github', host: 'ghes.corp.example', appId: 42 };
    const ghClassicNull: CheckIssuer = { kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: null };
    const ghClassicBot: CheckIssuer = { kind: 'github-classic', forge: 'github', host: 'github.com', creatorLogin: 'ci-bot' };
    const glJob: CheckIssuer = {
      kind: 'gitlab-job',
      forge: 'gitlab',
      host: 'gitlab.corp.example',
      projectPath: 'acme-corp/platform/billing-api',
      stage: 'test',
    };
    const glJobNoStage: CheckIssuer = {
      kind: 'gitlab-job',
      forge: 'gitlab',
      host: 'gitlab.corp.example',
      projectPath: 'Acme-Corp/Platform/Billing-Api',
    };
    const glJobSaaS: CheckIssuer = {
      kind: 'gitlab-job',
      forge: 'gitlab',
      host: 'gitlab.com',
      projectPath: 'acme-corp/platform/billing-api',
      stage: 'test',
    };
    const glExternal: CheckIssuer = {
      kind: 'gitlab-external',
      forge: 'gitlab',
      host: 'gitlab.com',
      issuerId: 'ci-bot',
    };
    const giteaNull: CheckIssuer = { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: null };
    const giteaBot: CheckIssuer = { kind: 'gitea-status', forge: 'gitea', host: 'gitea.acme.corp', creatorLogin: 'ci-bot' };

    // 精準匹配
    expect(checkIssuerMatchesPolicy(ghActions, ghActions)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghActions, ghActionsNoSlug)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghApp42Ghes, ghApp42Ghes, allowedHosts)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghClassicNull)).toBe(true);
    expect(
      checkIssuerMatchesPolicy(ghClassicBot, {
        kind: 'github-classic',
        forge: 'github',
        host: 'github.com',
        creatorLogin: 'CI-Bot',
      }),
    ).toBe(true);
    expect(checkIssuerMatchesPolicy(glJob, glJob, allowedHosts)).toBe(true);
    expect(checkIssuerMatchesPolicy(glJob, glJobNoStage, allowedHosts)).toBe(true);
    expect(checkIssuerMatchesPolicy(glExternal, glExternal)).toBe(true);
    expect(checkIssuerMatchesPolicy(giteaNull, giteaNull, allowedHosts)).toBe(true);
    expect(checkIssuerMatchesPolicy(giteaBot, giteaBot, allowedHosts)).toBe(true);

    // 同 appId 或同 projectPath 但跨實例 host 絕不可匹配（防止 GHES appId: 42 與 github.com appId: 42 混淆）
    expect(checkIssuerMatchesPolicy(ghApp42Ghes, ghApp42Cloud, allowedHosts)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghApp42Cloud, ghApp42Ghes, allowedHosts)).toBe(false);
    expect(checkIssuerMatchesPolicy(glJob, glJobSaaS, allowedHosts)).toBe(false);

    // 選擇性限定條件（slug / stage）一旦寫入政策就不可被缺少或不同值滿足
    expect(checkIssuerMatchesPolicy(ghActionsNoSlug, ghActions)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghApp42Cloud, ghActionsNoSlug)).toBe(false);
    expect(checkIssuerMatchesPolicy(glJobNoStage, glJob, allowedHosts)).toBe(false);
    expect(
      checkIssuerMatchesPolicy(
        {
          kind: 'gitlab-job',
          forge: 'gitlab',
          host: 'gitlab.corp.example',
          projectPath: 'acme-corp/platform/billing-api',
          stage: 'deploy',
        },
        glJob,
        allowedHosts,
      ),
    ).toBe(false);

    // null 絕不可作為萬用字元（雙向皆必須為 false）
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghClassicBot)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghClassicBot, ghClassicNull)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaNull, giteaBot, allowedHosts)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaBot, giteaNull, allowedHosts)).toBe(false);

    // 絕不跨類型／跨平台放行
    expect(checkIssuerMatchesPolicy(glJob, ghActionsNoSlug, allowedHosts)).toBe(false);
    expect(checkIssuerMatchesPolicy(glExternal, glJobNoStage, allowedHosts)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghActionsNoSlug)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghActions, ghClassicNull)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaBot, ghClassicBot, allowedHosts)).toBe(false);
    expect(
      checkIssuerMatchesPolicy(glExternal, { kind: 'gitlab-external', forge: 'gitlab', host: 'gitlab.com', issuerId: '*' }),
    ).toBe(false);

    // 支援依平台隔離 allowedHosts 映射表：防止 gitlab-job 借用 github 允許清單中的主機，且閒置鍵含非法主機仍須 fail closed
    const perForgeHosts = {
      github: ['github.com', 'ghes.corp.example'],
      gitlab: ['gitlab.com'],
      gitea: ['gitea.acme.corp'],
    } as const;
    expect(checkIssuerMatchesPolicy(ghActions, ghActionsNoSlug, perForgeHosts)).toBe(true);
    expect(checkIssuerMatchesPolicy(giteaBot, giteaBot, perForgeHosts)).toBe(true);
    expectInputError(
      () =>
        checkIssuerMatchesPolicy(
          { kind: 'gitlab-job', forge: 'gitlab', host: 'github.com', projectPath: 'acme/api' },
          glJobNoStage,
          perForgeHosts,
        ),
      'actualIssuer.host',
    );
    expectInputError(
      () =>
        checkIssuerMatchesPolicy(ghActions, ghActionsNoSlug, {
          github: ['github.com'],
          gitlab: ['*.evil.example'],
        }),
      'actualIssuer.allowedHosts.gitlab',
    );

    // 明確傳入 AllowedHostsByForge 映射表時，省略或設為 undefined 的平台鍵必須 fail closed（拒絕退回 gitlab.com / github.com 公有預設值）
    const ghOnlyMap = { github: ['ghes.corp.example'] } as const;
    expectInputError(
      () =>
        validateCheckIssuer(
          { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme/api' },
          { allowedHosts: ghOnlyMap },
        ),
      'issuer.host',
    );
    expectInputError(
      () =>
        validateCheckIssuer(
          { kind: 'gitlab-job', forge: 'gitlab', host: 'gitlab.com', projectPath: 'acme/api' },
          { allowedHosts: { github: ['github.com'], gitlab: undefined } },
        ),
      'issuer.host',
    );

    // 未知平台鍵與非陣列值皆須立即 fail closed
    const unknownForgeMap: Record<string, readonly string[]> = {
      github: ['github.com'],
      bitbucket: ['bitbucket.org'],
    };
    expectInputError(
      () => validateCheckIssuer(ghActions, { allowedHosts: unknownForgeMap }),
      'issuer.allowedHosts',
    );
    const nonArrayForgeValue: unknown = JSON.parse('{"github":"github.com"}');
    expectInputError(
      () =>
        validateCheckIssuer(ghActions, {
          // 透過執行期 JSON.parse 驗證非陣列欄位在無型別保護呼叫端下仍會 fail closed
          allowedHosts: isAllowedHostsCandidate(nonArrayForgeValue) ? nonArrayForgeValue : undefined,
        }),
      'issuer.allowedHosts.github',
    );
  });

  test('separates snapshot vs policy legacy appId migration without fabricating IDs or silently narrowing v1 wildcards', () => {
    // Snapshot 端：GitHub appId: null 代表經典 commit status；GHES 需顯式 allowlist；Gitea 僅接受 null + allowlist。
    expect(snapshotIssuerFromLegacyAppId('github', 15368)).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'github.com',
      appId: 15368,
    });
    expect(snapshotIssuerFromLegacyAppId('github', 42, 'ghes.corp.example', ['ghes.corp.example'])).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'ghes.corp.example',
      appId: 42,
    });
    expect(snapshotIssuerFromLegacyAppId('github', null)).toEqual({
      kind: 'github-classic',
      forge: 'github',
      host: 'github.com',
      creatorLogin: null,
    });
    expect(snapshotIssuerFromLegacyAppId('gitea', null, 'gitea.acme.corp', ['gitea.acme.corp'])).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      host: 'gitea.acme.corp',
      creatorLogin: null,
    });

    // GitLab / Gitea 不可偽造 GitHub 整數 appId；GitLab 亦不可從模糊的 null 猜測原生 job 或外部狀態。
    expectInputError(() => snapshotIssuerFromLegacyAppId('gitlab', 15368), 'appId');
    expectInputError(() => snapshotIssuerFromLegacyAppId('gitlab', null), 'appId');
    expectInputError(() => snapshotIssuerFromLegacyAppId('gitea', 15368, 'gitea.acme.corp', ['gitea.acme.corp']), 'appId');
    expectInputError(() => snapshotIssuerFromLegacyAppId('gitea', null, 'gitea.acme.corp'), 'appId.allowedHosts');
    expectInputError(() => snapshotIssuerFromLegacyAppId('github', 42, undefined, ['ghes.corp.example']), 'appId');
    expectInputError(() => snapshotIssuerFromLegacyAppId('github', 0), 'appId');

    // Policy 端：僅接受明確釘選的 GitHub 整數 appId；v1 policy 的 appId: null 原為萬用比對，一律 fail closed 要求顯式 v2 issuer。
    expect(policyIssuerFromLegacyAppId('github', 15368)).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'github.com',
      appId: 15368,
    });
    expect(policyIssuerFromLegacyAppId('github', 42, 'ghes.corp.example', ['ghes.corp.example'])).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'ghes.corp.example',
      appId: 42,
    });
    // Legacy helper 亦支援 AllowedHostsByForge，且省略 github 鍵時必須 fail closed
    expect(
      snapshotIssuerFromLegacyAppId('github', 42, 'ghes.corp.example', { github: ['ghes.corp.example'] }),
    ).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'ghes.corp.example',
      appId: 42,
    });
    expect(
      policyIssuerFromLegacyAppId('github', 42, 'ghes.corp.example', { github: ['ghes.corp.example'] }),
    ).toEqual({
      kind: 'github-app',
      forge: 'github',
      host: 'ghes.corp.example',
      appId: 42,
    });
    expectInputError(
      () => snapshotIssuerFromLegacyAppId('github', 42, undefined, { gitlab: ['gitlab.corp.example'] }),
      'appId',
    );
    expectInputError(
      () => policyIssuerFromLegacyAppId('github', 42, undefined, { gitlab: ['gitlab.corp.example'] }),
      'appId',
    );
    expectInputError(() => policyIssuerFromLegacyAppId('github', 42, undefined, ['ghes.corp.example']), 'appId');
    expectInputError(() => policyIssuerFromLegacyAppId('github', null), 'appId');
    expectInputError(() => policyIssuerFromLegacyAppId('gitea', null, 'gitea.acme.corp', ['gitea.acme.corp']), 'appId');
    expectInputError(() => policyIssuerFromLegacyAppId('gitlab', null), 'appId');
    expectInputError(() => policyIssuerFromLegacyAppId('gitlab', 15368), 'appId');
  });
});

describe('architectural & runtime compatibility contracts', () => {
  test('src/adapters/contract.ts performs zero I/O and is not imported by src/index.ts or src/cli.ts', () => {
    const contractPath = join('src', 'adapters', 'contract.ts');
    const raw = readFileSync(contractPath, 'utf8');
    const firstFiveLines = raw.split('\n').slice(0, 5).join('\n');
    expect(firstFiveLines).toContain('檔案用途：');

    const codeOnly = stripTsComments(raw);
    const fromImports = [
      ...codeOnly.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]([^'"]+)['"]/g),
    ].map((m) => m[1]);
    const sideEffectImports = [...codeOnly.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);

    const allowedTargets = new Set(['../model.ts', '../policy.ts']);
    for (const target of [...fromImports, ...sideEffectImports]) {
      expect(target !== undefined && allowedTargets.has(target)).toBe(true);
    }

    // 同時攔截動態 import(...)、node: 模組與任何執行期 I/O 介面。
    expect(codeOnly).not.toMatch(/\bimport\s*\(/);
    expect(codeOnly).not.toMatch(/['"]node:/);
    expect(codeOnly).not.toMatch(/\bBun\./);
    expect(codeOnly).not.toMatch(/\bprocess\./);
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/\bspawnSync\b/);
    expect(codeOnly).not.toMatch(/\brequire\s*\(/);

    // 確認 Phase 1 純契約尚未接入 src/index.ts 或 src/cli.ts。
    const indexCode = stripTsComments(readFileSync(join('src', 'index.ts'), 'utf8'));
    const cliCode = stripTsComments(readFileSync(join('src', 'cli.ts'), 'utf8'));
    expect(indexCode).not.toMatch(/adapters\//);
    expect(cliCode).not.toMatch(/adapters\//);
  });

  test.skipIf(!NODE_STRIP_TYPES.supported)(
    'src/adapters/contract.ts executes cleanly under Node >= 22.6 strip-types',
    () => {
      const probeScript = [
        "import { normalizeAllowedHost, validateRepositoryPath, validateCheckIssuer, checkIssuerMatchesPolicy } from './src/adapters/contract.ts';",
        "const host = normalizeAllowedHost('GHES.CORP.EXAMPLE', ['ghes.corp.example']);",
        "const path = validateRepositoryPath('gitlab', 'acme-corp/_platform/billing-api');",
        "const issuer = validateCheckIssuer({ kind: 'github-app', forge: 'github', host: 'ghes.corp.example', appId: 42 }, { expectedForge: 'github', allowedHosts: ['ghes.corp.example'] });",
        "const matched = checkIssuerMatchesPolicy(issuer, { kind: 'github-app', forge: 'github', host: 'ghes.corp.example', appId: 42 }, ['ghes.corp.example']);",
        "const crossHost = checkIssuerMatchesPolicy(issuer, { kind: 'github-app', forge: 'github', host: 'github.com', appId: 42 }, ['github.com', 'ghes.corp.example']);",
        'console.log(JSON.stringify({ host, path, matched, crossHost }));',
      ].join('\n');

      const run = spawnSync('node', [...NODE_STRIP_TYPES.argsPrefix, '--input-type=module', '-e', probeScript], {
        encoding: 'utf8',
      });
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        host: 'ghes.corp.example',
        path: 'acme-corp/_platform/billing-api',
        matched: true,
        crossHost: false,
      });
    },
  );
});
