// 檔案用途：驗證 src/adapters/contract.ts 的主機白名單、多平台儲存庫路徑、Schema v2 檢查簽發者、零 I/O 邊界與 Node strip-types 相容性；所在層：單元測試；主要關聯：src/adapters/contract.ts、docs/rfc-github-app-server-gate.md。
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkIssuerFromLegacyAppId,
  checkIssuerMatchesPolicy,
  FORGE_KINDS,
  normalizeAllowedHost,
  parseForgeKind,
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

describe('parseForgeKind', () => {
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
    expectInputError(() => normalizeAllowedHost('ghes.example.internal'), 'host');
    expectInputError(() => normalizeAllowedHost('gitlab.com'), 'host');
    expectInputError(() => normalizeAllowedHost('gitea.example.internal'), 'host');
  });

  test('enforces explicit allowedHosts and rejects wildcards or unlisted hosts', () => {
    const enterpriseHosts = ['ghes.example.internal', 'GITLAB.EXAMPLE.INTERNAL', 'gitea.acme.corp'];
    expect(normalizeAllowedHost('ghes.example.internal', enterpriseHosts)).toBe('ghes.example.internal');
    expect(normalizeAllowedHost('GHES.Example.Internal', enterpriseHosts)).toBe('ghes.example.internal');
    expect(normalizeAllowedHost('gitlab.example.internal', enterpriseHosts)).toBe('gitlab.example.internal');
    expect(normalizeAllowedHost('gitea.acme.corp', enterpriseHosts)).toBe('gitea.acme.corp');

    // 明示 allowlist 不含 github.com 時，連 github.com 也必須拒絕。
    expectInputError(() => normalizeAllowedHost('github.com', enterpriseHosts), 'host');
    expectInputError(() => normalizeAllowedHost('other.example.internal', enterpriseHosts), 'host');
    expectInputError(() => normalizeAllowedHost('github.com', []), 'host');

    // 萬用字元主機無論出現在輸入或 allowlist 都必須拒絕。
    expectInputError(() => normalizeAllowedHost('sub.example.internal', ['*.example.internal']), 'host.allowedHosts');
    expectInputError(() => normalizeAllowedHost('github.com', ['*']), 'host.allowedHosts');
    expectInputError(() => normalizeAllowedHost('*.github.com', ['github.com']), 'host');
  });

  test('rejects schemes, ports, userinfo, paths, queries, fragments, IP literals, loopback, metadata, punycode, and invisibles', () => {
    const invalidHosts = [
      '',
      '   ',
      ' github.com',
      'github.com ',
      'https://github.com',
      'http://github.com',
      'github.com:443',
      'ghes.example.internal:8443',
      'user@github.com',
      'user:pass@github.com',
      'github.com/acme/app',
      'github.com\\acme',
      'github.com?x=1',
      'github.com#frag',
      'git%68ub.com',
      'ghes%2eexample.internal',
      'github.com.',
      '.github.com',
      'a..b.com',
      '-bad.example.internal',
      'bad-.example.internal',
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
      '1.0.0.127.in-addr.arpa',
      'xn--gthub-8sa.com',
      'git\u212aub.com',
      '\u200bgithub.com',
      'github.com\u202e',
      'github.com\n',
    ];

    for (const candidate of invalidHosts) {
      expectInputError(() => normalizeAllowedHost(candidate), 'host');
      // 即使呼叫端誤將危險主機塞入 allowedHosts，也必須 fail closed。
      expectInputError(() => normalizeAllowedHost(candidate, [candidate]), 'host.allowedHosts');
    }

    // 稀疏陣列不可繞過 allowlist 驗證。
    const sparse: string[] = [];
    sparse[1] = 'github.com';
    expectInputError(() => normalizeAllowedHost('github.com', sparse), 'host.allowedHosts');
  });
});

describe('validateRepositoryPath', () => {
  test('enforces strict 2-segment owner/repo for GitHub and Gitea', () => {
    for (const forge of ['github', 'gitea'] as const) {
      expect(validateRepositoryPath(forge, 'acme-corp/billing-api')).toBe('acme-corp/billing-api');
      expect(validateRepositoryPath(forge, 'a/b')).toBe('a/b');
      expect(validateRepositoryPath(forge, 'Acme-Corp/Service_1.2-rc')).toBe('Acme-Corp/Service_1.2-rc');

      const invalid = [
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
        'acme-corp/billing-api.git',
        'acme-corp/billing-api.GIT',
        'acme-corp/billing-api.',
        'acme-corp%2Fbilling-api',
        'acme-corp/%2e%2e',
        'acme-corp\\billing-api',
        '-acme/billing-api',
        'acme_/billing-api',
        'acme-corp/\u200bbilling-api',
        'acme-corp/billing-api\u202e',
        'acme-corp/billing-api\n',
        'acmë/billing-api',
      ];
      for (const candidate of invalid) {
        expectInputError(() => validateRepositoryPath(forge, candidate), 'repository');
      }
    }
  });

  test('supports >= 2 segment subgroups for GitLab while rejecting traversal, encoding, .git, and invisibles', () => {
    expect(validateRepositoryPath('gitlab', 'acme-corp/billing-api')).toBe('acme-corp/billing-api');
    expect(validateRepositoryPath('gitlab', 'acme-corp/platform/billing-api')).toBe('acme-corp/platform/billing-api');
    expect(validateRepositoryPath('gitlab', 'acme_corp/platform/edge/v2/billing-api')).toBe(
      'acme_corp/platform/edge/v2/billing-api',
    );

    const tooDeep = Array.from({ length: 21 }, (_, idx) => `g${idx}`).join('/');
    const invalidGitLab = [
      '',
      'acme-corp',
      '/acme-corp/platform/app',
      'acme-corp/platform/app/',
      'acme-corp//platform/app',
      'acme-corp/./app',
      'acme-corp/../app',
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
  test('validates all five Schema v2 CheckIssuer variants and normalizes ASCII identity fields', () => {
    expect(validateCheckIssuer({ kind: 'github-app', forge: 'github', appId: 15368 }, 'github')).toEqual({
      kind: 'github-app',
      forge: 'github',
      appId: 15368,
    });
    expect(
      validateCheckIssuer({ kind: 'github-app', forge: 'github', appId: 15368, slug: 'GitHub-Actions' }, 'github'),
    ).toEqual({
      kind: 'github-app',
      forge: 'github',
      appId: 15368,
      slug: 'github-actions',
    });
    expect(validateCheckIssuer({ kind: 'github-classic', forge: 'github', creatorLogin: null }, 'github')).toEqual({
      kind: 'github-classic',
      forge: 'github',
      creatorLogin: null,
    });
    expect(
      validateCheckIssuer({ kind: 'github-classic', forge: 'github', creatorLogin: 'CI-Bot[bot]' }, 'github'),
    ).toEqual({
      kind: 'github-classic',
      forge: 'github',
      creatorLogin: 'ci-bot[bot]',
    });
    expect(
      validateCheckIssuer(
        { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'Acme-Corp/Platform/Billing-Api', stage: 'verify' },
        'gitlab',
      ),
    ).toEqual({
      kind: 'gitlab-job',
      forge: 'gitlab',
      projectPath: 'acme-corp/platform/billing-api',
      stage: 'verify',
    });
    expect(
      validateCheckIssuer({ kind: 'gitlab-external', forge: 'gitlab', issuerId: 'external-scanner' }, 'gitlab'),
    ).toEqual({
      kind: 'gitlab-external',
      forge: 'gitlab',
      issuerId: 'external-scanner',
    });
    expect(validateCheckIssuer({ kind: 'gitea-status', forge: 'gitea', creatorLogin: null }, 'gitea')).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      creatorLogin: null,
    });
    expect(validateCheckIssuer({ kind: 'gitea-status', forge: 'gitea', creatorLogin: 'Drone-CI' }, 'gitea')).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      creatorLogin: 'drone-ci',
    });
  });

  test('rejects missing/extra own keys, own __proto__, invalid appId, invisible/bidi chars, and cross-forge spoofing', () => {
    const protoFromJson: unknown = JSON.parse(
      '{"kind":"github-app","forge":"github","appId":15368,"__proto__":{"polluted":true}}',
    );
    const nonEnumProto: Record<string, unknown> = { kind: 'github-app', forge: 'github', appId: 15368 };
    Object.defineProperty(nonEnumProto, '__proto__', { value: { polluted: true }, enumerable: false });

    const invalidIssuers: unknown[] = [
      null,
      undefined,
      'github-app',
      [],
      new Date(),
      protoFromJson,
      nonEnumProto,
      // 缺少必要欄位或夾帶多餘／undefined 欄位
      { kind: 'github-app', forge: 'github' },
      { kind: 'github-app', forge: 'github', appId: 15368, extra: true },
      { kind: 'github-app', forge: 'github', appId: 15368, slug: undefined },
      { kind: 'github-classic', forge: 'github' },
      { kind: 'github-classic', forge: 'github', creatorLogin: null, appId: 15368 },
      { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/app', appId: 15368 },
      { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/app', stage: undefined },
      { kind: 'gitlab-external', forge: 'gitlab' },
      { kind: 'gitea-status', forge: 'gitea' },
      // 非正整數／非安全整數 appId
      { kind: 'github-app', forge: 'github', appId: 0 },
      { kind: 'github-app', forge: 'github', appId: -1 },
      { kind: 'github-app', forge: 'github', appId: 15368.5 },
      { kind: 'github-app', forge: 'github', appId: Number.NaN },
      { kind: 'github-app', forge: 'github', appId: Number.POSITIVE_INFINITY },
      { kind: 'github-app', forge: 'github', appId: Number.MAX_SAFE_INTEGER + 1 },
      { kind: 'github-app', forge: 'github', appId: '15368' },
      { kind: 'github-app', forge: 'github', appId: null },
      // 隱形／雙向／控制字元
      { kind: 'github-app', forge: 'github', appId: 15368, slug: '\u200bactions' },
      { kind: 'github-classic', forge: 'github', creatorLogin: 'bot\u202e' },
      { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/\u200bapp' },
      { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/app', stage: 'test\n' },
      { kind: 'gitlab-external', forge: 'gitlab', issuerId: 'ci\u200b-bot' },
      { kind: 'gitlab-external', forge: 'gitlab', issuerId: '   ' },
      { kind: 'gitea-status', forge: 'gitea', creatorLogin: 'ci\u202ebot' },
      // 跨平台偽造組合
      { kind: 'github-app', forge: 'gitlab', appId: 15368 },
      { kind: 'github-app', forge: 'gitea', appId: 15368 },
      { kind: 'github-classic', forge: 'gitea', creatorLogin: null },
      { kind: 'gitlab-job', forge: 'github', projectPath: 'acme-corp/app' },
      { kind: 'gitlab-external', forge: 'github', issuerId: 'external-ci' },
      { kind: 'gitea-status', forge: 'github', creatorLogin: null },
      { kind: 'unknown-kind', forge: 'github' },
    ];

    for (const candidate of invalidIssuers) {
      expectInputError(() => validateCheckIssuer(candidate), 'issuer');
    }

    // 即使物件本身合法，若與目標平台 expectedForge 不符也必須 fail closed。
    expectInputError(
      () => validateCheckIssuer({ kind: 'github-app', forge: 'github', appId: 15368 }, 'gitlab'),
      'issuer.forge',
    );
    expectInputError(
      () => validateCheckIssuer({ kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/app' }, 'github'),
      'issuer.forge',
    );
  });

  test('enforces exact issuer pinning without cross-forge confusion or null wildcarding', () => {
    const ghActions: CheckIssuer = { kind: 'github-app', forge: 'github', appId: 15368, slug: 'github-actions' };
    const ghActionsNoSlug: CheckIssuer = { kind: 'github-app', forge: 'github', appId: 15368 };
    const ghOtherApp: CheckIssuer = { kind: 'github-app', forge: 'github', appId: 99999, slug: 'other-app' };
    const ghClassicNull: CheckIssuer = { kind: 'github-classic', forge: 'github', creatorLogin: null };
    const ghClassicBot: CheckIssuer = { kind: 'github-classic', forge: 'github', creatorLogin: 'ci-bot' };
    const glJob: CheckIssuer = {
      kind: 'gitlab-job',
      forge: 'gitlab',
      projectPath: 'acme-corp/platform/billing-api',
      stage: 'test',
    };
    const glJobNoStage: CheckIssuer = {
      kind: 'gitlab-job',
      forge: 'gitlab',
      projectPath: 'Acme-Corp/Platform/Billing-Api',
    };
    const glExternal: CheckIssuer = { kind: 'gitlab-external', forge: 'gitlab', issuerId: 'ci-bot' };
    const giteaNull: CheckIssuer = { kind: 'gitea-status', forge: 'gitea', creatorLogin: null };
    const giteaBot: CheckIssuer = { kind: 'gitea-status', forge: 'gitea', creatorLogin: 'ci-bot' };

    // 精準匹配
    expect(checkIssuerMatchesPolicy(ghActions, ghActions)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghActions, ghActionsNoSlug)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghClassicNull)).toBe(true);
    expect(checkIssuerMatchesPolicy(ghClassicBot, { kind: 'github-classic', forge: 'github', creatorLogin: 'CI-Bot' })).toBe(true);
    expect(checkIssuerMatchesPolicy(glJob, glJob)).toBe(true);
    expect(checkIssuerMatchesPolicy(glJob, glJobNoStage)).toBe(true);
    expect(checkIssuerMatchesPolicy(glExternal, glExternal)).toBe(true);
    expect(checkIssuerMatchesPolicy(giteaNull, giteaNull)).toBe(true);
    expect(checkIssuerMatchesPolicy(giteaBot, giteaBot)).toBe(true);

    // 選擇性限定條件（slug / stage）一旦寫入政策就不可被缺少或不同值滿足
    expect(checkIssuerMatchesPolicy(ghActionsNoSlug, ghActions)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghOtherApp, ghActionsNoSlug)).toBe(false);
    expect(checkIssuerMatchesPolicy(glJobNoStage, glJob)).toBe(false);
    expect(
      checkIssuerMatchesPolicy(
        { kind: 'gitlab-job', forge: 'gitlab', projectPath: 'acme-corp/platform/billing-api', stage: 'deploy' },
        glJob,
      ),
    ).toBe(false);

    // null 絕不可作為萬用字元（雙向皆必須為 false）
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghClassicBot)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghClassicBot, ghClassicNull)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaNull, giteaBot)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaBot, giteaNull)).toBe(false);

    // 絕不跨類型／跨平台放行
    expect(checkIssuerMatchesPolicy(glJob, ghActionsNoSlug)).toBe(false);
    expect(checkIssuerMatchesPolicy(glExternal, glJobNoStage)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghClassicNull, ghActionsNoSlug)).toBe(false);
    expect(checkIssuerMatchesPolicy(ghActions, ghClassicNull)).toBe(false);
    expect(checkIssuerMatchesPolicy(giteaBot, ghClassicBot)).toBe(false);
    expect(checkIssuerMatchesPolicy(glExternal, { kind: 'gitlab-external', forge: 'gitlab', issuerId: '*' })).toBe(false);
  });

  test('bridges Schema v1 legacy appId without fabricating non-GitHub integer IDs', () => {
    expect(checkIssuerFromLegacyAppId('github', 15368)).toEqual({
      kind: 'github-app',
      forge: 'github',
      appId: 15368,
    });
    expect(checkIssuerFromLegacyAppId('github', null)).toEqual({
      kind: 'github-classic',
      forge: 'github',
      creatorLogin: null,
    });
    expect(checkIssuerFromLegacyAppId('gitea', null)).toEqual({
      kind: 'gitea-status',
      forge: 'gitea',
      creatorLogin: null,
    });

    // GitLab / Gitea 不可偽造 GitHub 整數 appId；GitLab 亦不可從模糊的 null 猜測原生 job 或外部狀態。
    expectInputError(() => checkIssuerFromLegacyAppId('gitlab', 15368), 'appId');
    expectInputError(() => checkIssuerFromLegacyAppId('gitlab', null), 'appId');
    expectInputError(() => checkIssuerFromLegacyAppId('gitea', 15368), 'appId');
    expectInputError(() => checkIssuerFromLegacyAppId('github', 0), 'appId');
  });
});

describe('architectural & runtime compatibility contracts', () => {
  test('src/adapters/contract.ts performs zero I/O and is not imported by src/index.ts', () => {
    const contractPath = join('src', 'adapters', 'contract.ts');
    const raw = readFileSync(contractPath, 'utf8');
    const firstFiveLines = raw.split('\n').slice(0, 5).join('\n');
    expect(firstFiveLines).toContain('檔案用途：');

    const codeOnly = stripTsComments(raw);
    const imports = [
      ...codeOnly.matchAll(/(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"]([^'"]+)['"]/g),
    ].map((m) => m[1]);

    const allowedTargets = new Set(['../model.ts', '../policy.ts']);
    for (const target of imports) {
      expect(target !== undefined && allowedTargets.has(target)).toBe(true);
    }

    expect(codeOnly).not.toMatch(/['"]node:/);
    expect(codeOnly).not.toMatch(/\bBun\./);
    expect(codeOnly).not.toMatch(/\bprocess\./);
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/\bspawnSync\b/);
    expect(codeOnly).not.toMatch(/\brequire\s*\(/);

    // 確認 Phase 1 純契約尚未接入 src/index.ts。
    const indexCode = stripTsComments(readFileSync(join('src', 'index.ts'), 'utf8'));
    expect(indexCode).not.toMatch(/adapters\//);
  });

  test('src/adapters/contract.ts executes cleanly under Node >= 22.6 strip-types', () => {
    const versionProbe = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
    if (versionProbe.status !== 0) return;

    const parts = versionProbe.stdout.trim().split('.').map((part) => Number(part));
    const major = parts[0] ?? 0;
    const minor = parts[1] ?? 0;
    if (major < 22 || (major === 22 && minor < 6)) return;

    const probeScript = [
      "import { normalizeAllowedHost, validateRepositoryPath, validateCheckIssuer, checkIssuerMatchesPolicy } from './src/adapters/contract.ts';",
      "const host = normalizeAllowedHost('GHES.EXAMPLE.INTERNAL', ['ghes.example.internal']);",
      "const path = validateRepositoryPath('gitlab', 'acme-corp/platform/billing-api');",
      "const issuer = validateCheckIssuer({ kind: 'github-app', forge: 'github', appId: 15368 }, 'github');",
      "const matched = checkIssuerMatchesPolicy(issuer, { kind: 'github-app', forge: 'github', appId: 15368 });",
      'console.log(JSON.stringify({ host, path, matched }));',
    ].join('\n');

    const run = spawnSync('node', ['--input-type=module', '-e', probeScript], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({
      host: 'ghes.example.internal',
      path: 'acme-corp/platform/billing-api',
      matched: true,
    });
  });
});
