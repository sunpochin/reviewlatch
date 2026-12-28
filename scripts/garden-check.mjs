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

// 跳過版本控制、安裝產物與執行期審計快取，避免掃描非人工維護或未追蹤產物。
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.audit-cache', 'dist', 'coverage']);
const HEADER_CHECK_EXTENSIONS = new Set(['.md', '.ts', '.mjs']);
const LICENSE_BASENAME_RE = /^LICENSE(?:\.[A-Za-z0-9_-]+)?$/i;
const EXTERNAL_LINK_RE = /^(?:https?:\/\/|mailto:|tel:|data:)/i;

export class GardenInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GardenInputError';
  }
}

export function usageText() {
  return [
    'Usage: node scripts/garden-check.mjs [--root <dir>] [--json] [--help]',
    '',
    'Read-only repository documentation & metric drift checker.',
    'Exit codes: 0 = clean, 1 = drift findings detected, 2 = invalid CLI arguments or I/O error.',
  ].join('\n');
}

export function parseCliArgs(argv) {
  let root = DEFAULT_ROOT;
  let sawRoot = false;
  let json = false;
  let sawJson = false;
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
    throw new GardenInputError(`Unknown argument: ${arg}`);
  }

  return { root, json, help };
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

// 依 CommonMark 優先序遮罩 YAML frontmatter、HTML 註解、fenced/indented code block 與多反引號 inline code，並保留換行以維持精確行號。
export function maskInactiveMarkdown(markdown) {
  let source = normalizeNewlines(markdown);

  // 先遮罩開頭的 YAML frontmatter（如 SKILL.md），避免 frontmatter 欄位被誤判為內文連結。
  if (source.startsWith('---\n')) {
    const closeIdx = source.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const afterClose = closeIdx + 4;
      if (afterClose === source.length || source[afterClose] === '\n') {
        const fmEnd = afterClose < source.length ? afterClose + 1 : afterClose;
        source = blankPreservingNewlines(source, 0, fmEnd) + source.slice(fmEnd);
      }
    }
  }

  const rawLines = source.split('\n');
  const maskedLines = [];
  let activeFence = null;
  let inHtmlComment = false;
  let inIndentedCode = false;
  let inList = false;
  let prevAllowsIndentedCode = true;

  for (const line of rawLines) {
    if (activeFence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === activeFence.char && closeMatch[1].length >= activeFence.length) {
        activeFence = null;
        prevAllowsIndentedCode = true;
      }
      maskedLines.push(' '.repeat(line.length));
      continue;
    }

    if (inIndentedCode) {
      if (line.trim() === '' || /^(?: {4}| {0,3}\t)/.test(line)) {
        maskedLines.push(' '.repeat(line.length));
        continue;
      }
      inIndentedCode = false;
      prevAllowsIndentedCode = true;
    }

    // 註解內部的 ``` 不可開啟圍欄，否則註解結束後的真實連結會被誤遮罩。
    if (!inHtmlComment) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        const fenceSeq = openMatch[1];
        const info = openMatch[2];
        // CommonMark 規範：反引號圍欄的 info string 不得再包含反引號，否則屬於單行行內 code span。
        if (!(fenceSeq[0] === '`' && info.includes('`'))) {
          activeFence = { char: fenceSeq[0], length: fenceSeq.length };
          inList = false;
          maskedLines.push(' '.repeat(line.length));
          continue;
        }
      }

      // 依區塊脈絡遮罩 4 空白／Tab 縮排程式碼區塊，但保留清單項目內的縮排延續內容供檢查。
      if (prevAllowsIndentedCode && !inList && /^(?: {4}| {0,3}\t)\S/.test(line)) {
        inIndentedCode = true;
        maskedLines.push(' '.repeat(line.length));
        continue;
      }
    }

    // 同步追蹤清單與區塊上下文，並就地遮罩單行 inline code 與跨行 HTML 註解，避免行內 `<!--` 或註解內 ``` 互相干擾。
    if (!inHtmlComment) {
      if (line.trim() === '') {
        prevAllowsIndentedCode = true;
      } else if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(line)) {
        inList = true;
        prevAllowsIndentedCode = false;
      } else if (/^ {0,3}#/.test(line)) {
        inList = false;
        prevAllowsIndentedCode = true;
      } else if (!/^(?: {2,}|\t)/.test(line)) {
        inList = false;
        prevAllowsIndentedCode = false;
      } else {
        prevAllowsIndentedCode = false;
      }
    }

    let maskedLine = '';
    let i = 0;
    while (i < line.length) {
      if (inHtmlComment) {
        const closeComment = line.indexOf('-->', i);
        if (closeComment === -1) {
          maskedLine += ' '.repeat(line.length - i);
          i = line.length;
        } else {
          const end = closeComment + 3;
          maskedLine += ' '.repeat(end - i);
          i = end;
          inHtmlComment = false;
        }
        continue;
      }

      const ch = line[i];
      if (ch === '`') {
        let tickLen = 1;
        while (i + tickLen < line.length && line[i + tickLen] === '`') {
          tickLen += 1;
        }
        let cursor = i + tickLen;
        let closeStart = -1;
        while (cursor < line.length) {
          if (line[cursor] === '`') {
            let run = 1;
            while (cursor + run < line.length && line[cursor + run] === '`') {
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
          maskedLine += ' '.repeat(spanEnd - i);
          i = spanEnd;
          continue;
        }
        maskedLine += line.slice(i, i + tickLen);
        i += tickLen;
        continue;
      }

      if (ch === '<' && line.startsWith('<!--', i)) {
        const closeComment = line.indexOf('-->', i + 4);
        if (closeComment === -1) {
          maskedLine += ' '.repeat(line.length - i);
          i = line.length;
          inHtmlComment = true;
        } else {
          const end = closeComment + 3;
          maskedLine += ' '.repeat(end - i);
          i = end;
        }
        continue;
      }

      maskedLine += ch;
      i += 1;
    }

    maskedLines.push(maskedLine);
  }

  return maskedLines.join('\n');
}

function isEscapedAt(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function parseLinkDestination(rawInsideParens) {
  const trimmed = rawInsideParens.trim();
  if (trimmed === '') return '';
  if (trimmed.startsWith('<')) {
    const gt = trimmed.indexOf('>');
    if (gt !== -1) {
      return trimmed.slice(1, gt).trim();
    }
  }
  // 剝離可選的 CommonMark link title（例如 `docs/security.md "Security"`）。
  const match = /^([^\s]+)(?:\s+["'(][\s\S]*)?$/.exec(trimmed);
  return match ? match[1] : trimmed;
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

export function extractMarkdownLinks(markdown) {
  const masked = maskInactiveMarkdown(markdown);
  const lines = masked.split('\n');
  const results = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const lineNumber = lineIdx + 1;

    // 1. 預先在 O(n) 配對 `[...]` 並以不重疊區間佇列支援巢狀圖片連結（如 `[![badge](img)](guide.md)`），避免重複掃描行尾造成 O(n^2)。
    const closeForOpen = buildBracketMatchMap(line);
    const ranges = [[0, line.length]];
    while (ranges.length > 0) {
      const [rangeStart, rangeEnd] = ranges.pop();
      let pos = rangeStart;
      while (pos < rangeEnd) {
        const openBracket = line.indexOf('[', pos);
        if (openBracket === -1 || openBracket >= rangeEnd) break;
        const bangIndex = openBracket > 0 && line[openBracket - 1] === '!' ? openBracket - 1 : openBracket;
        if (isEscapedAt(line, bangIndex)) {
          pos = openBracket + 1;
          continue;
        }

        const closeBracket = closeForOpen[openBracket];
        if (closeBracket === -1 || closeBracket >= rangeEnd || closeBracket + 1 >= rangeEnd || line[closeBracket + 1] !== '(') {
          pos = openBracket + 1;
          continue;
        }

        let depth = 1;
        let cursor = closeBracket + 2;
        let inAngle = false;
        let titleQuote = null;
        while (cursor < rangeEnd && depth > 0) {
          const c = line[cursor];
          if (!isEscapedAt(line, cursor)) {
            if (titleQuote !== null) {
              if (c === titleQuote) titleQuote = null;
            } else if (inAngle) {
              if (c === '>') inAngle = false;
            } else if (c === '<') {
              inAngle = true;
            } else if ((c === '"' || c === "'") && cursor > closeBracket + 2 && /\s/.test(line[cursor - 1])) {
              // 忽略 link title 引號內的括號，避免 `"a ( title"` 造成目的括號深度失衡。
              titleQuote = c;
            } else if (c === '(') {
              depth += 1;
            } else if (c === ')') {
              depth -= 1;
            }
          }
          if (depth === 0) break;
          cursor += 1;
        }

        if (depth === 0) {
          const rawDest = line.slice(closeBracket + 2, cursor);
          results.push({
            line: lineNumber,
            rawTarget: parseLinkDestination(rawDest),
          });
          if (openBracket + 1 < closeBracket) {
            ranges.push([openBracket + 1, closeBracket]);
          }
          pos = cursor + 1;
        } else {
          pos = openBracket + 1;
        }
      }
    }

    // 2. 掃描參考式連結定義 `[id]: target`（排除 `[^footnote]:`）。
    const refMatch = /^ {0,3}\[(?!\^)([^\]]+)\]:[ \t]*(\S+)/.exec(line);
    if (refMatch) {
      const unwrapped = refMatch[2].startsWith('<') && refMatch[2].endsWith('>')
        ? refMatch[2].slice(1, -1)
        : refMatch[2];
      results.push({ line: lineNumber, rawTarget: unwrapped });
    }
  }

  // 3. 跨行掃描完整遮罩文本中的 HTML `<img src="...">` 與 `<a href="...">`，捕捉折行屬性並由偏移量精準反算行號。
  const htmlAttrRe = /<(?:img|a)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let htmlMatch;
  let scanOffset = 0;
  let scanLine = 1;
  while ((htmlMatch = htmlAttrRe.exec(masked)) !== null) {
    while (scanOffset < htmlMatch.index) {
      if (masked[scanOffset] === '\n') scanLine += 1;
      scanOffset += 1;
    }
    const attrVal = (htmlMatch[1] ?? htmlMatch[2] ?? '').trim();
    results.push({ line: scanLine, rawTarget: attrVal });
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

    if (rawTarget.startsWith('#') || EXTERNAL_LINK_RE.test(rawTarget)) {
      continue;
    }

    checkedCount += 1;

    if (/^file:/i.test(rawTarget)) {
      findings.push({
        code: 'BROKEN_RELATIVE_LINK',
        path: mdFile.relPath,
        line: item.line,
        message: `Machine-local file:// URI "${rawTarget}" is not portable in repository docs.`,
        remediation: `Replace "${rawTarget}" at ${mdFile.relPath}:${item.line} with a repository-relative path.`,
      });
      continue;
    }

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

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(withoutAnchor);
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

    // 先解碼 CommonMark 反斜線標點跳脫（例如 `docs/a\(b\).md`），再正規化 `/` 以免把跳脫符號誤當成目錄分隔線。
    const unescapedPath = decodedPath.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
    // 將反斜線正規化為 `/` 後再檢查，防止以 `..\..\` 在不同平台上繞過目錄邊界判斷。
    const normalizedRel = unescapedPath.replace(/\\/g, '/');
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

  // Markdown 若含 YAML frontmatter（例如 Antigravity Skill 的 SKILL.md），允許導覽註解緊接於 frontmatter 之後。
  if (ext === '.md' && slice.startsWith('---\n')) {
    const closeIdx = slice.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const afterClose = closeIdx + 4;
      if (afterClose === slice.length || slice[afterClose] === '\n') {
        slice = slice.slice(afterClose < slice.length ? afterClose + 1 : afterClose);
      }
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

// 移除 JS/TS 註解與字串字面量內容後計算實際執行的 test()/it() 數量，防止文件宣稱數超過真實測試案例數。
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

function parseAuthoritativeBenchmark(benchFile, testFile, findings) {
  const masked = maskInactiveMarkdown(readRegularUtf8(benchFile.absPath));
  const lines = masked.split('\n');
  let latestMatch = null;

  const resultLineRe = /\b(?:full\s+regression\s+)?result:\s*\*\*(\d+)\/(\d+)\*\*/i;
  const verificationCiteRe = /`(\d+)`\s+cases\s+in\s+`tests\/unit\/adversarial-benchmark\.test\.ts`/;
  const verificationLines = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const m = resultLineRe.exec(line);
    if (m) {
      latestMatch = { passed: Number(m[1]), total: Number(m[2]), line: idx + 1 };
    }
    // Section 6 的驗證行含反引號 code span，因此同步檢查原始行（已排除 fenced block 的非空行）。
  }

  const rawLines = readRegularUtf8(benchFile.absPath).split('\n');
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    // 若該行已被 fenced block / HTML comment 完全遮罩為空白，略過不計。
    if (lines[idx].trim() === '' && rawLines[idx].trim() !== '') continue;
    const vm = verificationCiteRe.exec(rawLines[idx]);
    if (vm) {
      verificationLines.push({ count: Number(vm[1]), line: idx + 1 });
    }
  }

  if (latestMatch === null) {
    findings.push({
      code: 'ORPHAN_DOC_METRIC',
      path: benchFile.relPath,
      line: 1,
      message: 'Cannot parse authoritative "Result: **N/N**" adversarial benchmark total from docs/adversarial-benchmark.md.',
      remediation: 'Ensure docs/adversarial-benchmark.md records the latest wave result as "Result: **N/N** benchmark cases pass".',
    });
    return null;
  }

  if (latestMatch.passed !== latestMatch.total) {
    findings.push({
      code: 'ORPHAN_DOC_METRIC',
      path: benchFile.relPath,
      line: latestMatch.line,
      message: `Latest adversarial benchmark wave reports unequal counts ${latestMatch.passed}/${latestMatch.total}.`,
      remediation: `Resolve or update the contradictory benchmark result at ${benchFile.relPath}:${latestMatch.line} instead of relying on an earlier wave.`,
    });
    return null;
  }

  const latestTotal = latestMatch.total;
  const latestLine = latestMatch.line;

  for (const v of verificationLines) {
    if (v.count !== latestTotal) {
      findings.push({
        code: 'ORPHAN_DOC_METRIC',
        path: benchFile.relPath,
        line: v.line,
        message: `Verification summary cites ${v.count} adversarial benchmark cases, contradicting latest Wave result ${latestTotal}/${latestTotal} (line ${latestLine}).`,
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
    // 測試檔內含迴圈展開的參數化案例（305 個靜態 test() 展開為 375 個執行期案例），故靜態唯讀模式僅確認至少存在可執行測試定義。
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

function isHistoricalBenchmarkClause(clauseText, locale) {
  if (locale === 'zh') {
    if (/(?:一路修補至|修補至|目前達|累計達)\s*\*{0,2}\s*\d+\/\d+/.test(clauseText)) return false;
    if (/\d+\/\d+[^，、；。]*全數通過/.test(clauseText)) return false;
    return /(?:第\s*[1-9](?:\s*[/／–-]\s*[1-9])?\s*(?:輪|波)|(?:Round|Wave)s?\s*[1-9])/i.test(clauseText);
  }
  if (/\b(?:up\s+to|currently|now|reaching)\s+\*{0,2}\d+\/\d+/i.test(clauseText)) return false;
  if (/\d+\/\d+[^,;.]*\bpassing\s+adversarial\b/i.test(clauseText)) return false;
  return /\b(?:Round|Wave)s?\s+[1-9](?:\s*[/–-]\s*[1-9])?\b/i.test(clauseText);
}

function checkReadmeBenchmarkClaims({ readmeFile, locale, authoritativeTotal, findings }) {
  const rawText = readRegularUtf8(readmeFile.absPath);
  const maskedText = maskInactiveMarkdown(rawText);
  const maskedLines = maskedText.split('\n');
  const rawLines = rawText.split('\n');

  const badgeRe = /img\.shields\.io\/badge\/adversarial(?:%20|[+_ -])benchmark-(\d+)(?:%2F|\/)(\d+)/ig;
  const headingRe = locale === 'zh'
    ? /^(#{1,6})\s*經過\s*(\d+)\s*題紅藍對抗/
    : /^(#{1,6})\s+Hardened Against\s+(\d+)\s+Adversarial\b/i;

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const activeLine = maskedLines[idx];
    if (activeLine.trim() === '') continue;
    const rawLine = rawLines[idx];
    badgeRe.lastIndex = 0;
    let bm;
    while ((bm = badgeRe.exec(rawLine)) !== null) {
      const left = Number(bm[1]);
      const right = Number(bm[2]);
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

  for (let idx = 0; idx < maskedLines.length; idx += 1) {
    const hm = headingRe.exec(maskedLines[idx]);
    if (!hm) continue;

    const headingLevel = hm[1].length;
    const headingCount = Number(hm[2]);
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
      const nextHeading = /^(#{1,6})\s+\S/.exec(maskedLines[scan]);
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
        const ratioRe = /\b(\d{2,})\/(\1)\b/g;
        let rm;
        while ((rm = ratioRe.exec(clause)) !== null) {
          const val = Number(rm[1]);
          if (val === authoritativeTotal) {
            sawAuthoritativeRatio = true;
          } else if (!isHistoricalBenchmarkClause(clause, locale)) {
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

  // 僅檢查引用 docs/empirical-150-audit.md 的實證區塊（連續 `>` 引言段落），避免干擾無關表格或範例。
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

  const ratioRe = /[(（]\s*(\d[\d,]*)\s*\/\s*(\d[\d,]*)\s*[)）]/g;
  for (let offset = 0; offset < slice.length; offset += 1) {
    const line = slice[offset];
    ratioRe.lastIndex = 0;
    let m;
    while ((m = ratioRe.exec(line)) !== null) {
      const num = Number(m[1].replace(/,/g, ''));
      const den = Number(m[2].replace(/,/g, ''));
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

export function formatHumanReport(report) {
  const c = report.checked;
  const benchNote = c.authoritativeBenchmarkTotal !== null
    ? `, adversarial benchmark=${c.authoritativeBenchmarkTotal}/${c.authoritativeBenchmarkTotal}`
    : '';

  if (report.ok) {
    return `Garden check passed: 0 drift findings (${c.filesScanned} files, ${c.markdownFiles} markdown docs, ${c.linksChecked} relative links, ${c.headerFilesChecked} headers${benchNote}).\n`;
  }

  const lines = [
    `Garden check failed: ${report.findings.length} drift finding(s) detected.`,
    '',
  ];
  for (const f of report.findings) {
    lines.push(`[${f.code}] ${f.path}:${f.line} — ${f.message}`);
    lines.push(`  Remediation: ${f.remediation}`);
  }
  return `${lines.join('\n')}\n`;
}

export function main(argv, writeStdout = (s) => process.stdout.write(s), writeStderr = (s) => process.stderr.write(s)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    writeStderr(`${err instanceof Error ? err.message : String(err)}\n${usageText()}\n`);
    return 2;
  }

  if (opts.help) {
    writeStdout(`${usageText()}\n`);
    return 0;
  }

  let report;
  try {
    report = runGardenCheck(opts.root);
  } catch (err) {
    writeStderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (opts.json) {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeStdout(formatHumanReport(report));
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
