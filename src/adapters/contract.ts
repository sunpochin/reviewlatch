// 檔案用途：定義零 I/O 的多平台 ForgeAdapter 契約、Schema v2 檢查簽發者（CheckIssuer）與嚴格主機／儲存庫路徑驗證器；所在層：配接器純契約層（不匯入至 src/index.ts）；主要關聯：docs/rfc-github-app-server-gate.md、docs/rfc-ghes-host.md、docs/rfc-gitlab-gitea-adapter.md、src/model.ts、src/policy.ts。
// Phase 1 純契約模組：依 AGENTS.md 與 RFC #22/#43 要求，在完成獨立信任邊界審查前不接入 src/index.ts、src/cli.ts 或任何既有執行路徑。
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

// 跨 GitHub App、GitLab 與 Gitea 共用之零寬／不可見字元剝除與純文字 Codex 失敗／配額耗盡偵測正則。
export const INVISIBLE_STRIP_RE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
export const CODEX_ISSUE_FAILURE_RE =
  /reached your Codex usage limit|(?:quota|usage|rate)\s+limit(?:s)?\s+(?:has\s+been\s+|have\s+been\s+)?(?:reached|exceeded)|(?:unable|could not|failed) to (?:complete|perform|generate) (?:the |this )?(?:code )?review|code review (?:was )?(?:skipped|aborted|failed|incomplete)/i;

// 允許 GitHub EMU、GitLab 與 Gitea 常見含 '_' 或 '.' 的帳號識別（避免非白名單參與者癱瘓快照蒐集），同時阻絕空白、不可見字元與 ASCII 控制字元。
export function normalizeParticipantLogin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.length || hasInvisibleChars(trimmed) || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
}

export class ForgeContractError extends Error {
  // 顯式宣告欄位而非使用建構子參數屬性，確保 Node >= 22.6 strip-types 原生相容。
  public readonly forge: ForgeKind;
  public readonly field: string;
  constructor(forge: ForgeKind, field: string, message?: string) {
    super(message ?? `${forge} contract violation: ${field}`);
    this.name = 'ForgeContractError';
    this.forge = forge;
    this.field = field;
  }
}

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

export interface ForgeReader {
  readonly kind: ForgeKind;
  readonly host: string;
  readRevision(target: string, number: number): RevisionIdentity;
  collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Snapshot;
}

// 將唯讀 ForgeReader 與 CLI 專用 mergeHeadLocked 寫入介面分離，確保伺服器端 Gate-Only App 在型別層面不可觸及合併端點。
export interface ForgeAdapter extends ForgeReader {
  mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): MergeHeadLockedResult;
}

// 供使用非同步 StrictHttpClient 的伺服器端 Gate Worker 與 GitLab / Gitea HTTP 配接器實作；同樣維持唯讀 AsyncForgeReader 與寫入 AsyncForgeAdapter 隔離。
export interface AsyncForgeReader {
  readonly kind: ForgeKind;
  readonly host: string;
  readRevision(target: string, number: number): Promise<RevisionIdentity>;
  collectSnapshot(
    target: string,
    number: number,
    policy: Policy | null,
    opts: SnapshotCollectOptions,
  ): Promise<Snapshot>;
}

export interface AsyncForgeAdapter extends AsyncForgeReader {
  mergeHeadLocked(
    target: string,
    number: number,
    expectedHead: string,
    method: Policy['mergeMethod'],
  ): Promise<MergeHeadLockedResult>;
}

// Schema v2 檢查簽發者判別聯集：同時綁定 forge 與規範化實例 host，避免 GHES 與 github.com 的相同 appId（例如 appId: 42）跨實例誤配，也避免為 GitLab/Gitea 偽造整數 ID。
export type GitHubAppIssuer = {
  readonly kind: 'github-app';
  readonly forge: 'github';
  readonly host: string;
  readonly appId: number;
  readonly slug?: string;
};

export type GitHubClassicIssuer = {
  readonly kind: 'github-classic';
  readonly forge: 'github';
  readonly host: string;
  readonly creatorLogin: string | null;
};

export type GitLabJobIssuer = {
  readonly kind: 'gitlab-job';
  readonly forge: 'gitlab';
  readonly host: string;
  readonly projectPath: string;
  readonly stage?: string;
};

export type GitLabExternalIssuer = {
  readonly kind: 'gitlab-external';
  readonly forge: 'gitlab';
  readonly host: string;
  readonly issuerId: string;
};

export type GiteaStatusIssuer = {
  readonly kind: 'gitea-status';
  readonly forge: 'gitea';
  readonly host: string;
  readonly creatorLogin: string | null;
};

export type CheckIssuer =
  | GitHubAppIssuer
  | GitHubClassicIssuer
  | GitLabJobIssuer
  | GitLabExternalIssuer
  | GiteaStatusIssuer;

// 支援以各平台分開配置允許主機（避免多平台策略讓 gitlab-job 誤用 github.com），同時向下相容單一字串陣列。
// 當呼叫端明確傳入 AllowedHostsByForge 物件時，省略或設為 undefined 的平台鍵一律視為空清單（fail closed 拒絕該平台），不會退回公有 SaaS 預設值。
export type AllowedHostsByForge = {
  readonly github?: readonly string[];
  readonly gitlab?: readonly string[];
  readonly gitea?: readonly string[];
};

export type AllowedHostsInput = readonly string[] | AllowedHostsByForge;

export type ValidateCheckIssuerOptions = {
  readonly expectedForge?: ForgeKind;
  readonly allowedHosts?: AllowedHostsInput;
  readonly expectedHost?: string;
  readonly field?: string;
};

const DEFAULT_ALLOWED_HOSTS = ['github.com'] as const;
const DEFAULT_GITLAB_ALLOWED_HOSTS = ['gitlab.com'] as const;
const ASCII_CTRL_RE = /[\x00-\x1f\x7f]/;
const BARE_ASCII_HOST_RE = /^[A-Za-z0-9.-]+$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const ALPHA_TLD_RE = /^[a-z]{2,63}$/;
const DECIMAL_OCTET_RE = /^\d{1,3}$/;
const OCTAL_OCTET_RE = /^0+[0-7]{1,3}$/;
const HEX_OCTET_RE = /^0x0*[0-9a-f]{1,2}$/;
const GITHUB_APP_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// GitHub 支援一般帳號與 EMU（含底線，例如 alice_acme），但首尾必須為英數且不含點號。
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/;
// Gitea 組織與帳號可含底線與點號（首尾須為英數，且額外阻擋 .. 與 .git）。
const GITEA_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;
// GitHub / Gitea 儲存庫名稱合法允許前導點號或底線（如 acme/.github、acme/_site），但禁止前導連字號與結尾點號。
const REPO_NAME_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
// GitLab 路徑區段允許前導底線（如 acme-corp/_platform/_tooling），禁止前導點號或連字號（避免與 /-/ 衝突）與結尾點號。
const GITLAB_SEGMENT_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?$/;
const SAFE_ASCII_IDENTIFIER_RE = /^[\x21-\x7e]+$/;

const MAX_HOST_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;
const MAX_REPO_SEGMENT_LENGTH = 100;
const MAX_REPO_PATH_LENGTH = 255;
const MAX_GITLAB_SEGMENTS = 20;
const MAX_SLUG_LENGTH = 64;
const MAX_IDENTIFIER_LENGTH = 128;

// 僅為純零 I/O 的語法層防禦（封鎖已知本機迴路、Kubernetes 服務、雲端 metadata、.internal 與常見萬用 DNS IP 反射服務）；
// 零 I/O 契約無法阻止 DNS rebinding 或私有 IP 解析，Phase 3 執行期配接器必須額外實作連線前解析 IP 檢查與 socket IP 釘選。
const RESERVED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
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
]);
const RESERVED_SUFFIX_HOSTS = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.ec2.internal',
  '.compute.internal',
  '.svc',
  '.cluster.local',
  '.metadata.google.internal',
  '.metadata.goog',
  '.instance-data',
  '.arpa',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.lvh.me',
  '.localtest.me',
  '.traefik.me',
  '.localhost.direct',
  '.vcap.me',
  '.1u.ms',
  '.lacolhost.com',
] as const;
const HEX8_IPV4_LABEL_RE = /^[0-9a-f]{8}$/;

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

function isIpv4OctetLabel(label: string): boolean {
  if (DECIMAL_OCTET_RE.test(label)) return Number(label) <= 255;
  if (OCTAL_OCTET_RE.test(label)) return Number.parseInt(label, 8) <= 255;
  return HEX_OCTET_RE.test(label);
}

function hasEmbeddedIpv4Quad(labels: readonly string[]): boolean {
  // 偵測四個連續十進位／八進位／十六進位 IPv4 八位元標籤（例如 169.254.169.254.nip.io 或自架萬用 DNS IP 反射主機）。
  let run = 0;
  for (const label of labels) {
    if (isIpv4OctetLabel(label)) {
      run += 1;
      if (run >= 4) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

function hasDashedOrHexIpv4Label(labels: readonly string[]): boolean {
  // 攔截單一標籤以連字號編碼四段 IPv4（如 127-0-0-1.traefik.me、ip-169-254-169-254.custom.example）或 8 位元十六進位 IPv4（如 7f000001.1u.ms）。
  for (const label of labels) {
    if (HEX8_IPV4_LABEL_RE.test(label)) {
      return true;
    }
    const parts = label.split('-');
    if (parts.length >= 4) {
      let run = 0;
      for (const part of parts) {
        if (isIpv4OctetLabel(part)) {
          run += 1;
          if (run >= 4) return true;
        } else {
          run = 0;
        }
      }
    }
  }
  return false;
}

function isReservedHost(host: string, labels: readonly string[]): boolean {
  if (RESERVED_EXACT_HOSTS.has(host)) return true;
  if (RESERVED_SUFFIX_HOSTS.some((suffix) => host.endsWith(suffix))) return true;
  return hasEmbeddedIpv4Quad(labels) || hasDashedOrHexIpv4Label(labels);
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
  if (isReservedHost(host, labels)) {
    throw new InputError(field);
  }
  // 以標準 URL 解析做第二層語法防線，確認轉為 https://<host> 後無預設外埠號、帳密、路徑正規化差異或 IP 轉換。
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

function buildValidatedAllowlist(
  allowedHosts: readonly string[] | undefined,
  defaults: readonly string[],
  field: string,
): Set<string> {
  // 先驗證 allowlist 本身（含稀疏陣列與保留域檢查），避免設定檔夾帶異常主機時因輸入剛好為預設值而被悄悄放過。
  const normalizedAllowlist = new Set<string>();
  if (allowedHosts === undefined) {
    for (const host of defaults) {
      normalizedAllowlist.add(host);
    }
    return normalizedAllowlist;
  }
  if (!Array.isArray(allowedHosts)) {
    throw new InputError(`${field}.allowedHosts`);
  }
  for (let i = 0; i < allowedHosts.length; i++) {
    if (!Object.hasOwn(allowedHosts, i)) {
      throw new InputError(`${field}.allowedHosts`);
    }
    normalizedAllowlist.add(canonicalizeBareHost(allowedHosts[i], `${field}.allowedHosts`));
  }
  return normalizedAllowlist;
}

// 純零 I/O 嚴格主機白名單與語法檢查；執行期網路連線仍須由配接器實作解析 IP 驗證與 socket 釘選以防 DNS rebinding。
export function normalizeAllowedHost(
  raw: unknown,
  allowedHosts?: readonly string[],
  field = 'host',
): string {
  const normalizedAllowlist = buildValidatedAllowlist(allowedHosts, DEFAULT_ALLOWED_HOSTS, field);
  const normalized = canonicalizeBareHost(raw, field);
  if (!normalizedAllowlist.has(normalized)) {
    throw new InputError(field);
  }
  return normalized;
}

function defaultAllowedHostsForForge(forge: ForgeKind): readonly string[] | null {
  switch (forge) {
    case 'github':
      return DEFAULT_ALLOWED_HOSTS;
    case 'gitlab':
      return DEFAULT_GITLAB_ALLOWED_HOSTS;
    case 'gitea':
      // Gitea 無單一官方公有主機，未顯式提供 allowedHosts 時一律 fail closed。
      return null;
  }
}

function resolveAllowedHostsForForge(
  forge: ForgeKind,
  allowedHosts: AllowedHostsInput | undefined,
  field: string,
): readonly string[] | undefined {
  if (allowedHosts === undefined || Array.isArray(allowedHosts)) {
    return allowedHosts;
  }
  if (!isPlainObject(allowedHosts) || Object.hasOwn(allowedHosts, '__proto__')) {
    throw new InputError(`${field}.allowedHosts`);
  }
  assertOwnKeys(allowedHosts, FORGE_KINDS, `${field}.allowedHosts`);
  // 預先驗證所有已宣告平台的清單，確保即使閒置平台含非法主機也會立即 fail closed。
  for (const key of FORGE_KINDS) {
    if (!Object.hasOwn(allowedHosts, key)) continue;
    const entry = allowedHosts[key];
    if (entry !== undefined) {
      if (!Array.isArray(entry)) {
        throw new InputError(`${field}.allowedHosts.${key}`);
      }
      buildValidatedAllowlist(entry, [], `${field}.allowedHosts.${key}`);
    }
  }
  const selected = allowedHosts[forge];
  if (selected !== undefined && !Array.isArray(selected)) {
    throw new InputError(`${field}.allowedHosts.${forge}`);
  }
  // 呼叫端既已傳入明確的平台映射表，未列出的平台必須視為空清單拒絕，絕不靜默退回 github.com / gitlab.com 公有預設值。
  return selected ?? [];
}

function normalizeIssuerHost(
  forge: ForgeKind,
  rawHost: unknown,
  allowedHosts: AllowedHostsInput | undefined,
  expectedHost: string | undefined,
  field: string,
): string {
  const scopedAllowed = resolveAllowedHostsForForge(forge, allowedHosts, field);
  const effectiveAllowed = scopedAllowed ?? defaultAllowedHostsForForge(forge);
  if (effectiveAllowed === null) {
    throw new InputError(`${field}.allowedHosts`);
  }
  const normalizedHost = normalizeAllowedHost(rawHost, effectiveAllowed, `${field}.host`);
  if (expectedHost !== undefined) {
    const normalizedExpected = normalizeAllowedHost(expectedHost, effectiveAllowed, `${field}.expectedHost`);
    if (normalizedHost !== normalizedExpected) {
      throw new InputError(`${field}.host`);
    }
  }
  return normalizedHost;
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
    if (!owner || !repo || owner.length > MAX_REPO_SEGMENT_LENGTH || repo.length > MAX_REPO_SEGMENT_LENGTH) {
      throw new InputError(field);
    }
    const ownerValid = kind === 'github'
      ? GITHUB_OWNER_RE.test(owner)
      : GITEA_OWNER_RE.test(owner) && !owner.includes('..') && !owner.toLowerCase().endsWith('.git');
    if (
      !ownerValid
      || !REPO_NAME_RE.test(repo)
      || repo === '.'
      || repo === '..'
      || repo.includes('..')
      || repo.endsWith('.')
      || repo.toLowerCase().endsWith('.git')
    ) {
      throw new InputError(field);
    }
    return path;
  }

  // GitLab 支援巢狀子群組（>= 2 段，上限 20 段），逐段套用嚴格 ASCII、無穿越與無 .git/.atom 後綴規則。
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
      || !GITLAB_SEGMENT_RE.test(segment)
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
  options: ValidateCheckIssuerOptions = {},
): CheckIssuer {
  const field = options.field ?? 'issuer';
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
      assertOwnKeys(value, ['kind', 'forge', 'host', 'appId', 'slug'], `${field}.keys`);
      if (forge !== 'github') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, options.expectedForge, field);
      const host = normalizeIssuerHost(forge, value.host, options.allowedHosts, options.expectedHost, field);
      const appId = integer(value.appId, `${field}.appId`, 1);
      if (Object.hasOwn(value, 'slug')) {
        const rawSlug = assertCleanString(value.slug, `${field}.slug`, MAX_SLUG_LENGTH);
        if (!GITHUB_APP_SLUG_RE.test(rawSlug)) throw new InputError(`${field}.slug`);
        return { kind: 'github-app', forge: 'github', host, appId, slug: rawSlug.toLowerCase() };
      }
      return { kind: 'github-app', forge: 'github', host, appId };
    }
    case 'github-classic': {
      assertOwnKeys(value, ['kind', 'forge', 'host', 'creatorLogin'], `${field}.keys`);
      if (forge !== 'github') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, options.expectedForge, field);
      const host = normalizeIssuerHost(forge, value.host, options.allowedHosts, options.expectedHost, field);
      if (!Object.hasOwn(value, 'creatorLogin')) throw new InputError(`${field}.creatorLogin`);
      const creatorLogin = validateOptionalLogin(value.creatorLogin, `${field}.creatorLogin`);
      return { kind: 'github-classic', forge: 'github', host, creatorLogin };
    }
    case 'gitlab-job': {
      assertOwnKeys(value, ['kind', 'forge', 'host', 'projectPath', 'stage'], `${field}.keys`);
      if (forge !== 'gitlab') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, options.expectedForge, field);
      const host = normalizeIssuerHost(forge, value.host, options.allowedHosts, options.expectedHost, field);
      const projectPath = validateRepositoryPath('gitlab', value.projectPath, `${field}.projectPath`).toLowerCase();
      if (Object.hasOwn(value, 'stage')) {
        const stage = validateSafeIdentifier(value.stage, `${field}.stage`, MAX_IDENTIFIER_LENGTH);
        return { kind: 'gitlab-job', forge: 'gitlab', host, projectPath, stage };
      }
      return { kind: 'gitlab-job', forge: 'gitlab', host, projectPath };
    }
    case 'gitlab-external': {
      assertOwnKeys(value, ['kind', 'forge', 'host', 'issuerId'], `${field}.keys`);
      if (forge !== 'gitlab') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, options.expectedForge, field);
      const host = normalizeIssuerHost(forge, value.host, options.allowedHosts, options.expectedHost, field);
      const issuerId = validateSafeIdentifier(value.issuerId, `${field}.issuerId`, MAX_IDENTIFIER_LENGTH);
      return { kind: 'gitlab-external', forge: 'gitlab', host, issuerId };
    }
    case 'gitea-status': {
      assertOwnKeys(value, ['kind', 'forge', 'host', 'creatorLogin'], `${field}.keys`);
      if (forge !== 'gitea') throw new InputError(`${field}.forge`);
      assertExpectedForge(forge, options.expectedForge, field);
      const host = normalizeIssuerHost(forge, value.host, options.allowedHosts, options.expectedHost, field);
      if (!Object.hasOwn(value, 'creatorLogin')) throw new InputError(`${field}.creatorLogin`);
      const creatorLogin = validateOptionalLogin(value.creatorLogin, `${field}.creatorLogin`);
      return { kind: 'gitea-status', forge: 'gitea', host, creatorLogin };
    }
    default:
      throw new InputError(`${field}.kind`);
  }
}

// 嚴格比對檢查簽發者：同時釘選 kind、forge 與實例 host，拒絕跨平台／跨實例混用，且絕不將 null 視為萬用比對。
export function checkIssuerMatchesPolicy(
  actual: CheckIssuer,
  expected: CheckIssuer,
  allowedHosts?: AllowedHostsInput,
): boolean {
  const validActual = validateCheckIssuer(actual, { allowedHosts, field: 'actualIssuer' });
  const validExpected = validateCheckIssuer(expected, { allowedHosts, field: 'expectedIssuer' });

  if (
    validActual.kind !== validExpected.kind
    || validActual.forge !== validExpected.forge
    || validActual.host !== validExpected.host
  ) {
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

// 若呼叫端有傳入非純 github.com 的 allowedHosts 卻省略 host，必須 fail closed，避免將 GHES appId 靜默歸屬給 github.com。
function resolveLegacyGitHubHost(
  host: string | undefined,
  allowedHosts: AllowedHostsInput | undefined,
  field: string,
): string {
  const scopedAllowed = resolveAllowedHostsForForge('github', allowedHosts, field);
  if (host !== undefined) {
    return normalizeIssuerHost('github', host, allowedHosts, undefined, field);
  }
  if (scopedAllowed !== undefined) {
    const validatedAllowlist = buildValidatedAllowlist(scopedAllowed, DEFAULT_ALLOWED_HOSTS, field);
    if (validatedAllowlist.size !== 1 || !validatedAllowlist.has('github.com')) {
      throw new InputError(field);
    }
  }
  return 'github.com';
}

// 僅用於「快照（Snapshot）端」Schema v1 -> v2 轉換：GitHub 快照中的 appId: null 代表無釘選經典 commit status；
// 禁止為 GitLab/Gitea 偽造整數 appId，且禁止在 GitLab 上將模糊的 null 猜測為原生 job 或外部狀態。
export function snapshotIssuerFromLegacyAppId(
  forge: ForgeKind,
  appId: number | null,
  host?: string,
  allowedHosts?: AllowedHostsInput,
  field = 'appId',
): CheckIssuer {
  const kind = parseForgeKind(forge, `${field}.forge`);
  if (kind === 'github') {
    const normalizedHost = resolveLegacyGitHubHost(host, allowedHosts, field);
    if (appId === null) {
      return { kind: 'github-classic', forge: 'github', host: normalizedHost, creatorLogin: null };
    }
    return { kind: 'github-app', forge: 'github', host: normalizedHost, appId: integer(appId, field, 1) };
  }
  if (kind === 'gitea') {
    if (appId !== null) {
      throw new InputError(field);
    }
    const normalizedHost = normalizeIssuerHost('gitea', host, allowedHosts, undefined, field);
    return { kind: 'gitea-status', forge: 'gitea', host: normalizedHost, creatorLogin: null };
  }
  // GitLab 無法從單一 null 區分原生 pipeline job 與外部 commit status，且不具 GitHub App 整數 ID，一律 fail closed。
  throw new InputError(field);
}

// 僅用於「政策（Policy）端」Schema v1 -> v2 轉換：v1 政策的 requiredChecks[].appId: null 原為無釘選萬用比對，
// 不可靜默改寫成「只接受 github-classic」（避免意外破壞既有 GitHub Actions 政策）或保留隱式萬用字元，必須由作者明確宣告 v2 issuer。
export function policyIssuerFromLegacyAppId(
  forge: ForgeKind,
  appId: number | null,
  host?: string,
  allowedHosts?: AllowedHostsInput,
  field = 'appId',
): CheckIssuer {
  const kind = parseForgeKind(forge, `${field}.forge`);
  if (kind !== 'github' || appId === null) {
    throw new InputError(field);
  }
  const normalizedHost = resolveLegacyGitHubHost(host, allowedHosts, field);
  return { kind: 'github-app', forge: 'github', host: normalizedHost, appId: integer(appId, field, 1) };
}
