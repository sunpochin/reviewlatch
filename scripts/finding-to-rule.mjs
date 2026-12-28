#!/usr/bin/env node
// 檔案用途：將跨 PR 重複出現的標準化 Review 糾正編譯為可供人工審查之確定性規則提案（ESLint / 契約測試 / CLI 檢查）；所在層：離線工具腳本；主要關聯：docs/rfc-finding-to-rule.md、tests/unit/finding-to-rule.test.ts。

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_INPUT_BYTES = 1_048_576;
export const MAX_OUTPUT_FILE_BYTES = 262_144;
export const MAX_FINDINGS_COUNT = 10_000;
export const MAX_MIN_COUNT = 1_000;
export const TARGET_KINDS = Object.freeze(['eslint-rule', 'contract-test', 'cli-check']);
export const SEVERITIES = Object.freeze(['P0', 'P1', 'P2']);

const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const RESERVED_RULE_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'tostring', 'valueof']);
const RULE_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPOSITORY_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?$/;
const REPO_QUALIFIED_PR_ID_RE = /^([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_-])?)#([1-9]\d*)$/;
const SAFE_OUTPUT_FILENAME_RE = /^(?:proposals\.manifest\.json|[a-z0-9]+(?:-[a-z0-9]+)*\.(?:eslint-rule\.mjs|contract\.test\.mjs|cli-check\.mjs))$/;

// 攔截雙向文字覆寫/隔離（Trojan Source）、零寬字元與行分隔符，防止視覺欺騙或終端機/字串邊界注入。
const INVISIBLE_OR_BIDI_RE = /[\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
// 多行說明僅允許 LF (\n)，拒絕裸 CR (\r)、TAB 及所有其他 C0/C1 控制字元。
const DISALLOWED_PROSE_CONTROL_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const ANY_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const VALUE_FLAGS = new Set(['--input', '--min-count', '--format', '--out-dir']);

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

// 單趟掃描原始 JSON 文字以拒絕重複鍵與任何深度的 own "__proto__"，避免後寫鍵覆寫目標類型或嚴重度。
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
  const checkValue = () => {
    skipWs();
    if (i >= len) throw new InputError(field);
    const ch = raw[i];
    if (ch === '{') {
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
        checkValue();
        skipWs();
        if (raw[i] === '}') {
          i++;
          return;
        }
        if (raw[i] !== ',') throw new InputError(field);
        i++;
      }
    } else if (ch === '[') {
      i++;
      skipWs();
      if (raw[i] === ']') {
        i++;
        return;
      }
      while (true) {
        checkValue();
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

  checkValue();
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

function normalizePrIdentity(rawPrId, bundleRepository) {
  const prId = assertSafeSingleLineAsciiOrText(rawPrId, 'finding.prId', 128);
  // 僅接受無前導零的正整數 PR 識別碼（"105"、"#105"、"PR-105" 或 "owner/repo#105"），杜絕 "0105" 與 "105" 繞過同 PR 去重。
  const shortForm = /^(?:#|[pP][rR]-)?([1-9]\d*)$/.exec(prId);
  if (shortForm) {
    const num = shortForm[1];
    return bundleRepository ? `${bundleRepository.toLowerCase()}#${num}` : `#${num}`;
  }
  const repoQualified = REPO_QUALIFIED_PR_ID_RE.exec(prId);
  if (repoQualified) {
    const repoLower = repoQualified[1].toLowerCase();
    if (bundleRepository && repoLower !== bundleRepository.toLowerCase()) {
      throw new InputError('finding.prId');
    }
    return `${repoLower}#${repoQualified[2]}`;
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
    const canonicalPrKey = normalizePrIdentity(prId, repository);
    const title = assertSafeProse(rec.title, 'finding.title', 200);
    const remediation = assertSafeProse(rec.remediation, 'finding.remediation', 600);
    const patternHint = rec.patternHint === undefined ? null : assertSafeProse(rec.patternHint, 'finding.patternHint', 200);
    const filePath = rec.filePath === undefined ? null : validateRelativeFilePath(rec.filePath);

    return {
      prId,
      canonicalPrKey,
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
    distinctPrCount: group.distinctPrIds.length,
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
  return [
    '#!/usr/bin/env node',
    `// 檔案用途：針對規則 ${cleanKey} 自動產生的零依賴 CLI 檢查提案骨架（未經人工設定前預設 fail-closed）；所在層：規則提案；主要關聯：scripts/finding-to-rule.mjs。`,
    "import { realpathSync } from 'node:fs';",
    "import { fileURLToPath } from 'node:url';",
    '',
    `export const RULE_SPEC = Object.freeze(${inertSpec});`,
    '',
    '// 人工補齊 detectViolations() 並審閱通過前維持 false，避免未完成的提案在 CI 靜默回傳 exit 0。',
    'export const PROPOSAL_CONFIGURED = false;',
    '',
    'export function detectViolations() {',
    '  return [];',
    '}',
    '',
    'export function runCliCheck(options = {}, write = console.log) {',
    '  const configured = options.configured === true;',
    '  const violations = Array.isArray(options.violations) ? options.violations : [];',
    '  if (!configured) {',
    '    write(JSON.stringify({',
    '      schemaVersion: 1,',
    '      ruleKey: RULE_SPEC.ruleKey,',
    "      status: 'unconfigured_proposal',",
    '      ok: false,',
    '      severity: RULE_SPEC.severity,',
    '      title: RULE_SPEC.title,',
    '      remediation: RULE_SPEC.remediation,',
    "      nextStep: 'Implement detectViolations() and pass configured: true after human review.',",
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
    // 先對群組內紀錄做完全與輸入順序無關的正規排序，確保陣列洗牌後重跑仍產生一模一樣的代表摘要與檔案內容。
    const sortedRecords = [...entry.records].sort((a, b) => (
      (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
      || codeUnitCompare(a.canonicalPrKey, b.canonicalPrKey)
      || codeUnitCompare(a.title, b.title)
      || codeUnitCompare(a.remediation, b.remediation)
      || codeUnitCompare(a.filePath ?? '', b.filePath ?? '')
      || codeUnitCompare(a.patternHint ?? '', b.patternHint ?? '')
    ));

    const canonicalKeys = [...entry.prDisplayByCanonical.keys()].sort(codeUnitCompare);
    const distinctPrIds = canonicalKeys.map((k) => entry.prDisplayByCanonical.get(k));
    const distinctPrCount = distinctPrIds.length;
    const totalOccurrences = sortedRecords.length;

    if (distinctPrCount < minCount) {
      skipped.push({
        ruleKey: entry.ruleKey,
        targetKind: entry.targetKind,
        reason: totalOccurrences >= minCount ? 'single_pr_repeat' : 'below_min_count',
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
    const observedPaths = [...observedPathSet].sort(codeUnitCompare).slice(0, 20);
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
  // 以 O_NOFOLLOW 開啟檔案描述符並再次檢查 fstat，消除 lstat 與讀取之間的 symlink 掉包競態。
  let fd = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    fd = openSync(filePath, constants.O_RDONLY | nofollow);
    const fstat = fstatSync(fd);
    if (!fstat.isFile() || fstat.size > maxBytes) throw new InputError(field);
    const content = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new InputError(field);
    return content;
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

function writeSafeFileInDir(realOutDir, fileName, content) {
  if (!SAFE_OUTPUT_FILENAME_RE.test(fileName) || basename(fileName) !== fileName) {
    throw new InputError('out-dir');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_OUTPUT_FILE_BYTES) {
    throw new InputError('out-dir');
  }
  const targetPath = join(realOutDir, fileName);
  if (dirname(targetPath) !== realOutDir) {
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
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new InputError('out-dir');
  }

  // 以 0o600（不可直接執行）與 O_NOFOLLOW 寫入提案檔，防止攻擊者預放同名符號連結覆寫外部檔案，也避免未審閱腳本直接被執行。
  let fd = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | nofollow, 0o600);
    if (!fstatSync(fd).isFile()) throw new InputError('out-dir');
    writeFileSync(fd, content, 'utf8');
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
  return targetPath;
}

export function writeProposalsToDir(report, outDir) {
  const realOutDir = ensureSafeOutputDirectory(outDir);
  const writtenFiles = [];

  for (const proposal of report.proposals) {
    writeSafeFileInDir(realOutDir, proposal.suggestedFileName, proposal.content);
    writtenFiles.push(proposal.suggestedFileName);
  }

  const manifest = {
    schemaVersion: 1,
    mode: report.mode,
    requiresHumanReview: true,
    repository: report.repository,
    minCount: report.minCount,
    summary: report.summary,
    proposals: report.proposals.map(({ content: _content, ...meta }) => meta),
    skipped: report.skipped,
  };
  writeSafeFileInDir(realOutDir, 'proposals.manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  writtenFiles.push('proposals.manifest.json');

  return { outDir: realOutDir, writtenFiles };
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new InputError('argument');
  }
  if (argv[0] === '--help' || argv[0] === '-h') {
    if (argv.length > 1) throw new InputError('argument');
    return { help: true };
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
  };
}

export const HELP_TEXT = [
  'Usage: node scripts/finding-to-rule.mjs --input <findings.json> [--min-count 2] [--format json|files] [--out-dir <dir>]',
  '',
  'Compiles recurring PR review findings into human-reviewable deterministic rule proposals.',
  'Default mode (--format json) is pure dry-run to stdout and writes no files.',
].join('\n');

export function main(argv, io = {}) {
  const writeOut = io.stdout ?? ((line) => console.log(line));
  const writeErr = io.stderr ?? ((line) => console.error(line));

  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      writeOut(HELP_TEXT);
      return 0;
    }

    const rawText = readBoundedRegularFile(args.input, MAX_INPUT_BYTES, 'input');
    const parsedJson = parseStrictJson(rawText, 'JSON');
    const report = compileFindingsToRules(parsedJson, { minCount: args.minCount });

    if (args.format === 'json') {
      writeOut(JSON.stringify({ ...report, dryRun: true }, null, 2));
      return 0;
    }

    const written = writeProposalsToDir(report, args.outDir);
    writeOut(JSON.stringify({
      schemaVersion: 1,
      mode: report.mode,
      dryRun: false,
      requiresHumanReview: true,
      outDir: written.outDir,
      writtenFiles: written.writtenFiles,
      summary: report.summary,
    }, null, 2));
    return 0;
  } catch (err) {
    const field = err instanceof InputError ? err.field : 'internal';
    writeErr(JSON.stringify({ schemaVersion: 1, error: 'invalid', field }));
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
