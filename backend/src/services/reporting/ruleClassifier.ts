export type RuleOrigin = 'META_RULE' | 'WATI_RULE' | 'INTERNAL_OR_NETWORK' | 'NONE';

export interface RuleClassification {
  origin: RuleOrigin;
  originLabel: string;
  ruleCode: string;
  ruleName: string;
  explanation: string;
  recommendation: string;
}

const META_ERROR_CATALOG: Array<{
  codes: string[];
  patterns: RegExp[];
  ruleName: string;
  explanation: string;
  recommendation: string;
}> = [
  {
    codes: ['131049'],
    patterns: [/131049/, /ecosystem/i, /healthy\s*ecosystem/i, /frequency\s*cap/i, /marketing\s*limit/i, /engagement/i],
    ruleName: 'Meta Per-User Marketing / Frequency Cap (131049)',
    explanation: 'Meta blocked delivery to protect user engagement because the recipient recently hit Meta’s per-user marketing/frequency limit.',
    recommendation: 'Use strict UTILITY category templates for operational circulars or space out sends to this recipient.',
  },
  {
    codes: ['131026'],
    patterns: [/131026/, /undeliverable/i, /not\s*a\s*whatsapp/i, /not\s*on\s*whatsapp/i, /incapable/i, /outdated/i],
    ruleName: 'Meta Undeliverable / Not on WhatsApp (131026)',
    explanation: 'Meta could not deliver because the phone number is not registered on WhatsApp, the user has an outdated WhatsApp version, or has not accepted Meta’s latest Terms.',
    recommendation: 'Verify the employee’s active WhatsApp phone number in the Employee Directory.',
  },
  {
    codes: ['131047'],
    patterns: [/131047/, /24[\s-]*hour/i, /re-?engagement/i, /session\s*window/i],
    ruleName: 'Meta 24-Hour Customer Service Window Expired (131047)',
    explanation: 'More than 24 hours elapsed since the user’s last reply, so Meta requires an approved template message instead of a free-form session message.',
    recommendation: 'Send using an approved Meta template rather than a session reply.',
  },
  {
    codes: ['131050'],
    patterns: [/131050/, /opt[\s-]*out/i, /stopped\s*promotions/i, /blocked\s*marketing/i],
    ruleName: 'Meta User Opt-Out / Marketing Block (131050)',
    explanation: 'The recipient opted out of receiving marketing/promotional WhatsApp messages from this business on Meta.',
    recommendation: 'Exclude opted-out users from promotional sends; use Utility templates only for essential alerts.',
  },
  {
    codes: ['131048', '131056'],
    patterns: [/131048/, /131056/, /spam\s*rate/i, /pair\s*rate/i, /too\s*many\s*messages\s*to\s*this/i],
    ruleName: 'Meta Spam / Pair Rate Limit (131048 / 131056)',
    explanation: 'Meta throttled messages because too many messages were sent from this WABA to the same recipient or too quickly, triggering Meta’s spam/pair rate limit.',
    recommendation: 'Reduce send frequency to the same recipient and avoid duplicate campaign triggers.',
  },
  {
    codes: ['130429', '131016', '131000'],
    patterns: [/130429/, /131016/, /131000/, /throughput/i, /cloud\s*api\s*rate/i, /meta\s*service\s*unavailable/i],
    ruleName: 'Meta Cloud API Throughput / Service Limit (130429 / 131016)',
    explanation: 'Meta Cloud API temporarily rejected or throttled the request due to WABA throughput limits or transient Meta server issues.',
    recommendation: 'Retry failed recipients in smaller batches or check WABA messaging tier limits.',
  },
  {
    codes: ['132000', '132001', '132005', '132007', '132012', '132015', '132016'],
    patterns: [/132000/, /132001/, /132012/, /132015/, /132016/, /template\s*does\s*not\s*exist/i, /parameter\s*format/i, /template\s*paused/i, /template\s*disabled/i, /policy\s*violation/i],
    ruleName: 'Meta Template Policy / Parameter / Paused Rule (132xxx)',
    explanation: 'Meta rejected the message because the template is paused/disabled by Meta quality monitoring, language is missing, or parameter format mismatched.',
    recommendation: 'Check Meta Business Manager / WATI template status and ensure exact parameter count and approved wording.',
  },
  {
    codes: ['131021', '131031'],
    patterns: [/131021/, /131031/, /account\s*locked/i, /business\s*account/i, /restricted/i],
    ruleName: 'Meta WABA Account / Recipient Restriction (131021 / 131031)',
    explanation: 'Meta blocked delivery due to a WhatsApp Business Account restriction or recipient-side account restriction.',
    recommendation: 'Review Meta WhatsApp Manager account health and policy notifications.',
  },
];

const WATI_ERROR_CATALOG: Array<{
  patterns: RegExp[];
  ruleName: string;
  explanation: string;
  recommendation: string;
}> = [
  {
    patterns: [/template.*not\s*approved/i, /unapproved\s*template/i, /template.*pending/i, /template.*not\s*found/i, /wati.*template/i],
    ruleName: 'WATI Template Approval / Sync Rule',
    explanation: 'WATI rejected the dispatch because the template is not yet approved/synced in WATI or template name does not match.',
    recommendation: 'Sync templates in WATI and wait for APPROVED status before launching.',
  },
  {
    patterns: [/429/, /too\s*many\s*requests/i, /wati.*rate/i, /rate\s*limit/i, /throttl/i],
    ruleName: 'WATI API Rate Limit (HTTP 429)',
    explanation: 'WATI gateway throttled the API call because concurrent requests exceeded WATI’s API rate limit.',
    recommendation: 'Lower dispatcher concurrency or let automatic retry backoff handle it.',
  },
  {
    patterns: [/invalid\s*(phone|number|whatsapp)/i, /validwhatsappnumber/i, /bad\s*phone/i, /country\s*code/i, /malformed\s*number/i],
    ruleName: 'WATI Phone / Contact Validation Rule',
    explanation: 'WATI rejected the recipient before Meta handoff due to an invalid phone format or missing country code.',
    recommendation: 'Normalize employee phone numbers to E.164 (e.g. 91XXXXXXXXXX) in the directory.',
  },
  {
    patterns: [/credit/i, /balance/i, /quota/i, /subscription/i, /wati.*unauthorized/i, /401/, /403/, /channel\s*disconnected/i],
    ruleName: 'WATI Account / Credit / Channel Rule',
    explanation: 'WATI blocked sending due to insufficient WATI conversation credits, expired token, or disconnected WhatsApp channel.',
    recommendation: 'Check WATI billing/credits, API token, and connected phone channel status.',
  },
  {
    patterns: [/wati/i, /gateway/i, /webhook/i, /media.*fail/i, /invalid\s*media/i],
    ruleName: 'WATI Gateway / Media Validation Rule',
    explanation: 'WATI gateway returned a validation or media attachment error before/during message dispatch.',
    recommendation: 'Verify the attached media URL is publicly reachable and under WATI/Meta size limits.',
  },
];

export function classifyFailureRule(params: {
  status?: string;
  errorCode?: string;
  lastError?: string;
  failureCategory?: string;
}): RuleClassification {
  const status = String(params.status || '').toLowerCase();
  const code = String(params.errorCode || '').trim();
  const err = String(params.lastError || '').trim();
  const cat = String(params.failureCategory || '').trim().toLowerCase();

  if (status !== 'failed' && !code && !err) {
    return {
      origin: 'NONE',
      originLabel: 'Delivered / No Failure',
      ruleCode: '-',
      ruleName: 'None',
      explanation: 'Message did not fail.',
      recommendation: '-',
    };
  }

  const combined = `${code} ${err} ${cat}`;

  for (const entry of META_ERROR_CATALOG) {
    if ((code && entry.codes.includes(code)) || entry.patterns.some((p) => p.test(combined))) {
      return {
        origin: 'META_RULE',
        originLabel: 'Meta Rule',
        ruleCode: code || entry.codes[0],
        ruleName: entry.ruleName,
        explanation: entry.explanation,
        recommendation: entry.recommendation,
      };
    }
  }

  for (const entry of WATI_ERROR_CATALOG) {
    if (entry.patterns.some((p) => p.test(combined))) {
      return {
        origin: 'WATI_RULE',
        originLabel: 'WATI Rule',
        ruleCode: code || 'WATI',
        ruleName: entry.ruleName,
        explanation: entry.explanation,
        recommendation: entry.recommendation,
      };
    }
  }

  if (/meta/i.test(combined)) {
    return {
      origin: 'META_RULE',
      originLabel: 'Meta Rule',
      ruleCode: code || 'META',
      ruleName: 'Meta WhatsApp Policy / Delivery Rule',
      explanation: err || 'Meta rejected or failed to deliver the WhatsApp message.',
      recommendation: 'Inspect the Meta error code in WhatsApp Manager and ensure Utility template compliance.',
    };
  }

  if (cat === 'invalid_phone' || /missing\s*phone/i.test(combined)) {
    return {
      origin: 'WATI_RULE',
      originLabel: 'WATI Rule',
      ruleCode: code || 'INVALID_PHONE',
      ruleName: 'WATI / Directory Phone Format Rule',
      explanation: err || 'Phone number could not pass WATI WhatsApp number validation.',
      recommendation: 'Fix the employee phone number in Employee Directory.',
    };
  }

  return {
    origin: 'INTERNAL_OR_NETWORK',
    originLabel: 'Network / Gateway',
    ruleCode: code || cat || 'UNKNOWN',
    ruleName: err ? `Delivery Failure (${code || cat || 'Gateway'})` : 'Unclassified Delivery Failure',
    explanation: err || 'Message failed during dispatch or reconciliation without a specific Meta/WATI error code.',
    recommendation: 'Retry failed recipients or inspect provider webhook logs for this run.',
  };
}

