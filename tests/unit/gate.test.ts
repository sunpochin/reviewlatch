/* 檔案用途：驗證結構化審查放行、單人維護者政策與失效邊界；所在層：單元測試；主要關聯：gate.ts、policy.ts。 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { latestChecksByName } from '../../src/checks.ts';
import { evaluate } from '../../src/gate.ts';
import { parsePolicy } from '../../src/policy.ts';
import { InputError, parseSnapshot, parseStrictJson } from '../../src/model.ts';
import { HEAD, policy, snapshot } from '../fixtures.ts';

describe('review evidence', () => {
  test('accepts a current approval and a successful check from its configured app', () => {
    expect(evaluate(snapshot(), policy())).toEqual({ ready: true, reasons: [], reviewers: ['reviewer-example'] });
  });
  test.each(['commit', 'author', 'retarget', 'dismissal', 'untrusted'])('rejects %s evidence', (kind) => {
    const s = snapshot();
    if (kind === 'commit') s.reviews[0]!.commit = 'c'.repeat(40);
    if (kind === 'author') s.author = 'reviewer-example';
    if (kind === 'retarget') s.lastBaseChange = '2026-01-03T00:00:00.000Z';
    if (kind === 'dismissal') s.reviews.push({ ...s.reviews[0]!, state: 'DISMISSED', at: '2026-01-03T00:00:00.000Z' });
    if (kind === 'untrusted') s.reviews[0]!.login = 'another-example';
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'reviewMissing' });
  });
  test('does not invalidate approval for an ordinary later comment', () => {
    const s = snapshot(); s.reviews.push({ ...s.reviews[0]!, state: 'COMMENTED', at: '2026-01-03T00:00:00.000Z' });
    expect(evaluate(s, policy()).ready).toBe(true);
  });
  test('ordinary COMMENTED never satisfies formal approval', () => {
    const s = snapshot();
    s.reviews = [{
      login: 'reviewer-example',
      state: 'COMMENTED',
      commit: HEAD,
      body: `**Reviewed commit:** \`${HEAD}\``,
      at: '2026-01-02T00:00:00.000Z',
    }];
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'reviewMissing' });
  });
  test('blocks an outstanding change request even from another reviewer', () => {
    const s = snapshot(); s.reviews.push({ ...s.reviews[0]!, login: 'another-example', state: 'CHANGES_REQUESTED' });
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'changesRequested' });
  });
  test('counts distinct trusted reviewers', () => {
    const s = snapshot(), p = policy(); p.review.logins.push('second-example'); p.review.minimum = 2;
    s.reviews.push({ ...s.reviews[0]! });
    expect(evaluate(s, p).ready).toBe(false);
    s.reviews.push({ ...s.reviews[0]!, login: 'second-example' });
    expect(evaluate(s, p).ready).toBe(true);
  });
  test('solo-maintainer policy (minimum: 0, logins: []) still enforces checks, threads, changesRequested, draft, and dependents', () => {
    const solo = parsePolicy({
      ...policy(),
      review: { kind: 'approval', logins: [], minimum: 0 },
    });
    const clean = snapshot();
    clean.reviews = [];
    expect(evaluate(clean, solo)).toEqual({ ready: true, reasons: [], reviewers: [] });

    const withThread = snapshot();
    withThread.reviews = [];
    withThread.threads = [{ id: 'PRRT_1', path: 'src/a.ts', resolved: false }];
    expect(evaluate(withThread, solo).reasons.map((r) => r.code)).toContain('threads');
    expect(evaluate(withThread, solo, { purpose: 'review' }).reasons.map((r) => r.code)).toContain('threads');

    const withCr = snapshot();
    withCr.reviews = [{ login: 'another-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: 'fix', at: '2026-01-02T00:00:00.000Z' }];
    expect(evaluate(withCr, solo).reasons.map((r) => r.code)).toContain('changesRequested');
    expect(evaluate(withCr, solo, { purpose: 'review' }).reasons.map((r) => r.code)).toContain('changesRequested');

    const missingCheck = snapshot();
    missingCheck.reviews = [];
    missingCheck.checks = [];
    expect(evaluate(missingCheck, solo).reasons.map((r) => r.code)).toContain('checkMissing');

    const failedCheck = snapshot();
    failedCheck.reviews = [];
    failedCheck.checks = [{ name: 'test', state: 'FAILURE', appId: 15368 }];
    expect(evaluate(failedCheck, solo).reasons.map((r) => r.code)).toContain('checkFailed');

    const draft = snapshot();
    draft.reviews = [];
    draft.draft = true;
    expect(evaluate(draft, solo).reasons.map((r) => r.code)).toContain('draft');

    const dependent = snapshot();
    dependent.reviews = [];
    dependent.dependents = [9];
    expect(evaluate(dependent, solo).reasons.map((r) => r.code)).toContain('dependents');
  });
});

describe('merge conditions', () => {
  test.each(['PENDING', 'FAILURE', 'NEUTRAL', 'SKIPPED', 'UNKNOWN'])('rejects a %s check', (state) => {
    const s = snapshot(); s.checks[0]!.state = state; expect(evaluate(s, policy()).ready).toBe(false);
  });
  test('a same-name status cannot impersonate a pinned app', () => {
    const s = snapshot(); s.checks[0]!.appId = null;
    expect(evaluate(s, policy()).reasons).toContainEqual({ code: 'checkMissing', detail: 'test' });
  });
  test('conflicting duplicate checks do not pass', () => {
    const s = snapshot(); s.checks.push({ ...s.checks[0]!, state: 'FAILURE' }); expect(evaluate(s, policy()).ready).toBe(false);
  });
  test.each(['draft', 'closed', 'base', 'mergeable', 'mergeState', 'threads', 'dependents'])('blocks %s', (condition) => {
    const s = snapshot();
    if (condition === 'draft') s.draft = true;
    if (condition === 'closed') s.state = 'CLOSED';
    if (condition === 'base') s.baseBranch = 'unknown';
    if (condition === 'mergeable') s.mergeable = 'UNKNOWN';
    if (condition === 'mergeState') s.mergeState = 'BLOCKED';
    if (condition === 'threads') s.threads.push({ id: 'thread-example', path: 'src/example.ts', resolved: false });
    if (condition === 'dependents') s.dependents.push(8);
    expect(evaluate(s, policy()).reasons.some((r) => r.code === condition)).toBe(true);
  });
  test('release branches require an explicit flag', () => {
    const p = policy(); p.releaseBranches = ['main'];
    expect(evaluate(snapshot(), p).ready).toBe(false);
    expect(evaluate(snapshot(), p, { releaseAuthorized: true }).ready).toBe(true);
  });
  test('review publication does not wait for CI or for its own green status', () => {
    const s = snapshot(); s.checks = []; s.mergeState = 'BLOCKED';
    expect(evaluate(s, policy(), { purpose: 'review' }).ready).toBe(true);
    s.threads.push({ id: 'thread-example', path: 'test.ts', resolved: false });
    expect(evaluate(s, policy(), { purpose: 'review' }).ready).toBe(false);
  });
});

describe('input boundary', () => {
  test('rejects misspelled policy, removed mergeMethod, removed bot review kinds, and implicit check provenance', () => {
    expect(() => parsePolicy({ ...policy(), requiredCheck: [] })).toThrow();
    expect(() => parsePolicy({ ...policy(), requiredChecks: [{ name: 'test' }] })).toThrow();
    expect(() => parsePolicy({ ...policy(), mergeMethod: 'squash' })).toThrow('policy.keys');
    for (const removedKind of ['codex', 'gemini', 'coderabbit', 'claude', 'copilot']) {
      expect(() => parsePolicy({ ...policy(), review: { kind: removedKind, logins: ['bot-example[bot]'], minimum: 1 } })).toThrow('review.kind');
    }
  });
  test('allows minimum: 0 only with empty logins and rejects non-empty logins with minimum: 0', () => {
    expect(parsePolicy({ ...policy(), review: { kind: 'approval', logins: [], minimum: 0 } }).review.minimum).toBe(0);
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['reviewer-example'], minimum: 0 } })).toThrow(InputError);
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['reviewer-example'], minimum: 0 } })).toThrow('review.logins');
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: [], minimum: 1 } })).toThrow('review.minimum');
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: [], minimum: -1 } })).toThrow('review.minimum');
  });
  test('repo-root reviewlatch.json dogfooding policy parses cleanly', () => {
    const parsed = parsePolicy(parseStrictJson(readFileSync('reviewlatch.json', 'utf8'), 'reviewlatch.json'));
    expect(parsed.baseBranches).toEqual(['main']);
    expect(parsed.requiredChecks).toEqual([{ name: 'test', appId: 15368 }]);
    expect(parsed.review).toEqual({ kind: 'approval', logins: [], minimum: 0 });
  });
  test('rejects empty safety requirements and duplicate reviewers', () => {
    expect(() => parsePolicy({ ...policy(), requiredChecks: [] })).toThrow();
    expect(() => parsePolicy({ ...policy(), review: { kind: 'approval', logins: ['Example', 'example'], minimum: 1 } })).toThrow();
  });
  test('does not treat missing evidence as an empty successful response or accept legacy inlineCommentCount', () => {
    expect(() => parseSnapshot({ ...snapshot(), threads: undefined })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), head: 'aaaaaaa' })).toThrow();
    const base = snapshot();
    expect(() => parseSnapshot({
      ...base,
      reviews: [{ ...base.reviews[0]!, inlineCommentCount: 0 }],
    })).toThrow('review.keys');
  });
});

describe('fail-closed invariants', () => {
  test('parseStrictJson rejects duplicate JSON keys and own __proto__', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow();
    expect(() => parseStrictJson('{"__proto__":{"polluted":true}}')).toThrow();
    expect(parseStrictJson('{"a":1,"b":"ok"}')).toEqual({ a: 1, b: 'ok' });
  });

  test('parseSnapshot and parsePolicy reject sparse arrays, unknown keys, own __proto__, calendar rollover, and 24:00:00Z', () => {
    const sparseChecks = new Array(1);
    expect(() => parseSnapshot({ ...snapshot(), checks: sparseChecks })).toThrow();
    expect(() => parseSnapshot({ ...snapshot(), extraField: true })).toThrow();
    const withProto = JSON.parse('{"schemaVersion":1,"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(() => parsePolicy({ ...policy(), ...withProto })).toThrow();
    const rollover = snapshot();
    rollover.lastBaseChange = '2026-02-30T00:00:00Z';
    expect(() => parseSnapshot(rollover)).toThrow();
    const hour24 = snapshot();
    hour24.lastBaseChange = '2026-01-02T24:00:00Z';
    expect(() => parseSnapshot(hour24)).toThrow();
  });

  test('equal-timestamp review tie-breaking fails closed and PENDING/lowercase cannot clear CHANGES_REQUESTED', () => {
    const sameTime = '2026-01-02T00:00:00.000Z';
    const tie = snapshot();
    tie.reviews = [
      { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'DISMISSED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: sameTime },
    ];
    const tieReasons = evaluate(tie, policy()).reasons.map((r) => r.code);
    expect(tieReasons).toContain('changesRequested');
    expect(tieReasons).toContain('reviewMissing');

    const dismissedTie = snapshot();
    dismissedTie.reviews = [
      { login: 'reviewer-example', state: 'APPROVED', commit: HEAD, body: '', at: sameTime },
      { login: 'reviewer-example', state: 'DISMISSED', commit: HEAD, body: '', at: sameTime },
    ];
    expect(evaluate(dismissedTie, policy()).reasons.map((r) => r.code)).toContain('reviewMissing');

    const nonClearing = snapshot();
    nonClearing.reviews = [
      { login: 'reviewer-example', state: 'CHANGES_REQUESTED', commit: HEAD, body: '', at: '2026-01-02T00:00:00.000Z' },
      { login: 'reviewer-example', state: 'PENDING', commit: HEAD, body: '', at: '2026-01-02T00:01:00.000Z' },
      { login: 'reviewer-example', state: 'approved', commit: HEAD, body: '', at: '2026-01-02T00:02:00.000Z' },
    ];
    expect(evaluate(nonClearing, policy()).reasons.map((r) => r.code)).toContain('changesRequested');
  });

  test('latestChecksByName rejects non-zero sub-millisecond timestamps and ambiguous null startedAt duplicates', () => {
    expect(() =>
      latestChecksByName([{ name: 'test', startedAt: '2026-01-02T00:00:00.1234Z' }]),
    ).toThrow(RangeError);
    expect(() =>
      latestChecksByName([
        { name: 'test', startedAt: '2026-01-02T00:00:00.000Z' },
        { name: 'test', startedAt: null },
      ]),
    ).toThrow('ambiguous-check-timestamps');
  });
});
