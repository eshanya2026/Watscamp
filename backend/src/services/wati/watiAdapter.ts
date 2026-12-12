import crypto from 'node:crypto';
import { ENV } from '../../config/env.js';
import { CAMPAIGN_RULES, sanitizeTemplateParam } from '../../config/rules.js';
import { ProviderTemplateModel, IProviderTemplate } from '../../models/ProviderTemplate.js';
import { WatiApiLogModel } from '../../models/WatiApiLog.js';
import { WahaAdapter } from './wahaAdapter.js';
import { hasInlineFormatting, toWhatsAppText } from '../ai/messageFormatting.js';

export const FIXED_TEMPLATE_CATEGORY = 'UTILITY' as const;

type RemoteTemplate = {
  name?: string;
  elementName?: string;
  id?: string;
  status?: string;
  category?: unknown;
  rejectedReason?: string;
  reason?: string;
};

export function getUtilityTemplateState(template: RemoteTemplate) {
  const status = (template.status || 'PENDING').trim().toUpperCase();
  const reported = typeof template.category === 'string' ? template.category.trim().toUpperCase() : '';
  const category = reported === 'UTILITY' || reported === 'MARKETING' || reported === 'AUTHENTICATION'
    ? reported
    : undefined;
  if (reported && reported !== FIXED_TEMPLATE_CATEGORY) {
    return {
      status: 'REJECTED',
      category,
      rejectionReason: `WhatsApp classified this template as ${reported}. This app only sends Utility templates. Revise the message before resubmitting.`,
    };
  }
  return {
    status: status === 'APPROVED' && !category ? 'PENDING' : status,
    category,
    rejectionReason: template.rejectedReason || template.reason,
  };
}

export interface TemplateSubmissionInput {
  prefix?: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  templateMode: 'dynamic' | 'fixed';
  fixedTemplateName?: string;
  mediaAttachment?: {
    kind: 'image' | 'video' | 'document';
    fileName: string;
    url: string;
  } | null;
  publicOrigin?: string;
  parameters?: Array<{ name: string; value: string }>;
  demoSimulatePending?: boolean;
  demoApprovalDelayMs?: number;
}

export interface TemplateResolutionResult {
  templateName: string;
  status: string;
  compiledText: string;
  parameters: Array<{ name: string; value: string }>;
  contentHash: string;
  reusedExisting: boolean;
  rejectionReason?: string;
}

export function computeMessageContentHash(input: {
  templateMode: 'dynamic' | 'fixed';
  fixedTemplateName?: string;
  prefix?: string;
  heading: string;
  body: string;
  footer: string;
  mediaAttachment?: { kind: string; url: string } | null;
}): string {
  const canonical = JSON.stringify({
    templateMode: input.templateMode,
    fixedTemplateName: input.fixedTemplateName || '',
    prefix: (input.prefix || '').trim(),
    heading: input.heading.trim(),
    body: input.body.trim(),
    footer: input.footer.trim(),
    ...(input.mediaAttachment?.url
      ? { mediaKind: input.mediaAttachment.kind, mediaUrl: input.mediaAttachment.url }
      : {}),
    ...(input.templateMode === 'dynamic' && [input.prefix || '', input.heading, input.body, input.footer].some(hasInlineFormatting)
      ? { inlineFormatting: 1 }
      : {}),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function compileMessageText(input: {
  prefix?: string;
  heading: string;
  body: string;
  footer: string;
}): string {
  const parts: string[] = [];
  if (input.prefix?.trim()) parts.push(input.prefix.trim());
  if (input.heading.trim()) parts.push(input.heading.trim());
  if (input.body.trim()) parts.push(input.body.trim());
  if (input.footer.trim()) parts.push(input.footer.trim());
  return parts.join('\n\n');
}

export function buildWhatsAppTemplateText(input: Pick<TemplateSubmissionInput, 'prefix' | 'heading' | 'body' | 'footer'>) {
  const prefix = (input.prefix || '').trim();
  const heading = input.heading.trim();
  const footer = input.footer.trim();
  const formattedPrefix = hasInlineFormatting(prefix);
  const formattedHeading = hasInlineFormatting(heading);
  const formattedFooter = hasInlineFormatting(footer);
  const headingInBody = formattedHeading ? toWhatsAppText(heading) : (prefix && heading ? `*${heading}*` : '');

  return {
    header: (formattedPrefix ? '' : prefix || (formattedHeading ? '' : heading)).slice(0, 60),
    body: [
      formattedPrefix ? toWhatsAppText(prefix) : '',
      headingInBody,
      toWhatsAppText(input.body.trim()),
      formattedFooter ? toWhatsAppText(footer) : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    footer: formattedFooter ? '' : footer,
  };
}

function getWatiOrigin(): string {
  try {
    return new URL(ENV.WATI_API_BASE_URL).origin;
  } catch {
    return 'https://live-mt-server.wati.io';
  }
}

async function watiFetchLogged(operation: string, targetUrl: string | URL, init?: RequestInit): Promise<Response> {
  const started = Date.now();
  const method = (init?.method || 'GET').toUpperCase();
  const urlObj = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl;
  const endpoint = urlObj.pathname;
  try {
    const res = await fetch(targetUrl, init);
    const durationMs = Date.now() - started;
    void WatiApiLogModel.create({
      operation,
      method,
      endpoint,
      statusCode: res.status,
      ok: res.ok,
      durationMs,
      ...(res.ok ? {} : { errorMessage: `HTTP ${res.status}` }),
    }).catch(() => {});
    return res;
  } catch (err) {
    const durationMs = Date.now() - started;
    void WatiApiLogModel.create({
      operation,
      method,
      endpoint,
      statusCode: 0,
      ok: false,
      durationMs,
      errorMessage: err instanceof Error ? err.message : 'Network error',
    }).catch(() => {});
    throw err;
  }
}

const templateDeletions = new Set<string>();

export class WatiAdapter {
  public static isDemoMode(): boolean {
    return ENV.WATI_MODE !== 'live';
  }

  public static async testConnection(): Promise<{
    ok: boolean;
    statusCode: number;
    latencyMs: number;
    message: string;
  }> {
    if (this.isDemoMode()) {
      return {
        ok: true,
        statusCode: 200,
        latencyMs: 1,
        message: 'Running in Demo mode (simulated WhatsApp gateway, 0 live WATI calls).',
      };
    }
    if (!ENV.WATI_API_BASE_URL || !ENV.WATI_API_TOKEN) {
      return {
        ok: false,
        statusCode: 0,
        latencyMs: 0,
        message: 'WATI_API_BASE_URL or WATI_API_TOKEN is missing.',
      };
    }
    const started = Date.now();
    const url = `${getWatiOrigin()}/api/ext/v3/messageTemplates?page_number=1&page_size=1`;
    try {
      const res = await watiFetchLogged('connectionTest', url, {
        headers: { Authorization: `Bearer ${ENV.WATI_API_TOKEN}` },
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        return {
          ok: true,
          statusCode: res.status,
          latencyMs,
          message: `Connected to WATI Live API (HTTP ${res.status} in ${latencyMs} ms).`,
        };
      }
      const text = (await res.text().catch(() => '')).slice(0, 200);
      return {
        ok: false,
        statusCode: res.status,
        latencyMs,
        message: text || `WATI returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        statusCode: 0,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : 'Unable to reach WATI API.',
      };
    }
  }

  public static async deleteManagedTemplate(template: Pick<IProviderTemplate,
    'templateName' | 'status' | 'mode' | 'language' | 'contentHash' | 'isFixedTemplate'
  >): Promise<void> {
    const { templateName } = template;
    if (template.status === 'DELETED') return;
    if (!template.contentHash || template.isFixedTemplate || !templateName.startsWith('mapims_')) {
      throw new Error('Only templates created by this app can be deleted from WATI.');
    }
    if (templateDeletions.has(templateName)) {
      throw new Error('This template is being deleted. Try again shortly.');
    }

    templateDeletions.add(templateName);
    try {
      if (template.mode === 'live') {
        if (this.isDemoMode() || !ENV.WATI_API_BASE_URL || !ENV.WATI_API_TOKEN) {
          throw new Error('Connect WATI in live mode to delete this template.');
        }
        await this.deleteLiveTemplate(templateName, template.language);
      }

      await ProviderTemplateModel.updateOne(
        { templateName },
        { $set: { status: 'DELETED' }, $unset: { autoApproveAt: '', rejectionReason: '' } },
      );
    } finally {
      templateDeletions.delete(templateName);
    }
  }

  private static async deleteLiveTemplate(templateName: string, language: string): Promise<void> {
    const lookup = new URL(`${ENV.WATI_API_BASE_URL}/api/v2/getMessageTemplates`);
    lookup.search = new URLSearchParams({ name: templateName, pageNumber: '1', pageSize: '100' }).toString();
    const headers = { Authorization: `Bearer ${ENV.WATI_API_TOKEN}`, Accept: 'application/json' };
    const response = await watiFetchLogged('deleteLookup', lookup, { headers, signal: AbortSignal.timeout(8000) });
    const data = await response.json().catch(() => null) as {
      ok?: boolean;
      result?: unknown;
      messageTemplates?: Array<{ elementName?: string; language?: string | { value?: string }; wabaId?: string }>;
    } | null;
    if (!response.ok || data?.ok === false || data?.result === false || !Array.isArray(data?.messageTemplates)) {
      throw new Error(`WATI could not verify template “${templateName}” (HTTP ${response.status}).`);
    }

    const namedTemplates = data.messageTemplates.filter((item) => item.elementName === templateName);
    if (namedTemplates.length === 0) {
      // A previous delete may have succeeded before the local update could be recorded.
      return;
    }
    const matches = namedTemplates.filter((item) => {
      const languageCode = typeof item.language === 'string' ? item.language : item.language?.value;
      return languageCode === language;
    });
    if (matches.length === 0) {
      throw new Error(`WATI did not return the expected language “${language}” for template “${templateName}”.`);
    }

    const wabaId = matches[0].wabaId;
    if (matches.length !== 1 || !wabaId || !/^\d+$/.test(wabaId)) {
      throw new Error(`WATI did not identify a unique WhatsApp Business Account for template “${templateName}”.`);
    }

    const path = [wabaId, templateName, language].map(encodeURIComponent).join('/');
    const deleted = await watiFetchLogged('deleteTemplate', `${ENV.WATI_API_BASE_URL}/api/v1/whatsApp/templates/${path}`, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    const result = await deleted.json().catch(() => null) as { ok?: boolean; success?: boolean; result?: unknown } | null;
    if (!deleted.ok || result?.ok === false || result?.success === false || result?.result === false) {
      throw new Error(`WATI did not delete template “${templateName}” (HTTP ${deleted.status}). Check the token’s template write permission and try again.`);
    }
  }

  /**
   * Lists templates from local store (demo mode) or synchronizes from live WATI API v3/v1.
   * Never silently substitutes demo results when WATI_MODE=live.
   */
  public static async listTemplates(): Promise<IProviderTemplate[]> {
    if (this.isDemoMode()) {
      return ProviderTemplateModel.find({ category: FIXED_TEMPLATE_CATEGORY, status: { $ne: 'DELETED' } }).sort({ updatedAt: -1 });
    }

    if (!ENV.WATI_API_BASE_URL || !ENV.WATI_API_TOKEN) {
      throw new Error('Live WhatsApp Meta mode requires WhatsApp gateway credentials to be configured.');
    }

    const origin = getWatiOrigin();
    const v3Url = `${origin}/api/ext/v3/messageTemplates?page_number=1&page_size=100`;
    const res = await watiFetchLogged('listTemplates', v3Url, {
      headers: {
        Authorization: `Bearer ${ENV.WATI_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
    });

    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const detail =
        (errJson.message as string) || (errJson.error as string) || `HTTP ${res.status}`;
      throw new Error(`Meta WhatsApp template sync failed (HTTP ${res.status}): ${detail}`);
    }

    const data = (await res.json()) as { templates?: Array<Record<string, unknown>> };
    const templates = Array.isArray(data.templates) ? data.templates : [];

    for (const t of templates) {
      const name = String(t.name || '');
      if (!name) continue;
      const customParams = Array.isArray(t.custom_params)
        ? (t.custom_params as Array<{ name?: string; value?: string; paramName?: string; paramValue?: string }>).map((p) => ({
            paramName: String(p.name || p.paramName || ''),
            paramValue: String(p.value || p.paramValue || ''),
          }))
        : [];
      const headerObj = t.header as { type?: string; text?: string } | undefined;
      const headerText =
        headerObj && String(headerObj.type || '').toLowerCase() === 'text' && headerObj.text
          ? String(headerObj.text)
          : '';

      const { status, category, rejectionReason } = getUtilityTemplateState(t);
      await ProviderTemplateModel.findOneAndUpdate(
        { templateName: name },
        {
          $set: {
            watiTemplateId: t.id ? String(t.id) : undefined,
            status,
            ...(rejectionReason ? { rejectionReason } : {}),
            ...(category ? { category } : {}),
            language: String((t.language_option as { value?: string })?.value || 'en'),
            headerText,
            body: String(t.body || ''),
            footer: t.footer ? String(t.footer) : '',
            customParams,
            mode: 'live',
            reviewedAt: new Date(),
          },
          ...(rejectionReason ? {} : { $unset: { rejectionReason: '' } }),
        },
        { upsert: true, new: true }
      );
    }

    return ProviderTemplateModel.find({ mode: 'live', category: FIXED_TEMPLATE_CATEGORY, status: { $ne: 'DELETED' } }).sort({ updatedAt: -1 });
  }

  /**
   * Resolves a compatible approved provider template or submits a new template if content changed.
   * Respects fixed templates and never alters approved text unexpectedly.
   */
  public static async resolveOrSubmitTemplate(
    input: TemplateSubmissionInput
  ): Promise<TemplateResolutionResult> {
    const contentHash = computeMessageContentHash(input);
    const compiledText = compileMessageText(input);

    // 1. Fixed approved template mode (locked structure + editable parameters)
    if (input.templateMode === 'fixed' && input.fixedTemplateName) {
      const existingFixed = await ProviderTemplateModel.findOne({
        templateName: input.fixedTemplateName,
      });
      if (!existingFixed) {
        throw new Error(`Fixed template "${input.fixedTemplateName}" not found.`);
      }
      const synced = await this.syncTemplateStatus(input.fixedTemplateName);
      const refreshed = (await ProviderTemplateModel.findOne({
        templateName: input.fixedTemplateName,
      }))!;

      const hasPlaceholders = /\{\{[^}]+\}\}/.test(refreshed.body);
      const compiledFixedBody = refreshed.body.includes('{{1}}')
        ? refreshed.body.replace('{{1}}', input.body.trim())
        : hasPlaceholders
          ? refreshed.body
          : input.body.trim() || refreshed.body;
      const fixedCompiled = compileMessageText({
        heading: refreshed.headerText || input.heading,
        body: compiledFixedBody,
        footer: refreshed.footer || input.footer,
      });

      let params: Array<{ name: string; value: string }> = [];
      if (input.parameters && input.parameters.length > 0) {
        params = input.parameters.map((p) => ({
          name: p.name,
          value: sanitizeTemplateParam(p.value),
        }));
      } else if (refreshed.customParams && refreshed.customParams.length > 0) {
        params = refreshed.customParams.map((p, idx) => ({
          name: p.paramName || String(idx + 1),
          value: sanitizeTemplateParam(
            idx === 0 && input.body.trim() && input.body.trim() !== refreshed.body.trim()
              ? toWhatsAppText(input.body)
              : p.paramValue || input.heading || input.title
          ),
        }));
      } else if (hasPlaceholders) {
        params = [{ name: '1', value: sanitizeTemplateParam(toWhatsAppText(input.body)) }];
      }

      return {
        templateName: refreshed.templateName,
        status: synced?.status ?? 'PENDING',
        compiledText: fixedCompiled,
        parameters: params,
        contentHash,
        reusedExisting: true,
        rejectionReason: synced?.rejectionReason,
      };
    }

    // 2. Dynamic mode: reuse an existing APPROVED or PENDING template with identical content hash
    const existingMatch = await ProviderTemplateModel.findOne({
      contentHash,
      status: { $ne: 'DELETED' },
      mode: this.isDemoMode() ? 'demo' : 'live',
      $or: [
        { status: { $in: [...CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses, ...CAMPAIGN_RULES.dispatchRules.pendingTemplateStatuses] } },
        { category: { $in: ['MARKETING', 'AUTHENTICATION'] } },
      ],
    });

    if (existingMatch) {
      const synced = await this.syncTemplateStatus(existingMatch.templateName);
      const latest = (await ProviderTemplateModel.findById(existingMatch._id))!;
      const matchedParams: Array<{ name: string; value: string }> = [];
      if (latest.body.includes('{{1}}')) {
        matchedParams.push({
          name: latest.customParams?.[0]?.paramName || '1',
          value: sanitizeTemplateParam(input.heading || input.title),
        });
      }
      if (latest.body.includes('{{2}}')) {
        matchedParams.push({
          name: latest.customParams?.[1]?.paramName || '2',
          value: sanitizeTemplateParam(toWhatsAppText(input.body)),
        });
      }
      return {
        templateName: latest.templateName,
        status: synced?.status ?? 'PENDING',
        compiledText,
        parameters: matchedParams,
        contentHash,
        reusedExisting: true,
        rejectionReason: synced?.rejectionReason,
      };
    }

    // 3. Submit a new provider template
    const safeSlug = input.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 24);
    const baseName = `mapims_${safeSlug || 'notice'}_${contentHash.slice(0, 8)}`;
    const previouslyDeleted = await ProviderTemplateModel.exists({ templateName: baseName, status: 'DELETED' });
    const templateName = previouslyDeleted ? `${baseName}_${crypto.randomBytes(4).toString('hex')}` : baseName;

    if (this.isDemoMode()) {
      const shouldStartPending = Boolean(input.demoSimulatePending) || (input.demoApprovalDelayMs ?? 0) > 0;
      const status = shouldStartPending ? 'PENDING' : 'APPROVED';
      const autoApproveAt =
        shouldStartPending && (input.demoApprovalDelayMs ?? 0) > 0
          ? new Date(Date.now() + Number(input.demoApprovalDelayMs))
          : undefined;

      await ProviderTemplateModel.findOneAndUpdate(
        { templateName },
        {
          $set: {
            watiTemplateId: `demo_tmpl_${contentHash}`,
            status,
            category: FIXED_TEMPLATE_CATEGORY,
            language: 'en',
            headerText: input.heading || undefined,
            body: input.body,
            footer: input.footer || undefined,
            customParams: [],
            isFixedTemplate: false,
            contentHash,
            mode: 'demo',
            submittedAt: new Date(),
            reviewedAt: status === 'APPROVED' ? new Date() : undefined,
            autoApproveAt,
          },
        },
        { upsert: true, new: true }
      );

      return {
        templateName,
        status,
        compiledText,
        parameters: [],
        contentHash,
        reusedExisting: false,
      };
    }

    // Live WhatsApp Cloud template submission: POST /{tenantId}/api/v1/whatsApp/templates
    if (!ENV.WATI_API_BASE_URL || !ENV.WATI_API_TOKEN) {
      throw new Error('Live WhatsApp Meta mode requires WhatsApp gateway credentials.');
    }

    const { header, body, footer } = buildWhatsAppTemplateText(input);
    const hasMediaHeader = Boolean(input.mediaAttachment?.url);
    const effectiveBody = hasMediaHeader && header ? `${header}\n\n${body}` : body;

    const payload: Record<string, unknown> = {
      type: 'template',
      elementName: templateName,
      category: FIXED_TEMPLATE_CATEGORY,
      subCategory: 'STANDARD',
      language: 'en',
      body: effectiveBody,
      buttonsType: 'NONE',
      buttons: [],
      customParams: [],
    };
    let mediaParam: { paramName: string; paramValue: string } | null = null;
    if (hasMediaHeader && input.mediaAttachment) {
      const rawMediaUrl = input.mediaAttachment.url.trim();
      const baseOrigin = (
        ENV.PUBLIC_MEDIA_ORIGIN ||
        input.publicOrigin ||
        ENV.FRONTEND_ORIGIN ||
        'http://localhost:1006'
      ).replace(/\/$/, '');
      const resolvedMediaUrl = rawMediaUrl.startsWith('/') ? `${baseOrigin}${rawMediaUrl}` : rawMediaUrl;
      if (/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(resolvedMediaUrl)) {
        if (WahaAdapter.isConfigured()) {
          const waha = await WahaAdapter.testConnection();
          if (waha.ok) {
            const reviewedAt = new Date();
            await ProviderTemplateModel.findOneAndUpdate(
              { templateName },
              {
                $set: {
                  watiTemplateId: 'waha_fallback',
                  status: 'APPROVED',
                  category: FIXED_TEMPLATE_CATEGORY,
                  language: 'en',
                  headerText: input.heading || undefined,
                  body: input.body,
                  footer: input.footer || undefined,
                  customParams: [{ paramName: '1', paramValue: resolvedMediaUrl }],
                  isFixedTemplate: false,
                  contentHash,
                  mode: 'live',
                  submittedAt: reviewedAt,
                  reviewedAt,
                },
                $unset: { rejectionReason: '' },
              },
              { upsert: true, new: true }
            );
            return {
              templateName,
              status: 'APPROVED',
              compiledText,
              parameters: [{ name: '1', value: resolvedMediaUrl }],
              contentHash,
              reusedExisting: false,
            };
          }
        }
        throw new Error(
          `Meta WhatsApp cannot fetch uploaded files from localhost (${resolvedMediaUrl}). For Image/PDF/Video templates in Live mode, paste a public HTTPS file URL in chat, set PUBLIC_MEDIA_ORIGIN, or run from your public domain.`
        );
      }
      mediaParam = { paramName: '1', paramValue: resolvedMediaUrl };
      payload.header = {
        type: input.mediaAttachment.kind.toUpperCase(),
        link: '{{1}}',
      };
      payload.customParams = [mediaParam];
    } else if (header) {
      payload.header = { type: 'TEXT', text: header };
    }
    if (footer) {
      payload.footer = footer;
    }

    const submitUrl = `${ENV.WATI_API_BASE_URL}/api/v1/whatsApp/templates`;
    let response: Response | null = null;
    let networkErr: unknown = null;
    try {
      response = await watiFetchLogged('createTemplate', submitUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ENV.WATI_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      networkErr = err;
    }

    const json = response ? ((await response.json().catch(() => ({}))) as Record<string, unknown>) : {};
    const watiFailed = !response || !response.ok || (json.ok === false && !json.result);
    const shouldFailoverToWaha =
      watiFailed &&
      (!response || response.status === 429 || response.status >= 500) &&
      WahaAdapter.isConfigured();

    if (shouldFailoverToWaha) {
      const waha = await WahaAdapter.testConnection();
      if (waha.ok) {
        const reviewedAt = new Date();
        await ProviderTemplateModel.findOneAndUpdate(
          { templateName },
          {
            $set: {
              watiTemplateId: 'waha_fallback',
              status: 'APPROVED',
              category: FIXED_TEMPLATE_CATEGORY,
              language: 'en',
              headerText: input.heading || undefined,
              body: input.body,
              footer: input.footer || undefined,
              customParams: mediaParam ? [mediaParam] : [],
              isFixedTemplate: false,
              contentHash,
              mode: 'live',
              submittedAt: reviewedAt,
              reviewedAt,
            },
            $unset: { rejectionReason: '' },
          },
          { upsert: true, new: true }
        );
        return {
          templateName,
          status: 'APPROVED',
          compiledText,
          parameters: mediaParam ? [{ name: mediaParam.paramName, value: mediaParam.paramValue }] : [],
          contentHash,
          reusedExisting: false,
        };
      }
    }

    if (networkErr) {
      throw networkErr instanceof Error ? networkErr : new Error('Network error reaching WATI API.');
    }

    if (!response || !response.ok || (json.ok === false && !json.result)) {
      console.error('[WATI Template Submit Error]', JSON.stringify({ submitUrl, payload, status: response?.status, json }));
      const errObj = (typeof json.error === 'object' && json.error !== null ? json.error : {}) as {
        message?: string;
        error_user_msg?: string;
        error_user_title?: string;
      };
      const errDetail =
        errObj.error_user_msg ||
        errObj.message ||
        (json.message as string) ||
        (typeof json.error === 'string' ? json.error : '') ||
        `HTTP ${response?.status ?? 0} from Meta WhatsApp template endpoint`;
      throw new Error(`Meta WhatsApp template submission failed (HTTP ${response?.status ?? 0}): ${errDetail}`);
    }

    const submitted = getUtilityTemplateState({
      category: json.category ?? (json.result as { category?: unknown } | undefined)?.category,
      status: 'PENDING',
    });
    await ProviderTemplateModel.findOneAndUpdate(
      { templateName },
      {
        $set: {
          watiTemplateId: (json.id as string) || undefined,
          status: submitted.status,
          category: submitted.category ?? FIXED_TEMPLATE_CATEGORY,
          ...(submitted.rejectionReason ? { rejectionReason: submitted.rejectionReason } : {}),
          language: 'en',
          headerText: input.heading || undefined,
          body: input.body,
          footer: input.footer || undefined,
          customParams: mediaParam ? [mediaParam] : [],
          isFixedTemplate: false,
          contentHash,
          mode: 'live',
          submittedAt: new Date(),
        },
      },
      { upsert: true, new: true }
    );

    return {
      templateName,
      status: submitted.status,
      rejectionReason: submitted.rejectionReason,
      compiledText,
      parameters: mediaParam ? [{ name: mediaParam.paramName, value: mediaParam.paramValue }] : [],
      contentHash,
      reusedExisting: false,
    };
  }

  public static async syncSingleTemplateStatusLive(templateName: string) {
    if (this.isDemoMode() || !ENV.WATI_API_BASE_URL || !ENV.WATI_API_TOKEN) return null;

    const urls = [
      `${getWatiOrigin()}/api/ext/v3/messageTemplates?page_number=1&page_size=100`,
      `${ENV.WATI_API_BASE_URL}/api/v2/getMessageTemplates?pageNumber=1&pageSize=100&name=${encodeURIComponent(templateName)}`,
      `${ENV.WATI_API_BASE_URL}/api/v1/getMessageTemplates`,
    ];
    for (const url of urls) {
      try {
        const res = await watiFetchLogged('syncTemplateStatus', url, {
          headers: { Authorization: `Bearer ${ENV.WATI_API_TOKEN}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { templates?: RemoteTemplate[]; messageTemplates?: RemoteTemplate[] };
        const match = (data.templates ?? data.messageTemplates ?? []).find((t) => (t.name ?? t.elementName) === templateName);
        if (!match) continue;
        const { status, category, rejectionReason } = getUtilityTemplateState(match);
        if (!category && status === 'PENDING' && match.status?.trim().toUpperCase() === 'APPROVED') continue;
        const reviewedAt = new Date();
        await ProviderTemplateModel.updateOne(
          { templateName },
          {
            $set: {
              status,
              ...(category ? { category } : {}),
              ...(match.id ? { watiTemplateId: String(match.id) } : {}),
              ...(rejectionReason ? { rejectionReason } : {}),
              reviewedAt,
            },
            ...(rejectionReason ? {} : { $unset: { rejectionReason: '' } }),
          },
        );
        return { status, rejectionReason, reviewedAt };
      } catch {
        // An unavailable endpoint does not establish Utility approval.
      }
    }
    return null;
  }

  /**
   * Synchronizes the current approval status of a submitted template from local demo timer or live WATI API.
   */
  public static async syncTemplateStatus(templateName: string): Promise<{
    status: string;
    rejectionReason?: string;
    reviewedAt?: Date;
  } | null> {
    if (templateDeletions.has(templateName)) {
      throw new Error('This template is being deleted. Try again shortly.');
    }
    const existing = await ProviderTemplateModel.findOne({ templateName });
    if (!existing) {
      return null;
    }

    if (existing.status === 'DELETED') return { status: 'DELETED' };
    if (existing.watiTemplateId === 'waha_fallback' && existing.status === 'APPROVED') {
      return { status: 'APPROVED', reviewedAt: existing.reviewedAt || new Date() };
    }

    if (this.isDemoMode()) {
      if (existing.category !== FIXED_TEMPLATE_CATEGORY) return getUtilityTemplateState(existing);
      if (
        existing.status === 'PENDING' &&
        existing.autoApproveAt &&
        existing.autoApproveAt.getTime() <= Date.now()
      ) {
        const reviewedAt = new Date();
        await ProviderTemplateModel.updateOne(
          { _id: existing._id },
          { $set: { status: 'APPROVED', reviewedAt } }
        );
        return {
          status: 'APPROVED',
          rejectionReason: undefined,
          reviewedAt,
        };
      }

      return {
        status: existing.status,
        rejectionReason: existing.rejectionReason,
        reviewedAt: existing.reviewedAt,
      };
    }

    const synced = await this.syncSingleTemplateStatusLive(templateName);
    if (synced) return synced;
    if (existing.category !== FIXED_TEMPLATE_CATEGORY || CAMPAIGN_RULES.dispatchRules.rejectedTemplateStatuses.includes(existing.status)) {
      return getUtilityTemplateState(existing);
    }
    return { status: 'PENDING', rejectionReason: 'Waiting for WhatsApp to verify Utility approval.' };
  }
}
