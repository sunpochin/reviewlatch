/*
檔案用途：純 Markdown 摘要格式化；所在層：呈現層；主要關聯：cli.ts、messages.ts、gate.ts、history.ts。
*/
import type { Decision } from './gate.ts';
import type { HistoryAuditReport } from './history.ts';
import { text, type MessageKey } from './messages.ts';
import type { Snapshot } from './model.ts';

export function markdownCell(value: string): string {
  // 先移除控制與雙向控制字元，再編碼標點；避免儲存庫內容破壞 GFM 表格或產生可執行 HTML。
  return value.replace(/[\r\n\t]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/[!-/:-@\[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function table(headers: string[], rows: string[][]): string {
  const row = (cells: string[]) => `| ${cells.map(markdownCell).join(' | ')} |`;
  return [row(headers), '| ' + headers.map(() => '---').join(' | ') + ' |', ...rows.map(row)].join('\n');
}

export function markdownDecision(snapshot: Snapshot, decision: Decision): string {
  const t = (key: MessageKey) => text(key);
  const rows = [
    [t('summaryRepository'), snapshot.repository],
    [t('summaryPr'), String(snapshot.number)],
    [t('summaryHead'), snapshot.head.slice(0, 10)],
    [t('summaryBranch'), snapshot.baseBranch],
    [t('summaryResult'), t(decision.ready ? 'ready' : 'blocked')],
  ];
  return table([t('summaryField'), t('summaryValue')], rows)
    + (decision.reasons.length ? '\n\n' + table([t('summaryFinding'), t('summaryDetail')],
      decision.reasons.map((reason) => [t(reason.code), reason.detail ?? ''])) : '');
}

export function markdownHistory(report: HistoryAuditReport): string {
  const t = (key: MessageKey) => text(key);
  const summary = table([t('summaryField'), t('summaryValue')], [
    [t('summaryRepository'), report.repository ?? ''],
    [t(report.mode === 'policy' ? 'historyModePolicy' : 'historyModeBaseline'), t('historySummary')],
    [t('historyTotal'), String(report.summary.totalMerged)],
    [t('historyClean'), String(report.summary.cleanMerged)],
    [t('historyRisky'), String(report.summary.riskyMerged)],
    [t('historyUnpinned'), String(report.summary.unpinnedCheckPrs)],
    [t('summaryResult'), t(report.summary.totalMerged === 0 ? 'historyEmpty' : report.summary.riskyMerged === 0 ? 'historyAllClean' : 'historyGapsFound')],
  ]);
  const findings = report.pullRequests.filter((pr) => !pr.clean).flatMap((pr) =>
    pr.findings.map((finding) => [String(pr.number), pr.head.slice(0, 10), pr.baseBranch, t(finding.code), finding.detail ?? '']));
  return summary + (findings.length ? '\n\n' + table([t('summaryPr'), t('summaryHead'), t('summaryBranch'), t('summaryFinding'), t('summaryDetail')], findings) : '');
}

export function markdownError(code: MessageKey, detail: string | undefined): string {
  return table([text('summaryResult'), text('summaryDetail')], [[text(code), detail ?? '']]);
}
