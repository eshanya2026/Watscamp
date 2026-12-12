import { GoogleGenAI } from '@google/genai';
import ExcelJS from 'exceljs';
import { ENV } from '../../config/env.js';

export type MediaKind = 'image' | 'video' | 'document';

export interface MediaAnalysisResult {
  kind: MediaKind;
  summary: string;
  isRelated: boolean;
  relevanceNote: string;
}

export interface UrlUtilityRiskResult {
  hasRiskyUrl: boolean;
  urls: string[];
  reason: string;
}

const DIRECT_MEDIA_EXT_RE = /\.(?:pdf|png|jpe?g|webp|gif|mp4|mov|webm|doc|docx|xls|xlsx|csv|txt)(?:\?.*)?$/i;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"{}|\\^`[\]]+/gi;

export function classifyMediaKind(mimeType: string, fileName: string): MediaKind {
  const mime = (mimeType || '').toLowerCase();
  const lowerName = (fileName || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(?:png|jpe?g|webp|gif|bmp|svg)$/.test(lowerName)) {
    return 'image';
  }
  if (mime.startsWith('video/') || /\.(?:mp4|mov|webm|avi|mkv)$/.test(lowerName)) {
    return 'video';
  }
  return 'document';
}

export function extractUrlsFromText(text: string): string[] {
  const matches = text.match(URL_RE) || [];
  return Array.from(new Set(matches.map((u) => u.replace(/[.,;!?)]+$/, ''))));
}

export function isDirectMediaUrl(url: string): boolean {
  return DIRECT_MEDIA_EXT_RE.test(url.trim());
}

/**
 * Checks whether a campaign message or user prompt contains web URLs/links that
 * Meta may classify as MARKETING instead of UTILITY (risking partial delivery or rejection).
 */
export function detectUrlUtilityRisk(text: string): UrlUtilityRiskResult {
  const urls = extractUrlsFromText(text);
  if (urls.length === 0) {
    return { hasRiskyUrl: false, urls: [], reason: '' };
  }

  // Direct uploaded media header URLs hosted by our own /api/uploads path are attached as WATI media headers, not body links
  const bodyUrls = urls.filter((u) => !u.includes('/api/uploads/campaigns/') && !isDirectMediaUrl(u));
  if (bodyUrls.length === 0) {
    return { hasRiskyUrl: false, urls: [], reason: '' };
  }

  const hasShortener = bodyUrls.some((u) => /\b(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|rb\.gy|cutt\.ly|forms\.gle)\b/i.test(u));
  const reason = hasShortener
    ? 'Using shortened or external web links in the template will not get 100% delivery — Meta may block it.'
    : 'Using a link in the template will not get 100% delivery — Meta may block it from reaching all staff.';

  return {
    hasRiskyUrl: true,
    urls: bodyUrls,
    reason,
  };
}

async function extractTextPreviewForDocument(fileName: string, mimeType: string, buffer: Buffer): Promise<string | null> {
  const lower = fileName.toLowerCase();
  if (mimeType.startsWith('text/') || /\.(?:txt|csv|json|md|html)$/i.test(lower)) {
    return buffer.toString('utf8').slice(0, 12000);
  }
  if (lower.endsWith('.xlsx')) {
    try {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
      const lines: string[] = [];
      for (const ws of wb.worksheets.slice(0, 2)) {
        lines.push(`Sheet: ${ws.name}`);
        for (let r = 1; r <= Math.min(25, ws.rowCount); r++) {
          const vals = (ws.getRow(r).values as unknown[]).slice(1).map((v) => String(v ?? '').trim()).filter(Boolean);
          if (vals.length > 0) lines.push(vals.join(' | '));
        }
      }
      return lines.join('\n').slice(0, 10000);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reads and analyzes the entire uploaded file (PDF, image, video, text, spreadsheet)
 * using Gemini multimodal understanding and checks whether it matches the campaign topic
 * BEFORE attaching it to the template.
 */
export async function analyzeUploadedMediaForCampaign(params: {
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  campaignTitle: string;
  campaignHeading: string;
  campaignBody: string;
}): Promise<MediaAnalysisResult> {
  const kind = classifyMediaKind(params.mimeType, params.fileName);
  const hasCampaignContext = Boolean(params.campaignHeading.trim() || params.campaignBody.trim());

  const textPreview = await extractTextPreviewForDocument(params.fileName, params.mimeType, params.buffer);
  const supportsGeminiInline =
    params.buffer.length <= 15 * 1024 * 1024 &&
    (params.mimeType === 'application/pdf' ||
      params.mimeType.startsWith('image/') ||
      params.mimeType.startsWith('video/') ||
      kind === 'image');

  if (!ENV.DEMO_MODE && ENV.GEMINI_API_KEY && (supportsGeminiInline || textPreview)) {
    try {
      const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });
      const campaignContext = hasCampaignContext
        ? `Campaign Title: "${params.campaignTitle}"\nHeading: "${params.campaignHeading}"\nBody: "${params.campaignBody}"`
        : 'No campaign draft text yet (user is uploading a file to start/attach to a hospital staff notice).';

      const promptText = `You are reviewing a file uploaded by a hospital administrator for a WhatsApp Utility campaign.
File name: "${params.fileName}" (${params.mimeType || kind})
${campaignContext}
${textPreview ? `\nExtracted file text:\n${textPreview}` : ''}

Tasks:
1. Read/inspect the entire file carefully and write a clear, plain-language 1–2 sentence summary of what the file actually contains.
2. Determine if this file is related/appropriate for the campaign above.
   - If there is NO campaign draft text yet, set isRelated: true.
   - If the file clearly belongs to a completely different topic/event/person (e.g. campaign is about Christmas Celebration or Quality Meeting, and the file is an unrelated personal photo, random meme, unrelated invoice, or a different event/notice), set isRelated: false and explain why clearly in relevanceNote.
   - Otherwise set isRelated: true.
Output valid JSON only: {"summary": string, "isRelated": boolean, "relevanceNote": string}.`;

      const inputParts: Array<{ type: string; text?: string; data?: string; mime_type?: string }> = [
        { type: 'text', text: promptText },
      ];
      if (!textPreview && supportsGeminiInline) {
        const cleanMime =
          params.mimeType ||
          (kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'application/pdf');
        const inlineType =
          cleanMime === 'application/pdf' ? 'document' : kind === 'video' ? 'video' : 'image';
        inputParts.push({
          type: inlineType,
          data: params.buffer.toString('base64'),
          mime_type: cleanMime,
        });
      }

      const deadlineAt = Date.now() + 8_500;
      for (const model of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite']) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs < 1_000) break;
        try {
          const interaction = await Promise.race([
            ai.interactions.create({
              model,
              input: inputParts as unknown as string,
              store: false,
              response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                  type: 'object',
                  properties: {
                    summary: { type: 'string' },
                    isRelated: { type: 'boolean' },
                    relevanceNote: { type: 'string' },
                  },
                  required: ['summary', 'isRelated', 'relevanceNote'],
                },
              },
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Media analysis timeout')), Math.min(remainingMs, 5_000))
            ),
          ]);
          const textOut = interaction.output_text?.trim();
          if (textOut) {
            const parsed = JSON.parse(textOut) as {
              summary?: string;
              isRelated?: boolean;
              relevanceNote?: string;
            };
            if (parsed.summary) {
              return {
                kind,
                summary: parsed.summary.trim(),
                isRelated: typeof parsed.isRelated === 'boolean' ? parsed.isRelated : true,
                relevanceNote: (parsed.relevanceNote || '').trim() || 'Reviewed against your campaign.',
              };
            }
          }
        } catch {
          // Try next model
        }
      }
    } catch {
      // Fall through to deterministic summary
    }
  }

  // Deterministic fallback when Gemini is unavailable or file is an opaque binary format
  const sizeKb = Math.max(1, Math.round(params.buffer.length / 1024));
  const summary = textPreview
    ? `Document "${params.fileName}" (${sizeKb} KB): ${textPreview.replace(/\s+/g, ' ').slice(0, 160)}...`
    : `${kind === 'image' ? 'Image' : kind === 'video' ? 'Video' : 'File'} "${params.fileName}" (${sizeKb} KB).`;

  return {
    kind,
    summary,
    isRelated: true,
    relevanceNote: 'File uploaded and ready for preview.',
  };
}
