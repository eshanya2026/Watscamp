import fs from 'node:fs';
import path from 'node:path';
import { ENV } from './env.js';

export interface CampaignRules {
  version: string;
  appName: string;
  timezoneDefault: string;
  weekStartsOn: string;
  dispatchRules: {
    requireTemplateUsable: boolean;
    requireScheduledTimeArrived: boolean;
    usableTemplateStatuses: string[];
    pendingTemplateStatuses: string[];
    rejectedTemplateStatuses: string[];
    claimableRunStatuses: string[];
    activeRunStatuses: string[];
    launchedRunStatusesForReporting: string[];
    excludedFromLaunchedKpiStatuses: string[];
    userFacingStatuses: string[];
  };
  recipientEligibility: {
    requireActive: boolean;
    allowedConsentStatuses: string[];
    excludedConsentStatuses: string[];
    defaultCountryCode: string;
    validE164Regex: string;
    deduplicateByNormalizedPhone: boolean;
  };
  retryAndConcurrency: {
    maxConcurrentSends: number;
    schedulerPollIntervalMs: number;
    maxRetries: number;
    backoffSeconds: number[];
    requestTimeoutMs: number;
    reconcileOnUncertainTimeout: boolean;
    nonRetryableMetaErrorCodes: string[];
  };
  parameterSanitization: {
    replaceNewlinesAndTabsWithSpace: boolean;
    collapseConsecutiveSpaces: boolean;
    maxParamLength: number;
  };
  replyAttribution: {
    requireExactContextMatch: boolean;
    matchFields: string[];
    leaveAmbiguousUnattributed: boolean;
    optOutKeywords: string[];
  };
  metricsDefinitions: {
    sentTimestampField: string;
    readTimestampField: string;
    failedTimestampField: string;
    replyTimestampField: string;
    launchedTimestampField: string;
    countOneRunPerTargetedDepartment: boolean;
  };
}

function loadCampaignRules(): CampaignRules {
  const candidates = [
    ENV.CAMPAIGN_RULES_PATH,
    path.resolve(process.cwd(), '../shared/campaign-rules.json'),
    path.resolve(process.cwd(), 'shared/campaign-rules.json'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return JSON.parse(fs.readFileSync(candidate, 'utf8')) as CampaignRules;
    }
  }
  throw new Error(`Unable to locate shared campaign-rules.json. Checked: ${candidates.join(', ')}`);
}

export const CAMPAIGN_RULES: CampaignRules = loadCampaignRules();
const VALID_E164_RE = new RegExp(CAMPAIGN_RULES.recipientEligibility.validE164Regex);

export interface NormalizedPhoneResult {
  raw: string;
  digits: string;
  e164: string;
  formatted: string;
  masked: string;
  isValid: boolean;
}

export function normalizePhoneNumber(input: string | null | undefined): NormalizedPhoneResult {
  if (!input) {
    return { raw: '', digits: '', e164: '', formatted: '', masked: '', isValid: false };
  }
  const raw = String(input).trim();
  let digits = raw.replace(/[^0-9]/g, '');

  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('0') && digits.length === 11) {
    digits = digits.slice(1);
  }
  if (digits.length === 10) {
    digits = `${CAMPAIGN_RULES.recipientEligibility.defaultCountryCode}${digits}`;
  }

  const e164 = digits ? `+${digits}` : '';
  const isValid = VALID_E164_RE.test(e164);
  const formatted = isValid ? `+91 ${digits.slice(2, 7)} ${digits.slice(7)}` : raw;
  const masked = isValid ? `+91 ••••• ${digits.slice(-4)}` : 'Invalid number';

  return { raw, digits, e164, formatted, masked, isValid };
}

export function redactPhoneForLogs(input: string | null | undefined): string {
  const norm = normalizePhoneNumber(input);
  if (norm.digits.length >= 4) {
    return `[redacted-***${norm.digits.slice(-4)}]`;
  }
  return '[redacted-phone]';
}

export function sanitizeTemplateParam(val: string | null | undefined): string {
  if (val === null || val === undefined) return '';
  let str = String(val);
  if (CAMPAIGN_RULES.parameterSanitization.replaceNewlinesAndTabsWithSpace) {
    str = str.replace(/[\r\n\t]+/g, ' ');
  }
  if (CAMPAIGN_RULES.parameterSanitization.collapseConsecutiveSpaces) {
    str = str.replace(/\s{2,}/g, ' ');
  }
  return str.trim().slice(0, CAMPAIGN_RULES.parameterSanitization.maxParamLength);
}

export type EligibilityReason = 'eligible' | 'opted_out' | 'inactive' | 'invalid_number';

export function evaluateEmployeeEligibility(emp: {
  active: boolean;
  consentStatus: string;
  normalizedPhone?: string;
  whatsappNumber?: string;
  isValidNumber?: boolean;
}): { eligible: boolean; reason: EligibilityReason } {
  if (CAMPAIGN_RULES.recipientEligibility.requireActive && !emp.active) {
    return { eligible: false, reason: 'inactive' };
  }
  if (!CAMPAIGN_RULES.recipientEligibility.allowedConsentStatuses.includes(emp.consentStatus)) {
    return { eligible: false, reason: 'opted_out' };
  }
  const phoneCheck = normalizePhoneNumber(emp.normalizedPhone || emp.whatsappNumber);
  if (!phoneCheck.isValid || emp.isValidNumber === false) {
    return { eligible: false, reason: 'invalid_number' };
  }
  return { eligible: true, reason: 'eligible' };
}

