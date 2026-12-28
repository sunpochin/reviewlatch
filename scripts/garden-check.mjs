#!/usr/bin/env node
/*
檔案用途：唯讀檢查文件指標漂移、相對連結有效性與導覽標頭契約；所在層：背景熵減與文件維護腳本。
主要關聯：docs/adversarial-benchmark.md、README.md、README.zh-TW.md、.github/workflows/gardening.yml。
*/
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FRONTMATTER_LINES = 60;

// 跳過版本控制、安裝產物與執行期審計快取，避免掃描非人工維護或未追蹤產物。
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.audit-cache', 'dist', 'coverage']);
const HEADER_CHECK_EXTENSIONS = new Set(['.md', '.ts', '.mjs']);
const LICENSE_BASENAME_RE = /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const COMMONMARK_ESCAPED_PUNCT_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

export const SUPPORTED_LOCALES = Object.freeze(['en', 'zh', 'id', 'ja', 'ko', 'es']);
const VALID_LOCALES = new Set(SUPPORTED_LOCALES);

// 遵守 AGENTS.md 六語 CLI 規範，為說明、摘要與參數錯誤提供完整六語文案。
const CLI_TEXT = {
  usage: {
    en: [
      'Usage: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Read-only repository documentation & metric drift checker.',
      'Exit codes: 0 = clean, 1 = drift findings detected, 2 = invalid CLI arguments or I/O error.',
    ].join('\n'),
    zh: [
      '用法：node scripts/garden-check.mjs [--root <目錄>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '唯讀儲存庫文件與指標漂移檢查工具。',
      '結束碼：0 = 無漂移，1 = 偵測到漂移項目，2 = 命令列參數無效或讀取錯誤。',
    ].join('\n'),
    id: [
      'Penggunaan: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Pemeriksa baca-saja untuk penyimpangan dokumentasi & metrik repositori.',
      'Kode keluar: 0 = bersih, 1 = penyimpangan ditemukan, 2 = argumen CLI tidak valid atau galat I/O.',
    ].join('\n'),
    ja: [
      '使い方: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '読み取り専用のリポジトリドキュメントおよびメトリクス乖離チェッカー。',
      '終了コード: 0 = 問題なし, 1 = 乖離を検出, 2 = 無効な CLI 引数または I/O エラー。',
    ].join('\n'),
    ko: [
      '사용법: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      '읽기 전용 저장소 문서 및 지표 드리프트 검사기.',
      '종료 코드: 0 = 정상, 1 = 드리프트 발견, 2 = 잘못된 CLI 인자 또는 I/O 오류.',
    ].join('\n'),
    es: [
      'Uso: node scripts/garden-check.mjs [--root <dir>] [--json] [--locale en|zh|id|ja|ko|es] [--help]',
      '',
      'Verificador de solo lectura para desviaciones de documentación y métricas del repositorio.',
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
  constructor(message) {
    super(message);
    this.name = 'GardenInputError';
  }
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
      if (sawJson) throw new GardenInputError('Duplicate flag: --json');
      sawJson = true;
      json = true;
      continue;
    }
    if (arg === '--root') {
      if (sawRoot) throw new GardenInputError('Duplicate flag: --root');
      sawRoot = true;
      const val = argv[i + 1];
      if (typeof val !== 'string' || val.trim() === '' || val.startsWith('-')) {
        throw new GardenInputError('Missing or invalid directory value for --root');
      }
      root = val;
      i += 1;
      continue;
    }
    if (arg === '--locale') {
      if (sawLocale) throw new GardenInputError('Duplicate flag: --locale');
      sawLocale = true;
      const val = argv[i + 1];
      if (typeof val !== 'string' || !isSupportedLocale(val)) {
        throw new GardenInputError(`Unsupported --locale "${val ?? ''}" (expected en|zh|id|ja|ko|es)`);
      }
      locale = val;
      i += 1;
      continue;
    }
    throw new GardenInputError(`Unknown argument: ${arg}`);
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
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function readRegularUtf8(absPath) {
  const st = lstatSync(absPath);
  if (st.isSymbolicLink()) {
    throw new GardenInputError(`Refusing to read symbolic link: ${absPath}`);
  }
  if (!st.isFile()) {
    throw new GardenInputError(`Expected regular file: ${absPath}`);
  }
  if (st.size > MAX_TEXT_FILE_BYTES) {
    throw new GardenInputError(`File exceeds ${MAX_TEXT_FILE_BYTES} bytes limit: ${absPath}`);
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
  let out = '';
  for (let i = start; i < end; i += 1) {
    out += text[i] === '\n' ? '\n' : ' ';
  }
  return out;
}

// 逐行辨識開頭 YAML frontmatter（支援空 frontmatter `---\n---\n`），並驗證內容符合 YAML 結構以避免誤吞一般水平分隔線。
function findYamlFrontmatterEnd(normalizedText) {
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

// 解析行首的 blockquote `>` 層級與選用的清單縮排，讓區塊級 HTML 註解與圍欄程式碼區塊在引言／清單內也能精確匹配。
function inspectLineContainers(line) {
  let cursor = 0;
  let quoteDepth = 0;

  while (cursor < line.length) {
    const qm = /^ {0,3}> ?/.exec(line.slice(cursor));
    if (!qm) break;
    quoteDepth += 1;
    cursor += qm[0].length;
  }

  let listMarkerLen = 0;
  const lm = /^( {0,3})(?:[-+*]|\d{1,9}[.)])([ \t]+)/.exec(line.slice(cursor));
  if (lm) {
    listMarkerLen = lm[0].length;
  }

  return {
    quoteDepth,
    afterQuotesOffset: cursor,
    afterQuotes: line.slice(cursor),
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

// 依 CommonMark 優先序遮罩 YAML frontmatter、區塊級 HTML 註解、fenced code block、多反引號 inline code 與閉合行內 HTML 註解。
export function maskInactiveMarkdown(markdown) {
  let source = normalizeNewlines(markdown);

  const fmEnd = findYamlFrontmatterEnd(source);
  if (fmEnd > 0) {
    source = blankPreservingNewlines(source, 0, fmEnd) + source.slice(fmEnd);
  }

  const rawLines = source.split('\n');
  const blockMaskedLines = [];
  let activeHtmlBlock = null;
  let activeFence = null;
  let inIndentedCode = false;
  let listContentIndent = 0;
  let prevAllowsIndentedCode = true;

  for (const line of rawLines) {
    const info = inspectLineContainers(line);

    // 若離開外層 blockquote，區塊級 HTML 註解、圍欄與縮排程式碼區塊依 CommonMark 自動終止。
    if (activeHtmlBlock && info.quoteDepth < activeHtmlBlock.quoteDepth) {
      activeHtmlBlock = null;
      prevAllowsIndentedCode = true;
    }
    if (activeFence && info.quoteDepth < activeFence.quoteDepth) {
      activeFence = null;
      prevAllowsIndentedCode = true;
    }
    if (inIndentedCode && info.quoteDepth < 0) {
      inIndentedCode = false;
    }

    if (activeHtmlBlock) {
      const closeIdx = line.indexOf('-->', info.afterQuotesOffset);
      if (closeIdx !== -1) {
        const maskEnd = closeIdx + 3;
        blockMaskedLines.push(' '.repeat(maskEnd) + line.slice(maskEnd));
        activeHtmlBlock = null;
        prevAllowsIndentedCode = true;
      } else {
        blockMaskedLines.push(' '.repeat(line.length));
      }
      continue;
    }

    if (activeFence) {
      const trimmedAfterQuotes = info.afterQuotes;
      const leadSpaces = countLeadingSpaces(trimmedAfterQuotes);
      if (leadSpaces <= activeFence.maxCloseIndent) {
        const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmedAfterQuotes.slice(leadSpaces));
        if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
          activeFence = null;
          prevAllowsIndentedCode = true;
        }
      }
      blockMaskedLines.push(' '.repeat(line.length));
      continue;
    }

    if (inIndentedCode) {
      const indentThreshold = listContentIndent + 4;
      const afterQ = info.afterQuotes;
      if (afterQ.trim() === '' || countLeadingSpaces(afterQ) >= indentThreshold || /^ {0,3}\t/.test(afterQ)) {
        blockMaskedLines.push(' '.repeat(line.length));
        continue;
      }
      inIndentedCode = false;
      prevAllowsIndentedCode = true;
    }

    // 追蹤清單項目的內容縮排寬度，以區分清單延續段落、清單內縮排圍欄與頂層 4 空白縮排程式碼區塊。
    if (info.listMarkerLen > 0) {
      listContentIndent = info.listMarkerLen;
      prevAllowsIndentedCode = false;
    } else if (info.afterQuotes.trim() !== '' && countLeadingSpaces(info.afterQuotes) < listContentIndent) {
      listContentIndent = 0;
    }

    const maxBlockIndent = listContentIndent + 3;
    const candidateText = info.listMarkerLen > 0 ? info.afterContainers : info.afterQuotes;
    const candidateOffset = info.listMarkerLen > 0 ? info.afterContainersOffset : info.afterQuotesOffset;
    const candidateSpaces = countLeadingSpaces(candidateText);
    const maxAllowedSpaces = info.listMarkerLen > 0 ? 3 : maxBlockIndent;

    // CommonMark Type 2 HTML 註解區塊優先於圍欄判斷，避免 HTML 註解內的 ``` 開出幽靈圍欄。
    if (candidateSpaces <= maxAllowedSpaces && candidateText.slice(candidateSpaces).startsWith('<!--')) {
      const commentStart = candidateOffset + candidateSpaces;
      const closeIdx = line.indexOf('-->', commentStart + 4);
      if (closeIdx !== -1) {
        const maskEnd = closeIdx + 3;
        blockMaskedLines.push(
          line.slice(0, commentStart) + ' '.repeat(maskEnd - commentStart) + line.slice(maskEnd),
        );
        prevAllowsIndentedCode = true;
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
          activeFence = {
            char: fenceSeq[0],
            length: fenceSeq.length,
            quoteDepth: info.quoteDepth,
            maxCloseIndent: maxBlockIndent,
          };
          blockMaskedLines.push(' '.repeat(line.length));
          continue;
        }
      }
    }

    // 頂層（或超過清單內容縮排 + 4）且前一行非一般段落延續時，遮罩 4 空白／Tab 縮排程式碼區塊。
    const indentCodeThreshold = listContentIndent + 4;
    if (
      prevAllowsIndentedCode
      && info.listMarkerLen === 0
      && info.afterQuotes.trim() !== ''
      && (countLeadingSpaces(info.afterQuotes) >= indentCodeThreshold || (listContentIndent === 0 && /^ {0,3}\t\S/.test(info.afterQuotes)))
    ) {
      inIndentedCode = true;
      blockMaskedLines.push(' '.repeat(line.length));
      continue;
    }

    if (info.afterQuotes.trim() === '') {
      prevAllowsIndentedCode = true;
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(info.afterQuotes) || /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(info.afterQuotes)) {
      listContentIndent = 0;
      prevAllowsIndentedCode = true;
    } else {
      prevAllowsIndentedCode = false;
    }

    blockMaskedLines.push(line);
  }

  const joined = blockMaskedLines.join('\n');
  const len = joined.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = joined[i];

    // 先處理連續反引號組成的 inline code span，避免行內範例中的 `<!--` 干擾後續 HTML 註解掃描。
    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < len && joined[i + tickLen] === '`') {
        tickLen += 1;
      }
      let cursor = i + tickLen;
      let closeStart = -1;
      while (cursor < len) {
        if (joined[cursor] === '\n') {
          let look = cursor + 1;
          while (look < len && (joined[look] === ' ' || joined[look] === '\t')) {
            look += 1;
          }
          if (look < len && joined[look] === '\n') {
            break;
          }
        }
        if (joined[cursor] === '`') {
          let run = 1;
          while (cursor + run < len && joined[cursor + run] === '`') {
            run += 1;
          }
          if (run === tickLen) {
            closeStart = cursor;
            break;
          }
          cursor += run;
          continue;
        }
        cursor += 1;
      }

      if (closeStart !== -1) {
        const spanEnd = closeStart + tickLen;
        out += blankPreservingNewlines(joined, i, spanEnd);
        i = spanEnd;
        continue;
      }
      out += joined.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    // 行中出現的 `<!--` 屬行內語法，不得跨越段落空白行配對遠處的 `-->`，未閉合時更不得吞沒至檔案結尾。
    if (ch === '<' && joined.startsWith('<!--', i)) {
      let scan = i + 4;
      let closeComment = -1;
      while (scan < len) {
        if (joined[scan] === '\n') {
          let look = scan + 1;
          while (look < len && (joined[look] === ' ' || joined[look] === '\t')) {
            look += 1;
          }
          if (look < len && joined[look] === '\n') {
            break;
          }
        }
        if (joined[scan] === '-' && joined.startsWith('-->', scan)) {
          closeComment = scan;
          break;
        }
        scan += 1;
      }
      if (closeComment !== -1) {
        const commentEnd = closeComment + 3;
        out += blankPreservingNewlines(joined, i, commentEnd);
        i = commentEnd;
        continue;
      }
      out += '<!--';
      i += 4;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function isEscapedAt(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function unescapeCommonMarkPunctuation(value) {
  return value.replace(COMMONMARK_ESCAPED_PUNCT_RE, '$1');
}

function parseLinkDestination(rawInsideParens) {
  const trimmed = rawInsideParens.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('<')) {
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '>' && !isEscapedAt(trimmed, i)) {
        return trimmed.slice(1, i).trim();
      }
    }
  }
  // 掃描至第一個未跳脫空白字元以剝離可選的 CommonMark link title，避免正則回溯並保留 `\ ` 跳脫空白。
  let end = trimmed.length;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if ((ch === ' ' || ch === '\t') && !isEscapedAt(trimmed, i)) {
      end = i;
      break;
    }
  }
  return trimmed.slice(0, end);
}

function buildBracketMatchMap(text) {
  const closeForOpen = new Int32Array(text.length).fill(-1);
  const stack = [];
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '[') {
      stack.push(i);
    } else if (ch === ']' && stack.length > 0) {
      closeForOpen[stack.pop()] = i;
    }
  }
  return closeForOpen;
}

function extractInlineMarkdownLinks(line, lineNumber, results) {
  // 預先在 O(n) 配對 `[...]`，避免大量未閉合 `[` 造成二次方重複掃描，並支援巢狀圖片連結。
  const closeForOpen = buildBracketMatchMap(line);
  const ranges = [[0, line.length]];

  while (ranges.length > 0) {
    const [rangeStart, rangeEnd] = ranges.pop();
    let pos = rangeStart;
    while (pos < rangeEnd) {
      const openBracket = line.indexOf('[', pos);
      if (openBracket === -1 || openBracket >= rangeEnd) break;
      // 僅在 `[` 本身被跳脫（`\[`）時略過；`\![label](url)` 的 `[` 未被跳脫，仍是一般連結。
      if (isEscapedAt(line, openBracket)) {
        pos = openBracket + 1;
        continue;
      }

      const closeBracket = closeForOpen[openBracket];
      if (closeBracket === -1 || closeBracket >= rangeEnd || closeBracket + 1 >= rangeEnd || line[closeBracket + 1] !== '(') {
        pos = openBracket + 1;
        continue;
      }

      let parenDepth = 1;
      let cursor = closeBracket + 2;
      let inAngle = false;
      let titleQuote = null;
      while (cursor < rangeEnd && parenDepth > 0) {
        const c = line[cursor];
        if (!isEscapedAt(line, cursor)) {
          if (titleQuote !== null) {
            if (c === titleQuote) titleQuote = null;
          } else if (inAngle) {
            if (c === '>') inAngle = false;
          } else if (c === '<') {
            inAngle = true;
          } else if ((c === '"' || c === '\'') && cursor > closeBracket + 2 && /\s/.test(line[cursor - 1])) {
            // 忽略 link title 引號內的括號，避免 `"a ( title"` 造成目的括號深度失衡。
            titleQuote = c;
          } else if (c === '(') {
            parenDepth += 1;
          } else if (c === ')') {
            parenDepth -= 1;
          }
        }
        if (parenDepth === 0) break;
        cursor += 1;
      }

      if (parenDepth === 0) {
        if (openBracket + 1 < closeBracket) {
          ranges.push([openBracket + 1, closeBracket]);
        }
        const rawDest = line.slice(closeBracket + 2, cursor);
        results.push({
          line: lineNumber,
          rawTarget: parseLinkDestination(rawDest),
        });
        pos = cursor + 1;
      } else {
        pos = openBracket + 1;
      }
    }
  }
}

export function extractMarkdownLinks(markdown) {
  const masked = maskInactiveMarkdown(markdown);
  const lines = masked.split('\n');
  const results = [];
  // CommonMark 規範：參考式連結定義 `[label]: url` 不可中斷段落，只能出現在段落起點（空白行、標題、分隔線或前一筆定義之後）。
  let canOpenRefDef = true;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const lineNumber = lineIdx + 1;

    extractInlineMarkdownLinks(line, lineNumber, results);

    const strippedQuotes = line.replace(/^(?: {0,3}> ?)+/, '');
    if (strippedQuotes.trim() === '') {
      canOpenRefDef = true;
    } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(strippedQuotes) || /^ {0,3}(?:[-*_][ \t]*){3,}$/.test(strippedQuotes)) {
      canOpenRefDef = true;
    } else if (canOpenRefDef) {
      const refMatch = /^ {0,3}\[(?!\^)([^\]]+)\]:[ \t]*(\S+)/.exec(strippedQuotes);
      if (refMatch) {
        const unwrapped = refMatch[2].startsWith('<') && refMatch[2].endsWith('>')
          ? refMatch[2].slice(1, -1)
          : refMatch[2];
        results.push({ line: lineNumber, rawTarget: unwrapped });
        canOpenRefDef = true;
      } else {
        canOpenRefDef = false;
      }
    }
  }

  // 跨行掃描遮罩後文本中的 HTML `<img>` 與 `<a>` 標籤，同時只匹配前綴為空白的 `src`/`href` 以排除 `data-src`。
  const tagRe = /<(?:img|a)(?=[\s/>])([^>]*)>/gi;
  let tagMatch;
  let scanOffset = 0;
  let scanLine = 1;
  while ((tagMatch = tagRe.exec(masked)) !== null) {
    while (scanOffset < tagMatch.index) {
      if (masked[scanOffset] === '\n') scanLine += 1;
      scanOffset += 1;
    }
    const attrs = tagMatch[1];
    const attrRe = /(?:^|\s)(?:src|href)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)')/gi;
    let attrMatch;
    while ((attrMatch = attrRe.exec(attrs)) !== null) {
      const attrVal = (attrMatch[1] ?? attrMatch[2] ?? '').trim();
      results.push({ line: scanLine, rawTarget: attrVal });
    }
  }

  return results;
}

function checkRelativeLinksForFile({ rawRoot, rootReal, mdFile, findings }) {
  const text = readRegularUtf8(mdFile.absPath);
  const extracted = extractMarkdownLinks(text);
  let checkedCount = 0;

  for (const item of extracted) {
    const rawTarget = item.rawTarget.trim();
    if (rawTarget === '') {
      checkedCount += 1;
      findings.push({
        code: 'BROKEN_RELATIVE_LINK',
        path: mdFile.relPath,
        line: item.line,
        message: 'Empty Markdown link destination.',
        remediation: `Provide a valid relative file path or external URL at ${mdFile.relPath}:${item.line}.`,
      });
      continue;
    }

    if (rawTarget.startsWith('#') || /^\/\/[^/\s]/.test(rawTarget)) {
      continue;
    }

    if (/^file:/i.test(rawTarget)) {
      checkedCount += 1;
      findings.push({
        code: 'BROKEN_RELATIVE_LINK',
        path: mdFile.relPath,
        line: item.line,
        message: `Machine-local file:// URI "${rawTarget}" is not portable in repository docs.`,
        remediation: `Replace "${rawTarget}" at ${mdFile.relPath}:${item.line} with a repository-relative path.`,
      });
      continue;
    }

    if (URI_SCHEME_RE.test(rawTarget)) {
      continue;
    }

    checkedCount += 1;

    if (rawTarget.includes('\0')) {
      findings.push({
        code: 'LINK_PATH_TRAVERSAL',
        path: mdFile.relPath,
        line: item.line,
        message: 'Link destination contains forbidden NUL byte.',
        remediation: `Remove control bytes and point ${mdFile.relPath}:${item.line} to a tracked path inside the repository.`,
      });
      continue;
    }

    const withoutAnchor = rawTarget.split('#')[0].split('?')[0].trim();
    if (withoutAnchor === '') {
      continue;
    }

    // 先還原 CommonMark 標點反斜線跳脫（如 `foo\(1\).md` -> `foo(1).md`），再進行 URI 解碼與路徑正規化。
    const unescapedTarget = unescapeCommonMarkPunctuation(withoutAnchor);

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(unescapedTarget);
    } catch {
      findings.push({
        code: 'BROKEN_RELATIVE_LINK',
        path: mdFile.relPath,
        line: item.line,
        message: `Malformed percent-encoding in relative link "${rawTarget}".`,
        remediation: `Fix URI encoding in "${rawTarget}" at ${mdFile.relPath}:${item.line}.`,
      });
      continue;
    }

    if (decodedPath.includes('\0')) {
      findings.push({
        code: 'LINK_PATH_TRAVERSAL',
        path: mdFile.relPath,
        line: item.line,
        message: 'Decoded link destination contains forbidden NUL byte.',
        remediation: `Remove encoded NUL bytes and point ${mdFile.relPath}:${item.line} to a tracked path inside the repository.`,
      });
      continue;
    }

    const normalizedRel = decodedPath.replace(/\\/g, '/');
    if (normalizedRel.startsWith('/')) {
      findings.push({
        code: 'LINK_PATH_TRAVERSAL',
        path: mdFile.relPath,
        line: item.line,
        message: `Absolute link path "${rawTarget}" is disallowed; documentation links must be relative and stay within --root.`,
        remediation: `Rewrite "${rawTarget}" at ${mdFile.relPath}:${item.line} as a relative path inside the repository root.`,
      });
      continue;
    }

    const candidateAbs = resolve(dirname(mdFile.absPath), normalizedRel);
    if (!isWithinRoot(rawRoot, candidateAbs)) {
      findings.push({
        code: 'LINK_PATH_TRAVERSAL',
        path: mdFile.relPath,
        line: item.line,
        message: `Relative link "${rawTarget}" escapes repository root.`,
        remediation: `Restrict "${rawTarget}" at ${mdFile.relPath}:${item.line} to a target inside the repository root.`,
      });
      continue;
    }

    // 逐層檢查路徑片段，避免中間目錄為 symlink 時把讀取導向 `--root` 之外。
    const relFromRoot = relative(rawRoot, candidateAbs);
    const segments = relFromRoot === '' ? [] : relFromRoot.split(sep);
    let cursorAbs = rawRoot;
    let failed = false;

    for (const seg of segments) {
      cursorAbs = join(cursorAbs, seg);
      let st;
      try {
        st = lstatSync(cursorAbs);
      } catch {
        findings.push({
          code: 'BROKEN_RELATIVE_LINK',
          path: mdFile.relPath,
          line: item.line,
          message: `Relative link target "${rawTarget}" does not exist.`,
          remediation: `Update "${rawTarget}" at ${mdFile.relPath}:${item.line} to an existing tracked file or restore the missing target.`,
        });
        failed = true;
        break;
      }

      if (st.isSymbolicLink()) {
        let targetEscapes = false;
        try {
          const resolvedSym = realpathSync(cursorAbs);
          targetEscapes = !isWithinRoot(rootReal, resolvedSym);
        } catch {
          targetEscapes = false;
        }
        findings.push({
          code: targetEscapes ? 'LINK_PATH_TRAVERSAL' : 'BROKEN_RELATIVE_LINK',
          path: mdFile.relPath,
          line: item.line,
          message: targetEscapes
            ? `Relative link "${rawTarget}" traverses a symbolic link escaping repository root.`
            : `Relative link "${rawTarget}" points to a symbolic link, which fail-closed garden checks do not follow.`,
          remediation: `Point "${rawTarget}" at ${mdFile.relPath}:${item.line} directly to a regular tracked file inside the repository.`,
        });
        failed = true;
        break;
      }
    }

    if (!failed) {
      const targetReal = realpathSync(candidateAbs);
      if (!isWithinRoot(rootReal, targetReal)) {
        findings.push({
          code: 'LINK_PATH_TRAVERSAL',
          path: mdFile.relPath,
          line: item.line,
          message: `Resolved link "${rawTarget}" escapes canonical repository root.`,
          remediation: `Point "${rawTarget}" at ${mdFile.relPath}:${item.line} to a tracked path inside the repository.`,
        });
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

function checkNavigationHeaders(files, findings) {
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
      findings.push({
        code: 'MISSING_NAVIGATION_HEADER',
        path: fileObj.relPath,
        line: 1,
        message: `Human-maintained ${ext} file is missing the repository navigation header ("檔案用途：") in its opening lines.`,
        remediation: `Add a concise Traditional Chinese navigation header (${exampleHeader}) at the top of ${fileObj.relPath}.`,
      });
    }
  }
  return checked;
}

function countExecutableTestCalls(tsSource) {
  let cleaned = '';
  const len = tsSource.length;
  let i = 0;

  while (i < len) {
    const ch = tsSource[i];
    const next = i + 1 < len ? tsSource[i + 1] : '';

    if (ch === '/' && next === '/') {
      while (i < len && tsSource[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(tsSource[i] === '*' && tsSource[i + 1] === '/')) {
        if (tsSource[i] === '\n') cleaned += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      cleaned += ' ';
      i += 1;
      while (i < len) {
        if (tsSource[i] === '\\') {
          if (tsSource[i + 1] === '\n') cleaned += '\n';
          i += 2;
          continue;
        }
        if (tsSource[i] === '\n') cleaned += '\n';
        if (tsSource[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    cleaned += ch;
    i += 1;
  }

  // 排除 `regex.test("x")` 等屬性呼叫與 `function test()` 宣告，同時保留 `test(...)`、`it(...)` 與 `test.each(...)` 等參數化測試。
  const testCallRe = /(?:^|[^\w$.])(?:test|it)(?:\s*\.\s*(?:each|only|skip|todo))?\s*\(/g;
  let count = 0;
  let m;
  while ((m = testCallRe.exec(cleaned)) !== null) {
    const prefixOffset = /^[^\w$.]/.test(m[0]) ? 1 : 0;
    const before = cleaned.slice(0, m.index + prefixOffset);
    if (/\bfunction\s+$/.test(before)) continue;
    count += 1;
  }
  return count;
}

function parseDigits(raw) {
  return Number(raw.replace(/,/g, ''));
}

function parseAuthoritativeBenchmark(benchFile, testFile, findings) {
  const rawContent = readRegularUtf8(benchFile.absPath);
  const masked = maskInactiveMarkdown(rawContent);
  const lines = masked.split('\n');
  let latestWave = null;

  // 無條件記錄最後一輪 Wave 結果，避免最新一輪出現未全過（如 380/382）時退回舊輪次而誤判通過（fail-open）。
  const resultLineRe = /\b(?:full\s+regression\s+)?result:\s*\*\*(\d[\d,]{0,15})\/(\d[\d,]{0,15})\*\*/i;
  const verificationCiteRe = /`(\d[\d,]{0,15})`\s+cases\s+in\s+`tests\/unit\/adversarial-benchmark\.test\.ts`/;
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

  const rawLines = rawContent.split('\n');
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (lines[idx].trim() === '' && rawLines[idx].trim() !== '') continue;
    const vm = verificationCiteRe.exec(rawLines[idx]);
    if (vm) {
      verificationLines.push({ count: parseDigits(vm[1]), line: idx + 1 });
    }
  }

  if (latestWave === null) {
    findings.push({
      code: 'ORPHAN_DOC_METRIC',
      path: benchFile.relPath,
      line: 1,
      message: 'Cannot parse authoritative "Result: **N/N**" adversarial benchmark total from docs/adversarial-benchmark.md.',
      remediation: 'Ensure docs/adversarial-benchmark.md records the latest wave result as "Result: **N/N** benchmark cases pass".',
    });
    return null;
  }

  if (latestWave.passed !== latestWave.total) {
    findings.push({
      code: 'BENCHMARK_COUNT_DRIFT',
      path: benchFile.relPath,
      line: latestWave.line,
      message: `Latest adversarial benchmark wave reports ${latestWave.passed}/${latestWave.total} (not a 100% pass).`,
      remediation: `Fix failing adversarial benchmark regressions so ${benchFile.relPath}:${latestWave.line} reaches ${latestWave.total}/${latestWave.total} before claiming full pass in READMEs.`,
    });
  }

  const latestTotal = latestWave.total;

  for (const v of verificationLines) {
    if (v.count !== latestTotal) {
      findings.push({
        code: 'ORPHAN_DOC_METRIC',
        path: benchFile.relPath,
        line: v.line,
        message: `Verification summary cites ${v.count} adversarial benchmark cases, contradicting latest Wave total ${latestTotal} (line ${latestWave.line}).`,
        remediation: `Align ${benchFile.relPath}:${v.line} with the authoritative benchmark total (${latestTotal}).`,
      });
    }
  }

  if (verificationLines.length > 0 && !testFile) {
    findings.push({
      code: 'ORPHAN_DOC_METRIC',
      path: benchFile.relPath,
      line: verificationLines[0].line,
      message: 'docs/adversarial-benchmark.md cites tests/unit/adversarial-benchmark.test.ts, but that test file is missing.',
      remediation: 'Restore tests/unit/adversarial-benchmark.test.ts or update the verification path in docs/adversarial-benchmark.md.',
    });
  } else if (testFile) {
    // 測試檔含迴圈展開的參數化案例（305 個靜態 test() 呼叫於執行期展開為 374 題編號基準案例 + 1 題 [R5-38] 補充回歸測試，共 375 個執行期 test），故純 Node 靜態唯讀模式僅確認至少存在可執行測試定義。
    const actualTestCalls = countExecutableTestCalls(readRegularUtf8(testFile.absPath));
    if (actualTestCalls === 0) {
      findings.push({
        code: 'ORPHAN_DOC_METRIC',
        path: testFile.relPath,
        line: 1,
        message: `Benchmark suite ${testFile.relPath} contains 0 executable test() definitions while docs/adversarial-benchmark.md claims ${latestTotal} cases.`,
        remediation: `Restore executable benchmark test cases in ${testFile.relPath} or update docs/adversarial-benchmark.md.`,
      });
    }
  }

  return latestTotal;
}

// 先以線性關鍵字篩選並限制間距上限 `{0,240}`，避免在大量重複 `NN/NN` 字串上引發多項式正則回溯。
function isHistoricalBenchmarkClause(clauseText, locale) {
  if (locale === 'zh') {
    if (/(?:一路修補至|修補至|目前達|累計達)[ \t]{0,16}\*{0,2}[ \t]{0,16}\d+\/\d+/.test(clauseText)) return false;
    if (clauseText.includes('全數通過') && /\d+\/\d+[^，、；。]{0,240}全數通過/.test(clauseText)) return false;
    return /(?:第[ \t]{0,4}[1-9](?:[ \t]{0,4}[/／–-][ \t]{0,4}[1-9])?[ \t]{0,4}(?:輪|波)|(?:Round|Wave)s?[ \t]{1,4}[1-9])/i.test(clauseText);
  }
  if (/\b(?:up[ \t]+to|currently|now|reaching)[ \t]{1,16}\*{0,2}\d+\/\d+/i.test(clauseText)) return false;
  if (/passing[ \t]+adversarial/i.test(clauseText) && /\d+\/\d+[^,;.]{0,240}\bpassing[ \t]+adversarial\b/i.test(clauseText)) {
    return false;
  }
  return /\b(?:Round|Wave)s?[ \t]{1,4}[1-9](?:[ \t]{0,4}[/–-][ \t]{0,4}[1-9])?\b/i.test(clauseText);
}

function checkReadmeBenchmarkClaims({ readmeFile, locale, authoritativeTotal, findings }) {
  const rawText = readRegularUtf8(readmeFile.absPath);
  const maskedText = maskInactiveMarkdown(rawText);
  const maskedLines = maskedText.split('\n');
  const rawLines = rawText.split('\n');

  const badgeRe = /img\.shields\.io\/badge\/adversarial(?:%20|[+_ -])benchmark-(\d[\d,]{0,15})(?:%2F|\/)(\d[\d,]{0,15})/ig;
  const headingRe = locale === 'zh'
    ? /^(#{1,6})[ \t]*經過[ \t]*(\d[\d,]{0,15})\+?[ \t]*題紅藍對抗/
    : /^(#{1,6})[ \t]+Hardened Against[ \t]+(\d[\d,]{0,15})\+?[ \t]+Adversarial\b/i;

  let sawBadge = false;
  let firstBadgeLine = 1;

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const activeLine = maskedLines[idx];
    if (activeLine.trim() === '') continue;
    const rawLine = rawLines[idx];
    badgeRe.lastIndex = 0;
    let bm;
    while ((bm = badgeRe.exec(rawLine)) !== null) {
      if (!sawBadge) {
        sawBadge = true;
        firstBadgeLine = idx + 1;
      }
      const left = parseDigits(bm[1]);
      const right = parseDigits(bm[2]);
      if (authoritativeTotal === null) {
        findings.push({
          code: 'ORPHAN_DOC_METRIC',
          path: readmeFile.relPath,
          line: idx + 1,
          message: `Adversarial benchmark badge (${left}/${right}) has no backing docs/adversarial-benchmark.md authoritative report.`,
          remediation: `Restore docs/adversarial-benchmark.md or remove the unbacked benchmark badge at ${readmeFile.relPath}:${idx + 1}.`,
        });
      } else if (left !== authoritativeTotal || right !== authoritativeTotal) {
        findings.push({
          code: 'BENCHMARK_COUNT_DRIFT',
          path: readmeFile.relPath,
          line: idx + 1,
          message: `Adversarial badge reports ${left}/${right}, drifting from docs/adversarial-benchmark.md (${authoritativeTotal}/${authoritativeTotal}).`,
          remediation: `Update the adversarial benchmark badge at ${readmeFile.relPath}:${idx + 1} to ${authoritativeTotal}%2F${authoritativeTotal}.`,
        });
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
      findings.push({
        code: 'ORPHAN_DOC_METRIC',
        path: readmeFile.relPath,
        line: headingLine,
        message: `Adversarial benchmark heading (${headingCount}) has no backing docs/adversarial-benchmark.md authoritative report.`,
        remediation: `Restore docs/adversarial-benchmark.md or remove the unbacked benchmark section at ${readmeFile.relPath}:${headingLine}.`,
      });
      continue;
    }

    if (headingCount !== authoritativeTotal) {
      findings.push({
        code: 'BENCHMARK_COUNT_DRIFT',
        path: readmeFile.relPath,
        line: headingLine,
        message: `Section heading cites ${headingCount} adversarial cases, drifting from docs/adversarial-benchmark.md (${authoritativeTotal}).`,
        remediation: `Update the heading at ${readmeFile.relPath}:${headingLine} to ${authoritativeTotal}.`,
      });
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

      const clauses = locale === 'zh'
        ? bodyLine.split(/[，、；：,;]+/)
        : bodyLine.split(/[,;:]+/);

      for (const clause of clauses) {
        // 每個子句最多評估一次歷史輪次語境，維持嚴格線性時間複雜度。
        let historicalChecked = false;
        let isHistorical = false;
        const ratioRe = /\b(\d[\d,]{1,15})\/(\1)\b/g;
        let rm;
        while ((rm = ratioRe.exec(clause)) !== null) {
          const val = parseDigits(rm[1]);
          if (val === authoritativeTotal) {
            sawAuthoritativeRatio = true;
          } else {
            if (!historicalChecked) {
              isHistorical = isHistoricalBenchmarkClause(clause, locale);
              historicalChecked = true;
            }
            if (!isHistorical) {
              findings.push({
                code: 'BENCHMARK_COUNT_DRIFT',
                path: readmeFile.relPath,
                line: bodyIdx + 1,
                message: `Section prose cites stale headline benchmark total ${val}/${val} instead of ${authoritativeTotal}/${authoritativeTotal}.`,
                remediation: `Update ${readmeFile.relPath}:${bodyIdx + 1} to ${authoritativeTotal}/${authoritativeTotal} (or explicitly tie ${val}/${val} to its historical Round 1-4 clause).`,
              });
            }
          }
        }
      }
    }

    if (!sawAuthoritativeRatio) {
      findings.push({
        code: 'BENCHMARK_COUNT_DRIFT',
        path: readmeFile.relPath,
        line: firstBodyLine,
        message: `Adversarial benchmark section does not state the current ${authoritativeTotal}/${authoritativeTotal} pass total from docs/adversarial-benchmark.md.`,
        remediation: `Include the verified ${authoritativeTotal}/${authoritativeTotal} benchmark result in ${readmeFile.relPath}:${firstBodyLine}.`,
      });
    }
  }

  // 若 README 含有對抗基準徽章卻缺少可辨識的基準章節標題，必須回報漂移，避免改標題後靜默跳過內文驗證。
  if (sawBadge && !sawHeading && authoritativeTotal !== null) {
    const expectedHeading = locale === 'zh'
      ? `## 經過 ${authoritativeTotal} 題紅藍對抗與良性對照淬鍊`
      : `## Hardened Against ${authoritativeTotal} Adversarial & Control Cases`;
    findings.push({
      code: 'BENCHMARK_COUNT_DRIFT',
      path: readmeFile.relPath,
      line: firstBadgeLine,
      message: `README includes an adversarial benchmark badge at line ${firstBadgeLine} without a matching benchmark section heading.`,
      remediation: `Add or restore "${expectedHeading}" in ${readmeFile.relPath} so badge and prose metrics stay synchronized.`,
    });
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

function hasEmpiricalCalloutBlock(maskedLines) {
  let blockStart = -1;
  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    if (maskedLines[idx].trimStart().startsWith('>')) {
      if (blockStart === -1) blockStart = idx;
    } else if (blockStart !== -1) {
      if (maskedLines.slice(blockStart, idx).some((l) => l.includes('empirical-150-audit.md'))) {
        return true;
      }
      blockStart = -1;
    }
  }
  return blockStart !== -1 && maskedLines.slice(blockStart).some((l) => l.includes('empirical-150-audit.md'));
}

function checkEmpiricalCalloutDrift({ readmeFile, empiricalSummary, findings }) {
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
      inspectQuoteBlock(maskedLines, blockStart, idx, readmeFile.relPath, validRatios, findings);
      blockStart = -1;
    }
  }
  if (blockStart !== -1) {
    inspectQuoteBlock(maskedLines, blockStart, maskedLines.length, readmeFile.relPath, validRatios, findings);
  }
  return { schemaInvalidWithCallout: false };
}

function inspectQuoteBlock(lines, start, end, relPath, validRatios, findings) {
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
        findings.push({
          code: 'ORPHAN_DOC_METRIC',
          path: relPath,
          line: start + offset + 1,
          message: `Empirical audit ratio (${m[1]} / ${m[2]}) does not match docs/data/empirical-150-summary.json.`,
          remediation: `Synchronize ${relPath}:${start + offset + 1} with docs/data/empirical-150-summary.json.`,
        });
      }
    }
  }
}

export function runGardenCheck(rootDir = DEFAULT_ROOT) {
  const rawRoot = resolve(rootDir);
  let rootStat;
  try {
    rootStat = lstatSync(rawRoot);
  } catch (err) {
    throw new GardenInputError(`Cannot access --root "${rawRoot}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new GardenInputError(`Refusing symbolic link --root: "${rawRoot}"`);
  }
  if (!rootStat.isDirectory()) {
    throw new GardenInputError(`--root is not a directory: "${rawRoot}"`);
  }

  const rootReal = realpathSync(rawRoot);
  const { files, skippedSymlinks } = walkRepository(rawRoot);
  const byRelPath = new Map(files.map((f) => [f.relPath, f]));
  const findings = [];

  const headerFilesChecked = checkNavigationHeaders(files, findings);

  const markdownFiles = files.filter((f) => extname(f.relPath).toLowerCase() === '.md');
  let linksChecked = 0;
  for (const mdFile of markdownFiles) {
    linksChecked += checkRelativeLinksForFile({ rawRoot, rootReal, mdFile, findings });
  }

  const benchFile = byRelPath.get('docs/adversarial-benchmark.md') ?? null;
  const benchTestFile = byRelPath.get('tests/unit/adversarial-benchmark.test.ts') ?? null;
  const authoritativeBenchmarkTotal = benchFile
    ? parseAuthoritativeBenchmark(benchFile, benchTestFile, findings)
    : null;

  const readmeEn = byRelPath.get('README.md');
  if (readmeEn) {
    checkReadmeBenchmarkClaims({
      readmeFile: readmeEn,
      locale: 'en',
      authoritativeTotal: authoritativeBenchmarkTotal,
      findings,
    });
  }

  const readmeZh = byRelPath.get('README.zh-TW.md');
  if (readmeZh) {
    checkReadmeBenchmarkClaims({
      readmeFile: readmeZh,
      locale: 'zh',
      authoritativeTotal: authoritativeBenchmarkTotal,
      findings,
    });
  }

  const empiricalJsonFile = byRelPath.get('docs/data/empirical-150-summary.json');
  if (empiricalJsonFile && (readmeEn || readmeZh)) {
    // 檔案讀取必須獨立於 JSON.parse try/catch 之外，確保 I/O 權限或讀取錯誤維持 exit 2。
    const empiricalRaw = readRegularUtf8(empiricalJsonFile.absPath);
    let empiricalSummary = null;
    try {
      empiricalSummary = JSON.parse(empiricalRaw);
    } catch {
      findings.push({
        code: 'ORPHAN_DOC_METRIC',
        path: empiricalJsonFile.relPath,
        line: 1,
        message: 'docs/data/empirical-150-summary.json is not valid JSON.',
        remediation: `Fix or regenerate ${empiricalJsonFile.relPath} so README empirical metrics can be verified.`,
      });
    }
    if (empiricalSummary !== null) {
      let schemaInvalidWithCallout = false;
      if (readmeEn) {
        schemaInvalidWithCallout = checkEmpiricalCalloutDrift({ readmeFile: readmeEn, empiricalSummary, findings }).schemaInvalidWithCallout || schemaInvalidWithCallout;
      }
      if (readmeZh) {
        schemaInvalidWithCallout = checkEmpiricalCalloutDrift({ readmeFile: readmeZh, empiricalSummary, findings }).schemaInvalidWithCallout || schemaInvalidWithCallout;
      }
      if (schemaInvalidWithCallout) {
        findings.push({
          code: 'ORPHAN_DOC_METRIC',
          path: empiricalJsonFile.relPath,
          line: 1,
          message: 'docs/data/empirical-150-summary.json is missing required studyScope.totalMergedPrs or aggregate count fields needed to verify README empirical callouts.',
          remediation: `Restore complete studyScope and aggregate summary fields in ${empiricalJsonFile.relPath}.`,
        });
      }
    }
  }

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
    ? `, adversarial benchmark=${c.authoritativeBenchmarkTotal}/${c.authoritativeBenchmarkTotal}`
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
    lines.push(`[${f.code}] ${f.path}:${f.line} — ${f.message}`);
    lines.push(`  ${remLabel}: ${f.remediation}`);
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
    writeStderr(`${prefix}: ${err instanceof Error ? err.message : String(err)}\n${usageText(errLocale)}\n`);
    return 2;
  }

  if (opts.help) {
    writeStdout(`${usageText(opts.locale)}\n`);
    return 0;
  }

  let report;
  try {
    report = runGardenCheck(opts.root);
  } catch (err) {
    const prefix = CLI_TEXT.inputErrorPrefix[opts.locale];
    writeStderr(`${prefix}: ${err instanceof Error ? err.message : String(err)}\n`);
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
