/* 檔案用途：公開純函式 API；所在層：套件入口；主要關聯：model、policy、gate、review-loop、history。 */
export { parseSnapshot, InputError } from './model.ts';
export type { Snapshot, Review, Check, Thread } from './model.ts';
export {
  parsePolicy,
  GITHUB_ACTIONS_APP_ID,
  extractWorkflowChecks,
  classifyCheckNoise,
  suggestPolicy,
} from './policy.ts';
export type {
  Policy,
  ReviewKind,
  CheckNoiseCategory,
  WorkflowCheckCandidate,
  SuggestedExclusion,
  PolicySuggestionInput,
  PolicySuggestion,
} from './policy.ts';
export {
  evaluate,
  currentReviewers,
  reviewedCommit,
  sameRevision,
  buildGateRemediation,
  buildErrorRemediation,
  isGeminiReview,
  isGeminiFailure,
  parseGeminiReview,
  isCleanGeminiReview,
  isCodeRabbitReview,
  isCodeRabbitFailure,
  parseCodeRabbitReview,
  isCleanCodeRabbitReview,
  isClaudeReview,
  isClaudeFailure,
  parseClaudeReview,
  isCleanClaudeReview,
  isCopilotReview,
  isCopilotFailure,
  parseCopilotReview,
  isCleanCopilotReview,
  isInlineCountReviewKind,
  isBotFailureForKind,
  isCleanBotReviewForKind,
} from './gate.ts';
export type {
  Decision,
  Reason,
  ReasonCode,
  EvidenceStatus,
  SafeNextAction,
  RemediationEnvelope,
  GeminiReviewSummary,
  CodeRabbitReviewSummary,
  ClaudeReviewSummary,
  CopilotReviewSummary,
} from './gate.ts';
export { inspectPrState, inspectThreads } from './readiness.ts';
export type { PrState, StatePolicy, StateReason, StateRule } from './readiness.ts';
export { checkOutcome, latestChecksByName } from './checks.ts';
export type { CheckOutcome, CheckRollup } from './checks.ts';
export {
  DEFAULT_HISTORY_LIMIT,
  MAX_HISTORY_LIMIT,
  REVIEWLATCH_VERSION,
  SARIF_SCHEMA_URI,
  parseHistoryBundle,
  auditHistory,
  auditHistoryToSarif,
} from './history.ts';
export type {
  HistoryFindingCode,
  HistoryFinding,
  AuditedPullRequest,
  HistorySummary,
  HistoryAuditReport,
  SarifLevel,
  SarifRule,
  SarifResult,
  SarifLog,
} from './history.ts';
export {
  MAX_AGY_REVIEW_ROUNDS,
  CODEX_MENTION_PATTERN,
  GEMINI_COMMAND_PATTERN,
  CODERABBIT_MENTION_PATTERN,
  assertNoCodexMention,
  assertNoGeminiCommand,
  assertNoCodeRabbitMention,
  isBlockingFinding,
  validateReviewPayload,
  evaluateRoundDecision,
  formatPrSummaryComment,
  formatInlineThreadBody,
  buildInlineThreadApiArgs,
  parseReviewIssueComments,
  hasRawAgyReceiptMarker,
  parseAgyReviewReceipt,
  deriveReviewLoopState,
  buildHandoffPlan,
} from './review-loop.ts';
export type {
  ReviewSeverity,
  ReviewerContext,
  ThreadSide,
  ReviewFinding,
  ReviewRoundPayload,
  LoopAction,
  NextFixerRole,
  LoopStopDecision,
  AgyReviewReceiptV1,
  ReviewIssueComment,
  LoopStopReason,
  ReviewLoopState,
  HandoffRelayMode,
  HandoffIdleReason,
  HandoffPlan,
} from './review-loop.ts';
