/*
檔案用途：集中三語 CLI 文案；所在層：呈現層；主要關聯：cli.ts、gate.ts、history.ts、review-loop.ts。
*/
import type { ReasonCode } from './gate.ts';
import type { HistoryFindingCode } from './history.ts';
export type Locale = 'en' | 'zh' | 'id';
type Text = Record<Locale, string>;
const messages = {
  ready: { en: 'Ready for the requested operation.', zh: '已通過這次操作的檢查。', id: 'Pemeriksaan untuk tindakan ini sudah lulus.' },
  blocked: { en: 'Blocked.', zh: '尚未通過。', id: 'Tindakan tertahan.' },
  dryRun: { en: 'Dry run: nothing was changed. Merging requires --execute and --expect-head <full SHA>.', zh: '僅預覽，沒有修改。合併需加上 --execute 與 --expect-head <完整 SHA>。', id: 'Simulasi saja, tidak ada perubahan. Penggabungan memerlukan --execute dan --expect-head <SHA lengkap>.' },
  merged: { en: 'Merge confirmed.', zh: '已確認合併成功。', id: 'Penggabungan telah dikonfirmasi.' },
  reviewPosted: { en: 'Independent review posted.', zh: '獨立審查結果已寫入 GitHub。', id: 'Tinjauan independen telah dikirim ke GitHub.' },
  reviewDryRun: { en: 'Dry run: nothing was posted. Pass --execute to post PR review.', zh: '僅預覽，未寫入 GitHub。加上 --execute 才會張貼 PR 審查。', id: 'Simulasi saja, tidak ada yang dikirim. Gunakan --execute untuk mengirim tinjauan PR.' },
  reviewPostFailed: { en: 'One or more blocking review threads failed to post.', zh: '有一則以上阻擋審查討論未能寫入 GitHub。', id: 'Satu atau lebih utas tinjauan pemblokir gagal dikirim.' },
  roundLabel: { en: 'round', zh: '輪次', id: 'putaran' },
  decisionLabel: { en: 'decision', zh: '決策', id: 'keputusan' },
  duplicateFlag: { en: 'Duplicate flag provided', zh: '重複提供了相同的參數', id: 'Argumen duplikat diberikan' },
  threadsUpdated: { en: 'Review threads updated.', zh: '已更新審查討論狀態。', id: 'Utas tinjauan telah diperbarui.' },
  threadsDryRun: { en: 'Dry run: nothing was resolved or replied. Pass --execute to write.', zh: '僅預覽，未結案或回覆。加上 --execute 才會寫入 GitHub。', id: 'Simulasi saja, belum diselesaikan atau dibalas. Gunakan --execute untuk menulis.' },
  invalid: { en: 'Invalid input', zh: '輸入格式不正確', id: 'Masukan tidak valid' },
  error: { en: 'Operation failed', zh: '操作失敗', id: 'Tindakan gagal' },
  github: { en: 'GitHub could not be read. Check gh authentication, network and repository permissions.', zh: '無法讀取 GitHub。請檢查 gh 登入、網路與 repository 權限。', id: 'GitHub tidak dapat dibaca. Periksa autentikasi gh, jaringan, dan izin repositori.' },
  changed: { en: 'The revision changed during verification. Inspect the PR before trying again.', zh: '驗證期間版本已改變。請先檢查 PR 再重試。', id: 'Revisi berubah selama pemeriksaan. Periksa PR sebelum mencoba lagi.' },
  expectedHead: { en: 'An explicit full head SHA is required to merge.', zh: '合併前必須明確指定完整 head SHA。', id: 'SHA head lengkap harus ditentukan untuk menggabungkan.' },
  publicationUnknown: { en: 'The remote write outcome is unknown. Inspect GitHub before any retry.', zh: '遠端寫入結果不明。重試前請先檢查 GitHub。', id: 'Hasil penulisan jarak jauh belum diketahui. Periksa GitHub sebelum mencoba lagi.' },
  closed: { en: 'The PR is not open.', zh: 'PR 並非開啟狀態。', id: 'PR tidak berstatus terbuka.' },
  draft: { en: 'The PR is a draft.', zh: 'PR 仍是草稿。', id: 'PR masih berupa draf.' },
  base: { en: 'The target branch is not allowed.', zh: '目標分支不在允許清單。', id: 'Cabang tujuan tidak diizinkan.' },
  release: { en: 'This branch requires explicit release authorization (--release).', zh: '此分支需要明確的發布授權（--release）。', id: 'Cabang ini memerlukan izin rilis yang jelas (--release).' },
  mergeable: { en: 'GitHub has not confirmed conflict-free merging.', zh: 'GitHub 尚未確認可無衝突合併。', id: 'GitHub belum memastikan penggabungan tanpa konflik.' },
  mergeState: { en: 'GitHub merge readiness is not CLEAN.', zh: 'GitHub 合併狀態尚未是 CLEAN。', id: 'Status kesiapan penggabungan GitHub belum CLEAN.' },
  checkMissing: { en: 'A required check is missing or came from another app.', zh: '必要檢查缺少，或來自不同的應用程式。', id: 'Pemeriksaan wajib belum ada atau berasal dari aplikasi lain.' },
  checkFailed: { en: 'A required check has not succeeded.', zh: '必要檢查尚未成功。', id: 'Pemeriksaan wajib belum berhasil.' },
  reviewMissing: { en: 'Not enough trusted reviews cover the current head after the last retarget.', zh: '目前版本在最近改目標分支後，尚未獲得足夠的可信審查。', id: 'Revisi saat ini belum mendapat cukup tinjauan tepercaya setelah perubahan cabang tujuan terakhir.' },
  changesRequested: { en: 'A reviewer still requests changes.', zh: '仍有審查者要求修改。', id: 'Masih ada peninjau yang meminta perubahan.' },
  threads: { en: 'Unresolved review threads remain.', zh: '仍有未結案的審查討論。', id: 'Masih ada diskusi tinjauan yang belum selesai.' },
  threadsIncomplete: { en: 'Review thread evidence is incomplete.', zh: '審查討論的證據不完整。', id: 'Bukti diskusi tinjauan belum lengkap.' },
  dependents: { en: 'Other open PRs depend on this branch; handle the stack before merging.', zh: '其他開啟的 PR 依賴此分支，請先處理疊接順序。', id: 'PR terbuka lain bergantung pada cabang ini; atur urutannya sebelum menggabungkan.' },
  unreviewedHead: { en: 'Merged head commit lacked qualifying review coverage.', zh: '合併時的 head 版本缺少合格的審查覆蓋。', id: 'Commit head yang digabungkan tidak memiliki cakupan tinjauan yang memenuhi syarat.' },
  staleReview: { en: 'Commits were pushed or base changed after the last qualifying review.', zh: '最後一次合格審查後又有新提交或變更目標分支。', id: 'Ada commit baru atau perubahan cabang tujuan setelah tinjauan terakhir.' },
  unresolvedThreads: { en: 'Merged with unresolved review threads.', zh: '合併時仍有未結案的審查討論。', id: 'Digabungkan dengan diskusi tinjauan yang belum selesai.' },
  baseNotAllowed: { en: 'Merged into a branch outside policy baseBranches.', zh: '合併至不在政策允許清單內的目標分支。', id: 'Digabungkan ke cabang di luar daftar baseBranches kebijakan.' },
  historyModePolicy: { en: 'policy audit', zh: '政策審計', id: 'audit kebijakan' },
  historyModeBaseline: { en: 'baseline audit', zh: '基線審計', id: 'audit dasar' },
  historySummary: { en: 'Summary', zh: '摘要', id: 'Ringkasan' },
  historyTotal: { en: 'merged', zh: '已合併', id: 'digabung' },
  historyClean: { en: 'clean', zh: '證據完整', id: 'bersih' },
  historyRisky: { en: 'gaps', zh: '有缺口', id: 'celah' },
  historyUnpinned: { en: 'unpinned-checks', zh: '未釘選App檢查', id: 'pemeriksaan-tanpa-pin' },
  historyEmpty: { en: 'No merged pull requests found to audit.', zh: '沒有找到可審計的已合併 PR。', id: 'Tidak ditemukan PR tergabung untuk diaudit.' },
  historyAllClean: { en: 'All audited merged PRs had complete review, thread, and CI evidence.', zh: '所有審計的已合併 PR 皆具備完整的審查、討論與 CI 證據。', id: 'Semua PR tergabung yang diaudit memiliki bukti tinjauan, diskusi, dan CI yang lengkap.' },
  historyGapsFound: { en: 'Delivery evidence gaps detected in merged PR history.', zh: '在已合併的 PR 歷史中偵測到交付證據缺口。', id: 'Celah bukti penyerahan terdeteksi dalam riwayat PR yang digabungkan.' },
  handoffContinue: { en: 'Handoff plan ready: relay mode is CONTINUE.', zh: '交接計畫已就緒：接力模式為 CONTINUE（自動續跑）。', id: 'Rencana serah terima siap: mode relai adalah CONTINUE.' },
  handoffIdle: { en: 'Handoff plan ready: relay mode is IDLE (fail-closed gate).', zh: '交接計畫已就緒：接力模式為 IDLE（安全閘門停駐）。', id: 'Rencana serah terima siap: mode relai adalah IDLE (gerbang aman).' },
  help: {
    en: 'ReviewLatch — verify review evidence before delivery.\nCommands: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate (and read-only threads) require --config FILE. Options: --json, --locale en|zh|id, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/threads-mutation: dry run by default; pass --execute to write.',
    zh: 'ReviewLatch — 交付前確認審查證據。\n指令：check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate（與唯讀 threads）需要 --config FILE。選項：--json、--locale en|zh|id、--execute、--publish、--release、--expect-head、--limit。\nmerge/review-post/threads 寫入預設只預覽；加上 --execute 才會寫入遠端。',
    id: 'ReviewLatch — periksa bukti tinjauan sebelum penyerahan.\nPerintah: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate (dan threads baca-saja) memerlukan --config FILE. Opsi: --json, --locale en|zh|id, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/mutasi threads: simulasi secara bawaan; gunakan --execute untuk menulis.',
  },
} satisfies Record<string | ReasonCode | HistoryFindingCode, Text>;
export type MessageKey = keyof typeof messages;
const VALID_LOCALES: ReadonlySet<string> = new Set(['en', 'zh', 'id']);
export function text(key: MessageKey, locale: Locale): string {
  // 阻擋原型鍵（__proto__ / constructor / toString）與無效語系，避免洩漏函式或回傳 undefined。
  if (typeof key !== 'string' || !Object.hasOwn(messages, key)) throw new RangeError('invalid-message-key');
  if (typeof locale !== 'string' || !VALID_LOCALES.has(locale)) throw new RangeError('invalid-locale');
  return messages[key][locale];
}
export function hasMessageKey(key: string): key is MessageKey {
  return typeof key === 'string' && Object.hasOwn(messages, key);
}
export function detectLocale(value = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''): Locale {
  if (typeof value !== 'string') return 'en';
  const normalized = value.trim();
  // 僅匹配標準語系邊界（如 zh_TW.UTF-8、id-ID），避免 "zhfake" 誤判為中文。
  const match = /^(zh|id)(?:$|[-_.@])/i.exec(normalized);
  return match ? (match[1]!.toLowerCase() as Locale) : 'en';
}
