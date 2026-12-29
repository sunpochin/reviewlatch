#!/usr/bin/env bun
/*
檔案用途：可獨立安裝的命令列入口；所在層：CLI；主要關聯：policy、github、delivery、history、review-loop、review-post、threads-write、i18n。
*/
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from './gate.ts';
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
import { InputError, integer, parseSnapshot, parseStrictJson, repository, sha } from './model.ts';
import { parsePolicy } from './policy.ts';
import { detectLocale, hasMessageKey, isSupportedLocale, text, type Locale } from './i18n.ts';
import { buildHandoffPlan, parseReviewIssueComments, validateReviewPayload } from './review-loop.ts';
import { postReviewRound } from './review-post.ts';
import { mutateReviewThreads } from './threads-write.ts';

const MAX_JSON_FILE_BYTES = 1_048_576;
const MAX_BODY_FILE_BYTES = 65_536;
const VALUE_FLAGS = new Set([
  '--config', '--repo', '--snapshot', '--snapshots', '--limit', '--locale', '--expect-head', '--format',
  '--input', '--resolve', '--reply-ids', '--reply', '--body-file',
  '--comments', '--disputed', '--anchor-out', '--prompt-out',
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
  };
  if (!['check', 'status', 'threads', 'merge', 'gate', 'review-post', 'audit-history', 'handoff-plan'].includes(result.command)) throw new InputError('command');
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
    else if (VALUE_FLAGS.has(key)) {
      const value = argv[++i];
      // 拒絕缺值、雙破折號旗標、單獨 '-' 與 '-h' 誤當作檔案路徑或回覆內容。
      if (!value || value.startsWith('--') || value === '-' || value === '-h') throw new InputError(key);
      if (key === '--config') result.config = value;
      if (key === '--repo') result.repo = repository(value);
      if (key === '--snapshot') result.snapshot = value;
      if (key === '--snapshots') result.snapshots = value;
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
  if (result.command !== 'audit-history' && (result.snapshots !== undefined || result.limit !== undefined)) {
    throw new InputError('auditHistoryMode');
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

function readRegularFileBounded(path: string, maxBytes: number, field: string): string {
  // 拒絕符號連結與非一般檔案，並先檢查位元組上限，防止 symlink 讀取任意檔或超大 payload 耗盡記憶體。
  let stat;
  try { stat = lstatSync(path); } catch { throw new InputError(field); }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) throw new InputError(field);
  try { return readFileSync(path, 'utf8'); } catch { throw new InputError(field); }
}

function jsonFile(path: string): unknown {
  const raw = readRegularFileBounded(path, MAX_JSON_FILE_BYTES, 'JSON file');
  return parseStrictJson(raw, 'JSON file');
}

function writeRegularFileSafe(path: string, content: string, field: string): void {
  if (Buffer.byteLength(content, 'utf8') > MAX_BODY_FILE_BYTES) throw new InputError(field);
  // 允許 macOS /tmp 等合法目錄符號連結（以 statSync 解析父目錄），但對目標檔案本身以 lstat + O_NOFOLLOW 原子拒收符號連結。
  let dirStat;
  try { dirStat = statSync(dirname(path)); } catch { throw new InputError(field); }
  if (!dirStat.isDirectory()) throw new InputError(field);
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw new InputError(field);
  }
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw new InputError(field);
  }
  let fd: number | null = null;
  try {
    const nofollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | nofollow, 0o600);
    if (!fstatSync(fd).isFile()) throw new InputError(field);
    writeFileSync(fd, content, 'utf8');
  } catch (err) {
    if (err instanceof InputError) throw err;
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
  try {
    const args = parseArgs(argv);
    if (!args) { write(text('help', locale)); return 0; }
    locale = args.locale;

    if (args.command === 'review-post') {
      const payload = validateReviewPayload(jsonFile(args.input!));
      const result = postReviewRound(run, args.repo, payload, { execute: args.execute });
      if (args.json) {
        write(JSON.stringify({ schemaVersion: 1, ...result }));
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
        write(JSON.stringify({ schemaVersion: 1, ...report }));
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
        write(JSON.stringify({
          schemaVersion: 1,
          ...plan,
          anchorWritten: args.anchorOut !== undefined,
          promptWritten,
        }));
      } else {
        write(text(plan.relayMode === 'continue' ? 'handoffContinue' : 'handoffIdle', locale));
        const nextDisplay = plan.idleReason === null && plan.nextRound !== null
          ? `next=${plan.nextRound}/${plan.maxRounds}`
          : `stop=${safeTerminal(plan.idleReason ?? 'idle')}`;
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
      const result = mutateReviewThreads(run, args.repo, args.number, {
        resolveIds: args.resolveIds,
        replyIds: effectiveReplyIds,
        replyBody,
        execute: args.execute,
      });
      if (args.json) {
        write(JSON.stringify({ schemaVersion: 1, ...result }));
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
      if (args.json) write(JSON.stringify({ schemaVersion: 1, ...result }));
      else {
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
      // 先清掉舊綠燈，再讀完整資料；中途 API 出錯時保留 pending，不能沿用過期 success。
      publishStatus(run, publishing, 'pending', text('blocked', locale));
    }
    const snapshot = args.command === 'check' ? parseSnapshot(jsonFile(args.snapshot!)) : collectSnapshot(run, args.repo, args.number, policy);
    const decision = evaluate(snapshot, policy, { releaseAuthorized: args.release, purpose: args.command === 'gate' ? 'review' : 'merge' });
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
      write(args.json ? JSON.stringify({ schemaVersion: 1, threads: unresolved }) : unresolved.map((t) => `${safeTerminal(t.id)} ${safeTerminal(t.path)}`).join('\n'));
      return unresolved.length ? 1 : 0;
    }
    if (args.json) write(JSON.stringify({ schemaVersion: 1, purpose: args.command === 'gate' ? 'review' : 'merge', snapshot, decision }));
    else {
      write(`${safeTerminal(snapshot.repository)} #${snapshot.number} ${snapshot.head.slice(0, 10)}`);
      write(text(decision.ready ? 'ready' : 'blocked', locale));
      for (const reason of decision.reasons) write(`${text(reason.code, locale)} ${safeTerminal(reason.detail ?? '')}`.trim());
    }
    return decision.ready ? 0 : 1;
  } catch (error) {
    const code = error instanceof OperationError ? error.code : error instanceof InputError ? 'invalid' : 'error';
    const rawDetail = error instanceof InputError ? safeTerminal(error.field) : undefined;
    // 僅轉譯專屬參數錯誤鍵 duplicateFlag，避免將 draft/base 等 schema 欄位名稱誤映射成 PR 狀態文案。
    const detail = rawDetail ? (rawDetail === 'duplicateFlag' && !prefs.json && hasMessageKey(rawDetail) ? text(rawDetail, locale) : rawDetail) : undefined;
    write(prefs.json ? JSON.stringify({ schemaVersion: 1, error: code, ...(detail ? { field: detail } : {}) }) : `${text(code, locale)}${detail ? `: ${detail}` : ''}`);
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
