#!/usr/bin/env node
/*
檔案用途：以唯讀、可續跑、感知 GitHub API 配額的方式批次執行 audit-history；所在層：實證審計工具腳本。
主要關聯：dist/cli.mjs、scripts/empirical-audit-analyze.mjs、docs/empirical-150-audit.md。
*/
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CLI_PATH = resolve(ROOT_DIR, 'dist/cli.mjs');
const DEFAULT_CACHE_DIR = resolve(ROOT_DIR, '.audit-cache/empirical-150');
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const COHORT_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SECONDARY_RATE_LIMIT_RE = /secondary rate limit|abuse detection|api rate limit|rate limit exceeded|\b429\b|too many requests/i;
const TRANSIENT_ERROR_RE = /\b(502|503|504)\b|bad gateway|service unavailable|gateway timeout|econnreset|etimedout|eai_again|tls handshake|socket hang up|stream timeout/i;

const MESSAGES = {
  en: {
    start: (total, pending, concurrency, limit) => `[audit-runner] Starting: ${total} repos (${pending} pending, concurrency=${concurrency}, limit=${limit}, mode=read-only)`,
    skipCached: (done, total) => `[audit-runner] Skipping ${done}/${total} already-cached repositories.`,
    rateWait: (core, gql, waitSec, wakeIso, done, total) => `[audit-runner] Rate-limit guard paused (core=${core}, graphql=${gql}); sleeping ${waitSec}s until ${wakeIso} (${done}/${total} done).`,
    retry: (anonId, attempt, maxRetries, waitSec, kind) => `[audit-runner] Retrying ${anonId} (attempt ${attempt}/${maxRetries}) in ${waitSec}s due to ${kind}.`,
    progress: (done, ok, err, total, anonId, cohort, sec, status) => `[audit-runner] [${done}/${total}] ${anonId} (${cohort}) ${status} in ${sec}s (ok=${ok}, err=${err})`,
    done: (ok, err, total, wallSec) => `[audit-runner] Finished in ${wallSec}s: ok=${ok}, error=${err}, total=${total}.`,
    interrupted: (done, total) => `[audit-runner] Signal received; stopping after in-flight tasks (${done}/${total} cached).`,
    rateStopped: (core, gql, done, total) => `[audit-runner] Stopped on rate-limit threshold (core=${core}, graphql=${gql}, ${done}/${total} cached).`,
    dryRun: (total, pending) => `[audit-runner] Dry-run validated ${total} repos (${pending} pending). No network calls executed.`,
  },
  zh: {
    start: (total, pending, concurrency, limit) => `[audit-runner] 開始執行：共 ${total} 個倉庫（待掃描 ${pending}，併發=${concurrency}，每倉庫 PR=${limit}，唯讀模式）`,
    skipCached: (done, total) => `[audit-runner] 略過已完成快取 ${done}/${total} 個倉庫。`,
    rateWait: (core, gql, waitSec, wakeIso, done, total) => `[audit-runner] 觸發配額保護（core=${core}, graphql=${gql}），休眠 ${waitSec} 秒至 ${wakeIso}（已完成 ${done}/${total}）。`,
    retry: (anonId, attempt, maxRetries, waitSec, kind) => `[audit-runner] ${anonId} 因 ${kind} 於 ${waitSec} 秒後重試（第 ${attempt}/${maxRetries} 次）。`,
    progress: (done, ok, err, total, anonId, cohort, sec, status) => `[audit-runner] [${done}/${total}] ${anonId} (${cohort}) ${status} ${sec}s（成功=${ok}, 錯誤=${err}）`,
    done: (ok, err, total, wallSec) => `[audit-runner] 執行完成，耗時 ${wallSec}s：成功=${ok}，錯誤=${err}，總計=${total}。`,
    interrupted: (done, total) => `[audit-runner] 收到中斷訊號；等待執行中任務安全落盤後停止（已快取 ${done}/${total}）。`,
    rateStopped: (core, gql, done, total) => `[audit-runner] 已達配額保護門檻並依設定停止（core=${core}, graphql=${gql}，已快取 ${done}/${total}）。`,
    dryRun: (total, pending) => `[audit-runner] 乾跑驗證完成：共 ${total} 個倉庫（待掃描 ${pending}），未發出任何網路請求。`,
  },
  id: {
    start: (total, pending, concurrency, limit) => `[audit-runner] Mulai: ${total} repos (${pending} tertunda, konkurensi=${concurrency}, batas=${limit}, mode=hanya-baca)`,
    skipCached: (done, total) => `[audit-runner] Melewati ${done}/${total} repositori yang sudah di-cache.`,
    rateWait: (core, gql, waitSec, wakeIso, done, total) => `[audit-runner] Penjaga batas kuota aktif (core=${core}, graphql=${gql}); tidur ${waitSec}s hingga ${wakeIso} (${done}/${total} selesai).`,
    retry: (anonId, attempt, maxRetries, waitSec, kind) => `[audit-runner] Mengulang ${anonId} (percobaan ${attempt}/${maxRetries}) dalam ${waitSec}s karena ${kind}.`,
    progress: (done, ok, err, total, anonId, cohort, sec, status) => `[audit-runner] [${done}/${total}] ${anonId} (${cohort}) ${status} dalam ${sec}s (ok=${ok}, err=${err})`,
    done: (ok, err, total, wallSec) => `[audit-runner] Selesai dalam ${wallSec}s: ok=${ok}, error=${err}, total=${total}.`,
    interrupted: (done, total) => `[audit-runner] Sinyal diterima; berhenti setelah tugas aktif selesai (${done}/${total} di-cache).`,
    rateStopped: (core, gql, done, total) => `[audit-runner] Berhenti pada ambang batas kuota (core=${core}, graphql=${gql}, ${done}/${total} di-cache).`,
    dryRun: (total, pending) => `[audit-runner] Dry-run memvalidasi ${total} repos (${pending} tertunda). Tidak ada panggilan jaringan.`,
  },
};

export function repoCacheKey(repo) {
  return createHash('sha256').update(repo.toLowerCase()).digest('hex').slice(0, 24);
}

export function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  // 先寫入同目錄暫存檔再 rename，避免中途中斷或併發讀取產生半截 JSON 快取。
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, filePath);
}

export function parseManifest(raw) {
  const entries = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' && Array.isArray(raw.repositories) ? raw.repositories : null);
  if (!entries || entries.length === 0) {
    throw new Error('Manifest must be a non-empty array or { repositories: [...] }.');
  }
  const seen = new Set();
  return entries.map((item, idx) => {
    if (!item || typeof item !== 'object') throw new Error(`Manifest entry ${idx} must be an object.`);
    const repo = typeof item.repo === 'string' ? item.repo.trim() : '';
    const cohort = typeof item.cohort === 'string' ? item.cohort.trim().toLowerCase() : '';
    if (!REPO_RE.test(repo)) throw new Error(`Invalid repository format at index ${idx}: ${repo}`);
    if (!COHORT_RE.test(cohort)) throw new Error(`Invalid cohort label at index ${idx}: ${cohort}`);
    const lower = repo.toLowerCase();
    if (seen.has(lower)) throw new Error(`Duplicate repository in manifest: ${repo}`);
    seen.add(lower);
    const anonId = typeof item.anonId === 'string' && /^repo-\d{3,4}$/.test(item.anonId)
      ? item.anonId
      : `repo-${String(idx + 1).padStart(3, '0')}`;
    return { repo, cohort, anonId };
  });
}

export function buildAuditArgv(cliPath, repo, limit) {
  if (!REPO_RE.test(repo)) throw new Error(`Refusing unsafe repository name: ${repo}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error(`Invalid limit: ${limit}`);
  // 嚴格固定唯讀子指令 audit-history，不轉發任何寫入旗標，確保批次掃描零副作用。
  return [cliPath, 'audit-history', '--repo', repo, '--limit', String(limit), '--json'];
}

export function classifyFailure(stderrText, exitCode, stdoutText = '') {
  const combined = `${String(stderrText ?? '')}\n${String(stdoutText ?? '')}`;
  if (SECONDARY_RATE_LIMIT_RE.test(combined)) return 'rate_limit';
  if (TRANSIENT_ERROR_RE.test(combined)) return 'transient';
  // audit-history --json 會將錯誤 JSON 寫至 stdout（如 {"schemaVersion":1,"error":"github"} 或 {"error":"invalid","field":"..."}）。
  let jsonErr = null;
  try {
    const parsed = JSON.parse(String(stdoutText ?? '').trim());
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') jsonErr = parsed;
  } catch {
    jsonErr = null;
  }
  if (jsonErr?.error === 'invalid') {
    const field = typeof jsonErr.field === 'string' && jsonErr.field.trim()
      ? jsonErr.field.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')
      : 'unknown';
    return `invalid_${field}`;
  }
  if (/invalid:\s*review\.commit/i.test(combined)) return 'invalid_review_commit';
  if (/could not resolve to a repository|\b404\b|not found/i.test(combined)) return 'not_found';
  if (jsonErr?.error === 'github') return 'github_operation_error';
  if (jsonErr?.error === 'changed') return 'transient';
  if (/exit code|github/i.test(combined) || exitCode === 2) return 'cli_operation_error';
  return 'unknown_error';
}

export function computeRateLimitWaitMs(rate, thresholds, nowMs) {
  if (!rate) return 0;
  const coreLow = Boolean(rate.core && rate.core.remaining < thresholds.minCoreRemaining);
  const gqlLow = Boolean(rate.graphql && rate.graphql.remaining < thresholds.minGraphqlRemaining);
  if (!coreLow && !gqlLow) return 0;
  const resets = [];
  if (coreLow && Number.isFinite(rate.core.reset)) resets.push(rate.core.reset * 1000);
  if (gqlLow && Number.isFinite(rate.graphql.reset)) resets.push(rate.graphql.reset * 1000);
  const targetMs = resets.length ? Math.max(...resets) + 15_000 : nowMs + 60_000;
  // 額外保留 15 秒緩衝避免邊界時鐘誤差；同時下限 5 秒防止忙迴圈查詢配額。
  return Math.max(5_000, targetMs - nowMs);
}

function defaultExecCommand(bin, args, timeoutMs = 600_000) {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      resolvePromise({ exitCode: 124, stdout, stderr: `${stderr}\nETIMEDOUT after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ exitCode: 127, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function parseRateLimitHeaders(rawOutput) {
  const text = String(rawOutput ?? '');
  const getHeader = (name) => {
    const m = text.match(new RegExp(`^${name}:\\s*([^\\r\\n]+)`, 'im'));
    return m ? m[1].trim() : null;
  };
  const limit = Number(getHeader('x-ratelimit-limit'));
  const remaining = Number(getHeader('x-ratelimit-remaining'));
  const reset = Number(getHeader('x-ratelimit-reset'));
  const used = Number(getHeader('x-ratelimit-used'));
  if (!Number.isFinite(remaining) || !Number.isFinite(reset)) return null;
  return {
    limit: Number.isFinite(limit) ? limit : 5000,
    used: Number.isFinite(used) ? used : Math.max(0, 5000 - remaining),
    remaining,
    reset,
  };
}

async function defaultCheckRateLimit() {
  // GET /rate_limit 在高併發掃描時可能回傳陳舊/跨節點快取的 graphql remaining，
  // 因此以 POST /graphql 的 X-Ratelimit-* HTTP 回應標頭作為 GraphQL 配額的權威來源，core 則取 /rate_limit。
  const [restRes, gqlRes] = await Promise.all([
    defaultExecCommand('gh', ['api', 'rate_limit'], 30_000),
    defaultExecCommand('gh', ['api', 'graphql', '-i', '-f', 'query=query{ rateLimit{ remaining } }'], 30_000),
  ]);
  let core = null;
  let restGraphql = null;
  if (restRes.exitCode === 0) {
    try {
      const parsed = JSON.parse(restRes.stdout);
      core = parsed?.resources?.core ?? null;
      restGraphql = parsed?.resources?.graphql ?? null;
    } catch {
      core = null;
    }
  }
  // 即使配額歸零導致 gh exit code=1，HTTP 標頭仍會出現在 stdout，必須照常解析。
  const headerGraphql = parseRateLimitHeaders(`${gqlRes.stdout}\n${gqlRes.stderr}`);
  let graphql = headerGraphql ?? restGraphql;
  if (headerGraphql && restGraphql) {
    // 採較保守的 remaining（取最小值），避免任一節點陳舊值導致誤判仍有配額而連環失敗。
    graphql = headerGraphql.remaining <= restGraphql.remaining ? headerGraphql : restGraphql;
  }
  if (!core && !graphql) return null;
  return { core, graphql };
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function loadCheckpoint(cacheFile, limit) {
  if (!existsSync(cacheFile)) return null;
  try {
    const data = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (data && data.schemaVersion === 1 && data.limit === limit && (data.status === 'ok' || data.status === 'error')) {
      return data;
    }
  } catch {
    return null;
  }
  return null;
}

function redactOutput(text, repo = '') {
  let cleaned = String(text ?? '')
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED_TOKEN]');
  if (repo) cleaned = cleaned.replaceAll(repo, '[REDACTED_REPO]');
  return cleaned.trim().slice(0, 600);
}

export async function runBatchAudit(options) {
  const {
    entries,
    cacheDir = DEFAULT_CACHE_DIR,
    cliPath = DEFAULT_CLI_PATH,
    limit = 20,
    concurrency = 3,
    minCoreRemaining = 250,
    minGraphqlRemaining = 300,
    maxRetries = 4,
    baseBackoffMs = 30_000,
    retryErrors = false,
    stopOnRateLimit = false,
    timeoutMs = 600_000,
    locale = 'en',
    dryRun = false,
    execAudit = async (repo) => defaultExecCommand(process.execPath, buildAuditArgv(cliPath, repo, limit), timeoutMs),
    checkRateLimit = defaultCheckRateLimit,
    sleep = defaultSleep,
    now = () => Date.now(),
    log = (line) => process.stderr.write(`${line}\n`),
    signalRef = { stopped: false },
  } = options;

  const msg = MESSAGES[locale] ?? MESSAGES.en;
  const reposDir = resolve(cacheDir, 'repos');
  mkdirSync(reposDir, { recursive: true });

  const results = new Map();
  const pending = [];
  for (const entry of entries) {
    const file = resolve(reposDir, `${repoCacheKey(entry.repo)}.json`);
    const cached = loadCheckpoint(file, limit);
    if (cached && (cached.status === 'ok' || !retryErrors)) {
      results.set(entry.anonId, cached);
    } else {
      pending.push({ ...entry, file });
    }
  }

  if (dryRun) {
    log(msg.dryRun(entries.length, pending.length));
    return {
      total: entries.length,
      cached: results.size,
      pending: pending.length,
      okCount: [...results.values()].filter((r) => r.status === 'ok').length,
      errorCount: [...results.values()].filter((r) => r.status === 'error').length,
      stoppedByRateLimit: false,
      interrupted: false,
    };
  }

  log(msg.start(entries.length, pending.length, concurrency, limit));
  if (results.size > 0) log(msg.skipCached(results.size, entries.length));

  const startedAtMs = now();
  let stoppedByRateLimit = false;
  let rateCheckChain = Promise.resolve();
  let lastRateCheckMs = 0;
  let lastRate = null;

  const countOk = () => [...results.values()].filter((r) => r.status === 'ok').length;
  const countErr = () => [...results.values()].filter((r) => r.status === 'error').length;

  function writeStateFile() {
    atomicWriteJson(resolve(cacheDir, 'state.json'), {
      schemaVersion: 1,
      updatedAt: new Date(now()).toISOString(),
      limit,
      total: entries.length,
      completed: results.size,
      ok: countOk(),
      errors: countErr(),
      stoppedByRateLimit,
      interrupted: Boolean(signalRef.stopped),
      lastRate,
    });
  }

  async function ensureQuota() {
    // 透過串行化 promise 鏈避免多個併發 worker 同時重複休眠或撞破剩餘配額。
    const task = rateCheckChain.then(async () => {
      while (!signalRef.stopped) {
        const currentMs = now();
        if (lastRate === null || currentMs - lastRateCheckMs >= 15_000) {
          const fresh = await checkRateLimit().catch(() => null);
          if (fresh) {
            lastRate = fresh;
            lastRateCheckMs = currentMs;
          }
        }
        const waitMs = computeRateLimitWaitMs(lastRate, { minCoreRemaining, minGraphqlRemaining }, now());
        if (waitMs <= 0) return true;
        if (stopOnRateLimit) {
          stoppedByRateLimit = true;
          log(msg.rateStopped(lastRate.core?.remaining ?? '?', lastRate.graphql?.remaining ?? '?', results.size, entries.length));
          return false;
        }
        const wakeIso = new Date(now() + waitMs).toISOString();
        log(msg.rateWait(lastRate.core?.remaining ?? '?', lastRate.graphql?.remaining ?? '?', Math.ceil(waitMs / 1000), wakeIso, results.size, entries.length));
        await sleep(waitMs);
        lastRate = null;
      }
      return false;
    });
    rateCheckChain = task.catch(() => false);
    return task;
  }

  let cursor = 0;
  async function worker() {
    while (!signalRef.stopped && !stoppedByRateLimit) {
      const idx = cursor++;
      if (idx >= pending.length) return;
      const item = pending[idx];
      const okQuota = await ensureQuota();
      if (!okQuota) return;

      let attempt = 0;
      let finalRecord = null;
      while (!signalRef.stopped) {
        const t0 = now();
        const res = await execAudit(item.repo);
        const durationMs = Math.max(0, now() - t0);

        // audit-history exit 0 = 全部乾淨，exit 1 = 有風險發現（兩者皆為有效審計 JSON）；exit 2 才是操作或驗證失敗。
        if (res.exitCode === 0 || res.exitCode === 1) {
          let parsed = null;
          try {
            parsed = JSON.parse(res.stdout);
          } catch {
            parsed = null;
          }
          if (parsed && parsed.schemaVersion === 1 && parsed.summary && Array.isArray(parsed.pullRequests)) {
            finalRecord = {
              schemaVersion: 1,
              anonId: item.anonId,
              cohort: item.cohort,
              repo: item.repo,
              limit,
              fetchedAt: new Date(now()).toISOString(),
              durationMs,
              status: 'ok',
              exitCode: res.exitCode,
              attempts: attempt + 1,
              report: parsed,
            };
            break;
          }
        }

        const errorKind = classifyFailure(res.stderr, res.exitCode, res.stdout);
        // audit-history --json 會將暫時性網路/限流錯誤包裝為 {"error":"github"}，故額外容許有限次退避重試，同時避免無限重試永久錯誤。
        const maxKindRetries = errorKind === 'github_operation_error' ? Math.min(maxRetries, 2) : maxRetries;
        const retryable = errorKind === 'rate_limit' || errorKind === 'transient' || errorKind === 'github_operation_error';
        if (retryable && attempt < maxKindRetries && !signalRef.stopped) {
          attempt++;
          const waitMs = Math.min(300_000, baseBackoffMs * (2 ** (attempt - 1)));
          log(msg.retry(item.anonId, attempt, maxKindRetries, Math.ceil(waitMs / 1000), errorKind));
          // 重試前強制重新查詢配額，若已觸發主配額上限則等待至 reset。
          lastRate = null;
          if (errorKind === 'rate_limit' || errorKind === 'github_operation_error') {
            const quotaOk = await ensureQuota();
            if (!quotaOk) return;
          }
          await sleep(waitMs);
          continue;
        }

        finalRecord = {
          schemaVersion: 1,
          anonId: item.anonId,
          cohort: item.cohort,
          repo: item.repo,
          limit,
          fetchedAt: new Date(now()).toISOString(),
          durationMs,
          status: 'error',
          exitCode: res.exitCode,
          attempts: attempt + 1,
          errorKind,
          stderrSummary: redactOutput(res.stderr || res.stdout, item.repo),
        };
        break;
      }

      if (!finalRecord) return;
      atomicWriteJson(item.file, finalRecord);
      results.set(item.anonId, finalRecord);
      writeStateFile();
      log(msg.progress(
        results.size,
        countOk(),
        countErr(),
        entries.length,
        item.anonId,
        item.cohort,
        (finalRecord.durationMs / 1000).toFixed(1),
        finalRecord.status === 'ok' ? 'ok' : `error(${finalRecord.errorKind})`,
      ));
    }
  }

  writeStateFile();
  const workerCount = Math.max(1, Math.min(concurrency, pending.length || 1));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  writeStateFile();

  const wallSec = ((now() - startedAtMs) / 1000).toFixed(1);
  if (signalRef.stopped) log(msg.interrupted(results.size, entries.length));
  log(msg.done(countOk(), countErr(), entries.length, wallSec));

  return {
    total: entries.length,
    cached: results.size,
    pending: Math.max(0, entries.length - results.size),
    okCount: countOk(),
    errorCount: countErr(),
    stoppedByRateLimit,
    interrupted: Boolean(signalRef.stopped),
  };
}

function parseCliArgs(argv) {
  const opts = {
    manifest: '',
    cacheDir: DEFAULT_CACHE_DIR,
    cliPath: DEFAULT_CLI_PATH,
    limit: 20,
    concurrency: 3,
    minCoreRemaining: 250,
    minGraphqlRemaining: 300,
    maxRetries: 4,
    retryErrors: false,
    stopOnRateLimit: false,
    locale: 'en',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--retry-errors') { opts.retryErrors = true; continue; }
    if (key === '--stop-on-rate-limit') { opts.stopOnRateLimit = true; continue; }
    if (key === '--dry-run') { opts.dryRun = true; continue; }
    const val = argv[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for flag ${key}`);
    if (key === '--manifest') opts.manifest = resolve(val);
    else if (key === '--cache-dir') opts.cacheDir = resolve(val);
    else if (key === '--cli-path') opts.cliPath = resolve(val);
    else if (key === '--limit') opts.limit = Number(val);
    else if (key === '--concurrency') opts.concurrency = Number(val);
    else if (key === '--min-core') opts.minCoreRemaining = Number(val);
    else if (key === '--min-graphql') opts.minGraphqlRemaining = Number(val);
    else if (key === '--max-retries') opts.maxRetries = Number(val);
    else if (key === '--locale' && ['en', 'zh', 'id'].includes(val)) opts.locale = val;
    else throw new Error(`Unknown flag or invalid value: ${key} ${val}`);
  }
  if (!opts.manifest) throw new Error('--manifest <path> is required.');
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 50) throw new Error('--limit must be 1..50.');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 8) throw new Error('--concurrency must be 1..8.');
  if (!Number.isInteger(opts.minCoreRemaining) || opts.minCoreRemaining < 0) throw new Error('--min-core must be >= 0.');
  if (!Number.isInteger(opts.minGraphqlRemaining) || opts.minGraphqlRemaining < 0) throw new Error('--min-graphql must be >= 0.');
  if (!Number.isInteger(opts.maxRetries) || opts.maxRetries < 0 || opts.maxRetries > 10) throw new Error('--max-retries must be 0..10.');
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const entries = parseManifest(JSON.parse(readFileSync(opts.manifest, 'utf8')));
  const signalRef = { stopped: false };
  process.on('SIGINT', () => { signalRef.stopped = true; });
  process.on('SIGTERM', () => { signalRef.stopped = true; });
  const summary = await runBatchAudit({ ...opts, entries, signalRef });
  process.exit(summary.stoppedByRateLimit || summary.interrupted ? 2 : 0);
}
