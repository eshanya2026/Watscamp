import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType, HeadingLevel } from 'docx';
import { CampaignRunModel, ICampaignRun } from '../../models/CampaignRun.js';
import { RunRecipientModel, IRunRecipient } from '../../models/RunRecipient.js';
import { formatIstDisplay, resolveDateRange } from '../../utils/timezone.js';
import { classifyFailureRule, RuleOrigin } from './ruleClassifier.js';
import { generateActivityReport } from './activityReportService.js';

export type ReportFormat = 'excel' | 'pdf' | 'docx' | 'csv' | 'json';
export type TatUnit = 'seconds' | 'minutes' | 'hours';
export type RoundingMode = 'round' | 'ceil' | 'floor' | 'none';

export type ReportFieldKey =
  | 'selectionNumber'
  | 'employeeId'
  | 'employeeName'
  | 'department'
  | 'designation'
  | 'phone'
  | 'campaignTitle'
  | 'runId'
  | 'status'
  | 'sentAt'
  | 'deliveredAt'
  | 'readAt'
  | 'failedAt'
  | 'repliedAt'
  | 'tatSentToDelivered'
  | 'tatDeliveredToRead'
  | 'tatSentToRead'
  | 'tatSentToReply'
  | 'errorCode'
  | 'errorReason'
  | 'failureRuleOrigin'
  | 'failureRuleName'
  | 'failureRuleExplanation'
  | 'retryCount'
  | 'resendCount';

export interface ReportColumnSpec {
  key: ReportFieldKey;
  label: string;
}

export interface CustomReportSpec {
  mode: 'single' | 'comparison' | 'user_activity';
  format: ReportFormat;
  title?: string;
  campaignIds?: string[];
  range?: string;
  from?: string;
  to?: string;
  department?: string;
  columns?: ReportColumnSpec[];
  tatUnit?: TatUnit;
  roundingMode?: RoundingMode;
  roundingDecimals?: number;
  includeCharts?: boolean;
}

export const DEFAULT_FIELD_LABELS: Record<ReportFieldKey, string> = {
  selectionNumber: 'S.No',
  employeeId: 'Employee ID',
  employeeName: 'Employee Name',
  department: 'Department',
  designation: 'Designation',
  phone: 'Phone No.',
  campaignTitle: 'Campaign Name',
  runId: 'Run ID',
  status: 'Status',
  sentAt: 'Sent Time (IST)',
  deliveredAt: 'Delivered Time (IST)',
  readAt: 'Read Time (IST)',
  failedAt: 'Failed Time (IST)',
  repliedAt: 'Replied Time (IST)',
  tatSentToDelivered: 'Delivery TAT',
  tatDeliveredToRead: 'Delivery-to-Read TAT',
  tatSentToRead: 'Sent-to-Read TAT',
  tatSentToReply: 'Reply TAT',
  errorCode: 'Error Code',
  errorReason: 'Failure Reason',
  failureRuleOrigin: 'Rule Source (Meta / WATI)',
  failureRuleName: 'Triggered Rule',
  failureRuleExplanation: 'Root Cause Detail',
  retryCount: 'Retries',
  resendCount: 'Resends',
};

export const DEFAULT_COLUMNS: ReportColumnSpec[] = [
  { key: 'selectionNumber', label: 'S.No' },
  { key: 'employeeName', label: 'Employee Name' },
  { key: 'department', label: 'Department' },
  { key: 'phone', label: 'Phone No.' },
  { key: 'status', label: 'Status' },
  { key: 'sentAt', label: 'Sent Time (IST)' },
  { key: 'deliveredAt', label: 'Delivered Time (IST)' },
  { key: 'readAt', label: 'Read Time (IST)' },
  { key: 'tatDeliveredToRead', label: 'Delivery-to-Read TAT' },
  { key: 'failureRuleOrigin', label: 'Rule Source' },
  { key: 'errorReason', label: 'Failure Reason' },
];

export interface RuleBreakdownRow {
  origin: RuleOrigin;
  originLabel: string;
  ruleCode: string;
  ruleName: string;
  explanation: string;
  recommendation: string;
  count: number;
  sharePct: number;
}

export interface CampaignAnalyticsBundle {
  campaignId: string;
  title: string;
  status: string;
  templateName: string;
  startedAtIst: string;
  completedAtIst: string;
  totalRecipients: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  replied: number;
  pending: number;
  deliveryRate: number;
  readRate: number;
  failureRate: number;
  replyRate: number;
  avgTatSentToDelivered: number | null;
  avgTatDeliveredToRead: number | null;
  avgTatSentToRead: number | null;
  departments: Array<{
    department: string;
    total: number;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
    replied: number;
  }>;
  ruleBreakdown: RuleBreakdownRow[];
  metaRuleFailures: number;
  watiRuleFailures: number;
  otherFailures: number;
  rows: Array<Record<string, string | number>>;
}

export interface GeneratedReportResult {
  buffer: Buffer;
  contentType: string;
  fileName: string;
  summaryText: string;
  metricsPreview: Record<string, unknown>;
}

export function applyRounding(
  value: number | null,
  mode: RoundingMode = 'round',
  decimals = 1
): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (mode === 'none') return value;
  const factor = Math.pow(10, Math.max(0, Math.min(4, decimals)));
  const scaled = value * factor;
  if (mode === 'ceil') return Math.ceil(scaled) / factor;
  if (mode === 'floor') return Math.floor(scaled) / factor;
  return Math.round(scaled) / factor;
}

function computeTat(
  start: Date | undefined,
  end: Date | undefined,
  unit: TatUnit,
  roundingMode: RoundingMode,
  decimals: number
): number | null {
  if (!start || !end) return null;
  const diffMs = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) return null;
  let raw = diffMs / 1000;
  if (unit === 'minutes') raw = raw / 60;
  else if (unit === 'hours') raw = raw / 3600;
  return applyRounding(raw, roundingMode, decimals);
}

function unitSuffix(unit: TatUnit): string {
  if (unit === 'seconds') return 's';
  if (unit === 'hours') return 'h';
  return 'm';
}

function resolveColumns(spec: CustomReportSpec): ReportColumnSpec[] {
  const unit = spec.tatUnit || 'minutes';
  const base = spec.columns && spec.columns.length > 0 ? spec.columns : DEFAULT_COLUMNS;
  return base.map((c) => {
    const isDefaultTat =
      (c.key === 'tatSentToDelivered' && c.label === DEFAULT_FIELD_LABELS.tatSentToDelivered) ||
      (c.key === 'tatDeliveredToRead' && c.label === DEFAULT_FIELD_LABELS.tatDeliveredToRead) ||
      (c.key === 'tatSentToRead' && c.label === DEFAULT_FIELD_LABELS.tatSentToRead) ||
      (c.key === 'tatSentToReply' && c.label === DEFAULT_FIELD_LABELS.tatSentToReply);
    return {
      key: c.key,
      label: isDefaultTat ? `${c.label} (${unit})` : c.label || DEFAULT_FIELD_LABELS[c.key] || c.key,
    };
  });
}

function mapRecipientRow(
  rec: IRunRecipient,
  runTitleMap: Map<string, string>,
  columns: ReportColumnSpec[],
  tatUnit: TatUnit,
  roundingMode: RoundingMode,
  decimals: number
): { row: Record<string, string | number>; rule: ReturnType<typeof classifyFailureRule>; tats: { s2d: number | null; d2r: number | null; s2r: number | null } } {
  const rule = classifyFailureRule({
    status: rec.status,
    errorCode: rec.lastErrorCode,
    lastError: rec.lastError,
    failureCategory: rec.failureCategory,
  });

  const s2d = computeTat(rec.sentAt, rec.deliveredAt, tatUnit, roundingMode, decimals);
  const d2r = computeTat(rec.deliveredAt, rec.readAt, tatUnit, roundingMode, decimals);
  const s2r = computeTat(rec.sentAt, rec.readAt, tatUnit, roundingMode, decimals);
  const s2rep = computeTat(rec.sentAt, rec.repliedAt, tatUnit, roundingMode, decimals);

  const allValues: Record<ReportFieldKey, string | number> = {
    selectionNumber: rec.selectionNumber ?? '',
    employeeId: rec.employeeId || '',
    employeeName: rec.employeeName || '',
    department: rec.departmentSnapshot || '',
    designation: rec.designationSnapshot || '',
    phone: rec.normalizedPhone || rec.maskedPhone || '',
    campaignTitle: runTitleMap.get(rec.runId) || rec.campaignId || '',
    runId: rec.runId || '',
    status: rec.status || '',
    sentAt: rec.sentAt ? formatIstDisplay(rec.sentAt) : '-',
    deliveredAt: rec.deliveredAt ? formatIstDisplay(rec.deliveredAt) : '-',
    readAt: rec.readAt ? formatIstDisplay(rec.readAt) : '-',
    failedAt: rec.failedAt ? formatIstDisplay(rec.failedAt) : '-',
    repliedAt: rec.repliedAt ? formatIstDisplay(rec.repliedAt) : '-',
    tatSentToDelivered: s2d !== null ? s2d : '-',
    tatDeliveredToRead: d2r !== null ? d2r : '-',
    tatSentToRead: s2r !== null ? s2r : '-',
    tatSentToReply: s2rep !== null ? s2rep : '-',
    errorCode: rec.lastErrorCode || '-',
    errorReason: rec.lastError || '-',
    failureRuleOrigin: rule.originLabel,
    failureRuleName: rule.ruleName,
    failureRuleExplanation: rule.explanation,
    retryCount: rec.retryCount ?? 0,
    resendCount: rec.resendCount ?? 0,
  };

  const row: Record<string, string | number> = {};
  for (const col of columns) {
    row[col.label] = allValues[col.key] ?? '';
  }
  return { row, rule, tats: { s2d, d2r, s2r } };
}

async function buildBundleForRuns(
  runs: ICampaignRun[],
  recipients: IRunRecipient[],
  spec: CustomReportSpec,
  columns: ReportColumnSpec[]
): Promise<CampaignAnalyticsBundle> {
  const tatUnit = spec.tatUnit || 'minutes';
  const roundingMode = spec.roundingMode || 'round';
  const decimals = spec.roundingDecimals ?? 1;

  const runTitleMap = new Map<string, string>();
  for (const r of runs) runTitleMap.set(r.runId, r.title);

  const primary = runs[0];
  const deptMap = new Map<string, { total: number; sent: number; delivered: number; read: number; failed: number; replied: number }>();
  const ruleMap = new Map<string, RuleBreakdownRow>();

  let sent = 0;
  let delivered = 0;
  let read = 0;
  let failed = 0;
  let replied = 0;
  let pending = 0;
  let metaRuleFailures = 0;
  let watiRuleFailures = 0;
  let otherFailures = 0;

  const s2dVals: number[] = [];
  const d2rVals: number[] = [];
  const s2rVals: number[] = [];
  const rows: Array<Record<string, string | number>> = [];

  for (const rec of recipients) {
    const mapped = mapRecipientRow(rec, runTitleMap, columns, tatUnit, roundingMode, decimals);
    rows.push(mapped.row);

    const st = rec.status;
    if (['sent', 'delivered', 'read'].includes(st) || rec.sentAt) sent += 1;
    if (['delivered', 'read'].includes(st) || rec.deliveredAt) delivered += 1;
    if (st === 'read' || rec.readAt) read += 1;
    if (st === 'failed') failed += 1;
    if (['pending', 'dispatching', 'reconciling'].includes(st)) pending += 1;
    if (rec.repliedAt) replied += 1;

    if (mapped.tats.s2d !== null) s2dVals.push(mapped.tats.s2d);
    if (mapped.tats.d2r !== null) d2rVals.push(mapped.tats.d2r);
    if (mapped.tats.s2r !== null) s2rVals.push(mapped.tats.s2r);

    const dept = rec.departmentSnapshot || 'Unknown';
    const dEntry = deptMap.get(dept) || { total: 0, sent: 0, delivered: 0, read: 0, failed: 0, replied: 0 };
    dEntry.total += 1;
    if (['sent', 'delivered', 'read'].includes(st) || rec.sentAt) dEntry.sent += 1;
    if (['delivered', 'read'].includes(st) || rec.deliveredAt) dEntry.delivered += 1;
    if (st === 'read' || rec.readAt) dEntry.read += 1;
    if (st === 'failed') dEntry.failed += 1;
    if (rec.repliedAt) dEntry.replied += 1;
    deptMap.set(dept, dEntry);

    if (st === 'failed') {
      const rule = mapped.rule;
      if (rule.origin === 'META_RULE') metaRuleFailures += 1;
      else if (rule.origin === 'WATI_RULE') watiRuleFailures += 1;
      else otherFailures += 1;

      const rk = `${rule.origin}|${rule.ruleCode}|${rule.ruleName}`;
      const existing = ruleMap.get(rk);
      if (existing) existing.count += 1;
      else {
        ruleMap.set(rk, {
          origin: rule.origin,
          originLabel: rule.originLabel,
          ruleCode: rule.ruleCode,
          ruleName: rule.ruleName,
          explanation: rule.explanation,
          recommendation: rule.recommendation,
          count: 1,
          sharePct: 0,
        });
      }
    }
  }

  const totalRecipients = recipients.length;
  const denom = Math.max(1, sent + failed);
  const deliveryRate = applyRounding((delivered / denom) * 100, roundingMode, decimals) ?? 0;
  const readRate = applyRounding((read / Math.max(1, delivered || denom)) * 100, roundingMode, decimals) ?? 0;
  const failureRate = applyRounding((failed / denom) * 100, roundingMode, decimals) ?? 0;
  const replyRate = applyRounding((replied / Math.max(1, delivered || denom)) * 100, roundingMode, decimals) ?? 0;

  const avg = (arr: number[]) =>
    arr.length ? applyRounding(arr.reduce((a, b) => a + b, 0) / arr.length, roundingMode, decimals) : null;

  const ruleBreakdown = Array.from(ruleMap.values())
    .map((r) => ({
      ...r,
      sharePct: failed > 0 ? applyRounding((r.count / failed) * 100, roundingMode, decimals) ?? 0 : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const departments = Array.from(deptMap.entries())
    .map(([department, counts]) => ({ department, ...counts }))
    .sort((a, b) => b.total - a.total);

  return {
    campaignId: runs.length === 1 && primary ? primary.campaignId : 'MULTI',
    title:
      runs.length === 1 && primary
        ? primary.title
        : spec.title || `Campaign Report (${runs.length} runs)`,
    status: runs.length === 1 && primary ? primary.status : 'Aggregated',
    templateName: runs.length === 1 && primary ? primary.providerTemplateName : 'Multiple',
    startedAtIst: primary?.actualStartedAt ? formatIstDisplay(primary.actualStartedAt) : '-',
    completedAtIst: primary?.completedAt ? formatIstDisplay(primary.completedAt) : '-',
    totalRecipients,
    sent,
    delivered,
    read,
    failed,
    replied,
    pending,
    deliveryRate,
    readRate,
    failureRate,
    replyRate,
    avgTatSentToDelivered: avg(s2dVals),
    avgTatDeliveredToRead: avg(d2rVals),
    avgTatSentToRead: avg(s2rVals),
    departments,
    ruleBreakdown,
    metaRuleFailures,
    watiRuleFailures,
    otherFailures,
    rows,
  };
}

function sanitizeSheetName(name: string, fallback: string): string {
  const cleaned = name.replace(/[\\/?*[\]:]/g, ' ').trim();
  return (cleaned || fallback).slice(0, 31);
}

function styleHeaderRow(row: ExcelJS.Row, bgHex = '074742') {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgHex } };
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFD1DBD8' } },
      bottom: { style: 'thin', color: { argb: 'FFD1DBD8' } },
      left: { style: 'thin', color: { argb: 'FFD1DBD8' } },
      right: { style: 'thin', color: { argb: 'FFD1DBD8' } },
    };
  });
  row.height = 24;
}

function autoFitColumns(sheet: ExcelJS.Worksheet) {
  sheet.columns.forEach((col) => {
    let maxLen = 12;
    col.eachCell?.({ includeEmpty: false }, (cell) => {
      const len = String(cell.value ?? '').length;
      if (len > maxLen) maxLen = len;
    });
    col.width = Math.min(44, maxLen + 4);
  });
}

function populateRecipientSheet(
  wb: ExcelJS.Workbook,
  sheetName: string,
  bundle: CampaignAnalyticsBundle,
  columns: ReportColumnSpec[],
  tatUnit: TatUnit
) {
  const ws = wb.addWorksheet(sheetName);
  ws.addRow([`APH Connect Campaign Report — ${bundle.title}`]).font = { bold: true, size: 13, color: { argb: '074742' } };
  ws.addRow([
    `Status: ${bundle.status}`,
    `Total: ${bundle.totalRecipients}`,
    `Delivered: ${bundle.delivered} (${bundle.deliveryRate}%)`,
    `Read: ${bundle.read} (${bundle.readRate}%)`,
    `Failed: ${bundle.failed} (${bundle.failureRate}%)`,
    `Avg Delivery->Read TAT: ${bundle.avgTatDeliveredToRead ?? '-'} ${unitSuffix(tatUnit)}`,
  ]);
  ws.addRow([]);

  const headerRow = ws.addRow(columns.map((c) => c.label));
  styleHeaderRow(headerRow);

  for (const row of bundle.rows) {
    ws.addRow(columns.map((c) => row[c.label] ?? ''));
  }
  autoFitColumns(ws);
}

async function generateExcelBuffer(
  bundles: CampaignAnalyticsBundle[],
  spec: CustomReportSpec,
  columns: ReportColumnSpec[]
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'APH Connect CORA AI';
  wb.created = new Date();
  const tatUnit = spec.tatUnit || 'minutes';

  if (spec.mode === 'comparison' && bundles.length >= 2) {
    const [a, b] = bundles;
    populateRecipientSheet(wb, sanitizeSheetName(`1_${a.title}`, 'Campaign_A'), a, columns, tatUnit);
    populateRecipientSheet(wb, sanitizeSheetName(`2_${b.title}`, 'Campaign_B'), b, columns, tatUnit);

    const cmp = wb.addWorksheet('Comparison');
    cmp.addRow(['Campaign Comparison & Root-Cause Analysis (Meta vs WATI Rules)']).font = {
      bold: true,
      size: 14,
      color: { argb: '074742' },
    };
    cmp.addRow([`Generated at (IST): ${formatIstDisplay(new Date())}`, `TAT Unit: ${tatUnit}`]);
    cmp.addRow([]);

    const kpiHeader = cmp.addRow(['Metric', a.title, b.title, 'Difference (A - B)', 'Higher / Better']);
    styleHeaderRow(kpiHeader);

    const kpiRows: Array<[string, number | string, number | string, number | string, string]> = [
      ['Total Recipients', a.totalRecipients, b.totalRecipients, a.totalRecipients - b.totalRecipients, '-'],
      ['Sent', a.sent, b.sent, a.sent - b.sent, a.sent >= b.sent ? a.title : b.title],
      ['Delivered', a.delivered, b.delivered, a.delivered - b.delivered, a.delivered >= b.delivered ? a.title : b.title],
      ['Delivery Rate (%)', a.deliveryRate, b.deliveryRate, applyRounding(a.deliveryRate - b.deliveryRate, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? 0, a.deliveryRate >= b.deliveryRate ? a.title : b.title],
      ['Read', a.read, b.read, a.read - b.read, a.read >= b.read ? a.title : b.title],
      ['Read Rate (%)', a.readRate, b.readRate, applyRounding(a.readRate - b.readRate, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? 0, a.readRate >= b.readRate ? a.title : b.title],
      ['Failed', a.failed, b.failed, a.failed - b.failed, a.failed <= b.failed ? a.title : b.title],
      ['Failure Rate (%)', a.failureRate, b.failureRate, applyRounding(a.failureRate - b.failureRate, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? 0, a.failureRate <= b.failureRate ? a.title : b.title],
      ['Replies', a.replied, b.replied, a.replied - b.replied, a.replied >= b.replied ? a.title : b.title],
      [`Avg Sent->Delivered TAT (${tatUnit})`, a.avgTatSentToDelivered ?? '-', b.avgTatSentToDelivered ?? '-', a.avgTatSentToDelivered !== null && b.avgTatSentToDelivered !== null ? (applyRounding(a.avgTatSentToDelivered - b.avgTatSentToDelivered, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? '-') : '-', '-'],
      [`Avg Delivered->Read TAT (${tatUnit})`, a.avgTatDeliveredToRead ?? '-', b.avgTatDeliveredToRead ?? '-', a.avgTatDeliveredToRead !== null && b.avgTatDeliveredToRead !== null ? (applyRounding(a.avgTatDeliveredToRead - b.avgTatDeliveredToRead, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? '-') : '-', '-'],
      ['Meta Rule Failures', a.metaRuleFailures, b.metaRuleFailures, a.metaRuleFailures - b.metaRuleFailures, a.metaRuleFailures <= b.metaRuleFailures ? a.title : b.title],
      ['WATI Rule Failures', a.watiRuleFailures, b.watiRuleFailures, a.watiRuleFailures - b.watiRuleFailures, a.watiRuleFailures <= b.watiRuleFailures ? a.title : b.title],
      ['Other / Network Failures', a.otherFailures, b.otherFailures, a.otherFailures - b.otherFailures, '-'],
    ];
    for (const r of kpiRows) cmp.addRow(r);

    cmp.addRow([]);
    cmp.addRow(['Root-Cause Breakdown: Which Meta Rule or WATI Rule Caused Lower Delivery']).font = {
      bold: true,
      size: 12,
      color: { argb: '991B1B' },
    };
    const ruleHeader = cmp.addRow([
      'Rule Source',
      'Rule Code',
      'Rule Name',
      `${a.title} Failures`,
      `${b.title} Failures`,
      'Cause Explanation',
      'Recommended Fix',
    ]);
    styleHeaderRow(ruleHeader, '7F1D1D');

    const mergedRules = new Map<string, { originLabel: string; ruleCode: string; ruleName: string; aCount: number; bCount: number; explanation: string; recommendation: string }>();
    for (const r of a.ruleBreakdown) {
      const k = `${r.origin}|${r.ruleCode}|${r.ruleName}`;
      mergedRules.set(k, { originLabel: r.originLabel, ruleCode: r.ruleCode, ruleName: r.ruleName, aCount: r.count, bCount: 0, explanation: r.explanation, recommendation: r.recommendation });
    }
    for (const r of b.ruleBreakdown) {
      const k = `${r.origin}|${r.ruleCode}|${r.ruleName}`;
      const cur = mergedRules.get(k);
      if (cur) cur.bCount = r.count;
      else mergedRules.set(k, { originLabel: r.originLabel, ruleCode: r.ruleCode, ruleName: r.ruleName, aCount: 0, bCount: r.count, explanation: r.explanation, recommendation: r.recommendation });
    }
    if (mergedRules.size === 0) {
      cmp.addRow(['None', '-', 'No failures recorded in either campaign', 0, 0, 'Both campaigns achieved 0 failures.', '-']);
    } else {
      for (const r of mergedRules.values()) {
        cmp.addRow([r.originLabel, r.ruleCode, r.ruleName, r.aCount, r.bCount, r.explanation, r.recommendation]);
      }
    }
    autoFitColumns(cmp);
  } else {
    const bundle = bundles[0];
    const summary = wb.addWorksheet('Summary & Analytics');
    summary.addRow([`APH Connect Campaign Report — ${bundle.title}`]).font = { bold: true, size: 14, color: { argb: '074742' } };
    summary.addRow([`Generated at (IST): ${formatIstDisplay(new Date())}`, `TAT Unit: ${tatUnit}`]);
    summary.addRow([]);

    const kpiHeader = summary.addRow(['KPI Metric', 'Value']);
    styleHeaderRow(kpiHeader);
    [
      ['Total Recipients', bundle.totalRecipients],
      ['Sent', bundle.sent],
      ['Delivered', `${bundle.delivered} (${bundle.deliveryRate}%)`],
      ['Read', `${bundle.read} (${bundle.readRate}%)`],
      ['Failed', `${bundle.failed} (${bundle.failureRate}%)`],
      ['Replies', `${bundle.replied} (${bundle.replyRate}%)`],
      [`Avg Sent->Delivered TAT (${tatUnit})`, bundle.avgTatSentToDelivered ?? '-'],
      [`Avg Delivered->Read TAT (${tatUnit})`, bundle.avgTatDeliveredToRead ?? '-'],
      [`Avg Sent->Read TAT (${tatUnit})`, bundle.avgTatSentToRead ?? '-'],
      ['Meta Rule Failures', bundle.metaRuleFailures],
      ['WATI Rule Failures', bundle.watiRuleFailures],
      ['Other / Network Failures', bundle.otherFailures],
    ].forEach((r) => summary.addRow(r));

    summary.addRow([]);
    const deptHeader = summary.addRow(['Department', 'Total', 'Sent', 'Delivered', 'Read', 'Failed', 'Replies']);
    styleHeaderRow(deptHeader, '0D9488');
    for (const d of bundle.departments) {
      summary.addRow([d.department, d.total, d.sent, d.delivered, d.read, d.failed, d.replied]);
    }

    if (bundle.ruleBreakdown.length > 0) {
      summary.addRow([]);
      const ruleHeader = summary.addRow(['Rule Source', 'Code', 'Rule Name', 'Failures', 'Share (%)', 'Cause Explanation', 'Recommended Fix']);
      styleHeaderRow(ruleHeader, '7F1D1D');
      for (const r of bundle.ruleBreakdown) {
        summary.addRow([r.originLabel, r.ruleCode, r.ruleName, r.count, r.sharePct, r.explanation, r.recommendation]);
      }
    }
    autoFitColumns(summary);

    populateRecipientSheet(wb, 'Recipient Details', bundle, columns, tatUnit);
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}

function drawPdfBarChart(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  title: string,
  bars: Array<{ label: string; value: number; color: string; valueLabel?: string }>
) {
  doc.save();
  doc.roundedRect(x, y, width, height, 6).fillAndStroke('#F7FAF9', '#D6E2DF');
  doc.fillColor('#074742').font('Helvetica-Bold').fontSize(10).text(title, x + 12, y + 10);

  const chartTop = y + 32;
  const chartBottom = y + height - 26;
  const chartHeight = Math.max(40, chartBottom - chartTop);
  const maxVal = Math.max(1, ...bars.map((b) => b.value));
  const slotWidth = (width - 24) / Math.max(1, bars.length);
  const barWidth = Math.min(38, slotWidth * 0.56);

  // Baseline
  doc.moveTo(x + 12, chartBottom).lineTo(x + width - 12, chartBottom).strokeColor('#CBD5E1').lineWidth(0.8).stroke();

  bars.forEach((b, idx) => {
    const cx = x + 12 + idx * slotWidth + (slotWidth - barWidth) / 2;
    const bh = (b.value / maxVal) * (chartHeight - 14);
    const by = chartBottom - bh;
    doc.roundedRect(cx, by, barWidth, Math.max(2, bh), 3).fill(b.color);
    doc.fillColor('#18251F').font('Helvetica-Bold').fontSize(8).text(
      b.valueLabel ?? String(b.value),
      cx - 6,
      Math.max(chartTop - 2, by - 11),
      { width: barWidth + 12, align: 'center' }
    );
    doc.fillColor('#475569').font('Helvetica').fontSize(7.5).text(
      b.label.slice(0, 14),
      cx - 8,
      chartBottom + 5,
      { width: barWidth + 16, align: 'center' }
    );
  });
  doc.restore();
}

function drawPdfGroupedComparisonChart(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  width: number,
  height: number,
  titleA: string,
  titleB: string,
  groups: Array<{ label: string; a: number; b: number }>
) {
  doc.save();
  doc.roundedRect(x, y, width, height, 6).fillAndStroke('#F7FAF9', '#D6E2DF');
  doc.fillColor('#074742').font('Helvetica-Bold').fontSize(10).text('Visual Rate Comparison (%)', x + 12, y + 10);

  // Legend
  doc.roundedRect(x + width - 230, y + 10, 8, 8, 2).fill('#074742');
  doc.fillColor('#18251F').font('Helvetica').fontSize(8).text(titleA.slice(0, 18), x + width - 218, y + 10);
  doc.roundedRect(x + width - 115, y + 10, 8, 8, 2).fill('#2563EB');
  doc.fillColor('#18251F').font('Helvetica').fontSize(8).text(titleB.slice(0, 18), x + width - 103, y + 10);

  const chartTop = y + 32;
  const chartBottom = y + height - 24;
  const chartHeight = Math.max(40, chartBottom - chartTop);
  const maxVal = Math.max(100, ...groups.flatMap((g) => [g.a, g.b]));
  const slotW = (width - 24) / Math.max(1, groups.length);
  const bw = Math.min(20, slotW * 0.28);

  doc.moveTo(x + 12, chartBottom).lineTo(x + width - 12, chartBottom).strokeColor('#CBD5E1').lineWidth(0.8).stroke();

  groups.forEach((g, idx) => {
    const gx = x + 12 + idx * slotW + slotW / 2 - bw - 2;
    const ha = (g.a / maxVal) * (chartHeight - 12);
    const hb = (g.b / maxVal) * (chartHeight - 12);
    doc.roundedRect(gx, chartBottom - ha, bw, Math.max(2, ha), 2).fill('#074742');
    doc.roundedRect(gx + bw + 4, chartBottom - hb, bw, Math.max(2, hb), 2).fill('#2563EB');

    doc.fillColor('#074742').font('Helvetica-Bold').fontSize(7).text(`${g.a}%`, gx - 4, chartBottom - ha - 10, { width: bw + 8, align: 'center' });
    doc.fillColor('#2563EB').font('Helvetica-Bold').fontSize(7).text(`${g.b}%`, gx + bw, chartBottom - hb - 10, { width: bw + 8, align: 'center' });
    doc.fillColor('#475569').font('Helvetica').fontSize(8).text(g.label, gx - 6, chartBottom + 5, { width: bw * 2 + 16, align: 'center' });
  });
  doc.restore();
}

async function generatePdfBuffer(
  bundles: CampaignAnalyticsBundle[],
  spec: CustomReportSpec,
  columns: ReportColumnSpec[]
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const pageWidth = doc.page.width - 72;
    const tatUnit = spec.tatUnit || 'minutes';

    // Header
    doc.roundedRect(36, 32, pageWidth, 52, 8).fill('#074742');
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(15).text(
      spec.mode === 'comparison' ? 'APH Connect — Campaign Comparison Report' : `APH Connect — ${bundles[0].title}`,
      50,
      44,
      { width: pageWidth - 28 }
    );
    doc.fillColor('#CCFBF1').font('Helvetica').fontSize(8.5).text(
      `Generated: ${formatIstDisplay(new Date())} | TAT Unit: ${tatUnit} | Rounding: ${spec.roundingMode || 'round'} (${spec.roundingDecimals ?? 1} dec)`,
      50,
      65
    );

    let y = 96;

    if (spec.mode === 'comparison' && bundles.length >= 2) {
      const [a, b] = bundles;
      const colW = (pageWidth - 12) / 2;

      // Left & Right side-by-side Campaign Cards
      const drawSideCard = (bundle: CampaignAnalyticsBundle, cx: number, accent: string, tag: string) => {
        doc.roundedRect(cx, y, colW, 152, 6).fillAndStroke('#FFFFFF', '#CBD5E1');
        doc.roundedRect(cx, y, colW, 24, 6).fill(accent);
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(9.5).text(`${tag}: ${bundle.title.slice(0, 34)}`, cx + 10, y + 7, { width: colW - 20 });

        const lines: Array<[string, string]> = [
          ['Status / Template', `${bundle.status} · ${bundle.templateName}`],
          ['Recipients', String(bundle.totalRecipients)],
          ['Delivered', `${bundle.delivered} (${bundle.deliveryRate}%)`],
          ['Read', `${bundle.read} (${bundle.readRate}%)`],
          ['Failed', `${bundle.failed} (${bundle.failureRate}%)`],
          ['Replies', `${bundle.replied} (${bundle.replyRate}%)`],
          ['Avg Delivery TAT', `${bundle.avgTatSentToDelivered ?? '-'} ${unitSuffix(tatUnit)}`],
          ['Avg Read TAT', `${bundle.avgTatDeliveredToRead ?? '-'} ${unitSuffix(tatUnit)}`],
          ['Meta vs WATI Failures', `Meta: ${bundle.metaRuleFailures} | WATI: ${bundle.watiRuleFailures}`],
        ];
        let ly = y + 32;
        for (const [k, v] of lines) {
          doc.fillColor('#64748B').font('Helvetica').fontSize(8).text(k, cx + 10, ly);
          doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(8).text(v, cx + 115, ly, { width: colW - 125, align: 'right' });
          ly += 13;
        }
      };

      drawSideCard(a, 36, '#074742', 'LEFT · CAMPAIGN A');
      drawSideCard(b, 36 + colW + 12, '#1D4ED8', 'RIGHT · CAMPAIGN B');
      y += 164;

      // Grouped Comparison Bar Chart
      if (spec.includeCharts !== false) {
        drawPdfGroupedComparisonChart(doc, 36, y, pageWidth, 138, a.title, b.title, [
          { label: 'Delivery %', a: a.deliveryRate, b: b.deliveryRate },
          { label: 'Read %', a: a.readRate, b: b.readRate },
          { label: 'Reply %', a: a.replyRate, b: b.replyRate },
          { label: 'Failed %', a: a.failureRate, b: b.failureRate },
        ]);
        y += 150;
      }

      // Root-Cause Analysis: Why Less Delivery (Meta vs WATI Rules)
      if (y > 620) { doc.addPage(); y = 40; }
      doc.fillColor('#7F1D1D').font('Helvetica-Bold').fontSize(11).text('Why Delivery Was Lower — Meta Rules vs WATI Rules', 36, y);
      y += 16;

      const lowerBundle = a.deliveryRate <= b.deliveryRate ? a : b;
      const higherBundle = a.deliveryRate <= b.deliveryRate ? b : a;
      const gap = applyRounding(higherBundle.deliveryRate - lowerBundle.deliveryRate, spec.roundingMode || 'round', spec.roundingDecimals ?? 1) ?? 0;

      const gapText = `${lowerBundle.title} had ${lowerBundle.deliveryRate}% delivery vs ${higherBundle.title} at ${higherBundle.deliveryRate}% (gap: ${gap}%). Failures breakdown — Meta Rules: ${lowerBundle.metaRuleFailures}, WATI Rules: ${lowerBundle.watiRuleFailures}, Network/Other: ${lowerBundle.otherFailures}.`;
      doc.fillColor('#334155').font('Helvetica').fontSize(8.5).text(gapText, 36, y, { width: pageWidth });
      y += doc.heightOfString(gapText, { width: pageWidth }) + 10;

      const mergedRules = new Map<string, { originLabel: string; ruleCode: string; ruleName: string; aCount: number; bCount: number; explanation: string }>();
      for (const r of a.ruleBreakdown) {
        const k = `${r.origin}|${r.ruleCode}|${r.ruleName}`;
        mergedRules.set(k, { originLabel: r.originLabel, ruleCode: r.ruleCode, ruleName: r.ruleName, aCount: r.count, bCount: 0, explanation: r.explanation });
      }
      for (const r of b.ruleBreakdown) {
        const k = `${r.origin}|${r.ruleCode}|${r.ruleName}`;
        const cur = mergedRules.get(k);
        if (cur) cur.bCount = r.count;
        else mergedRules.set(k, { originLabel: r.originLabel, ruleCode: r.ruleCode, ruleName: r.ruleName, aCount: 0, bCount: r.count, explanation: r.explanation });
      }

      if (mergedRules.size === 0) {
        doc.fillColor('#0F766E').font('Helvetica-Bold').fontSize(9).text('No Meta or WATI rule failures occurred in either campaign.', 36, y);
      } else {
        for (const r of mergedRules.values()) {
          const titleLine = `[${r.originLabel.toUpperCase()}] ${r.ruleName} — ${a.title.slice(0, 18)}: ${r.aCount} | ${b.title.slice(0, 18)}: ${r.bCount}`;
          doc.font('Helvetica-Bold').fontSize(8.5);
          const th = doc.heightOfString(titleLine, { width: pageWidth - 16 });
          doc.font('Helvetica').fontSize(7.8);
          const eh = doc.heightOfString(r.explanation, { width: pageWidth - 16 });
          const cardH = th + eh + 16;
          if (y + cardH > 770) { doc.addPage(); y = 40; }
          doc.roundedRect(36, y, pageWidth, cardH, 4).fillAndStroke('#FEF2F2', '#FECACA');
          doc.fillColor(r.originLabel === 'Meta Rule' ? '#991B1B' : '#9A3412').font('Helvetica-Bold').fontSize(8.5).text(titleLine, 44, y + 6, { width: pageWidth - 16 });
          doc.fillColor('#475569').font('Helvetica').fontSize(7.8).text(r.explanation, 44, y + 10 + th, { width: pageWidth - 16 });
          y += cardH + 6;
        }
      }
    } else {
      // Single / Aggregated Report PDF
      const bundle = bundles[0];
      const kpis = [
        { label: 'Total', value: String(bundle.totalRecipients), color: '#0F172A' },
        { label: 'Sent', value: String(bundle.sent), color: '#074742' },
        { label: 'Delivered', value: `${bundle.delivered} (${bundle.deliveryRate}%)`, color: '#0D9488' },
        { label: 'Read', value: `${bundle.read} (${bundle.readRate}%)`, color: '#2563EB' },
        { label: 'Failed', value: `${bundle.failed} (${bundle.failureRate}%)`, color: '#B91C1C' },
        { label: 'Avg Read TAT', value: `${bundle.avgTatDeliveredToRead ?? '-'} ${unitSuffix(tatUnit)}`, color: '#6D28D9' },
      ];
      const boxW = (pageWidth - 25) / 6;
      kpis.forEach((k, idx) => {
        const bx = 36 + idx * (boxW + 5);
        doc.roundedRect(bx, y, boxW, 44, 5).fillAndStroke('#FFFFFF', '#D6E2DF');
        doc.fillColor('#64748B').font('Helvetica').fontSize(7.5).text(k.label, bx + 6, y + 7, { width: boxW - 12 });
        doc.fillColor(k.color).font('Helvetica-Bold').fontSize(9.5).text(k.value, bx + 6, y + 21, { width: boxW - 12 });
      });
      y += 56;

      if (spec.includeCharts !== false) {
        drawPdfBarChart(doc, 36, y, pageWidth, 130, 'Campaign Delivery Funnel', [
          { label: 'Sent', value: bundle.sent, color: '#074742' },
          { label: 'Delivered', value: bundle.delivered, color: '#0D9488', valueLabel: `${bundle.delivered} (${bundle.deliveryRate}%)` },
          { label: 'Read', value: bundle.read, color: '#2563EB', valueLabel: `${bundle.read} (${bundle.readRate}%)` },
          { label: 'Replied', value: bundle.replied, color: '#6D28D9' },
          { label: 'Failed', value: bundle.failed, color: '#DC2626' },
        ]);
        y += 142;

        if (bundle.departments.length > 0) {
          const topDepts = bundle.departments.slice(0, 6);
          drawPdfBarChart(
            doc,
            36,
            y,
            pageWidth,
            130,
            'Top Departments (Delivered Count)',
            topDepts.map((d) => ({ label: d.department, value: d.delivered, color: '#0D9488' }))
          );
          y += 142;
        }
      }

      if (bundle.ruleBreakdown.length > 0) {
        if (y > 660) { doc.addPage(); y = 40; }
        doc.fillColor('#7F1D1D').font('Helvetica-Bold').fontSize(10.5).text('Failure Root-Cause Analysis (Meta Rules vs WATI Rules)', 36, y);
        y += 16;
        for (const r of bundle.ruleBreakdown.slice(0, 6)) {
          const titleLine = `[${r.originLabel}] ${r.ruleName} — ${r.count} failed (${r.sharePct}%)`;
          doc.font('Helvetica-Bold').fontSize(8.2);
          const th = doc.heightOfString(titleLine, { width: pageWidth - 16 });
          doc.font('Helvetica').fontSize(7.5);
          const eh = doc.heightOfString(r.explanation, { width: pageWidth - 16 });
          const cardH = th + eh + 14;
          if (y + cardH > 770) { doc.addPage(); y = 40; }
          doc.roundedRect(36, y, pageWidth, cardH, 4).fillAndStroke('#FEF2F2', '#FECACA');
          doc.fillColor('#991B1B').font('Helvetica-Bold').fontSize(8.2).text(titleLine, 44, y + 5, { width: pageWidth - 16 });
          doc.fillColor('#475569').font('Helvetica').fontSize(7.5).text(r.explanation, 44, y + 9 + th, { width: pageWidth - 16 });
          y += cardH + 6;
        }
      }

      // Recipient Detail Table (top 80 rows cleanly formatted with dynamic row heights & repeating headers)
      if (bundle.rows.length > 0) {
        if (y > 650) { doc.addPage(); y = 40; }
        doc.fillColor('#074742').font('Helvetica-Bold').fontSize(10.5).text(
          `Recipient Details (${Math.min(bundle.rows.length, 80)} of ${bundle.rows.length} rows)`,
          36,
          y
        );
        y += 16;
        const visibleCols = columns.slice(0, 7);
        const colW = pageWidth / visibleCols.length;
        const drawRecHeader = () => {
          doc.roundedRect(36, y, pageWidth, 22, 3).fill('#074742');
          visibleCols.forEach((col, i) => {
            doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(7.2).text(col.label, 40 + i * colW, y + 6, { width: colW - 8 });
          });
          y += 22;
        };
        drawRecHeader();
        bundle.rows.slice(0, 80).forEach((row, rIdx) => {
          doc.font('Helvetica').fontSize(7);
          let maxH = 11;
          visibleCols.forEach((col) => {
            const val = String(row[col.label] ?? '-');
            const h = doc.heightOfString(val, { width: colW - 8 });
            if (h > maxH) maxH = h;
          });
          const rowH = maxH + 8;
          if (y + rowH > 775) {
            doc.addPage();
            y = 40;
            drawRecHeader();
          }
          doc.rect(36, y, pageWidth, rowH).fillAndStroke(rIdx % 2 === 1 ? '#F7FAF9' : '#FFFFFF', '#E2E8F0');
          visibleCols.forEach((col, i) => {
            doc.fillColor('#1E293B').font('Helvetica').fontSize(7).text(String(row[col.label] ?? '-'), 40 + i * colW, y + 4, { width: colW - 8 });
          });
          y += rowH;
        });
      }
    }

    const pageRange = doc.bufferedPageRange();
    for (let i = 0; i < pageRange.count; i += 1) {
      doc.switchToPage(i);
      doc
        .fillColor('#94A3B8')
        .font('Helvetica')
        .fontSize(7.5)
        .text(`APH Connect · Page ${i + 1} of ${pageRange.count}`, 36, doc.page.height - 26, {
          width: pageWidth,
          align: 'right',
        });
    }

    doc.end();
  });
}

function generateCsvBuffer(bundles: CampaignAnalyticsBundle[], columns: ReportColumnSpec[]): Buffer {
  const allRows = bundles.flatMap((b) => b.rows);
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = columns.map((c) => esc(c.label)).join(',');
  const body = allRows.map((r) => columns.map((c) => esc(r[c.label])).join(',')).join('\r\n');
  return Buffer.from('\uFEFF' + header + '\r\n' + body, 'utf-8');
}

export async function generateCustomReport(spec: CustomReportSpec): Promise<GeneratedReportResult> {
  if (spec.mode === 'user_activity') {
    const res = await generateActivityReport(spec.format);
    return { ...res, metricsPreview: { mode: 'user_activity', format: spec.format } };
  }
  const columns = resolveColumns(spec);
  const tatUnit = spec.tatUnit || 'minutes';

  let runs: ICampaignRun[] = [];
  if (spec.campaignIds && spec.campaignIds.length > 0) {
    runs = await CampaignRunModel.find({ campaignId: { $in: spec.campaignIds } }).sort({ createdAt: -1 });
  } else {
    const range = resolveDateRange({ range: spec.range || 'this_month', from: spec.from, to: spec.to });
    runs = await CampaignRunModel.find({
      createdAt: { $gte: range.startUtc, $lte: range.endUtc },
    }).sort({ createdAt: -1 });
  }

  if (runs.length === 0) {
    throw new Error('No matching campaign runs found for the requested report filters.');
  }

  const bundles: CampaignAnalyticsBundle[] = [];
  if (spec.mode === 'comparison' && spec.campaignIds && spec.campaignIds.length >= 2) {
    for (const cid of spec.campaignIds.slice(0, 2)) {
      const cRuns = runs.filter((r) => r.campaignId === cid);
      const runIds = cRuns.map((r) => r.runId);
      const recFilter: Record<string, unknown> = { runId: { $in: runIds } };
      if (spec.department) recFilter.departmentSnapshot = new RegExp(`^${spec.department}$`, 'i');
      const recs = await RunRecipientModel.find(recFilter).sort({ selectionNumber: 1 });
      bundles.push(await buildBundleForRuns(cRuns, recs, spec, columns));
    }
  } else {
    const runIds = runs.map((r) => r.runId);
    const recFilter: Record<string, unknown> = { runId: { $in: runIds } };
    if (spec.department) recFilter.departmentSnapshot = new RegExp(`^${spec.department}$`, 'i');
    const recs = await RunRecipientModel.find(recFilter).sort({ selectionNumber: 1 });
    bundles.push(await buildBundleForRuns(runs, recs, spec, columns));
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const baseSlug = (spec.mode === 'comparison' ? 'campaign_comparison' : bundles[0].title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 36);

  if (spec.format === 'excel') {
    const buffer = await generateExcelBuffer(bundles, spec, columns);
    return {
      buffer,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileName: `${baseSlug || 'report'}_${stamp}.xlsx`,
      summaryText:
        spec.mode === 'comparison' && bundles.length >= 2
          ? `Generated 3-sheet Excel comparison (${bundles[0].title} vs ${bundles[1].title} + Comparison & Meta/WATI Root-Cause sheet).`
          : `Generated Excel report for ${bundles[0].title} (${bundles[0].totalRecipients} recipients, ${tatUnit} TAT).`,
      metricsPreview: { mode: spec.mode, format: spec.format, campaigns: bundles.map((b) => ({ title: b.title, delivered: b.delivered, deliveryRate: b.deliveryRate, failed: b.failed, metaRuleFailures: b.metaRuleFailures, watiRuleFailures: b.watiRuleFailures })) },
    };
  }

  if (spec.format === 'pdf') {
    const buffer = await generatePdfBuffer(bundles, spec, columns);
    return {
      buffer,
      contentType: 'application/pdf',
      fileName: `${baseSlug || 'report'}_${stamp}.pdf`,
      summaryText:
        spec.mode === 'comparison' && bundles.length >= 2
          ? `Generated side-by-side PDF comparison (${bundles[0].title} vs ${bundles[1].title}) with charts and Meta vs WATI rule root-cause breakdown.`
          : `Generated visual PDF report with charts for ${bundles[0].title} (${bundles[0].totalRecipients} recipients).`,
      metricsPreview: { mode: spec.mode, format: spec.format, campaigns: bundles.map((b) => ({ title: b.title, delivered: b.delivered, deliveryRate: b.deliveryRate, failed: b.failed, metaRuleFailures: b.metaRuleFailures, watiRuleFailures: b.watiRuleFailures })) },
    };
  }

  if (spec.format === 'docx') {
    const mkRow = (cells: string[], bold = false) =>
      new TableRow({
        children: cells.map(
          (text) =>
            new TableCell({
              children: [new Paragraph({ children: [new TextRun({ text, bold, size: 18 })] })],
            })
        ),
      });
    const sections = bundles.map((b) => ({
      children: [
        new Paragraph({ text: `APH Connect Campaign Report — ${b.title}`, heading: HeadingLevel.HEADING_1 }),
        new Paragraph({
          text: `Status: ${b.status} | Total: ${b.totalRecipients} | Delivered: ${b.delivered} (${b.deliveryRate}%) | Read: ${b.read} (${b.readRate}%) | Failed: ${b.failed} (${b.failureRate}%)`,
        }),
        new Paragraph({ text: '' }),
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            mkRow(columns.slice(0, 8).map((c) => c.label), true),
            ...b.rows.slice(0, 100).map((r) => mkRow(columns.slice(0, 8).map((c) => String(r[c.label] ?? '-')))),
          ],
        }),
      ],
    }));
    const doc = new Document({ sections });
    const buffer = Buffer.from(await Packer.toBuffer(doc));
    return {
      buffer,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileName: `${baseSlug || 'report'}_${stamp}.docx`,
      summaryText: `Generated Word (.docx) report for ${bundles.map((b) => b.title).join(' vs ')}.`,
      metricsPreview: { mode: spec.mode, format: spec.format },
    };
  }

  if (spec.format === 'csv') {
    const buffer = generateCsvBuffer(bundles, columns);
    return {
      buffer,
      contentType: 'text/csv; charset=utf-8',
      fileName: `${baseSlug || 'report'}_${stamp}.csv`,
      summaryText: `Generated CSV report (${columns.map((c) => c.label).join(', ')}).`,
      metricsPreview: { mode: spec.mode, format: spec.format, rows: bundles.reduce((s, b) => s + b.rows.length, 0) },
    };
  }

  const jsonPayload = {
    generatedAtIst: formatIstDisplay(new Date()),
    mode: spec.mode,
    tatUnit,
    columns: columns.map((c) => c.label),
    campaigns: bundles,
  };
  return {
    buffer: Buffer.from(JSON.stringify(jsonPayload, null, 2), 'utf-8'),
    contentType: 'application/json; charset=utf-8',
    fileName: `${baseSlug || 'report'}_${stamp}.json`,
    summaryText: `Generated JSON report with full campaign metrics, Meta/WATI rule breakdown, and ${bundles.reduce((s, b) => s + b.rows.length, 0)} rows.`,
    metricsPreview: { mode: spec.mode, format: spec.format },
  };
}

