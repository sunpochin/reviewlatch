#!/usr/bin/env node
/*
檔案用途：唯讀檢查文件指標漂移、相對連結有效性、導覽標頭契約與文件化指令／旗標／Action 輸入一致性；所在層：背景熵減與文件維護腳本。
主要關聯：docs/adversarial-benchmark.md、README.md、README.zh-TW.md、package.json、src/cli.ts、action.yml、.github/workflows/gardening.yml。
*/
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FRONTMATTER_LINES = 60;
const MAX_LINK_DEST_SCAN = 4096;
const MAX_LINK_PAREN_DEPTH = 32;
const MAX_HTML_TAG_SCAN = 8192;
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BUN_RUN_VALUE_FLAGS = new Set([
  '--cwd', '--filter', '-F', '--shell', '--config', '-c', '--env-file',
  '--preload', '-r', '--require', '--import', '--tsconfig-override',
  '--conditions', '--extension-order', '--elide-lines', '--watch-kill-signal',
  '--cpu-prof-name', '--cpu-prof-dir', '--cpu-prof-interval',
  '--heap-prof-name', '--heap-prof-dir', '--heap-prof-interval',
  '--install', '--port', '--max-http-header-size', '--dns-result-order',
  '--main-fields', '--define', '--loader', '-l',
]);

// 跳過版本控制、安裝產物與執行期審計快取，避免掃描非人工維護或未追蹤產物。
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.audit-cache', 'dist', 'coverage']);
const HEADER_CHECK_EXTENSIONS = new Set(['.md', '.ts', '.mjs']);
const LICENSE_BASENAME_RE = /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const COMMONMARK_ESCAPED_PUNCT_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

export const SUPPORTED_LOCALES = Object.freeze(['en', 'zh', 'id', 'ja', 'ko', 'es']);
const VALID_LOCALES = new Set(SUPPORTED_LOCALES);

// 遵守 AGENTS.md 六語 CLI 規範，為說明、摘要、輸入錯誤細節與所有漂移診斷／修復建議提供完整六語文案。
const CLI_TEXT = {
  usage: {
    en: [
      'Usage: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Read-only repository documentation, CLI/script/action reference & metric drift checker.',
      'Exit codes: 0 = clean, 1 = drift findings detected, 2 = invalid CLI arguments or I/O error.',
    ].join('\n'),
    zh: [
      '用法：node scripts/garden-check.mjs [--root <目錄>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '唯讀儲存庫文件、指令／腳本／Action 參數與指標漂移檢查工具。',
      '結束碼：0 = 無漂移，1 = 偵測到漂移項目，2 = 命令列參數無效或讀取錯誤。',
    ].join('\n'),
    id: [
      'Penggunaan: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Pemeriksa baca-saja untuk penyimpangan dokumentasi, perintah/skrip/action & metrik repositori.',
      'Kode keluar: 0 = bersih, 1 = penyimpangan ditemukan, 2 = argumen CLI tidak valid atau galat I/O.',
    ].join('\n'),
    ja: [
      '使い方: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '読み取り専用のリポジトリドキュメント・CLI/スクリプト/Action 参照およびメトリクス乖離チェッカー。',
      '終了コード: 0 = 問題なし, 1 = 乖離を検出, 2 = 無効な CLI 引数または I/O エラー。',
    ].join('\n'),
    ko: [
      '사용법: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '읽기 전용 저장소 문서, CLI/스크립트/Action 참조 및 지표 드리프트 검사기.',
      '종료 코드: 0 = 정상, 1 = 드리프트 발견, 2 = 잘못된 CLI 인자 또는 I/O 오류.',
    ].join('\n'),
    es: [
      'Uso: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Verificador de solo lectura para desviaciones de documentación, CLI/scripts/Action y métricas del repositorio.',
      'Códigos de salida: 0 = limpio, 1 = desviaciones detectadas, 2 = argumentos CLI inválidos o error de E/S.',
    ].join('\n'),
  },
  passed: {
    en: (c, b) => `Garden check passed: 0 drift findings (${c.filesScanned} files, ${c.markdownFiles} markdown docs, ${c.linksChecked} relative links, ${c.headerFilesChecked} headers${b}).\n`,
    zh: (c, b) => `文件熵減檢查通過：0 筆漂移（掃描 ${c.filesScanned} 個檔案、${c.markdownFiles} 份 Markdown、${c.linksChecked} 個相對連結、${c.headerFilesChecked} 個導覽標頭${b}）。\n`,
    id: (c, b) => `Pemeriksaan garden lulus: 0 temuan penyimpangan (${c.filesScanned} berkas, ${c.markdownFiles} dokumen markdown, ${c.linksChecked} tautan relatif, ${c.headerFilesChecked} tajuk${b}).\n`,
    ja: (c, b) => `ガーデンチェック合格: 乖離 0 件（${c.filesScanned} ファイル、Markdown ${c.markdownFiles} 件、相対リンク ${c.linksChecked} 件、ヘッダー ${c.headerFilesChecked} 件${b}）。\n`,
    ko: (c, b) => `가든 검사 통과: 드리프트 0건(파일 ${c.filesScanned}개, 마크다운 ${c.markdownFiles}개, 상대 링크 ${c.linksChecked}개, 헤더 ${c.headerFilesChecked}개${b}).\n`,
    es: (c, b) => `Verificación garden aprobada: 0 desviaciones (${c.filesScanned} archivos, ${c.markdownFiles} documentos markdown, ${c.linksChecked} enlaces relativos, ${c.headerFilesChecked} encabezados${b}).\n`,
  },
  benchmarkNote: {
    en: (n) => `, adversarial benchmark=${n}/${n}`,
    zh: (n) => `、紅藍對抗基準=${n}/${n}`,
    id: (n) => `, tolok ukur adversarial=${n}/${n}`,
    ja: (n) => `、敵対的ベンチマーク=${n}/${n}`,
    ko: (n) => `, 적대적 벤치마크=${n}/${n}`,
    es: (n) => `, prueba adversarial=${n}/${n}`,
  },
  failedHeader: {
    en: (n) => `Garden check failed: ${n} drift finding(s) detected.`,
    zh: (n) => `文件熵減檢查未通過：偵測到 ${n} 筆漂移項目。`,
    id: (n) => `Pemeriksaan garden gagal: ${n} temuan penyimpangan terdeteksi.`,
    ja: (n) => `ガーデンチェック失敗: ${n} 件の乖離が検出されました。`,
    ko: (n) => `가든 검사 실패: ${n}건의 드리프트가 감지되었습니다.`,
    es: (n) => `Verificación garden fallida: se detectaron ${n} desviaciones.`,
  },
  remediationLabel: {
    en: 'Remediation',
    zh: '修復建議',
    id: 'Remediasi',
    ja: '対処方法',
    ko: '조치 방법',
    es: 'Remediación',
  },
  inputErrorPrefix: {
    en: 'Invalid input',
    zh: '輸入參數或路徑錯誤',
    id: 'Masukan tidak valid',
    ja: '入力エラー',
    ko: '잘못된 입력',
    es: 'Entrada inválida',
  },
};

const INPUT_ERROR_CATALOG = {
  duplicateFlag: {
    en: (p) => `Duplicate flag: ${p.flag}`,
    zh: (p) => `重複指定旗標：${p.flag}`,
    id: (p) => `Bendera duplikat: ${p.flag}`,
    ja: (p) => `重複したフラグ: ${p.flag}`,
    ko: (p) => `중복된 플래그: ${p.flag}`,
    es: (p) => `Indicador duplicado: ${p.flag}`,
  },
  invalidRootValue: {
    en: () => 'Missing or invalid directory value for --root',
    zh: () => '--root 缺少目錄路徑或值無效',
    id: () => 'Nilai direktori hilang atau tidak valid untuk --root',
    ja: () => '--root のディレクトリ値が不足しているか無効です',
    ko: () => '--root 에 대한 디렉터리 값이 없거나 잘못되었습니다',
    es: () => 'Valor de directorio faltante o no válido para --root',
  },
  unsupportedLocale: {
    en: (p) => `Unsupported --locale "${p.val}" (expected en|zh|id|ja|ko|es)`,
    zh: (p) => `不支援的 --locale "${p.val}"（預期為 en|zh|id|ja|ko|es）`,
    id: (p) => `--locale "${p.val}" tidak didukung (diharapkan en|zh|id|ja|ko|es)`,
    ja: (p) => `サポートされていない --locale "${p.val}"（en|zh|id|ja|ko|es を指定してください）`,
    ko: (p) => `지원되지 않는 --locale "${p.val}" (허용값: en|zh|id|ja|ko|es)`,
    es: (p) => `--locale "${p.val}" no admitido (se esperaba en|zh|id|ja|ko|es)`,
  },
  unknownArgument: {
    en: (p) => `Unknown argument: ${p.arg}`,
    zh: (p) => `未知的命令列參數：${p.arg}`,
    id: (p) => `Argumen tidak dikenal: ${p.arg}`,
    ja: (p) => `不明な引数: ${p.arg}`,
    ko: (p) => `알 수 없는 인자: ${p.arg}`,
    es: (p) => `Argumento desconocido: ${p.arg}`,
  },
  refusingReadSymlink: {
    en: (p) => `Refusing to read symbolic link: ${p.path}`,
    zh: (p) => `拒絕讀取符號連結：${p.path}`,
    id: (p) => `Menolak membaca tautan simbolik: ${p.path}`,
    ja: (p) => `シンボリックリンクの読み取りを拒否しました: ${p.path}`,
    ko: (p) => `심볼릭 링크 읽기를 거부했습니다: ${p.path}`,
    es: (p) => `Se rechaza leer el enlace simbólico: ${p.path}`,
  },
  expectedRegularFile: {
    en: (p) => `Expected regular file: ${p.path}`,
    zh: (p) => `預期為一般檔案：${p.path}`,
    id: (p) => `Mengharapkan berkas biasa: ${p.path}`,
    ja: (p) => `通常ファイルが必要です: ${p.path}`,
    ko: (p) => `일반 파일이어야 합니다: ${p.path}`,
    es: (p) => `Se esperaba un archivo regular: ${p.path}`,
  },
  fileExceedsLimit: {
    en: (p) => `File exceeds ${p.limit} bytes limit: ${p.path}`,
    zh: (p) => `檔案超過 ${p.limit} 位元組上限：${p.path}`,
    id: (p) => `Berkas melebihi batas ${p.limit} bita: ${p.path}`,
    ja: (p) => `ファイルが上限 ${p.limit} バイトを超えています: ${p.path}`,
    ko: (p) => `파일이 ${p.limit}바이트 제한을 초과했습니다: ${p.path}`,
    es: (p) => `El archivo supera el límite de ${p.limit} bytes: ${p.path}`,
  },
  cannotAccessRoot: {
    en: (p) => `Cannot access --root "${p.root}": ${p.detail}`,
    zh: (p) => `無法存取 --root "${p.root}"：${p.detail}`,
    id: (p) => `Tidak dapat mengakses --root "${p.root}": ${p.detail}`,
    ja: (p) => `--root "${p.root}" にアクセスできません: ${p.detail}`,
    ko: (p) => `--root "${p.root}" 에 접근할 수 없습니다: ${p.detail}`,
    es: (p) => `No se puede acceder a --root "${p.root}": ${p.detail}`,
  },
  refusingSymlinkRoot: {
    en: (p) => `Refusing symbolic link --root: "${p.root}"`,
    zh: (p) => `拒絕符號連結作為 --root："${p.root}"`,
    id: (p) => `Menolak tautan simbolik --root: "${p.root}"`,
    ja: (p) => `シンボリックリンクの --root は拒否されました: "${p.root}"`,
    ko: (p) => `심볼릭 링크 --root 는 거부됩니다: "${p.root}"`,
    es: (p) => `Se rechaza el enlace simbólico en --root: "${p.root}"`,
  },
  rootNotDirectory: {
    en: (p) => `--root is not a directory: "${p.root}"`,
    zh: (p) => `--root 不是目錄："${p.root}"`,
    id: (p) => `--root bukan direktori: "${p.root}"`,
    ja: (p) => `--root はディレクトリではありません: "${p.root}"`,
    ko: (p) => `--root 가 디렉터리가 아닙니다: "${p.root}"`,
    es: (p) => `--root no es un directorio: "${p.root}"`,
  },
  ioFailure: {
    en: (p) => `Filesystem read error: ${p.detail}`,
    zh: (p) => `檔案系統讀取失敗：${p.detail}`,
    id: (p) => `Galat pembacaan sistem berkas: ${p.detail}`,
    ja: (p) => `ファイルシステム読み取りエラー: ${p.detail}`,
    ko: (p) => `파일 시스템 읽기 오류: ${p.detail}`,
    es: (p) => `Error de lectura del sistema de archivos: ${p.detail}`,
  },
};

const FINDING_CATALOG = {
  emptyLinkDest: {
    message: {
      en: () => 'Empty Markdown link destination.',
      zh: () => 'Markdown 連結目標為空。',
      id: () => 'Tujuan tautan Markdown kosong.',
      ja: () => 'Markdown リンク先が空です。',
      ko: () => 'Markdown 링크 대상이 비어 있습니다.',
      es: () => 'El destino del enlace Markdown está vacío.',
    },
    remediation: {
      en: (p) => `Provide a valid relative file path or external URL at ${p.path}:${p.line}.`,
      zh: (p) => `請於 ${p.path}:${p.line} 填寫有效的相對檔案路徑或外部網址。`,
      id: (p) => `Berikan jalur berkas relatif atau URL eksternal yang valid di ${p.path}:${p.line}.`,
      ja: (p) => `${p.path}:${p.line} に有効な相対ファイルパスまたは外部 URL を指定してください。`,
      ko: (p) => `${p.path}:${p.line} 에 유효한 상대 파일 경로 또는 외부 URL을 지정하세요.`,
      es: (p) => `Proporcione una ruta relativa válida o una URL externa en ${p.path}:${p.line}.`,
    },
  },
  fileUriLink: {
    message: {
      en: (p) => `Machine-local file:// URI "${p.target}" is not portable in repository docs.`,
      zh: (p) => `本機專屬的 file:// 網址 "${p.target}" 無法跨環境攜帶。`,
      id: (p) => `URI file:// lokal mesin "${p.target}" tidak portabel dalam dokumen repositori.`,
      ja: (p) => `ローカル専用の file:// URI "${p.target}" はリポジトリ文書で移植性がありません。`,
      ko: (p) => `로컬 전용 file:// URI "${p.target}" 는 저장소 문서에서 이식할 수 없습니다.`,
      es: (p) => `El URI local file:// "${p.target}" no es portable en la documentación del repositorio.`,
    },
    remediation: {
      en: (p) => `Replace "${p.target}" at ${p.path}:${p.line} with a repository-relative path.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 改寫為儲存庫內的相對路徑。`,
      id: (p) => `Ganti "${p.target}" di ${p.path}:${p.line} dengan jalur relatif repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリ内の相対パスに置き換えてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 상대 경로로 변경하세요.`,
      es: (p) => `Reemplace "${p.target}" en ${p.path}:${p.line} con una ruta relativa al repositorio.`,
    },
  },
  rawNulInLink: {
    message: {
      en: () => 'Link destination contains forbidden NUL byte.',
      zh: () => '連結目標包含禁止使用的 NUL 位元組。',
      id: () => 'Tujuan tautan mengandung bita NUL terlarang.',
      ja: () => 'リンク先に禁止された NUL バイトが含まれています。',
      ko: () => '링크 대상에 금지된 NUL 바이트가 포함되어 있습니다.',
      es: () => 'El destino del enlace contiene un byte NUL prohibido.',
    },
    remediation: {
      en: (p) => `Remove control bytes and point ${p.path}:${p.line} to a tracked path inside the repository.`,
      zh: (p) => `請移除控制位元組，並將 ${p.path}:${p.line} 指向儲存庫內受追蹤的路徑。`,
      id: (p) => `Hapus bita kontrol dan arahkan ${p.path}:${p.line} ke jalur terlacak di dalam repositori.`,
      ja: (p) => `制御バイトを削除し、${p.path}:${p.line} をリポジトリ内の追跡対象パスに向けてください。`,
      ko: (p) => `제어 바이트를 제거하고 ${p.path}:${p.line} 를 저장소 내 추적 경로로 지정하세요.`,
      es: (p) => `Elimine los bytes de control y apunte ${p.path}:${p.line} a una ruta rastreada dentro del repositorio.`,
    },
  },
  malformedPercentLink: {
    message: {
      en: (p) => `Malformed percent-encoding in relative link "${p.target}".`,
      zh: (p) => `相對連結 "${p.target}" 含有格式錯誤的百分比編碼。`,
      id: (p) => `Pengodean persen rusak pada tautan relatif "${p.target}".`,
      ja: (p) => `相対リンク "${p.target}" のパーセントエンコーディングが不正です。`,
      ko: (p) => `상대 링크 "${p.target}" 의 퍼센트 인코딩이 잘못되었습니다.`,
      es: (p) => `Codificación porcentual mal formada en el enlace relativo "${p.target}".`,
    },
    remediation: {
      en: (p) => `Fix URI encoding in "${p.target}" at ${p.path}:${p.line}.`,
      zh: (p) => `請修正 ${p.path}:${p.line} 中 "${p.target}" 的 URI 編碼。`,
      id: (p) => `Perbaiki pengodean URI pada "${p.target}" di ${p.path}:${p.line}.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" の URI エンコーディングを修正してください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" URI 인코딩을 수정하세요.`,
      es: (p) => `Corrija la codificación URI en "${p.target}" en ${p.path}:${p.line}.`,
    },
  },
  decodedNulInLink: {
    message: {
      en: () => 'Decoded link destination contains forbidden NUL byte.',
      zh: () => '解碼後的連結目標包含禁止使用的 NUL 位元組。',
      id: () => 'Tujuan tautan yang didekode mengandung bita NUL terlarang.',
      ja: () => 'デコード後のリンク先に禁止された NUL バイトが含まれています。',
      ko: () => '디코딩된 링크 대상에 금지된 NUL 바이트가 포함되어 있습니다.',
      es: () => 'El destino del enlace decodificado contiene un byte NUL prohibido.',
    },
    remediation: {
      en: (p) => `Remove encoded NUL bytes and point ${p.path}:${p.line} to a tracked path inside the repository.`,
      zh: (p) => `請移除編碼後的 NUL 位元組，並將 ${p.path}:${p.line} 指向儲存庫內受追蹤的路徑。`,
      id: (p) => `Hapus bita NUL terkode dan arahkan ${p.path}:${p.line} ke jalur terlacak di dalam repositori.`,
      ja: (p) => `エンコードされた NUL バイトを削除し、${p.path}:${p.line} を追跡対象パスに向けてください。`,
      ko: (p) => `인코딩된 NUL 바이트를 제거하고 ${p.path}:${p.line} 를 저장소 내 추적 경로로 지정하세요.`,
      es: (p) => `Elimine los bytes NUL codificados y apunte ${p.path}:${p.line} a una ruta rastreada del repositorio.`,
    },
  },
  absoluteLinkPath: {
    message: {
      en: (p) => `Absolute link path "${p.target}" is disallowed; documentation links must be relative and stay within --root.`,
      zh: (p) => `不允許絕對路徑連結 "${p.target}"；文件連結必須為相對路徑且位於 --root 內。`,
      id: (p) => `Jalur tautan absolut "${p.target}" tidak diizinkan; tautan dokumentasi harus relatif dan tetap di dalam --root.`,
      ja: (p) => `絶対パスリンク "${p.target}" は許可されていません。ドキュメントリンクは --root 内の相対パスにしてください。`,
      ko: (p) => `절대 경로 링크 "${p.target}" 는 허용되지 않습니다. 문서 링크는 --root 내부의 상대 경로여야 합니다.`,
      es: (p) => `La ruta absoluta "${p.target}" no está permitida; los enlaces deben ser relativos y permanecer dentro de --root.`,
    },
    remediation: {
      en: (p) => `Rewrite "${p.target}" at ${p.path}:${p.line} as a relative path inside the repository root.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 改寫為儲存庫根目錄內的相對路徑。`,
      id: (p) => `Tulis ulang "${p.target}" di ${p.path}:${p.line} sebagai jalur relatif di dalam akar repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリルート内の相対パスに書き換えてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 루트 내 상대 경로로 수정하세요.`,
      es: (p) => `Reescriba "${p.target}" en ${p.path}:${p.line} como una ruta relativa dentro de la raíz del repositorio.`,
    },
  },
  linkEscapesRoot: {
    message: {
      en: (p) => `Relative link "${p.target}" escapes repository root.`,
      zh: (p) => `相對連結 "${p.target}" 超出儲存庫根目錄範圍。`,
      id: (p) => `Tautan relatif "${p.target}" keluar dari akar repositori.`,
      ja: (p) => `相対リンク "${p.target}" がリポジトリルート外を参照しています。`,
      ko: (p) => `상대 링크 "${p.target}" 가 저장소 루트를 벗어납니다.`,
      es: (p) => `El enlace relativo "${p.target}" escapa de la raíz del repositorio.`,
    },
    remediation: {
      en: (p) => `Restrict "${p.target}" at ${p.path}:${p.line} to a target inside the repository root.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 限制在儲存庫根目錄內的目標。`,
      id: (p) => `Batasi "${p.target}" di ${p.path}:${p.line} ke target di dalam akar repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリルート内の対象に限定してください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 루트 내부 대상으로 제한하세요.`,
      es: (p) => `Restrinja "${p.target}" en ${p.path}:${p.line} a un destino dentro de la raíz del repositorio.`,
    },
  },
  missingLinkTarget: {
    message: {
      en: (p) => `Relative link target "${p.target}" does not exist.`,
      zh: (p) => `相對連結目標 "${p.target}" 不存在。`,
      id: (p) => `Target tautan relatif "${p.target}" tidak ada.`,
      ja: (p) => `相対リンク先 "${p.target}" が存在しません。`,
      ko: (p) => `상대 링크 대상 "${p.target}" 이(가) 존재하지 않습니다.`,
      es: (p) => `El destino del enlace relativo "${p.target}" no existe.`,
    },
    remediation: {
      en: (p) => `Update "${p.target}" at ${p.path}:${p.line} to an existing tracked file or restore the missing target.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 更新為現有受追蹤檔案，或補回遺失的目標。`,
      id: (p) => `Perbarui "${p.target}" di ${p.path}:${p.line} ke berkas terlacak yang ada atau pulihkan target yang hilang.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" を既存の追跡ファイルに更新するか、欠落した対象を復元してください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 존재하는 추적 파일로 업데이트하거나 누락된 대상을 복원하세요.`,
      es: (p) => `Actualice "${p.target}" en ${p.path}:${p.line} a un archivo rastreado existente o restaure el destino faltante.`,
    },
  },
  symlinkEscapesRoot: {
    message: {
      en: (p) => `Relative link "${p.target}" traverses a symbolic link escaping repository root.`,
      zh: (p) => `相對連結 "${p.target}" 經過符號連結逃逸出儲存庫根目錄。`,
      id: (p) => `Tautan relatif "${p.target}" melewati tautan simbolik yang keluar dari akar repositori.`,
      ja: (p) => `相対リンク "${p.target}" がシンボリックリンクを経由してリポジトリルート外を参照しています。`,
      ko: (p) => `상대 링크 "${p.target}" 가 심볼릭 링크를 통해 저장소 루트 외부로 벗어납니다.`,
      es: (p) => `El enlace relativo "${p.target}" atraviesa un enlace simbólico fuera de la raíz del repositorio.`,
    },
    remediation: {
      en: (p) => `Point "${p.target}" at ${p.path}:${p.line} directly to a regular tracked file inside the repository.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 直接指向儲存庫內的一般受追蹤檔案。`,
      id: (p) => `Arahkan "${p.target}" di ${p.path}:${p.line} langsung ke berkas biasa terlacak di dalam repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリ内の通常の追跡ファイルに直接向けてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 내부의 일반 추적 파일로 직접 연결하세요.`,
      es: (p) => `Apunte "${p.target}" en ${p.path}:${p.line} directamente a un archivo regular rastreado del repositorio.`,
    },
  },
  symlinkLinkBlocked: {
    message: {
      en: (p) => `Relative link "${p.target}" points to a symbolic link, which fail-closed garden checks do not follow.`,
      zh: (p) => `相對連結 "${p.target}" 指向符號連結；預設關閉（fail-closed）檢查不跟隨符號連結。`,
      id: (p) => `Tautan relatif "${p.target}" mengarah ke tautan simbolik yang tidak diikuti oleh pemeriksaan fail-closed.`,
      ja: (p) => `相対リンク "${p.target}" はシンボリックリンクを指しており、fail-closed 検査では追跡されません。`,
      ko: (p) => `상대 링크 "${p.target}" 가 심볼릭 링크를 가리키며 fail-closed 검사는 이를 따라가지 않습니다.`,
      es: (p) => `El enlace relativo "${p.target}" apunta a un enlace simbólico, que la verificación fail-closed no sigue.`,
    },
    remediation: {
      en: (p) => `Point "${p.target}" at ${p.path}:${p.line} directly to a regular tracked file inside the repository.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 直接指向儲存庫內的一般受追蹤檔案。`,
      id: (p) => `Arahkan "${p.target}" di ${p.path}:${p.line} langsung ke berkas biasa terlacak di dalam repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリ内の通常の追跡ファイルに直接向けてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 내부의 일반 추적 파일로 직접 연결하세요.`,
      es: (p) => `Apunte "${p.target}" en ${p.path}:${p.line} directamente a un archivo regular rastreado del repositorio.`,
    },
  },
  resolvedEscapesRoot: {
    message: {
      en: (p) => `Resolved link "${p.target}" escapes canonical repository root.`,
      zh: (p) => `解析後的連結 "${p.target}" 超出正規化儲存庫根目錄。`,
      id: (p) => `Tautan terurai "${p.target}" keluar dari akar repositori kanonik.`,
      ja: (p) => `解決後のリンク "${p.target}" が正規のリポジトリルート外に出ています。`,
      ko: (p) => `해석된 링크 "${p.target}" 가 정규 저장소 루트를 벗어납니다.`,
      es: (p) => `El enlace resuelto "${p.target}" escapa de la raíz canónica del repositorio.`,
    },
    remediation: {
      en: (p) => `Point "${p.target}" at ${p.path}:${p.line} to a tracked path inside the repository.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.target}" 指向儲存庫內受追蹤的路徑。`,
      id: (p) => `Arahkan "${p.target}" di ${p.path}:${p.line} ke jalur terlacak di dalam repositori.`,
      ja: (p) => `${p.path}:${p.line} の "${p.target}" をリポジトリ内の追跡パスに向けてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.target}" 를 저장소 내 추적 경로로 지정하세요.`,
      es: (p) => `Apunte "${p.target}" en ${p.path}:${p.line} a una ruta rastreada dentro del repositorio.`,
    },
  },
  missingNavHeader: {
    message: {
      en: (p) => `Human-maintained ${p.ext} file is missing the repository navigation header ("檔案用途：") in its opening lines.`,
      zh: (p) => `人工維護的 ${p.ext} 檔案開頭缺少儲存庫導覽標頭（「檔案用途：」）。`,
      id: (p) => `Berkas ${p.ext} yang dikelola manusia tidak memiliki tajuk navigasi repositori ("檔案用途：") di baris pembukanya.`,
      ja: (p) => `人間が保守する ${p.ext} ファイルの先頭にリポジトリナビゲーションヘッダー（"檔案用途："）がありません。`,
      ko: (p) => `사람이 관리하는 ${p.ext} 파일의 첫 부분에 저장소 탐색 헤더("檔案用途：")가 없습니다.`,
      es: (p) => `Al archivo ${p.ext} mantenido manualmente le falta el encabezado de navegación ("檔案用途：") en sus primeras líneas.`,
    },
    remediation: {
      en: (p) => `Add a concise Traditional Chinese navigation header (${p.exampleHeader}) at the top of ${p.path}.`,
      zh: (p) => `請於 ${p.path} 頂部補上簡潔的繁體中文導覽標頭（${p.exampleHeader}）。`,
      id: (p) => `Tambahkan tajuk navigasi Bahasa Mandarin Tradisional singkat (${p.exampleHeader}) di bagian atas ${p.path}.`,
      ja: (p) => `${p.path} の先頭に簡潔な繁体字中国語のナビゲーションヘッダー（${p.exampleHeader}）を追加してください。`,
      ko: (p) => `${p.path} 상단에 간결한 번체 중국어 탐색 헤더(${p.exampleHeader})를 추가하세요.`,
      es: (p) => `Agregue un encabezado de navegación conciso en chino tradicional (${p.exampleHeader}) al inicio de ${p.path}.`,
    },
  },
  missingBenchWaveResult: {
    message: {
      en: () => 'Cannot parse authoritative "Result: **N/N**" adversarial benchmark total from docs/adversarial-benchmark.md.',
      zh: () => '無法從 docs/adversarial-benchmark.md 解析權威的「Result: **N/N**」對抗基準題數。',
      id: () => 'Tidak dapat mengurai total tolok ukur adversarial otoritatif "Result: **N/N**" dari docs/adversarial-benchmark.md.',
      ja: () => 'docs/adversarial-benchmark.md から権威ある "Result: **N/N**" の対抗ベンチマーク総数を解析できません。',
      ko: () => 'docs/adversarial-benchmark.md 에서 권위 있는 "Result: **N/N**" 적대적 벤치마크 총계를 파싱할 수 없습니다.',
      es: () => 'No se puede analizar el total autoritativo "Result: **N/N**" del benchmark adversarial en docs/adversarial-benchmark.md.',
    },
    remediation: {
      en: () => 'Ensure docs/adversarial-benchmark.md records the latest wave result as "Result: **N/N** benchmark cases pass".',
      zh: () => '請確保 docs/adversarial-benchmark.md 以「Result: **N/N** benchmark cases pass」格式記錄最新一輪結果。',
      id: () => 'Pastikan docs/adversarial-benchmark.md mencatat hasil gelombang terbaru sebagai "Result: **N/N** benchmark cases pass".',
      ja: () => 'docs/adversarial-benchmark.md に最新ウェーブの結果を "Result: **N/N** benchmark cases pass" として記載してください。',
      ko: () => 'docs/adversarial-benchmark.md 에 최신 웨이브 결과를 "Result: **N/N** benchmark cases pass" 형식으로 기록하세요.',
      es: () => 'Asegúrese de que docs/adversarial-benchmark.md registre el resultado más reciente como "Result: **N/N** benchmark cases pass".',
    },
  },
  incompleteLatestWave: {
    message: {
      en: (p) => `Latest adversarial benchmark wave reports ${p.passed}/${p.total} (not a 100% pass).`,
      zh: (p) => `最新一輪對抗基準回報 ${p.passed}/${p.total}（未達 100% 全數通過）。`,
      id: (p) => `Gelombang tolok ukur adversarial terbaru melaporkan ${p.passed}/${p.total} (bukan kelulusan 100%).`,
      ja: (p) => `最新の対抗ベンチマークウェーブが ${p.passed}/${p.total}（100% 合格未満）を報告しています。`,
      ko: (p) => `최신 적대적 벤치마크 웨이브가 ${p.passed}/${p.total}(100% 통과 아님)를 보고합니다.`,
      es: (p) => `La última tanda del benchmark adversarial informa ${p.passed}/${p.total} (no es 100% aprobado).`,
    },
    remediation: {
      en: (p) => `Fix failing adversarial benchmark regressions so ${p.path}:${p.line} reaches ${p.total}/${p.total} before claiming full pass in READMEs.`,
      zh: (p) => `請先修復失敗的對抗基準回歸案例，使 ${p.path}:${p.line} 達到 ${p.total}/${p.total}，再於 README 宣稱全數通過。`,
      id: (p) => `Perbaiki regresi tolok ukur adversarial yang gagal agar ${p.path}:${p.line} mencapai ${p.total}/${p.total} sebelum mengklaim lulus penuh di README.`,
      ja: (p) => `README で全件合格を記載する前に、失敗している回帰ケースを修正して ${p.path}:${p.line} を ${p.total}/${p.total} にしてください。`,
      ko: (p) => `README에서 전체 통과를 명시하기 전에 실패한 회귀 케이스를 수정하여 ${p.path}:${p.line} 이 ${p.total}/${p.total} 에 도달하도록 하세요.`,
      es: (p) => `Corrija las regresiones fallidas del benchmark para que ${p.path}:${p.line} alcance ${p.total}/${p.total} antes de declarar aprobación total.`,
    },
  },
  verificationCiteDrift: {
    message: {
      en: (p) => `Verification summary cites ${p.count} adversarial benchmark cases, contradicting latest Wave total ${p.latestTotal} (line ${p.waveLine}).`,
      zh: (p) => `驗證摘要引用 ${p.count} 題對抗基準案例，與最新一輪總數 ${p.latestTotal}（第 ${p.waveLine} 行）不一致。`,
      id: (p) => `Ringkasan verifikasi menyebut ${p.count} kasus tolok ukur adversarial, bertentangan dengan total gelombang terbaru ${p.latestTotal} (baris ${p.waveLine}).`,
      ja: (p) => `検証要約が ${p.count} 件のベンチマークケースを引用しており、最新ウェーブ総数 ${p.latestTotal}（${p.waveLine} 行目）と矛盾しています。`,
      ko: (p) => `검증 요약이 ${p.count}개 케이스를 인용하여 최신 웨이브 총계 ${p.latestTotal}(${p.waveLine}행)와 모순됩니다.`,
      es: (p) => `El resumen de verificación cita ${p.count} casos, contradiciendo el total más reciente ${p.latestTotal} (línea ${p.waveLine}).`,
    },
    remediation: {
      en: (p) => `Align ${p.path}:${p.line} with the authoritative benchmark total (${p.latestTotal}).`,
      zh: (p) => `請將 ${p.path}:${p.line} 與權威對抗基準總數（${p.latestTotal}）對齊。`,
      id: (p) => `Selaraskan ${p.path}:${p.line} dengan total tolok ukur otoritatif (${p.latestTotal}).`,
      ja: (p) => `${p.path}:${p.line} を権威あるベンチマーク総数（${p.latestTotal}）に合わせてください。`,
      ko: (p) => `${p.path}:${p.line} 를 권위 있는 벤치마크 총계(${p.latestTotal})와 일치시키세요.`,
      es: (p) => `Alinee ${p.path}:${p.line} con el total autoritativo del benchmark (${p.latestTotal}).`,
    },
  },
  missingBenchTestFile: {
    message: {
      en: () => 'docs/adversarial-benchmark.md cites tests/unit/adversarial-benchmark.test.ts, but that test file is missing.',
      zh: () => 'docs/adversarial-benchmark.md 引用了 tests/unit/adversarial-benchmark.test.ts，但該測試檔不存在。',
      id: () => 'docs/adversarial-benchmark.md menyebut tests/unit/adversarial-benchmark.test.ts, tetapi berkas uji tersebut hilang.',
      ja: () => 'docs/adversarial-benchmark.md が tests/unit/adversarial-benchmark.test.ts を参照していますが、そのテストファイルが見つかりません。',
      ko: () => 'docs/adversarial-benchmark.md 가 tests/unit/adversarial-benchmark.test.ts 를 인용하지만 해당 테스트 파일이 없습니다.',
      es: () => 'docs/adversarial-benchmark.md cita tests/unit/adversarial-benchmark.test.ts, pero falta ese archivo de prueba.',
    },
    remediation: {
      en: () => 'Restore tests/unit/adversarial-benchmark.test.ts or update the verification path in docs/adversarial-benchmark.md.',
      zh: () => '請還原 tests/unit/adversarial-benchmark.test.ts 或更新 docs/adversarial-benchmark.md 中的驗證路徑。',
      id: () => 'Pulihkan tests/unit/adversarial-benchmark.test.ts atau perbarui jalur verifikasi di docs/adversarial-benchmark.md.',
      ja: () => 'tests/unit/adversarial-benchmark.test.ts を復元するか、docs/adversarial-benchmark.md の検証パスを更新してください。',
      ko: () => 'tests/unit/adversarial-benchmark.test.ts 를 복원하거나 docs/adversarial-benchmark.md 의 검증 경로를 업데이트하세요.',
      es: () => 'Restaure tests/unit/adversarial-benchmark.test.ts o actualice la ruta de verificación en docs/adversarial-benchmark.md.',
    },
  },
  emptyBenchTestSuite: {
    message: {
      en: (p) => `Benchmark suite ${p.path} contains 0 executable test() definitions while docs/adversarial-benchmark.md claims ${p.latestTotal} cases.`,
      zh: (p) => `基準測試套件 ${p.path} 包含 0 個可執行的 test() 定義，但 docs/adversarial-benchmark.md 宣稱有 ${p.latestTotal} 題。`,
      id: (p) => `Rangkaian tolok ukur ${p.path} berisi 0 definisi test() yang dapat dijalankan sedangkan docs/adversarial-benchmark.md mengklaim ${p.latestTotal} kasus.`,
      ja: (p) => `ベンチマークスイート ${p.path} に実行可能な test() 定義が 0 件ですが、docs/adversarial-benchmark.md は ${p.latestTotal} 件と記載しています。`,
      ko: (p) => `벤치마크 스위트 ${p.path} 에 실행 가능한 test() 정의가 0개이지만 docs/adversarial-benchmark.md 는 ${p.latestTotal}개 케이스를 명시합니다.`,
      es: (p) => `La suite ${p.path} contiene 0 definiciones test() ejecutables mientras docs/adversarial-benchmark.md declara ${p.latestTotal} casos.`,
    },
    remediation: {
      en: (p) => `Restore executable benchmark test cases in ${p.path} or update docs/adversarial-benchmark.md.`,
      zh: (p) => `請於 ${p.path} 還原可執行的基準測試案例，或更新 docs/adversarial-benchmark.md。`,
      id: (p) => `Pulihkan kasus uji tolok ukur yang dapat dijalankan di ${p.path} atau perbarui docs/adversarial-benchmark.md.`,
      ja: (p) => `${p.path} に実行可能なベンチマークテストを復元するか、docs/adversarial-benchmark.md を更新してください。`,
      ko: (p) => `${p.path} 에 실행 가능한 벤치마크 테스트 케이스를 복원하거나 docs/adversarial-benchmark.md 를 업데이트하세요.`,
      es: (p) => `Restaure los casos de prueba ejecutables en ${p.path} o actualice docs/adversarial-benchmark.md.`,
    },
  },
  unbackedBadge: {
    message: {
      en: (p) => `Adversarial benchmark badge (${p.left}/${p.right}) has no backing docs/adversarial-benchmark.md authoritative report.`,
      zh: (p) => `對抗基準徽章（${p.left}/${p.right}）缺少對應的 docs/adversarial-benchmark.md 權威報告支撐。`,
      id: (p) => `Lencana tolok ukur adversarial (${p.left}/${p.right}) tidak memiliki laporan otoritatif docs/adversarial-benchmark.md.`,
      ja: (p) => `対抗ベンチマークバッジ（${p.left}/${p.right}）に対応する docs/adversarial-benchmark.md の根拠レポートがありません。`,
      ko: (p) => `적대적 벤치마크 배지(${p.left}/${p.right})를 뒷받침하는 docs/adversarial-benchmark.md 보고서가 없습니다.`,
      es: (p) => `La insignia del benchmark adversarial (${p.left}/${p.right}) no tiene informe de respaldo en docs/adversarial-benchmark.md.`,
    },
    remediation: {
      en: (p) => `Restore docs/adversarial-benchmark.md or remove the unbacked benchmark badge at ${p.path}:${p.line}.`,
      zh: (p) => `請還原 docs/adversarial-benchmark.md 或移除 ${p.path}:${p.line} 無報告支撐的基準徽章。`,
      id: (p) => `Pulihkan docs/adversarial-benchmark.md atau hapus lencana tanpa rujukan di ${p.path}:${p.line}.`,
      ja: (p) => `docs/adversarial-benchmark.md を復元するか、${p.path}:${p.line} の根拠のないバッジを削除してください。`,
      ko: (p) => `docs/adversarial-benchmark.md 를 복원하거나 ${p.path}:${p.line} 의 근거 없는 배지를 제거하세요.`,
      es: (p) => `Restaure docs/adversarial-benchmark.md o elimine la insignia sin respaldo en ${p.path}:${p.line}.`,
    },
  },
  badgeDrift: {
    message: {
      en: (p) => `Adversarial badge reports ${p.left}/${p.right}, drifting from docs/adversarial-benchmark.md (${p.total}/${p.total}).`,
      zh: (p) => `對抗基準徽章顯示 ${p.left}/${p.right}，與 docs/adversarial-benchmark.md（${p.total}/${p.total}）不一致。`,
      id: (p) => `Lencana adversarial melaporkan ${p.left}/${p.right}, menyimpang dari docs/adversarial-benchmark.md (${p.total}/${p.total}).`,
      ja: (p) => `対抗ベンチマークバッジが ${p.left}/${p.right} となっており、docs/adversarial-benchmark.md（${p.total}/${p.total}）から乖離しています。`,
      ko: (p) => `적대적 배지가 ${p.left}/${p.right} 로 표시되어 docs/adversarial-benchmark.md (${p.total}/${p.total})와 불일치합니다.`,
      es: (p) => `La insignia adversarial indica ${p.left}/${p.right}, desviándose de docs/adversarial-benchmark.md (${p.total}/${p.total}).`,
    },
    remediation: {
      en: (p) => `Update the adversarial benchmark badge at ${p.path}:${p.line} to ${p.total}%2F${p.total}.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的對抗基準徽章更新為 ${p.total}%2F${p.total}。`,
      id: (p) => `Perbarui lencana tolok ukur adversarial di ${p.path}:${p.line} menjadi ${p.total}%2F${p.total}.`,
      ja: (p) => `${p.path}:${p.line} の対抗ベンチマークバッジを ${p.total}%2F${p.total} に更新してください。`,
      ko: (p) => `${p.path}:${p.line} 의 적대적 벤치마크 배지를 ${p.total}%2F${p.total} 로 업데이트하세요.`,
      es: (p) => `Actualice la insignia del benchmark adversarial en ${p.path}:${p.line} a ${p.total}%2F${p.total}.`,
    },
  },
  unbackedHeading: {
    message: {
      en: (p) => `Adversarial benchmark heading (${p.count}) has no backing docs/adversarial-benchmark.md authoritative report.`,
      zh: (p) => `對抗基準章節標題（${p.count}）缺少對應的 docs/adversarial-benchmark.md 權威報告。`,
      id: (p) => `Tajuk tolok ukur adversarial (${p.count}) tidak memiliki laporan otoritatif docs/adversarial-benchmark.md.`,
      ja: (p) => `対抗ベンチマーク見出し（${p.count}）に対応する docs/adversarial-benchmark.md レポートがありません。`,
      ko: (p) => `적대적 벤치마크 제목(${p.count})을 뒷받침하는 docs/adversarial-benchmark.md 보고서가 없습니다.`,
      es: (p) => `El encabezado del benchmark adversarial (${p.count}) no tiene informe en docs/adversarial-benchmark.md.`,
    },
    remediation: {
      en: (p) => `Restore docs/adversarial-benchmark.md or remove the unbacked benchmark section at ${p.path}:${p.line}.`,
      zh: (p) => `請還原 docs/adversarial-benchmark.md 或移除 ${p.path}:${p.line} 無報告支撐的章節。`,
      id: (p) => `Pulihkan docs/adversarial-benchmark.md atau hapus bagian tanpa rujukan di ${p.path}:${p.line}.`,
      ja: (p) => `docs/adversarial-benchmark.md を復元するか、${p.path}:${p.line} のセクションを削除してください。`,
      ko: (p) => `docs/adversarial-benchmark.md 를 복원하거나 ${p.path}:${p.line} 의 섹션을 제거하세요.`,
      es: (p) => `Restaure docs/adversarial-benchmark.md o elimine la sección sin respaldo en ${p.path}:${p.line}.`,
    },
  },
  headingCountDrift: {
    message: {
      en: (p) => `Section heading cites ${p.count} adversarial cases, drifting from docs/adversarial-benchmark.md (${p.total}).`,
      zh: (p) => `章節標題引用 ${p.count} 題對抗案例，與 docs/adversarial-benchmark.md（${p.total}）不一致。`,
      id: (p) => `Tajuk bagian menyebut ${p.count} kasus adversarial, menyimpang dari docs/adversarial-benchmark.md (${p.total}).`,
      ja: (p) => `セクション見出しが ${p.count} 件を引用しており、docs/adversarial-benchmark.md（${p.total}）から乖離しています。`,
      ko: (p) => `섹션 제목이 ${p.count}개 케이스를 인용하여 docs/adversarial-benchmark.md (${p.total})와 불일치합니다.`,
      es: (p) => `El encabezado cita ${p.count} casos adversariales, desviándose de docs/adversarial-benchmark.md (${p.total}).`,
    },
    remediation: {
      en: (p) => `Update the heading at ${p.path}:${p.line} to ${p.total}.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的標題數字更新為 ${p.total}。`,
      id: (p) => `Perbarui tajuk di ${p.path}:${p.line} menjadi ${p.total}.`,
      ja: (p) => `${p.path}:${p.line} の見出しを ${p.total} に更新してください。`,
      ko: (p) => `${p.path}:${p.line} 의 제목을 ${p.total} 로 업데이트하세요.`,
      es: (p) => `Actualice el encabezado en ${p.path}:${p.line} a ${p.total}.`,
    },
  },
  proseRatioDrift: {
    message: {
      en: (p) => `Section prose cites stale headline benchmark total ${p.val}/${p.val} instead of ${p.total}/${p.total}.`,
      zh: (p) => `章節內文引用過期的對抗基準總數 ${p.val}/${p.val}（應為 ${p.total}/${p.total}）。`,
      id: (p) => `Teks bagian menyebut total tolok ukur usang ${p.val}/${p.val}, bukan ${p.total}/${p.total}.`,
      ja: (p) => `本文が古いベンチマーク総数 ${p.val}/${p.val}（正しくは ${p.total}/${p.total}）を記載しています。`,
      ko: (p) => `본문이 최신 ${p.total}/${p.total} 대신 오래된 벤치마크 총계 ${p.val}/${p.val} 를 인용합니다.`,
      es: (p) => `El texto cita un total desactualizado ${p.val}/${p.val} en lugar de ${p.total}/${p.total}.`,
    },
    remediation: {
      en: (p) => `Update ${p.path}:${p.line} to ${p.total}/${p.total} (or explicitly tie ${p.val}/${p.val} to its historical Round 1-4 clause).`,
      zh: (p) => `請將 ${p.path}:${p.line} 更新為 ${p.total}/${p.total}（或明確標註 ${p.val}/${p.val} 屬於第 1-4 輪歷史數據）。`,
      id: (p) => `Perbarui ${p.path}:${p.line} menjadi ${p.total}/${p.total} (atau kaitkan ${p.val}/${p.val} secara eksplisit ke klausa riwayat Round 1-4).`,
      ja: (p) => `${p.path}:${p.line} を ${p.total}/${p.total} に更新してください（または ${p.val}/${p.val} を過去の Round 1-4 履歴節として明記してください）。`,
      ko: (p) => `${p.path}:${p.line} 를 ${p.total}/${p.total} 로 업데이트하거나 ${p.val}/${p.val} 를 과거 Round 1-4 이력 절에 명시적으로 연결하세요.`,
      es: (p) => `Actualice ${p.path}:${p.line} a ${p.total}/${p.total} (o vincule explícitamente ${p.val}/${p.val} a su cláusula histórica Round 1-4).`,
    },
  },
  missingAuthoritativeRatio: {
    message: {
      en: (p) => `Adversarial benchmark section does not state the current ${p.total}/${p.total} pass total from docs/adversarial-benchmark.md.`,
      zh: (p) => `對抗基準章節未載明 docs/adversarial-benchmark.md 目前的 ${p.total}/${p.total} 通過總數。`,
      id: (p) => `Bagian tolok ukur adversarial tidak mencantumkan total kelulusan saat ini ${p.total}/${p.total} dari docs/adversarial-benchmark.md.`,
      ja: (p) => `対抗ベンチマークセクションに docs/adversarial-benchmark.md の現在の合格総数 ${p.total}/${p.total} が記載されていません。`,
      ko: (p) => `적대적 벤치마크 섹션에 docs/adversarial-benchmark.md 의 현재 통과 총계 ${p.total}/${p.total} 가 명시되어 있지 않습니다.`,
      es: (p) => `La sección del benchmark adversarial no indica el total actual ${p.total}/${p.total} de docs/adversarial-benchmark.md.`,
    },
    remediation: {
      en: (p) => `Include the verified ${p.total}/${p.total} benchmark result in ${p.path}:${p.line}.`,
      zh: (p) => `請於 ${p.path}:${p.line} 補上已驗證的 ${p.total}/${p.total} 基準測試結果。`,
      id: (p) => `Sertakan hasil tolok ukur terverifikasi ${p.total}/${p.total} di ${p.path}:${p.line}.`,
      ja: (p) => `${p.path}:${p.line} に検証済みの ${p.total}/${p.total} ベンチマーク結果を含めてください。`,
      ko: (p) => `${p.path}:${p.line} 에 검증된 ${p.total}/${p.total} 벤치마크 결과를 포함하세요.`,
      es: (p) => `Incluya el resultado verificado ${p.total}/${p.total} en ${p.path}:${p.line}.`,
    },
  },
  badgeWithoutHeading: {
    message: {
      en: (p) => `README includes an adversarial benchmark badge at line ${p.line} without a matching benchmark section heading.`,
      zh: (p) => `README 第 ${p.line} 行包含對抗基準徽章，卻缺少對應的對抗基準章節標題。`,
      id: (p) => `README menyertakan lencana tolok ukur adversarial pada baris ${p.line} tanpa tajuk bagian tolok ukur yang cocok.`,
      ja: (p) => `README の ${p.line} 行目に対抗ベンチマークバッジがありますが、対応するセクション見出しがありません。`,
      ko: (p) => `README ${p.line}행에 적대적 벤치마크 배지가 있으나 일치하는 벤치마크 섹션 제목이 없습니다.`,
      es: (p) => `El README incluye una insignia de benchmark adversarial en la línea ${p.line} sin un encabezado de sección correspondiente.`,
    },
    remediation: {
      en: (p) => `Add or restore "${p.expectedHeading}" in ${p.path} so badge and prose metrics stay synchronized.`,
      zh: (p) => `請於 ${p.path} 新增或還原「${p.expectedHeading}」，使徽章與內文指標保持同步。`,
      id: (p) => `Tambahkan atau pulihkan "${p.expectedHeading}" di ${p.path} agar metrik lencana dan teks tetap sinkron.`,
      ja: (p) => `バッジと本文の指標を同期させるため、${p.path} に "${p.expectedHeading}" を追加または復元してください。`,
      ko: (p) => `배지와 본문 지표가 동기화되도록 ${p.path} 에 "${p.expectedHeading}" 를 추가하거나 복원하세요.`,
      es: (p) => `Agregue o restaure "${p.expectedHeading}" en ${p.path} para mantener sincronizados la insignia y el texto.`,
    },
  },
  empiricalInvalidJson: {
    message: {
      en: () => 'docs/data/empirical-150-summary.json is not valid JSON.',
      zh: () => 'docs/data/empirical-150-summary.json 不是合法的 JSON。',
      id: () => 'docs/data/empirical-150-summary.json bukan JSON yang valid.',
      ja: () => 'docs/data/empirical-150-summary.json が有効な JSON ではありません。',
      ko: () => 'docs/data/empirical-150-summary.json 이 유효한 JSON이 아닙니다.',
      es: () => 'docs/data/empirical-150-summary.json no es un JSON válido.',
    },
    remediation: {
      en: (p) => `Fix or regenerate ${p.path} so README empirical metrics can be verified.`,
      zh: (p) => `請修正或重新產生 ${p.path}，以供驗證 README 的實證審計數據。`,
      id: (p) => `Perbaiki atau buat ulang ${p.path} agar metrik empiris README dapat diverifikasi.`,
      ja: (p) => `README の実証メトリクスを検証できるよう、${p.path} を修正または再生成してください。`,
      ko: (p) => `README 실증 지표를 검증할 수 있도록 ${p.path} 를 수정하거나 재생성하세요.`,
      es: (p) => `Corrija o regenere ${p.path} para poder verificar las métricas empíricas del README.`,
    },
  },
  empiricalMissingSummaryFile: {
    message: {
      en: () => 'README contains an empirical 150-PR audit callout, but docs/data/empirical-150-summary.json is missing.',
      zh: () => 'README 包含 150 筆 PR 實證審計摘要區塊，卻缺少 docs/data/empirical-150-summary.json 數據檔。',
      id: () => 'README memuat kutipan audit empiris 150-PR, tetapi docs/data/empirical-150-summary.json tidak ditemukan.',
      ja: () => 'README に 150 PR 実証監査のコールアウトがありますが、docs/data/empirical-150-summary.json が見つかりません。',
      ko: () => 'README 에 150개 PR 실증 감사 요약 블록이 있으나 docs/data/empirical-150-summary.json 파일이 없습니다.',
      es: () => 'El README contiene un bloque de auditoría empírica de 150 PR, pero falta docs/data/empirical-150-summary.json.',
    },
    remediation: {
      en: (p) => `Restore docs/data/empirical-150-summary.json or remove the unbacked empirical audit callout at ${p.path}:${p.line}.`,
      zh: (p) => `請還原 docs/data/empirical-150-summary.json，或移除 ${p.path}:${p.line} 無數據支撐的實證審計摘要。`,
      id: (p) => `Pulihkan docs/data/empirical-150-summary.json atau hapus kutipan audit empiris tanpa rujukan di ${p.path}:${p.line}.`,
      ja: (p) => `docs/data/empirical-150-summary.json を復元するか、${p.path}:${p.line} の根拠のない実証監査コールアウトを削除してください。`,
      ko: (p) => `docs/data/empirical-150-summary.json 을 복원하거나 ${p.path}:${p.line} 의 근거 없는 실증 감사 요약을 제거하세요.`,
      es: (p) => `Restaure docs/data/empirical-150-summary.json o elimine el bloque empírico sin respaldo en ${p.path}:${p.line}.`,
    },
  },
  empiricalMissingSchema: {
    message: {
      en: () => 'docs/data/empirical-150-summary.json is missing required studyScope.totalMergedPrs or aggregate count fields needed to verify README empirical callouts.',
      zh: () => 'docs/data/empirical-150-summary.json 缺少驗證 README 實證摘要所需的 studyScope.totalMergedPrs 或 aggregate 統計欄位。',
      id: () => 'docs/data/empirical-150-summary.json kehilangan bidang studyScope.totalMergedPrs atau hitungan aggregate yang diperlukan untuk memverifikasi kutipan empiris README.',
      ja: () => 'README の実証コールアウト検証に必要な studyScope.totalMergedPrs または aggregate 集計フィールドが docs/data/empirical-150-summary.json に不足しています。',
      ko: () => 'README 실증 요약을 검증하는 데 필요한 studyScope.totalMergedPrs 또는 aggregate 집계 필드가 docs/data/empirical-150-summary.json 에 누락되었습니다.',
      es: () => 'A docs/data/empirical-150-summary.json le faltan campos obligatorios studyScope.totalMergedPrs o aggregate para verificar el README.',
    },
    remediation: {
      en: (p) => `Restore complete studyScope and aggregate summary fields in ${p.path}.`,
      zh: (p) => `請於 ${p.path} 補齊完整的 studyScope 與 aggregate 統計欄位。`,
      id: (p) => `Pulihkan bidang ringkasan studyScope dan aggregate secara lengkap di ${p.path}.`,
      ja: (p) => `${p.path} の studyScope および aggregate フィールドを完全に復元してください。`,
      ko: (p) => `${p.path} 의 studyScope 및 aggregate 요약 필드를 완전히 복원하세요.`,
      es: (p) => `Restaure los campos completos studyScope y aggregate en ${p.path}.`,
    },
  },
  empiricalRatioDrift: {
    message: {
      en: (p) => `Empirical audit ratio (${p.left} / ${p.right}) does not match docs/data/empirical-150-summary.json.`,
      zh: (p) => `實證審計比例（${p.left} / ${p.right}）與 docs/data/empirical-150-summary.json 不符。`,
      id: (p) => `Rasio audit empiris (${p.left} / ${p.right}) tidak cocok dengan docs/data/empirical-150-summary.json.`,
      ja: (p) => `実証監査比率（${p.left} / ${p.right}）が docs/data/empirical-150-summary.json と一致しません。`,
      ko: (p) => `실증 감사 비율(${p.left} / ${p.right})이 docs/data/empirical-150-summary.json 과 일치하지 않습니다.`,
      es: (p) => `La proporción de auditoría empírica (${p.left} / ${p.right}) no coincide con docs/data/empirical-150-summary.json.`,
    },
    remediation: {
      en: (p) => `Synchronize ${p.path}:${p.line} with docs/data/empirical-150-summary.json.`,
      zh: (p) => `請將 ${p.path}:${p.line} 與 docs/data/empirical-150-summary.json 同步。`,
      id: (p) => `Sinkronkan ${p.path}:${p.line} dengan docs/data/empirical-150-summary.json.`,
      ja: (p) => `${p.path}:${p.line} を docs/data/empirical-150-summary.json と同期させてください。`,
      ko: (p) => `${p.path}:${p.line} 를 docs/data/empirical-150-summary.json 과 동기화하세요.`,
      es: (p) => `Sincronice ${p.path}:${p.line} con docs/data/empirical-150-summary.json.`,
    },
  },
  docScriptDrift: {
    message: {
      en: (p) => `Documented script "bun run ${p.script}" is not defined in package.json scripts.`,
      zh: (p) => `文件記載的指令 "bun run ${p.script}" 未定義於 package.json 的 scripts 中。`,
      id: (p) => `Skrip terdokumentasi "bun run ${p.script}" tidak didefinisikan dalam scripts package.json.`,
      ja: (p) => `ドキュメント記載の "bun run ${p.script}" は package.json の scripts に定義されていません。`,
      ko: (p) => `문서에 기재된 "bun run ${p.script}" 스크립트가 package.json 의 scripts 에 정의되어 있지 않습니다.`,
      es: (p) => `El script documentado "bun run ${p.script}" no está definido en scripts de package.json.`,
    },
    remediation: {
      en: (p) => `Replace "bun run ${p.script}" at ${p.path}:${p.line} with a valid script from package.json (${p.available}) or add the script.`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "bun run ${p.script}" 改為 package.json 現有腳本（${p.available}），或於 package.json 新增該腳本。`,
      id: (p) => `Ganti "bun run ${p.script}" di ${p.path}:${p.line} dengan skrip yang ada di package.json (${p.available}) atau tambahkan skrip tersebut.`,
      ja: (p) => `${p.path}:${p.line} の "bun run ${p.script}" を package.json の既存スクリプト（${p.available}）に修正するか、スクリプトを追加してください。`,
      ko: (p) => `${p.path}:${p.line} 의 "bun run ${p.script}" 를 package.json 의 유효한 스크립트(${p.available})로 수정하거나 스크립트를 추가하세요.`,
      es: (p) => `Reemplace "bun run ${p.script}" en ${p.path}:${p.line} por un script válido de package.json (${p.available}) o agréguelo.`,
    },
  },
  docCliSubcommandDrift: {
    message: {
      en: (p) => `Documented CLI subcommand "reviewlatch ${p.subcommand}" is not supported by src/cli.ts.`,
      zh: (p) => `文件記載的 CLI 子指令 "reviewlatch ${p.subcommand}" 未受 src/cli.ts 支援。`,
      id: (p) => `Subperintah CLI terdokumentasi "reviewlatch ${p.subcommand}" tidak didukung oleh src/cli.ts.`,
      ja: (p) => `ドキュメント記載の CLI サブコマンド "reviewlatch ${p.subcommand}" は src/cli.ts でサポートされていません。`,
      ko: (p) => `문서에 기재된 CLI 하위 명령 "reviewlatch ${p.subcommand}" 는 src/cli.ts 에서 지원되지 않습니다.`,
      es: (p) => `El subcomando CLI documentado "reviewlatch ${p.subcommand}" no es compatible con src/cli.ts.`,
    },
    remediation: {
      en: (p) => `Update ${p.path}:${p.line} to a supported reviewlatch subcommand (${p.available}).`,
      zh: (p) => `請將 ${p.path}:${p.line} 更新為受支援的 reviewlatch 子指令（${p.available}）。`,
      id: (p) => `Perbarui ${p.path}:${p.line} ke subperintah reviewlatch yang didukung (${p.available}).`,
      ja: (p) => `${p.path}:${p.line} をサポートされている reviewlatch サブコマンド（${p.available}）に更新してください。`,
      ko: (p) => `${p.path}:${p.line} 를 지원되는 reviewlatch 하위 명령(${p.available})으로 업데이트하세요.`,
      es: (p) => `Actualice ${p.path}:${p.line} a un subcomando reviewlatch compatible (${p.available}).`,
    },
  },
  docCliFlagDrift: {
    message: {
      en: (p) => `Documented CLI flag "${p.flag}" on subcommand "${p.subcommand}" is not recognized by src/cli.ts.`,
      zh: (p) => `文件於子指令 "${p.subcommand}" 記載的 CLI 旗標 "${p.flag}" 未定義於 src/cli.ts。`,
      id: (p) => `Bendera CLI terdokumentasi "${p.flag}" pada subperintah "${p.subcommand}" tidak dikenali oleh src/cli.ts.`,
      ja: (p) => `サブコマンド "${p.subcommand}" に記載された CLI フラグ "${p.flag}" は src/cli.ts で認識されません。`,
      ko: (p) => `하위 명령 "${p.subcommand}" 에 기재된 CLI 플래그 "${p.flag}" 는 src/cli.ts 에서 인식되지 않습니다.`,
      es: (p) => `El indicador CLI documentado "${p.flag}" en "${p.subcommand}" no es reconocido por src/cli.ts.`,
    },
    remediation: {
      en: (p) => `Update "${p.flag}" at ${p.path}:${p.line} to match src/cli.ts flags.`,
      zh: (p) => `請修正 ${p.path}:${p.line} 的旗標 "${p.flag}" 以符合 src/cli.ts 定義。`,
      id: (p) => `Perbarui "${p.flag}" di ${p.path}:${p.line} agar sesuai dengan bendera src/cli.ts.`,
      ja: (p) => `${p.path}:${p.line} の "${p.flag}" を src/cli.ts のフラグ定義に合わせて更新してください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.flag}" 를 src/cli.ts 플래그와 일치하도록 수정하세요.`,
      es: (p) => `Actualice "${p.flag}" en ${p.path}:${p.line} para coincidir con los indicadores de src/cli.ts.`,
    },
  },
  docActionInputDrift: {
    message: {
      en: (p) => `Documented GitHub Action input "${p.input}" is not declared in action.yml inputs.`,
      zh: (p) => `文件或範例記載的 GitHub Action 輸入參數 "${p.input}" 未宣告於 action.yml 的 inputs 中。`,
      id: (p) => `Masukan GitHub Action terdokumentasi "${p.input}" tidak dideklarasikan dalam inputs action.yml.`,
      ja: (p) => `記載された GitHub Action 入力 "${p.input}" は action.yml の inputs に宣言されていません。`,
      ko: (p) => `문서에 기재된 GitHub Action 입력 "${p.input}" 가 action.yml 의 inputs 에 선언되어 있지 않습니다.`,
      es: (p) => `La entrada de GitHub Action documentada "${p.input}" no está declarada en inputs de action.yml.`,
    },
    remediation: {
      en: (p) => `Align "${p.input}" at ${p.path}:${p.line} with action.yml inputs (${p.available}).`,
      zh: (p) => `請將 ${p.path}:${p.line} 的 "${p.input}" 與 action.yml 的 inputs（${p.available}）對齊。`,
      id: (p) => `Selaraskan "${p.input}" di ${p.path}:${p.line} dengan inputs action.yml (${p.available}).`,
      ja: (p) => `${p.path}:${p.line} の "${p.input}" を action.yml の inputs（${p.available}）に合わせてください。`,
      ko: (p) => `${p.path}:${p.line} 의 "${p.input}" 를 action.yml 의 inputs (${p.available})와 일치시키세요.`,
      es: (p) => `Alinee "${p.input}" en ${p.path}:${p.line} con las entradas de action.yml (${p.available}).`,
    },
  },
  docRunnablePathDrift: {
    message: {
      en: (p) => `Documented runnable target "bun run ${p.target}" does not exist in the repository.`,
      zh: (p) => `文件記載的執行目標 "bun run ${p.target}" 不存在於儲存庫中。`,
      id: (p) => `Target yang dapat dijalankan "bun run ${p.target}" tidak ditemukan dalam repositori.`,
      ja: (p) => `ドキュメント記載の実行対象 "bun run ${p.target}" がリポジトリに存在しません。`,
      ko: (p) => `문서에 기재된 실행 대상 "bun run ${p.target}" 이 저장소에 존재하지 않습니다.`,
      es: (p) => `El objetivo ejecutable documentado "bun run ${p.target}" no existe en el repositorio.`,
    },
    remediation: {
      en: (p) => `Restore "${p.target}" or update the command at ${p.path}:${p.line}.`,
      zh: (p) => `請還原 "${p.target}" 或修正 ${p.path}:${p.line} 的執行路徑。`,
      id: (p) => `Pulihkan "${p.target}" atau perbarui perintah di ${p.path}:${p.line}.`,
      ja: (p) => `"${p.target}" を復元するか、${p.path}:${p.line} のコマンドを更新してください。`,
      ko: (p) => `"${p.target}" 를 복원하거나 ${p.path}:${p.line} 의 명령을 수정하세요.`,
      es: (p) => `Restaure "${p.target}" o actualice el comando en ${p.path}:${p.line}.`,
    },
  },
  unusablePackageScripts: {
    message: {
      en: (p) => `${p.path} could not be parsed as valid JSON with a scripts object.`,
      zh: (p) => `${p.path} 無法解析為包含 scripts 物件的合法 JSON。`,
      id: (p) => `${p.path} tidak dapat diurai sebagai JSON valid dengan objek scripts.`,
      ja: (p) => `${p.path} を scripts オブジェクトを含む有効な JSON として解析できませんでした。`,
      ko: (p) => `${p.path} 을(를) scripts 객체가 포함된 유효한 JSON으로 구문 분석할 수 없습니다.`,
      es: (p) => `${p.path} no se pudo analizar como JSON válido con un objeto scripts.`,
    },
    remediation: {
      en: (p) => `Fix JSON syntax and ensure a "scripts" object exists in ${p.path}.`,
      zh: (p) => `請修正 ${p.path} 的 JSON 語法並確保存在 "scripts" 物件。`,
      id: (p) => `Perbaiki sintaks JSON dan pastikan objek "scripts" ada di ${p.path}.`,
      ja: (p) => `${p.path} の JSON 構文を修正し、"scripts" オブジェクトが存在することを確認してください。`,
      ko: (p) => `${p.path} 의 JSON 구문을 수정하고 "scripts" 객체가 있는지 확인하세요.`,
      es: (p) => `Corrija la sintaxis JSON y asegúrese de que exista el objeto "scripts" en ${p.path}.`,
    },
  },
  unusableCliSurface: {
    message: {
      en: (p) => `${p.path} is present but its CLI subcommand surface could not be extracted.`,
      zh: (p) => `存在 ${p.path}，但無法從中解析有效的 CLI 子指令清單。`,
      id: (p) => `${p.path} ada tetapi daftar subperintah CLI tidak dapat diekstrak.`,
      ja: (p) => `${p.path} は存在しますが、CLI サブコマンド一覧を抽出できませんでした。`,
      ko: (p) => `${p.path} 이(가) 존재하지만 CLI 하위 명령 목록을 추출할 수 없습니다.`,
      es: (p) => `${p.path} existe pero no se pudo extraer su superficie de subcomandos CLI.`,
    },
    remediation: {
      en: (p) => `Ensure ${p.path} declares its subcommand allowlist recognizably so docs can be validated.`,
      zh: (p) => `請確認 ${p.path} 以可辨識的格式宣告子指令白名單，以供文件交叉驗證。`,
      id: (p) => `Pastikan ${p.path} mendeklarasikan daftar subperintah secara dapat dikenali agar dokumen dapat divalidasi.`,
      ja: (p) => `ドキュメント検証が可能になるよう、${p.path} のサブコマンド定義を確認してください。`,
      ko: (p) => `문서 검증이 가능하도록 ${p.path} 의 하위 명령 목록 선언을 확인하세요.`,
      es: (p) => `Asegúrese de que ${p.path} declare su lista de subcomandos de forma reconocible.`,
    },
  },
  unusableActionInputs: {
    message: {
      en: (p) => `${p.path} is present but does not declare a recognizable inputs mapping.`,
      zh: (p) => `存在 ${p.path}，但未宣告可辨識的 inputs 映射表。`,
      id: (p) => `${p.path} ada tetapi tidak mendeklarasikan pemetaan inputs yang dapat dikenali.`,
      ja: (p) => `${p.path} は存在しますが、認識可能な inputs マッピングが宣言されていません。`,
      ko: (p) => `${p.path} 이(가) 존재하지만 인식 가능한 inputs 매핑이 선언되어 있지 않습니다.`,
      es: (p) => `${p.path} existe pero no declara un mapeo inputs reconocible.`,
    },
    remediation: {
      en: (p) => `Declare an "inputs:" mapping in ${p.path} so Action workflow examples can be verified.`,
      zh: (p) => `請於 ${p.path} 宣告 "inputs:" 映射表，以供驗證 Action 範例輸入參數。`,
      id: (p) => `Deklarasikan pemetaan "inputs:" di ${p.path} agar contoh workflow Action dapat diverifikasi.`,
      ja: (p) => `Action サンプルを検証できるよう、${p.path} に "inputs:" マッピングを宣言してください。`,
      ko: (p) => `Action 워크플로 예제를 검증할 수 있도록 ${p.path} 에 "inputs:" 매핑을 선언하세요.`,
      es: (p) => `Declare un mapeo "inputs:" en ${p.path} para verificar los ejemplos de Action.`,
    },
  },
};

export function isSupportedLocale(value) {
  return typeof value === 'string' && VALID_LOCALES.has(value);
}

export function detectLocale(value = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '') {
  if (typeof value !== 'string') return 'en';
  const normalized = value.trim();
  // 僅匹配標準語系邊界（如 zh_TW.UTF-8、id-ID、ja_JP.UTF-8、ko_KR.UTF-8、es_ES.UTF-8），避免前綴碰撞誤判。
  const match = /^(zh|id|ja|ko|es)(?:$|[-_.@])/i.exec(normalized);
  return match ? match[1].toLowerCase() : 'en';
}

export class GardenInputError extends Error {
  constructor(errorKey, params = {}) {
    const entry = INPUT_ERROR_CATALOG[errorKey];
    const enMsg = entry ? entry.en(params) : String(errorKey);
    super(enMsg);
    this.name = 'GardenInputError';
    this.errorKey = entry ? errorKey : null;
    this.params = params;
  }
}

export function formatInputErrorDetail(err, locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  if (err instanceof GardenInputError && err.errorKey && INPUT_ERROR_CATALOG[err.errorKey]) {
    return INPUT_ERROR_CATALOG[err.errorKey][safeLocale](err.params);
  }
  const detail = err instanceof Error ? err.message : String(err);
  return INPUT_ERROR_CATALOG.ioFailure[safeLocale]({ detail });
}

function pushFinding(findings, { code, messageKey, path, line, params = {} }, locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  const fullParams = { ...params, path, line };
  const entry = FINDING_CATALOG[messageKey];
  findings.push({
    code,
    messageKey,
    params: fullParams,
    path,
    line,
    message: entry.message[safeLocale](fullParams),
    remediation: entry.remediation[safeLocale](fullParams),
  });
}

function renderLocalizedFinding(finding, locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  if (finding.messageKey && FINDING_CATALOG[finding.messageKey]) {
    const entry = FINDING_CATALOG[finding.messageKey];
    const p = finding.params ?? { path: finding.path, line: finding.line };
    return {
      message: entry.message[safeLocale](p),
      remediation: entry.remediation[safeLocale](p),
    };
  }
  return { message: finding.message, remediation: finding.remediation };
}

export function usageText(locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  return CLI_TEXT.usage[safeLocale];
}

// 預先掃描 --locale（並跳過 --root 的參數值），讓參數錯誤時也能以目標語系輸出錯誤說明。
function scanRequestedLocale(argv, fallbackLocale) {
  let detected = fallbackLocale;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      i += 1;
      continue;
    }
    if (arg === '--locale') {
      const candidate = argv[i + 1];
      if (isSupportedLocale(candidate)) {
        detected = candidate;
      }
      i += 1;
    }
  }
  return detected;
}

export function parseCliArgs(argv, defaultLocale = detectLocale()) {
  let root = DEFAULT_ROOT;
  let sawRoot = false;
  let json = false;
  let sawJson = false;
  let locale = isSupportedLocale(defaultLocale) ? defaultLocale : 'en';
  let sawLocale = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      if (sawJson) throw new GardenInputError('duplicateFlag', { flag: '--json' });
      sawJson = true;
      json = true;
      continue;
    }
    if (arg === '--root') {
      if (sawRoot) throw new GardenInputError('duplicateFlag', { flag: '--root' });
      sawRoot = true;
      const val = argv[i + 1];
      if (typeof val !== 'string' || val.trim() === '' || val.startsWith('-')) {
        throw new GardenInputError('invalidRootValue');
      }
      root = val;
      i += 1;
      continue;
    }
    if (arg === '--locale') {
      if (sawLocale) throw new GardenInputError('duplicateFlag', { flag: '--locale' });
      sawLocale = true;
      const val = argv[i + 1];
      if (typeof val !== 'string' || !isSupportedLocale(val)) {
        throw new GardenInputError('unsupportedLocale', { val: val ?? '' });
      }
      locale = val;
      i += 1;
      continue;
    }
    throw new GardenInputError('unknownArgument', { arg });
  }

  return { root, json, locale, help };
}

// 使用 path.relative 搭配分隔符邊界檢查，避免把名稱為 "..foo.md" 的合法同層檔案誤判為目錄逃逸。
export function isWithinRoot(baseDir, candidateDir) {
  const rel = relative(baseDir, candidateDir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosixPath(filePath) {
  return filePath.split(sep).join('/');
}

function normalizeNewlines(text) {
  return text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text;
}

function readRegularUtf8(absPath) {
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new GardenInputError('refusingReadSymlink', { path: absPath });
  }
  if (!st.isFile()) {
    throw new GardenInputError('expectedRegularFile', { path: absPath });
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    throw new GardenInputError('fileExceedsLimit', { limit: MAX_TEXT_FILE_BYTES, path: absPath });
  }
  return normalizeNewlines(readFileSync(absPath, 'utf8'));
}

function walkRepository(rawRoot) {
  const files = [];
  let skippedSymlinks = 0;

  function visit(dirAbs) {
    const entries = readdirSync(dirAbs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of entries) {
      const fullPath = join(dirAbs, name);
      const st = lstatSync(fullPath);
      // 一律以 lstatSync 跳過 symlink，防止符號連結把唯讀掃描導向工作樹外部檔案或形成無窮遞迴。
      if (st.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (st.isDirectory()) {
        if (!IGNORED_DIRS.has(name)) {
          visit(fullPath);
        }
        continue;
      }
      if (st.isFile()) {
        const relPosix = toPosixPath(relative(rawRoot, fullPath));
        files.push({ absPath: fullPath, relPath: relPosix, size: st.size });
      }
    }
  }

  visit(rawRoot);
  return { files, skippedSymlinks };
}

function blankPreservingNewlines(text, start, end) {
  const parts = [];
  let segStart = start;
  for (let i = start; i < end; i += 1) {
    if (text[i] === '\n') {
      if (i > segStart) parts.push(' '.repeat(i - segStart));
      parts.push('\n');
      segStart = i + 1;
    }
  }
  if (end > segStart) parts.push(' '.repeat(end - segStart));
  return parts.join('');
}

// 逐行辨識開頭 YAML frontmatter（支援空 frontmatter `---\n---\n`），並驗證內容符合 YAML 結構以避免誤吞一般水平分隔線。
function findYamlFrontmatterEnd(normalizedText) {
  if (!normalizedText.startsWith('---')) {
    return 0;
  }
  const lines = normalizedText.split('\n');
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0])) {
    return 0;
  }

  const maxScan = Math.min(lines.length, MAX_FRONTMATTER_LINES);
  let closeLineIdx = -1;
  for (let idx = 1; idx < maxScan; idx += 1) {
    const line = lines[idx];
    if (/^---[ \t]*$/.test(line)) {
      closeLineIdx = idx;
      break;
    }
    if (line.trim() === '' || /^[ \t]*#/.test(line)) {
      continue;
    }
    if (!/^(?:[ \t]+|-[ \t]+|[A-Za-z0-9_.-]+[ \t]*:)/.test(line)) {
      return 0;
    }
  }

  if (closeLineIdx === -1) return 0;

  let offset = 0;
  for (let idx = 0; idx <= closeLineIdx; idx += 1) {
    offset += lines[idx].length;
    if (idx < lines.length - 1) offset += 1;
  }
  return offset;
}

// 解析行首的 blockquote `>` 層級與選用的清單縮排，讓區塊級 HTML 註解、圍欄與參考連結定義在引言／清單內也能精確匹配。
function inspectLineContainers(line) {
  let cursor = 0;
  let quoteDepth = 0;

  while (cursor < line.length) {
    const qm = /^ {0,3}> ?/.exec(line.slice(cursor));
    if (!qm) break;
    quoteDepth += 1;
    cursor += qm[0].length;
  }

  const afterQuotes = line.slice(cursor);
  let listMarkerLen = 0;
  // CommonMark 0.31.2 §4.1：分隔線（如 `- - -`、`* * *`）優先於清單項目，避免被誤吃掉開頭標記而壓制後續參考連結定義。
  if (!THEMATIC_BREAK_RE.test(afterQuotes)) {
    const lm = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/.exec(afterQuotes);
    if (lm) {
      listMarkerLen = lm[0].length;
    }
  }

  return {
    quoteDepth,
    afterQuotesOffset: cursor,
    afterQuotes,
    listMarkerLen,
    afterContainersOffset: cursor + listMarkerLen,
    afterContainers: line.slice(cursor + listMarkerLen),
  };
}

function countLeadingSpaces(str) {
  let count = 0;
  while (count < str.length && str[count] === ' ') count += 1;
  return count;
}

// 單趟線性計算段落範圍（以空白行 `\n[ \t]*\n` 為界），讓行內反引號與行內 `<!--` 預先索引在嚴格 O(n) 完成。
function splitParagraphRanges(text) {
  const ranges = [];
  const len = text.length;
  let pStart = 0;
  let i = 0;
  while (i < len) {
    if (text[i] === '\n') {
      let look = i + 1;
      while (look < len && (text[look] === ' ' || text[look] === '\t')) {
        look += 1;
      }
      if (look < len && text[look] === '\n') {
        ranges.push([pStart, i]);
        let nextStart = look + 1;
        while (nextStart < len && text[nextStart] === '\n') {
          nextStart += 1;
        }
        ranges.push([i, nextStart, true]);
        pStart = nextStart;
        i = nextStart;
        continue;
      }
    }
    i += 1;
  }
  if (pStart < len) {
    ranges.push([pStart, len, false]);
  }
  return ranges;
}

// 在指定區間 [start, end) 內單趟 O(n) 預先索引所有反引號區段與單調遞增指標，供段落遮罩與行內指令抽取共用，徹底消除遞增未閉合反引號造成的 O(n^1.5) / O(n^2) 重複掃描。
function createBacktickMatcher(text, start, end, precomputedEscMask = undefined) {
  // 僅針對 [start, end) 切片建立索引，避免 indexOf 掃過剩餘全文導致大量短段落退化成 O(n^2)。
  const local = start === 0 && end === text.length ? text : text.slice(start, end);
  const localLen = local.length;
  const tickRunsByLen = new Map();
  const tickPtrByLen = new Map();
  // 先建立區間內的反斜線跳脫遮罩：位於 code span 外時，跳脫的反引號不可作為 opener，但仍須留在候選清單中作為已開啟 span（如 `` `a\` ``）的 closer。
  const escMask = precomputedEscMask !== undefined ? precomputedEscMask : computeEscapedMaskRange(local, 0, localLen);

  let scan = local.indexOf('`');
  while (scan !== -1) {
    let runLen = 1;
    while (scan + runLen < localLen && local[scan + runLen] === '`') {
      runLen += 1;
    }
    let arr = tickRunsByLen.get(runLen);
    if (!arr) {
      arr = [];
      tickRunsByLen.set(runLen, arr);
    }
    arr.push(start + scan);
    scan = local.indexOf('`', scan + runLen);
  }

  function matchCodeSpanAt(i) {
    if (escMask !== null && escMask[i - start] === 1) {
      // CommonMark §2.4/§6.1：在 code span 之外，反斜線僅跳脫緊鄰的第一個反引號（如 `\``foo``），須僅前進 1 字元讓後方未跳脫尾段開啟 code span，且對 `\````...` 維持 O(1) 單步推進。
      return { tickLen: 1, closeStart: -1 };
    }
    let tickLen = 1;
    while (i + tickLen < end && text[i + tickLen] === '`') {
      tickLen += 1;
    }
    const runs = tickRunsByLen.get(tickLen);
    if (!runs) {
      return { tickLen, closeStart: -1 };
    }
    let ptr = tickPtrByLen.get(tickLen) ?? 0;
    while (ptr < runs.length && runs[ptr] <= i) {
      ptr += 1;
    }
    if (ptr < runs.length) {
      const closeStart = runs[ptr];
      tickPtrByLen.set(tickLen, ptr + 1);
      return { tickLen, closeStart };
    }
    tickPtrByLen.set(tickLen, runs.length);
    return { tickLen, closeStart: -1 };
  }

  return { matchCodeSpanAt };
}

function isAsciiLetter(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isAsciiAlphaNum(ch) {
  return isAsciiLetter(ch) || (ch >= '0' && ch <= '9');
}

function isHtmlTagWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n';
}

function isHtmlAttrNameStart(ch) {
  return isAsciiLetter(ch) || ch === '_' || ch === ':';
}

function isHtmlAttrNameChar(ch) {
  return isAsciiAlphaNum(ch) || ch === '_' || ch === '.' || ch === ':' || ch === '-';
}

// 單趟線性且支援引號內 `<` / `>` / 反引號 / `[` / `]` 與 `=\n` 的行內 HTML 開頭標籤掃描器（搭配 noCloseQuotes 記憶化防止未閉合引號退化成 O(n^2)）。
function scanInlineHtmlOpenTagAt(text, start, end, options = null) {
  if (start + 2 >= end || text[start] !== '<' || !isAsciiLetter(text[start + 1])) {
    return null;
  }
  const collectAttrs = options?.collectAttrs === true;
  const noCloseQuotes = options?.noCloseQuotes ?? null;
  const limit = Math.min(end, start + MAX_HTML_TAG_SCAN);
  let i = start + 2;
  while (i < limit && (isAsciiAlphaNum(text[i]) || text[i] === '-')) {
    i += 1;
  }
  const tagName = text.slice(start + 1, i).toLowerCase();
  const attrs = collectAttrs ? [] : null;
  let afterQuotedValue = false;

  while (i < limit) {
    let sawWs = false;
    while (i < limit && isHtmlTagWs(text[i])) {
      sawWs = true;
      i += 1;
    }
    if (i >= limit) return null;
    if (text[i] === '>') {
      return { tagName, endOffset: i + 1, attrs };
    }
    if (text[i] === '/') {
      if (i + 1 < limit && text[i + 1] === '>') {
        return { tagName, endOffset: i + 2, attrs };
      }
      return null;
    }
    if (!sawWs && !afterQuotedValue) return null;
    if (!isHtmlAttrNameStart(text[i])) return null;
    const nameStart = i;
    i += 1;
    while (i < limit && isHtmlAttrNameChar(text[i])) {
      i += 1;
    }
    const attrName = collectAttrs ? text.slice(nameStart, i).toLowerCase() : '';
    afterQuotedValue = false;

    let wsEnd = i;
    while (wsEnd < limit && isHtmlTagWs(text[wsEnd])) {
      wsEnd += 1;
    }
    if (wsEnd < limit && text[wsEnd] === '=') {
      let valStart = wsEnd + 1;
      while (valStart < limit && isHtmlTagWs(text[valStart])) {
        valStart += 1;
      }
      if (valStart >= limit) return null;
      const vch = text[valStart];
      if (vch === '"' || vch === '\'') {
        if (noCloseQuotes) {
          const missFrom = vch === '"' ? noCloseQuotes.dq : noCloseQuotes.sq;
          if (missFrom !== -1 && valStart >= missFrom) return null;
        }
        const closeQ = text.indexOf(vch, valStart + 1);
        if (closeQ === -1 || closeQ >= end) {
          if (noCloseQuotes) {
            if (vch === '"') noCloseQuotes.dq = valStart;
            else noCloseQuotes.sq = valStart;
          }
          return null;
        }
        if (closeQ >= limit) return null;
        if (attrs) {
          attrs.push({ name: attrName, value: text.slice(valStart + 1, closeQ) });
        }
        i = closeQ + 1;
        afterQuotedValue = true;
      } else {
        let valEnd = valStart;
        while (valEnd < limit) {
          const c = text[valEnd];
          if (isHtmlTagWs(c) || c === '"' || c === '\'' || c === '=' || c === '<' || c === '>' || c === '`') {
            break;
          }
          valEnd += 1;
        }
        if (valEnd === valStart) return null;
        if (attrs) {
          attrs.push({ name: attrName, value: text.slice(valStart, valEnd) });
        }
        i = valEnd;
      }
    }
  }
  return null;
}

// 在單一段落內以 O(pLen) 預先索引所有反引號區段與 `-->` 位置，徹底消除未閉合 `<!--` 或遞增反引號造成的 O(n^2) / O(n^1.5) 重複掃描。
function maskParagraphInlineLinear(text, pStart, pEnd, maskCodeSpans, collectedCodeSpans = null, baseOffset = 0) {
  // 先切出當前段落再搜尋 `<!--` 與反引號，防止檔案後方有註解或反引號時每個無害段落都重掃至檔尾。
  const para = text.slice(pStart, pEnd);
  const pLen = para.length;
  const firstComment = para.indexOf('<!--');
  const hasComment = firstComment !== -1;
  const firstTick = maskCodeSpans ? para.indexOf('`') : -1;
  const hasTick = firstTick !== -1;
  if (!hasComment && !hasTick) {
    return para;
  }

  // 共用段落跳脫遮罩：CommonMark 中 `\<!--` 的 `<` 已被反斜線跳脫為純文字，不可誤開啟行內 HTML 註解而遮蔽後續有效連結、指標或指令。
  const escMask = computeEscapedMaskRange(para, 0, pLen);
  const backtickMatcher = hasTick ? createBacktickMatcher(para, 0, pLen, escMask) : null;
  const commentClosers = [];
  if (hasComment) {
    let cPos = para.indexOf('-->', firstComment + 2);
    while (cPos !== -1) {
      commentClosers.push(cPos);
      cPos = para.indexOf('-->', cPos + 3);
    }
  }

  let closerIdx = 0;
  const noCloseQuotes = { dq: -1, sq: -1 };
  const chunks = [];
  let plainStart = 0;
  let i = 0;

  while (i < pLen) {
    const ch = para[i];

    if (backtickMatcher !== null && ch === '`') {
      const { tickLen, closeStart } = backtickMatcher.matchCodeSpanAt(i);
      if (closeStart !== -1) {
        if (collectedCodeSpans) {
          collectedCodeSpans.push({ offset: baseOffset + pStart + i, text: para.slice(i + tickLen, closeStart) });
        }
        if (i > plainStart) chunks.push(para.slice(plainStart, i));
        const spanEnd = closeStart + tickLen;
        chunks.push(blankPreservingNewlines(para, i, spanEnd));
        i = spanEnd;
        plainStart = i;
        continue;
      }
      i += tickLen;
      continue;
    }

    // CommonMark §6.1 / §6.6：行內 HTML 開頭標籤與 code span 同權由左至右掃描，跳過屬性引號內的反引號（如 title="it`s"）以免誤開幽靈 code span。
    if (ch === '<' && !(escMask !== null && escMask[i] === 1) && i + 2 < pLen && isAsciiLetter(para[i + 1])) {
      const htmlTag = scanInlineHtmlOpenTagAt(para, i, pLen, { noCloseQuotes });
      if (htmlTag !== null) {
        i = htmlTag.endOffset;
        continue;
      }
    }

    if (
      hasComment
      && ch === '<'
      && !(escMask !== null && escMask[i] === 1)
      && i + 3 < pLen
      && para[i + 1] === '!'
      && para[i + 2] === '-'
      && para[i + 3] === '-'
    ) {
      // CommonMark 0.31.2 §6.6 允許空自閉合註解 `<!-->`（`-->` 始於 i + 2）與 `<!--->`（始於 i + 3），用 + 4 會漏掉閉合而吞沒後續全文。
      while (closerIdx < commentClosers.length && commentClosers[closerIdx] < i + 2) {
        closerIdx += 1;
      }
      if (closerIdx < commentClosers.length) {
        const closeComment = commentClosers[closerIdx];
        if (i > plainStart) chunks.push(para.slice(plainStart, i));
        const commentEnd = closeComment + 3;
        chunks.push(blankPreservingNewlines(para, i, commentEnd));
        i = commentEnd;
        plainStart = i;
        continue;
      }
      // 本段落後續已無任何 `-->`，後續所有 `<!--` 也都會以 O(1) 判定未閉合而不重複掃描。
      i += 4;
      continue;
    }

    i += 1;
  }

  if (pLen > plainStart) {
    chunks.push(para.slice(plainStart, pLen));
  }
  return chunks.join('');
}

function advanceListIndentStack(line, info, listIndentStack, listQuoteDepth) {
  // 共用清單內容縮排堆疊，讓區塊遮罩與參考式連結定義對 `10.` 及巢狀清單維持完全一致的容器邊界。
  let nextQuoteDepth = listQuoteDepth;
  if (info.quoteDepth !== nextQuoteDepth) {
    listIndentStack.length = 0;
    nextQuoteDepth = info.quoteDepth;
  }
  if (info.afterQuotes.trim() !== '') {
    const quoteLeadSpaces = countLeadingSpaces(info.afterQuotes);
    while (listIndentStack.length > 0 && quoteLeadSpaces < listIndentStack[listIndentStack.length - 1]) {
      listIndentStack.pop();
    }
  }
  let markerStart = info.afterQuotesOffset;
  let peeledAnyList = false;
  let curListIndent = listIndentStack.length > 0 ? listIndentStack[listIndentStack.length - 1] : 0;
  while (listIndentStack.length < 64) {
    const rest = line.slice(markerStart);
    const lead = countLeadingSpaces(rest);
    const relOffset = peeledAnyList ? 0 : curListIndent;
    if (lead < relOffset || lead > relOffset + 3) break;
    const afterLead = rest.slice(lead);
    if (THEMATIC_BREAK_RE.test(afterLead)) break;
    const lm = /^(?:[-+*]|\d{1,9}[.)])([ \t]+)/.exec(afterLead);
    if (!lm) break;
    const markerAbsEnd = markerStart + lead + lm[0].length;
    curListIndent = markerAbsEnd - info.afterQuotesOffset;
    listIndentStack.push(curListIndent);
    markerStart = markerAbsEnd;
    peeledAnyList = true;
  }
  return {
    listQuoteDepth: nextQuoteDepth,
    listContentIndent: listIndentStack.length > 0 ? listIndentStack[listIndentStack.length - 1] : 0,
    markerStart,
    peeledAnyList,
  };
}

function maskTrailingHtmlComments(line, startOffset, quoteDepth) {
  // 同行閉合 `-->` 後若出現第二個未閉合 `<!--`，必須開啟 activeHtmlBlock 以避免後方圍欄漏遮罩。
  const parts = [];
  let pos = startOffset;
  let nextStart = line.indexOf('<!--', pos);
  while (nextStart !== -1) {
    let bs = 0;
    for (let k = nextStart - 1; k >= 0 && line[k] === '\\'; k -= 1) bs += 1;
    if (bs % 2 === 1) {
      parts.push(line.slice(pos, nextStart + 4));
      pos = nextStart + 4;
      nextStart = line.indexOf('<!--', pos);
      continue;
    }
    parts.push(line.slice(pos, nextStart));
    const nextClose = line.indexOf('-->', nextStart + 2);
    if (nextClose !== -1) {
      const nextEnd = nextClose + 3;
      parts.push(' '.repeat(nextEnd - nextStart));
      pos = nextEnd;
      nextStart = line.indexOf('<!--', pos);
    } else {
      parts.push(' '.repeat(line.length - nextStart));
      return { maskedLine: parts.join(''), openedHtmlBlock: { quoteDepth } };
    }
  }
  parts.push(line.slice(pos));
  return { maskedLine: parts.join(''), openedHtmlBlock: null };
}

function stripIndentedCodeIndent(afterQuotes, indentThreshold) {
  if (afterQuotes.trim() === '') return '';
  const spaces = countLeadingSpaces(afterQuotes);
  if (spaces >= indentThreshold) {
    return afterQuotes.slice(indentThreshold);
  }
  if (indentThreshold === 4) {
    const tm = /^ {0,3}\t/.exec(afterQuotes);
    if (tm) return afterQuotes.slice(tm[0].length);
  }
  return afterQuotes.slice(Math.min(spaces, indentThreshold));
}

export function maskMarkdownInternal(
  markdown,
  {
    maskCodeBlocks = true,
    maskInlineCode = true,
    collectedCodeSpans = null,
    collectedCodeBlocks = null,
    collectedCodeBlockLangs = null,
  } = {},
) {
  let source = normalizeNewlines(markdown);

  const fmEnd = findYamlFrontmatterEnd(source);
  if (fmEnd > 0) {
    source = blankPreservingNewlines(source, 0, fmEnd) + source.slice(fmEnd);
  }

  const rawLines = source.split('\n');
  const blockMaskedLines = [];
  // 標記圍欄與縮排程式碼區塊所在行：即使 maskCodeBlocks === false，也不可對程式碼區塊執行行內 `<!-- ... -->` 遮罩，避免把程式碼中的 HTML 註解字串誤清空。
  const codeBlockLineFlags = new Uint8Array(rawLines.length);
  let activeHtmlBlock = null;
  let activeFence = null;
  let activeIndentedCode = null;
  const listIndentStack = [];
  let listQuoteDepth = 0;
  let prevAllowsIndentedCode = true;

  const currentListIndent = () => (listIndentStack.length > 0 ? listIndentStack[listIndentStack.length - 1] : 0);

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const line = rawLines[lineIdx];
    const info = inspectLineContainers(line);

    if (info.quoteDepth !== listQuoteDepth) {
      listIndentStack.length = 0;
      listQuoteDepth = info.quoteDepth;
    }

    // 若離開外層 blockquote，區塊級 HTML 註解、圍欄與縮排程式碼區塊依 CommonMark 自動終止。
    if (activeHtmlBlock && info.quoteDepth < activeHtmlBlock.quoteDepth) {
      activeHtmlBlock = null;
      prevAllowsIndentedCode = true;
    }
    if (activeFence && info.quoteDepth < activeFence.quoteDepth) {
      activeFence = null;
      prevAllowsIndentedCode = true;
    }
    if (activeIndentedCode && info.quoteDepth < activeIndentedCode.quoteDepth) {
      activeIndentedCode = null;
      prevAllowsIndentedCode = true;
    }

    // 若離開清單項目容器（非空白行且縮排低於開啟圍欄時的清單內容縮排），清單內的圍欄依 CommonMark 自動終止，讓清單外的段落恢復解析。
    if (
      activeFence
      && activeFence.listIndent > 0
      && info.afterQuotes.trim() !== ''
      && countLeadingSpaces(info.afterQuotes) < activeFence.listIndent
    ) {
      activeFence = null;
      while (listIndentStack.length > 0 && countLeadingSpaces(info.afterQuotes) < currentListIndent()) {
        listIndentStack.pop();
      }
      prevAllowsIndentedCode = true;
    }

    if (activeHtmlBlock) {
      const closeIdx = line.indexOf('-->', info.afterQuotesOffset);
      if (closeIdx !== -1) {
        const maskEnd = closeIdx + 3;
        const tail = maskTrailingHtmlComments(line, maskEnd, info.quoteDepth);
        blockMaskedLines.push(' '.repeat(maskEnd) + tail.maskedLine);
        activeHtmlBlock = tail.openedHtmlBlock;
        prevAllowsIndentedCode = tail.openedHtmlBlock === null;
      } else {
        blockMaskedLines.push(' '.repeat(line.length));
      }
      continue;
    }

    if (activeFence) {
      const trimmedAfterQuotes = info.afterQuotes;
      const leadSpaces = countLeadingSpaces(trimmedAfterQuotes);
      codeBlockLineFlags[lineIdx] = 1;
      if (leadSpaces <= activeFence.maxCloseIndent) {
        const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmedAfterQuotes.slice(leadSpaces));
        if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
          activeFence = null;
          prevAllowsIndentedCode = true;
          blockMaskedLines.push(maskCodeBlocks ? ' '.repeat(line.length) : line);
          continue;
        }
      }
      // 直接收集剝除 blockquote 與圍欄縮排後的純內容行（排除開頭與結尾 ``` / ~~~ 圍欄行），避免 info string 被當作指令或引言 `>` 破壞 YAML 縮排。
      if (activeFence.block) {
        const stripCols = Math.min(leadSpaces, activeFence.stripIndent);
        activeFence.block.push({
          line: lineIdx + 1,
          text: trimmedAfterQuotes.slice(stripCols),
        });
      }
      blockMaskedLines.push(maskCodeBlocks ? ' '.repeat(line.length) : line);
      continue;
    }

    if (activeIndentedCode) {
      const indentThreshold = currentListIndent() + 4;
      const afterQ = info.afterQuotes;
      // CommonMark §2.2：Tab 僅等同 4 欄，位於縮排門檻 > 4 的清單項目內時不可無條件延續縮排程式碼區塊。
      if (
        afterQ.trim() === ''
        || countLeadingSpaces(afterQ) >= indentThreshold
        || (currentListIndent() === 0 && /^ {0,3}\t/.test(afterQ))
      ) {
        codeBlockLineFlags[lineIdx] = 1;
        if (activeIndentedCode.block) {
          activeIndentedCode.block.push({
            line: lineIdx + 1,
            text: stripIndentedCodeIndent(afterQ, indentThreshold),
          });
        }
        blockMaskedLines.push(maskCodeBlocks ? ' '.repeat(line.length) : line);
        continue;
      }
      activeIndentedCode = null;
      prevAllowsIndentedCode = true;
    }

    // 追蹤巢狀清單內容縮排堆疊，避免 >= 8 空白縮排的巢狀清單圍欄被誤判為段落內的反引號或漏遮罩後續內容。
    const listState = advanceListIndentStack(line, info, listIndentStack, listQuoteDepth);
    listQuoteDepth = listState.listQuoteDepth;
    const { markerStart, peeledAnyList, listContentIndent } = listState;
    if (peeledAnyList) {
      prevAllowsIndentedCode = false;
    }

    const maxBlockIndent = listContentIndent + 3;
    const candidateText = peeledAnyList ? line.slice(markerStart) : info.afterQuotes;
    const candidateOffset = peeledAnyList ? markerStart : info.afterQuotesOffset;
    const candidateSpaces = countLeadingSpaces(candidateText);
    const maxAllowedSpaces = peeledAnyList ? 3 : maxBlockIndent;

    // CommonMark Type 2 HTML 註解區塊優先於圍欄判斷，避免 HTML 註解內的 ``` 開出幽靈圍欄；起點 + 2 以支援 `<!-->` 與 `<!--->` 同行自閉合註解（CommonMark 0.31.2 §4.6）。
    if (candidateSpaces <= maxAllowedSpaces && candidateText.slice(candidateSpaces).startsWith('<!--')) {
      const commentStart = candidateOffset + candidateSpaces;
      const closeIdx = line.indexOf('-->', commentStart + 2);
      if (closeIdx !== -1) {
        const maskEnd = closeIdx + 3;
        const tail = maskTrailingHtmlComments(line, maskEnd, info.quoteDepth);
        blockMaskedLines.push(
          line.slice(0, commentStart) + ' '.repeat(maskEnd - commentStart) + tail.maskedLine,
        );
        if (tail.openedHtmlBlock) {
          activeHtmlBlock = tail.openedHtmlBlock;
        } else {
          prevAllowsIndentedCode = true;
        }
      } else {
        activeHtmlBlock = { quoteDepth: info.quoteDepth };
        blockMaskedLines.push(' '.repeat(line.length));
      }
      continue;
    }

    if (candidateSpaces <= maxAllowedSpaces) {
      const openMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(candidateText.slice(candidateSpaces));
      if (openMatch) {
        const fenceSeq = openMatch[1];
        const fenceInfo = openMatch[2];
        // CommonMark 規範：反引號圍欄的 info string 不得包含反引號，否則屬於單行行內 code span。
        if (!(fenceSeq[0] === '`' && fenceInfo.includes('`'))) {
          const trimmedInfo = fenceInfo.trim();
          const fenceLang = trimmedInfo === '' ? '' : trimmedInfo.split(/[ \t]/, 1)[0].toLowerCase();
          const block = collectedCodeBlocks ? [] : null;
          if (block) {
            collectedCodeBlocks.push(block);
            if (collectedCodeBlockLangs) collectedCodeBlockLangs.push(fenceLang);
          }
          activeFence = {
            char: fenceSeq[0],
            length: fenceSeq.length,
            quoteDepth: info.quoteDepth,
            maxCloseIndent: maxBlockIndent,
            listIndent: listContentIndent,
            stripIndent: (peeledAnyList ? markerStart - info.afterQuotesOffset : 0) + candidateSpaces,
            block,
          };
          codeBlockLineFlags[lineIdx] = 1;
          blockMaskedLines.push(maskCodeBlocks ? ' '.repeat(line.length) : line);
          continue;
        }
      }
    }

    // 頂層（或超過清單內容縮排 + 4）且前一行非一般段落延續時，遮罩 4 空白／Tab 縮排程式碼區塊。
    const indentCodeThreshold = listContentIndent + 4;
    if (
      prevAllowsIndentedCode
      && !peeledAnyList
      && info.afterQuotes.trim() !== ''
      && (countLeadingSpaces(info.afterQuotes) >= indentCodeThreshold || (listContentIndent === 0 && /^ {0,3}\t\S/.test(info.afterQuotes)))
    ) {
      const block = collectedCodeBlocks ? [] : null;
      if (block) {
        collectedCodeBlocks.push(block);
        if (collectedCodeBlockLangs) collectedCodeBlockLangs.push('');
        block.push({
          line: lineIdx + 1,
          text: stripIndentedCodeIndent(info.afterQuotes, indentCodeThreshold),
        });
      }
      activeIndentedCode = { quoteDepth: info.quoteDepth, block };
      codeBlockLineFlags[lineIdx] = 1;
      blockMaskedLines.push(maskCodeBlocks ? ' '.repeat(line.length) : line);
      continue;
    }

    if (info.afterQuotes.trim() === '') {
      prevAllowsIndentedCode = true;
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(info.afterQuotes) || THEMATIC_BREAK_RE.test(info.afterQuotes)) {
      listIndentStack.length = 0;
      prevAllowsIndentedCode = true;
    } else {
      prevAllowsIndentedCode = false;
    }

    blockMaskedLines.push(line);
  }

  const outLines = [];
  let segStartLine = 0;
  let globalOffset = 0;

  while (segStartLine < blockMaskedLines.length) {
    if (codeBlockLineFlags[segStartLine] === 1) {
      let segEndLine = segStartLine + 1;
      while (segEndLine < blockMaskedLines.length && codeBlockLineFlags[segEndLine] === 1) {
        segEndLine += 1;
      }
      for (let idx = segStartLine; idx < segEndLine; idx += 1) {
        outLines.push(blockMaskedLines[idx]);
        globalOffset += blockMaskedLines[idx].length + 1;
      }
      segStartLine = segEndLine;
      continue;
    }

    let segEndLine = segStartLine + 1;
    while (segEndLine < blockMaskedLines.length && codeBlockLineFlags[segEndLine] === 0) {
      segEndLine += 1;
    }
    const segJoined = blockMaskedLines.slice(segStartLine, segEndLine).join('\n');
    const ranges = splitParagraphRanges(segJoined);
    const segChunks = [];
    for (const [start, end, isBlankSep] of ranges) {
      if (isBlankSep) {
        segChunks.push(segJoined.slice(start, end));
      } else {
        segChunks.push(
          maskParagraphInlineLinear(segJoined, start, end, maskInlineCode, collectedCodeSpans, globalOffset),
        );
      }
    }
    outLines.push(segChunks.join(''));
    globalOffset += segJoined.length + 1;
    segStartLine = segEndLine;
  }
  return outLines.join('\n');
}

// 依 CommonMark 優先序遮罩 YAML frontmatter、區塊級 HTML 註解、fenced/indented 程式碼區塊、多反引號 inline code 與閉合行內 HTML 註解。
export function maskInactiveMarkdown(markdown) {
  return maskMarkdownInternal(markdown, { maskCodeBlocks: true, maskInlineCode: true });
}

function computeEscapedMaskRange(text, start, end) {
  // 先限制在 [start, end) 範圍內再找反斜線，避免掃過整個大檔案的剩餘區段。
  const local = start === 0 && end === text.length ? text : text.slice(start, end);
  const firstSlash = local.indexOf('\\');
  if (firstSlash === -1) {
    return null;
  }
  const mask = new Uint8Array(local.length);
  let escaped = false;
  for (let i = firstSlash; i < local.length; i += 1) {
    if (escaped) {
      mask[i] = 1;
      escaped = false;
      continue;
    }
    if (local[i] === '\\') {
      escaped = true;
    }
  }
  return mask;
}

function computeEscapedMask(text) {
  return computeEscapedMaskRange(text, 0, text.length) ?? new Uint8Array(text.length);
}

function unescapeCommonMarkPunctuation(value) {
  return value.replace(COMMONMARK_ESCAPED_PUNCT_RE, '$1');
}

const NAMED_HTML_CHAR_REFS = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

function decodeHtmlCharRefs(value) {
  // 解碼 CommonMark 字元參考（含 `&#NN;`、`&#xNN;` 與常見具名實體）；呼叫端須先以 stripRawQueryAndFragment 剝離未編碼的 `?` / `#`，避免 `foo&#35;bar.md` 解碼後被誤切成片段。
  return value.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/g, (full, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const cp = parseInt(body.slice(2), 16);
      return cp === 0 || cp > 0x10ffff ? '\uFFFD' : String.fromCodePoint(cp);
    }
    if (body.startsWith('#')) {
      const cp = Number(body.slice(1));
      return cp === 0 || cp > 0x10ffff ? '\uFFFD' : String.fromCodePoint(cp);
    }
    return NAMED_HTML_CHAR_REFS[body] ?? full;
  });
}

function parseLinkDestination(rawInsideParens) {
  const trimmed = rawInsideParens.trim();
  if (trimmed === '') return '';
  const escapedMask = computeEscapedMask(trimmed);
  if (trimmed.startsWith('<')) {
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '>' && escapedMask[i] === 0) {
        return trimmed.slice(1, i).trim();
      }
    }
    return '';
  }
  // 單趟線性跳脫位元遮罩剝離可選的 CommonMark link title，避免反斜線回溯並保留 `\ ` 跳脫空白。
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if ((ch === ' ' || ch === '\t' || ch === '\n') && escapedMask[i] === 0) {
      end = i;
      break;
    }
  }
  return trimmed.slice(0, end);
}

// 單趟 O(n) 同時建立 `[...]` 配對表與反斜線跳脫遮罩，完全消除逐字元往回數反斜線的二次方退化。
function buildBracketMatchMap(text) {
  const closeForOpen = new Int32Array(text.length).fill(-1);
  const escapedMask = new Uint8Array(text.length);
  const stack = [];
  const noCloseQuotes = { dq: -1, sq: -1 };
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escapedMask[i] = 1;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    // 跳過行內 HTML 開頭標籤（含引號內 `[` / `]`），避免 `<img alt="range (0, 1]">` 提早關閉外層連結標籤。
    if (ch === '<' && i + 2 < text.length && isAsciiLetter(text[i + 1])) {
      const htmlTag = scanInlineHtmlOpenTagAt(text, i, text.length, { noCloseQuotes });
      if (htmlTag !== null) {
        i = htmlTag.endOffset - 1;
        continue;
      }
    }
    if (ch === '[') {
      stack.push(i);
    } else if (ch === ']' && stack.length > 0) {
      closeForOpen[stack.pop()] = i;
    }
  }
  return { closeForOpen, escapedMask };
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLineNumber(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

function extractInlineMarkdownLinks(paragraph, paragraphStartOffset, lineStarts, results) {
  if (!paragraph.includes('[')) return;
  const { closeForOpen, escapedMask } = buildBracketMatchMap(paragraph);
  const ranges = [[0, paragraph.length]];

  while (ranges.length > 0) {
    const [rangeStart, rangeEnd] = ranges.pop();
    let pos = rangeStart;
    while (pos < rangeEnd) {
      const openBracket = paragraph.indexOf('[', pos);
      if (openBracket === -1 || openBracket >= rangeEnd) break;
      // 僅在 `[` 本身被跳脫（`\[`）時略過；`\![label](url)` 的 `[` 未被跳脫，仍是一般連結。
      if (escapedMask[openBracket] === 1) {
        pos = openBracket + 1;
        continue;
      }

      const closeBracket = closeForOpen[openBracket];
      if (closeBracket === -1 || closeBracket >= rangeEnd || closeBracket + 1 >= rangeEnd || paragraph[closeBracket + 1] !== '(') {
        pos = openBracket + 1;
        continue;
      }

      let parenDepth = 1;
      let cursor = closeBracket + 2;
      const maxDestEnd = Math.min(rangeEnd, cursor + MAX_LINK_DEST_SCAN);
      let atDestStart = true;
      let inAngle = false;
      let afterDestWhitespace = false;
      let afterClosedTitle = false;
      let titleQuote = null;
      let aborted = false;

      while (cursor < maxDestEnd && parenDepth > 0) {
        const c = paragraph[cursor];
        const isEsc = escapedMask[cursor] === 1;

        if (!isEsc) {
          if (titleQuote !== null) {
            // CommonMark §6.3：括號型連結標題 `(Title)` 內部不得出現未跳脫的 `(`。
            if (titleQuote === ')' && c === '(') {
              aborted = true;
              break;
            }
            if (c === titleQuote) {
              titleQuote = null;
              afterClosedTitle = true;
            }
          } else if (inAngle) {
            if (c === '<' || c === '\n') {
              aborted = true;
              break;
            }
            if (c === '>') {
              inAngle = false;
            }
          } else if (atDestStart) {
            if (c === ' ' || c === '\t' || c === '\n') {
              cursor += 1;
              continue;
            }
            atDestStart = false;
            if (c === '<') {
              inAngle = true;
              cursor += 1;
              continue;
            }
            if (c === ')') {
              parenDepth = 0;
              break;
            }
            if (c === '(') {
              parenDepth += 1;
            }
          } else if (afterClosedTitle) {
            if (c === ')') {
              parenDepth -= 1;
            } else if (c !== ' ' && c !== '\t' && c !== '\n') {
              aborted = true;
              break;
            }
          } else if (afterDestWhitespace) {
            if (c === ' ' || c === '\t' || c === '\n') {
              cursor += 1;
              continue;
            }
            if (c === ')') {
              parenDepth -= 1;
            } else if (c === '"' || c === '\'') {
              titleQuote = c;
              afterDestWhitespace = false;
            } else if (c === '(') {
              titleQuote = ')';
              afterDestWhitespace = false;
            } else {
              // CommonMark：未以 `<>` 包覆的目的地遇到空白後，若非 title 或結尾 `)`，即非合法行內連結。
              aborted = true;
              break;
            }
          } else if (c === ' ' || c === '\t' || c === '\n') {
            afterDestWhitespace = true;
          } else if (c === '(') {
            parenDepth += 1;
            if (parenDepth > MAX_LINK_PAREN_DEPTH) {
              aborted = true;
              break;
            }
          } else if (c === ')') {
            parenDepth -= 1;
          }
        } else {
          if (atDestStart) atDestStart = false;
          if (afterDestWhitespace || afterClosedTitle) {
            aborted = true;
            break;
          }
        }

        if (parenDepth === 0) break;
        cursor += 1;
      }

      if (!aborted && parenDepth === 0 && !inAngle && titleQuote === null) {
        if (openBracket + 1 < closeBracket) {
          ranges.push([openBracket + 1, closeBracket]);
        }
        const rawDest = paragraph.slice(closeBracket + 2, cursor);
        results.push({
          line: offsetToLineNumber(lineStarts, paragraphStartOffset + openBracket),
          rawTarget: parseLinkDestination(rawDest),
        });
        pos = cursor + 1;
      } else {
        pos = openBracket + 1;
      }
    }
  }
}

function scanTitleSegment(seg, startOffset, closeQ, isParen) {
  let escaped = false;
  for (let i = startOffset; i < seg.length; i += 1) {
    const ch = seg[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (isParen && ch === '(') {
      return 'invalid';
    }
    if (ch === closeQ) {
      // CommonMark §4.7：title 結束符號後方同行只能出現空格或 tab。
      return /^[ \t]*$/.test(seg.slice(i + 1)) ? 'closed' : 'invalid';
    }
  }
  return 'unclosed';
}

function inspectRefContinuationLine(line, expectedQuoteDepth, activeListIndent) {
  const info = inspectLineContainers(line);
  if (info.quoteDepth !== expectedQuoteDepth) return null;
  const afterQ = info.afterQuotes;
  if (afterQ.trim() === '') return null;
  if (countLeadingSpaces(afterQ) < activeListIndent) return null;
  const cand = afterQ.slice(activeListIndent);
  if (cand.trim() === '') return null;
  if (!THEMATIC_BREAK_RE.test(cand) && /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/.test(cand)) return null;
  return cand;
}

function isPermittedTitleContinuationLine(line, expectedQuoteDepth, activeListIndent = 0) {
  const cand = inspectRefContinuationLine(line, expectedQuoteDepth, activeListIndent);
  if (cand === null) return null;
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(cand)) return null;
  if (/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(cand)) return null;
  return cand;
}

function resolveMultilineCommonMarkTitle(lines, startLineIdx, rawTitleStart, expectedQuoteDepth, activeListIndent, noCloseCache) {
  const t = rawTitleStart.trimStart();
  if (t.length === 0) return { ok: false, endLineIdx: startLineIdx };
  const q = t[0];
  if (q !== '"' && q !== '\'' && q !== '(') return { ok: false, endLineIdx: startLineIdx };
  const closeQ = q === '(' ? ')' : q;
  const isParen = q === '(';

  const firstStatus = scanTitleSegment(t, 1, closeQ, isParen);
  if (firstStatus === 'closed') return { ok: true, endLineIdx: startLineIdx };
  if (firstStatus === 'invalid') return { ok: false, endLineIdx: startLineIdx };

  const cached = noCloseCache.get(closeQ);
  if (cached && cached.depth === expectedQuoteDepth && cached.listIndent === activeListIndent && startLineIdx < cached.untilLine) {
    return { ok: false, endLineIdx: startLineIdx };
  }

  // 逐行收集允許續接的 CommonMark title 行；若遇到中斷或 EOF 皆未出現結束符號，記錄快取確保全檔總掃描仍為 O(n)。
  for (let curIdx = startLineIdx + 1; curIdx < lines.length; curIdx += 1) {
    const cand = isPermittedTitleContinuationLine(lines[curIdx], expectedQuoteDepth, activeListIndent);
    if (cand === null) {
      noCloseCache.set(closeQ, { depth: expectedQuoteDepth, listIndent: activeListIndent, untilLine: curIdx });
      return { ok: false, endLineIdx: startLineIdx };
    }
    const status = scanTitleSegment(cand, 0, closeQ, isParen);
    if (status === 'closed') return { ok: true, endLineIdx: curIdx };
    if (status === 'invalid') return { ok: false, endLineIdx: startLineIdx };
  }

  noCloseCache.set(closeQ, { depth: expectedQuoteDepth, listIndent: activeListIndent, untilLine: lines.length });
  return { ok: false, endLineIdx: startLineIdx };
}

function parseRefDefinitionPrefix(raw) {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const esc = computeEscapedMask(trimmed);
  let dest = '';
  let afterIdx = trimmed.length;

  if (trimmed[0] === '<') {
    let closed = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (esc[i] === 0) {
        if (trimmed[i] === '<') return null;
        if (trimmed[i] === '>') {
          dest = trimmed.slice(1, i).trim();
          afterIdx = i + 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) return null;
  } else {
    let parenDepth = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
      if (esc[i] === 0) {
        const ch = trimmed[i];
        if (ch === ' ' || ch === '\t') {
          afterIdx = i;
          break;
        }
        if (ch === '(') {
          parenDepth += 1;
          if (parenDepth > MAX_LINK_PAREN_DEPTH) return null;
        } else if (ch === ')') {
          if (parenDepth === 0) return null;
          parenDepth -= 1;
        }
      }
    }
    if (parenDepth !== 0) return null;
    dest = trimmed.slice(0, afterIdx);
    if (dest === '') return null;
  }

  const rest = trimmed.slice(afterIdx);
  if (rest === '') return { target: dest, restTitle: '' };
  if (rest[0] !== ' ' && rest[0] !== '\t') return null;
  return { target: dest, restTitle: rest.trimStart() };
}

function parseRefDefinitionWithLines(lines, refLineIdx, raw, expectedQuoteDepth, activeListIndent, noCloseCache) {
  const parsed = parseRefDefinitionPrefix(raw);
  if (parsed === null) return null;
  if (parsed.restTitle === '') {
    return { target: parsed.target, hasInlineTitle: false, endLineIdx: refLineIdx };
  }
  const titleRes = resolveMultilineCommonMarkTitle(
    lines,
    refLineIdx,
    parsed.restTitle,
    expectedQuoteDepth,
    activeListIndent,
    noCloseCache,
  );
  if (!titleRes.ok) return null;
  return { target: parsed.target, hasInlineTitle: true, endLineIdx: titleRes.endLineIdx };
}

export function extractMarkdownLinks(markdown) {
  const masked = maskInactiveMarkdown(markdown);
  const lineStarts = buildLineStarts(masked);
  const results = [];

  // 逐段掃描行內連結，讓跨越換行的合法 CommonMark 連結（例如 `[multi](\nmissing.md\n)`）仍可正確提取並還原起始行號。
  for (const [pStart, pEnd, isBlankSep] of splitParagraphRanges(masked)) {
    if (isBlankSep) continue;
    extractInlineMarkdownLinks(masked.slice(pStart, pEnd), pStart, lineStarts, results);
  }

  const lines = masked.split('\n');
  const noCloseTitleCache = new Map();
  // 與 maskMarkdownInternal 共用清單縮排堆疊，確保 `10.` 與巢狀清單（>= 4 空白）內的參考式連結定義皆可提取。
  const listIndentStack = [];
  let listQuoteDepth = 0;
  // CommonMark 規範：參考式連結定義 `[label]: url` 只能出現在段落起點（含清單項目起點、空白行、標題、分隔線或前一筆定義之後）。
  let canOpenRefDef = true;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const lineNumber = lineIdx + 1;

    const containers = inspectLineContainers(line);
    const listState = advanceListIndentStack(line, containers, listIndentStack, listQuoteDepth);
    listQuoteDepth = listState.listQuoteDepth;
    if (listState.peeledAnyList) {
      canOpenRefDef = true;
    }
    const activeListIndent = listState.listContentIndent;
    const candidate = listState.peeledAnyList
      ? line.slice(listState.markerStart)
      : containers.afterQuotes.slice(Math.min(countLeadingSpaces(containers.afterQuotes), activeListIndent));
    if (candidate.trim() === '') {
      canOpenRefDef = true;
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(candidate) || THEMATIC_BREAK_RE.test(candidate)) {
      canOpenRefDef = true;
    } else if (canOpenRefDef) {
      const refMatch = /^ {0,3}\[(?!\^)([^\]]{1,512})\]:[ \t]*(.*)$/.exec(candidate);
      if (refMatch) {
        const sameLineRest = refMatch[2];
        if (sameLineRest.trim() !== '') {
          const parsedSame = parseRefDefinitionWithLines(
            lines,
            lineIdx,
            sameLineRest,
            containers.quoteDepth,
            activeListIndent,
            noCloseTitleCache,
          );
          if (parsedSame !== null) {
            results.push({ line: lineNumber, rawTarget: parsedSame.target });
            lineIdx = parsedSame.endLineIdx;
            if (!parsedSame.hasInlineTitle && lineIdx + 1 < lines.length) {
              const nextCand = isPermittedTitleContinuationLine(lines[lineIdx + 1], containers.quoteDepth, activeListIndent);
              if (nextCand !== null) {
                const nextTitleRes = resolveMultilineCommonMarkTitle(
                  lines,
                  lineIdx + 1,
                  nextCand,
                  containers.quoteDepth,
                  activeListIndent,
                  noCloseTitleCache,
                );
                if (nextTitleRes.ok) {
                  lineIdx = nextTitleRes.endLineIdx;
                }
              }
            }
            canOpenRefDef = true;
          } else {
            canOpenRefDef = false;
          }
        } else if (lineIdx + 1 < lines.length) {
          // CommonMark §4.7：同行冒號後為空時（如 `[ref]:\n  missing.md`），檢查相同 blockquote 與清單層級的下一行目的地與跨行標題。
          const nextCand = inspectRefContinuationLine(lines[lineIdx + 1], containers.quoteDepth, activeListIndent);
          if (
            nextCand !== null
            && !/^ {0,3}#{1,6}(?:[ \t]|$)/.test(nextCand)
            && !THEMATIC_BREAK_RE.test(nextCand)
            && !/^ {0,3}(?:=+|-+)[ \t]*$/.test(nextCand)
          ) {
            const parsedNext = parseRefDefinitionWithLines(
              lines,
              lineIdx + 1,
              nextCand,
              containers.quoteDepth,
              activeListIndent,
              noCloseTitleCache,
            );
            if (parsedNext !== null) {
              results.push({ line: lineNumber, rawTarget: parsedNext.target });
              lineIdx = parsedNext.endLineIdx;
              if (!parsedNext.hasInlineTitle && lineIdx + 1 < lines.length) {
                const nextTitleCand = isPermittedTitleContinuationLine(lines[lineIdx + 1], containers.quoteDepth, activeListIndent);
                if (nextTitleCand !== null) {
                  const nextTitleRes = resolveMultilineCommonMarkTitle(
                    lines,
                    lineIdx + 1,
                    nextTitleCand,
                    containers.quoteDepth,
                    activeListIndent,
                    noCloseTitleCache,
                  );
                  if (nextTitleRes.ok) {
                    lineIdx = nextTitleRes.endLineIdx;
                  }
                }
              }
              canOpenRefDef = true;
            } else {
              canOpenRefDef = false;
            }
          } else {
            canOpenRefDef = false;
          }
        } else {
          canOpenRefDef = false;
        }
      } else {
        canOpenRefDef = false;
      }
    }
  }

  // 使用共用引號感知掃描器解析 HTML 開頭標籤，正確涵蓋屬性引號內的 `>` / `<` / `` ` `` / `]` 與跨行 `=\n`，並同時跳過非連結標籤的屬性內容以免誤抽嵌套字串。
  const htmlEscMask = computeEscapedMaskRange(masked, 0, masked.length);
  const noCloseQuotes = { dq: -1, sq: -1 };
  let scanOffset = 0;
  let scanLine = 1;
  let htmlPos = 0;
  while (htmlPos < masked.length) {
    const lt = masked.indexOf('<', htmlPos);
    if (lt === -1) break;
    if ((htmlEscMask !== null && htmlEscMask[lt] === 1) || lt + 2 >= masked.length || !isAsciiLetter(masked[lt + 1])) {
      htmlPos = lt + 1;
      continue;
    }
    const tag = scanInlineHtmlOpenTagAt(masked, lt, masked.length, { collectAttrs: true, noCloseQuotes });
    if (tag === null) {
      htmlPos = lt + 1;
      continue;
    }
    while (scanOffset < lt) {
      if (masked[scanOffset] === '\n') scanLine += 1;
      scanOffset += 1;
    }
    if ((tag.tagName === 'a' || tag.tagName === 'img') && tag.attrs) {
      for (const attr of tag.attrs) {
        if (attr.name === 'href' || attr.name === 'src') {
          // 標記原始 HTML 屬性來源，避免後續套用 CommonMark 反斜線去跳脫而放行字面 `\` 斷鏈。
          results.push({ line: scanLine, rawTarget: attr.value.trim(), isHtml: true });
        }
      }
    }
    htmlPos = tag.endOffset;
  }

  return results;
}

// 先在未解碼字元參考前剝離真實的 URL `?query` 與 `#fragment`（跳過 `&#NN;` / `&#xHH;` 數值字元參考與 Markdown 的 `\#` / `\?` 跳脫），避免 `foo&#35;bar.md` 解碼後被 `.split('#')` 誤截斷成 `foo`。
function stripRawQueryAndFragment(rawTarget, honorBackslashEscapes = true) {
  const escMask = honorBackslashEscapes ? computeEscapedMaskRange(rawTarget, 0, rawTarget.length) : null;
  for (let i = 0; i < rawTarget.length; i += 1) {
    if (escMask !== null && escMask[i] === 1) continue;
    const ch = rawTarget[i];
    if (ch === '?') {
      return rawTarget.slice(0, i);
    }
    if (ch === '#') {
      if (
        i > 0
        && rawTarget[i - 1] === '&'
        && (escMask === null || escMask[i - 1] === 0)
        && /^#(?:[xX][0-9a-fA-F]{1,6}|\d{1,7});/.test(rawTarget.slice(i))
      ) {
        continue;
      }
      return rawTarget.slice(0, i);
    }
  }
  return rawTarget;
}

function getDirectoryEntrySet(dirAbs, dirEntriesCache) {
  let cached = dirEntriesCache.get(dirAbs);
  if (cached !== undefined) {
    return cached;
  }
  try {
    cached = new Set(readdirSync(dirAbs));
  } catch {
    cached = null;
  }
  dirEntriesCache.set(dirAbs, cached);
  return cached;
}

function checkRelativeLinksForFile({ rawRoot, rootReal, mdFile, dirEntriesCache = new Map(), findings, locale }) {
  const text = readRegularUtf8(mdFile.absPath);
  const extracted = extractMarkdownLinks(text);
  let checkedCount = 0;

  for (const item of extracted) {
    const rawTarget = item.rawTarget.trim();
    if (rawTarget === '') {
      checkedCount += 1;
      pushFinding(findings, {
        code: 'BROKEN_RELATIVE_LINK',
        messageKey: 'emptyLinkDest',
        path: mdFile.relPath,
        line: item.line,
      }, locale);
      continue;
    }

    if (rawTarget.startsWith('#')) {
      continue;
    }

    // 先以字元參考（非 HTML 連結另含 CommonMark 反斜線還原）後的值檢測協定，避免 HTML 的 `https\://` 被誤放行。
    const isHtml = Boolean(item.isHtml);
    const decodedProbe = decodeHtmlCharRefs(rawTarget);
    const schemeProbe = (isHtml ? decodedProbe : unescapeCommonMarkPunctuation(decodedProbe)).trim();
    if (/^\/\/[^/\s]/.test(schemeProbe)) {
      continue;
    }

    if (/^file:/i.test(schemeProbe)) {
      checkedCount += 1;
      pushFinding(findings, {
        code: 'BROKEN_RELATIVE_LINK',
        messageKey: 'fileUriLink',
        path: mdFile.relPath,
        line: item.line,
        params: { target: rawTarget },
      }, locale);
      continue;
    }

    if (URI_SCHEME_RE.test(schemeProbe)) {
      continue;
    }

    checkedCount += 1;

    if (rawTarget.includes('\0')) {
      pushFinding(findings, {
        code: 'LINK_PATH_TRAVERSAL',
        messageKey: 'rawNulInLink',
        path: mdFile.relPath,
        line: item.line,
      }, locale);
      continue;
    }

    const withoutAnchorRaw = stripRawQueryAndFragment(rawTarget, !isHtml).trim();
    if (withoutAnchorRaw === '') {
      continue;
    }

    const htmlDecodedTarget = decodeHtmlCharRefs(withoutAnchorRaw).trim();
    if (htmlDecodedTarget === '') {
      continue;
    }

    // 僅針對 Markdown 連結還原 CommonMark 標點反斜線跳脫（如 `foo\(1\).md` -> `foo(1).md`）；HTML 屬性保留字面 `\` 交由後方拒絕。
    const unescapedTarget = isHtml ? htmlDecodedTarget : unescapeCommonMarkPunctuation(htmlDecodedTarget);

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(unescapedTarget);
    } catch {
      pushFinding(findings, {
        code: 'BROKEN_RELATIVE_LINK',
        messageKey: 'malformedPercentLink',
        path: mdFile.relPath,
        line: item.line,
        params: { target: rawTarget },
      }, locale);
      continue;
    }

    if (decodedPath.includes('\0')) {
      pushFinding(findings, {
        code: 'LINK_PATH_TRAVERSAL',
        messageKey: 'decodedNulInLink',
        path: mdFile.relPath,
        line: item.line,
      }, locale);
      continue;
    }

    // 拒絕原始或解碼後的反斜線（POSIX 與 GitHub 不把 `\` 視為路徑分隔符號）；若等同越界或絕對路徑則維持 LINK_PATH_TRAVERSAL 分類。
    if (decodedPath.includes('\\')) {
      const slashProbe = decodedPath.replace(/\\/g, '/');
      const escapesRoot = slashProbe.startsWith('/') || !isWithinRoot(rawRoot, resolve(dirname(mdFile.absPath), slashProbe));
      pushFinding(findings, {
        code: escapesRoot ? 'LINK_PATH_TRAVERSAL' : 'BROKEN_RELATIVE_LINK',
        messageKey: slashProbe.startsWith('/') ? 'absoluteLinkPath' : escapesRoot ? 'linkEscapesRoot' : 'missingLinkTarget',
        path: mdFile.relPath,
        line: item.line,
        params: { target: rawTarget },
      }, locale);
      continue;
    }

    if (decodedPath.startsWith('/')) {
      pushFinding(findings, {
        code: 'LINK_PATH_TRAVERSAL',
        messageKey: 'absoluteLinkPath',
        path: mdFile.relPath,
        line: item.line,
        params: { target: rawTarget },
      }, locale);
      continue;
    }

    // 逐步走訪原始 `/` 片段而不先呼叫 resolve()，防止 `symlink/../`、`missing/../` 或 `WRONG_CASE/../` 被詞法摺疊而誤放行，同時擋下 IGNORED_DIRS 與一般檔案尾隨斜線。
    const hasTrailingSlash = decodedPath.endsWith('/');
    const rawSegments = decodedPath.split('/');
    let cursorAbs = dirname(mdFile.absPath);
    let lastStat = null;
    let failed = false;

    for (let sIdx = 0; sIdx < rawSegments.length; sIdx += 1) {
      const seg = rawSegments[sIdx];
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        const parentAbs = dirname(cursorAbs);
        if (parentAbs === cursorAbs || !isWithinRoot(rawRoot, parentAbs)) {
          pushFinding(findings, {
            code: 'LINK_PATH_TRAVERSAL',
            messageKey: 'linkEscapesRoot',
            path: mdFile.relPath,
            line: item.line,
            params: { target: rawTarget },
          }, locale);
          failed = true;
          break;
        }
        cursorAbs = parentAbs;
        lastStat = null;
        continue;
      }

      const parentEntries = getDirectoryEntrySet(cursorAbs, dirEntriesCache);
      if (parentEntries === null || !parentEntries.has(seg)) {
        pushFinding(findings, {
          code: 'BROKEN_RELATIVE_LINK',
          messageKey: 'missingLinkTarget',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        failed = true;
        break;
      }

      if (IGNORED_DIRS.has(seg)) {
        pushFinding(findings, {
          code: 'BROKEN_RELATIVE_LINK',
          messageKey: 'missingLinkTarget',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        failed = true;
        break;
      }

      const nextAbs = join(cursorAbs, seg);
      let st;
      try {
        st = lstatSync(nextAbs);
      } catch {
        pushFinding(findings, {
          code: 'BROKEN_RELATIVE_LINK',
          messageKey: 'missingLinkTarget',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        failed = true;
        break;
      }

      if (st.isSymbolicLink()) {
        let targetEscapes = false;
        try {
          const resolvedSym = realpathSync(nextAbs);
          targetEscapes = !isWithinRoot(rootReal, resolvedSym);
        } catch {
          targetEscapes = false;
        }
        pushFinding(findings, {
          code: targetEscapes ? 'LINK_PATH_TRAVERSAL' : 'BROKEN_RELATIVE_LINK',
          messageKey: targetEscapes ? 'symlinkEscapesRoot' : 'symlinkLinkBlocked',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        failed = true;
        break;
      }

      let hasMoreSegments = false;
      for (let restIdx = sIdx + 1; restIdx < rawSegments.length; restIdx += 1) {
        if (rawSegments[restIdx] !== '') {
          hasMoreSegments = true;
          break;
        }
      }
      if ((hasMoreSegments || hasTrailingSlash) && !st.isDirectory()) {
        pushFinding(findings, {
          code: 'BROKEN_RELATIVE_LINK',
          messageKey: 'missingLinkTarget',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        failed = true;
        break;
      }
      cursorAbs = nextAbs;
      lastStat = st;
    }

    if (!failed) {
      if (!isWithinRoot(rawRoot, cursorAbs)) {
        pushFinding(findings, {
          code: 'LINK_PATH_TRAVERSAL',
          messageKey: 'linkEscapesRoot',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
        continue;
      }
      const targetReal = realpathSync(cursorAbs);
      if (!isWithinRoot(rootReal, targetReal)) {
        pushFinding(findings, {
          code: 'LINK_PATH_TRAVERSAL',
          messageKey: 'resolvedEscapesRoot',
          path: mdFile.relPath,
          line: item.line,
          params: { target: rawTarget },
        }, locale);
      }
    }
  }

  return checkedCount;
}

function hasNavigationHeader(fileObj) {
  const ext = extname(fileObj.relPath).toLowerCase();
  const text = readRegularUtf8(fileObj.absPath);
  let slice = text;

  if (ext === '.md') {
    const fmEnd = findYamlFrontmatterEnd(slice);
    if (fmEnd > 0) {
      slice = slice.slice(fmEnd);
    }
  }

  const headLines = slice.split('\n').slice(0, 10).join('\n');
  return headLines.includes('檔案用途：');
}

function checkNavigationHeaders(files, findings, locale) {
  let checked = 0;
  for (const fileObj of files) {
    const ext = extname(fileObj.relPath).toLowerCase();
    if (!HEADER_CHECK_EXTENSIONS.has(ext)) continue;
    if (LICENSE_BASENAME_RE.test(basename(fileObj.relPath))) continue;

    checked += 1;
    if (!hasNavigationHeader(fileObj)) {
      const exampleHeader = ext === '.md'
        ? '<!-- 檔案用途：...；所在層：...；主要關聯：...。 -->'
        : '/* 檔案用途：...；所在層：...；主要關聯：...。 */';
      pushFinding(findings, {
        code: 'MISSING_NAVIGATION_HEADER',
        messageKey: 'missingNavHeader',
        path: fileObj.relPath,
        line: 1,
        params: { ext, exampleHeader },
      }, locale);
    }
  }
  return checked;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await',
  'in', 'instanceof', 'new', 'of', 'else', 'do',
]);

const STATEMENT_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function stripTsCommentsAndStrings(tsSource) {
  // 單趟線性剝離註解、字串、樣板字串（追蹤 `${...}` 巢狀大括號）與表達式位置的正則字面值（含 `if (...) /.../`，避免 `/"/` 吞沒後續測試定義）。
  const chunks = [];
  const len = tsSource.length;
  const modeStack = [{ kind: 'code', braceDepth: 0, parenStack: [], prevWord: '', afterDot: false }];
  let canStartRegex = true;
  let i = 0;

  while (i < len) {
    const top = modeStack[modeStack.length - 1];
    const ch = tsSource[i];

    if (top.kind === 'template') {
      if (ch === '\\' && i + 1 < len) {
        if (tsSource[i + 1] === '\n') chunks.push('\n');
        i += 2;
        continue;
      }
      if (ch === '$' && i + 1 < len && tsSource[i + 1] === '{') {
        chunks.push('(');
        modeStack.push({ kind: 'code', braceDepth: 0, parenStack: [], prevWord: '', afterDot: false, closesTemplate: true });
        canStartRegex = true;
        i += 2;
        continue;
      }
      if (ch === '\n') chunks.push('\n');
      if (ch === '`') {
        modeStack.pop();
        chunks.push(' ');
        canStartRegex = false;
      }
      i += 1;
      continue;
    }

    const next = i + 1 < len ? tsSource[i + 1] : '';

    if (ch === '/' && next === '/') {
      while (i < len && tsSource[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(tsSource[i] === '*' && tsSource[i + 1] === '/')) {
        if (tsSource[i] === '\n') chunks.push('\n');
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inCharClass = false;
      let closed = false;
      while (j < len) {
        const rch = tsSource[j];
        if (rch === '\n') break;
        if (rch === '\\') {
          if (j + 1 < len && tsSource[j + 1] === '\n') break;
          j += 2;
          continue;
        }
        if (rch === '[') {
          inCharClass = true;
        } else if (rch === ']') {
          inCharClass = false;
        } else if (rch === '/' && !inCharClass) {
          j += 1;
          while (j < len && /[a-zA-Z]/.test(tsSource[j])) j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        chunks.push(' ');
        canStartRegex = false;
        top.prevWord = '';
        top.afterDot = false;
        i = j;
        continue;
      }
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      chunks.push(' ');
      i += 1;
      while (i < len) {
        if (tsSource[i] === '\\') {
          if (tsSource[i + 1] === '\n') chunks.push('\n');
          i += 2;
          continue;
        }
        if (tsSource[i] === '\n') chunks.push('\n');
        if (tsSource[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      canStartRegex = false;
      top.prevWord = '';
      top.afterDot = false;
      continue;
    }
    if (ch === '`') {
      chunks.push(' ');
      top.prevWord = '';
      top.afterDot = false;
      modeStack.push({ kind: 'template', braceDepth: 0, parenStack: [], prevWord: '', afterDot: false });
      i += 1;
      continue;
    }
    if (ch === '{') {
      top.braceDepth += 1;
      chunks.push(ch);
      canStartRegex = true;
      top.prevWord = '';
      top.afterDot = false;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (top.closesTemplate && top.braceDepth === 0) {
        modeStack.pop();
        chunks.push(')');
        i += 1;
        continue;
      }
      if (top.braceDepth > 0) top.braceDepth -= 1;
      chunks.push(ch);
      canStartRegex = true;
      top.prevWord = '';
      top.afterDot = false;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      chunks.push(ch);
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const startWord = i;
      i += 1;
      while (i < len && /[\w$]/.test(tsSource[i])) i += 1;
      const word = tsSource.slice(startWord, i);
      chunks.push(word);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      if (top.afterDot) {
        top.prevWord = '';
        top.afterDot = false;
      } else {
        // 支援 `for await (...)` 與 `if/while/for/with (...)` 後方直接出現正則字面值。
        top.prevWord = word === 'await' && top.prevWord === 'for' ? 'for' : word;
      }
      continue;
    }
    if (/\d/.test(ch)) {
      const startNum = i;
      i += 1;
      while (i < len && /[\w.]/.test(tsSource[i])) i += 1;
      chunks.push(tsSource.slice(startNum, i));
      canStartRegex = false;
      top.prevWord = '';
      top.afterDot = false;
      continue;
    }
    if (ch === '(') {
      top.parenStack.push(STATEMENT_HEADER_KEYWORDS.has(top.prevWord));
      chunks.push(ch);
      canStartRegex = true;
      top.prevWord = '';
      top.afterDot = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      chunks.push(ch);
      canStartRegex = top.parenStack.length > 0 ? top.parenStack.pop() : false;
      top.prevWord = '';
      top.afterDot = false;
      i += 1;
      continue;
    }
    if (ch === ']') {
      chunks.push(ch);
      canStartRegex = false;
      top.prevWord = '';
      top.afterDot = false;
      i += 1;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      chunks.push(ch, next);
      canStartRegex = false;
      top.prevWord = '';
      top.afterDot = false;
      i += 2;
      continue;
    }
    chunks.push(ch);
    canStartRegex = true;
    top.prevWord = '';
    top.afterDot = ch === '.';
    i += 1;
  }
  return chunks.join('');
}

function countExecutableTestCalls(tsSource) {
  const cleaned = stripTsCommentsAndStrings(tsSource);
  // 排除 `.skip`/`.todo`（非可執行測試）、屬性呼叫與 `function test()` 宣告，並以 O(1) 往回檢查取代全檔前綴切片。
  const testCallRe = /(?:^|[^\w$.])(?:test|it)(?:\s*\.\s*(?:each|only))?\s*\(/g;
  let count = 0;
  let m;
  while ((m = testCallRe.exec(cleaned)) !== null) {
    const prefixOffset = /^[^\w$.]/.test(m[0]) ? 1 : 0;
    let b = m.index + prefixOffset - 1;
    let sawWs = false;
    while (b >= 0 && (cleaned[b] === ' ' || cleaned[b] === '\t' || cleaned[b] === '\n' || cleaned[b] === '\r')) {
      sawWs = true;
      b -= 1;
    }
    if (sawWs && b >= 7 && cleaned.slice(b - 7, b + 1) === 'function') {
      const prevChar = b - 8 >= 0 ? cleaned[b - 8] : '';
      if (!prevChar || !/[\w$]/.test(prevChar)) continue;
    }
    count += 1;
  }
  return count;
}

function parseDigits(raw) {
  return Number(raw.replace(/,/g, ''));
}

function parseAuthoritativeBenchmark(benchFile, testFile, findings, locale) {
  const rawContent = readRegularUtf8(benchFile.absPath);
  const masked = maskInactiveMarkdown(rawContent);
  const lines = masked.split('\n');
  // 僅遮罩 HTML 註解與圍欄／縮排區塊、保留行內反引號以比對驗證摘要，避免同一行夾帶 `<!-- \`374\` cases ... -->` 被誤判為啟用引用。
  const commentAndBlockMaskedLines = maskMarkdownInternal(rawContent, {
    maskCodeBlocks: true,
    maskInlineCode: false,
  }).split('\n');
  let latestWave = null;

  // 無條件記錄最後一輪 Wave 結果，避免最新一輪出現未全過（如 380/382）時退回舊輪次而誤判通過（fail-open）。
  const resultLineRe = /\b(?:full\s+regression\s+)?result:\s*\*\*(\d[\d,]{0,15})\/(\d[\d,]{0,15})\*\*/i;
  const verificationCiteRe = /`(\d[\d,]{0,15})`(?:\s+[A-Za-z0-9-]+){0,3}\s+cases\s+in\s+`tests\/unit\/adversarial-benchmark\.test\.ts`/;
  const verificationLines = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const m = resultLineRe.exec(lines[idx]);
    if (m) {
      latestWave = {
        passed: parseDigits(m[1]),
        total: parseDigits(m[2]),
        line: idx + 1,
      };
    }
  }

  for (let idx = 0; idx < commentAndBlockMaskedLines.length; idx += 1) {
    const vm = verificationCiteRe.exec(commentAndBlockMaskedLines[idx]);
    if (vm) {
      verificationLines.push({ count: parseDigits(vm[1]), line: idx + 1 });
    }
  }

  if (latestWave === null) {
    pushFinding(findings, {
      code: 'ORPHAN_DOC_METRIC',
      messageKey: 'missingBenchWaveResult',
      path: benchFile.relPath,
      line: 1,
    }, locale);
    return null;
  }

  // 零題基準（例如 0/0）不構成有效通過證據，必須連同 passed !== total 一併 fail-closed。
  if (latestWave.total <= 0 || latestWave.passed !== latestWave.total) {
    pushFinding(findings, {
      code: 'BENCHMARK_COUNT_DRIFT',
      messageKey: 'incompleteLatestWave',
      path: benchFile.relPath,
      line: latestWave.line,
      params: { passed: latestWave.passed, total: latestWave.total },
    }, locale);
  }

  const latestTotal = latestWave.total;

  for (const v of verificationLines) {
    if (v.count !== latestTotal) {
      pushFinding(findings, {
        code: 'ORPHAN_DOC_METRIC',
        messageKey: 'verificationCiteDrift',
        path: benchFile.relPath,
        line: v.line,
        params: { count: v.count, latestTotal, waveLine: latestWave.line },
      }, locale);
    }
  }

  // 只要權威基準文件存在最新輪次，即無條件要求對應測試檔存在，避免引用措辭微調導致缺檔 fail-open。
  if (!testFile) {
    pushFinding(findings, {
      code: 'ORPHAN_DOC_METRIC',
      messageKey: 'missingBenchTestFile',
      path: benchFile.relPath,
      line: verificationLines[0]?.line ?? latestWave.line,
    }, locale);
  } else {
    const actualTestCalls = countExecutableTestCalls(readRegularUtf8(testFile.absPath));
    if (actualTestCalls === 0) {
      pushFinding(findings, {
        code: 'ORPHAN_DOC_METRIC',
        messageKey: 'emptyBenchTestSuite',
        path: testFile.relPath,
        line: 1,
        params: { latestTotal },
      }, locale);
    }
  }

  return latestTotal;
}

// 限制數字長度 `{1,16}` 與間距上限 `{0,240}`，支援千分位逗號與多位數輪次，避免超長連續數字字串觸發二次方回溯。
function isHistoricalBenchmarkClause(clauseText, docLocale) {
  if (docLocale === 'zh') {
    if (/(?:一路修補至|修補至|目前達|累計達)[ \t]{0,16}\*{0,2}[ \t]{0,16}\d[\d,]{0,15}\/\d[\d,]{0,15}/.test(clauseText)) return false;
    if (clauseText.includes('全數通過') && /\d[\d,]{0,15}\/\d[\d,]{0,15}[^，、；。]{0,240}全數通過/.test(clauseText)) return false;
    return /(?:第[ \t]{0,4}[1-9]\d{0,2}(?:[ \t]{0,4}[/／–-][ \t]{0,4}[1-9]\d{0,2})?[ \t]{0,4}(?:輪|波)|(?:Round|Wave)s?[ \t]{1,4}[1-9]\d{0,2})/i.test(clauseText);
  }
  if (/\b(?:up[ \t]+to|currently|now|reaching)[ \t]{1,16}\*{0,2}\d[\d,]{0,15}\/\d[\d,]{0,15}/i.test(clauseText)) return false;
  if (/passing[ \t]+adversarial/i.test(clauseText) && /\d[\d,]{0,15}\/\d[\d,]{0,15}(?:[^,;.]|(?<=\d),(?=\d)){0,240}\bpassing[ \t]+adversarial\b/i.test(clauseText)) {
    return false;
  }
  return /\b(?:Round|Wave)s?[ \t]{1,4}[1-9]\d{0,2}(?:[ \t]{0,4}[/–-][ \t]{0,4}[1-9]\d{0,2})?\b/i.test(clauseText);
}

function checkReadmeBenchmarkClaims({ readmeFile, docLocale, authoritativeTotal, findings, locale }) {
  const rawText = readRegularUtf8(readmeFile.absPath);
  const maskedText = maskInactiveMarkdown(rawText);
  const maskedLines = maskedText.split('\n');

  const badgeRe = /img\.shields\.io\/badge\/adversarial(?:%20|[+_ -])benchmark-(\d[\d,]{0,15})(?:%2F|\/)(\d[\d,]{0,15})/ig;
  const headingRe = docLocale === 'zh'
    ? /^(#{1,6})[ \t]*經過[ \t]*(\d[\d,]{0,15})\+?[ \t]*題紅藍對抗/
    : /^(#{1,6})[ \t]+Hardened Against[ \t]+(\d[\d,]{0,15})\+?[ \t]+Adversarial\b/i;

  let sawBadge = false;
  let firstBadgeLine = 1;

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const activeLine = maskedLines[idx];
    if (activeLine.trim() === '') continue;
    badgeRe.lastIndex = 0;
    let bm;
    // 僅比對已遮罩的行內／註解文字（保留欄位位移），防止註解或行內反引號內的徽章在同一行有其他文字時被誤報。
    while ((bm = badgeRe.exec(activeLine)) !== null) {
      if (!sawBadge) {
        sawBadge = true;
        firstBadgeLine = idx + 1;
      }
      const left = parseDigits(bm[1]);
      const right = parseDigits(bm[2]);
      if (authoritativeTotal === null) {
        pushFinding(findings, {
          code: 'ORPHAN_DOC_METRIC',
          messageKey: 'unbackedBadge',
          path: readmeFile.relPath,
          line: idx + 1,
          params: { left, right },
        }, locale);
      } else if (left !== authoritativeTotal || right !== authoritativeTotal) {
        pushFinding(findings, {
          code: 'BENCHMARK_COUNT_DRIFT',
          messageKey: 'badgeDrift',
          path: readmeFile.relPath,
          line: idx + 1,
          params: { left, right, total: authoritativeTotal },
        }, locale);
      }
    }
  }

  let sawHeading = false;

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const hm = headingRe.exec(maskedLines[idx]);
    if (!hm) continue;

    sawHeading = true;
    const headingLevel = hm[1].length;
    const headingCount = parseDigits(hm[2]);
    const headingLine = idx + 1;

    if (authoritativeTotal === null) {
      pushFinding(findings, {
        code: 'ORPHAN_DOC_METRIC',
        messageKey: 'unbackedHeading',
        path: readmeFile.relPath,
        line: headingLine,
        params: { count: headingCount },
      }, locale);
      continue;
    }

    if (headingCount !== authoritativeTotal) {
      pushFinding(findings, {
        code: 'BENCHMARK_COUNT_DRIFT',
        messageKey: 'headingCountDrift',
        path: readmeFile.relPath,
        line: headingLine,
        params: { count: headingCount, total: authoritativeTotal },
      }, locale);
    }

    let endIdx = maskedLines.length;
    for (let scan = idx + 1; scan < maskedLines.length; scan += 1) {
      const nextHeading = /^(#{1,6})[ \t]+\S/.exec(maskedLines[scan]);
      if (nextHeading && nextHeading[1].length <= headingLevel) {
        endIdx = scan;
        break;
      }
    }

    let sawAuthoritativeRatio = false;
    let firstBodyLine = headingLine;

    for (let bodyIdx = idx + 1; bodyIdx < endIdx; bodyIdx += 1) {
      const bodyLine = maskedLines[bodyIdx];
      if (bodyLine.trim() === '') continue;
      if (firstBodyLine === headingLine) firstBodyLine = bodyIdx + 1;

      // 僅在非數字之間的 ASCII 逗號切分子句，避免把 `1,024/1,024` 千分位數字切碎而誤報或漏報。
      const clauses = docLocale === 'zh'
        ? bodyLine.split(/(?<!\d),(?!\d)|[，、；：;]+/)
        : bodyLine.split(/(?<!\d),(?!\d)|[;:]+/);

      for (const clause of clauses) {
        let historicalChecked = false;
        let isHistorical = false;
        const ratioRe = /\b(\d[\d,]{0,15})\/(\1)\b/g;
        let rm;
        while ((rm = ratioRe.exec(clause)) !== null) {
          const val = parseDigits(rm[1]);
          if (val === authoritativeTotal) {
            sawAuthoritativeRatio = true;
          } else {
            if (!historicalChecked) {
              isHistorical = isHistoricalBenchmarkClause(clause, docLocale);
              historicalChecked = true;
            }
            if (!isHistorical) {
              pushFinding(findings, {
                code: 'BENCHMARK_COUNT_DRIFT',
                messageKey: 'proseRatioDrift',
                path: readmeFile.relPath,
                line: bodyIdx + 1,
                params: { val, total: authoritativeTotal },
              }, locale);
            }
          }
        }
      }
    }

    if (!sawAuthoritativeRatio) {
      pushFinding(findings, {
        code: 'BENCHMARK_COUNT_DRIFT',
        messageKey: 'missingAuthoritativeRatio',
        path: readmeFile.relPath,
        line: firstBodyLine,
        params: { total: authoritativeTotal },
      }, locale);
    }
  }

  if (sawBadge && !sawHeading && authoritativeTotal !== null) {
    const expectedHeading = docLocale === 'zh'
      ? `## 經過 ${authoritativeTotal} 題紅藍對抗與良性對照淬鍊`
      : `## Hardened Against ${authoritativeTotal} Adversarial & Control Cases`;
    pushFinding(findings, {
      code: 'BENCHMARK_COUNT_DRIFT',
      messageKey: 'badgeWithoutHeading',
      path: readmeFile.relPath,
      line: firstBadgeLine,
      params: { expectedHeading },
    }, locale);
  }
}

function isValidEmpiricalSummary(empiricalSummary) {
  const totalPrs = empiricalSummary?.studyScope?.totalMergedPrs;
  const agg = empiricalSummary?.aggregate;
  if (!Number.isInteger(totalPrs) || totalPrs <= 0 || !agg || typeof agg !== 'object') {
    return false;
  }
  const requiredFields = [
    'flaggedExcludingChecks',
    'cleanExcludingChecks',
    'flaggedMerged',
    'cleanMerged',
    'unresolvedThreadsPrs',
    'approvedWithUnresolvedThreads',
  ];
  return requiredFields.every((field) => Number.isInteger(agg[field]) && agg[field] >= 0);
}

function findEmpiricalCalloutLine(maskedLines) {
  let blockStart = -1;
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    if (maskedLines[idx].trimStart().startsWith('>')) {
      if (blockStart === -1) blockStart = idx;
    } else if (blockStart !== -1) {
      for (let k = blockStart; k < idx; k += 1) {
        if (maskedLines[k].includes('empirical-150-audit.md')) {
          return k + 1;
        }
      }
      blockStart = -1;
    }
  }
  if (blockStart !== -1) {
    for (let k = blockStart; k < maskedLines.length; k += 1) {
      if (maskedLines[k].includes('empirical-150-audit.md')) {
        return k + 1;
      }
    }
  }
  return 0;
}

function hasEmpiricalCalloutBlock(maskedLines) {
  return findEmpiricalCalloutLine(maskedLines) > 0;
}

function checkEmpiricalCalloutDrift({ readmeFile, empiricalSummary, findings, locale }) {
  const maskedLines = maskInactiveMarkdown(readRegularUtf8(readmeFile.absPath)).split('\n');
  if (!isValidEmpiricalSummary(empiricalSummary)) {
    return { schemaInvalidWithCallout: hasEmpiricalCalloutBlock(maskedLines) };
  }
  const totalPrs = empiricalSummary.studyScope.totalMergedPrs;
  const agg = empiricalSummary.aggregate;

  const validRatios = new Set([
    `${agg.flaggedExcludingChecks}/${totalPrs}`,
    `${agg.cleanExcludingChecks}/${totalPrs}`,
    `${agg.flaggedMerged}/${totalPrs}`,
    `${agg.cleanMerged}/${totalPrs}`,
    `${agg.unresolvedThreadsPrs}/${totalPrs}`,
    `${agg.approvedWithUnresolvedThreads}/${agg.unresolvedThreadsPrs}`,
  ]);

  let blockStart = -1;
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const line = maskedLines[idx];
    if (line.trimStart().startsWith('>')) {
      if (blockStart === -1) blockStart = idx;
    } else if (blockStart !== -1) {
      inspectQuoteBlock(maskedLines, blockStart, idx, readmeFile.relPath, validRatios, findings, locale);
      blockStart = -1;
    }
  }
  if (blockStart !== -1) {
    inspectQuoteBlock(maskedLines, blockStart, maskedLines.length, readmeFile.relPath, validRatios, findings, locale);
  }
  return { schemaInvalidWithCallout: false };
}

function inspectQuoteBlock(lines, start, end, relPath, validRatios, findings, locale) {
  const slice = lines.slice(start, end);
  if (!slice.some((l) => l.includes('empirical-150-audit.md'))) return;

  const ratioRe = /[(（][ \t]{0,16}(\d[\d,]{0,20})[ \t]{0,16}\/[ \t]{0,16}(\d[\d,]{0,20})[ \t]{0,16}[)）]/g;
  for (let offset = 0; offset < slice.length; offset += 1) {
    const line = slice[offset];
    ratioRe.lastIndex = 0;
    let m;
    while ((m = ratioRe.exec(line)) !== null) {
      const num = parseDigits(m[1]);
      const den = parseDigits(m[2]);
      const key = `${num}/${den}`;
      if (!validRatios.has(key)) {
        pushFinding(findings, {
          code: 'ORPHAN_DOC_METRIC',
          messageKey: 'empiricalRatioDrift',
          path: relPath,
          line: start + offset + 1,
          params: { left: m[1], right: m[2] },
        }, locale);
      }
    }
  }
}

// Phase 2：唯讀解析 package.json scripts、src/cli.ts 子指令／旗標、action.yml inputs，交叉比對非 RFC 文件與範例中的指令與 Action 輸入。
function parsePackageScripts(pkgFile) {
  if (!pkgFile) return { status: 'absent' };
  // I/O 讀取失敗必須在 JSON 解析攔截之外拋出，確保不可讀或超限檔案回到 exit 2。
  const raw = readRegularUtf8(pkgFile.absPath);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid', path: pkgFile.relPath };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', path: pkgFile.relPath };
  }
  if (parsed.scripts === undefined) {
    return { status: 'absent' };
  }
  if (typeof parsed.scripts !== 'object' || parsed.scripts === null || Array.isArray(parsed.scripts)) {
    return { status: 'invalid', path: pkgFile.relPath };
  }
  const names = Object.keys(parsed.scripts).filter((k) => typeof parsed.scripts[k] === 'string');
  return { status: 'ok', scripts: new Set(names) };
}

function parseCliSurface(cliFile) {
  if (!cliFile) return { status: 'absent' };
  const raw = readRegularUtf8(cliFile.absPath);
  const subcommands = new Set();
  const flags = new Set();
  const valueFlags = new Set();

  const cmdListMatch = /!\[([^\]]+)\]\.includes\(result\.command\)/.exec(raw);
  if (cmdListMatch) {
    for (const m of cmdListMatch[1].matchAll(/['"]([a-z][a-z0-9-]*)['"]/g)) {
      subcommands.add(m[1]);
    }
  }

  for (const m of raw.matchAll(/['"](--[a-z][a-z0-9-]*)['"]/g)) {
    flags.add(m[1]);
  }
  // src/cli.ts 僅允許頂層 `reviewlatch --help` / `reviewlatch -h`，子指令後帶 `--help` 或 `-h` 會拋出 InputError('argument')。
  flags.delete('--help');
  flags.delete('-h');

  const vfMatch = /const\s+VALUE_FLAGS\s*=\s*new\s+Set\(\s*\[([^\]]*)\]\s*\)/.exec(raw);
  if (vfMatch) {
    for (const m of vfMatch[1].matchAll(/['"](--[a-z][a-z0-9-]*)['"]/g)) {
      valueFlags.add(m[1]);
    }
  }

  if (subcommands.size === 0) {
    return { status: 'invalid', path: cliFile.relPath };
  }
  return { status: 'ok', subcommands, flags, valueFlags };
}

function parseActionInputs(actionFile) {
  if (!actionFile) return { status: 'absent' };
  const lines = readRegularUtf8(actionFile.absPath).split('\n');
  const inputs = new Set();
  let sawInputs = false;
  let inInputs = false;
  let childIndent = -1;

  for (const line of lines) {
    if (/^[ \t]*#/.test(line) || line.trim() === '') continue;
    const inputsHeader = /^inputs:[ \t]*(.*)$/.exec(line);
    if (inputsHeader) {
      // 先剝離行尾 YAML 註解再判定 `{}`，避免 `inputs: # avoid {}` 被誤判為空映射。
      const restNoComment = inputsHeader[1].replace(/[ \t]*#.*$/, '').trim();
      if (restNoComment === '' || restNoComment === '{}') {
        sawInputs = true;
        inInputs = restNoComment !== '{}';
        childIndent = -1;
        continue;
      }
    }
    if (inInputs) {
      const ind = countLeadingSpaces(line);
      if (ind === 0) {
        break;
      }
      // 動態鎖定 `inputs:` 下第一個子鍵的縮排寬度並支援引號鍵名，避免 4 空白縮排 YAML 被誤判為空集合。
      if (childIndent === -1) {
        childIndent = ind;
      }
      if (ind === childIndent) {
        // 支援行內 flow mapping 輸入宣告（如 `mode: { description: m }`）與引號鍵名，同時仍排除 `http://...` 等無空白裸冒號。
        const keyMatch = /^(?:(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')[ \t]*:|([A-Za-z0-9_-]+)[ \t]*:(?=$|[ \t#]))/.exec(line.slice(ind));
        if (keyMatch) {
          inputs.add(keyMatch[1] ?? keyMatch[2] ?? keyMatch[3]);
        }
      }
    }
  }
  if (!sawInputs) {
    return { status: 'invalid', path: actionFile.relPath };
  }
  return { status: 'ok', inputs };
}

function isRfcDocPath(relPath) {
  const base = basename(relPath).toLowerCase();
  return base.startsWith('rfc-') && base.endsWith('.md');
}

function createYamlFlowMapState() {
  return {
    keys: [],
    braceDepth: 0,
    bracketDepth: 0,
    quote: null,
    expectingKey: false,
    closed: false,
  };
}

function advanceYamlFlowMapLine(state, text, lineNum) {
  // 以單趟增量狀態機推進單行或多行 YAML flow mapping `with: { k1: v1, "k2":"v2", 'k3':'v3' }`，確保 N 行跨行映射維持嚴格 O(n) 時間。
  if (state.closed) return true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (state.quote === '\'') {
      if (ch === '\'' && i + 1 < text.length && text[i + 1] === '\'') {
        i += 2;
        continue;
      }
      if (ch === '\'') state.quote = null;
      i += 1;
      continue;
    }
    if (state.quote === '"') {
      if (ch === '\\' && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === '"') state.quote = null;
      i += 1;
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      break;
    }
    if (state.braceDepth === 1 && state.bracketDepth === 0 && state.expectingKey) {
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      if (ch === '}' || ch === ',') {
        if (ch === '}') {
          state.braceDepth = 0;
          state.closed = true;
          return true;
        }
        i += 1;
        continue;
      }
      const tail = text.slice(i);
      // YAML 1.2 §7.4.2 允許 JSON 風格引號鍵緊接冒號（如 `{"bad-key":"1",'bad-sq':2}`）與冒號前空白；裸鍵則要求冒號後接空白或分隔符。
      const km = /^(?:([A-Za-z0-9_-]+)[ \t]*:(?=$|[ \t,}#])|"([A-Za-z0-9_-]+)"[ \t]*:|'([A-Za-z0-9_-]+)'[ \t]*:)/.exec(tail);
      if (km) {
        state.keys.push({ name: km[1] ?? km[2] ?? km[3], line: lineNum });
        state.expectingKey = false;
        i += km[0].length;
        continue;
      }
      state.expectingKey = false;
    }
    if (ch === '\'' || ch === '"') {
      state.quote = ch;
      i += 1;
      continue;
    }
    if (ch === '{') {
      state.braceDepth += 1;
      if (state.braceDepth === 1) state.expectingKey = true;
      i += 1;
      continue;
    }
    if (ch === '}') {
      state.braceDepth -= 1;
      if (state.braceDepth <= 0) {
        state.braceDepth = 0;
        state.closed = true;
        return true;
      }
      i += 1;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']' && state.bracketDepth > 0) {
      state.bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === ',' && state.braceDepth === 1 && state.bracketDepth === 0) {
      state.expectingKey = true;
      i += 1;
      continue;
    }
    i += 1;
  }
  return state.closed;
}

function checkActionYamlWithBlocks(entries, relPath, actionInputs, findings, locale) {
  let checked = 0;
  let idx = 0;
  while (idx < entries.length) {
    const entry = entries[idx];
    const line = entry.text;
    const stepMatch = /^([ \t]*)-(?:[ \t]+(.*))?$/.exec(line);
    if (!stepMatch) {
      idx += 1;
      continue;
    }
    const dashIndent = stepMatch[1].length;
    const firstRest = stepMatch[2] ?? '';
    const hasInlineKey = firstRest.trim() !== '' && !firstRest.trimStart().startsWith('#');
    // 支援 `-` 單獨成行的多行 YAML step，從第一個有效子行推斷 stepKeyIndent。
    let stepKeyIndent = hasInlineKey
      ? dashIndent + (line.length - stepMatch[1].length - firstRest.length)
      : -1;

    // 先收集整個 step 映射區段的 `uses` 與 `with` 欄位，不論鍵值順序（例如先 `- name:` 再 `uses:`）皆能識別。
    let usesReviewLatch = false;
    const withKeys = [];
    let inWith = false;
    let withKeyIndent = -1;
    let withInputIndent = -1;
    let flowWithState = null;
    let inRunScalar = false;
    let runScalarIndent = -1;

    const flushFlowWith = () => {
      if (!flowWithState) return;
      for (const fk of flowWithState.keys) {
        withKeys.push(fk);
      }
      flowWithState = null;
    };

    const inspectStepKeyLine = (keyText, lineNumber, keyIndent) => {
      if (flowWithState) {
        if (advanceYamlFlowMapLine(flowWithState, keyText, lineNumber)) {
          flushFlowWith();
        }
        return;
      }
      if (inRunScalar) {
        if (keyIndent > runScalarIndent) return;
        inRunScalar = false;
      }
      if (inWith && keyIndent <= withKeyIndent) {
        inWith = false;
        withInputIndent = -1;
      }
      if (inWith && keyIndent > withKeyIndent) {
        // 僅記錄 with 底下第一層直接鍵值；若下一行以 `{` 開頭則切換至增量 flow mapping 模式。
        if (withInputIndent === -1) {
          withInputIndent = keyIndent;
          if (keyText.startsWith('{')) {
            flowWithState = createYamlFlowMapState();
            if (advanceYamlFlowMapLine(flowWithState, keyText, lineNumber)) {
              flushFlowWith();
            }
            inWith = false;
            withInputIndent = -1;
            return;
          }
        }
        if (keyIndent === withInputIndent) {
          const wm = /^(?:(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')[ \t]*:|([A-Za-z0-9_-]+)[ \t]*:(?=$|[ \t#]))/.exec(keyText);
          if (wm) {
            withKeys.push({ name: wm[1] ?? wm[2] ?? wm[3], line: lineNumber });
          }
        }
        return;
      }
      if (keyIndent !== stepKeyIndent) return;
      const usesMatch = /^uses:[ \t]*['"]?([^\s'"#]+)['"]?/.exec(keyText);
      // GitHub Actions 的 owner/repo 解析不分大小寫，統一轉小寫比對以避免 SunPoChin/ReviewLatch@... 漏檢。
      if (usesMatch && usesMatch[1].toLowerCase().startsWith('sunpochin/reviewlatch@')) {
        usesReviewLatch = true;
        return;
      }
      if (/^with:[ \t]*(?:#.*)?$/.test(keyText)) {
        inWith = true;
        withKeyIndent = keyIndent;
        withInputIndent = -1;
        return;
      }
      const flowWithMatch = /^with:[ \t]*(\{.*)$/.exec(keyText);
      if (flowWithMatch) {
        flowWithState = createYamlFlowMapState();
        if (advanceYamlFlowMapLine(flowWithState, flowWithMatch[1], lineNumber)) {
          flushFlowWith();
        }
        return;
      }
      if (/^run:[ \t]*[|>](?:[+-]?[1-9]?|[1-9][+-]?)[ \t]*(?:#.*)?$/.test(keyText)) {
        inRunScalar = true;
        runScalarIndent = keyIndent;
      }
    };

    if (hasInlineKey) {
      inspectStepKeyLine(firstRest, entry.line, stepKeyIndent);
    }

    let j = idx + 1;
    while (j < entries.length) {
      const subEntry = entries[j];
      const sub = subEntry.text;
      // flow mapping 引號內若出現空白行或以 `#` 開頭的續行，不可當作註解略過或依縮排中斷，否則引號狀態會卡死並漏檢後續輸入鍵。
      if (flowWithState?.quote) {
        inspectStepKeyLine(sub, subEntry.line, 0);
        j += 1;
        continue;
      }
      if (sub.trim() === '' || /^[ \t]*#/.test(sub)) {
        j += 1;
        continue;
      }
      const ind = countLeadingSpaces(sub);
      if (ind <= dashIndent) break;
      if (stepKeyIndent === -1) stepKeyIndent = ind;
      inspectStepKeyLine(sub.slice(ind), subEntry.line, ind);
      j += 1;
    }
    flushFlowWith();

    if (usesReviewLatch) {
      for (const wk of withKeys) {
        checked += 1;
        if (!actionInputs.has(wk.name)) {
          pushFinding(findings, {
            code: 'DOC_ACTION_INPUT_DRIFT',
            messageKey: 'docActionInputDrift',
            path: relPath,
            line: wk.line,
            params: { input: wk.name, available: [...actionInputs].sort().join(', ') },
          }, locale);
        }
      }
    }
    idx = j;
  }
  return checked;
}

function tokenizeShellArgs(text) {
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (quote === '\'') {
      if (ch === '\'') {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1];
        i += 2;
      } else if (ch === '"') {
        quote = null;
        i += 1;
      } else {
        current += ch;
        i += 1;
      }
      inToken = true;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i += 1;
      continue;
    }
    if (ch === '<' || ch === '>' || (ch === '&' && text[i + 1] === '>')) {
      // 文件範例常見 `<PR>`、`<HEAD_SHA>`、`<40-char SHA>` 等佔位權杖：不可誤判為 shell `<` 重導向而丟失帶值旗標的值；真正的 `<in.txt >out.txt` 或 `<in.txt>/dev/null` 仍視為重導向略過。
      if (ch === '<' && !inToken && text[i + 1] !== '<' && text[i + 1] !== '&' && text[i + 1] !== '>') {
        const placeholderMatch = /^<[^ \t<>|\r\n;&](?:[^<>|\r\n;&]{0,126}[^ \t<>|\r\n;&])?>(?=$|[\s`|;&)])/.exec(text.slice(i, i + 132));
        if (placeholderMatch) {
          tokens.push(placeholderMatch[0]);
          i += placeholderMatch[0].length;
          continue;
        }
      }
      // 丟棄緊鄰 `<`/`>` 重導向運算子前的純數字 fd 前綴（例如 `2>&1` / `2>/dev/null` 中的 `2`）；`&>` 不收 fd 前綴。
      if (inToken && (ch === '&' || !/^\d+$/.test(current))) {
        tokens.push(current);
      }
      current = '';
      inToken = false;
      const op3 = text.slice(i, i + 3);
      const op2 = text.slice(i, i + 2);
      if (op3 === '<<<' || op3 === '<<-' || op3 === '&>>') {
        i += 3;
      } else if (op2 === '>>' || op2 === '>&' || op2 === '<>' || op2 === '<<' || op2 === '<&' || op2 === '&>') {
        i += 2;
        if (op2 === '>&' || op2 === '<&') {
          while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
          if (i < text.length && text[i] === '-') {
            i += 1;
            continue;
          }
          if (i < text.length && /\d/.test(text[i])) {
            while (i < text.length && /\d/.test(text[i])) i += 1;
            continue;
          }
        }
      } else {
        i += 1;
      }
      while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
      let rq = null;
      while (i < text.length) {
        const rc = text[i];
        if (rq === '\'') {
          if (rc === '\'') rq = null;
          i += 1;
          continue;
        }
        if (rq === '"') {
          if (rc === '\\' && i + 1 < text.length) {
            i += 2;
            continue;
          }
          if (rc === '"') rq = null;
          i += 1;
          continue;
        }
        if (rc === ' ' || rc === '\t' || rc === '|' || rc === '&' || rc === ';' || rc === ')' || rc === '<' || rc === '>') {
          break;
        }
        if (rc === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (rc === '\'' || rc === '"') {
          rq = rc;
          i += 1;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '|' || ch === '&' || ch === ';' || ch === ')') {
      if (inToken) {
        tokens.push(current);
        // 遇到管線、串接運算子或 `$(...)` 右括號提前結束時必須歸零 inToken，防止迴圈外收尾再次重複推入同一權杖。
        current = '';
        inToken = false;
      }
      break;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += text[i + 1];
      inToken = true;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      inToken = true;
      i += 1;
      continue;
    }
    current += ch;
    inToken = true;
    i += 1;
  }

  if (inToken) tokens.push(current);
  return tokens;
}

function isShellCommentBoundary(text, i, lastEndedCmdSubAt = -2, lastEscapedAt = -2) {
  if (i === 0) return true;
  // 被反斜線跳脫的字元（如 `\ `）屬於目前 shell 權杖字面，不可視為後方 `#` 註解的起始邊界。
  if (lastEscapedAt === i - 1) return false;
  const prev = text[i - 1];
  return (
    prev === ' '
    || prev === '\t'
    || prev === '\r'
    || prev === '\n'
    || prev === '|'
    || prev === '&'
    || prev === ';'
    || prev === '('
    || (prev === ')' && lastEndedCmdSubAt !== i - 1)
    || prev === '<'
    || prev === '>'
  );
}

function splitShellCommandEntries(entries) {
  // 在同一連續程式碼區塊（相同 blockId）內維持單一引號／`$(...)` 堆疊，防止未帶尾端反斜線的跨行字串（如 `echo "a\nb" && bun run missing`）將次行引號奇偶性反轉。
  const segments = [];
  let idx = 0;

  while (idx < entries.length) {
    let blockEnd = idx + 1;
    if (entries[idx].joinable && entries[idx].blockId >= 0) {
      while (
        blockEnd < entries.length
        && entries[blockEnd].joinable
        && entries[blockEnd].blockId === entries[idx].blockId
        && entries[blockEnd].line === entries[blockEnd - 1].endLine + 1
      ) {
        blockEnd += 1;
      }
    }

    const combinedParts = [];
    const lineAtOffset = [];
    for (let k = idx; k < blockEnd; k += 1) {
      if (k > idx) {
        combinedParts.push('\n');
        lineAtOffset.push(entries[k - 1].endLine);
      }
      const txt = entries[k].text;
      const baseLine = entries[k].line;
      combinedParts.push(txt);
      for (let c = 0; c < txt.length; c += 1) {
        lineAtOffset.push(baseLine);
      }
    }

    const text = combinedParts.join('');
    const stack = [{ kind: 'root', chunks: [], quote: null, startLine: entries[idx].line, hasNonSpace: false }];
    let lastEndedCmdSubAt = -2;
    let lastEscapedAt = -2;

    const recordChar = (frame, str, lineNum) => {
      if (!frame.hasNonSpace) {
        for (let s = 0; s < str.length; s += 1) {
          const sc = str[s];
          if (sc !== ' ' && sc !== '\t' && sc !== '\r' && sc !== '\n') {
            frame.startLine = lineNum;
            frame.hasNonSpace = true;
            break;
          }
        }
      }
      frame.chunks.push(str);
    };

    const flushFrame = (frame, fallbackLine) => {
      if (frame.chunks.length === 0) return;
      const joined = frame.chunks.join('');
      const segLine = frame.hasNonSpace ? frame.startLine : fallbackLine;
      frame.chunks.length = 0;
      frame.hasNonSpace = false;
      frame.startLine = fallbackLine;
      if (joined.length > 0) {
        segments.push({ line: segLine, text: joined });
      }
    };

    for (let i = 0; i < text.length; i += 1) {
      const top = stack[stack.length - 1];
      const ch = text[i];
      const curLine = lineAtOffset[i] ?? entries[idx].line;

      if (top.quote === '\'') {
        recordChar(top, ch, curLine);
        if (ch === '\'') top.quote = null;
        continue;
      }
      if (top.quote === '"') {
        if (ch === '\\' && i + 1 < text.length) {
          if (text[i + 1] === '\n') {
            i += 1;
            continue;
          }
          recordChar(top, ch + text[i + 1], curLine);
          i += 1;
        } else if (ch === '$' && i + 1 < text.length && text[i + 1] === '(') {
          // 雙引號內的未跳脫 `$(...)` 在 POSIX shell 仍會實際執行，須切出獨立區段檢查。
          recordChar(top, '__CMD_SUB__', curLine);
          stack.push({ kind: 'cmdsub', chunks: [], quote: null, startLine: curLine, hasNonSpace: false });
          i += 1;
        } else if (ch === '`') {
          // 雙引號內的未跳脫反引號命令替換同樣會實際執行，切出獨立區段以免外部旗標或結尾反引號黏入 CLI 驗證。
          recordChar(top, '__CMD_SUB__', curLine);
          stack.push({ kind: 'backtick', chunks: [], quote: null, startLine: curLine, hasNonSpace: false });
        } else {
          recordChar(top, ch, curLine);
          if (ch === '"') top.quote = null;
        }
        continue;
      }

      if (ch === '\\' && i + 1 < text.length) {
        if (text[i + 1] === '\n') {
          // POSIX `\<newline>` 續行直接移除而不補入空白，也不標記為跳脫字元。
          i += 1;
          continue;
        }
        recordChar(top, ch + text[i + 1], curLine);
        lastEscapedAt = i + 1;
        i += 1;
        continue;
      }
      if (ch === '`') {
        if (top.kind === 'backtick') {
          flushFrame(top, curLine);
          stack.pop();
          lastEndedCmdSubAt = i;
        } else {
          recordChar(top, '__CMD_SUB__', curLine);
          stack.push({ kind: 'backtick', chunks: [], quote: null, startLine: curLine, hasNonSpace: false });
        }
        continue;
      }
      if (ch === '\'' || ch === '"') {
        top.quote = ch;
        recordChar(top, ch, curLine);
        continue;
      }
      if (ch === '#') {
        if (isShellCommentBoundary(text, i, lastEndedCmdSubAt, lastEscapedAt)) {
          flushFrame(top, curLine);
          const nl = text.indexOf('\n', i + 1);
          if (nl === -1) {
            break;
          }
          i = nl;
          continue;
        }
      }
      if (ch === '$' && i + 1 < text.length && text[i + 1] === '(') {
        recordChar(top, '__CMD_SUB__', curLine);
        stack.push({ kind: 'cmdsub', chunks: [], quote: null, startLine: curLine, hasNonSpace: false });
        i += 1;
        continue;
      }
      if (ch === '(') {
        flushFrame(top, curLine);
        stack.push({ kind: 'subshell', chunks: [], quote: null, startLine: curLine, hasNonSpace: false });
        continue;
      }
      if (ch === ')') {
        flushFrame(top, curLine);
        if (stack.length > 1) {
          const closed = stack.pop();
          if (closed.kind === 'cmdsub') {
            lastEndedCmdSubAt = i;
          }
        }
        continue;
      }
      if (ch === '&') {
        const prevUnescaped = i > 0 && lastEscapedAt !== i - 1 ? text[i - 1] : '';
        const nextCh = i + 1 < text.length ? text[i + 1] : '';
        // 保留 `2>&1`、`>&2`、`<&0`、`&>file`、`&>>file` 重導向中的 `&`，避免誤切命令而漏檢後方旗標或誤判前一個帶值旗標。
        if (prevUnescaped === '>' || prevUnescaped === '<' || (nextCh === '>' && prevUnescaped !== '&')) {
          recordChar(top, ch, curLine);
          continue;
        }
        flushFrame(top, curLine);
        continue;
      }
      if (ch === '|' || ch === ';' || ch === '\n') {
        flushFrame(top, curLine);
        continue;
      }
      recordChar(top, ch, curLine);
    }

    while (stack.length > 0) {
      const popped = stack.pop();
      flushFrame(popped, popped.startLine);
    }

    idx = blockEnd;
  }

  return segments;
}

function maskShellQuotedInteriors(segment) {
  if (!segment.includes('\'') && !segment.includes('"')) return segment;
  let out = '';
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote === '\'') {
      if (ch === '\'') {
        quote = null;
        out += '\'';
      } else {
        out += '_';
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        out += '__';
        i += 1;
      } else if (ch === '"') {
        quote = null;
        out += '"';
      } else {
        out += '_';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      out += ch + segment[i + 1];
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function parseYamlSingleLineRun(rawRest) {
  const trimmed = rawRest.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return '';

  // 若外層為成對單引號 YAML 純量（內部以 `''` 跳脫 `'`），剝除外層單引號與尾端 YAML `#` 註解。
  if (trimmed.startsWith('\'')) {
    let i = 1;
    let body = '';
    while (i < trimmed.length) {
      if (trimmed[i] === '\'') {
        if (i + 1 < trimmed.length && trimmed[i + 1] === '\'') {
          body += '\'';
          i += 2;
          continue;
        }
        const tail = trimmed.slice(i + 1);
        if (/^[ \t]*(?:#.*)?$/.test(tail)) {
          return body.trim();
        }
        break;
      }
      body += trimmed[i];
      i += 1;
    }
  }

  // 若外層為成對雙引號 YAML 純量（還原 `\"` -> `"`、`\\` -> `\` 等跳脫），剝除外層雙引號與尾端 YAML `#` 註解。
  if (trimmed.startsWith('"')) {
    let i = 1;
    let body = '';
    while (i < trimmed.length) {
      if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"') body += '"';
        else if (next === '\\') body += '\\';
        else if (next === 'n') body += '\n';
        else if (next === 't') body += '\t';
        else if (next === 'r') body += '\r';
        else body += `\\${next}`;
        i += 2;
        continue;
      }
      if (trimmed[i] === '"') {
        const tail = trimmed.slice(i + 1);
        if (/^[ \t]*(?:#.*)?$/.test(tail)) {
          // 雙引號 YAML 純量解碼後可能含 `\<newline>`，須先依引號感知移除 POSIX 續行再送交指令與 `#` 註解切分。
          return normalizeShellContinuations(body).trim();
        }
        break;
      }
      body += trimmed[i];
      i += 1;
    }
  }

  // 未加外層引號的單行 YAML 純量：僅在引號外且前接空白時剝除尾端 YAML `#` 註解。
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote === '\'') {
      if (ch === '\'') quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || trimmed[i - 1] === ' ' || trimmed[i - 1] === '\t')) {
      return trimmed.slice(0, i).trim();
    }
  }
  return trimmed;
}

const SHELL_FENCE_LANGS = new Set(['', 'sh', 'bash', 'zsh', 'shell', 'console']);
const YAML_FENCE_LANGS = new Set(['yaml', 'yml']);
const MARKDOWN_FENCE_LANGS = new Set(['markdown', 'md']);

function extractMarkdownCodeArtifacts(rawText) {
  const normalized = normalizeNewlines(rawText);
  const collectedCodeBlocks = [];
  const collectedCodeBlockLangs = [];
  const collectedCodeSpans = [];
  maskMarkdownInternal(normalized, {
    maskCodeBlocks: true,
    maskInlineCode: true,
    collectedCodeBlocks,
    collectedCodeBlockLangs,
    collectedCodeSpans,
  });
  return { normalized, collectedCodeBlocks, collectedCodeBlockLangs, collectedCodeSpans };
}

function createShellContinuationState() {
  return {
    stack: [{ kind: 'root', quote: null }],
    canStartComment: true,
    pendingDollar: false,
  };
}

function advanceShellContinuationLine(state, line) {
  // 單趟推進單一物理行的引號、`$(...)` 堆疊與 `#` 註解邊界狀態，避免跨行續接時重頭掃描已合併前綴：
  // POSIX 單引號內的 `\` 為純字面字元而非續行；未加引號或雙引號／`$(...)` 內的尾端未跳脫 `\` 會連同換行移除並延續原詞法狀態。
  for (let i = 0; i < line.length; i += 1) {
    const top = state.stack[state.stack.length - 1];
    const ch = line[i];

    if (top.quote === '\'') {
      if (ch === '\'') {
        top.quote = null;
        state.canStartComment = false;
        state.pendingDollar = false;
      }
      continue;
    }

    if (top.quote === '"') {
      if (ch === '\\') {
        if (i === line.length - 1) return true;
        state.pendingDollar = false;
        i += 1;
        continue;
      }
      if (state.pendingDollar && ch === '(') {
        state.pendingDollar = false;
        state.stack.push({ kind: 'cmdsub', quote: null });
        state.canStartComment = true;
        continue;
      }
      state.pendingDollar = ch === '$';
      if (ch === '`') {
        state.stack.push({ kind: 'backtick', quote: null });
        state.canStartComment = true;
        continue;
      }
      if (ch === '"') {
        top.quote = null;
        state.canStartComment = false;
      }
      continue;
    }

    if (ch === '\\') {
      if (i === line.length - 1) return true;
      state.pendingDollar = false;
      state.canStartComment = false;
      i += 1;
      continue;
    }

    if (ch === '`') {
      state.pendingDollar = false;
      if (top.kind === 'backtick') {
        state.stack.pop();
        state.canStartComment = false;
      } else {
        state.stack.push({ kind: 'backtick', quote: null });
        state.canStartComment = true;
      }
      continue;
    }

    if (state.pendingDollar) {
      state.pendingDollar = false;
      if (ch === '(') {
        state.stack.push({ kind: 'cmdsub', quote: null });
        state.canStartComment = true;
        continue;
      }
    }

    if (ch === '\'' || ch === '"') {
      top.quote = ch;
      state.canStartComment = false;
      continue;
    }

    if (ch === '#' && state.canStartComment) {
      // 進入 POSIX `#` 註解後至換行前，尾端反斜線僅屬註解文字而非跨行續接。
      return false;
    }

    if (ch === '$') {
      state.pendingDollar = true;
      state.canStartComment = false;
      continue;
    }

    if (ch === '(') {
      state.stack.push({ kind: 'subshell', quote: null });
      state.canStartComment = true;
      continue;
    }

    if (ch === ')') {
      if (state.stack.length > 1) {
        const closed = state.stack.pop();
        state.canStartComment = closed.kind !== 'cmdsub';
      } else {
        state.canStartComment = true;
      }
      continue;
    }

    state.canStartComment = (
      ch === ' '
      || ch === '\t'
      || ch === '\r'
      || ch === '|'
      || ch === '&'
      || ch === ';'
      || ch === '<'
      || ch === '>'
    );
  }
  return false;
}

function canJoinNextShellLine(items, idx, startItem, prevEndLine, requireBlockMatch) {
  if (idx + 1 >= items.length) return false;
  const next = items[idx + 1];
  if (next.line !== prevEndLine + 1) return false;
  if (requireBlockMatch && (!next.joinable || next.blockId !== startItem.blockId)) return false;
  return true;
}

function finishPhysicalShellLine(state) {
  // 物理換行且非反斜線續接時，`$` 不會與次行 `(` 構成 `$(`，且引號外的新行首允許 `#` 註解；引號與 `$(...)` 堆疊則必須跨行保留。
  state.pendingDollar = false;
  state.canStartComment = state.stack[state.stack.length - 1].quote === null;
}

function joinShellContinuationItems(items, requireBlockMatch = false, preserveBlockMeta = false) {
  // 在同一連續區塊（相同 blockId）的所有物理行之間共用單一詞法狀態 state，避免跨行單／雙引號字串在中間未帶 `\` 的行中斷後反轉後續行的引號狀態；
  // 依 POSIX 規範僅移除有效的 `\`+`<newline>` 而不注入空白或裁切次行縮排，並追蹤 `endLine` 以維持折疊區塊相鄰性。
  const logical = [];
  let state = createShellContinuationState();
  let activeBlockId = null;
  let lastPhysicalEndLine = -1;

  const emitItem = (line, endLine, text, joinable, blockId) => {
    if (preserveBlockMeta) {
      logical.push({ line, endLine, text, joinable, blockId });
    } else {
      logical.push({ line, text });
    }
  };

  for (let idx = 0; idx < items.length; idx += 1) {
    const cur = items[idx];
    const curEndLine = cur.endLine ?? cur.line;
    if (requireBlockMatch && !cur.joinable) {
      state = createShellContinuationState();
      activeBlockId = null;
      lastPhysicalEndLine = -1;
      emitItem(cur.line, curEndLine, cur.text, false, -1);
      continue;
    }

    const curBlockKey = requireBlockMatch ? cur.blockId : 0;
    if (activeBlockId !== curBlockKey || (lastPhysicalEndLine !== -1 && cur.line !== lastPhysicalEndLine + 1)) {
      state = createShellContinuationState();
      activeBlockId = curBlockKey;
    }

    const hasNextInBlock = canJoinNextShellLine(items, idx, cur, curEndLine, requireBlockMatch);
    const continues = advanceShellContinuationLine(state, cur.text);
    lastPhysicalEndLine = curEndLine;

    if (!continues || !hasNextInBlock) {
      finishPhysicalShellLine(state);
      emitItem(cur.line, curEndLine, cur.text, Boolean(cur.joinable), curBlockKey);
      continue;
    }

    const startLine = cur.line;
    let prevEndLine = curEndLine;
    const pieces = [cur.text.slice(0, -1)];

    while (canJoinNextShellLine(items, idx, cur, prevEndLine, requireBlockMatch)) {
      idx += 1;
      const nextItem = items[idx];
      prevEndLine = nextItem.endLine ?? nextItem.line;
      lastPhysicalEndLine = prevEndLine;
      const nextText = nextItem.text;
      const nextHasMore = canJoinNextShellLine(items, idx, cur, prevEndLine, requireBlockMatch);
      const nextContinues = advanceShellContinuationLine(state, nextText);
      if (!nextContinues || !nextHasMore) {
        finishPhysicalShellLine(state);
        pieces.push(nextText);
        break;
      }
      pieces.push(nextText.slice(0, -1));
    }

    emitItem(startLine, prevEndLine, pieces.join(''), Boolean(cur.joinable), curBlockKey);
  }
  return logical;
}

function normalizeShellContinuations(text) {
  if (!text.includes('\\\n')) return text;
  const lines = text.split('\n').map((line, idx) => ({ line: idx + 1, text: line }));
  return joinShellContinuationItems(lines, false, false)
    .map((item) => item.text)
    .join('\n');
}

function extractYamlRunCommandsFromEntries(entries, baseBlockId = 0) {
  // YAML 檔案僅檢查 run: 指令行或多行 run: | / > 區塊；區塊內僅剝除基準縮排 blockIndent 以保留 shell 次行縮排與 `#bar` 緊鄰續接語意。
  const cmdLines = [];
  const pendingBlankLines = [];
  let inRunBlock = false;
  let isFoldedRunBlock = false;
  let runIndent = -1;
  let blockIndent = -1;
  let runBlockId = baseBlockId;
  let foldedEntry = null;
  let prevWasMoreIndented = false;
  let prevFoldedEndWasBase = false;

  const flushFoldedEntry = () => {
    if (foldedEntry !== null) {
      cmdLines.push(foldedEntry);
      foldedEntry = null;
    }
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const line = entry.text;
    const lineNumber = entry.line;
    if (inRunBlock) {
      if (line.trim() === '') {
        if (blockIndent >= 0) {
          if (isFoldedRunBlock) {
            if (foldedEntry !== null) {
              flushFoldedEntry();
              prevFoldedEndWasBase = true;
            }
            prevWasMoreIndented = false;
          }
          pendingBlankLines.push({
            line: lineNumber,
            endLine: lineNumber,
            text: line.length > blockIndent ? line.slice(blockIndent) : '',
            joinable: true,
            blockId: runBlockId,
          });
        }
        continue;
      }
      const ind = countLeadingSpaces(line);
      if (ind > runIndent) {
        if (blockIndent < 0) {
          blockIndent = ind;
        }
        const stripped = line.slice(Math.min(ind, blockIndent));
        const isMoreIndented = ind > blockIndent;
        if (pendingBlankLines.length > 0) {
          if (isFoldedRunBlock) {
            flushFoldedEntry();
            // YAML 1.2 §8.1.3（b-l-trimmed）：兩個基準縮排折疊段落間的 K 個空行僅解碼為 K 個換行，因此吸收首個空行至前段 endLine。
            const absorbFirstBlank = prevFoldedEndWasBase && !isMoreIndented && cmdLines.length > 0;
            const startIdx = absorbFirstBlank ? 1 : 0;
            if (absorbFirstBlank) {
              cmdLines[cmdLines.length - 1].endLine = pendingBlankLines[0].line;
            }
            for (let b = startIdx; b < pendingBlankLines.length; b += 1) {
              cmdLines.push(pendingBlankLines[b]);
            }
          } else {
            for (const blankEntry of pendingBlankLines) {
              cmdLines.push(blankEntry);
            }
          }
          pendingBlankLines.length = 0;
        }
        if (isFoldedRunBlock) {
          // YAML 1.2 §8.1.3：folded block scalar（`>`、`>-`、`>+`）僅以單一空白折疊相鄰同基準縮排之非空行，空行與較深縮排行前後保留換行。
          if (!isMoreIndented && !prevWasMoreIndented && foldedEntry !== null) {
            foldedEntry.text += ` ${stripped}`;
            foldedEntry.endLine = lineNumber;
          } else {
            flushFoldedEntry();
            if (isMoreIndented) {
              cmdLines.push({
                line: lineNumber,
                endLine: lineNumber,
                text: stripped,
                joinable: true,
                blockId: runBlockId,
              });
            } else {
              foldedEntry = {
                line: lineNumber,
                endLine: lineNumber,
                text: stripped,
                joinable: true,
                blockId: runBlockId,
              };
            }
          }
          prevWasMoreIndented = isMoreIndented;
          prevFoldedEndWasBase = !isMoreIndented;
        } else {
          cmdLines.push({
            line: lineNumber,
            endLine: lineNumber,
            text: stripped,
            joinable: true,
            blockId: runBlockId,
          });
        }
        continue;
      }
      flushFoldedEntry();
      inRunBlock = false;
      isFoldedRunBlock = false;
      blockIndent = -1;
      prevWasMoreIndented = false;
      prevFoldedEndWasBase = false;
      pendingBlankLines.length = 0;
    }
    if (line.trim() === '' || /^[ \t]*#/.test(line)) continue;
    const rm = /^([ \t]*(?:-[ \t]+)?)run:[ \t]*(.*)$/.exec(line);
    if (rm) {
      const rest = rm[2].trim();
      const blockHeader = /^([|>])(?:[+-]?([1-9])?|([1-9])[+-]?)[ \t]*(?:#.*)?$/.exec(rest);
      if (blockHeader) {
        inRunBlock = true;
        isFoldedRunBlock = blockHeader[1] === '>';
        // 以 `run:` 鍵名的起始欄位（而非序列 `-` 的欄位）作為基準縮排；若有明確縮排指示字元（如 `>2`、`|-2`）則直接依 YAML 1.2 §8.1.1.1 計算。
        runIndent = rm[1].length;
        const indentIndicator = blockHeader[2] ?? blockHeader[3];
        blockIndent = indentIndicator ? runIndent + Number(indentIndicator) : -1;
        prevWasMoreIndented = false;
        prevFoldedEndWasBase = false;
        pendingBlankLines.length = 0;
        runBlockId += 1;
      } else if (rest !== '') {
        const parsedRun = parseYamlSingleLineRun(rest);
        if (parsedRun !== '') {
          cmdLines.push({ line: lineNumber, endLine: lineNumber, text: parsedRun, joinable: false, blockId: -1 });
        }
      }
    }
  }
  flushFoldedEntry();
  return { cmdLines, nextBlockId: runBlockId + 1 };
}

function collectMarkdownCommandSnippets(normalized, collectedCodeBlocks, collectedCodeBlockLangs, collectedCodeSpans, depth = 0) {
  const snippets = [];
  let nextBlockId = collectedCodeBlocks.length + 1;

  for (let bIdx = 0; bIdx < collectedCodeBlocks.length; bIdx += 1) {
    const block = collectedCodeBlocks[bIdx];
    const lang = collectedCodeBlockLangs?.[bIdx] ?? '';
    if (SHELL_FENCE_LANGS.has(lang)) {
      for (const blockLine of block) {
        snippets.push({ line: blockLine.line, text: blockLine.text, joinable: true, blockId: bIdx });
      }
    } else if (YAML_FENCE_LANGS.has(lang)) {
      const yamlRes = extractYamlRunCommandsFromEntries(block, nextBlockId);
      nextBlockId = yamlRes.nextBlockId;
      for (const item of yamlRes.cmdLines) {
        snippets.push(item);
      }
    } else if (MARKDOWN_FENCE_LANGS.has(lang) && depth < 2 && block.length > 0) {
      // markdown 圍欄（如 README 內嵌代理提示範本）遞迴抽取行內反引號與巢狀指令區塊，並映射回外層原始行號。
      const innerText = block.map((b) => b.text).join('\n');
      const innerArtifacts = extractMarkdownCodeArtifacts(innerText);
      const innerSnippets = collectMarkdownCommandSnippets(
        innerArtifacts.normalized,
        innerArtifacts.collectedCodeBlocks,
        innerArtifacts.collectedCodeBlockLangs,
        innerArtifacts.collectedCodeSpans,
        depth + 1,
      );
      for (const innerItem of innerSnippets) {
        const mappedLine = block[innerItem.line - 1]?.line ?? block[0].line;
        const mappedEndLine = block[(innerItem.endLine ?? innerItem.line) - 1]?.line ?? mappedLine;
        snippets.push({
          line: mappedLine,
          endLine: mappedEndLine,
          text: innerItem.text,
          joinable: innerItem.joinable,
          blockId: innerItem.blockId >= 0 ? nextBlockId + innerItem.blockId : -1,
        });
      }
      nextBlockId += innerArtifacts.collectedCodeBlocks.length + 100;
    }
    // 非 shell／YAML／Markdown 語言圍欄（如 json、ts、js、python、text、mermaid）略過指令抽取，避免註解與示範文案誤報漂移。
  }

  let spanLine = 1;
  let scanPos = 0;
  for (const span of collectedCodeSpans) {
    while (scanPos < span.offset) {
      if (normalized[scanPos] === '\n') spanLine += 1;
      scanPos += 1;
    }
    snippets.push({ line: spanLine, text: span.text.replace(/\n/g, ' '), joinable: false, blockId: -1 });
  }

  return snippets;
}

function extractCommandContextsInternal(rawText, isMarkdown, precomputedArtifacts = null, preserveBlockMeta = false) {
  // 入口統一正規化 CRLF / CR 為 LF，使直接傳入 CRLF YAML 的呼叫端與 runGardenCheck 行為完全一致。
  const normalizedInput = normalizeNewlines(rawText);
  if (!isMarkdown) {
    const rawEntries = normalizedInput.split('\n').map((text, idx) => ({ line: idx + 1, text }));
    const { cmdLines } = extractYamlRunCommandsFromEntries(rawEntries, 0);
    return joinShellContinuationItems(cmdLines, true, preserveBlockMeta);
  }

  // Markdown 直接消費單趟區塊掃描收集的純程式碼行、圍欄語言標籤與行內反引號，避免開關圍欄行混入指令或程式碼內的 `<!-- ... -->` 被誤刪。
  const { normalized, collectedCodeBlocks, collectedCodeBlockLangs, collectedCodeSpans } = precomputedArtifacts ?? extractMarkdownCodeArtifacts(normalizedInput);
  const snippets = collectMarkdownCommandSnippets(
    normalized,
    collectedCodeBlocks,
    collectedCodeBlockLangs,
    collectedCodeSpans,
  );

  const logical = joinShellContinuationItems(snippets, true, preserveBlockMeta);
  logical.sort((a, b) => a.line - b.line);
  return logical;
}

export function extractCommandContexts(rawText, isMarkdown, precomputedArtifacts = null) {
  return extractCommandContextsInternal(rawText, isMarkdown, precomputedArtifacts, false);
}

function isRunnableFileTarget(target) {
  return target.includes('/') || /\.(?:[cm]?[jt]s|tsx|jsx)$/i.test(target);
}

function extractBunRunTarget(afterRunText) {
  const tokens = tokenizeShellArgs(afterRunText);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') {
      return tokens[i + 1] ?? null;
    }
    if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print') {
      return null;
    }
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && BUN_RUN_VALUE_FLAGS.has(tok)) {
        i += 1;
      }
      continue;
    }
    return tok;
  }
  return null;
}

function collectActionYamlBlocks(collectedCodeBlocks, collectedCodeBlockLangs, depth = 0) {
  // 與 collectMarkdownCommandSnippets 一致，遞迴展開 markdown/md 圍欄內的巢狀 yaml 區塊（深度上限 2）並映射回原始行號。
  const yamlBlocks = [];
  for (let bIdx = 0; bIdx < collectedCodeBlocks.length; bIdx += 1) {
    const block = collectedCodeBlocks[bIdx];
    const lang = collectedCodeBlockLangs[bIdx] ?? '';
    if (YAML_FENCE_LANGS.has(lang) || lang === '') {
      yamlBlocks.push(block);
    } else if (MARKDOWN_FENCE_LANGS.has(lang) && depth < 2 && block.length > 0) {
      const innerArtifacts = extractMarkdownCodeArtifacts(block.map((b) => b.text).join('\n'));
      const innerBlocks = collectActionYamlBlocks(
        innerArtifacts.collectedCodeBlocks,
        innerArtifacts.collectedCodeBlockLangs,
        depth + 1,
      );
      for (const innerBlock of innerBlocks) {
        yamlBlocks.push(innerBlock.map((entry) => ({
          line: block[entry.line - 1]?.line ?? block[0].line,
          text: entry.text,
        })));
      }
    }
  }
  return yamlBlocks;
}

function isDynamicLocaleValue(val) {
  // 允許 shell 變數、Actions 表達式、命令替換占位符與 `<LOCALE>` 佔位符，避免誤報合法範例同時持續拒絕靜態無效語系（如 `fr`）。
  return val.includes('__CMD_SUB__')
    || /\$(?:[A-Za-z_@*#?$!0-9]|\{)/.test(val)
    || /^<[^<>]+>$/.test(val);
}

function checkCommandAndActionReferences({ rawRoot, files, byRelPath, findings, locale }) {
  const pkgResult = parsePackageScripts(byRelPath.get('package.json') ?? null);
  const cliResult = parseCliSurface(byRelPath.get('src/cli.ts') ?? null);
  const actionResult = parseActionInputs(byRelPath.get('action.yml') ?? null);

  if (pkgResult.status === 'invalid') {
    pushFinding(findings, {
      code: 'DOC_SCRIPT_DRIFT',
      messageKey: 'unusablePackageScripts',
      path: pkgResult.path,
      line: 1,
    }, locale);
  }
  if (cliResult.status === 'invalid') {
    pushFinding(findings, {
      code: 'DOC_CLI_DRIFT',
      messageKey: 'unusableCliSurface',
      path: cliResult.path,
      line: 1,
    }, locale);
  }
  if (actionResult.status === 'invalid') {
    pushFinding(findings, {
      code: 'DOC_ACTION_INPUT_DRIFT',
      messageKey: 'unusableActionInputs',
      path: actionResult.path,
      line: 1,
    }, locale);
  }

  const pkgScripts = pkgResult.status === 'ok' ? pkgResult.scripts : null;
  const cliSurface = cliResult.status === 'ok' ? cliResult : null;
  const actionInputs = actionResult.status === 'ok' ? actionResult.inputs : null;

  let commandRefsChecked = 0;
  if (!pkgScripts && !cliSurface && !actionInputs) {
    return commandRefsChecked;
  }

  const availableScripts = pkgScripts ? [...pkgScripts].sort().join(', ') : '';
  const availableSubcommands = cliSurface ? [...cliSurface.subcommands].sort().join(', ') : '';

  // 僅針對非 RFC、非 CHANGELOG 的根目錄說明文件、docs/、integrations/、範例與 workflow 執行交叉檢查（RFC 文件刻意設計尚未實作之未來旗標）。
  const docTargets = files.filter((f) => {
    const rel = f.relPath;
    if (isRfcDocPath(rel)) return false;
    if (!rel.includes('/') && rel.endsWith('.md') && rel.toUpperCase() !== 'CHANGELOG.MD') return true;
    if (rel.startsWith('docs/') && rel.endsWith('.md')) return true;
    if (rel.startsWith('integrations/') && rel.endsWith('.md')) return true;
    if ((rel.startsWith('examples/') || rel.startsWith('.github/workflows/')) && (rel.endsWith('.yml') || rel.endsWith('.yaml'))) return true;
    return false;
  });

  const bunRunPrefixRe = /\bbun[ \t]+run[ \t]+/g;
  // `splitShellCommandEntries` 已將引號外換行切為獨立區段；支援 `bun run [--no-env-file] src/cli.ts` 與 `npx`/`bunx` 常見前綴旗標。
  const cliInvokeRe = /(?:^|[\s`$(])(?:(?:npx|bunx)(?:[ \t]+(?:-y|--yes|--bun)){0,4}[ \t]+reviewlatch(?:@[^\s`|;&)]+)?|reviewlatch|(?:bun(?:[ \t]+--no-env-file[ \t]+run|[ \t]+run(?:[ \t]+--no-env-file)?|[ \t]+--no-env-file)?|node(?:[ \t]+--no-env-file)?)[ \t]+(?:\S+\/)?(?:src\/cli\.ts|dist\/cli\.mjs))[ \t]+(--?[A-Za-z0-9_=-]+|[A-Za-z][A-Za-z0-9_-]*)(?=$|[\s`|;&)])/g;

  for (const fileObj of docTargets) {
    const isMarkdown = fileObj.relPath.endsWith('.md');
    const rawText = readRegularUtf8(fileObj.absPath);
    const mdArtifacts = isMarkdown ? extractMarkdownCodeArtifacts(rawText) : null;

    if (actionInputs && !isMarkdown) {
      const yamlEntries = rawText.split('\n').map((text, idx) => ({ line: idx + 1, text }));
      commandRefsChecked += checkActionYamlWithBlocks(yamlEntries, fileObj.relPath, actionInputs, findings, locale);
    } else if (actionInputs && mdArtifacts) {
      const yamlBlocks = collectActionYamlBlocks(mdArtifacts.collectedCodeBlocks, mdArtifacts.collectedCodeBlockLangs);
      for (const yamlBlock of yamlBlocks) {
        commandRefsChecked += checkActionYamlWithBlocks(yamlBlock, fileObj.relPath, actionInputs, findings, locale);
      }
    }

    const logicalLines = extractCommandContextsInternal(rawText, isMarkdown, mdArtifacts, true);
    const cmdSegmentEntries = splitShellCommandEntries(logicalLines);

    for (const segEntry of cmdSegmentEntries) {
      const cmdSegment = segEntry.text;

      // integrations/ 內的文件示範「導入端專案」自訂的 package.json wrapper scripts（如 pr:status），因此 root package.json 僅比對本倉庫自身的文件與 workflow。
      if (pkgScripts && !fileObj.relPath.startsWith('integrations/')) {
        const unquotedSegment = maskShellQuotedInteriors(cmdSegment);
        bunRunPrefixRe.lastIndex = 0;
        let bm;
        while ((bm = bunRunPrefixRe.exec(unquotedSegment)) !== null) {
          const target = extractBunRunTarget(cmdSegment.slice(bm.index + bm[0].length));
          if (!target) continue;
          commandRefsChecked += 1;
          if (pkgScripts.has(target)) {
            continue;
          }
          if (isRunnableFileTarget(target)) {
            const candidate = resolve(rawRoot, target);
            const relNorm = relative(rawRoot, candidate).replace(/\\/g, '/');
            if (!isWithinRoot(rawRoot, candidate) || !byRelPath.has(relNorm)) {
              pushFinding(findings, {
                code: 'DOC_SCRIPT_DRIFT',
                messageKey: 'docRunnablePathDrift',
                path: fileObj.relPath,
                line: segEntry.line,
                params: { target },
              }, locale);
            }
          } else {
            pushFinding(findings, {
              code: 'DOC_SCRIPT_DRIFT',
              messageKey: 'docScriptDrift',
              path: fileObj.relPath,
              line: segEntry.line,
              params: { script: target, available: availableScripts },
            }, locale);
          }
        }
      }

      if (cliSurface) {
        // 以與 cmdSegment 等長的遮罩字串比對呼叫前綴與子指令，避免引號內文字誤報或提早吞掉後續真實呼叫；再從原始 cmdSegment 擷取 tail 保留引號語意。
        const unquotedSegment = maskShellQuotedInteriors(cmdSegment);
        cliInvokeRe.lastIndex = 0;
        let cm;
        while ((cm = cliInvokeRe.exec(unquotedSegment)) !== null) {
          const subcommand = cm[1];
          const tail = cmdSegment.slice(cm.index + cm[0].length);
          commandRefsChecked += 1;

          // 頂層 `reviewlatch --help` / `reviewlatch -h`（可選搭配合法 `--locale <loc>`）無須子指令仍屬合法；其他頂層旗標皆與 src/cli.ts parseArgs 一致拒收。
          if (subcommand.startsWith('-')) {
            if (subcommand !== '--help' && subcommand !== '-h') {
              pushFinding(findings, {
                code: 'DOC_CLI_DRIFT',
                messageKey: 'docCliFlagDrift',
                path: fileObj.relPath,
                line: segEntry.line,
                params: { flag: subcommand, subcommand: '(top-level)' },
              }, locale);
              continue;
            }
            const helpTokens = tokenizeShellArgs(tail);
            for (let ti = 0; ti < helpTokens.length; ti += 1) {
              const tok = helpTokens[ti];
              if (tok === '--locale' && cliSurface.flags.has('--locale')) {
                commandRefsChecked += 1;
                const nextVal = helpTokens[ti + 1];
                if (!nextVal || nextVal.startsWith('--') || nextVal === '-' || nextVal === '-h') {
                  pushFinding(findings, {
                    code: 'DOC_CLI_DRIFT',
                    messageKey: 'docCliFlagDrift',
                    path: fileObj.relPath,
                    line: segEntry.line,
                    params: { flag: tok, subcommand },
                  }, locale);
                } else {
                  if (!isDynamicLocaleValue(nextVal) && !isSupportedLocale(nextVal)) {
                    pushFinding(findings, {
                      code: 'DOC_CLI_DRIFT',
                      messageKey: 'docCliFlagDrift',
                      path: fileObj.relPath,
                      line: segEntry.line,
                      params: { flag: `${tok} ${nextVal}`, subcommand },
                    }, locale);
                  }
                  ti += 1;
                }
              } else {
                commandRefsChecked += 1;
                pushFinding(findings, {
                  code: 'DOC_CLI_DRIFT',
                  messageKey: 'docCliFlagDrift',
                  path: fileObj.relPath,
                  line: segEntry.line,
                  params: { flag: tok, subcommand },
                }, locale);
              }
            }
            continue;
          }

          if (!cliSurface.subcommands.has(subcommand)) {
            pushFinding(findings, {
              code: 'DOC_CLI_DRIFT',
              messageKey: 'docCliSubcommandDrift',
              path: fileObj.relPath,
              line: segEntry.line,
              params: { subcommand, available: availableSubcommands },
            }, locale);
            continue;
          }
          const tokens = tokenizeShellArgs(tail);
          for (let ti = 0; ti < tokens.length; ti += 1) {
            const tok = tokens[ti];
            if (tok.startsWith('--')) {
              commandRefsChecked += 1;
              // src/cli.ts parseArgs 不接受 `--flag=value` 形式，亦不接受子指令後帶 `--help`。
              if (tok.includes('=') || !cliSurface.flags.has(tok)) {
                pushFinding(findings, {
                  code: 'DOC_CLI_DRIFT',
                  messageKey: 'docCliFlagDrift',
                  path: fileObj.relPath,
                  line: segEntry.line,
                  params: { flag: tok, subcommand },
                }, locale);
              } else if (cliSurface.valueFlags.has(tok)) {
                // 與 src/cli.ts parseArgs 相同：缺值或後接 `--flag` / `-` / `-h` 時視為旗標漂移且不吞掉下一個 token。
                const nextVal = tokens[ti + 1];
                if (!nextVal || nextVal.startsWith('--') || nextVal === '-' || nextVal === '-h') {
                  pushFinding(findings, {
                    code: 'DOC_CLI_DRIFT',
                    messageKey: 'docCliFlagDrift',
                    path: fileObj.relPath,
                    line: segEntry.line,
                    params: { flag: tok, subcommand },
                  }, locale);
                } else {
                  if (tok === '--locale' && !isDynamicLocaleValue(nextVal) && !isSupportedLocale(nextVal)) {
                    pushFinding(findings, {
                      code: 'DOC_CLI_DRIFT',
                      messageKey: 'docCliFlagDrift',
                      path: fileObj.relPath,
                      line: segEntry.line,
                      params: { flag: `${tok} ${nextVal}`, subcommand },
                    }, locale);
                  }
                  ti += 1;
                }
              }
            } else if (tok.startsWith('-') && tok !== '-' && !/^-\d/.test(tok)) {
              commandRefsChecked += 1;
              pushFinding(findings, {
                code: 'DOC_CLI_DRIFT',
                messageKey: 'docCliFlagDrift',
                path: fileObj.relPath,
                line: segEntry.line,
                params: { flag: tok, subcommand },
              }, locale);
            }
          }
        }
      }
    }
  }

  return commandRefsChecked;
}

export function runGardenCheck(rootDir = DEFAULT_ROOT, locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  const rawRoot = resolve(rootDir);
  let rootStat;
  try {
    rootStat = lstatSync(rawRoot);
  } catch (err) {
    throw new GardenInputError('cannotAccessRoot', {
      root: rawRoot,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  if (rootStat.isSymbolicLink()) {
    throw new GardenInputError('refusingSymlinkRoot', { root: rawRoot });
  }
  if (!rootStat.isDirectory()) {
    throw new GardenInputError('rootNotDirectory', { root: rawRoot });
  }

  const rootReal = realpathSync(rawRoot);
  const { files, skippedSymlinks } = walkRepository(rawRoot);
  const byRelPath = new Map(files.map((f) => [f.relPath, f]));
  const findings = [];

  const headerFilesChecked = checkNavigationHeaders(files, findings, safeLocale);

  const markdownFiles = files.filter((f) => extname(f.relPath).toLowerCase() === '.md');
  const dirEntriesCache = new Map();
  let linksChecked = 0;
  for (const mdFile of markdownFiles) {
    linksChecked += checkRelativeLinksForFile({
      rawRoot,
      rootReal,
      mdFile,
      dirEntriesCache,
      findings,
      locale: safeLocale,
    });
  }

  const benchFile = byRelPath.get('docs/adversarial-benchmark.md') ?? null;
  const benchTestFile = byRelPath.get('tests/unit/adversarial-benchmark.test.ts') ?? null;
  const authoritativeBenchmarkTotal = benchFile
    ? parseAuthoritativeBenchmark(benchFile, benchTestFile, findings, safeLocale)
    : null;

  const readmeEn = byRelPath.get('README.md');
  if (readmeEn) {
    checkReadmeBenchmarkClaims({
      readmeFile: readmeEn,
      docLocale: 'en',
      authoritativeTotal: authoritativeBenchmarkTotal,
      findings,
      locale: safeLocale,
    });
  }

  const readmeZh = byRelPath.get('README.zh-TW.md');
  if (readmeZh) {
    checkReadmeBenchmarkClaims({
      readmeFile: readmeZh,
      docLocale: 'zh',
      authoritativeTotal: authoritativeBenchmarkTotal,
      findings,
      locale: safeLocale,
    });
  }

  const empiricalJsonFile = byRelPath.get('docs/data/empirical-150-summary.json');
  if (!empiricalJsonFile && (readmeEn || readmeZh)) {
    // README 含有實證審計摘要區塊卻缺漏 docs/data/empirical-150-summary.json 時必須 fail-closed，防止刪除數據檔靜默跳過比例核對。
    for (const rf of [readmeEn, readmeZh]) {
      if (!rf) continue;
      const calloutLine = findEmpiricalCalloutLine(maskInactiveMarkdown(readRegularUtf8(rf.absPath)).split('\n'));
      if (calloutLine > 0) {
        pushFinding(findings, {
          code: 'ORPHAN_DOC_METRIC',
          messageKey: 'empiricalMissingSummaryFile',
          path: rf.relPath,
          line: calloutLine,
        }, safeLocale);
      }
    }
  } else if (empiricalJsonFile && (readmeEn || readmeZh)) {
    // 檔案讀取必須獨立於 JSON.parse try/catch 之外，確保 I/O 權限或讀取錯誤維持 exit 2；並以獨立布林值區分解析成功與 JSON `null`。
    const empiricalRaw = readRegularUtf8(empiricalJsonFile.absPath);
    let empiricalSummary = null;
    let empiricalParsed = false;
    try {
      empiricalSummary = JSON.parse(empiricalRaw);
      empiricalParsed = true;
    } catch {
      pushFinding(findings, {
        code: 'ORPHAN_DOC_METRIC',
        messageKey: 'empiricalInvalidJson',
        path: empiricalJsonFile.relPath,
        line: 1,
      }, safeLocale);
    }
    if (empiricalParsed) {
      let schemaInvalidWithCallout = false;
      if (readmeEn) {
        schemaInvalidWithCallout = checkEmpiricalCalloutDrift({
          readmeFile: readmeEn,
          empiricalSummary,
          findings,
          locale: safeLocale,
        }).schemaInvalidWithCallout || schemaInvalidWithCallout;
      }
      if (readmeZh) {
        schemaInvalidWithCallout = checkEmpiricalCalloutDrift({
          readmeFile: readmeZh,
          empiricalSummary,
          findings,
          locale: safeLocale,
        }).schemaInvalidWithCallout || schemaInvalidWithCallout;
      }
      if (schemaInvalidWithCallout) {
        pushFinding(findings, {
          code: 'ORPHAN_DOC_METRIC',
          messageKey: 'empiricalMissingSchema',
          path: empiricalJsonFile.relPath,
          line: 1,
        }, safeLocale);
      }
    }
  }

  const commandRefsChecked = checkCommandAndActionReferences({
    rawRoot,
    files,
    byRelPath,
    findings,
    locale: safeLocale,
  });

  // 使用固定字碼順序而非 localeCompare，確保不同作業系統與 LC_ALL 環境下的 JSON 輸出順序完全一致。
  const cmpStr = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  findings.sort((a, b) => (
    cmpStr(a.path, b.path) || a.line - b.line || cmpStr(a.code, b.code)
  ));

  return {
    ok: findings.length === 0,
    root: rawRoot,
    checked: {
      filesScanned: files.length,
      markdownFiles: markdownFiles.length,
      linksChecked,
      headerFilesChecked,
      commandRefsChecked,
      skippedSymlinks,
      authoritativeBenchmarkTotal,
    },
    findings,
  };
}

export function formatHumanReport(report, locale = 'en') {
  const safeLocale = isSupportedLocale(locale) ? locale : 'en';
  const c = report.checked;
  const benchNote = c.authoritativeBenchmarkTotal !== null
    ? CLI_TEXT.benchmarkNote[safeLocale](c.authoritativeBenchmarkTotal)
    : '';

  if (report.ok) {
    return CLI_TEXT.passed[safeLocale](c, benchNote);
  }

  const remLabel = CLI_TEXT.remediationLabel[safeLocale];
  const lines = [
    CLI_TEXT.failedHeader[safeLocale](report.findings.length),
    '',
  ];
  for (const f of report.findings) {
    const localized = renderLocalizedFinding(f, safeLocale);
    lines.push(`[${f.code}] ${f.path}:${f.line} — ${localized.message}`);
    lines.push(`  ${remLabel}: ${localized.remediation}`);
  }
  return `${lines.join('\n')}\n`;
}

export function main(argv, writeStdout = (s) => process.stdout.write(s), writeStderr = (s) => process.stderr.write(s)) {
  const fallbackLocale = detectLocale();
  const errLocale = scanRequestedLocale(argv, fallbackLocale);

  let opts;
  try {
    opts = parseCliArgs(argv, fallbackLocale);
  } catch (err) {
    const prefix = CLI_TEXT.inputErrorPrefix[errLocale];
    writeStderr(`${prefix}: ${formatInputErrorDetail(err, errLocale)}\n${usageText(errLocale)}\n`);
    return 2;
  }

  if (opts.help) {
    writeStdout(`${usageText(opts.locale)}\n`);
    return 0;
  }

  let report;
  try {
    report = runGardenCheck(opts.root, opts.locale);
  } catch (err) {
    const prefix = CLI_TEXT.inputErrorPrefix[opts.locale];
    writeStderr(`${prefix}: ${formatInputErrorDetail(err, opts.locale)}\n`);
    return 2;
  }

  if (opts.json) {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeStdout(formatHumanReport(report, opts.locale));
  }

  return report.ok ? 0 : 1;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(SCRIPT_PATH);
  } catch {
    return resolve(process.argv[1]) === SCRIPT_PATH;
  }
}

if (isDirectExecution()) {
  // 透過 process.exitCode 保留 stdout 排空時間，避免大型 JSON 報告被提前截斷。
  process.exitCode = main(process.argv.slice(2));
}
