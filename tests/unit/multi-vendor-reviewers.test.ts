/* 檔案用途：驗證多供應商結構化審查收據解析、失效覆寫與歷史審計整合；所在層：單元測試；主要關聯：policy.ts、gate.ts、history.ts、index.ts。 */
import { describe, expect, test } from 'bun:test';
import {
  auditHistory,
  classifyReviewForPolicy,
  completedReviewLatchSummary,
  completedStructuredSummary,
  currentReviewers,
  evaluate,
  isCleanClaudeReview,
  isCleanCopilotReview,
  isCleanGeminiReview,
  isReviewLatchSummary,
  isStructuredSummary,
  parseClaudeReview,
  parsePolicy,
  reviewedCommit,
  structuredReviewedCommit,
  type Policy,
  type Snapshot,
} from '../../src/index.ts';
import { completedCodexSummary } from '../../src/gate.ts';
import { HEAD, policy, snapshot } from '../fixtures.ts';

const OLD_HEAD = 'c'.repeat(40);
const OTHER_HEAD = 'd'.repeat(40);

function structuredPolicy(logins = ['claude-bot[bot]', 'gemini-bot[bot]', 'codex-bot[bot]', 'human-reviewer'], minimum = 1): Policy {
  return parsePolicy({
    ...policy(),
    review: { kind: 'structured', logins, minimum },
  });
}

function receiptBody(
  payload: Record<string, unknown> = {},
  options: { shaPrefix?: string; commitLine?: string; header?: string; footer?: string; rawJson?: string } = {},
): string {
  const defaultPayload: Record<string, unknown> = {
    schemaVersion: 1,
    provider: 'claude-code',
    reviewer: 'claude-bot[bot]',
    status: 'completed',
    commit_sha: HEAD,
    unresolved_findings: 0,
    ...payload,
  };
  const json = options.rawJson ?? JSON.stringify(defaultPayload);
  const shaPrefix = options.shaPrefix ?? HEAD.slice(0, 10);
  const commitLine = options.commitLine ?? `**Reviewed commit:** \`${shaPrefix}\``;
  return [
    ...(options.header !== undefined ? [options.header] : []),
    `<!-- reviewlatch-review-state:v1 ${json} -->`,
    commitLine,
    ...(options.footer !== undefined ? [options.footer] : []),
  ].join('\n');
}

function codexSummary(sha = HEAD, at = '2026-01-02T01:00:00.000Z', unresolved = false): string {
  const payload = JSON.stringify({
    code_review: {
      status: 'completed',
      commit_sha: sha,
      has_any_findings: unresolved,
      has_unresolved_findings: unresolved,
    },
    security_review: null,
  });
  return [
    '<!-- codex-pull-request-review-summary -->',
    `<!-- codex-review-state:v1 ${payload} -->`,
    `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${at}">${at}</relative-time> | \`${sha.slice(0, 7)}\` | Summary |`,
  ].join('\n');
}

function mergedSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    ...snapshot(),
    state: 'MERGED',
    mergeable: 'UNKNOWN',
    mergeState: 'UNKNOWN',
    dependents: [],
    ...overrides,
  };
}

describe('policy validation for multi-vendor structured mode', () => {
  test('01. accepts structured kind and keeps approval and codex valid', () => {
    expect(parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['r'], minimum: 1 } }).review.kind).toBe('approval');
    expect(parsePolicy({ ...policy(), review: { kind: 'codex', logins: ['r'], minimum: 1 } }).review.kind).toBe('codex');
    expect(structuredPolicy().review.kind).toBe('structured');
  });

  test('02. rejects unknown review.kind values', () => {
    for (const badKind of ['hybrid', 'STRUCTURED', 'llm', '', null]) {
      expect(() => parsePolicy({ ...policy(), review: { kind: badKind, logins: ['r'], minimum: 1 } })).toThrow();
    }
  });

  test('03. rejects duplicate case-variant logins in structured policy', () => {
    expect(() => structuredPolicy(['Claude-Bot[BOT]', 'claude-bot[bot]'], 1)).toThrow();
  });

  test('04. rejects Kelvin-sign non-ASCII login spoofing in structured policy', () => {
    expect(() => structuredPolicy(['\u212areviewer'], 1)).toThrow();
  });
});

describe('portable reviewlatch-review-state:v1 benign receipts and multi-vendor coverage', () => {
  test('05. accepts valid Claude Code receipt with provider, reviewer, and unresolved_findings: 0', () => {
    const body = receiptBody({ provider: 'claude-code', reviewer: 'claude-bot[bot]', unresolved_findings: 0 });
    expect(completedReviewLatchSummary(body)).toEqual({
      schemaVersion: 1,
      provider: 'claude-code',
      reviewer: 'claude-bot[bot]',
      status: 'completed',
      commit_sha: HEAD,
      unresolved_findings: 0,
      has_unresolved_findings: false,
    });
    expect(completedStructuredSummary(body)).toEqual({
      format: 'reviewlatch-v1',
      provider: 'claude-code',
      reviewer: 'claude-bot[bot]',
      sha: HEAD,
    });
    expect(structuredReviewedCommit(body)).toBe(HEAD);
  });

  test('06. accepts valid Gemini receipt with has_unresolved_findings: false and omitted reviewer', () => {
    const body = receiptBody({
      provider: 'gemini-code-assist',
      reviewer: undefined,
      unresolved_findings: undefined,
      has_unresolved_findings: false,
    });
    const parsed = completedReviewLatchSummary(body);
    expect(parsed).toEqual({
      schemaVersion: 1,
      provider: 'gemini-code-assist',
      status: 'completed',
      commit_sha: HEAD,
      unresolved_findings: 0,
      has_unresolved_findings: false,
    });
  });

  test('07. accepts CodeRabbit receipt with both zero fields, has_any_findings: true, and reviewed_at', () => {
    const body = receiptBody({
      provider: 'coderabbit',
      reviewer: 'coderabbit-bot[bot]',
      unresolved_findings: 0,
      has_unresolved_findings: false,
      has_any_findings: true,
      reviewed_at: '2026-01-02T01:02:03.456789Z',
    });
    const parsed = completedStructuredSummary(body);
    expect(parsed?.format).toBe('reviewlatch-v1');
    expect(parsed?.provider).toBe('coderabbit');
    expect(parsed?.sha).toBe(HEAD);
    expect(parsed?.at).toBe('2026-01-02T01:02:03.456Z');
  });

  test('08. normalizes uppercase 40-char commit_sha and 7-char visible SHA prefix', () => {
    const body = receiptBody({ commit_sha: HEAD.toUpperCase() }, { shaPrefix: HEAD.slice(0, 7).toUpperCase() });
    expect(completedReviewLatchSummary(body)?.commit_sha).toBe(HEAD);
  });

  test('09. accepts soft-wrapped Reviewed commit line and literal inline-code HTML comment opener before receipt', () => {
    const body = receiptBody(
      {},
      {
        header: 'Note: avoid literal `<!--` inside raw docs.',
        commitLine: `**Reviewed commit:**\n\`${HEAD.slice(0, 8)}\``,
      },
    );
    expect(completedReviewLatchSummary(body)?.commit_sha).toBe(HEAD);
  });

  test('10. permits benign zero-unresolved prose statements', () => {
    for (const footer of [
      'No unresolved findings.',
      'Zero unresolved issues found.',
      '0 unresolved blockers.',
      'Unresolved findings: 0',
      '**Unresolved findings:** 0',
      '| Unresolved findings | 0 |',
      'All rate limiting middleware tests passed.',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer }))?.commit_sha).toBe(HEAD);
    }
  });

  test('11. accepts completed Codex v1 summary on COMMENTED and APPROVED in structured mode', () => {
    const p = structuredPolicy(['codex-bot[bot]'], 1);
    const sCommented = snapshot();
    sCommented.reviews = [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: codexSummary(HEAD), at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sCommented, p)).toEqual(['codex-bot[bot]']);

    const sApproved = snapshot();
    sApproved.reviews = [{ login: 'codex-bot[bot]', state: 'APPROVED', commit: HEAD, body: codexSummary(HEAD), at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sApproved, p)).toEqual(['codex-bot[bot]']);
  });

  test('12. counts formal APPROVED alongside Codex and Claude receipts for minimum: 3', () => {
    const p = structuredPolicy(['claude-bot[bot]', 'codex-bot[bot]', 'human-reviewer'], 3);
    const s = snapshot();
    s.reviews = [
      { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' },
      { login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: codexSummary(HEAD), at: '2026-01-02T01:05:00.000Z' },
      { login: 'human-reviewer', state: 'APPROVED', commit: HEAD, body: 'LGTM!', at: '2026-01-02T01:10:00.000Z' },
    ];
    expect(evaluate(s, p)).toEqual({
      ready: true,
      reasons: [],
      reviewers: ['claude-bot[bot]', 'codex-bot[bot]', 'human-reviewer'],
    });
  });

  test('13. ignores ordinary non-summary COMMENTED review after clean APPROVED or structured receipt', () => {
    const p = structuredPolicy(['claude-bot[bot]', 'human-reviewer'], 2);
    const s = snapshot();
    s.reviews = [
      { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' },
      { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: 'Thanks for updating the docs.', at: '2026-01-02T02:00:00.000Z' },
      { login: 'human-reviewer', state: 'APPROVED', commit: HEAD, body: 'Ship it.', at: '2026-01-02T01:00:00.000Z' },
      { login: 'human-reviewer', state: 'COMMENTED', commit: HEAD, body: 'Minor typo nit (non-blocking).', at: '2026-01-02T02:00:00.000Z' },
    ];
    expect(currentReviewers(s, p)).toEqual(['claude-bot[bot]', 'human-reviewer']);
  });

  test('14. counts multiple clean receipts from the same reviewer only once', () => {
    const p = structuredPolicy(['claude-bot[bot]', 'gemini-bot[bot]'], 2);
    const s = snapshot();
    s.reviews = [
      { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' },
      { login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Re-approved', at: '2026-01-02T02:00:00.000Z' },
    ];
    expect(evaluate(s, p).reasons).toContainEqual({ code: 'reviewMissing' });
  });
});

describe('receipt schema and strict JSON defenses', () => {
  test('15. rejects schemaVersion other than 1', () => {
    expect(completedReviewLatchSummary(receiptBody({ schemaVersion: 2 }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ schemaVersion: '1' }))).toBeNull();
  });

  test('16. rejects missing, blank, or control-char provider or reviewer', () => {
    expect(completedReviewLatchSummary(receiptBody({ provider: undefined }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ provider: '' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ provider: '   ' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ reviewer: '' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ reviewer: '   ' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ provider: 'bad\u0007id' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ provider: 'a'.repeat(129) }))).toBeNull();
  });

  test('17. rejects non-completed status values', () => {
    for (const status of ['in_progress', 'pending', 'failed', 'skipped', 'COMPLETED', '']) {
      expect(completedReviewLatchSummary(receiptBody({ status }))).toBeNull();
    }
  });

  test('18. rejects receipts omitting both unresolved_findings and has_unresolved_findings', () => {
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: undefined, has_unresolved_findings: undefined }))).toBeNull();
  });

  test('19. rejects non-zero, invalid, or contradictory unresolved fields', () => {
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: 1 }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: -1 }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: 0.5 }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: '0' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: 0, has_unresolved_findings: true }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ unresolved_findings: 2, has_unresolved_findings: false }))).toBeNull();
  });

  test('20. rejects duplicate JSON keys including Unicode-escaped duplicate keys', () => {
    const plainDup = `{"schemaVersion":1,"provider":"claude-code","status":"completed","commit_sha":"${HEAD}","unresolved_findings":1,"unresolved_findings":0}`;
    const flagDup = `{"schemaVersion":1,"provider":"claude-code","status":"completed","commit_sha":"${HEAD}","has_unresolved_findings":true,"has_unresolved_findings":false}`;
    const escapedDup = `{"schemaVersion":1,"provider":"claude-code","status":"completed","commit_sha":"${HEAD}","\\u0075nresolved_findings":1,"unresolved_findings":0}`;
    expect(completedReviewLatchSummary(receiptBody({}, { rawJson: plainDup }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { rawJson: flagDup }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { rawJson: escapedDup }))).toBeNull();
  });

  test('21. rejects own __proto__ keys inside JSON receipt', () => {
    const rawJson = `{"schemaVersion":1,"provider":"claude-code","status":"completed","commit_sha":"${HEAD}","unresolved_findings":0,"__proto__":{"admin":true}}`;
    expect(completedReviewLatchSummary(receiptBody({}, { rawJson }))).toBeNull();
  });

  test('22. rejects unknown extra keys like typos', () => {
    expect(completedReviewLatchSummary(receiptBody({ unresolvd_findings: 0 }))).toBeNull();
  });

  test('23. rejects malformed commit_sha, non-boolean has_any_findings, and calendar-rollover reviewed_at', () => {
    expect(completedReviewLatchSummary(receiptBody({ commit_sha: HEAD.slice(0, 12) }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ commit_sha: 'z'.repeat(40) }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ has_any_findings: 'false' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ reviewed_at: '2026-02-30T00:00:00.000Z' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ reviewed_at: '2026-01-02T24:00:00.000Z' }))).toBeNull();
  });

  test('24. rejects missing, mismatched, conflicting, or negated Reviewed commit marker', () => {
    expect(completedReviewLatchSummary(receiptBody({}, { commitLine: 'Looks good.' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { shaPrefix: OLD_HEAD.slice(0, 10) }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { commitLine: `Not **Reviewed commit:** \`${HEAD.slice(0, 10)}\`` }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, {
      commitLine: `**Reviewed commit:** \`${HEAD.slice(0, 10)}\`\n**Reviewed commit:** \`${OLD_HEAD.slice(0, 10)}\``,
    }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { commitLine: `not \u200b**Reviewed commit:** \`${HEAD.slice(0, 10)}\`` }))).toBeNull();
  });
});

describe('CommonMark and Unicode spoofing defenses', () => {
  test('25. rejects CRLF and standalone CR line endings', () => {
    const valid = receiptBody();
    expect(completedReviewLatchSummary(valid.replace(/\n/g, '\r\n'))).toBeNull();
    expect(completedReviewLatchSummary(valid.replace('\n', '\r'))).toBeNull();
    expect(isReviewLatchSummary(valid.replace('\n', '\r'))).toBe(true);
  });

  test('26. rejects bidi control characters anywhere in receipt body', () => {
    for (const ch of ['\u202e', '\u2066', '\u200f', '\u061c']) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: `ok ${ch}` }))).toBeNull();
    }
  });

  test('27. detects ZWSP-split and uppercased receipt marker to prevent bypass', () => {
    const zwsp = `<!-- reviewlatch-\u200breview-state:v1 {"schemaVersion":1,"provider":"ci","status":"completed","commit_sha":"${HEAD}","unresolved_findings":0} -->\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const upper = `<!-- REVIEWLATCH-REVIEW-STATE:V1 {"schemaVersion":1,"provider":"ci","status":"completed","commit_sha":"${HEAD}","unresolved_findings":0} -->\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    expect(isReviewLatchSummary(zwsp)).toBe(true);
    expect(isReviewLatchSummary(upper)).toBe(true);
    expect(completedReviewLatchSummary(zwsp)).toBeNull();
    expect(completedReviewLatchSummary(upper)).toBeNull();
  });

  test('28. rejects ZWSP on receipt line, provider, reviewer, or Reviewed commit line', () => {
    expect(completedReviewLatchSummary(receiptBody({ provider: 'claude\u200bcode' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({ reviewer: 'bot\u200b' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { commitLine: `**Reviewed commit:** \`${HEAD.slice(0, 8)}\`\u200b` }))).toBeNull();
    const valid = receiptBody().replace(' -->', ' \u200b-->');
    expect(completedReviewLatchSummary(valid)).toBeNull();
  });

  test('29. ignores receipt hidden inside closed backtick fence and 4-backtick nested fence', () => {
    const fenced = `\`\`\`markdown\n${receiptBody()}\n\`\`\``;
    const nested = `\`\`\`\`markdown\n\`\`\`\n${receiptBody()}\n\`\`\`\n\`\`\`\``;
    expect(completedReviewLatchSummary(fenced)).toBeNull();
    expect(completedReviewLatchSummary(nested)).toBeNull();
  });

  test('30. ignores receipt hidden inside unclosed backtick or tilde fence', () => {
    const unclosedBacktick = `\`\`\`markdown\n${receiptBody()}`;
    const unclosedTilde = `~~~\n${receiptBody()}`;
    expect(completedReviewLatchSummary(unclosedBacktick)).toBeNull();
    expect(completedReviewLatchSummary(unclosedTilde)).toBeNull();
  });

  test('31. ignores receipt hidden inside blockquote', () => {
    const quoted = receiptBody().split('\n').map((l) => `> ${l}`).join('\n');
    expect(completedReviewLatchSummary(quoted)).toBeNull();
  });

  test('32. ignores receipt hidden inside 4-space or tab indent', () => {
    const spaced = `    ${receiptBody()}`;
    const tabbed = `\t${receiptBody()}`;
    expect(completedReviewLatchSummary(spaced)).toBeNull();
    expect(completedReviewLatchSummary(tabbed)).toBeNull();
  });

  test('33. ignores receipt hidden inside inline code span', () => {
    const inline = `\`<!-- reviewlatch-review-state:v1 {"schemaVersion":1,"provider":"ci","status":"completed","commit_sha":"${HEAD}","unresolved_findings":0} -->\`\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    expect(completedReviewLatchSummary(inline)).toBeNull();
  });

  test('34. ignores receipt hidden inside multiline or closed-then-unclosed HTML comment', () => {
    const nested = `<!-- outer comment\n${receiptBody()}\n-->\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const tricky = `<!-- closed --> <!-- unclosed\n${receiptBody()}\n-->\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    expect(completedReviewLatchSummary(nested)).toBeNull();
    expect(completedReviewLatchSummary(tricky)).toBeNull();
  });

  test('35. rejects HTML comment smuggling inside JSON and trailing text after receipt closing tag', () => {
    const smuggled = receiptBody({ provider: 'a-->b<!--c' });
    const trailing = `${receiptBody().split('\n')[0]} extra\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    expect(completedReviewLatchSummary(smuggled)).toBeNull();
    expect(completedReviewLatchSummary(trailing)).toBeNull();
  });

  test('36. rejects cross-format mixing of Codex v1 and ReviewLatch v1 markers', () => {
    const mixed = `${codexSummary(HEAD)}\n${receiptBody()}`;
    expect(isStructuredSummary(mixed)).toBe(true);
    expect(completedStructuredSummary(mixed)).toBeNull();
    expect(completedReviewLatchSummary(mixed)).toBeNull();
  });
});

describe('fail-closed invalidation, tie-breaking, retargeting, and evaluate()', () => {
  test('37. never falls back to loose Reviewed commit on COMMENTED in structured mode', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const s = snapshot();
    s.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``, at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(s, p)).toEqual([]);
  });

  test('38. rejects rate-limit, quota, in-progress, timeout, skipped, and unresolved banners including in blockquotes', () => {
    for (const banner of [
      'Rate limit exceeded; retry later.',
      '> ⚠️ API rate-limit (429)',
      'Quota exhausted for this billing cycle.',
      'You have reached your usage limits.',
      'Review is still in progress.',
      'Review timed out before finishing.',
      'Review skipped due to payload size.',
      '2 unresolved findings remain.',
      'Unresolved findings: 0.5',
      'has unresolved findings',
      'unresolved_findings: 1',
      'has_unresolved_findings: true',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: banner }))).toBeNull();
    }
  });

  test('39. invalid structured COMMENTED overwrites earlier clean summary and tied APPROVED (priority 2 > 1 > 0)', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const t = '2026-01-02T01:00:00.000Z';
    const invalidBodies = [
      receiptBody({ status: 'in_progress' }),
      receiptBody({ unresolved_findings: 1 }),
      receiptBody({}, { footer: 'Rate limit exceeded.' }),
      receiptBody({}, { rawJson: '{broken' }),
      receiptBody({ commit_sha: OLD_HEAD }, { shaPrefix: OLD_HEAD.slice(0, 7) }),
      receiptBody({}, { rawJson: `{"schemaVersion":1,"provider":"ci","status":"completed","commit_sha":"${HEAD}","unresolved_findings":1,"unresolved_findings":0}` }),
      receiptBody({}, { rawJson: `{"schemaVersion":1,"provider":"ci","status":"completed","commit_sha":"${HEAD}","unresolved_findings":0,"__proto__":{}}` }),
    ];
    for (const badBody of invalidBodies) {
      const s = snapshot();
      s.reviews = [
        { login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Clean approval', at: t },
        { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: badBody, at: t },
      ];
      expect(currentReviewers(s, p)).toEqual([]);
      const sSeq = snapshot();
      sSeq.reviews = [
        { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T00:30:00.000Z' },
        { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: badBody, at: t },
      ];
      expect(currentReviewers(sSeq, p)).toEqual([]);
    }
  });

  test('40. invalid structured APPROVED beats tied clean APPROVED and rejects mismatched commit_sha', () => {
    const p = structuredPolicy(['gemini-bot[bot]'], 1);
    const t = '2026-01-02T01:00:00.000Z';
    const s = snapshot();
    s.reviews = [
      { login: 'gemini-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Clean approval', at: t },
      { login: 'gemini-bot[bot]', state: 'APPROVED', commit: HEAD, body: receiptBody({ commit_sha: OLD_HEAD }, { shaPrefix: OLD_HEAD.slice(0, 7) }), at: t },
    ];
    expect(currentReviewers(s, p)).toEqual([]);
    const classification = classifyReviewForPolicy(s.reviews[1]!, 'structured');
    expect(classification).toEqual({ isInvalidSummary: true, verifiedCommit: null });
  });

  test('41. vendor summary markers with quota, rate-limit, in-progress, unresolved, or review-state fail closed', () => {
    const p = structuredPolicy(['gemini-bot[bot]', 'coderabbit-bot[bot]'], 1);
    for (const body of [
      '<!-- gemini-code-assist-summary -->\nQuota exceeded.',
      '<!-- coderabbitai -->\nReview in progress',
      '<!-- claude-code-review -->\nRate limit reached.',
      '<!-- pr-review-summary -->\n1 unresolved finding',
      '<!-- coderabbit-summary -->\n<!-- review-state:v1 {"status":"completed"} -->',
    ]) {
      expect(isStructuredSummary(body)).toBe(true);
      const s = snapshot();
      s.reviews = [{ login: 'gemini-bot[bot]', state: 'APPROVED', commit: HEAD, body, at: '2026-01-02T01:00:00.000Z' }];
      expect(currentReviewers(s, p)).toEqual([]);
    }
  });

  test('42. CHANGES_REQUESTED and DISMISSED outrank invalid summary, and author/non-ASCII logins are excluded', () => {
    const p = structuredPolicy(['claude-bot[bot]', 'author-example'], 1);
    const t = '2026-01-02T01:00:00.000Z';
    const sCr = snapshot();
    sCr.reviews = [
      { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: t },
      { login: 'claude-bot[bot]', state: 'CHANGES_REQUESTED', commit: HEAD, body: 'Fix issue', at: t },
    ];
    expect(evaluate(sCr, p).reasons).toContainEqual({ code: 'changesRequested' });
    expect(evaluate(sCr, p).reasons).toContainEqual({ code: 'reviewMissing' });

    const sDis = snapshot();
    sDis.reviews = [
      { login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'ok', at: t },
      { login: 'claude-bot[bot]', state: 'DISMISSED', commit: HEAD, body: '', at: t },
    ];
    expect(currentReviewers(sDis, p)).toEqual([]);

    const sSelf = snapshot();
    sSelf.reviews = [
      { login: 'author-example', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: t },
      { login: '\u212areviewer', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: t },
    ];
    expect(currentReviewers(sSelf, p)).toEqual([]);
  });

  test('43. base retarget invalidates receipts at or before lastBaseChange and accepts strictly newer ones', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const sEqual = snapshot();
    sEqual.lastBaseChange = '2026-01-02T01:00:00.000Z';
    sEqual.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sEqual, p)).toEqual([]);

    const sAfter = snapshot();
    sAfter.lastBaseChange = '2026-01-02T01:00:00.000Z';
    sAfter.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:01.000Z' }];
    expect(currentReviewers(sAfter, p)).toEqual(['claude-bot[bot]']);
  });

  test('44. evaluate() enforces threads and checks alongside structured review coverage', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const s = snapshot();
    s.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }];
    expect(evaluate(s, p).ready).toBe(true);

    s.threads.push({ id: 'PRRT_1', path: 'src/a.ts', resolved: false });
    s.checks[0]!.state = 'FAILURE';
    const reasons = evaluate(s, p).reasons.map((r) => r.code);
    expect(reasons).toContain('threads');
    expect(reasons).toContain('checkFailed');
  });
});

describe('auditHistory integration and backward compatibility', () => {
  test('45. auditHistory in structured mode distinguishes clean, staleReview, and unreviewedHead', () => {
    const p = structuredPolicy(['claude-bot[bot]', 'codex-bot[bot]', 'human-reviewer'], 1);
    const report = auditHistory([
      mergedSnapshot({
        number: 501,
        reviews: [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }],
      }),
      mergedSnapshot({
        number: 502,
        head: OTHER_HEAD,
        reviews: [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }],
      }),
      mergedSnapshot({
        number: 503,
        lastBaseChange: '2026-01-02T02:00:00.000Z',
        reviews: [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: codexSummary(HEAD), at: '2026-01-02T01:00:00.000Z' }],
      }),
      mergedSnapshot({
        number: 504,
        head: OTHER_HEAD,
        reviews: [{ login: 'human-reviewer', state: 'APPROVED', commit: HEAD, body: 'LGTM', at: '2026-01-02T01:00:00.000Z' }],
      }),
      mergedSnapshot({
        number: 505,
        reviews: [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody({ unresolved_findings: 1 }), at: '2026-01-02T01:00:00.000Z' }],
      }),
      mergedSnapshot({
        number: 506,
        reviews: [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``, at: '2026-01-02T01:00:00.000Z' }],
      }),
    ], p);

    expect(report.mode).toBe('policy');
    expect(report.pullRequests.map((pr) => ({ n: pr.number, clean: pr.clean, findings: pr.findings.map((f) => f.code) }))).toEqual([
      { n: 501, clean: true, findings: [] },
      { n: 502, clean: false, findings: ['staleReview'] },
      { n: 503, clean: false, findings: ['staleReview'] },
      { n: 504, clean: false, findings: ['staleReview'] },
      { n: 505, clean: false, findings: ['unreviewedHead'] },
      { n: 506, clean: false, findings: ['unreviewedHead'] },
    ]);
  });

  test('46. keeps approval mode backward-compatible (ignores COMMENTED portable receipts)', () => {
    const p = parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['claude-bot[bot]'], minimum: 1 } });
    const s = snapshot();
    s.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(s, p)).toEqual([]);
    s.reviews[0]!.state = 'APPROVED';
    expect(currentReviewers(s, p)).toEqual(['claude-bot[bot]']);
  });

  test('47. keeps codex mode backward-compatible (loose Reviewed commit still works in codex mode)', () => {
    const p = parsePolicy({ ...policy(), review: { kind: 'codex', logins: ['codex-bot[bot]'], minimum: 1 } });
    const sLoose = snapshot();
    sLoose.reviews = [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``, at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sLoose, p)).toEqual(['codex-bot[bot]']);
    const sCodexV1 = snapshot();
    sCodexV1.reviews = [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: codexSummary(HEAD), at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sCodexV1, p)).toEqual(['codex-bot[bot]']);
  });

  test('48. auditHistory baseline mode ignores COMMENTED portable receipts without --config', () => {
    const report = auditHistory([
      mergedSnapshot({
        number: 601,
        reviews: [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: receiptBody(), at: '2026-01-02T01:00:00.000Z' }],
      }),
    ]);
    expect(report.mode).toBe('baseline');
    expect(report.pullRequests[0]?.clean).toBe(false);
    expect(report.pullRequests[0]?.findings).toEqual([{ code: 'unreviewedHead' }]);
  });
});

describe('Round 1 hardening: list fences, raw HTML blocks, escaped backticks, codex-v1 prose, and banner bypasses', () => {
  test('49. rejects receipt inside list-item fenced code blocks or indented receipt lines', () => {
    const bulletFence = `- \`\`\`markdown\n${receiptBody({}, { commitLine: '' })}\n  \`\`\`\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const orderedFence = `1. \`\`\`md\n${receiptBody({}, { commitLine: '' })}\n   \`\`\`\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const indentedReceipt = `  ${receiptBody()}`;
    expect(completedReviewLatchSummary(bulletFence)).toBeNull();
    expect(completedReviewLatchSummary(orderedFence)).toBeNull();
    expect(completedReviewLatchSummary(indentedReceipt)).toBeNull();
  });

  test('50. rejects receipts nested inside raw HTML blocks while preserving receipts after inline/same-line HTML', () => {
    const commitLine = `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const preBlock = `<pre>\n${receiptBody({}, { commitLine: '' })}\n</pre>\n${commitLine}`;
    const codeBlock = `<code>\n${receiptBody({}, { commitLine: '' })}\n</code>\n${commitLine}`;
    const detailsBlankBlock = `<details>\n<summary>Example</summary>\n\n${receiptBody({}, { commitLine: '' })}\n\n</details>\n${commitLine}`;
    const divBlock = `<div>\n${receiptBody({}, { commitLine: '' })}\n</div>\n${commitLine}`;
    expect(completedReviewLatchSummary(preBlock)).toBeNull();
    expect(completedReviewLatchSummary(codeBlock)).toBeNull();
    expect(completedReviewLatchSummary(detailsBlankBlock)).toBeNull();
    expect(completedReviewLatchSummary(divBlock)).toBeNull();

    const benignInlinePre = receiptBody({}, { header: 'Note: do not put receipts inside `<pre>` or <pre>inline</pre> tags.' });
    expect(completedReviewLatchSummary(benignInlinePre)?.commit_sha).toBe(HEAD);
  });

  test('51. handles CommonMark § 2.4 backslash-escaped backticks in activeMarkdownLines and advanceHtmlCommentState', () => {
    // 1) 跳脫反引號不可用來剝除 HTML 註解開頭以接受註解內的假 commit 標記。
    const commentedCommitWithEscapedTick = [
      '\\`',
      '<!--',
      '`',
      `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``,
      '-->',
    ].join('\n');
    expect(completedReviewLatchSummary([receiptBody({}, { commitLine: '' }), commentedCommitWithEscapedTick].join('\n'))).toBeNull();

    // 2) 跳脫反引號不可在 advanceHtmlCommentState 內與後續反引號配對吞掉失敗橫幅。
    const hiddenFailureViaEscapedTick = receiptBody({}, {
      header: '<!-- ok --> \\`',
      footer: '<!-- end -->` Rate limit exceeded.',
    });
    expect(completedReviewLatchSummary(hiddenFailureViaEscapedTick)).toBeNull();

    // 3) 偶數個反斜線（跳脫反斜線本身）後的反引號仍為正常程式碼片段邊界。
    const doubleSlashCodeSpan = receiptBody({}, {
      header: '\\\\`<!-- literal -->`',
    });
    expect(completedReviewLatchSummary(doubleSlashCodeSpan)?.commit_sha).toBe(HEAD);
  });

  test('52. structured mode applies bidi and failure prose checks to codex-v1 without breaking legacy codex mode', () => {
    const pStructured = structuredPolicy(['codex-bot[bot]'], 1);
    const pCodex = parsePolicy({ ...policy(), review: { kind: 'codex', logins: ['codex-bot[bot]'], minimum: 1 } });

    const codexTimeout = `${codexSummary(HEAD)}\nReview timed out before finishing.`;
    const codexUnresolved = `${codexSummary(HEAD)}\nRate limit exceeded. 2 unresolved findings remain.`;
    const codexBidi = `${codexSummary(HEAD)}\nSummary \u202e`;

    for (const body of [codexTimeout, codexUnresolved, codexBidi]) {
      expect(completedStructuredSummary(body)).toBeNull();
      const s = snapshot();
      s.reviews = [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: '2026-01-02T01:00:00.000Z' }];
      expect(currentReviewers(s, pStructured)).toEqual([]);
    }

    // 舊版 codex 模式維持既有行為不受影響。
    const sLegacy = snapshot();
    sLegacy.reviews = [{ login: 'codex-bot[bot]', state: 'COMMENTED', commit: HEAD, body: codexTimeout, at: '2026-01-02T01:00:00.000Z' }];
    expect(currentReviewers(sLegacy, pCodex)).toEqual(['codex-bot[bot]']);
  });

  test('53. recognizes real CodeRabbit auto-generated banner and timeout/failed/aborted/skipped failure phrasings', () => {
    const p = structuredPolicy(['coderabbit-bot[bot]'], 1);
    const t = '2026-01-02T01:00:00.000Z';
    for (const failureText of [
      'Review failed due to timeout.',
      'The review was aborted.',
      'Review has been skipped because of size limits.',
      'API timeout occurred.',
    ]) {
      const body = `<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n${failureText}`;
      expect(isStructuredSummary(body)).toBe(true);
      const s = snapshot();
      s.reviews = [
        { login: 'coderabbit-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Clean approval', at: t },
        { login: 'coderabbit-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: t },
      ];
      expect(currentReviewers(s, p)).toEqual([]);
    }
  });

  test('54. blocks ZWSP-collapsed, emphasized, quoted JSON, postfix unresolved, decimal/octal, and multiline banners while allowing trailing 0.', () => {
    for (const badFooter of [
      'Rate\u200blimit exceeded.',
      '**Rate** limit exceeded.',
      '**Unresolved** findings: 1',
      '"has_unresolved_findings": true',
      '2 issues unresolved',
      'Unresolved findings: 0,1',
      'Unresolved findings: 0.1',
      'Unresolved findings: 01',
      'No unresolved findings:\n1',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
    }

    expect(completedReviewLatchSummary(receiptBody({}, { footer: 'Unresolved findings: 0.' }))?.commit_sha).toBe(HEAD);
  });
});

describe('Round 2 hardening: CommonMark list-item fence dedent/tabs, multi-line HTML containers, abrupt comments, .0 decimals, and multi-line vendor banners', () => {
  test('55. closes list-item fences on dedent, treats 5+ space indent after list marker like indented code, and supports tab-indented closing fences', () => {
    const short = HEAD.slice(0, 7);
    expect(reviewedCommit(`- \`\`\`\n  foo\n\n**Reviewed commit:** \`${short}\``)).toBe(short);

    for (const badBody of [
      receiptBody({}, { footer: '- ```text\n  example\n\nRate limit exceeded!' }),
      receiptBody({}, { footer: '- ```text\n  example\nRate limit exceeded!' }),
      receiptBody({}, { footer: '-     ```\n  foo\nRate limit exceeded!' }),
      receiptBody({}, { footer: '-\t```\n\tfoo\n\t```\nRate limit exceeded!' }),
      `${codexSummary(HEAD)}\n- \`\`\`text\n  example\n\nRate limit exceeded!`,
      `${codexSummary(HEAD)}\n-\t\`\`\`\n\tfoo\n\t\`\`\`\nRate limit exceeded!`,
    ]) {
      expect(completedStructuredSummary(badBody)).toBeNull();
    }
  });

  test('56. blocks receipts inside multi-line HTML tags, commented closing tags, non-void self-closing tags, and type6 HTML comments', () => {
    const commitLine = `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });
    for (const hidden of [
      `<details\n  open>\n\n${rawReceipt}\n</details>\n${commitLine}`,
      `<details\nclass="example">\n\n${rawReceipt}\n</details>\n${commitLine}`,
      `<code\n  class="x">\n\n${rawReceipt}\n</code>\n${commitLine}`,
      `<details open>\n<!--\n</details>\n-->\n\n${rawReceipt}\n${commitLine}`,
      `<div>\n<!-- open comment\n\n${rawReceipt}\n-->\n</div>\n${commitLine}`,
      `<details/>\n\n${rawReceipt}\n</details>\n${commitLine}`,
      `<pre>\n<!-- </pre> -->\n${rawReceipt}\n</pre>\n${commitLine}`,
      `<pre>\n</pre> <!-- open\n${rawReceipt}\n-->\n${commitLine}`,
      `<!-- open\n--> <code>\n${rawReceipt}\n</code>\n${commitLine}`,
    ]) {
      expect(completedReviewLatchSummary(hidden)).toBeNull();
    }
  });

  test('57. rejects .0 decimal unresolved counts, "not 0 unresolved findings", and has_unresolved_findings: "yes"', () => {
    for (const badFooter of [
      '1.0 unresolved findings',
      '2.0 unresolved findings',
      '1,0 unresolved findings',
      '10.0 unresolved issues',
      '1.0 findings unresolved',
      'not 0 unresolved findings',
      'has_unresolved_findings: "yes"',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badFooter}`)).toBeNull();
    }
  });

  test('58. detects multi-line vendor HTML comments, passive failure phrasings, and failed codex Security Review rows', () => {
    const p = structuredPolicy(['coderabbit-bot[bot]', 'codex-bot[bot]'], 1);
    const t = '2026-01-02T01:00:00.000Z';
    for (const badVendor of [
      '<!--\nThis is an auto-generated comment: summarize by coderabbit.ai\n-->\nReview aborted',
      '<!--\nclaude-code-review\n-->\nAPI quota has been exceeded',
      '<!-- coderabbit-summary -->\nPaused due to rate limiting.',
      '<!-- claude-code-review -->\nReview could not be completed.',
    ]) {
      expect(isStructuredSummary(badVendor)).toBe(true);
      const s = snapshot();
      s.reviews = [
        { login: 'coderabbit-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Clean approval', at: t },
        { login: 'coderabbit-bot[bot]', state: 'COMMENTED', commit: HEAD, body: badVendor, at: t },
      ];
      expect(currentReviewers(s, p)).toEqual([]);
    }

    const codexFailedSecurity = `${codexSummary(HEAD)}\n| 🔒 **Security Review** | ❌ **Failed** | \`${HEAD.slice(0, 7)}\` | Error |`;
    expect(completedStructuredSummary(codexFailedSecurity)).toBeNull();
  });

  test('59. prevents HTML5 abrupt comments and quoted attribute "<!--" from swallowing trailing failure prose', () => {
    for (const tricky of [
      '<!--> Rate limit exceeded!',
      '<!---> Rate limit exceeded!',
      '<!-- note --!> Rate limit exceeded!',
      '<span title="<!--"></span> Rate limit exceeded!',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: tricky }))).toBeNull();
    }
  });

  test('60. rejects Reviewed commit hidden solely inside <details> and JSON -0 unresolved_findings', () => {
    const hiddenCommit = [
      receiptBody({}, { commitLine: '' }),
      '<details><summary>Metadata</summary>',
      '',
      `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``,
      '',
      '</details>',
    ].join('\n');
    expect(completedReviewLatchSummary(hiddenCommit)).toBeNull();

    const negZeroJson = `{"schemaVersion":1,"provider":"claude-code","status":"completed","commit_sha":"${HEAD}","unresolved_findings":-0}`;
    expect(completedReviewLatchSummary(receiptBody({}, { rawJson: negZeroJson }))).toBeNull();
  });
});

describe('Round 3 hardening: HTML5 attribute-state container tracking, unified Type 1 close scanning, complete visible commit outside containers, and inline-HTML failure normalization', () => {
  test('61. skips double-quoted, single-quoted, unquoted, and multi-line non-container attributes containing </details> or </code>', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const p = structuredPolicy(['reviewer-bot[bot]'], 1);

    const hiddenBodies = [
      // 雙引號屬性中的 </details> 不可提早關閉 <details>
      `<details>\n<span title="</details>"></span>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 單引號屬性中的 </details> 不可提早關閉 <details>
      `<details>\n<span title='</details>'></span>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 無引號屬性中的 </details> 不可提早關閉 <details>
      `<details>\n<span data-x=</details>></span>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 跨行非容器標籤屬性中的 </details> 不可提早關閉 <details>
      `<details>\n<span\n  title="</details>"></span>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 跨行引號屬性內含 </details> 不可提早關閉 <details>
      `<details>\n<span title="example\n</details>\n"></span>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 非容器標籤屬性中的 </code> 不可提早關閉 <code>
      `<code>\n<span title="</code>"></span>\n${rawReceipt}\n${commitLine}\n</code>`,
      `<code>\n<span title='</code>'></span>\n${rawReceipt}\n${commitLine}\n</code>`,
      `<code>\n<span data-x=</code>></span>\n${rawReceipt}\n${commitLine}\n</code>`,
      `<code>\n<span\n  title="</code>"></span>\n${rawReceipt}\n${commitLine}\n</code>`,
      // 無引號屬性內含孤立引號（HTML5 §13.2.5.38）不可吞掉緊隨其後的 <code> 開啟標籤
      `<span data-x=a"b><code><span title="x"></span>\n${rawReceipt}\n${commitLine}\n</code>`,
      // 僅把 Reviewed commit 藏在含假閉合屬性的 <details> 或 <code> 內亦須拒收
      `${rawReceipt}\n<details>\n<span title="</details>"></span>\n\n${commitLine}\n</details>`,
      `${rawReceipt}\n<code>\n<span title="</code>"></span>\n${commitLine}\n</code>`,
    ];

    for (const body of hiddenBodies) {
      expect(completedReviewLatchSummary(body)).toBeNull();
      const s = snapshot();
      s.reviews = [{ login: 'reviewer-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: '2026-01-02T01:00:00.000Z' }];
      const decision = evaluate(s, p, { purpose: 'review' });
      expect(decision.ready).toBe(false);
      expect(decision.reviewers).toEqual([]);
    }
  });

  test('62. handles quoted <!-- and --> attributes on </pre> closing line without dropping trailing <code> or <details>', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const p = structuredPolicy(['reviewer-bot[bot]'], 1);

    const payloads = [
      `<pre>\n<span title="<!--"></span></pre><span title="-->"></span> <code>\n${rawReceipt}\n${commitLine}\n</code>`,
      `<pre>\n<span title="<!--"></span></pre><span title="-->"></span> <details>\n\n${rawReceipt}\n${commitLine}\n</details>`,
      // 跨行非容器標籤的 title="<!--" 在 <pre> 內亦不可遮蔽 </pre> 與尾端 <code>
      `<pre>\n<span\n  title="<!--"></span></pre><span title="-->"></span> <code>\n${rawReceipt}\n${commitLine}\n</code>`,
      // <pre> 同行屬性中的 </pre> 不可提早結束 <pre>
      `<pre><span title="</pre>"></span>\n${rawReceipt}\n${commitLine}\n</pre>`,
    ];

    for (const body of payloads) {
      expect(completedReviewLatchSummary(body)).toBeNull();
      const s = snapshot();
      s.reviews = [{ login: 'reviewer-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: '2026-01-02T01:00:00.000Z' }];
      const decision = evaluate(s, p, { purpose: 'review' });
      expect(decision.ready).toBe(false);
      expect(decision.reviewers).toEqual([]);
    }
  });

  test('63. requires complete matching Reviewed commit label-and-SHA outside HTML containers (rejects bare outside label and same-line containers)', () => {
    const short = HEAD.slice(0, 7);
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const p = structuredPolicy(['reviewer-bot[bot]'], 1);

    const bypassedPayloads = [
      // 完整宣告藏於 <details> 內、外部僅補空標籤 **Reviewed commit:** 必須拒收
      `${rawReceipt}\n<details>\n\n**Reviewed commit:** \`${short}\`\n\n</details>\n\n**Reviewed commit:**`,
      // 完整宣告藏於 <code> 內、外部僅補空標籤必須拒收
      `${rawReceipt}\n<code>\n**Reviewed commit:** \`${short}\`\n</code>\n\n**Reviewed commit:**`,
      // 同行 <code>...</code> 或 <details>...</details> 包裹完整宣告亦必須拒收
      `${rawReceipt}\n<code>**Reviewed commit:** \`${short}\`</code>`,
      `${rawReceipt}\n<details><summary>meta</summary>**Reviewed commit:** \`${short}\`</details>`,
      // <pre> 內含註解化 </pre> 亦不可放行其後的宣告
      `${rawReceipt}\n<pre>\n<!-- </pre> -->\n**Reviewed commit:** \`${short}\`\n</pre>`,
      // 僅將 SHA 藏於 <details> 內必須拒收
      `${rawReceipt}\n**Reviewed commit:**\n<details>\n\`${short}\`\n</details>`,
    ];

    for (const body of bypassedPayloads) {
      expect(completedReviewLatchSummary(body)).toBeNull();
      const s = snapshot();
      s.reviews = [{ login: 'reviewer-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: '2026-01-02T01:00:00.000Z' }];
      const decision = evaluate(s, p, { purpose: 'review' });
      expect(decision.ready).toBe(false);
      expect(decision.reviewers).toEqual([]);
    }

    // 容器外部含完整宣告、容器前僅有良性行內 <code> 範例仍應正常放行
    const benign = receiptBody({}, { header: 'Note: uses <code>foo</code> helper.' });
    expect(completedReviewLatchSummary(benign)?.commit_sha).toBe(HEAD);
  });

  test('64. normalizes inline HTML tags in failure and unresolved banners while preserving comment/code exclusion and benign zero HTML', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const t1 = '2026-01-02T00:30:00.000Z';
    const t2 = '2026-01-02T01:00:00.000Z';

    for (const vendorFail of [
      '<!-- claude-code-review -->\nReview <strong>failed</strong>.',
      '<!-- claude-code-review -->\nReview <b>in<br>progress</b>.',
      '<!-- gemini-code-assist-summary -->\n<b>Rate</b> <em>limit</em> exceeded.',
      '<!-- coderabbit-summary -->\nUnresolved <strong>findings</strong>: 2',
      '<!-- claude-code-review -->\nReview <!-- note --> failed.',
    ]) {
      expect(isStructuredSummary(vendorFail)).toBe(true);
      const s = snapshot();
      s.reviews = [
        { login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: 'Earlier approval', at: t1 },
        { login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: vendorFail, at: t2 },
      ];
      const decision = evaluate(s, p, { purpose: 'review' });
      expect(decision.ready).toBe(false);
      expect(decision.reviewers).toEqual([]);
    }

    for (const badFooter of [
      'Unresolved <strong>findings</strong>: 2',
      'Unresolved findings: <b>1</b>',
      'Review <strong>failed</strong>.',
      'Review f<em>ail</em>ed.',
      'Review<br>failed.',
      '<p>Rate</p><p>limit exceeded.</p>',
      '<strong>2</strong> unresolved findings.',
      'Unresolved <span title="a>b">findings</span>: 3',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badFooter}`)).toBeNull();
    }

    // 保留註解與程式碼區塊排除，且容許含行內 HTML 排版的明確零未解聲明
    for (const benignFooter of [
      'Unresolved <strong>findings</strong>: 0',
      'Unresolved findings: <span>0</span>',
      '<strong>No</strong> unresolved findings.',
      '<!-- Review <strong>failed</strong>. -->',
      '```html\nReview <strong>failed</strong>.\n```',
      'Fixed `Review <strong>failed</strong>` parser bug.',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: benignFooter }))?.commit_sha).toBe(HEAD);
    }
  });
});

describe('Round 4 hardening: list-item fence phase inversion, Type 1 multi-line HTML comments, form-feed delimiters, mid-line comments, strict inline tags, emphasis/non-zero/qualifiers, and rp/blockquote containers', () => {
  test('65. blocks list-item fence phase-inversion and tracks multi-line list-item fences across lines', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const p = structuredPolicy(['reviewer-bot[bot]'], 1);

    // Phase inversion A: `- ```\n```` 必須關閉清單圍欄並在同列開啟第 0 欄頂層圍欄，不可放行圍欄內的收據與 commit
    const forgedInTopFence = `- \`\`\`\n\`\`\`\n${rawReceipt}\n${commitLine}\n\`\`\``;
    expect(completedReviewLatchSummary(forgedInTopFence)).toBeNull();
    const sA = snapshot();
    sA.reviews = [{ login: 'reviewer-bot[bot]', state: 'COMMENTED', commit: HEAD, body: forgedInTopFence, at: '2026-01-02T01:00:00.000Z' }];
    expect(evaluate(sA, p, { purpose: 'review' }).ready).toBe(false);

    // Phase inversion B & multi-line list-item fence: 後續可見失敗橫幅絕不可被反相圍欄吞掉
    for (const badFooter of [
      '- ```\n```\nsample\n```\nRate limit exceeded! 2 unresolved findings!',
      '- Example:\n  ```\n    ```\nRate limit exceeded!',
      '- Example:\n  ```text\n  sample\n\nRate limit exceeded!',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badFooter}`)).toBeNull();
    }
  });

  test('66. persists multi-line HTML comments inside Type 1 <pre> blocks and handles form-feed (\\f) tag delimiters', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    for (const hidden of [
      `<details>\n\n<pre>\n<!--\n</details>\n-->\n</pre>\n\n${rawReceipt}\n${commitLine}\n\n</details>`,
      `<pre>\n<!--\n</pre>\n-->\n${rawReceipt}\n${commitLine}\n</pre>`,
      `<hr>\n<details\f>\n\n${rawReceipt}\n${commitLine}\n</details>`,
    ]) {
      expect(completedReviewLatchSummary(hidden)).toBeNull();
    }

    expect(completedReviewLatchSummary(receiptBody({}, { footer: '<hr>\nUnresolved <strong\f>findings</strong>: 2' }))).toBeNull();
  });

  test('67. prevents unclosed mid-line <!-- and non-CommonMark <...> angle brackets from swallowing trailing failure prose while keeping benign i <n prose valid', () => {
    for (const badBody of [
      receiptBody({}, { footer: 'Summary note: <!--\n\n⚠️ Rate limit exceeded! 3 unresolved findings!' }),
      `${codexSummary(HEAD)}\nSummary note: <!--\n\n| 🔒 **Security Review** | ❌ **Failed** | \`${HEAD.slice(0, 7)}\` | Error |`,
      receiptBody({}, { footer: '<Alert Rate limit exceeded! 2 unresolved findings!>' }),
      receiptBody({}, { footer: '<note -="Rate limit exceeded!">' }),
      receiptBody({}, { footer: 'Checked 0 <n items.\n\n⚠️ Rate limit exceeded! Review failed.\n\n> Retry after cooldown.' }),
    ]) {
      expect(completedStructuredSummary(badBody)).toBeNull();
    }

    for (const vendorFail of [
      '<!-- claude-code-review -->\n<Alert Rate limit exceeded! 2 unresolved findings!>',
      '<!-- claude-code-review -->\nChecked 0 <n items.\n\n⚠️ Rate limit exceeded! Review failed.\n\n> Retry after cooldown.',
    ]) {
      expect(isStructuredSummary(vendorFail)).toBe(true);
    }

    // 良性數學／程式碼比較文字 `i <n` 位於收據前不可誤擋有效收據，但緊隨其後的 `<details>` 仍須正確開啟容器
    expect(completedReviewLatchSummary(receiptBody({}, { header: 'Verified i <n in loop.' }))?.commit_sha).toBe(HEAD);
    const iLtFollowedByDetails = `Verified i <n in loop.\n<details>\n\n${receiptBody({}, { commitLine: '' })}\n**Reviewed commit:** \`${HEAD.slice(0, 7)}\`\n</details>`;
    expect(completedReviewLatchSummary(iLtFollowedByDetails)).toBeNull();
  });

  test('68. catches punctuation-adjacent _emphasis_, non-zero prefixes, qualified unresolved nouns, and Claude/Copilot failure markers', () => {
    for (const badFooter of [
      '>__Rate limit exceeded!__',
      '⚠️_Rate limit exceeded!_',
      'Status:_Review failed_',
      '| Metric | Count |\n|---|---|\n|_Unresolved findings_|2|',
      'Non-zero unresolved findings remain.',
      'More than zero unresolved findings.',
      '> 0 unresolved findings',
      '!= 0 unresolved findings',
      '**Unresolved P1 findings:** 1',
      '**Unresolved critical issues:** 2',
      '**Unresolved blocking findings:** 1',
      '**Unresolved review comments:** 3',
      '**Unresolved inline comments:** 2',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badFooter}`)).toBeNull();
    }

    for (const vendorFail of [
      '<!-- claude-code-review -->\n>__Rate limit exceeded!__',
      '<!-- code-review-skipped-automatic -->\nRate limit reached.',
      '<!-- ccr-overview-v2 -->\nUnable to complete review.',
      '<!-- bhfs:0123456789abcdef -->\nReview failed.',
      '<!-- bhrv:01234567 -->\nQuota exceeded.',
    ]) {
      expect(isStructuredSummary(vendorFail)).toBe(true);
    }

    // 良性限定名詞零未解聲明仍須放行
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '**Unresolved P1 findings:** 0\nNo unresolved critical issues.' }))?.commit_sha).toBe(HEAD);
  });

  test('69. blocks receipts and visible Reviewed commit hidden inside <rp>, raw HTML <blockquote>, <samp>, <kbd>, or <tt>', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    for (const hidden of [
      `${rawReceipt}\n<ruby>Looks good!<rp>${commitLine}</rp></ruby>`,
      `<blockquote>\n\n${rawReceipt}\n${commitLine}\n\n</blockquote>`,
      `${rawReceipt}\n<samp>${commitLine}</samp>`,
      `${rawReceipt}\n<kbd>${commitLine}</kbd>`,
      `${rawReceipt}\n<tt>${commitLine}</tt>`,
    ]) {
      expect(completedReviewLatchSummary(hidden)).toBeNull();
    }
  });

  test('70. masks single-line inline code spans during structured failure-prose scans while still catching real failure prose outside code', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);

    for (const benignFooter of [
      'Added a regression test for `timeout`.',
      'Fixed the `Review failed` error message.',
      'Verified `` `timeout` `` and `unresolved_findings: 2` parser cases.',
      'Checked `Rate limit exceeded` and `Review <strong>failed</strong>` handling in `src/gate.ts`.',
      '> Added a regression test for `timeout`.',
    ]) {
      const body = receiptBody({}, { footer: benignFooter });
      expect(completedReviewLatchSummary(body)?.commit_sha).toBe(HEAD);
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${benignFooter}`)?.sha).toBe(HEAD);
      const s = snapshot();
      s.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body, at: '2026-01-02T00:30:00.000Z' }];
      expect(evaluate(s, p, { purpose: 'review' }).ready).toBe(true);
    }

    // 反引號外真正的失敗橫幅、未閉合反引號、跳脫反引號與非零程式碼計數仍須嚴格拒收
    for (const badFooter of [
      'Added a regression test for `timeout`.\n\n⚠️ Rate limit exceeded!',
      'Fixed `timeout` handling — Review failed.',
      'Fixed \\`timeout\\` handling.',
      'Unclosed `Review failed',
      'Unresolved findings: `2`',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badFooter}`)).toBeNull();
    }
  });

  test('71. applies closing-container depth decrement and splice protection for multi-line HTML closing tags', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    for (const validAfterMultilineClose of [
      `<details>\n<summary>Review scope</summary>\nChecked all files.\n</details\n>\n\n${rawReceipt}\n${commitLine}`,
      `<details>\n<summary>Review scope</summary>\n\nChecked all files.\n\n</details\n  >\n\n${rawReceipt}\n${commitLine}`,
      `<details>\n<summary>Review scope</summary>\nChecked all files.\n</details\n    attr\n>\n\n${rawReceipt}\n${commitLine}`,
    ]) {
      expect(completedReviewLatchSummary(validAfterMultilineClose)?.commit_sha).toBe(HEAD);
      const s = snapshot();
      s.reviews = [{ login: 'claude-bot[bot]', state: 'COMMENTED', commit: HEAD, body: validAfterMultilineClose, at: '2026-01-02T00:30:00.000Z' }];
      expect(evaluate(s, p, { purpose: 'review' }).ready).toBe(true);
    }

    // 跨行閉合標籤不可跨空行關閉容器、不可用來拼接假標記，且巢狀雙層容器只閉合內層時外層仍須保持阻擋
    for (const stillHidden of [
      `<details>\n</details\n\n>\n\n${rawReceipt}\n${commitLine}`,
      `${rawReceipt}\n**Revie<details>x</details\n>wed commit:** \`${short}\``,
      `<details>\n<details>\nInner\n</details\n>\n\n${rawReceipt}\n${commitLine}\n\n</details>`,
    ]) {
      expect(completedReviewLatchSummary(stillHidden)).toBeNull();
    }
  });

  test('72. tracks list content column on same-line list-item fences (- ```) to prevent two-way fence phase inversion', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 方向 A：清單同列圍欄結束後再開第二個清單圍欄，第 0 欄新圍欄不可被誤判成閉合第二個圍欄而放行隱藏收據
    const hiddenInTopLevelFence = [
      '- ```',
      '  ```',
      '  ```',
      '```',
      rawReceipt,
      commitLine,
      '```',
    ].join('\n');
    expect(completedReviewLatchSummary(hiddenInTopLevelFence)).toBeNull();

    // 方向 B：清單內第二個圍欄由 4 空白 `    ```` 正常關閉後，後方可見失敗橫幅必須被偵測
    const visibleFailureAfterSecondListFence = [
      rawReceipt,
      commitLine,
      '- ```',
      '  ```',
      '  ```',
      '    ```',
      '⚠️ Rate limit exceeded! 3 unresolved findings!',
    ].join('\n');
    expect(completedReviewLatchSummary(visibleFailureAfterSecondListFence)).toBeNull();
    expect(completedStructuredSummary(`${codexSummary(HEAD)}\n- \`\`\`\n  \`\`\`\n  \`\`\`\n    \`\`\`\n⚠️ Rate limit exceeded!`)).toBeNull();
  });

  test('73. stops unmatched backticks at CommonMark block boundaries and GFM pipe-table rows so failure banners and Codex Security rows cannot be swallowed', () => {
    for (const badFooter of [
      'Note: `foo\n> [!WARNING]\n> Rate limit exceeded! 3 unresolved findings.\n> Run `/review` to retry.',
      'Note: `foo\n## ⚠️ Rate limit exceeded!\nReview failed on `src/gate.ts`.',
      '- Checked `foo\n- ⚠️ Rate limit exceeded! 2 unresolved findings in `src/gate.ts`.',
      '## Checked `foo\n⚠️ Rate limit exceeded on `src/gate.ts`!',
      'Note: `foo\n<div>⚠️ Rate limit exceeded `bar`</div>',
      'Note: `foo\n<pre>⚠️ Rate limit exceeded `bar`</pre>',
      'Col1 | Col2\n--- | ---\nOK | Checked `foo\nFail | Rate limit exceeded `bar`',
      '<span data-x=a`b>ok `</span>\nReview failed `c`',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: badFooter }))).toBeNull();
    }

    // Codex Security Review 失敗表格列不可被前一行未閉合反引號吞噬
    const codexWithSwallowedSecurityRow = [
      '<!-- codex-pull-request-review-summary -->',
      `<!-- codex-review-state:v1 {"code_review":{"status":"completed","commit_sha":"${HEAD}","has_any_findings":false,"has_unresolved_findings":false},"security_review":null} -->`,
      `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-01-02T01:00:00.000Z">2026-01-02T01:00:00.000Z</relative-time> | \`${HEAD.slice(0, 7)}\` | Checked \`foo |`,
      `| 🔒 **Security Review** | ❌ **Failed** | \`${HEAD.slice(0, 7)}\` | See logs \`bar\` |`,
    ].join('\n');
    expect(completedStructuredSummary(codexWithSwallowedSecurityRow)).toBeNull();
  });

  test('74. enforces CommonMark § 6.6 inline closing-tag semantics outside raw HTML blocks to prevent <details> escapes', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    for (const escaped of [
      `<details>\n<summary>Click to expand</summary>\n\nHidden </details x>\n\n${rawReceipt}\n${commitLine}\n\n</details>`,
      `<details>\n<summary>Click to expand</summary>\n\nHidden </details/>\n\n${rawReceipt}\n${commitLine}\n\n</details>`,
      `<details>\n<summary>Click to expand</summary>\n\nHidden </details\n# >\n\n${rawReceipt}\n${commitLine}\n\n</details>`,
      `${rawReceipt}\n<details>\n<summary>Click to expand</summary>\n\nHidden </details\n>\n\n${commitLine}\n\n</details>`,
    ]) {
      expect(completedReviewLatchSummary(escaped)).toBeNull();
    }
  });

  test('75. respects HTML5 table scope boundaries and special-category elements above <rp> in container stack tracking', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    const tableScopeEscape = [
      '<details>',
      '<summary>Click to expand</summary>',
      '<table><tr><td>',
      '</details>',
      '',
      rawReceipt,
      commitLine,
      '',
      '</td></tr></table>',
      '</details>',
    ].join('\n');
    expect(completedReviewLatchSummary(tableScopeEscape)).toBeNull();

    const rpSpecialEscape = [
      rawReceipt,
      '<ruby>Looks clean<rp><div></rp>',
      '',
      commitLine,
      '',
      '</div></rp></ruby>',
    ].join('\n');
    expect(completedReviewLatchSummary(rpSpecialEscape)).toBeNull();

    // 正常閉合的表格與 <rp> 容器後之合法收據仍須通過
    const validWithTableAndRp = [
      '<details>',
      '<summary>Summary table</summary>',
      '<table><tr><td>OK</td></tr></table>',
      '</details>',
      '<ruby>OK<rp>(</rp><rt>ok</rt><rp>)</rp></ruby>',
      '',
      rawReceipt,
      commitLine,
    ].join('\n');
    expect(completedReviewLatchSummary(validWithTableAndRp)?.commit_sha).toBe(HEAD);
  });

  test('76. runs in linear time on pathological long digit runs and repeated unclosed <a tokens', () => {
    const digitsInput = `<!-- claude-code-review -->\n0${'1'.repeat(20_000)}!`;
    const t0 = performance.now();
    expect(isStructuredSummary(digitsInput)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(250);

    const openTagInput = `<!-- claude-code-review -->\n${'<a '.repeat(10_000)}`;
    const t1 = performance.now();
    expect(isStructuredSummary(openTagInput)).toBe(false);
    expect(performance.now() - t1).toBeLessThan(250);
  });

  test('77. avoids false-failing APPROVED vendor reviews with inline/fenced failure identifiers while catching CRLF tilde-fence and comment-embedded failures', () => {
    const p = structuredPolicy(['claude-bot[bot]'], 1);

    for (const cleanBody of [
      '<!-- claude-code-review -->\nLGTM! Added regression test for `timeout` in `fetchClient`.',
      '<!-- claude-code-review -->\n```ts\nconst timeout = 5000;\n// <!-- timeout -->\n```\nLGTM!',
    ]) {
      expect(isStructuredSummary(cleanBody)).toBe(false);
      const s = snapshot();
      s.reviews = [{ login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: cleanBody, at: '2026-01-02T01:00:00.000Z' }];
      expect(evaluate(s, p, { purpose: 'review' }).ready).toBe(true);
    }

    // CRLF 搭配波浪圍欄與行內註解切分失敗橫幅，以及註解內嵌狀態皆須判定為異常摘要
    expect(isStructuredSummary('<!-- gemini-code-assist -->\r\n~~~ts\r\n`x\r\n~~~\r\nRate <!-- note --> limit! `y`')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review: in_progress -->\nWorking...')).toBe(true);
    expect(isStructuredSummary('<!-- code-review-skipped-automatic -->\nSkipping.')).toBe(true);
  });

  test('78. supports 4-space indented inline paragraph-continuation close tags and blocks UNKNOWN_COMMIT_SHA in currentReviewers', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    const indentedContinuationClose = `<code>sample\n</code\n    >\n\n${rawReceipt}\n${commitLine}`;
    expect(completedReviewLatchSummary(indentedContinuationClose)?.commit_sha).toBe(HEAD);

    const zeroSnap = snapshot();
    zeroSnap.head = '0'.repeat(40);
    zeroSnap.reviews = [{
      login: 'human-reviewer',
      state: 'APPROVED',
      commit: '0'.repeat(40),
      body: 'LGTM',
      at: '2026-01-02T01:00:00.000Z',
    }];
    expect(currentReviewers(zeroSnap, structuredPolicy(['human-reviewer'], 1))).toEqual([]);
    expect(currentReviewers(zeroSnap, {
      ...structuredPolicy(['human-reviewer'], 1),
      review: { kind: 'approval', logins: ['human-reviewer'], minimum: 1 },
    })).toEqual([]);
  });

  test('79. preserves non-table multiline inline code containing | while isolating pipeless GFM table body rows', () => {
    const short = HEAD.slice(0, 7);
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 非表格多行行內程式碼含 `|` 不得被誤切而外洩假 Reviewed commit
    const multilineInlineWithPipe = `${rawReceipt}\n\`\`foo |\n**Reviewed commit:** \`${short}\` \`\``;
    expect(reviewedCommit(multilineInlineWithPipe)).toBeNull();
    expect(completedReviewLatchSummary(multilineInlineWithPipe)).toBeNull();

    // 真正 GFM §4.10 表格中的無管線表身列必須各自獨立，禁止未閉合反引號跨列吞噬失敗橫幅
    const pipelessTableBodyFailure = [
      '| Note |',
      '| --- |',
      'Checked `foo',
      'Rate limit exceeded `bar`',
    ].join('\n');
    expect(completedReviewLatchSummary(receiptBody({}, { footer: pipelessTableBodyFailure }))).toBeNull();
  });

  test('80. keeps unified HTML comment state across raw HTML blocks and decouples Type 1 close from HTML5 container scanning', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 雙註解狀態同步：<div><!-- 跨空行後於 <!-- --> 結束，後續 <details> 內不得誤認仍在註解中
    const desyncCommentPayload = [
      rawReceipt,
      '<div><!--',
      '',
      '<!-- -->',
      '',
      '<details>',
      `--> ${commitLine}`,
      '</details>',
    ].join('\n');
    expect(completedReviewLatchSummary(desyncCommentPayload)).toBeNull();

    // CommonMark Type 1 於 `<pre data-x="</pre>">` 同列結束，後續圍欄不可被吃掉而外洩收據
    const type1AttrCloseThenFence = [
      '<pre data-x="</pre>">',
      '```',
      rawReceipt,
      '```',
      commitLine,
    ].join('\n');
    expect(completedReviewLatchSummary(type1AttrCloseThenFence)).toBeNull();

    // stripHtmlContainers=false 時，Type 6/7 開頭未閉合 `<!--` 仍須跨行遮蔽後續假 Reviewed commit
    const unclosedCommentInDiv = `<div><!--\n${commitLine}\n-->`;
    expect(reviewedCommit(unclosedCommentInDiv)).toBeNull();
    const unclosedCommentAcrossBlank = `<div><!--\n\n${commitLine}\n-->`;
    expect(reviewedCommit(unclosedCommentAcrossBlank)).toBeNull();
  });

  test('81. enforces GFM table scope, implicit <p> inside <rp>/<samp>/<kbd>, and extended HTML5 special tags on container stack', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // Markdown GFM 表格內的 `</details>` 在 HTML5 位於 `<td>` 內，不可提前關閉外層 `<details>`
    const gfmTableEscape = [
      '<details>',
      '',
      '| col |',
      '| --- |',
      '| </details> |',
      '',
      rawReceipt,
      commitLine,
    ].join('\n');
    expect(completedReviewLatchSummary(gfmTableEscape)).toBeNull();

    // Markdown 段落隱含 `<p>` 位於 `<rp>`／`<samp>`／`<kbd>` 上方，不可讓 `</rp>`／`</samp>`／`</kbd>` 提前關閉
    for (const tag of ['rp', 'samp', 'kbd']) {
      const implicitPEscape = [
        `<${tag}>`,
        '',
        `Hidden </${tag}>`,
        '',
        rawReceipt,
        commitLine,
      ].join('\n');
      expect(completedReviewLatchSummary(implicitPEscape)).toBeNull();
    }

    // 補齊 HTML5 §13.2.4.2 特殊元素（如 <center>、<menu>、<button>、<select>）位於 <rp>/<samp>/<kbd> 上方時須擋下閉合
    for (const special of ['center', 'menu', 'button', 'select', 'noscript']) {
      const specialBlockEscape = [
        `<rp><${special}>Hidden </rp></${special}>`,
        '',
        rawReceipt,
        commitLine,
      ].join('\n');
      expect(completedReviewLatchSummary(specialBlockEscape)).toBeNull();
    }
  });

  test('82. blocks <div></div> splicing, single-line HTML attribute smuggling, and single-line/empty-list 4-space continuation leaks', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 非容器追蹤標籤不可被刪除成空字串而拼接假標記
    const divSplice = `${rawReceipt}\n**Revie<div></div>wed commit:** \`${short}\``;
    expect(completedReviewLatchSummary(divSplice)).toBeNull();

    // 單行 HTML 標籤屬性不可偷渡 Reviewed commit（涵蓋 stripHtmlContainers=true 與 reviewedCommit）
    const spanAttrSmuggle = `${rawReceipt}\n<span title="${commitLine}">LGTM!</span>`;
    expect(reviewedCommit(spanAttrSmuggle)).toBeNull();
    expect(completedReviewLatchSummary(spanAttrSmuggle)).toBeNull();
    const divAttrSmuggle = `<div title="${commitLine}">LGTM!</div>`;
    expect(reviewedCommit(divAttrSmuggle)).toBeNull();

    // 單列 ATX 標題不可將 inlineOnly pendingTag 洩漏到下一列 4 空白縮排
    const headingIndentedClose = `<details>\n\n## </details\n    >\n\n${rawReceipt}\n${commitLine}`;
    expect(completedReviewLatchSummary(headingIndentedClose)).toBeNull();

    // 空清單項不可啟動段落而讓後續 6 空白縮排列關閉 <details>
    const emptyListIndentedClose = `<details>\n\n*\n      </details>\n\n${rawReceipt}\n${commitLine}`;
    expect(completedReviewLatchSummary(emptyListIndentedClose)).toBeNull();
  });

  test('83. resets inBlockquoteParagraph on blockquoted 2-line list-item fences so following top-level conflicting lines are not swallowed', () => {
    const short = HEAD.slice(0, 7);
    const otherShort = 'deadbee';
    // 引用內兩列清單項圍欄結束引用段落，後續頂層衝突 Reviewed commit 不可被吞掉
    const conflictingAfterBqListFence = [
      `>   - Note:`,
      `>     \`\`\``,
      `**Reviewed commit:** \`${short}\``,
      `**Reviewed commit:** \`${otherShort}\``,
    ].join('\n');
    expect(reviewedCommit(conflictingAfterBqListFence)).toBeNull();

    // 單一有效宣告於引用清單圍欄後應正常可見（未被誤吞）
    const singleAfterBqListFence = [
      `>   - Note:`,
      `>     \`\`\``,
      `**Reviewed commit:** \`${short}\``,
    ].join('\n');
    expect(reviewedCommit(singleAfterBqListFence)).toBe(short);
  });

  test('84. catches blockquoted/abrupt/unclosed vendor failure comments while ignoring inline/fenced review-state: in APPROVED reviews', () => {
    // 引用、--!> 驟閉與 EOF 未閉合的業者失敗註解皆須判定為異常結構化摘要
    expect(isStructuredSummary('<!-- claude-code-review -->\n> <!-- code-review-skipped -->\nLGTM')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review -->\n<!-- rate limit exceeded --!>\nLGTM')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review -->\n<!-- review failed due to timeout')).toBe(true);

    // 乾淨 APPROVED 審查於行內程式碼或圍欄程式碼提及 `review-state:` 不得誤判為異常摘要
    const p = structuredPolicy(['claude-bot[bot]'], 1);
    for (const cleanBody of [
      '<!-- claude-code-review -->\nLGTM! Refactored the `review-state:` parser.',
      '<!-- claude-code-review -->\n```ts\nconst marker = "review-state:v1";\n```\nLGTM!',
    ]) {
      expect(isStructuredSummary(cleanBody)).toBe(false);
      const s = snapshot();
      s.reviews = [{ login: 'claude-bot[bot]', state: 'APPROVED', commit: HEAD, body: cleanBody, at: '2026-01-02T01:00:00.000Z' }];
      expect(evaluate(s, p, { purpose: 'review' }).ready).toBe(true);
    }
  });

  test('85. handles list-item GFM tables, pipeless == table rows, and non-1. ordered list table exits', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 清單項內 GFM 表格之無管線失敗橫幅與 </details> 逃逸皆須攔截
    expect(completedReviewLatchSummary(`${rawReceipt}\n${commitLine}\n- | Note |\n  | --- |\n  Checked \`foo\n  Rate limit exceeded \`bar\``)).toBeNull();
    expect(isStructuredSummary('<!-- claude-code-review -->\n- | Check |\n  | --- |\n  Checked `foo\n  Rate limit exceeded `bar`')).toBe(true);
    expect(completedReviewLatchSummary(`<details>\n\n- | col |\n  | --- |\n  | </details> |\n\n${rawReceipt}\n${commitLine}`)).toBeNull();

    // 表格內 pipeless `==` 不可觸發 Setext 提前退出表格而放行 `| </details> |`
    expect(completedReviewLatchSummary(`${commitLine}\n\n<details>\n\n| col |\n| --- |\n==\n| </details> |\n\n${rawReceipt}\n</details>`)).toBeNull();

    // 非 `1.` 有序清單項（`2. `）會結束 GFM 表格，使後續多行行內程式碼保持完整不被切開
    expect(completedReviewLatchSummary(`${rawReceipt}\n| col |\n| --- |\n2. Example: \`\`foo\n${commitLine} \`\``)).toBeNull();
  });

  test('86. preserves active paragraphs across non-interrupting lines and rejects CommonMark §5.2 5-space list indented code', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 段落中的 <span>、4 空白延續列、2. mid 與 </pre> 均不可切斷多行行內程式碼
    for (const mid of ['<span>', '    mid', '2. mid', '</pre>']) {
      expect(completedReviewLatchSummary(`${rawReceipt}\nExample \`\`code\n${mid}\n${commitLine} \`\``)).toBeNull();
    }
    expect(completedReviewLatchSummary(`${rawReceipt}\nExample marker:\n<span>\n\`\`${commitLine} \`\``)).toBeNull();
    // 段落內 4 空白延續列之衝突 Reviewed commit 不可被剝除
    expect(completedReviewLatchSummary(`${rawReceipt}\n${commitLine}\n\nConflicting:\n    **Reviewed commit:** \`deadbee\``)).toBeNull();
    // CommonMark §5.2 清單標記後 >= 5 空白屬縮排程式碼區塊，不可作為有效 commit
    expect(completedReviewLatchSummary(`${rawReceipt}\n-     ${commitLine}`)).toBeNull();
  });

  test('87. separates Layer 1 Type 2 vs Layer 2 HTML5 comments and blocks Type 3-5 / inline PI, Declaration, and CDATA smuggling', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // 一般 Markdown 段落的 `-->` 會被轉義為 `&gt;`，不可關閉 Type 6 外溢之 HTML5 註解
    expect(completedReviewLatchSummary(`${rawReceipt}\nLGTM!\n<div><!--\n\n-->\n\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`<details><!--\n\n-->\n</details>\n\n<!-- -->\n${rawReceipt}\n${commitLine}`)).toBeNull();

    // 單行／行內 PI、宣告與 CDATA 不可偷渡不可見 commit、不可逃逸 <details>，且不可切開失敗橫幅
    for (const invisibleCommit of [
      `${rawReceipt}\n<? ${commitLine} ?>\nLGTM!`,
      `${rawReceipt}\n<!X ${commitLine} >\nLGTM!`,
      `${rawReceipt}\n<![CDATA[ ${commitLine} ]]>\nLGTM!`,
      `${rawReceipt}\nLGTM <? ${commitLine} ?>`,
    ]) {
      expect(completedReviewLatchSummary(invisibleCommit)).toBeNull();
    }
    expect(completedReviewLatchSummary(`<details>\n\n<? </details> ?>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`${rawReceipt}\n${commitLine}\nRate<?x?> limit exceeded!`)).toBeNull();
  });

  test('88. blocks list <li> </rp> escape, unclosed inline <p swallowing <details>, and <div title> multiline receipt smuggling', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    expect(completedReviewLatchSummary(`<rp>\n\n-\n  </rp>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`Check x <p\n<details>\n\n${commitLine}\n${rawReceipt}`)).toBeNull();
    expect(completedReviewLatchSummary(`Text <div title="\n${rawReceipt}\n"></div>\n${commitLine}`)).toBeNull();
  });

  test('89. prevents non-paragraph blockquote lines (> *, Setext, raw HTML, 5-space list code) from swallowing top-level conflicts or blockers', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    expect(parseClaudeReview('<!-- bhfs:0123456789abcdef -->\n<!-- bhrv:01234567 -->\nClean intro.\n> *\n🔴 **Blocking issues:** 2')?.hasBlockingSignal).toBe(true);
    for (const bqPrefix of ['> *', '> Title\n> ===', '> -     code', '> <span>', '> <div>\n> raw line 2']) {
      expect(completedReviewLatchSummary(`${rawReceipt}\n${commitLine}\n${bqPrefix}\n**Reviewed commit:** \`deadbee\``)).toBeNull();
    }
  });

  test('90. tracks fence blockquote depth and block boundaries in scanActiveVendorComments without false-failing top-level fences', () => {
    expect(isStructuredSummary('<!-- claude-code-review -->\n> ```ts\n> const x = 1;\n\n<!-- code-review-skipped-automatic -->')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review -->\n```markdown\n> ```\n<!-- code-review-skipped-automatic -->\n```\nLGTM!')).toBe(false);
    expect(isStructuredSummary('<!-- claude-code-review -->\n## Summary `foo\n<!-- code-review-skipped-automatic -->\nLGTM `bar`')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review -->\n- Checked `foo\n- <!-- rate limit exceeded --> `bar`')).toBe(true);
    expect(isStructuredSummary('<!-- claude-code-review -->\n> Quoted `foo\n<!-- rate limit exceeded -->\nDone `bar`')).toBe(true);
  });

  test('91. checks open HTML containers in O(1) time on deeply nested non-container tags', () => {
    const validReceipt = receiptBody();
    const nestedDivs = `${'<div>'.repeat(8_000)}\n\n${validReceipt}`;
    const t0 = performance.now();
    expect(completedReviewLatchSummary(nestedDivs)?.commit_sha).toBe(HEAD);
    expect(performance.now() - t0).toBeLessThan(300);
  });

  test('92. prevents non-1. ordered-list fences (2. ```) from interrupting paragraphs while preserving fences after blank lines', () => {
    const short = HEAD.slice(0, 7);
    const conflictBody = `**Reviewed commit:** \`${short}\`\n2. \`\`\`text\n   **Reviewed commit:** \`ccccccc\`\n   \`\`\``;
    expect(reviewedCommit(conflictBody)).toBeNull();

    const appendedFailure = `${receiptBody()}\n2. \`\`\`text\n   Rate limit exceeded!\n   \`\`\``;
    expect(completedReviewLatchSummary(appendedFailure)).toBeNull();

    // 空行之後的合法 `2. ``` ` 清單圍欄仍正常隔離範例程式碼
    const validAfterBlank = `${receiptBody()}\n\n2. \`\`\`text\n   Rate limit exceeded!\n   \`\`\``;
    expect(completedReviewLatchSummary(validAfterBlank)?.commit_sha).toBe(HEAD);
  });

  test('93. skips backslash-escaped backticks and comment openers in activeHtmlCommentMarkers so duplicate Claude markers stay visible', () => {
    const visibleDup = [
      '<!-- bhfs:0123456789abcdef -->',
      '<!-- bhrv:01234567 -->',
      'All good.',
      '<!-- bhfs:fedcba9876543210 -->',
    ].join('\n');
    const escapedBacktickProbe = [
      '<!-- bhfs:0123456789abcdef -->',
      '<!-- bhrv:01234567 -->',
      'Note \\` <!-- bhfs:fedcba9876543210 --> `x`',
    ].join('\n');
    expect(parseClaudeReview(visibleDup)).toBeNull();
    expect(parseClaudeReview(escapedBacktickProbe)).toBeNull();
    const review = {
      login: 'claude[bot]',
      state: 'COMMENTED' as const,
      commit: HEAD,
      body: escapedBacktickProbe,
      at: '2026-01-02T01:00:00.000Z',
      inlineCommentCount: 0,
    };
    expect(isCleanClaudeReview(review)).toBe(false);
  });

  test('94. decodes HTML character references, detects vendor/linking/count failure banners, and allows clean 0-unresolved GFM tables', () => {
    // 十進位、十六進位與實體編碼 ZWSP 的失敗橫幅皆須攔截
    for (const encodedFailure of [
      'Rate li&#109;it exceeded.',
      'Rate li&#x6d;it exceeded.',
      'Rate li&#8203;mit exceeded.',
      'Unresolved find&#105;ngs: 2',
      'Review: failed',
      'REVIEW_STATE: failed',
      '### Review limit reached',
      'Automatic review is disabled',
      'Findings remain unresolved.',
      'Review is unresolved.',
      '2 blocking issues',
      'Actionable comments posted: 2',
      'Open issues: 3',
      '| Status | Unresolved findings |\n| --- | --- |\n| Completed | 2 |',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: encodedFailure }))).toBeNull();
    }

    // 乾淨的 0-unresolved GFM 摘要表與否定句型不得誤拒，且程式碼／註解內編碼範例仍須排除
    for (const benignFooter of [
      '| Status | Unresolved findings |\n| --- | --- |\n| Completed | 0 |',
      '| Status | Unresolved findings |\n| --- | --- |\n| Completed | none |',
      'No findings remain unresolved.',
      '0 issues are unresolved.',
      'Actionable comments posted: 0',
      'Blocking issues: 0',
      'Checked `Rate li&#109;it exceeded.` in parser.',
      '<!-- Rate li&#109;it exceeded. -->',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: benignFooter }))?.commit_sha).toBe(HEAD);
    }
  });

  test('95. rejects conflicting vendor failure comments on both portable and Codex receipt completion paths while keeping code examples safe', () => {
    for (const badComment of [
      '<!-- code-review-skipped-automatic -->',
      '<!-- claude-code-review: in_progress -->',
      '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->',
      '<!-- coderabbit-review-publication v1 batch=1/2 -->',
    ]) {
      expect(completedReviewLatchSummary(`${receiptBody()}\n${badComment}`)).toBeNull();
      expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${badComment}`)).toBeNull();
    }

    // 圍欄程式碼與行內程式碼範例中的衝突標記不得誤拒
    const safeExample = '```html\n<!-- code-review-skipped-automatic -->\n```\nAlso checked `<!-- claude-code-review: in_progress -->`.';
    expect(completedReviewLatchSummary(`${receiptBody()}\n${safeExample}`)?.commit_sha).toBe(HEAD);
    expect(completedStructuredSummary(`${codexSummary(HEAD)}\n${safeExample}`)?.sha).toBe(HEAD);
  });

  test('96. enforces outside-container Codex Code Review row and hardened Security Review failure-row parsing in structured mode', () => {
    const baseCodex = codexSummary(HEAD);
    const lines = baseCodex.split('\n');
    const codeReviewRow = lines[2]!;

    // Code Review 列被包進 <details> 或 <code> 時，結構化模式必須拒收（既有 codex 模式維持獨立）
    const inDetails = `${lines[0]}\n${lines[1]}\n<details>\n\n${codeReviewRow}\n\n</details>`;
    const inCode = `${lines[0]}\n${lines[1]}\n<code>\n\n${codeReviewRow}\n\n</code>`;
    expect(completedCodexSummary(inDetails)?.sha).toBe(HEAD);
    expect(completedStructuredSummary(inDetails)).toBeNull();
    expect(completedStructuredSummary(inCode)).toBeNull();

    // Security Review 失敗列即使含前導空白、跳脫管線、隱形字元、行內 HTML 或強調格式皆須拒收
    for (const badSecRow of [
      '   | **Security Review** | ❌ **Failed** | `aaaaaaa` |',
      '| 🔒 **Secu\u200brity Review** | <span>failed</span> | `aaaaaaa` |',
      '| **Security Review** \\| note | **skipped** | `aaaaaaa` |',
      '| **Security Review** | pe&#110;ding | `aaaaaaa` |',
    ]) {
      expect(completedStructuredSummary(`${baseCodex}\n${badSecRow}`)).toBeNull();
    }
  });

  test('97. blocks inline HTML and emphasis bypasses on negation guard before **Reviewed commit:**', () => {
    const short = HEAD.slice(0, 7);
    for (const negated of [
      `Not <span>**Reviewed commit:** \`${short}\`</span>`,
      `Not<br>**Reviewed commit:** \`${short}\``,
      `**Not** **Reviewed commit:** \`${short}\``,
      `Incomplete<div></div> **Reviewed commit:** \`${short}\``,
    ]) {
      expect(reviewedCommit(negated)).toBeNull();
      expect(completedReviewLatchSummary(receiptBody({}, { commitLine: negated }))).toBeNull();
    }
  });

  test('98. hardens comment trails, blockquoted comments/table-scoped details, <svg id=x/>, </! bogus comments, and non-rendered HTML5 tags', () => {
    const short = HEAD.slice(0, 7);
    const commitLine = `**Reviewed commit:** \`${short}\``;
    const rawReceipt = receiptBody({}, { commitLine: '' });

    // `<!-- ok --> <!--` 跨空行持續隱藏後續收據與 commit
    expect(completedReviewLatchSummary(`<!-- ok --> <!--\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(reviewedCommit(`<!-- ok --> <!--\n\n${commitLine}`)).toBeNull();

    // 引用內未閉合 `> <!--` 與表格作用域 `> <table><tr><td><details>` 必須持續阻擋結構化收據；
    // 一般引用內未閉合 `> <details>` 依 HTML5 `</blockquote>` 規則於引用結束時關閉，不誤拒後續合法收據
    expect(completedReviewLatchSummary(`> <!--\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`> <table><tr><td><details>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`> <details>quoted note\n\n${rawReceipt}\n${commitLine}`)?.commit_sha).toBe(HEAD);

    // 無引號屬性 `/`（`<svg id=x/>`）不可誤判自閉合；`</! </details> >` bogus comment 不可關閉 `<details>`
    expect(completedReviewLatchSummary(`<svg id=x/>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`<details>\n</! </details> >\n\n${rawReceipt}\n${commitLine}`)).toBeNull();

    // HTML5 非渲染／原始文字／外來命名空間容器皆須隱藏正向收據，且 `<plaintext>` 不可被 `</plaintext>` 關閉
    for (const tag of ['template', 'noscript', 'xmp', 'listing', 'noembed', 'noframes', 'iframe', 'title', 'svg', 'math']) {
      expect(completedReviewLatchSummary(`<${tag}>\n\n${rawReceipt}\n${commitLine}\n</${tag}>`)).toBeNull();
    }
    expect(completedReviewLatchSummary(`<plaintext>\n</plaintext>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
  });

  test('99. pops empty list items on following blank lines so 5-space indented code does not open a phantom fence', () => {
    for (const emptyItem of ['-', '1.']) {
      const phantomFence = `${receiptBody()}\n${emptyItem}\n\n     \`\`\`\nRate limit exceeded!\n`;
      expect(completedReviewLatchSummary(phantomFence)).toBeNull();
    }
    // 非空清單項的鬆散清單內 2 空白圍欄仍屬合法圍欄
    const looseListFence = `${receiptBody()}\n- Example:\n\n  \`\`\`\n  Rate limit exceeded!\n  \`\`\``;
    expect(completedReviewLatchSummary(looseListFence)?.commit_sha).toBe(HEAD);
  });

  test('100. persists multiline HTML5 bogus-comment state across line breaks to prevent container escape and phantom comments', () => {
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const commitLine = `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;

    // `</!\n</details>` 在 HTML5 屬跨行 bogus comment，不可關閉外層 `<details>`
    const escapeDetails = `<details><summary>x</summary>\n</!\n</details>\n\n${rawReceipt}\n${commitLine}`;
    expect(completedReviewLatchSummary(escapeDetails)).toBeNull();

    // `</!\n<!--\n>` 必須由 `>` 結束 bogus comment 而非開啟幽靈 Layer 2 註解吞掉後續失敗橫幅
    const phantomComment = `${rawReceipt}\n${commitLine}\n<div>\n</!\n<!--\n>\n\nRate limit exceeded!\nUnresolved findings: 5`;
    expect(completedReviewLatchSummary(phantomComment)).toBeNull();
  });

  test('101. keeps HTML_DISALLOWED_TYPE1_RE in sync with <xmp>, <plaintext>, and form-feed tags across vendor parsers', () => {
    const claudePlaintext = [
      '<!-- bhfs:0123456789abcdef -->',
      '<!-- bhrv:01234567 -->',
      'Looks good.',
      '<plaintext>',
      '🔴 **Blocking issues:** 2',
      '<!-- bhfs:fedcba9876543210 -->',
    ].join('\n');
    expect(isCleanClaudeReview({
      login: 'claude[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: claudePlaintext,
      at: '2026-01-02T01:00:00.000Z',
      inlineCommentCount: 0,
    })).toBe(false);

    const geminiXmp = '## Code Review\nLooks clean.\n<xmp>\n### Summary of Findings\n🔴 Critical SQL injection\n</xmp>';
    expect(isCleanGeminiReview({
      login: 'gemini-code-assist[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: geminiXmp,
      at: '2026-01-02T01:00:00.000Z',
      inlineCommentCount: 0,
    })).toBe(false);

    const copilotFormFeed = '<!-- ccr-overview-v2 -->\n### 🟢 Approval recommended\n**No open issues**\n<script\f>\n### 🔴 Changes recommended\n**3 open issues**\n</script>';
    expect(isCleanCopilotReview({
      login: 'copilot-pull-request-reviewer[bot]',
      state: 'COMMENTED',
      commit: HEAD,
      body: copilotFormFeed,
      at: '2026-01-02T01:00:00.000Z',
      inlineCommentCount: 0,
    })).toBe(false);
  });

  test('102. closes blockquote lazy-continuation, indented-code, Type 3-5, and multiline inline code/comment container gaps', () => {
    const rawReceipt = receiptBody({}, { commitLine: '' });
    const commitLine = `**Reviewed commit:** \`${HEAD.slice(0, 7)}\``;

    // 引用 lazy continuation 中的 table-scoped <details> 不可逃過容器檢查；一般非 table <details> 於引用結束時關閉
    expect(completedReviewLatchSummary(`${rawReceipt}\n> Quoted text\nx <table><tr><td><details>\n\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`> Quoted note\nx <details>quoted detail\n\n${rawReceipt}\n${commitLine}`)?.commit_sha).toBe(HEAD);

    // 引用內 4 空白縮排程式碼與 Type 3–5 區塊不可關閉外層 `<details>`，且良性縮排程式碼不誤拒
    expect(completedReviewLatchSummary(`<details><summary>hidden</summary>\n\n>     </details>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`<details><summary>hidden</summary>\n\n> <?\n> </details>\n> ?>\n\n${rawReceipt}\n${commitLine}`)).toBeNull();
    expect(completedReviewLatchSummary(`>     <table><tr><td><details>\n\n${rawReceipt}\n${commitLine}`)?.commit_sha).toBe(HEAD);

    // extractSingleReviewLatchReceiptLine 以完整段落剝除跨行 inline code 與行內 HTML 註解（不含列首 Type 6 中斷標籤）
    expect(completedReviewLatchSummary(`${commitLine}\n\n<details><summary>q</summary>\n\n\`\`code\nx </details>\`\`\n\n${rawReceipt}\n</details>`)).toBeNull();
    expect(completedReviewLatchSummary(`${commitLine}\n\n<details><summary>q</summary>\n\nText <!--\nx </details>\n-->\n\n${rawReceipt}\n</details>`)).toBeNull();
    expect(completedReviewLatchSummary(`Reviewed \`\` <details>\ntag handling \`\` carefully.\n\n${rawReceipt}\n${commitLine}`)?.commit_sha).toBe(HEAD);
  });

  test('103. prevents GFM count-table column-shift bypasses (list tables, &#124;, inline-code pipe) and preserves clean list tables', () => {
    // 清單內 GFM 計數表不可發生 +1 欄位位移
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '- | Unresolved findings | Notes |\n  | --- | --- |\n  | 5 | 0 |' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '- | Status | Unresolved findings |\n  | --- | --- |\n  | Completed | 0 |' }))?.commit_sha).toBe(HEAD);

    // GFM §4.10 必須於實體解碼與行內程式碼遮罩之前切分原始 `|`
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '| Notes | Unresolved findings |\n| --- | --- |\n| 0 &#124; 0 | 5 |' }))).toBeNull();
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '| Notes | Unresolved findings |\n| --- | --- |\n| `0 | 5` | 0 |' }))).toBeNull();
  });

  test('104. ignores 4-space indented code blocks and HTML tag-attribute backticks in vendor comment and legacy marker scanners', () => {
    // 4 空白縮排程式碼內的業者註解範例不得誤拒，且縮排孤立反引號不可與下一段合併吞噬真正失敗註解
    expect(completedReviewLatchSummary(receiptBody({}, { footer: 'Verified example:\n\n    <!-- code-review-skipped-automatic -->' }))?.commit_sha).toBe(HEAD);
    expect(completedReviewLatchSummary(`${receiptBody()}\n\n    \`indented code\nNote: <!-- code-review-skipped-automatic --> \``)).toBeNull();
    expect(isStructuredSummary('    `indented code\nNote: <!-- claude-code-review --> <!-- code-review-skipped-automatic --> `')).toBe(true);

    // HTML 標籤屬性內的反引號（`<span title="\`">`）不可作為 Markdown code span 隱藏衝突註解或重複 Claude 標記
    expect(completedReviewLatchSummary(receiptBody({}, { footer: '<span title="`"></span> <!-- code-review-skipped-automatic --> <span title="`"></span>' }))).toBeNull();
    const claudeAttrBacktick = '<!-- bhfs:0123456789abcdef -->\n<!-- bhrv:01234567 -->\nClean.\n<span title="`"></span> <!-- bhfs:fedcba9876543210 --> <span title="`"></span>';
    expect(parseClaudeReview(claudeAttrBacktick)).toBeNull();
  });

  test('105. decodes invisible/whitespace HTML5 named entities, leading-zero numeric refs, and semicolon-less refs in failure and negation guards', () => {
    for (const encoded of [
      'Rate li&shy;mit exceeded.',
      'Unresolved find&zwnj;ings: 2',
      'Rate&ensp;limit exceeded.',
      '<div>Rate li&#0000000109;it exceeded.</div>',
      '<div>Rate li&#109it exceeded.</div>',
    ]) {
      expect(completedReviewLatchSummary(receiptBody({}, { footer: encoded }))).toBeNull();
    }

    const short = HEAD.slice(0, 7);
    expect(reviewedCommit(`No&shy;t **Reviewed commit:** \`${short}\``)).toBeNull();
    expect(reviewedCommit(`Not&ensp;**Reviewed commit:** \`${short}\``)).toBeNull();
  });
});
