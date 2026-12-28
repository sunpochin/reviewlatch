#!/usr/bin/env node
// 檔案用途：將跨 PR 重複出現的標準化 Review 糾正編譯為可供人工審查之確定性規則提案（ESLint / 契約測試 / CLI 檢查）；所在層：離線工具腳本；主要關聯：docs/rfc-finding-to-rule.md、tests/unit/finding-to-rule.test.ts。

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_OUTPUT_FILE_BYTES = 262_144;
export const MAX_MANIFEST_BYTES = 1_048_576;
export const MAX_FINDINGS_COUNT = 10_000;
export const MAX_MIN_COUNT = 1_000;
export const MAX_JSON_DEPTH = 64;
export const MAX_RECORDED_PR_IDS = 50;
export const MAX_RECORDED_PATHS = 20;
export const MAX_MANIFEST_SKIPPED = 200;

export const TARGET_KINDS = Object.freeze(['eslint-rule', 'contract-test', 'cli-check']);
export const SEVERITIES = Object.freeze(['P0', 'P1', 'P2']);
export const SUPPORTED_LOCALES = Object.freeze(['en', 'zh', 'id', 'ja', 'ko', 'es']);

const VALID_LOCALE_SET = new Set(SUPPORTED_LOCALES);
const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const RESERVED_RULE_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'tostring', 'valueof']);
const RULE_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPOSITORY_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?$/;
const REPO_QUALIFIED_PR_ID_RE = /^([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?)#([1-9]\d*)$/;
const SAFE_OUTPUT_FILENAME_RE = /^(?:proposals\.manifest\.json|[a-z0-9]+(?:-[a-z0-9]+)*\.(?:eslint-rule\.mjs|contract\.test\.mjs|cli-check\.mjs))$/;

// 以 Unicode 屬性類別全面攔截 Default_Ignorable_Code_Point（含 U+E0000..E007F Tag ASCII 走私、Variation Selectors、CGJ）、
// 格式控制碼 Cf（含雙向覆寫/隔離 Trojan Source）、私用區 Co、孤立代理對 Cs、行段分隔符 Zl/Zp，以及韓文/高棉文隱形填充字元。
const INVISIBLE_OR_BIDI_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0\u17b4\u17b5]/u;
// 多行說明僅允許 LF (\n)，拒絕裸 CR (\r)、TAB 及所有其他 C0/C1 控制字元。
const DISALLOWED_PROSE_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const ANY_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const VALUE_FLAGS = new Set(['--input', '--min-count', '--format', '--out-dir', '--locale']);
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

// 依 AGENTS.md 規範同時維護六語（en / zh / id / ja / ko / es）使用者可見 CLI 文案。
export const CLI_MESSAGES = Object.freeze({
  help: Object.freeze({
    en: [
      'Usage: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      'Compiles recurring PR review findings into human-reviewable deterministic rule proposals.',
      'Default mode (--format json) is pure dry-run to stdout and writes no files.',
    ].join('\n'),
    zh: [
      '用法：node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      '將跨 PR 重複出現的審查糾正編譯為需經人工審閱的確定性規則提案。',
      '預設模式（--format json）僅將預覽結果輸出至 stdout，不會寫入任何檔案。',
    ].join('\n'),
    id: [
      'Penggunaan: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      'Mengompilasi temuan tinjauan PR berulang menjadi proposal aturan deterministik untuk ditinjau manusia.',
      'Mode bawaan (--format json) adalah simulasi murni ke stdout tanpa menulis berkas apa pun.',
    ].join('\n'),
    ja: [
      '使い方: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      '複数 PR で繰り返されるレビュー指摘を、人間がレビュー可能な決定論的ルール提案へコンパイルします。',
      'デフォルトモード（--format json）は stdout へのドライラン出力のみで、ファイルは書き込みません。',
    ].join('\n'),
    ko: [
      '사용법: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      '반복되는 PR 리뷰 지적 사항을 사람이 검토할 수 있는 결정론적 규칙 제안으로 컴파일합니다.',
      '기본 모드(--format json)는 파일을 쓰지 않고 stdout으로만 드라이런 결과를 출력합니다.',
    ].join('\n'),
    es: [
      'Uso: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>] [--locale en|zh|id|ja|ko|es]',
      '',
      'Compila hallazgos recurrentes de revisión de PR en propuestas de reglas deterministas sujetas a revisión humana.',
      'El modo predeterminado (--format json) es una simulación pura en stdout y no escribe archivos.',
    ].join('\n'),
  }),
  dryRunSummary: Object.freeze({
    en: 'Dry run: deterministic rule proposals compiled without writing files. Human review is required before enabling any check.',
    zh: '僅預覽：已編譯確定性規則提案，未寫入任何檔案。啟用任何檢查前必須先經人工審閱。',
    id: 'Simulasi: proposal aturan deterministik dikompilasi tanpa menulis berkas. Tinjauan manusia wajib dilakukan sebelum mengaktifkan pemeriksaan.',
    ja: 'ドライラン：ファイルを書き込まずに決定論的ルール提案を生成しました。チェックを有効化する前に人間のレビューが必要です。',
    ko: '드라이런: 파일을 쓰지 않고 결정론적 규칙 제안을 생성했습니다. 검사를 활성화하기 전에 사람의 검토가 필요합니다.',
    es: 'Simulación: propuestas de reglas deterministas compiladas sin escribir archivos. Se requiere revisión humana antes de habilitar cualquier verificación.',
  }),
  writtenSummary: Object.freeze({
    en: 'Proposal stubs written with mode 0600. Human review is required before enabling any check.',
    zh: '已以 0600 權限寫入規則提案骨架。啟用任何檢查前必須先經人工審閱。',
    id: ' Kerangka proposal ditulis dengan mode 0600. Tinjauan manusia wajib dilakukan sebelum mengaktifkan pemeriksaan.'.trim(),
    ja: 'ルール提案スタブをモード 0600 で書き込みました。チェックを有効化する前に人間のレビューが必要です。',
    ko: '규칙 제안 스텁을 0600 권한으로 기록했습니다. 검사를 활성화하기 전에 사람의 검토가 필요합니다.',
    es: 'Plantillas de propuesta escritas con modo 0600. Se requiere revisión humana antes de habilitar cualquier verificación.',
  }),
  invalidInput: Object.freeze({
    en: 'Invalid input',
    zh: '輸入格式不正確',
    id: 'Masukan tidak valid',
    ja: '入力が不正です',
    ko: '잘못된 입력입니다',
    es: 'Entrada no válida',
  }),
  internalError: Object.freeze({
    en: 'Operation failed',
    zh: '操作失敗',
    id: 'Tindakan gagal',
    ja: '操作に失敗しました',
    ko: '작업에 실패했습니다',
    es: 'La operación falló',
  }),
});

const STUB_NEXT_STEP_MESSAGES = Object.freeze({
  en: 'Implement detectViolations() and pass configured: true after human review.',
  zh: '請於人工審閱後實作 detectViolations() 並傳入 configured: true。',
  id: 'Implementasikan detectViolations() dan berikan configured: true setelah tinjauan manusia.',
  ja: '人間のレビュー後に detectViolations() を実装し、configured: true を渡してください。',
  ko: '사람의 검토 후 detectViolations()를 구현하고 configured: true를 전달하세요.',
  es: 'Implemente detectViolations() y pase configured: true después de la revisión humana.',
});

export const HELP_TEXT = CLI_MESSAGES.help.en;

export function isSupportedLocale(value) {
  return typeof value === 'string' && VALID_LOCALE_SET.has(value);
}

export function detectLocale(value = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '') {
  if (typeof value !== 'string') return 'en';
  const normalized = value.trim();
  // 僅匹配標準語系邊界（如 zh_TW.UTF-8、id-ID、ja_JP.UTF-8、ko_KR.UTF-8、es_ES.UTF-8），避免前綴碰撞誤判。
  const match = /^(zh|id|ja|ko|es)(?:$|[-_.@])/i.exec(normalized);
  return match ? match[1].toLowerCase() : 'en';
}

export function cliText(key, locale = 'en') {
  if (typeof key !== 'string' || !Object.hasOwn(CLI_MESSAGES, key)) {
    throw new RangeError('invalid-message-key');
  }
  if (typeof locale !== 'string' || !VALID_LOCALE_SET.has(locale)) {
    throw new RangeError('invalid-locale');
  }
  return CLI_MESSAGES[key][locale];
}

export class InputError extends Error {
  constructor(field) {
    super(field);
    this.name = 'InputError';
    this.field = field;
  }
}

function codeUnitCompare(a, b) {
  // 使用 UTF-16 code-unit 定序而非 localeCompare，確保不同作業系統與語系環境重跑時輸出位元組完全一致。
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainObject(value, field) {
  if (!isPlainObject(value)) throw new InputError(field);
  return value;
}

function assertOwnKeys(value, allowed, field) {
  // 以 getOwnPropertyNames 檢查所有自有屬性並明確拒絕 own __proto__，防止原型污染或拼錯欄位被靜默忽略。
  const names = Object.getOwnPropertyNames(value);
  if (Object.hasOwn(value, '__proto__') || names.some((key) => !allowed.includes(key))) {
    throw new InputError(field);
  }
}

function assertDenseArray(value, field) {
  if (!Array.isArray(value)) throw new InputError(field);
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) throw new InputError(field);
  }
  return value;
}

function assertSafeSingleLineAsciiOrText(value, field, maxLen) {
  if (typeof value !== 'string' || !value.length || value.length > maxLen) {
    throw new InputError(field);
  }
  if (ANY_CONTROL_RE.test(value) || INVISIBLE_OR_BIDI_RE.test(value)) {
    throw new InputError(field);
  }
  return value;
}

function assertSafeProse(value, field, maxLen) {
  if (typeof value !== 'string' || !value.trim().length || value.length > maxLen) {
    throw new InputError(field);
  }
  if (DISALLOWED_PROSE_CONTROL_RE.test(value) || INVISIBLE_OR_BIDI_RE.test(value)) {
    throw new InputError(field);
  }
  return value;
}

// 單趟掃描原始 JSON 文字以拒絕重複鍵、任何深度的 own "__proto__" 與超過 MAX_JSON_DEPTH 的惡意深層巢狀結構。
export function parseStrictJson(raw, field = 'JSON') {
  if (typeof raw !== 'string') throw new InputError(field);
  let i = 0;
  const len = raw.length;
  const skipWs = () => {
    while (i < len) {
      const code = raw.charCodeAt(i);
      if (code === 32 || code === 9 || code === 10 || code === 13) i++;
      else break;
    }
  };
  const parseStringToken = () => {
    const start = i;
    i++;
    while (i < len) {
      const c = raw[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '"') {
        i++;
        try {
          return JSON.parse(raw.slice(start, i));
        } catch {
          throw new InputError(field);
        }
      }
      i++;
    }
    throw new InputError(field);
  };
  const checkValue = (depth) => {
    skipWs();
    if (i >= len) throw new InputError(field);
    const ch = raw[i];
    if (ch === '{') {
      const nextDepth = depth + 1;
      if (nextDepth > MAX_JSON_DEPTH) throw new InputError(field);
      i++;
      const keys = new Set();
      skipWs();
      if (raw[i] === '}') {
        i++;
        return;
      }
      while (true) {
        skipWs();
        if (raw[i] !== '"') throw new InputError(field);
        const key = parseStringToken();
        if (key === '__proto__' || keys.has(key)) throw new InputError(field);
        keys.add(key);
        skipWs();
        if (raw[i] !== ':') throw new InputError(field);
        i++;
        checkValue(nextDepth);
        skipWs();
        if (raw[i] === '}') {
          i++;
          return;
        }
        if (raw[i] !== ',') throw new InputError(field);
        i++;
      }
    } else if (ch === '[') {
      const nextDepth = depth + 1;
      if (nextDepth > MAX_JSON_DEPTH) throw new InputError(field);
      i++;
      skipWs();
      if (raw[i] === ']') {
        i++;
        return;
      }
      while (true) {
        checkValue(nextDepth);
        skipWs();
        if (raw[i] === ']') {
          i++;
          return;
        }
        if (raw[i] !== ',') throw new InputError(field);
        i++;
      }
    } else if (ch === '"') {
      parseStringToken();
    } else {
      const start = i;
      while (i < len && !',]} \t\r\n'.includes(raw[i])) i++;
      if (i === start) throw new InputError(field);
    }
  };

  checkValue(0);
  skipWs();
  if (i !== len) throw new InputError(field);
  try {
    return JSON.parse(raw);
  } catch {
    throw new InputError(field);
  }
}

export function validateRuleKey(raw) {
  const s = assertSafeSingleLineAsciiOrText(raw, 'finding.ruleKey', 64);
  if (s.length < 3 || !RULE_KEY_RE.test(s) || RESERVED_RULE_KEYS.has(s)) {
    throw new InputError('finding.ruleKey');
  }
  return s;
}

function parsePrReference(rawPrId, bundleRepository) {
  const prId = assertSafeSingleLineAsciiOrText(rawPrId, 'finding.prId', 128);
  // 僅接受無前導零的正整數 PR 識別碼（"105"、"#105"、"PR-105" 或 "owner/repo#105"），杜絕 "0105" 與 "105" 繞過同 PR 去重。
  const shortForm = /^(?:#|[pP][rR]-)?([1-9]\d*)$/.exec(prId);
  if (shortForm) {
    const num = shortForm[1];
    return {
      kind: 'short',
      repoLower: bundleRepository ? bundleRepository.toLowerCase() : null,
      canonicalPrKey: bundleRepository ? `${bundleRepository.toLowerCase()}#${num}` : `#${num}`,
    };
  }
  const repoQualified = REPO_QUALIFIED_PR_ID_RE.exec(prId);
  if (repoQualified) {
    const repoLower = repoQualified[1].toLowerCase();
    if (bundleRepository && repoLower !== bundleRepository.toLowerCase()) {
      throw new InputError('finding.prId');
    }
    return {
      kind: 'repo-qualified',
      repoLower,
      canonicalPrKey: `${repoLower}#${repoQualified[2]}`,
    };
  }
  throw new InputError('finding.prId');
}

function validateRelativeFilePath(raw) {
  const s = assertSafeSingleLineAsciiOrText(raw, 'finding.filePath', 240);
  if (!s.trim().length || s.startsWith('/') || s.includes('\\') || s.startsWith('~')) {
    throw new InputError('finding.filePath');
  }
  const segments = s.split('/');
  if (segments.some((seg) => !seg.length || seg === '.' || seg === '..')) {
    throw new InputError('finding.filePath');
  }
  return s;
}

export function parseFindingBundle(value) {
  const obj = assertPlainObject(value, 'bundle');
  assertOwnKeys(obj, ['schemaVersion', 'repository', 'findings'], 'bundle.keys');
  if (obj.schemaVersion !== 1) throw new InputError('schemaVersion');

  let repository = null;
  if (obj.repository !== undefined) {
    const rawRepo = assertSafeSingleLineAsciiOrText(obj.repository, 'repository', 200);
    if (!REPOSITORY_RE.test(rawRepo)) throw new InputError('repository');
    repository = rawRepo;
  }

  const rawFindings = assertDenseArray(obj.findings, 'findings');
  if (rawFindings.length > MAX_FINDINGS_COUNT) throw new InputError('findings');

  // 當 bundle 未提供頂層 repository 時，嚴格禁止混用裸編號（#7）與帶倉庫編號（acme/app#7）或混入多個不同倉庫，
  // 防止同一個 PR #7 因有無倉庫前綴而被算成 2 個不同 PR 提前觸發晉升門檻。
  let sawShortPrId = false;
  let inferredRepoLower = null;

  const findings = rawFindings.map((item) => {
    const rec = assertPlainObject(item, 'finding');
    assertOwnKeys(
      rec,
      ['prId', 'ruleKey', 'targetKind', 'title', 'remediation', 'severity', 'category', 'patternHint', 'filePath'],
      'finding.keys',
    );

    const ruleKey = validateRuleKey(rec.ruleKey);
    if (typeof rec.targetKind !== 'string' || !TARGET_KINDS.includes(rec.targetKind)) {
      throw new InputError('finding.targetKind');
    }
    const targetKind = rec.targetKind;

    let severity = 'P1';
    if (rec.severity !== undefined) {
      if (typeof rec.severity !== 'string' || !SEVERITIES.includes(rec.severity)) {
        throw new InputError('finding.severity');
      }
      severity = rec.severity;
    }

    let category = 'general';
    if (rec.category !== undefined) {
      const cat = assertSafeSingleLineAsciiOrText(rec.category, 'finding.category', 48);
      if (cat.length < 2 || !RULE_KEY_RE.test(cat) || RESERVED_RULE_KEYS.has(cat)) {
        throw new InputError('finding.category');
      }
      category = cat;
    }

    const prId = assertSafeSingleLineAsciiOrText(rec.prId, 'finding.prId', 128);
    const prRef = parsePrReference(prId, repository);
    if (repository === null) {
      if (prRef.kind === 'short') {
        if (inferredRepoLower !== null) throw new InputError('finding.prId');
        sawShortPrId = true;
      } else {
        if (sawShortPrId) throw new InputError('finding.prId');
        if (inferredRepoLower !== null && inferredRepoLower !== prRef.repoLower) {
          throw new InputError('finding.prId');
        }
        inferredRepoLower = prRef.repoLower;
      }
    }

    const title = assertSafeProse(rec.title, 'finding.title', 200);
    const remediation = assertSafeProse(rec.remediation, 'finding.remediation', 600);
    const patternHint = rec.patternHint === undefined ? null : assertSafeProse(rec.patternHint, 'finding.patternHint', 200);
    const filePath = rec.filePath === undefined ? null : validateRelativeFilePath(rec.filePath);

    return {
      prId,
      canonicalPrKey: prRef.canonicalPrKey,
      ruleKey,
      targetKind,
      severity,
      category,
      title,
      remediation,
      patternHint,
      filePath,
    };
  });

  return { schemaVersion: 1, repository, findings };
}

// 將不可信 finding 資料序列化為純 JSON 字面量，並把 `、$、<、>、/*、*/ 轉為 \uXXXX，從詞法層消除跳出字串、樣板或註解的可能。
export function serializeInertJson(value) {
  const json = JSON.stringify(value, null, 2);
  if (typeof json !== 'string') throw new InputError('serialize');
  return json
    .replace(/`/g, '\\u0060')
    .replace(/\$/g, '\\u0024')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\/\*/g, '\\u002f*')
    .replace(/\*\//g, '*\\u002f')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function suggestedFileNameFor(ruleKey, targetKind) {
  const cleanKey = validateRuleKey(ruleKey);
  if (targetKind === 'eslint-rule') return `${cleanKey}.eslint-rule.mjs`;
  if (targetKind === 'contract-test') return `${cleanKey}.contract.test.mjs`;
  if (targetKind === 'cli-check') return `${cleanKey}.cli-check.mjs`;
  throw new InputError('finding.targetKind');
}

function buildStubSpecPayload(group) {
  return {
    schemaVersion: 1,
    status: 'proposal',
    requiresHumanReview: true,
    ruleKey: group.ruleKey,
    targetKind: group.targetKind,
    severity: group.severity,
    category: group.category,
    distinctPrCount: group.distinctPrCount,
    distinctPrIds: group.distinctPrIds,
    observedPaths: group.observedPaths,
    title: group.title,
    remediation: group.remediation,
    patternHint: group.patternHint,
  };
}

function renderEslintRuleStub(group) {
  const cleanKey = validateRuleKey(group.ruleKey);
  const inertSpec = serializeInertJson(buildStubSpecPayload(group));
  return [
    `// 檔案用途：針對規則 ${cleanKey} 自動產生的 ESLint flat-config 提案骨架（需人工補齊 AST 條件並審閱後才可啟用）；所在層：規則提案；主要關聯：scripts/finding-to-rule.mjs。`,
    `export const RULE_SPEC = Object.freeze(${inertSpec});`,
    '',
    '// 跳脫不可信文字中的 {{ 與 }}，避免 ESLint 將說明文字誤判為未提供的 message placeholder。',
    'function escapeEslintPlaceholders(text) {',
    "  return String(text).replace(/\\{\\{/g, '{ {').replace(/\\}\\}/g, '} }');",
    '}',
    '',
    'const VIOLATION_MESSAGE =',
    '  `[${RULE_SPEC.ruleKey}] ${escapeEslintPlaceholders(RULE_SPEC.title)} | Remediation: ${escapeEslintPlaceholders(RULE_SPEC.remediation)}`;',
    '',
    'export function reportViolation(context, node) {',
    "  context.report({ node, messageId: 'violation' });",
    '}',
    '',
    'export const eslintRule = {',
    '  meta: {',
    "    type: 'problem',",
    '    docs: {',
    '      description: RULE_SPEC.title,',
    '      recommended: false,',
    '    },',
    '    schema: [],',
    '    messages: {',
    '      violation: VIOLATION_MESSAGE,',
    '    },',
    '  },',
    '  create(_context) {',
    '    // 提案預設為不自動阻斷的空 visitor，須由維護者人工確認 AST selector 後再呼叫 reportViolation(_context, node)。',
    '    return {};',
    '  },',
    '};',
    '',
    'export const flatConfigPlugin = {',
    '  rules: {',
    '    [RULE_SPEC.ruleKey]: eslintRule,',
    '  },',
    '};',
    '',
    'export default eslintRule;',
    '',
  ].join('\n');
}

function renderContractTestStub(group) {
  const cleanKey = validateRuleKey(group.ruleKey);
  const inertSpec = serializeInertJson(buildStubSpecPayload(group));
  return [
    `// 檔案用途：針對規則 ${cleanKey} 自動產生的純核心/AST 契約測試提案骨架（需人工審閱並補齊檢查邏輯）；所在層：規則提案；主要關聯：scripts/finding-to-rule.mjs。`,
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    `export const RULE_SPEC = Object.freeze(${inertSpec});`,
    '',
    'export function formatAgentRemediation(locations = []) {',
    "  const where = locations.length > 0 ? `\\nLocations: ${locations.join(', ')}` : '';",
    '  return `[${RULE_SPEC.ruleKey}] (${RULE_SPEC.severity}) ${RULE_SPEC.title}\\nRemediation: ${RULE_SPEC.remediation}${where}`;',
    '}',
    '',
    'export function evaluateContract(candidates = []) {',
    '  const offending = [];',
    '  for (const item of candidates) {',
    '    if (item && item.matched === true) {',
    "      const loc = typeof item.location === 'string' && item.location.length > 0 ? item.location : 'unknown';",
    '      offending.push(loc);',
    '    }',
    '  }',
    '  assert.equal(offending.length, 0, formatAgentRemediation(offending));',
    '  return { ok: true, checked: candidates.length };',
    '}',
    '',
    '// 預設標記為 todo，避免尚未接上真實掃描條件的提案被誤認為已通過行為驗證。',
    'test(`contract proposal [${RULE_SPEC.ruleKey}]: wire deterministic predicate after human review`, { todo: true }, () => {',
    '  evaluateContract([]);',
    '});',
    '',
  ].join('\n');
}

function renderCliCheckStub(group) {
  const cleanKey = validateRuleKey(group.ruleKey);
  const inertSpec = serializeInertJson(buildStubSpecPayload(group));
  const inertNextSteps = serializeInertJson(STUB_NEXT_STEP_MESSAGES);
  return [
    '#!/usr/bin/env node',
    `// 檔案用途：針對規則 ${cleanKey} 自動產生的零依賴 CLI 檢查提案骨架（未經人工設定前預設 fail-closed）；所在層：規則提案；主要關聯：scripts/finding-to-rule.mjs。`,
    "import { realpathSync } from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    '',
    `export const RULE_SPEC = Object.freeze(${inertSpec});`,
    `const NEXT_STEP_BY_LOCALE = Object.freeze(${inertNextSteps});`,
    '',
    '// 人工補齊 detectViolations() 並審閱通過前維持 false，避免未完成的提案在 CI 靜默回傳 exit 0。',
    'export const PROPOSAL_CONFIGURED = false;',
    '',
    'function resolveStubLocale(explicitLocale) {',
    '  if (explicitLocale !== undefined) {',
    "    if (typeof explicitLocale !== 'string' || !Object.hasOwn(NEXT_STEP_BY_LOCALE, explicitLocale)) {",
    "      throw new RangeError('invalid-locale');",
    '    }',
    '    return explicitLocale;',
    '  }',
    "  const rawEnv = String(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').trim();",
    '  const match = /^(zh|id|ja|ko|es)(?:$|[-_.@])/i.exec(rawEnv);',
    "  return match ? match[1].toLowerCase() : 'en';",
    '}',
    '',
    'export function detectViolations() {',
    '  return [];',
    '}',
    '',
    'export function runCliCheck(options = {}, write = console.log) {',
    '  const locale = resolveStubLocale(options.locale);',
    '  const configured = options.configured === true;',
    '  const violations = Array.isArray(options.violations) ? options.violations : [];',
    '  if (!configured) {',
    '    write(JSON.stringify({',
    '      schemaVersion: 1,',
    '      ruleKey: RULE_SPEC.ruleKey,',
    "      status: 'unconfigured_proposal',",
    '      ok: false,',
    "      actionRequired: 'configure_detector',",
    '      locale,',
    '      severity: RULE_SPEC.severity,',
    '      title: RULE_SPEC.title,',
    '      remediation: RULE_SPEC.remediation,',
    '      nextStep: NEXT_STEP_BY_LOCALE[locale],',
    '      violations: [],',
    '    }));',
    '    return 1;',
    '  }',
    '  const ok = violations.length === 0;',
    '  write(JSON.stringify({',
    '    schemaVersion: 1,',
    '    ruleKey: RULE_SPEC.ruleKey,',
    "    status: ok ? 'pass' : 'fail',",
    '    ok,',
    '    locale,',
    '    severity: RULE_SPEC.severity,',
    '    title: RULE_SPEC.title,',
    '    remediation: RULE_SPEC.remediation,',
    '    violations,',
    '  }));',
    '  return ok ? 0 : 1;',
    '}',
    '',
    'function isDirectCliRun() {',
    '  const entry = process.argv[1];',
    '  if (!entry) return false;',
    '  try {',
    '    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);',
    '  } catch {',
    '    return false;',
    '  }',
    '}',
    '',
    'if (isDirectCliRun()) {',
    '  process.exitCode = runCliCheck({ configured: PROPOSAL_CONFIGURED, violations: detectViolations() });',
    '}',
    '',
  ].join('\n');
}

export function renderRuleStub(group) {
  if (group.targetKind === 'eslint-rule') return renderEslintRuleStub(group);
  if (group.targetKind === 'contract-test') return renderContractTestStub(group);
  if (group.targetKind === 'cli-check') return renderCliCheckStub(group);
  throw new InputError('finding.targetKind');
}

function parseMinCount(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_MIN_COUNT) {
    throw new InputError('min-count');
  }
  return value;
}

export function compileFindingsToRules(rawBundle, options = {}) {
  const bundle = parseFindingBundle(rawBundle);
  const minCount = options.minCount === undefined ? 2 : parseMinCount(options.minCount);

  const groups = new Map();
  for (const item of bundle.findings) {
    const groupKey = `${item.ruleKey}\u0000${item.targetKind}`;
    let entry = groups.get(groupKey);
    if (!entry) {
      entry = {
        ruleKey: item.ruleKey,
        targetKind: item.targetKind,
        records: [],
        prDisplayByCanonical: new Map(),
      };
      groups.set(groupKey, entry);
    }
    entry.records.push(item);
    const existingDisplay = entry.prDisplayByCanonical.get(item.canonicalPrKey);
    if (existingDisplay === undefined || codeUnitCompare(item.prId, existingDisplay) < 0) {
      entry.prDisplayByCanonical.set(item.canonicalPrKey, item.prId);
    }
  }

  const sortedGroupEntries = [...groups.values()].sort(
    (a, b) => codeUnitCompare(a.ruleKey, b.ruleKey) || codeUnitCompare(a.targetKind, b.targetKind),
  );

  const proposals = [];
  const skipped = [];

  for (const entry of sortedGroupEntries) {
    // 涵蓋所有紀錄欄位（含 category 與原始 prId）建立全序比較，保證任意輸入排列重跑時輸出位元組 100% 相同。
    const sortedRecords = [...entry.records].sort((a, b) => (
      (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
      || codeUnitCompare(a.canonicalPrKey, b.canonicalPrKey)
      || codeUnitCompare(a.category, b.category)
      || codeUnitCompare(a.title, b.title)
      || codeUnitCompare(a.remediation, b.remediation)
      || codeUnitCompare(a.filePath ?? '', b.filePath ?? '')
      || codeUnitCompare(a.patternHint ?? '', b.patternHint ?? '')
      || codeUnitCompare(a.prId, b.prId)
    ));

    const canonicalKeys = [...entry.prDisplayByCanonical.keys()].sort(codeUnitCompare);
    const allDistinctPrIds = canonicalKeys.map((k) => entry.prDisplayByCanonical.get(k));
    const distinctPrCount = allDistinctPrIds.length;
    const distinctPrIds = allDistinctPrIds.slice(0, MAX_RECORDED_PR_IDS);
    const totalOccurrences = sortedRecords.length;

    if (distinctPrCount < minCount) {
      // 僅當所有糾正都集中在同 1 個 PR 且出現次數已達門檻時才標為 single_pr_repeat，避免把跨 2 個 PR 但未達 minCount=3 的群組誤標。
      skipped.push({
        ruleKey: entry.ruleKey,
        targetKind: entry.targetKind,
        reason: distinctPrCount === 1 && totalOccurrences >= minCount ? 'single_pr_repeat' : 'below_min_count',
        distinctPrCount,
        totalOccurrences,
        distinctPrIds,
      });
      continue;
    }

    const primary = sortedRecords[0];
    const observedPathSet = new Set();
    let patternHint = null;
    for (const rec of sortedRecords) {
      if (rec.filePath !== null) observedPathSet.add(rec.filePath);
      if (patternHint === null && rec.patternHint !== null) patternHint = rec.patternHint;
    }
    const observedPaths = [...observedPathSet].sort(codeUnitCompare).slice(0, MAX_RECORDED_PATHS);
    const suggestedFileName = suggestedFileNameFor(entry.ruleKey, entry.targetKind);

    const groupSummary = {
      ruleKey: entry.ruleKey,
      targetKind: entry.targetKind,
      severity: primary.severity,
      category: primary.category,
      distinctPrCount,
      totalOccurrences,
      distinctPrIds,
      observedPaths,
      title: primary.title,
      remediation: primary.remediation,
      patternHint,
      suggestedFileName,
    };

    proposals.push({
      ...groupSummary,
      content: renderRuleStub(groupSummary),
    });
  }

  return {
    schemaVersion: 1,
    mode: 'proposal-only',
    requiresHumanReview: true,
    repository: bundle.repository,
    minCount,
    summary: {
      totalFindings: bundle.findings.length,
      distinctGroups: sortedGroupEntries.length,
      promotedCount: proposals.length,
      skippedCount: skipped.length,
    },
    proposals,
    skipped,
  };
}

export function readBoundedRegularFile(filePath, maxBytes = MAX_INPUT_BYTES, field = 'input') {
  if (typeof filePath !== 'string' || !filePath.length || ANY_CONTROL_RE.test(filePath) || INVISIBLE_OR_BIDI_RE.test(filePath)) {
    throw new InputError(field);
  }
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    throw new InputError(field);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
    throw new InputError(field);
  }
  // 以 O_NOFOLLOW | O_NONBLOCK 開啟檔案描述符，並以 readSync 嚴格限制最多讀取 maxBytes + 1 位元組，
  // 防止 FIFO 阻塞或檔案在 fstat 後被並行追加暴增導致單次 readFileSync 耗盡記憶體。
  let fd = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const nonblock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
    fd = openSync(filePath, constants.O_RDONLY | nofollow | nonblock);
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size > maxBytes) throw new InputError(field);

    const readCap = maxBytes + 1;
    const scratch = Buffer.allocUnsafe(Math.min(65_536, readCap));
    const chunks = [];
    let totalBytes = 0;

    while (true) {
      const remaining = readCap - totalBytes;
      const bytesRead = readSync(fd, scratch, 0, Math.min(scratch.length, remaining), null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) throw new InputError(field);
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }

    const combined = Buffer.concat(chunks, totalBytes);
    return STRICT_UTF8_DECODER.decode(combined);
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(field);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 關閉 fd 失敗不覆蓋原始驗證結果。
      }
    }
  }
}

function ensureSafeOutputDirectory(outDir) {
  if (typeof outDir !== 'string' || !outDir.trim().length || ANY_CONTROL_RE.test(outDir) || INVISIBLE_OR_BIDI_RE.test(outDir)) {
    throw new InputError('out-dir');
  }
  const resolvedDir = resolve(outDir);
  let dirStat = null;
  try {
    dirStat = lstatSync(resolvedDir);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      // 允許 macOS /tmp 等系統層目錄連結（以 statSync 確認父目錄存在），但建立後以 lstatSync 嚴格確認新輸出目錄本身不是符號連結。
      const parentDir = dirname(resolvedDir);
      let parentStat;
      try {
        parentStat = statSync(parentDir);
      } catch {
        throw new InputError('out-dir');
      }
      if (!parentStat.isDirectory()) {
        throw new InputError('out-dir');
      }
      try {
        mkdirSync(resolvedDir, { mode: 0o700 });
        dirStat = lstatSync(resolvedDir);
      } catch {
        throw new InputError('out-dir');
      }
    } else {
      throw new InputError('out-dir');
    }
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new InputError('out-dir');
  }
  return realpathSync(resolvedDir);
}

function assertSafeTargetPrecheck(realOutDir, fileName) {
  if (!SAFE_OUTPUT_FILENAME_RE.test(fileName) || basename(fileName) !== fileName) {
    throw new InputError('out-dir');
  }
  const targetPath = join(realOutDir, fileName);
  if (dirname(targetPath) !== realOutDir || realpathSync(dirname(targetPath)) !== realOutDir) {
    throw new InputError('out-dir');
  }
  let existingStat = null;
  try {
    existingStat = lstatSync(targetPath);
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw new InputError('out-dir');
    }
  }
  // 拒絕預放的符號連結、非一般檔案與硬連結（nlink > 1），防止透過硬連結覆寫使用者其他檔案。
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile() || existingStat.nlink > 1)) {
    throw new InputError('out-dir');
  }
  return targetPath;
}

function writeValidatedFileAtomicFd(realOutDir, targetPath, content) {
  if (dirname(targetPath) !== realOutDir || realpathSync(dirname(targetPath)) !== realOutDir) {
    throw new InputError('out-dir');
  }
  let fd = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    // 不在 openSync 傳入 O_TRUNC，必須先透過 fstatSync(fd) 確認 nlink === 1 後才截斷寫入，杜絕 TOCTOU 硬連結在開啟瞬間把外部檔案清空為 0 byte。
    fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | nofollow, 0o600);
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.nlink > 1) throw new InputError('out-dir');
    // 對已開啟的 fd 強制執行 fchmod 0o600，確保覆寫既有寬鬆權限檔案時亦會剝除執行與群組/其他人讀寫位元。
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    const buf = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset, offset);
    }
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError('out-dir');
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 關閉 fd 失敗不覆蓋原始寫入狀態。
      }
    }
  }
}

export function writeProposalsToDir(report, outDir) {
  // 先在記憶體中組裝所有提案與受限大小的 manifest 並完成檔名、大小檢查，避免中途失敗在磁碟留下半套檔案。
  const plannedEntries = [];
  const seenNames = new Set();

  for (const proposal of report.proposals) {
    const fileName = proposal.suggestedFileName;
    if (!SAFE_OUTPUT_FILENAME_RE.test(fileName) || basename(fileName) !== fileName || seenNames.has(fileName)) {
      throw new InputError('out-dir');
    }
    if (Buffer.byteLength(proposal.content, 'utf8') > MAX_OUTPUT_FILE_BYTES) {
      throw new InputError('stub.size');
    }
    seenNames.add(fileName);
    plannedEntries.push({ fileName, content: proposal.content });
  }

  const boundedSkipped = report.skipped.slice(0, MAX_MANIFEST_SKIPPED);
  const manifest = {
    schemaVersion: 1,
    mode: report.mode,
    requiresHumanReview: true,
    repository: report.repository,
    minCount: report.minCount,
    summary: report.summary,
    proposals: report.proposals.map(({ content: _content, ...meta }) => meta),
    skipped: boundedSkipped,
    skippedOmittedCount: Math.max(0, report.skipped.length - boundedSkipped.length),
  };
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;
  if (Buffer.byteLength(manifestContent, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new InputError('manifest.size');
  }
  plannedEntries.push({ fileName: 'proposals.manifest.json', content: manifestContent });

  const realOutDir = ensureSafeOutputDirectory(outDir);
  const checkedTargets = plannedEntries.map((entry) => ({
    ...entry,
    targetPath: assertSafeTargetPrecheck(realOutDir, entry.fileName),
  }));

  const writtenFiles = [];
  for (const item of checkedTargets) {
    writeValidatedFileAtomicFd(realOutDir, item.targetPath, item.content);
    writtenFiles.push(item.fileName);
  }

  return { outDir: realOutDir, writtenFiles };
}

function scanLocalePref(argv) {
  let locale = detectLocale();
  if (!Array.isArray(argv)) return locale;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    // 跳過帶值旗標的參數值，避免把檔名誤判為 --locale。
    if (VALUE_FLAGS.has(token)) {
      if (token === '--locale') {
        const next = argv[i + 1];
        if (next && isSupportedLocale(next)) locale = next;
      }
      i++;
    }
  }
  return locale;
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new InputError('argument');
  }

  let locale = detectLocale();
  if (argv.includes('--help') || argv.includes('-h')) {
    // 允許 --help 搭配單一合法 --locale，但拒絕夾帶任何其他操作旗標或無效語系。
    let sawHelp = false;
    let sawLocale = false;
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i];
      if ((token === '--help' || token === '-h') && !sawHelp) {
        sawHelp = true;
      } else if (token === '--locale' && !sawLocale) {
        sawLocale = true;
        const val = argv[++i];
        if (!val || !isSupportedLocale(val)) throw new InputError('locale');
        locale = val;
      } else {
        throw new InputError('argument');
      }
    }
    return { help: true, locale };
  }

  const seenFlags = new Set();
  let input;
  let minCount = 2;
  let format;
  let outDir;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!VALUE_FLAGS.has(token)) {
      throw new InputError('argument');
    }
    if (seenFlags.has(token)) {
      throw new InputError('duplicateFlag');
    }
    seenFlags.add(token);

    const value = argv[++i];
    if (!value || value.startsWith('--') || value === '-' || value === '-h') {
      throw new InputError(token.slice(2));
    }

    if (token === '--input') {
      input = value;
    } else if (token === '--min-count') {
      if (!/^[1-9]\d*$/.test(value)) throw new InputError('min-count');
      minCount = parseMinCount(Number(value));
    } else if (token === '--format') {
      if (value !== 'json' && value !== 'files') throw new InputError('format');
      format = value;
    } else if (token === '--out-dir') {
      outDir = value;
    } else if (token === '--locale') {
      if (!isSupportedLocale(value)) throw new InputError('locale');
      locale = value;
    }
  }

  if (!input) throw new InputError('input');

  const resolvedFormat = format ?? (outDir !== undefined ? 'files' : 'json');
  // 禁止 --format json 搭配 --out-dir（語意矛盾）以及 --format files 未指定 --out-dir（防止隱式寫入工作目錄）。
  if (resolvedFormat === 'json' && outDir !== undefined) {
    throw new InputError('format');
  }
  if (resolvedFormat === 'files' && outDir === undefined) {
    throw new InputError('out-dir');
  }

  return {
    help: false,
    input,
    minCount,
    format: resolvedFormat,
    outDir,
    locale,
  };
}

export function main(argv, io = {}) {
  const writeOut = io.stdout ?? ((line) => console.log(line));
  const writeErr = io.stderr ?? ((line) => console.error(line));
  let locale = scanLocalePref(argv);

  try {
    const args = parseCliArgs(argv);
    locale = args.locale;
    if (args.help) {
      writeOut(cliText('help', locale));
      return 0;
    }

    const rawText = readBoundedRegularFile(args.input, MAX_INPUT_BYTES, 'input');
    const parsedJson = parseStrictJson(rawText, 'JSON');
    const report = compileFindingsToRules(parsedJson, { minCount: args.minCount });

    if (args.format === 'json') {
      writeOut(JSON.stringify({
        ...report,
        dryRun: true,
        locale,
        message: cliText('dryRunSummary', locale),
      }, null, 2));
      return 0;
    }

    const written = writeProposalsToDir(report, args.outDir);
    writeOut(JSON.stringify({
      schemaVersion: 1,
      mode: report.mode,
      dryRun: false,
      requiresHumanReview: true,
      locale,
      message: cliText('writtenSummary', locale),
      outDir: written.outDir,
      writtenFiles: written.writtenFiles,
      summary: report.summary,
    }, null, 2));
    return 0;
  } catch (err) {
    const isInputErr = err instanceof InputError;
    const field = isInputErr ? err.field : 'internal';
    const message = isInputErr
      ? `${cliText('invalidInput', locale)}: ${field}`
      : cliText('internalError', locale);
    writeErr(JSON.stringify({
      schemaVersion: 1,
      error: isInputErr ? 'invalid' : 'internal',
      field,
      locale,
      message,
    }));
    return 2;
  }
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  process.exitCode = main(process.argv.slice(2));
}
