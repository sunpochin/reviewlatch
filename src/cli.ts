#!/usr/bin/env bun
/*
檔案用途：可獨立安裝的命令列入口；所在層：CLI；主要關聯：policy、github、delivery、history、review-loop、review-post、threads-write、i18n。
*/
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildErrorRemediation, buildGateRemediation, evaluate, type RemediationEnvelope } from './gate.ts';
import {
  collectMergedHistory,
  collectOptionalPolicySnapshot,
  collectPrIssueComments,
  collectSnapshot,
  OperationError,
  publishStatus,
  readRevision,
  runGh,
  type Runner,
} from './github.ts';
import { auditHistory, auditHistoryToSarif, MAX_HISTORY_LIMIT, parseHistoryBundle } from './history.ts';
import { mergePullRequest } from './delivery.ts';
import { InputError, integer, parseSnapshot, parseStrictJson, repository, sha, type Snapshot } from './model.ts';
import { parsePolicy, suggestPolicy } from './policy.ts';
import { detectLocale, hasMessageKey, isSupportedLocale, text, type Locale } from './i18n.ts';
import { buildHandoffPlan, parseReviewIssueComments, validateReviewPayload } from './review-loop.ts';
import { postReviewRound } from './review-post.ts';
import { mutateReviewThreads } from './threads-write.ts';

const MAX_JSON_FILE_BYTES = 1_048_576;
const MAX_BODY_FILE_BYTES = 65_536;
const MAX_WORKFLOW_FILE_BYTES = 262_144;
const MAX_WORKFLOW_FILES = 50;
const DEFAULT_WORKFLOWS_DIR = '.github/workflows';
const VALUE_FLAGS = new Set([
  '--config', '--repo', '--snapshot', '--snapshots', '--limit', '--locale', '--expect-head', '--format',
  '--input', '--resolve', '--reply-ids', '--reply', '--body-file',
  '--comments', '--disputed', '--anchor-out', '--prompt-out',
  '--workflows-dir', '--write',
]);

type Args = {
  command: string;
  number: number;
  config: string;
  repo: string;
  snapshot?: string;
  snapshots?: string;
  limit?: number;
  comments?: string;
  disputed?: number;
  anchorOut?: string;
  promptOut?: string;
  autoContinue: boolean;
  suggest: boolean;
  workflowsDir?: string;
  writePath?: string;
  force: boolean;
  input?: string;
  resolveIds: string[];
  replyIds: string[];
  reply?: string;
  bodyFile?: string;
  json: boolean;
  format?: 'sarif';
  locale: Locale;
  execute: boolean;
  publish: boolean;
  release: boolean;
  expectedHead?: string;
};

function parseCsvIds(raw: string, field: string): string[] {
  const parts = raw.split(',');
  const ids: string[] = [];
  const seen = new Set<string>();
  // 不可靜默濾掉空片段或重複 ID，避免打錯字後只處理部分 thread。
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) throw new InputError(field);
    seen.add(trimmed);
    ids.push(trimmed);
  }
  if (!ids.length) throw new InputError(field);
  return ids;
}

function scanOutputPrefs(argv: string[]): { json: boolean; locale: Locale } {
  let json = false;
  let locale = detectLocale();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    // 跳過帶值旗標後面的參數值，避免 --reply "--json" 或 --config "--locale" "zh" 誤切錯誤輸出格式或語系。
    if (VALUE_FLAGS.has(token)) {
      if (token === '--locale') {
        const next = argv[i + 1];
        if (next && isSupportedLocale(next)) locale = next;
      }
      i++;
      continue;
    }
    if (token === '--json') json = true;
  }
  return { json, locale };
}

export function parseArgs(argv: string[]): Args | null {
  if (!argv.length) return null;
  if (argv[0] === '--help' || argv[0] === '-h') {
    // 若 --help 伴隨其他參數，必須驗證而不直接略過，防堵 --help --locale invalid / --execute 矛盾。
    for (let i = 1; i < argv.length; i++) {
      const k = argv[i]!;
      if (k === '--locale') {
        const v = argv[++i];
        if (!v || !isSupportedLocale(v)) throw new InputError('locale');
      } else {
        throw new InputError('argument');
      }
    }
    return null;
  }
  const result: Args = {
    command: argv[0]!,
    number: 0,
    config: '',
    repo: '',
    resolveIds: [],
    replyIds: [],
    json: false,
    locale: detectLocale(),
    execute: false,
    publish: false,
    release: false,
    autoContinue: false,
    suggest: false,
    force: false,
  };
  if (!['check', 'status', 'threads', 'merge', 'gate', 'review-post', 'audit-history', 'handoff-plan', 'init'].includes(result.command)) throw new InputError('command');
  const flags = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const key = argv[i]!;
    if (/^[1-9]\d*$/.test(key) && !result.number) { result.number = integer(Number(key), 'number'); continue; }
    if (flags.has(key)) throw new InputError('duplicateFlag');
    flags.add(key);
    if (key === '--json') result.json = true;
    else if (key === '--execute') result.execute = true;
    else if (key === '--publish') result.publish = true;
    else if (key === '--release') result.release = true;
    else if (key === '--auto-continue') result.autoContinue = true;
    else if (key === '--suggest') result.suggest = true;
    else if (key === '--force') result.force = true;
    else if (VALUE_FLAGS.has(key)) {
      const value = argv[++i];
      // 拒絕缺值、雙破折號旗標、單獨 '-' 與 '-h' 誤當作檔案路徑或回覆內容。
      if (!value || value.startsWith('--') || value === '-' || value === '-h') throw new InputError(key);
      if (key === '--config') result.config = value;
      if (key === '--repo') result.repo = repository(value);
      if (key === '--snapshot') result.snapshot = value;
      if (key === '--snapshots') result.snapshots = value;
      if (key === '--workflows-dir') result.workflowsDir = value;
      if (key === '--write') result.writePath = value;
      if (key === '--limit') {
        if (!/^[1-9]\d*$/.test(value)) throw new InputError('limit');
        const n = integer(Number(value), 'limit', 1);
        if (n > MAX_HISTORY_LIMIT) throw new InputError('limit');
        result.limit = n;
      }
      if (key === '--comments') result.comments = value;
      if (key === '--disputed') {
        if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new InputError('disputed');
        result.disputed = integer(Number(value), 'disputed', 0);
      }
      if (key === '--anchor-out') result.anchorOut = value;
      if (key === '--prompt-out') result.promptOut = value;
      if (key === '--input') result.input = value;
      if (key === '--resolve') result.resolveIds = parseCsvIds(value, 'resolve');
      if (key === '--reply-ids') result.replyIds = parseCsvIds(value, 'reply-ids');
      if (key === '--reply') result.reply = value;
      if (key === '--body-file') result.bodyFile = value;
      if (key === '--expect-head') result.expectedHead = sha(value, 'expect-head');
      if (key === '--format') {
        if (value !== 'sarif') throw new InputError('format');
        result.format = value;
      }
      if (key === '--locale') {
        if (!isSupportedLocale(value)) throw new InputError('locale');
        result.locale = value;
      }
    } else throw new InputError('argument');
  }

  if (result.format && (result.json || result.command !== 'audit-history')) throw new InputError('format');
  const hasThreadMutation = result.resolveIds.length > 0 || result.replyIds.length > 0 || result.reply !== undefined || result.bodyFile !== undefined;
  if (result.reply !== undefined && result.bodyFile !== undefined) throw new InputError('reply');
  if (result.command !== 'threads' && hasThreadMutation) throw new InputError('threadsMutation');
  if (result.command !== 'review-post' && result.input !== undefined) throw new InputError('input');
  if (result.command !== 'audit-history' && result.command !== 'init' && (result.snapshots !== undefined || result.limit !== undefined)) {
    throw new InputError('auditHistoryMode');
  }
  const hasInitFlag =
    result.suggest
    || result.workflowsDir !== undefined
    || result.writePath !== undefined
    || result.force;
  if (result.command !== 'init' && hasInitFlag) {
    throw new InputError('initMode');
  }
  const hasHandoffPlanFlag =
    result.comments !== undefined
    || result.disputed !== undefined
    || result.anchorOut !== undefined
    || result.promptOut !== undefined
    || result.autoContinue;
  if (result.command !== 'handoff-plan' && hasHandoffPlanFlag) {
    throw new InputError('handoffPlanMode');
  }

  if (result.command === 'init') {
    if (
      !result.suggest
      || result.number
      || result.config
      || result.snapshot !== undefined
      || result.input !== undefined
      || hasThreadMutation
      || hasHandoffPlanFlag
      || result.execute
      || result.publish
      || result.release
      || result.expectedHead !== undefined
      || result.format !== undefined
    ) {
      throw new InputError('initMode');
    }
    if (result.repo && result.snapshots !== undefined) throw new InputError('initMode');
    if (result.limit !== undefined && !result.repo) throw new InputError('initMode');
    if (result.force && result.writePath === undefined) throw new InputError('initMode');
    return result;
  }

  if (result.command === 'handoff-plan') {
    if (
      result.input !== undefined
      || hasThreadMutation
      || result.execute
      || result.publish
      || result.release
      || result.expectedHead !== undefined
      || result.snapshots !== undefined
      || result.limit !== undefined
    ) {
      throw new InputError('handoffPlanMode');
    }
    const isLive = result.number > 0 && Boolean(result.repo) && result.snapshot === undefined && result.comments === undefined;
    const isOffline = result.snapshot !== undefined && result.number === 0 && !result.repo;
    if (!isLive && !isOffline) throw new InputError('handoffPlanMode');
    if (result.anchorOut !== undefined && result.promptOut !== undefined && resolve(result.anchorOut) === resolve(result.promptOut)) {
      throw new InputError('handoffPlanOut');
    }
    return result;
  }

  if (result.command === 'audit-history') {
    if (
      result.number
      || result.snapshot !== undefined
      || result.input !== undefined
      || hasThreadMutation
      || result.execute
      || result.publish
      || result.release
      || result.expectedHead !== undefined
    ) {
      throw new InputError('auditHistoryMode');
    }
    if (Boolean(result.snapshots) === Boolean(result.repo)) {
      throw new InputError('auditHistoryMode');
    }
    // 離線 --snapshots 與即時 --limit 不可混用，避免使用者誤以為只審計了前 N 筆。
    if (result.snapshots !== undefined && result.limit !== undefined) {
      throw new InputError('auditHistoryMode');
    }
    return result;
  }

  if (result.command === 'review-post') {
    if (result.config || !result.input || !result.repo || result.snapshot || result.number || result.publish || result.release || result.expectedHead) {
      throw new InputError('reviewPostMode');
    }
    return result;
  }

  if (result.command === 'threads' && hasThreadMutation) {
    if (result.config || result.snapshot || !result.number || !result.repo || result.publish || result.release || result.expectedHead) {
      throw new InputError('threadsMutationMode');
    }
    if ((result.reply !== undefined || result.bodyFile !== undefined) && result.replyIds.length === 0 && result.resolveIds.length === 0) {
      throw new InputError('threadIds');
    }
    if (result.replyIds.length > 0 && result.reply === undefined && result.bodyFile === undefined) {
      throw new InputError('reply');
    }
    return result;
  }

  if (!result.config) throw new InputError('config');
  if (result.command === 'check') {
    if (!result.snapshot || result.number || result.repo || result.publish || result.execute || result.expectedHead) throw new InputError('offline mode');
  } else if (result.snapshot || !result.number || !result.repo) throw new InputError('live mode');
  if (result.execute && result.command !== 'merge') throw new InputError('execute');
  if (result.expectedHead && result.command !== 'merge') throw new InputError('expect-head');
  if (result.publish && result.command !== 'gate') throw new InputError('publish');
  if (result.release && !['merge', 'check', 'status'].includes(result.command)) throw new InputError('release');
  return result;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function readRegularFileBounded(path: string, maxBytes: number, field: string): string {
  // 拒絕符號連結與非一般檔案，並以 O_NOFOLLOW 開啟後採位元組上限讀取迴圈，防止 lstat/read TOCTOU 或特殊檔大小歸零造成記憶體耗盡。
  let stat;
  try { stat = lstatSync(path); } catch { throw new InputError(field); }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) throw new InputError(field);
  let fd: number | null = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    fd = openSync(path, constants.O_RDONLY | nofollow);
    const openedStat = fstatSync(fd);
    if (!openedStat.isFile() || openedStat.size > maxBytes) throw new InputError(field);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const buf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
    while (true) {
      const remaining = maxBytes + 1 - totalBytes;
      const bytesRead = readSync(fd, buf, 0, Math.min(buf.length, remaining), null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) throw new InputError(field);
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(field);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 關閉檔案描述符失敗不遮蓋主結果 */ }
    }
  }
}

function readWorkflowDirBounded(dir: string): {
  workflows: Array<{ path: string; content: string }>;
  warnings: string[];
  requiresManualReview: boolean;
} {
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return {
        workflows: [],
        warnings: [`Workflow directory "${safeTerminal(dir)}" was not found; skipped local workflow scan.`],
        requiresManualReview: true,
      };
    }
    throw new InputError('workflowsDir');
  }
  // 拒絕 symlink workflowsDir，避免藉符號連結誘導讀取儲存庫外部 YAML 檔案。
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new InputError('workflowsDir');
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((entry) => /\.ya?ml$/i.test(entry))
      .sort();
  } catch {
    throw new InputError('workflowsDir');
  }
  const warnings: string[] = [];
  let requiresManualReview = false;
  if (entries.length > MAX_WORKFLOW_FILES) {
    entries = entries.slice(0, MAX_WORKFLOW_FILES);
    warnings.push(`Workflow directory exceeded ${MAX_WORKFLOW_FILES} files; only the first ${MAX_WORKFLOW_FILES} were inspected.`);
    requiresManualReview = true;
  }
  const workflows: Array<{ path: string; content: string }> = [];
  for (const entry of entries) {
    const filePath = join(dir, entry);
    workflows.push({
      path: filePath,
      content: readRegularFileBounded(filePath, MAX_WORKFLOW_FILE_BYTES, 'workflowsDir'),
    });
  }
  return { workflows, warnings, requiresManualReview };
}

function jsonFile(path: string): unknown {
  const raw = readRegularFileBounded(path, MAX_JSON_FILE_BYTES, 'JSON file');
  return parseStrictJson(raw, 'JSON file');
}

function writeRegularFileSafe(
  path: string,
  content: string,
  field: string,
  options: { exclusive?: boolean; maxBytes?: number } = {},
): void {
  const maxBytes = options.maxBytes ?? MAX_BODY_FILE_BYTES;
  if (Buffer.byteLength(content, 'utf8') > maxBytes) throw new InputError(field);
  // 允許 macOS /tmp 等合法目錄符號連結（以 statSync 解析父目錄），但對目標檔案本身以 lstat + O_NOFOLLOW 原子拒收符號連結。
  let dirStat;
  try { dirStat = statSync(dirname(path)); } catch { throw new InputError(field); }
  if (!dirStat.isDirectory()) throw new InputError(field);
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(path);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') throw new InputError(field);
  }
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new InputError(field);
  }
  if (options.exclusive && existingStat) {
    throw new InputError('initWriteExists');
  }
  let fd: number | null = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    // 覆寫模式不在 openSync 帶 O_TRUNC，必須先以 fstatSync 確認為一般檔案後才 truncate，避免破壞非一般檔。
    const modeFlags = options.exclusive
      ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow
      : constants.O_WRONLY | constants.O_CREAT | nofollow;
    fd = openSync(path, modeFlags, 0o600);
    if (!fstatSync(fd).isFile()) throw new InputError(field);
    if (!options.exclusive) ftruncateSync(fd, 0);
    writeFileSync(fd, content, 'utf8');
  } catch (err) {
    if (err instanceof InputError) throw err;
    if (options.exclusive && getErrnoCode(err) === 'EEXIST') throw new InputError('initWriteExists');
    throw new InputError(field);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 關閉檔案描述符失敗不遮蓋主結果 */ }
    }
  }
}

function safeTerminal(value: string): string {
  // PR 路徑與遠端名稱是資料，剝除控制碼、雙向控制與零寬隱形字元防止偽造終端機輸出。
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '?');
}

export function main(argv: string[], run: Runner = runGh, write: (line: string) => void = console.log): number {
  const prefs = scanOutputPrefs(argv);
  let locale = prefs.locale;
  // 標記目前是否已進入非冪等或遠端寫入階段；一旦進入，任何 github 錯誤皆不得建議自動重試。
  let mutatingCommand = false;
  try {
    const args = parseArgs(argv);
    if (!args) { write(text('help', locale)); return 0; }
    locale = args.locale;

    if (args.command === 'init') {
      const workflowsDir = args.workflowsDir ?? DEFAULT_WORKFLOWS_DIR;
      const scanned = readWorkflowDirBounded(workflowsDir);
      let snapshots: Snapshot[] = [];
      if (args.snapshots !== undefined) {
        snapshots = parseHistoryBundle(jsonFile(args.snapshots));
      } else if (args.repo) {
        snapshots = collectMergedHistory(run, args.repo, { limit: args.limit });
      }
      const suggestion = suggestPolicy({ workflows: scanned.workflows, snapshots });
      if (scanned.warnings.length > 0) {
        suggestion.warnings.unshift(...scanned.warnings);
      }
      if (scanned.requiresManualReview) {
        suggestion.requiresManualReview = true;
      }
      const serialized = `${JSON.stringify(suggestion.policy, null, 2)}\n`;
      const written = args.writePath !== undefined;
      if (written) {
        writeRegularFileSafe(args.writePath!, serialized, 'write', {
          exclusive: !args.force,
          maxBytes: MAX_JSON_FILE_BYTES,
        });
      }
      const remediation: RemediationEnvelope = suggestion.requiresManualReview
        ? { code: 'manual_review_required', retryable: false, evidenceStatus: 'incomplete', safeNextAction: 'fix_input_or_policy' }
        : { code: 'ready', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' };
      if (args.json) {
        write(JSON.stringify({
          schemaVersion: 1,
          ...suggestion,
          written,
          ...(args.writePath !== undefined ? { path: args.writePath } : {}),
          remediation,
        }));
      } else {
        write(text('initSuggestHeader', locale));
        if (written) write(`${text('initWritten', locale)}: ${safeTerminal(args.writePath!)}`);
        if (suggestion.requiresManualReview) write(text('initManualReview', locale));
        if (suggestion.excludedChecks.length > 0) {
          const excludedSummary = suggestion.excludedChecks
            .map((entry) => `${safeTerminal(entry.name)} (${entry.category})`)
            .join(', ');
          write(`${text('initExcluded', locale)}: ${excludedSummary}`);
        }
        if (suggestion.warnings.length > 0) {
          write(`${text('initWarnings', locale)}:`);
          for (const warning of suggestion.warnings) write(`- ${safeTerminal(warning)}`);
        }
        if (!written) write(JSON.stringify(suggestion.policy, null, 2));
      }
      return 0;
    }

    if (args.command === 'review-post') {
      const payload = validateReviewPayload(jsonFile(args.input!));
      if (args.execute) mutatingCommand = true;
      const result = postReviewRound(run, args.repo, payload, { execute: args.execute });
      if (args.json) {
        const remediation: RemediationEnvelope = result.failedThreads.length > 0
          ? { code: 'review_post_partial_failure', retryable: false, evidenceStatus: 'unknown', safeNextAction: 'inspect_remote_before_retry' }
          : { code: result.dryRun ? 'dry_run' : 'posted', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' };
        write(JSON.stringify({ schemaVersion: 1, ...result, remediation }));
      } else {
        write(text(result.dryRun ? 'reviewDryRun' : result.failedThreads.length ? 'reviewPostFailed' : 'reviewPosted', locale));
        write(`${safeTerminal(result.repository)} #${result.prNumber} ${text('roundLabel', locale)}=${result.round} ${text('decisionLabel', locale)}=${result.decision.action}`);
      }
      return result.failedThreads.length > 0 ? 1 : 0;
    }

    if (args.command === 'audit-history') {
      const policy = args.config ? parsePolicy(jsonFile(args.config)) : null;
      const snapshots = args.snapshots
        ? parseHistoryBundle(jsonFile(args.snapshots))
        : collectMergedHistory(run, args.repo, { limit: args.limit, policy });
      const report = auditHistory(snapshots, policy);
      if (args.json) {
        const remediation: RemediationEnvelope = report.summary.riskyMerged === 0
          ? { code: 'ready', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' }
          : { code: 'history_gaps_found', retryable: false, evidenceStatus: 'complete', safeNextAction: 'fix_pr_or_checks' };
        write(JSON.stringify({ schemaVersion: 1, ...report, remediation }));
      } else if (args.format === 'sarif') {
        write(JSON.stringify(auditHistoryToSarif(report)));
      } else {
        const modeLabel = text(report.mode === 'policy' ? 'historyModePolicy' : 'historyModeBaseline', locale);
        const repoPrefix = safeTerminal(report.repository ?? args.repo);
        write(repoPrefix ? `${repoPrefix} (${modeLabel})` : `(${modeLabel})`);
        write(
          `${text('historySummary', locale)}: ${report.summary.totalMerged} ${text('historyTotal', locale)}, `
          + `${report.summary.cleanMerged} ${text('historyClean', locale)}, `
          + `${report.summary.riskyMerged} ${text('historyRisky', locale)}, `
          + `${report.summary.unpinnedCheckPrs} ${text('historyUnpinned', locale)}`,
        );
        write(
          report.summary.totalMerged === 0
            ? text('historyEmpty', locale)
            : text(report.summary.riskyMerged === 0 ? 'historyAllClean' : 'historyGapsFound', locale),
        );
        for (const pr of report.pullRequests) {
          if (pr.clean) continue;
          const details = pr.findings
            .map((f) => `${text(f.code, locale)}${f.detail ? ` (${safeTerminal(f.detail)})` : ''}`)
            .join('; ');
          write(`#${pr.number} ${pr.head.slice(0, 10)} @${safeTerminal(pr.baseBranch)}: ${details}`);
        }
      }
      return report.summary.riskyMerged === 0 ? 0 : 1;
    }

    if (args.command === 'handoff-plan') {
      const policy = args.config ? parsePolicy(jsonFile(args.config)) : null;
      const snapshot = args.snapshot
        ? parseSnapshot(jsonFile(args.snapshot))
        : collectOptionalPolicySnapshot(run, args.repo, args.number, policy);
      const comments = args.comments
        ? parseReviewIssueComments(jsonFile(args.comments))
        : args.snapshot
          ? []
          : collectPrIssueComments(run, args.repo, args.number);
      const plan = buildHandoffPlan({
        snapshot,
        comments,
        policy,
        autoContinueEnabled: args.autoContinue,
        disputedCount: args.disputed,
      });
      if (args.anchorOut !== undefined) {
        writeRegularFileSafe(args.anchorOut, `${plan.anchorMarkdown}\n`, 'anchorOut');
      }
      const promptWritten = args.promptOut !== undefined && plan.continuePrompt !== null;
      if (promptWritten) {
        writeRegularFileSafe(args.promptOut!, `${plan.continuePrompt}\n`, 'promptOut');
      }
      if (args.json) {
        const remediation: RemediationEnvelope = plan.relayMode === 'continue'
          ? { code: 'handoff_continue', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' }
          : { code: 'handoff_idle', retryable: false, evidenceStatus: 'complete', safeNextAction: 'escalate_to_human' };
        write(JSON.stringify({
          schemaVersion: 1,
          ...plan,
          anchorWritten: args.anchorOut !== undefined,
          promptWritten,
          remediation,
        }));
      } else {
        write(text(plan.relayMode === 'continue' ? 'handoffContinue' : 'handoffIdle', locale));
        const nextDisplay = plan.nextRound !== null ? `next=${plan.nextRound}/${plan.maxRounds}` : `stop=${plan.idleReason}`;
        write(`${safeTerminal(plan.repository)} #${plan.prNumber} ${plan.headSha.slice(0, 10)} round=${plan.completedRounds}/${plan.maxRounds} ${nextDisplay}`);
      }
      return 0;
    }

    const hasThreadMutation = args.resolveIds.length > 0 || args.replyIds.length > 0 || args.reply !== undefined || args.bodyFile !== undefined;
    if (args.command === 'threads' && hasThreadMutation) {
      let replyBody = args.reply;
      if (args.bodyFile !== undefined) {
        replyBody = readRegularFileBounded(args.bodyFile, MAX_BODY_FILE_BYTES, 'bodyFile');
      }
      const effectiveReplyIds = args.replyIds.length ? args.replyIds : (replyBody !== undefined ? args.resolveIds : []);
      if (args.execute) mutatingCommand = true;
      const result = mutateReviewThreads(run, args.repo, args.number, {
        resolveIds: args.resolveIds,
        replyIds: effectiveReplyIds,
        replyBody,
        execute: args.execute,
      });
      if (args.json) {
        const remediation: RemediationEnvelope = {
          code: result.dryRun ? 'dry_run' : 'updated',
          retryable: false,
          evidenceStatus: 'complete',
          safeNextAction: 'proceed',
        };
        write(JSON.stringify({ schemaVersion: 1, ...result, remediation }));
      } else {
        write(text(result.dryRun ? 'threadsDryRun' : 'threadsUpdated', locale));
        write(`${safeTerminal(result.repository)} #${result.prNumber} resolved=${result.resolved.length} replied=${result.replied.length}`);
      }
      return 0;
    }

    const policy = parsePolicy(jsonFile(args.config));
    if (args.command === 'merge') {
      const result = mergePullRequest(run, args.repo, args.number, policy, {
        execute: args.execute, expectedHead: args.expectedHead, releaseAuthorized: args.release,
      });
      if (args.json) {
        const remediation = buildGateRemediation(result.decision, {
          purpose: 'merge',
          mergeable: result.snapshot.mergeable,
          mergeState: result.snapshot.mergeState,
        });
        write(JSON.stringify({ schemaVersion: 1, ...result, ...remediation, remediation }));
      } else {
        write(text(result.merged ? 'merged' : result.decision.ready ? 'ready' : 'blocked', locale));
        for (const reason of result.decision.reasons) write(`${text(reason.code, locale)} ${safeTerminal(reason.detail ?? '')}`.trim());
        if (!args.execute) write(text('dryRun', locale));
      }
      return result.decision.ready ? 0 : 1;
    }
    let publishing: { repository: string; number: number; head: string; base: string; baseBranch: string; state: unknown; draft: unknown } | undefined;
    if (args.publish) {
      const revision = readRevision(run, args.repo, args.number);
      publishing = {
        repository: args.repo,
        number: args.number,
        head: sha(revision.headRefOid, 'head'),
        base: sha(revision.baseRefOid, 'base'),
        baseBranch: String(revision.baseRefName ?? ''),
        state: revision.state,
        draft: revision.isDraft,
      };
      mutatingCommand = true;
      // 先清掉舊綠燈，再讀完整資料；中途 API 出錯時保留 pending，不能沿用過期 success。
      publishStatus(run, publishing, 'pending', text('blocked', locale));
    }
    const purpose = args.command === 'gate' ? 'review' : 'merge';
    const snapshot = args.command === 'check' ? parseSnapshot(jsonFile(args.snapshot!)) : collectSnapshot(run, args.repo, args.number, policy);
    const decision = evaluate(snapshot, policy, { releaseAuthorized: args.release, purpose });
    if (publishing) {
      // 必須同時確認 head、base、baseBranch、state 與 draft 未在讀取期間漂移，避免發佈過期綠燈。
      if (
        publishing.head !== snapshot.head
        || publishing.base !== snapshot.base
        || publishing.baseBranch !== snapshot.baseBranch
        || publishing.state !== snapshot.state
        || publishing.draft !== snapshot.draft
      ) throw new OperationError('changed');
      publishStatus(run, snapshot, decision.ready ? 'success' : 'failure', `#${snapshot.number}@${safeTerminal(snapshot.baseBranch)} ${text(decision.ready ? 'ready' : 'blocked', locale)}`);
    }
    if (args.command === 'threads') {
      const unresolved = snapshot.threads.filter((t) => !t.resolved);
      if (args.json) {
        const remediation: RemediationEnvelope = unresolved.length
          ? { code: 'threads', retryable: false, evidenceStatus: 'complete', safeNextAction: 'resolve_threads' }
          : { code: 'ready', retryable: false, evidenceStatus: 'complete', safeNextAction: 'proceed' };
        write(JSON.stringify({ schemaVersion: 1, threads: unresolved, remediation }));
      } else {
        write(unresolved.map((t) => `${safeTerminal(t.id)} ${safeTerminal(t.path)}`).join('\n'));
      }
      return unresolved.length ? 1 : 0;
    }
    if (args.json) {
      const remediation = buildGateRemediation(decision, {
        purpose,
        mergeable: snapshot.mergeable,
        mergeState: snapshot.mergeState,
      });
      write(JSON.stringify({ schemaVersion: 1, purpose, snapshot, decision, ...remediation, remediation }));
    } else {
      write(`${safeTerminal(snapshot.repository)} #${snapshot.number} ${snapshot.head.slice(0, 10)}`);
      write(text(decision.ready ? 'ready' : 'blocked', locale));
      for (const reason of decision.reasons) write(`${text(reason.code, locale)} ${safeTerminal(reason.detail ?? '')}`.trim());
    }
    return decision.ready ? 0 : 1;
  } catch (error) {
    const code = error instanceof OperationError ? error.code : error instanceof InputError ? 'invalid' : 'error';
    const rawDetail = error instanceof InputError ? safeTerminal(error.field) : undefined;
    // 僅轉譯專屬 CLI 錯誤鍵（duplicateFlag、initWriteExists），避免將 draft/base 等 schema 欄位名稱誤映射成 PR 狀態文案。
    const translateDetail = (rawDetail === 'duplicateFlag' || rawDetail === 'initWriteExists') && !prefs.json && hasMessageKey(rawDetail);
    const detail = rawDetail ? (translateDetail ? text(rawDetail, locale) : rawDetail) : undefined;
    const remediation = buildErrorRemediation({
      errorCode: code,
      detail: error instanceof OperationError ? error.detail : undefined,
      field: rawDetail,
      mutating: mutatingCommand,
    });
    write(
      prefs.json
        ? JSON.stringify({ schemaVersion: 1, error: code, ...(detail ? { field: detail } : {}), ...remediation, remediation })
        : `${text(code, locale)}${detail ? `: ${detail}` : ''}`,
    );
    return 2;
  }
}
function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    // 不寫 import.meta.main（bun build --target=node --format=esm 會轉成 __require.main 引發 ReferenceError），
    // 且排除 .mjs 打包檔，避免 src/bin.ts 打包進 dist/cli.mjs 時 cli.ts 頂層守衛與 bin.ts 各執行一次 main()。
    if (currentFile.endsWith('.mjs')) return false;
    return realpathSync(entry) === currentFile;
  } catch {
    return false;
  }
}
if (isDirectEntrypoint()) process.exitCode = main(process.argv.slice(2));
