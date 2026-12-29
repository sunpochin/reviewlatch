/*
檔案用途：集中六語 CLI 文案；所在層：呈現層；主要關聯：cli.ts、gate.ts、history.ts、review-loop.ts。
*/
import type { ReasonCode } from './gate.ts';
import type { HistoryFindingCode } from './history.ts';

export const SUPPORTED_LOCALES = ['en', 'zh', 'id', 'ja', 'ko', 'es'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
type Text = Record<Locale, string>;

const messages = {
  ready: {
    en: 'Ready for the requested operation.',
    zh: '已通過這次操作的檢查。',
    id: 'Pemeriksaan untuk tindakan ini sudah lulus.',
    ja: '要求された操作のチェックに合格しました。',
    ko: '요청한 작업의 검사를 통과했습니다.',
    es: 'Listo para la operación solicitada.',
  },
  blocked: {
    en: 'Blocked.',
    zh: '尚未通過。',
    id: 'Tindakan tertahan.',
    ja: 'ブロックされました。',
    ko: '차단되었습니다.',
    es: 'Bloqueado.',
  },
  dryRun: {
    en: 'Dry run: nothing was changed. Merging requires --execute and --expect-head <full SHA>.',
    zh: '僅預覽，沒有修改。合併需加上 --execute 與 --expect-head <完整 SHA>。',
    id: 'Simulasi saja, tidak ada perubahan. Penggabungan memerlukan --execute dan --expect-head <SHA lengkap>.',
    ja: 'ドライラン：変更は行われませんでした。マージには --execute と --expect-head <完全な SHA> が必要です。',
    ko: '드라이런: 변경된 내용이 없습니다. 병합하려면 --execute 와 --expect-head <전체 SHA>가 필요합니다.',
    es: 'Simulación: no se realizaron cambios. Para fusionar se requiere --execute y --expect-head <SHA completo>.',
  },
  merged: {
    en: 'Merge confirmed.',
    zh: '已確認合併成功。',
    id: 'Penggabungan telah dikonfirmasi.',
    ja: 'マージが確認されました。',
    ko: '병합이 확인되었습니다.',
    es: 'Fusión confirmada.',
  },
  reviewPosted: {
    en: 'Independent review posted.',
    zh: '獨立審查結果已寫入 GitHub。',
    id: 'Tinjauan independen telah dikirim ke GitHub.',
    ja: '独立レビューを GitHub に投稿しました。',
    ko: '독립 리뷰를 GitHub에 게시했습니다.',
    es: 'Revisión independiente publicada en GitHub.',
  },
  reviewDryRun: {
    en: 'Dry run: nothing was posted. Pass --execute to post PR review.',
    zh: '僅預覽，未寫入 GitHub。加上 --execute 才會張貼 PR 審查。',
    id: 'Simulasi saja, tidak ada yang dikirim. Gunakan --execute untuk mengirim tinjauan PR.',
    ja: 'ドライラン：投稿は行われませんでした。PR レビューを投稿するには --execute を指定してください。',
    ko: '드라이런: 게시된 내용이 없습니다. PR 리뷰를 게시하려면 --execute 를 전달하세요.',
    es: 'Simulación: no se publicó nada. Pase --execute para publicar la revisión del PR.',
  },
  reviewPostFailed: {
    en: 'One or more blocking review threads failed to post.',
    zh: '有一則以上阻擋審查討論未能寫入 GitHub。',
    id: 'Satu atau lebih utas tinjauan pemblokir gagal dikirim.',
    ja: '1 件以上のブロッキングレビュー用スレッドの投稿に失敗しました。',
    ko: '하나 이상의 차단 리뷰 스레드를 게시하지 못했습니다.',
    es: 'No se pudieron publicar uno o más hilos de revisión bloqueantes.',
  },
  roundLabel: {
    en: 'round',
    zh: '輪次',
    id: 'putaran',
    ja: 'ラウンド',
    ko: '라운드',
    es: 'ronda',
  },
  decisionLabel: {
    en: 'decision',
    zh: '決策',
    id: 'keputusan',
    ja: '判定',
    ko: '결정',
    es: 'decisión',
  },
  duplicateFlag: {
    en: 'Duplicate flag provided',
    zh: '重複提供了相同的參數',
    id: 'Argumen duplikat diberikan',
    ja: '重複したフラグが指定されました',
    ko: '중복된 플래그가 전달되었습니다',
    es: 'Se proporcionó una bandera duplicada',
  },
  threadsUpdated: {
    en: 'Review threads updated.',
    zh: '已更新審查討論狀態。',
    id: 'Utas tinjauan telah diperbarui.',
    ja: 'レビュースレッドを更新しました。',
    ko: '리뷰 스레드가 업데이트되었습니다.',
    es: 'Hilos de revisión actualizados.',
  },
  threadsDryRun: {
    en: 'Dry run: nothing was resolved or replied. Pass --execute to write.',
    zh: '僅預覽，未結案或回覆。加上 --execute 才會寫入 GitHub。',
    id: 'Simulasi saja, belum diselesaikan atau dibalas. Gunakan --execute untuk menulis.',
    ja: 'ドライラン：解決や返信は行われませんでした。書き込むには --execute を指定してください。',
    ko: '드라이런: 해결되거나 답변된 항목이 없습니다. 쓰려면 --execute 를 전달하세요.',
    es: 'Simulación: no se resolvió ni respondió nada. Pase --execute para escribir.',
  },
  invalid: {
    en: 'Invalid input',
    zh: '輸入格式不正確',
    id: 'Masukan tidak valid',
    ja: '入力が不正です',
    ko: '잘못된 입력입니다',
    es: 'Entrada no válida',
  },
  error: {
    en: 'Operation failed',
    zh: '操作失敗',
    id: 'Tindakan gagal',
    ja: '操作に失敗しました',
    ko: '작업에 실패했습니다',
    es: 'La operación falló',
  },
  github: {
    en: 'GitHub could not be read. Check gh authentication, network and repository permissions.',
    zh: '無法讀取 GitHub。請檢查 gh 登入、網路與 repository 權限。',
    id: 'GitHub tidak dapat dibaca. Periksa autentikasi gh, jaringan, dan izin repositori.',
    ja: 'GitHub を読み取れませんでした。gh の認証、ネットワーク、リポジトリ権限を確認してください。',
    ko: 'GitHub를 읽을 수 없습니다. gh 인증, 네트워크 및 저장소 권한을 확인하세요.',
    es: 'No se pudo leer GitHub. Verifique la autenticación de gh, la red y los permisos del repositorio.',
  },
  changed: {
    en: 'The revision changed during verification. Inspect the PR before trying again.',
    zh: '驗證期間版本已改變。請先檢查 PR 再重試。',
    id: 'Revisi berubah selama pemeriksaan. Periksa PR sebelum mencoba lagi.',
    ja: '検証中にリビジョンが変更されました。再試行する前に PR を確認してください。',
    ko: '검증 중 리비전이 변경되었습니다. 다시 시도하기 전에 PR을 확인하세요.',
    es: 'La revisión cambió durante la verificación. Inspeccione el PR antes de volver a intentarlo.',
  },
  expectedHead: {
    en: 'An explicit full head SHA is required to merge.',
    zh: '合併前必須明確指定完整 head SHA。',
    id: 'SHA head lengkap harus ditentukan untuk menggabungkan.',
    ja: 'マージするには完全な head SHA の明示的な指定が必要です。',
    ko: '병합하려면 전체 head SHA를 명시적으로 지정해야 합니다.',
    es: 'Se requiere un SHA head completo explícito para fusionar.',
  },
  publicationUnknown: {
    en: 'The remote write outcome is unknown. Inspect GitHub before any retry.',
    zh: '遠端寫入結果不明。重試前請先檢查 GitHub。',
    id: 'Hasil penulisan jarak jauh belum diketahui. Periksa GitHub sebelum mencoba lagi.',
    ja: 'リモートへの書き込み結果が不明です。再試行する前に GitHub を確認してください。',
    ko: '원격 쓰기 결과를 알 수 없습니다. 다시 시도하기 전에 GitHub를 확인하세요.',
    es: 'Se desconoce el resultado de la escritura remota. Inspeccione GitHub antes de reintentar.',
  },
  closed: {
    en: 'The PR is not open.',
    zh: 'PR 並非開啟狀態。',
    id: 'PR tidak berstatus terbuka.',
    ja: 'PR がオープン状態ではありません。',
    ko: 'PR이 열려 있는 상태가 아닙니다.',
    es: 'El PR no está abierto.',
  },
  draft: {
    en: 'The PR is a draft.',
    zh: 'PR 仍是草稿。',
    id: 'PR masih berupa draf.',
    ja: 'PR はドラフト状態です。',
    ko: 'PR이 아직 초안(draft) 상태입니다.',
    es: 'El PR es un borrador.',
  },
  base: {
    en: 'The target branch is not allowed.',
    zh: '目標分支不在允許清單。',
    id: 'Cabang tujuan tidak diizinkan.',
    ja: 'ターゲットブランチが許可されていません。',
    ko: '대상 브랜치가 허용 목록에 없습니다.',
    es: 'La rama de destino no está permitida.',
  },
  release: {
    en: 'This branch requires explicit release authorization (--release).',
    zh: '此分支需要明確的發布授權（--release）。',
    id: 'Cabang ini memerlukan izin rilis yang jelas (--release).',
    ja: 'このブランチには明示的なリリース承認（--release）が必要です。',
    ko: '이 브랜치는 명시적인 릴리스 승인(--release)이 필요합니다.',
    es: 'Esta rama requiere autorización explícita de lanzamiento (--release).',
  },
  mergeable: {
    en: 'GitHub has not confirmed conflict-free merging.',
    zh: 'GitHub 尚未確認可無衝突合併。',
    id: 'GitHub belum memastikan penggabungan tanpa konflik.',
    ja: 'GitHub が競合なしのマージをまだ確認していません。',
    ko: 'GitHub가 충돌 없는 병합을 아직 확인하지 않았습니다.',
    es: 'GitHub aún no ha confirmado la fusión sin conflictos.',
  },
  mergeState: {
    en: 'GitHub merge readiness is not CLEAN.',
    zh: 'GitHub 合併狀態尚未是 CLEAN。',
    id: 'Status kesiapan penggabungan GitHub belum CLEAN.',
    ja: 'GitHub のマージ準備状態が CLEAN ではありません。',
    ko: 'GitHub 병합 준비 상태가 CLEAN이 아닙니다.',
    es: 'El estado de preparación para fusión en GitHub no es CLEAN.',
  },
  checkMissing: {
    en: 'A required check is missing or came from another app.',
    zh: '必要檢查缺少，或來自不同的應用程式。',
    id: 'Pemeriksaan wajib belum ada atau berasal dari aplikasi lain.',
    ja: '必須チェックが不足しているか、別のアプリから送信されました。',
    ko: '필수 검사가 누락되었거나 다른 앱에서 전송되었습니다.',
    es: 'Falta una verificación requerida o provino de otra aplicación.',
  },
  checkFailed: {
    en: 'A required check has not succeeded.',
    zh: '必要檢查尚未成功。',
    id: 'Pemeriksaan wajib belum berhasil.',
    ja: '必須チェックが成功していません。',
    ko: '필수 검사가 성공하지 못했습니다.',
    es: 'Una verificación requerida no ha tenido éxito.',
  },
  reviewMissing: {
    en: 'Not enough trusted reviews cover the current head after the last retarget.',
    zh: '目前版本在最近改目標分支後，尚未獲得足夠的可信審查。',
    id: 'Revisi saat ini belum mendapat cukup tinjauan tepercaya setelah perubahan cabang tujuan terakhir.',
    ja: '最後のベース変更以降、現在の head を対象とする信頼されたレビューが不足しています。',
    ko: '마지막 대상 브랜치 변경 이후 현재 head를 다루는 신뢰할 수 있는 리뷰가 충분하지 않습니다.',
    es: 'No hay suficientes revisiones confiables para el head actual después del último cambio de rama base.',
  },
  changesRequested: {
    en: 'A reviewer still requests changes.',
    zh: '仍有審查者要求修改。',
    id: 'Masih ada peninjau yang meminta perubahan.',
    ja: 'レビュアーが引き続き変更を要求しています。',
    ko: '리뷰어가 여전히 변경을 요청하고 있습니다.',
    es: 'Un revisor todavía solicita cambios.',
  },
  threads: {
    en: 'Unresolved review threads remain.',
    zh: '仍有未結案的審查討論。',
    id: 'Masih ada diskusi tinjauan yang belum selesai.',
    ja: '未解決のレビュースレッドが残っています。',
    ko: '미해결 리뷰 스레드가 남아 있습니다.',
    es: 'Quedan hilos de revisión sin resolver.',
  },
  threadsIncomplete: {
    en: 'Review thread evidence is incomplete.',
    zh: '審查討論的證據不完整。',
    id: 'Bukti diskusi tinjauan belum lengkap.',
    ja: 'レビュースレッドの証跡が不完全です。',
    ko: '리뷰 스레드 증빙이 불완전합니다.',
    es: 'La evidencia de los hilos de revisión está incompleta.',
  },
  dependents: {
    en: 'Other open PRs depend on this branch; handle the stack before merging.',
    zh: '其他開啟的 PR 依賴此分支，請先處理疊接順序。',
    id: 'PR terbuka lain bergantung pada cabang ini; atur urutannya sebelum menggabungkan.',
    ja: '他のオープンな PR がこのブランチに依存しています。マージ前にスタックを処理してください。',
    ko: '다른 열린 PR이 이 브랜치에 의존하고 있습니다. 병합 전에 스택을 먼저 처리하세요.',
    es: 'Otros PR abiertos dependen de esta rama; gestione la pila antes de fusionar.',
  },
  unreviewedHead: {
    en: 'Merged head commit lacked qualifying review coverage.',
    zh: '合併時的 head 版本缺少合格的審查覆蓋。',
    id: 'Commit head yang digabungkan tidak memiliki cakupan tinjauan yang memenuhi syarat.',
    ja: 'マージされた head コミットに要件を満たすレビューがありませんでした。',
    ko: '병합된 head 커밋에 요건을 충족하는 리뷰가 없었습니다.',
    es: 'El commit head fusionado carecía de cobertura de revisión válida.',
  },
  staleReview: {
    en: 'Commits were pushed or base changed after the last qualifying review.',
    zh: '最後一次合格審查後又有新提交或變更目標分支。',
    id: 'Ada commit baru atau perubahan cabang tujuan setelah tinjauan terakhir.',
    ja: '最後の有効なレビュー後に新しいコミットまたはベースブランチ変更がありました。',
    ko: '마지막 유효 리뷰 이후 새 커밋이 푸시되었거나 대상 브랜치가 변경되었습니다.',
    es: 'Se enviaron commits o cambió la rama base después de la última revisión válida.',
  },
  unresolvedThreads: {
    en: 'Merged with unresolved review threads.',
    zh: '合併時仍有未結案的審查討論。',
    id: 'Digabungkan dengan diskusi tinjauan yang belum selesai.',
    ja: '未解決のレビュースレッドを残したままマージされました。',
    ko: '미해결 리뷰 스레드가 있는 상태로 병합되었습니다.',
    es: 'Fusionado con hilos de revisión sin resolver.',
  },
  baseNotAllowed: {
    en: 'Merged into a branch outside policy baseBranches.',
    zh: '合併至不在政策允許清單內的目標分支。',
    id: 'Digabungkan ke cabang di luar daftar baseBranches kebijakan.',
    ja: 'ポリシーの baseBranches 外のブランチにマージされました。',
    ko: '정책의 baseBranches 목록 외의 브랜치로 병합되었습니다.',
    es: 'Fusionado en una rama fuera de policy baseBranches.',
  },
  historyModePolicy: {
    en: 'policy audit',
    zh: '政策審計',
    id: 'audit kebijakan',
    ja: 'ポリシー監査',
    ko: '정책 감사',
    es: 'auditoría de política',
  },
  historyModeBaseline: {
    en: 'baseline audit',
    zh: '基線審計',
    id: 'audit dasar',
    ja: 'ベースライン監査',
    ko: '기준선 감사',
    es: 'auditoría base',
  },
  historySummary: {
    en: 'Summary',
    zh: '摘要',
    id: 'Ringkasan',
    ja: 'サマリー',
    ko: '요약',
    es: 'Resumen',
  },
  historyTotal: {
    en: 'merged',
    zh: '已合併',
    id: 'digabung',
    ja: 'マージ済み',
    ko: '병합됨',
    es: 'fusionados',
  },
  historyClean: {
    en: 'clean',
    zh: '證據完整',
    id: 'bersih',
    ja: '証跡完全',
    ko: '증빙 완전',
    es: 'limpios',
  },
  historyRisky: {
    en: 'gaps',
    zh: '有缺口',
    id: 'celah',
    ja: 'ギャップあり',
    ko: '격차 있음',
    es: 'con brechas',
  },
  historyUnpinned: {
    en: 'unpinned-checks',
    zh: '未釘選App檢查',
    id: 'pemeriksaan-tanpa-pin',
    ja: 'アプリ未固定チェック',
    ko: '앱 미고정 검사',
    es: 'verificaciones-sin-fijar',
  },
  historyEmpty: {
    en: 'No merged pull requests found to audit.',
    zh: '沒有找到可審計的已合併 PR。',
    id: 'Tidak ditemukan PR tergabung untuk diaudit.',
    ja: '監査対象のマージ済み PR が見つかりませんでした。',
    ko: '감사할 병합된 PR을 찾지 못했습니다.',
    es: 'No se encontraron PR fusionados para auditar.',
  },
  historyAllClean: {
    en: 'All audited merged PRs had complete review, thread, and CI evidence.',
    zh: '所有審計的已合併 PR 皆具備完整的審查、討論與 CI 證據。',
    id: 'Semua PR tergabung yang diaudit memiliki bukti tinjauan, diskusi, dan CI yang lengkap.',
    ja: '監査されたすべてのマージ済み PR でレビュー・スレッド・CI の証跡が揃っています。',
    ko: '감사한 모든 병합 PR에 리뷰, 스레드, CI 증빙이 완벽히 갖춰져 있습니다.',
    es: 'Todos los PR fusionados auditados tuvieron evidencia completa de revisión, hilos y CI.',
  },
  historyGapsFound: {
    en: 'Delivery evidence gaps detected in merged PR history.',
    zh: '在已合併的 PR 歷史中偵測到交付證據缺口。',
    id: 'Celah bukti penyerahan terdeteksi dalam riwayat PR yang digabungkan.',
    ja: 'マージ済み PR 履歴にデリバリー証跡のギャップが検出されました。',
    ko: '병합된 PR 이력에서 배포 증빙 격차가 감지되었습니다.',
    es: 'Se detectaron brechas de evidencia de entrega en el historial de PR fusionados.',
  },
  handoffContinue: {
    en: 'Handoff plan ready: relay mode is CONTINUE.',
    zh: '交接計畫已就緒：接力模式為 CONTINUE（自動續跑）。',
    id: 'Rencana serah terima siap: mode relai adalah CONTINUE.',
    ja: 'ハンドオフ計画の準備が完了しました：リレーモードは CONTINUE です。',
    ko: '핸드오프 계획이 준비되었습니다: 릴레이 모드는 CONTINUE입니다.',
    es: 'Plan de relevo listo: el modo de relevo es CONTINUE.',
  },
  handoffIdle: {
    en: 'Handoff plan ready: relay mode is IDLE (fail-closed gate).',
    zh: '交接計畫已就緒：接力模式為 IDLE（安全閘門停駐）。',
    id: 'Rencana serah terima siap: mode relai adalah IDLE (gerbang aman).',
    ja: 'ハンドオフ計画の準備が完了しました：リレーモードは IDLE（フェイルクローズゲート）です。',
    ko: '핸드오프 계획이 준비되었습니다: 릴레이 모드는 IDLE(안전 차단 게이트)입니다.',
    es: 'Plan de relevo listo: el modo de relevo es IDLE (compuerta segura).',
  },
  help: {
    en: 'ReviewLatch — verify review evidence before delivery.\nCommands: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate (and read-only threads) require --config FILE. Options: --json, --format sarif (audit-history), --locale en|zh|id|ja|ko|es, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/threads-mutation: dry run by default; pass --execute to write.',
    zh: 'ReviewLatch — 交付前確認審查證據。\n指令：check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate（與唯讀 threads）需要 --config FILE。選項：--json、--format sarif（audit-history）、--locale en|zh|id|ja|ko|es、--execute、--publish、--release、--expect-head、--limit。\nmerge/review-post/threads 寫入預設只預覽；加上 --execute 才會寫入遠端。',
    id: 'ReviewLatch — periksa bukti tinjauan sebelum penyerahan.\nPerintah: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate (dan threads baca-saja) memerlukan --config FILE. Opsi: --json, --format sarif (audit-history), --locale en|zh|id|ja|ko|es, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/mutasi threads: simulasi secara bawaan; gunakan --execute untuk menulis.',
    ja: 'ReviewLatch — デリバリー前にレビュー証跡を検証します。\nコマンド：check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate（および読み取り専用 threads）には --config FILE が必要です。オプション：--json、--format sarif（audit-history）、--locale en|zh|id|ja|ko|es、--execute、--publish、--release、--expect-head、--limit。\nmerge/review-post/threads 更新：デフォルトはドライランです。書き込むには --execute を指定してください。',
    ko: 'ReviewLatch — 배포 전 리뷰 증빙을 검증합니다.\n명령어: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate(및 읽기 전용 threads)에는 --config FILE이 필요합니다. 옵션: --json, --format sarif(audit-history), --locale en|zh|id|ja|ko|es, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/threads 변경: 기본값은 드라이런이며, 쓰려면 --execute 를 전달하세요.',
    es: 'ReviewLatch — verifique la evidencia de revisión antes de la entrega.\nComandos: check --snapshot FILE | status N --repo OWNER/REPO | threads N --repo OWNER/REPO [--resolve IDs] [--reply-ids IDs] [--reply TEXT|--body-file FILE] | merge N --repo OWNER/REPO [--expect-head SHA] [--release] | gate N --repo OWNER/REPO [--publish] | review-post --input FILE --repo OWNER/REPO | audit-history (--snapshots FILE | --repo OWNER/REPO [--limit N]) [--config FILE] [--format sarif] | handoff-plan (N --repo OWNER/REPO | --snapshot FILE [--comments FILE]) [--config FILE] [--auto-continue] [--disputed N] [--anchor-out FILE] [--prompt-out FILE]\ncheck/status/merge/gate (y threads de solo lectura) requieren --config FILE. Opciones: --json, --format sarif (audit-history), --locale en|zh|id|ja|ko|es, --execute, --publish, --release, --expect-head, --limit.\nmerge/review-post/mutación de threads: simulación por defecto; pase --execute para escribir.',
  },
} satisfies Record<string | ReasonCode | HistoryFindingCode, Text>;
export type MessageKey = keyof typeof messages;
const VALID_LOCALES: ReadonlySet<string> = new Set(SUPPORTED_LOCALES);
export function isSupportedLocale(value: string): value is Locale {
  return VALID_LOCALES.has(value);
}
export function listMessageKeys(): MessageKey[] {
  return Object.keys(messages) as MessageKey[];
}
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
  // 僅匹配標準語系邊界（如 zh_TW.UTF-8、id-ID、ja_JP.UTF-8、ko_KR.UTF-8、es_ES.UTF-8），避免 "zhfake"/"jafake" 誤判。
  const match = /^(zh|id|ja|ko|es)(?:$|[-_.@])/i.exec(normalized);
  return match ? (match[1]!.toLowerCase() as Locale) : 'en';
}
