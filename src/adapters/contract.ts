// 檔案用途：定義零 I/O 的多平台 ForgeAdapter 契約、Schema v2 檢查簽發者（CheckIssuer）與嚴格主機／儲存庫路徑驗證器；所在層：配接器純契約層（不匯入至 src/index.ts）；主要關聯：docs/rfc-github-app-server-gate.md、docs/rfc-ghes-host.md、docs/rfc-gitlab-gitea-adapter.md、src/model.ts、src/policy.ts。
// Phase 1 純契約模組：依 AGENTS.md 與 RFC #22/#43 要求，在完成獨立信任邊界審查前不接入 src/index.ts 與任何既有執行路徑。
import {
  ASCII_LOGIN_RE,
  assertOwnKeys,
  hasInvisibleChars,
  InputError,
  integer,
  isPlainObject,
  type Snapshot,
} from '../model.ts';
import type { Policy } from '../policy.ts';

export const FORGE_KINDS = ['github', 'gitlab', 'gitea'] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

export type RevisionState = 'OPEN' | 'CLOSED' | 'MERGED';

export type RevisionIdentity = {
  readonly state: RevisionState;
  readonly draft: boolean;
  readonly head: string;
  readonly headBranch: string;
  readonly base: string;
  readonly baseBranch: string;
  readonly isCrossRepo: boolean;
  readonly mergeable: string;
  readonly mergeState: string;
  readonly mergeCommit?: string | null;
};

export type SnapshotCollectOptions = {
  readonly includeDependents: boolean;
  readonly asOfInstant?: number;
};

export type MergeHeadLockedResult = {
  readonly merged: boolean;
  readonly mergeCommit: string;
};

export interface ForgeAdapter {
  readonly kind: ForgeKind;
  readonly host: string;
  readRevision(target: string, number: number): RevisionIdentity;
  collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Snapshot;
  mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): MergeHeadLockedResult;
}

// Schema v2 檢查簽發者判別聯集：以明確平台與類型取代 Schema v1 的單一 appId，避免為 GitLab/Gitea 偽造整數 ID。
export type GitHubAppIssuer = {
  readonly kind: 'github-app';
  readonly forge: 'github';
  readonly appId: number;
  readonly slug?: string;
};

export type GitHubClassicIssuer = {
  readonly kind: 'github-classic';
  readonly forge: 'github';
  readonly creatorLogin: string | null;
};

export type GitLabJobIssuer = {
  readonly kind: 'gitlab-job';
  readonly forge: 'gitlab';
  readonly projectPath: string;
  readonly stage?: string;
};

export type GitLabExternalIssuer = {
  readonly kind: 'gitlab-external';
  readonly forge: 'gitlab';
  readonly issuerId: string;
};

export type GiteaStatusIssuer = {
  readonly kind: 'gitea-status';
  readonly forge: 'gitea';
  readonly creatorLogin: string | null;
};

export type CheckIssuer =
  | GitHubAppIssuer
  | GitHubClassicIssuer
  | GitLabJobIssuer
  | GitLabExternalIssuer
  | GiteaStatusIssuer;

const DEFAULT_ALLOWED_HOSTS = ['github.com'] as const;
const ASCII_CTRL_RE = /[\x00-\x1f\x7f]/;
const BARE_ASCII_HOST_RE = /^[A-Za-z0-9.-]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ALPHA_TLD_RE = /^[a-z]{2,63}$/;
const GITHUB_APP_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const SAFE_ASCII_IDENTIFIER_RE = /^[\x21-\x7e]+$/;

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_REPO_SEGMENT_LENGTH = 100;
const MAX_REPO_PATH_LENGTH = 255;
const MAX_GITLAB_SEGMENTS = 20;
const MAX_SLUG_LENGTH = 64;
const MAX_IDENTIFIER_LENGTH = 128;

// 封鎖本機迴路、link-local、反查網域與雲端 metadata 主機名稱，防止以 DNS 名稱繞過 IP 過濾造成 SSRF。
const RESERVED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);
const RESERVED_SUFFIX_HOSTS = [
  '.localhost',
  '.local',
  '.localdomain',
  '.metadata.google.internal',
  '.metadata.goog',
  '.instance-data',
  '.arpa',
] as const;

// 透過 switch 縮窄平台列舉，不使用非 const 的 `as` 型別斷言。
export function parseForgeKind(value: unknown, field = 'forge'): ForgeKind {
  switch (value) {
    case 'github':
    case 'gitlab':
    case 'gitea':
      return value;
    default:
      throw new InputError(field);
  }
}

function assertCleanString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || !value.length || value.length > maxLength) {
    throw new InputError(field);
  }
  // 拒絕前後空白、ASCII 控制字元與 Unicode 隱形／雙向控制字元，避免終端機或視覺偽裝。
  if (value.trim() !== value || ASCII_CTRL_RE.test(value) || hasInvisibleChars(value)) {
    throw new InputError(field);
  }
  return value;
}

function isReservedHost(host: string): boolean {
  if (RESERVED_EXACT_HOSTS.has(host)) return true;
  return RESERVED_SUFFIX_HOSTS.some((suffix) => host.endsWith(suffix));
}

function canonicalizeBareHost(raw: unknown, field: string): string {
  const text = assertCleanString(raw, field, MAX_HOST_LENGTH);
  // 必須先驗證純 ASCII 字元再轉小寫，擋下協定、連接埠、帳密、路徑、查詢、片段、萬用字元、IPv6、% 編碼與 Unicode 折疊字元（如 U+212A）。
  if (!BARE_ASCII_HOST_RE.test(text)) {
    throw new InputError(field);
  }
  const host = text.toLowerCase();
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    throw new InputError(field);
  }
  const labels = host.split('.');
  // 至少兩段且末段純字母 TLD：同時阻擋單段內網名稱與十進位／十六進位／八進位 IPv4 變形。
  if (labels.length < 2) {
    throw new InputError(field);
  }
  for (const label of labels) {
    if (!label.length || label.length > MAX_LABEL_LENGTH || !DNS_LABEL_RE.test(label)) {
      throw new InputError(field);
    }
    // 預設拒絕 punycode 標籤，防止同形異義網域偽裝。
    if (label.startsWith('xn--')) {
      throw new InputError(field);
    }
  }
  const tld = labels[labels.length - 1];
  if (!tld || !ALPHA_TLD_RE.test(tld)) {
    throw new InputError(field);
  }
  if (isReservedHost(host)) {
    throw new InputError(field);
  }
  // 以標準 URL 解析做第二層防線，確認轉為 https://<host> 後無預設外埠號、帳密、路徑正規化差異或 IP 轉換。
  let parsed: URL;
  try {
    parsed = new URL(`https://${host}`);
  } catch {
    throw new InputError(field);
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.hostname !== host
    || parsed.port !== ''
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.pathname !== '/'
    || parsed.search !== ''
    || parsed.hash !== ''
  ) {
    throw new InputError(field);
  }
  return host;
}

export function normalizeAllowedHost(
  raw: unknown,
  allowedHosts?: readonly string[],
  field = 'host',
): string {
  // 先驗證 allowlist 本身再比對輸入，避免設定檔夾帶萬用字元、IP 或非法主機時因輸入剛好為 github.com 而被悄悄放過。
  const normalizedAllowlist = new Set<string>();
  if (allowedHosts === undefined) {
    for (const host of DEFAULT_ALLOWED_HOSTS) {
      normalizedAllowlist.add(host);
    }
  } else {
    if (!Array.isArray(allowedHosts)) {
      throw new InputError(`${field}.allowedHosts`);
    }
    for (let i = 0; i < allowedHosts.length; i++) {
      if (!Object.hasOwn(allowedHosts, i)) {
        throw new InputError(`${field}.allowedHosts`);
      }
      normalizedAllowlist.add(canonicalizeBareHost(allowedHosts[i], `${field}.allowedHosts`));
    }
  }

  const normalized = canonicalizeBareHost(raw, field);
  if (!normalizedAllowlist.has(normalized)) {
    throw new InputError(field);
  }
  return normalized;
}

export function validateRepositoryPath(
  forge: ForgeKind,
  raw: unknown,
  field = 'repository',
): string {
  const kind = parseForgeKind(forge, `${field}.forge`);
  const path = assertCleanString(raw, field, MAX_REPO_PATH_LENGTH);
  // 拒絕反斜線與預先 URL 編碼（%），防止路徑穿越或雙重編碼繞過 API 路徑綁定。
  if (path.includes('\\') || path.includes('%') || path.startsWith('/') || path.endsWith('/')) {
    throw new InputError(field);
  }
  const segments = path.split('/');
  if (kind === 'github' || kind === 'gitea') {
    if (segments.length !== 2) {
      throw new InputError(field);
    }
    const owner = segments[0];
    const repo = segments[1];
    if (
      !owner
      || !repo
      || owner.length > MAX_REPO_SEGMENT_LENGTH
      || repo.length > MAX_REPO_SEGMENT_LENGTH
      || !GITHUB_OWNER_RE.test(owner)
      || !REPO_SEGMENT_RE.test(repo)
      || repo.includes('..')
      || repo.toLowerCase().endsWith('.git')
    ) {
      throw new InputError(field);
    }
    return path;
  }

  // GitLab 支援巢狀子群組（>= 2 段，上限 20 段），但逐段套用嚴格 ASCII 與無穿越／無 .git/.atom 後綴規則。
  if (segments.length < 2 || segments.length > MAX_GITLAB_SEGMENTS) {
    throw new InputError(field);
  }
  for (const segment of segments) {
    if (
      !segment
      || segment.length > MAX_REPO_SEGMENT_LENGTH
      || segment === '.'
      || segment === '..'
      || segment.includes('..')
      || !REPO_SEGMENT_RE.test(segment)
    ) {
      throw new InputError(field);
    }
    const lower = segment.toLowerCase();
    if (lower.endsWith('.git') || lower.endsWith('.atom')) {
      throw new InputError(field);
    }
  }
  return path;
}

function validateOptionalLogin(value: unknown, field: string): string | null {
  if (value === null) return null;
  const text = assertCleanString(value, field, MAX_IDENTIFIER_LENGTH);
  if (!ASCII_LOGIN_RE.test(text)) {
    throw new InputError(field);
  }
  return text.toLowerCase();
}

function validateSafeIdentifier(value: unknown, field: string, maxLength: number): string {
  const text = assertCleanString(value, field, maxLength);
  if (!SAFE_ASCII_IDENTIFIER_RE.test(text)) {
    throw new InputError(field);
  }
  return text;
}

function assertExpectedForge(actualForge: ForgeKind, expectedForge: ForgeKind | undefined, field: string): void {
  if (expectedForge !== undefined) {
    const normalizedExpected = parseForgeKind(expectedForge, `${field}.expectedForge`);
    if (actualForge !== normalizedExpected) {
      throw new InputError(`${field}.forge`);
    }
  }
}

export function validateCheckIssuer(
  value: unknown,
  expectedForge?: ForgeKind,
  field = 'issuer',
): CheckIssuer {
  if (!isPlainObject(value)) {
    throw new InputError(field);
  }
  // 先攔截 own __proto__，避免後續欄位檢查或序列化時受到原型污染影響。
  if (Object.hasOwn(value, '__proto__')) {
    throw new InputError(field);
  }
  const kind = value.kind;
  const forge = parseForgeKind(value.forge, `${field}.forge`);

  switch (kind) {
    case 'github-app': {
      assertOwnKeys(value, ['kind', 'forge', 'appId', 'slug'], `${field}.keys`);
      if (forge !== 'github') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, expectedForge, field);
      const appId = integer(value.appId, `${field}.appId`, 1);
      if (Object.hasOwn(value, 'slug')) {
        const rawSlug = assertCleanString(value.slug, `${field}.slug`, MAX_SLUG_LENGTH);
        if (!GITHUB_APP_SLUG_RE.test(rawSlug)) throw new InputError(`${field}.slug`);
        return { kind: 'github-app', forge: 'github', appId, slug: rawSlug.toLowerCase() };
      }
      return { kind: 'github-app', forge: 'github', appId };
    }
    case 'github-classic': {
      assertOwnKeys(value, ['kind', 'forge', 'creatorLogin'], `${field}.keys`);
      if (forge !== 'github') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, expectedForge, field);
      if (!Object.hasOwn(value, 'creatorLogin')) throw new InputError(`${field}.creatorLogin`);
      const creatorLogin = validateOptionalLogin(value.creatorLogin, `${field}.creatorLogin`);
      return { kind: 'github-classic', forge: 'github', creatorLogin };
    }
    case 'gitlab-job': {
      assertOwnKeys(value, ['kind', 'forge', 'projectPath', 'stage'], `${field}.keys`);
      if (forge !== 'gitlab') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, expectedForge, field);
      const projectPath = validateRepositoryPath('gitlab', value.projectPath, `${field}.projectPath`).toLowerCase();
      if (Object.hasOwn(value, 'stage')) {
        const stage = validateSafeIdentifier(value.stage, `${field}.stage`, MAX_IDENTIFIER_LENGTH);
        return { kind: 'gitlab-job', forge: 'gitlab', projectPath, stage };
      }
      return { kind: 'gitlab-job', forge: 'gitlab', projectPath };
    }
    case 'gitlab-external': {
      assertOwnKeys(value, ['kind', 'forge', 'issuerId'], `${field}.keys`);
      if (forge !== 'gitlab') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, expectedForge, field);
      const issuerId = validateSafeIdentifier(value.issuerId, `${field}.issuerId`, MAX_IDENTIFIER_LENGTH);
      return { kind: 'gitlab-external', forge: 'gitlab', issuerId };
    }
    case 'gitea-status': {
      assertOwnKeys(value, ['kind', 'forge', 'creatorLogin'], `${field}.keys`);
      if (forge !== 'gitea') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, expectedForge, field);
      if (!Object.hasOwn(value, 'creatorLogin')) throw new InputError(`${field}.creatorLogin`);
      const creatorLogin = validateOptionalLogin(value.creatorLogin, `${field}.creatorLogin`);
      return { kind: 'gitea-status', forge: 'gitea', creatorLogin };
    }
    default:
      throw new InputError(`${field}.kind`);
  }
}

// 嚴格比對檢查簽發者：拒絕跨平台或跨類型混用，且絕不將 null 視為萬用比對（修正 Schema v1 appId: null 寬鬆行為）。
export function checkIssuerMatchesPolicy(actual: CheckIssuer, expected: CheckIssuer): boolean {
  const validActual = validateCheckIssuer(actual, undefined, 'actualIssuer');
  const validExpected = validateCheckIssuer(expected, undefined, 'expectedIssuer');

  if (validActual.kind !== validExpected.kind || validActual.forge !== validExpected.forge) {
    return false;
  }

  switch (validExpected.kind) {
    case 'github-app': {
      if (validActual.kind !== 'github-app') return false;
      if (validActual.appId !== validExpected.appId) return false;
      if (validExpected.slug !== undefined && validActual.slug !== validExpected.slug) {
        return false;
      }
      return true;
    }
    case 'github-classic': {
      if (validActual.kind !== 'github-classic') return false;
      return validActual.creatorLogin === validExpected.creatorLogin;
    }
    case 'gitlab-job': {
      if (validActual.kind !== 'gitlab-job') return false;
      if (validActual.projectPath !== validExpected.projectPath) return false;
      if (validExpected.stage !== undefined && validActual.stage !== validExpected.stage) {
        return false;
      }
      return true;
    }
    case 'gitlab-external': {
      if (validActual.kind !== 'gitlab-external') return false;
      return validActual.issuerId === validExpected.issuerId;
    }
    case 'gitea-status': {
      if (validActual.kind !== 'gitea-status') return false;
      return validActual.creatorLogin === validExpected.creatorLogin;
    }
  }
}

// Schema v1 -> v2 橋接輔助：禁止為 GitLab/Gitea 接受整數 appId，也禁止在 GitLab 上將模糊的 null 猜測為原生 job 或外部狀態。
export function checkIssuerFromLegacyAppId(
  forge: ForgeKind,
  appId: number | null,
  field = 'appId',
): CheckIssuer {
  const kind = parseForgeKind(forge, `${field}.forge`);
  if (kind === 'github') {
    if (appId === null) {
      return { kind: 'github-classic', forge: 'github', creatorLogin: null };
    }
    return { kind: 'github-app', forge: 'github', appId: integer(appId, field, 1) };
  }
  if (kind === 'gitea') {
    if (appId !== null) {
      throw new InputError(field);
    }
    return { kind: 'gitea-status', forge: 'gitea', creatorLogin: null };
  }
  // GitLab 無法從單一 null 區分原生 pipeline job 與外部 commit status，且不具 GitHub App 整數 ID，一律 fail closed。
  throw new InputError(field);
}
