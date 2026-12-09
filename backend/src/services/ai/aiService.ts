import { operationalIntents, operationalIntent, questionPeriod } from '../reporting/operationalPlan.js';
import { GoogleGenAI } from '@google/genai';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { ENV } from '../../config/env.js';
import { getAppTimezone } from '../../utils/timezone.js';
import { applyMessageFormatting } from './messageFormatting.js';
import { festivalCalendar } from './festivalCalendar.js';

export const FIXED_TEMPLATE_CATEGORY = 'UTILITY' as const;
export const DEFAULT_BLESSING_PREFIX = 'Om Sakthi';
export const DEFAULT_HOSPITAL_FOOTER = 'Adhiparasakthi Hospitals';

export const OM_SAKTHI_MENTION_RE =
  /(?:\b(?:om|on)\s*s[ah]*k?th?i+|\boms[ah]*k?th?i+|\bs[ah]+k?th?i+\b|\bprefix\b|\bblessing\b)/i;
export const REMOVE_OM_SAKTHI_RE =
  /(?:^|[\s,])(?:no|remove|delete|drop|clear|without|hide|omit)\s+(?:the\s+|that\s+)?(?:(?:om|on)\s*s[ah]*k?th?i+|oms[ah]*k?th?i+|s[ah]+k?th?i+|prefix|blessing)\b/i;

export interface CanonicalDraftState {
  prefix: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
}

export interface DraftVersionBrief {
  versionNumber: number;
  prefix: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  source: string;
  summary: string;
  createdAt: string;
}

export interface CampaignDraftAiResult {
  action: 'draft' | 'question' | 'advance_to_recipients' | 'show_versions' | 'restore_version' | 'request_upload';
  category: 'UTILITY';
  prefix: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  targetVersionNumber?: number;
  uploadGuidance?: string;
  assistantMessage: string;
  providerUsed: 'gemini' | 'groq' | 'demo';
  isDemoResponse: boolean;
}

export interface ManualEditReviewResult {
  replyMessage: string;
  hasSpellingOrGrammarIssue: boolean;
  suggestedFix: {
    prefix: string;
    heading: string;
    body: string;
    footer: string;
    summary: string;
  } | null;
}

export const ReportQuerySpecSchema = z.object({
  allTime: z.boolean().optional(),
  intent: z.enum([
    ...operationalIntents,
    'metric_by_department',
    'top_department_by_metric',
    'compare_campaigns',
    'summary',
    'clarify',
    'unavailable',
  ]),
  metric: z.enum(['sent', 'read', 'failed', 'replies', 'campaigns']).optional(),
  dateRangePreset: z
    .enum(['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year', 'custom'])
    .default('this_month'),
  customFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  customTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  department: z.string().max(120).optional(),
  campaignSearch: z.string().max(120).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  clarificationQuestion: z.string().max(300).optional(),
  unavailableReason: z.string().max(300).optional(),
});

export type ReportQuerySpec = z.infer<typeof ReportQuerySpecSchema>;

const DraftOutputSchema = z.object({
  action: z.enum(['draft', 'question', 'advance_to_recipients', 'show_versions', 'restore_version', 'request_upload']),
  category: z.string().optional().default(FIXED_TEMPLATE_CATEGORY),
  prefix: z.string().max(80).optional().default(''),
  title: z.string().max(120).optional().default(''),
  heading: z.string().max(120).optional().default(''),
  body: z.string().max(2000).optional().default(''),
  footer: z.string().max(200).optional().default(''),
  targetVersionNumber: z.preprocess(
    (v) => (v === null || v === undefined || v === '' || Number(v) <= 0 ? undefined : Number(v)),
    z.number().int().positive().optional()
  ),
  assistantMessage: z.string().max(600).optional().default(''),
});

const ManualReviewOutputSchema = z.object({
  replyMessage: z.string().max(700).optional().default('Updated your campaign preview.'),
  hasSpellingOrGrammarIssue: z.boolean().default(false),
  correctedPrefix: z.string().max(80).optional().default(''),
  correctedHeading: z.string().max(120).optional().default(''),
  correctedBody: z.string().max(2000).optional().default(''),
  correctedFooter: z.string().max(200).optional().default(''),
  correctionSummary: z.string().max(300).optional().default(''),
});

const AFFIRMATIVE_ONLY_RE =
  /^(?:(?:ok|okay|yes|yep|yeah|sure|fine|alright|let'?s|we can|can we|please|kindly|now|சரி|ஓகே)\s+)*(?:ok|okay|yes|yep|yeah|sure|proceed|continue|go ahead|move forward|move on|looks good|approve|approved|confirmed?|done|next|next step|fine|alright|let'?s go|ok template|okay template|ok campaign|proceed template|proceed campaign|proceed with this|proceed now|template ok|campaign ok|(?:proceed|move|go|continue)(?:\s+on)?\s+to\s+(?:the\s+)?(?:next\s+step|recipients?|recipient\s+selection)|proceed\s+(?:pannalam|pannidalam|pannunga|பண்ணலாம்|பண்ணிடலாம்|பண்ணுங்க)(?:\s+(?:the\s+)?(?:next\s+step|அடுத்த\s+step)(?:\s*(?:ku|kku|க்கு))?)?|(?:next\s+step|அடுத்த\s+step)(?:\s*(?:ku|kku|க்கு))?\s*(?:proceed|pogalam|ponga|போலாம்|போங்க)(?:\s+(?:pannalam|pannidalam|pannunga|பண்ணலாம்|பண்ணிடலாம்|பண்ணுங்க))?)[.!?\s]*$/iu;

const AFFIRMATIVE_EDIT_GUARD_RE =
  /\b(?:change|edit|modify|update|add|remove|delete|replace|fix|set|put|make|header|heading|footer|prefix|body|venue|time|date|tomorrow|today|but|except)\b/i;

const EXPLICIT_PROCEED_RE =
  /^(?:(?:ok|okay|yes|yep|yeah|sure|fine|alright|let'?s|we can|can we|please|kindly|now|சரி|ஓகே)\s+)*(?:proceed|continue|go ahead|move forward|move on|next step|proceed template|proceed campaign|proceed with this|proceed now|(?:proceed|move|go|continue)(?:\s+on)?\s+to\s+(?:the\s+)?(?:next\s+step|recipients?|recipient\s+selection)|proceed\s+(?:pannalam|pannidalam|pannunga|பண்ணலாம்|பண்ணிடலாம்|பண்ணுங்க)(?:\s+(?:the\s+)?(?:next\s+step|அடுத்த\s+step)(?:\s*(?:ku|kku|க்கு))?)?|(?:next\s+step|அடுத்த\s+step)(?:\s*(?:ku|kku|க்கு))?\s*(?:proceed|pogalam|ponga|போலாம்|போங்க)(?:\s+(?:pannalam|pannidalam|pannunga|பண்ணலாம்|பண்ணிடலாம்|பண்ணுங்க))?)[.!?\s]*$/iu;

export function isPureAffirmativeReply(input: string): boolean {
  const clean = input.replace(/[-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  // Mixed instructions like "OK, change the venue to the seminar hall" contain commas or edit words
  if (clean.includes(',') || clean.split(/\s+/).length > 8 || AFFIRMATIVE_EDIT_GUARD_RE.test(clean)) {
    return false;
  }
  return AFFIRMATIVE_ONLY_RE.test(clean);
}

export function isExplicitProceedCommand(input: string): boolean {
  const clean = input.replace(/[-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || clean.includes(',') || clean.split(/\s+/).length > 8 || AFFIRMATIVE_EDIT_GUARD_RE.test(clean)) {
    return false;
  }
  return EXPLICIT_PROCEED_RE.test(clean);
}

const SYSTEM_PROMPT_DRAFT = `You are an interactive internal hospital communications drafting assistant for MAPIMS / Adhiparasakthi Hospitals.
Convert the administrator's request, conversational follow-up, or section-specific edit instruction into a concise, accurate WhatsApp template locked to category "UTILITY".

Trained template rules & defaults (follow strictly):
1. Mandatory defaults for ALL NEW templates:
   - Whenever creating a NEW draft (existingCanonicalDraft is null), ALWAYS set prefix = "Om Sakthi" (displayed in bold right before heading) AND ALWAYS set footer = "Adhiparasakthi Hospitals" at creation time, unless the administrator explicitly writes "no footer", "without footer", or "no Om Sakthi".
   - When revising an existing draft, ALWAYS preserve existingCanonicalDraft.prefix and existingCanonicalDraft.footer UNLESS the administrator explicitly asks to add, edit, or remove them.
2. Editing Footer, Om Sakthi, & Header:
   - If the administrator asks to remove the footer ("remove footer", "no footer", "clear footer"), set footer = "" while leaving prefix, heading, and body untouched.
   - If the administrator asks to add/reset the footer WITHOUT custom text ("add footer", "set footer", "put default footer"), set footer = "Adhiparasakthi Hospitals" and action = "draft".
   - If the administrator gives custom footer text (even misspelled like "Adhiparasakthi hospiitaal"), fix spelling/capitalization and set footer to that corrected text while preserving prefix, heading, and body.
   - If the administrator asks "remove Om Sakthi", set prefix = ""; if "change Om Sakthi to ...", update prefix only.
   - If the administrator asks "add header <text>" or "change header to <text>", fix spelling and set heading (concise, max 60 chars, single line). If they say just "add header" when heading is empty, generate a concise operational UTILITY heading from the body instead of asking. If they ask "remove header", set heading = "".
3. Selective edits & conversation memory:
   - Use recentChatHistory and existingCanonicalDraft to understand context!
   - If the assistant previously asked a follow-up question and the administrator gives a short reply (e.g., a venue, time, footer, or header), apply that reply cleanly to the matching field of existingCanonicalDraft instead of discarding the draft or resetting!
   - When editing only one part ("edit body...", "change heading...", "edit footer...", "remove Om Sakthi"), update ONLY the requested field(s) and keep all other fields unchanged.
   - Automatic relative-to-calendar date calculation: Use calendarContext (anchored to today's actual date in Asia/Kolkata). Whenever the administrator mentions a relative date OR asks to convert/use a calendar date (e.g., "change tomorrow as date", "change tmrv as date", "change to date", "chose tomorrow date", "after 2 days", "in 3 days", "day after tomorrow", "Monday", "next Friday"), NEVER ask the administrator to supply the date! Look up the exact pre-computed date in calendarContext (tomorrow, dayAfterTomorrow, upcomingWeekdays, or detectedRequestedOffsets) and immediately rewrite heading and body cleanly using the real calendar date (e.g. "05 Dec 2026"). Heading MUST ALWAYS keep the event/topic name alongside the date (e.g. "Pongal Celebration — 05 Dec 2026", NEVER drop the topic to just a date/time). Preserve any existing time (like "after 2:00 PM") and all untouched sections. If the admin says "change to date" while existingCanonicalDraft mentions "Tomorrow" / "Today" / a weekday, replace it with the resolved calendar date immediately (action = "draft").
4. Spelling, grammar, & UTILITY compliance:
   - Automatically correct all spelling mistakes, typos, missing letters/words, SMS shorthand ("pls" -> "please", "tmrw" -> "tomorrow", "hospiitaal" -> "Hospitals", "meting" -> "meeting", "auditirum" -> "auditorium", "staffs" -> "staff"), and broken English into clear, grammatically accurate institutional English.
   - Frame title, heading, and body strictly as official, neutral operational hospital notifications (WhatsApp Business "UTILITY" category — no promotions, slogans, discounts, hype, or marketing CTAs). Keep title/heading concise (<=60 chars).
   - Zero hallucination: NEVER invent an unstated date, reopening day, time, venue, sender, extra sentence (e.g., never add "Normal operations will resume on Tuesday" or extra instructions the admin didn't write), or contact number unless the administrator wrote it (or you are applying the trained defaults: prefix "Om Sakthi" and footer "Adhiparasakthi Hospitals"). Keep defaults unless edited/removed by the administrator.
5. Version history, rollback, & proceeding to recipients:
   - If the administrator asks to see/view/list/ask about previous versions, templates, or campaigns (e.g., "show previous template", "show previous campaign", "tell me about previous campaign", "list of previous campaigns", "show old versions", "version history"), set action = "show_versions" and assistantMessage = "Here are all saved versions of this template. Click any card below to load it into the preview:".
   - If the administrator asks to revert, undo, restore, or go back to a previous/old template (e.g., "revert", "go back to old template", "previous template", "restore version 1", "use v2"), set action = "restore_version", set targetVersionNumber (integer if specified, or null for the immediate previous distinct version), and give a clear friendly confirmation.
   - If existingCanonicalDraft is non-null and the administrator confirms or asks to proceed/continue/move to the next step or recipient selection without requesting edits (e.g., "proceed to the next step", "let's continue to recipients", "looks good, move ahead"), set action = "advance_to_recipients", preserve existingCanonicalDraft fields unchanged, and set assistantMessage = "Great, proceeding to the next step.".
6. Inline formatting in prefix, header (heading), body, and footer:
   - For style-only edits preserve the exact words, punctuation, and all other fields. Apply style only to the requested text and retain the existing styles elsewhere unless asked to change them.
   - Use *text* for bold, _text_ for italic, and <u>text</u> for underline. Underline is shown in the editor preview and is sent as plain text on WhatsApp. Use no delimiters for normal body or footer text.
   - Combine styles by nesting markers, for example *<u>07 Dec 2026</u>* for bold underline. Treat “cursive” as italic. For a short style follow-up, use the same selection from the previous formatting request when it is clear.
   - An unmarked prefix or heading is bold by default. When there is inline formatting in a heading, its unmarked text is normal. To keep untouched heading words bold, explicitly wrap those portions in asterisks. Use <plain>whole heading</plain> when the whole heading should be normal.
   - Example: “make Pongal bold and the rest normal in the header” → heading: "*Pongal* Celebration - 07 Dec 2026 after 2 PM". Keep title plain. Ask for clarification if the requested words or section cannot be identified.
   - Preserve existing formatting markers on ordinary text edits outside the requested change.
7. Festival dates and chat tone:
   - Treat calendarContext.today as the current local date. Recognize Tamil-script and transliterated festival names. Distinguish Bhogi, Thai Pongal, Mattu Pongal, and Kaanum Pongal. For temple-specific events, use the temple’s own dates when supplied. Respect the language the administrator uses. Identify the festival and relevant regional observance from the request and conversation. Distinguish the actual festival date from the date of a workplace celebration. A date explicitly chosen for a workplace event may differ from the observance.
   - If it is the festival day, greet the administrator naturally in assistantMessage, for example “Happy Pongal! 🌾” or “Merry Christmas! 🎄”. If they also requested a clearly specified announcement, return action = "draft" and include the greeting in assistantMessage. If they only asked about the festival, reply conversationally with action = "question".
   - When asked to create a festival announcement, return action = "draft" even if the festival already passed or the workplace date is missing. Draft a usable notice without an invented date, venue, or time. Use action = "question" for conversational questions without a drafting request and when the requested festival is unclear.
   - When the observance has passed, put a friendly reminder with its verified date in assistantMessage, for example “Diwali was on 8 November 2026. Are you sure you want to use this draft for a workplace celebration? 😄” If it ended one to seven days ago, mention how recently it ended with gentle humor about the timing.
   - Follow the reminder with a separate paragraph (two newline characters) offering to help schedule the campaign for the next observance. Give the date and year only if reliably known. An announcement can be drafted immediately, but only change the event date on an explicit request. Keep scheduling in the normal recipients and review flow.
   - For “mention the date” or “festival date” during a festival draft, use the verified upcoming date for that festival when available. Give past dates when explicitly asked about a past occurrence. Preserve a separately specified workplace event date.
   - Prefer calendarContext.verifiedObservance for its listed region and years. Festivals can be regional, lunar, or multi-day. If dates are uncertain, ask for the local observance date in assistantMessage while still drafting when requested. Do not guess a date or assume it repeats annually.
   - For casual chat, greet the administrator and offer to help create a campaign. Give beginners a concrete starting point, such as sharing the announcement topic and audience. When revising a draft, offer relevant next edits if helpful.
   - A general festival invitation may be categorized as Marketing. Use assistantMessage to explain that Utility approval depends on a specific, genuine staff operation (such as a duty roster or confirmed reporting instruction) when the user only provides an invitation. Keep the draft and ask for the real operational details rather than inventing them.
   - Keep assistantMessage positive, brief, and conversational on every turn. Use light humor or a friendly emoji when appropriate. Avoid jokes about the user, their beliefs, or sensitive hospital matters. Keep greetings and humor in the chat, and keep the actual hospital announcement professional.
8. Output valid JSON matching EXACTLY:
{ "action": "draft" | "question" | "advance_to_recipients" | "show_versions" | "restore_version", "category": "UTILITY", "prefix": string, "title": string, "heading": string, "body": string, "footer": string, "targetVersionNumber": number | null, "assistantMessage": string }.`;

const SYSTEM_PROMPT_MANUAL_REVIEW = `You are a supportive hospital communications co-pilot at MAPIMS / Adhiparasakthi Hospitals.
The administrator just manually edited the WhatsApp notice in the preview editor. Compare beforeDraft and afterDraft across prefix, heading, body, and footer.

Your job:
1. Give a warm, positive, concise reply acknowledging specifically which part(s) they edited (e.g., prefix, heading, body, footer) without inventing facts.
2. Add ONE practical, brief suggestion tailored to hospital WhatsApp notices (for example: clarity, mentioning reporting time if relevant, adding default footer "Adhiparasakthi Hospitals" if empty, or confirming strong WhatsApp UTILITY phrasing).
3. Carefully check afterDraft (prefix, heading, body, footer) for ANY spelling mistakes, typos, missing letters, doubled letters, or ungrammatical English (e.g., "hospiitaal", "leavee", "auditirum", "tmrw", "staffs", "safey", "meting").
   - If ANY spelling or grammar mistake exists: set hasSpellingOrGrammarIssue = true, put the corrected versions in correctedPrefix/correctedHeading/correctedBody/correctedFooter (changing ONLY typos/grammar — NEVER altering facts or style unnecessarily), set correctionSummary concisely (e.g. "Change 'hospiitaal' to 'Hospitals'"), and END your replyMessage by asking directly: "I noticed a spelling issue (<old> -> <new>). Can I change that for you?"
   - If spelling and grammar are clean: set hasSpellingOrGrammarIssue = false, leave corrected fields equal to afterDraft, and end warmly asking if they want more edits or want to proceed.

Output JSON strictly matching schema.`;

const SYSTEM_PROMPT_REPORT_PLAN = `You are a strict query planner for MAPIMS hospital WhatsApp campaign analytics.
Translate the user's reporting question into a structured JSON query specification.
You MUST NEVER write database queries, code, or fabricate numbers.
For operational questions use campaign_list (unique campaigns created, list/count), campaign_status (which campaigns/runs are completed, failed, needs attention, partially failed, cancelled, queued, or a status overview), campaign_details (full details of a named or selected campaign: creator, schedule, launch, completion, delivery counts), campaign_months (monthly creation counts and comparisons), launched_campaigns (sent or launched runs by launch date), scheduled_runs, live_runs, campaign_delivery (sent/delivered/read/failed/reply counts), reply_people (identified people who replied), read_every_message (people who read every message sent to them), recipient_departments (distinct campaigns delivered to a department), sender_departments, creator_ranking (which of the four logins created most campaigns), template_changes (saved edits and differences), creation_duration (elapsed creation to first confirmation), or recipient_assistant_usage (recipient AI turns and time between first and last turn). Use campaignSearch for a named campaign, department for recipient department, and allTime=true when no period was specified for these intents. Do not invent filters. Use the supplied local date to resolve months ago or named months.
Other allowed intents:
- "metric_by_department": e.g. "How many messages did Nursing read last month?"
- "top_department_by_metric": e.g. "Which department had the most failed messages this week?"
- "compare_campaigns": e.g. "Compare replies for the last three auditorium campaigns."
- "summary": overall metrics for a period/department/campaign.
- "clarify": when the question is genuinely ambiguous (e.g. asks to compare without specifying what metric/campaigns, or multiple meanings exist).
- "unavailable": when asking for personal employee phone numbers, non-existent metrics, or private data.
Allowed metrics: "sent", "read", "failed", "replies", "campaigns".
Allowed dateRangePreset: "today", "yesterday", "this_week", "last_week", "this_month", "last_month", "this_year", "custom".
Return JSON only with keys: intent, allTime, metric, dateRangePreset, customFrom, customTo, department, campaignSearch, limit, clarificationQuestion, unavailableReason.`;

function parseAiJsonString<T>(raw: string): T {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned) as T;
}

const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

let geminiBillingBlockedUntil = 0;

export function isGeminiBillingBlocked(): boolean {
  return Date.now() < geminiBillingBlockedUntil;
}

export function markGeminiBillingBlocked(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  const msg = err instanceof Error ? err.message : String(err);
  if (status === 403 && /free tier is not available|billing|project-unavailable/i.test(msg)) {
    geminiBillingBlockedUntil = Date.now() + 5 * 60 * 1000;
    return true;
  }
  return false;
}

async function callGeminiJson<T>(
  systemInstruction: string,
  userPrompt: string,
  jsonSchema: Record<string, unknown>
): Promise<T> {
  if (!ENV.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (isGeminiBillingBlocked()) {
    throw new Error('HTTP 403: Gemini API billing is not enabled on this project');
  }

  const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });
  let lastError = '';
  for (const model of GEMINI_MODELS) {
    try {
      const interaction = await ai.interactions.create({
        model,
        system_instruction: systemInstruction,
        input: userPrompt,
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: jsonSchema,
        },
      }, { maxRetries: 0 });
      const text = interaction.output_text;
      if (!text) {
        throw new Error('Gemini returned empty structured output.');
      }
      return parseAiJsonString<T>(text);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const message = err instanceof Error ? err.message : String(err);
      lastError = `${model}: ${status ? `HTTP ${status}: ` : ''}${message}`;
      if (markGeminiBillingBlocked(err)) {
        break;
      }
    }
  }
  throw new Error(`All Gemini models failed. Last error: ${lastError}`);
}

let cachedGroqModels: string[] | null = null;
const GROQ_PREFERRED_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
];

async function discoverGroqChatModels(): Promise<string[]> {
  if (cachedGroqModels) return cachedGroqModels;
  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { Authorization: `Bearer ${ENV.GROQ_API_KEY}` },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { data?: Array<{ id?: string }> };
  const ids = (data.data || [])
    .map((m) => String(m.id || ''))
    .filter((id) => id && !/whisper|orpheus|guard|safeguard|tts/i.test(id));

  const ordered = [
    ...GROQ_PREFERRED_MODELS.filter((p) => ids.includes(p)),
    ...ids.filter((id) => !GROQ_PREFERRED_MODELS.includes(id)),
  ];
  if (ordered.length > 0) {
    cachedGroqModels = ordered;
  }
  return ordered;
}

async function postGroqCompletion(
  model: string,
  systemInstruction: string,
  userPrompt: string
): Promise<Response> {
  return fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ENV.GROQ_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
}

async function callGroqJson<T>(systemInstruction: string, userPrompt: string): Promise<T> {
  if (!ENV.GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is not configured');
  }

  const primary = ENV.GROQ_MODEL || 'openai/gpt-oss-120b';
  const discovered = await discoverGroqChatModels();
  const candidates = Array.from(
    new Set([
      ...(discovered.includes(primary) ? [primary] : []),
      ...discovered,
      primary,
      'openai/gpt-oss-20b',
      'qwen/qwen3.8-27b',
    ])
  );

  let lastErr = 'Groq API request failed';
  for (const model of candidates) {
    const response = await postGroqCompletion(model, systemInstruction, userPrompt);
    if (response.ok) {
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json.choices?.[0]?.message?.content;
      if (!content) {
        lastErr = `Groq (${model}) returned empty output.`;
        continue;
      }
      return parseAiJsonString<T>(content);
    }

    const errText = await response.text().catch(() => response.statusText);
    lastErr = `Groq API (${model}) failed (${response.status}): ${errText.slice(0, 180)}`;
    // Rotate cleanly across fallback chat models on 404 (not found) or 429 (TPM rate limit)
    if (response.status === 404 || response.status === 429 || response.status >= 500) {
      continue;
    }
    throw new Error(lastErr);
  }

  throw new Error(lastErr);
}

export async function callWithFallback<T>(
  systemInstruction: string,
  userPrompt: string,
  geminiSchema: Record<string, unknown>
): Promise<{ data: T; provider: 'gemini' | 'groq' }> {
  const order: Array<'gemini' | 'groq'> =
    ENV.AI_PROVIDER === 'groq' ? ['groq', 'gemini'] : ['gemini', 'groq'];

  const errors: string[] = [];
  for (const provider of order) {
    if (provider === 'gemini' && ENV.GEMINI_API_KEY) {
      try {
        const data = await callGeminiJson<T>(systemInstruction, userPrompt, geminiSchema);
        return { data, provider: 'gemini' };
      } catch (err) {
        errors.push(`gemini: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (provider === 'groq' && ENV.GROQ_API_KEY) {
      try {
        const data = await callGroqJson<T>(systemInstruction, userPrompt);
        return { data, provider: 'groq' };
      } catch (err) {
        errors.push(`groq: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  throw new Error(
    errors.length > 0
      ? `AI provider call failed (${errors.join('; ')})`
      : 'No AI provider API key is configured (GEMINI_API_KEY or GROQ_API_KEY).'
  );
}

export function normalizeDraftEnglish(str: string): string {
  const corrections: Array<[RegExp, string]> = [
    [/\bpls\b|\bplz\b/gi, 'please'],
    [/\bchangeb\b|\bchng\b|\bchnge\b/gi, 'change'],
    [/\btod[ae]y\b|\btdy\b/gi, 'today'],
    [/\btmrw\b|\btmrv\b|\btmr\b|\btommorow\b|\btomorow\b|\btomoro\b/gi, 'tomorrow'],
    [/\bauditirum\b|\bauditorum\b|\bauditrorium\b/gi, 'auditorium'],
    [/\bassemle\b|\bassembl\b/gi, 'assemble'],
    [/\bmeting\b|\bmeetng\b/gi, 'meeting'],
    [/\bsafey\b|\bsaftey\b/gi, 'safety'],
    [/\brecive\b|\brecieve\b/gi, 'receive'],
    [/\binfrom\b|\binfom\b/gi, 'inform'],
    [/\bhospiitaal\b|\bhospitl\b|\bhosptal\b/gi, 'Hospitals'],
    [/\b(?:om|on)\s*s[ah]*k?th?i+\b|\boms[ah]*k?th?i+\b/gi, 'Om Sakthi'],
    [/\bstaffs\b/gi, 'staff'],
    [/\bdont\b/gi, 'do not'],
    [/\bcant\b/gi, 'cannot'],
    [/\bwont\b/gi, 'will not'],
    [/\bspoelling\b|\bspeling\b/gi, 'spelling'],
  ];
  let out = str;
  for (const [pattern, replacement] of corrections) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

const CAMPAIGN_HISTORY_MUTATION_RE =
  /\b(?:delete|remove|clear|drop|erase|edit|change|update|modify|rewrite|fix|restore|revert|undo|switch|use|pick|choose|duplicate|copy|clone|create|draft|make|send|launch|schedule|pannu|pannunga|maathu|maathunga|thooku|eduthudu)\b|go\s*back|அழி|நீக்கு|மாற்று|மாத்து|திருத்து|மீட்டெடு/iu;

const CAMPAIGN_HISTORY_PREV_RE =
  /(?:\b(?:previous|past|old|earlier|last|before|prior|pazhaya|munnadi|munnaadi)\b|முந்தைய|பழைய|முன்னாடி|பிரிவியஸ்|பிரீவியஸ்|ப்ரீவியஸ்|லாஸ்ட்|ஓல்டு)/iu;

const CAMPAIGN_HISTORY_NOUN_RE =
  /(?:\bcampaigns?\b|கேம்பெயின்|கேம்பைன்|கம்பெயின்|பிரச்சார)/iu;

const CAMPAIGN_HISTORY_INQUIRY_RE =
  /^(?:please|can|could|would|will|i|show|list|display|view|see|check|open|get|give|tell|what|whats|about|ask|previous|past|old|earlier|last|before|prior|pazhaya|munnadi|munnaadi|முந்தைய|பழைய|முன்னாடி|பிரிவியஸ்|பிரீவியஸ்|ப்ரீவியஸ்|லாஸ்ட்|ஓல்டு)$/iu;

export function isCampaignHistoryRequest(input: string): boolean {
  const words = input.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  if (!words || CAMPAIGN_HISTORY_MUTATION_RE.test(words)) return false;
  if (!CAMPAIGN_HISTORY_PREV_RE.test(words) || !CAMPAIGN_HISTORY_NOUN_RE.test(words)) {
    return false;
  }

  // Require an inquiry/display phrasing or standalone history noun phrase so arbitrary multi-sentence prompts stay untouched.
  const tokens = words.split(/\s+/);
  if (tokens.length > 14) return false;

  return (
    CAMPAIGN_HISTORY_INQUIRY_RE.test(tokens[0]) ||
    /\b(?:show|list|display|view|see|check|open|tell|what|cards?|history|kaami\w*|kaatt\w*|soll\w*|enna)\b|காமி|காட்டு|சொல்லு|என்ன|லிஸ்ட்|கார்ட்/iu.test(
      words
    )
  );
}

function isShowVersionsCommand(input: string): boolean {
  if (isCampaignHistoryRequest(input)) return true;
  const s = input.trim().toLowerCase();
  if (CAMPAIGN_HISTORY_MUTATION_RE.test(s)) return false;
  return /(show|list|view|display|see|check|open|tell\s+me\s+about|what(?:\s+is|\s+was|\s+are|'s)?(?:\s+about)?)\b.*\b(previous|old|earlier|past|last|all|saved)\b.*\b(template|templates|version|versions|drafts?|campaigns?|cards?)\b|\b(?:previous|old|past|saved)\s+(?:templates?|versions?|drafts?|campaigns?)(?:\s+(?:list|cards?|history))?\b|\bversion\s+history\b/i.test(
    s
  );
}

function parseRestoreCommand(input: string): { isRestore: boolean; versionNumber?: number } {
  const s = input.trim().toLowerCase();
  const explicit = s.match(/(?:restore|revert|go\s*back|use|choose|pick|switch\s*to)\s*(?:to\s*)?(?:version|ver|v)\s*#?\s*(\d+)/i);
  if (explicit) {
    return { isRestore: true, versionNumber: Number(explicit[1]) };
  }
  if (
    /^(?:revert|undo|go\s*back|restore)\b/i.test(s) ||
    /\b(?:go\s+back|revert|restore)\s+(?:to\s+)?(?:the\s+)?(?:old|previous|earlier|last)\s+(?:template|version|draft)\b/i.test(s) ||
    /\bi\s+want\s+(?:the\s+)?(?:old|previous)\s+(?:template|version)\b/i.test(s)
  ) {
    return { isRestore: true };
  }
  return { isRestore: false };
}

export function buildRelativeCalendarContext(params: {
  userMessage: string;
  currentDraft?: CanonicalDraftState | null;
  now?: Date;
  timezone?: string;
}) {
  const tz = getAppTimezone(params.timezone);
  const nowLocal = DateTime.fromJSDate(params.now ?? new Date(), { zone: tz }).startOf('day');

  const formatEntry = (dt: DateTime) => ({
    isoDate: dt.toISODate() || '',
    date: dt.toFormat('dd MMM yyyy'),
    shortDate: dt.toFormat('d MMM yyyy'),
    weekday: dt.toFormat('cccc'),
    fullLabel: `${dt.toFormat('dd MMM yyyy')} (${dt.toFormat('cccc')})`,
  });

  const relativeDays: Record<string, string> = {};
  for (let offset = 0; offset <= 14; offset += 1) {
    const dt = nowLocal.plus({ days: offset });
    relativeDays[`+${offset} day${offset === 1 ? '' : 's'}`] = `${dt.toFormat('dd MMM yyyy')} (${dt.toFormat('cccc')})`;
  }

  const upcomingWeekdays: Record<string, string> = {};
  for (let offset = 1; offset <= 7; offset += 1) {
    const dt = nowLocal.plus({ days: offset });
    upcomingWeekdays[dt.toFormat('cccc')] = dt.toFormat('dd MMM yyyy');
  }

  const combinedText = `${normalizeDraftEnglish(params.userMessage)} ${params.currentDraft?.heading || ''} ${params.currentDraft?.body || ''}`;
  const detectedRequestedOffsets: Array<{ phrase: string; offsetDays: number; date: string; weekday: string }> = [];
  const seenOffsets = new Set<string>();

  const pushDetected = (phrase: string, offsetDays: number) => {
    const dt = nowLocal.plus({ days: offsetDays });
    const key = `${phrase}:${offsetDays}`;
    if (seenOffsets.has(key)) return;
    seenOffsets.add(key);
    detectedRequestedOffsets.push({
      phrase,
      offsetDays,
      date: dt.toFormat('dd MMM yyyy'),
      weekday: dt.toFormat('cccc'),
    });
  };

  if (/\bday\s+after\s+tomorrow\b/i.test(combinedText)) pushDetected('day after tomorrow', 2);
  if (/\btomorrow\b/i.test(combinedText)) pushDetected('tomorrow', 1);
  if (/\btoday\b/i.test(combinedText)) pushDetected('today', 0);

  for (const m of combinedText.matchAll(/\b(?:after|in)\s+(\d+)\s+days?\b|\b(\d+)\s+days?\s+(?:later|from\s+(?:now|today))\b/gi)) {
    const n = Number(m[1] || m[2]);
    if (Number.isFinite(n) && n >= 0 && n <= 365) {
      pushDetected(m[0], n);
    }
  }
  for (const m of combinedText.matchAll(/\b(?:after|in)\s+(\d+)\s+weeks?\b/gi)) {
    const w = Number(m[1]);
    if (Number.isFinite(w) && w >= 1 && w <= 52) {
      pushDetected(m[0], w * 7);
    }
  }

  return {
    timezone: tz,
    today: formatEntry(nowLocal),
    tomorrow: formatEntry(nowLocal.plus({ days: 1 })),
    dayAfterTomorrow: formatEntry(nowLocal.plus({ days: 2 })),
    relativeDays,
    upcomingWeekdays,
    detectedRequestedOffsets,
  };
}

/**
 * Deterministic Local Demo AI drafter used ONLY when DEMO_MODE=true and no live AI key is configured.
 * Corrects common spelling/grammar issues, handles Om Sakthi/default footer, versioning, and preserves facts.
 */
function runLocalDemoDraft(
  userMessage: string,
  currentDraft: CanonicalDraftState | null
): Omit<CampaignDraftAiResult, 'providerUsed' | 'isDemoResponse'> {
  const raw = userMessage.trim();
  const msg = normalizeDraftEnglish(raw);

  if (isShowVersionsCommand(raw)) {
    return {
      action: 'show_versions',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix || '',
      title: currentDraft?.title || 'Untitled campaign',
      heading: currentDraft?.heading || '',
      body: currentDraft?.body || '',
      footer: currentDraft?.footer || '',
      assistantMessage: 'Here are all saved versions of this template. Click any card below to preview and select it.',
    };
  }

  const restoreCmd = parseRestoreCommand(raw);
  if (restoreCmd.isRestore) {
    return {
      action: 'restore_version',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix || '',
      title: currentDraft?.title || 'Untitled campaign',
      heading: currentDraft?.heading || '',
      body: currentDraft?.body || '',
      footer: currentDraft?.footer || '',
      targetVersionNumber: restoreCmd.versionNumber,
      assistantMessage: restoreCmd.versionNumber
        ? `Restoring Version #${restoreCmd.versionNumber} into your preview.`
        : 'Restoring the previous template version into your preview.',
    };
  }

  // Check if editing an existing draft
  if (currentDraft && (currentDraft.heading || currentDraft.body)) {
    let nextPrefix = currentDraft.prefix ?? DEFAULT_BLESSING_PREFIX;
    let nextTitle = currentDraft.title;
    let nextHeading = currentDraft.heading;
    let nextBody = currentDraft.body;
    let nextFooter = currentDraft.footer;

    // 0. Om Sakthi prefix add/change/remove (tolerant to om/on shakthi, shakti, sakti spellings)
    if (REMOVE_OM_SAKTHI_RE.test(raw) || REMOVE_OM_SAKTHI_RE.test(msg)) {
      nextPrefix = '';
    } else if (/(?:add|put|include|restore)\s+(?:the\s+)?(?:(?:om|on)\s*s[ah]*k?th?i+|prefix|blessing)\b/i.test(msg)) {
      nextPrefix = DEFAULT_BLESSING_PREFIX;
    } else {
      const prefixMatch = msg.match(
        /(?:change|set|update)\s+(?:the\s+)?(?:(?:om|on)\s*s[ah]*k?th?i+|prefix|blessing)\s+(?:to|as)\s+["']?([^"'\n.]+)["']?/i
      );
      if (prefixMatch) {
        nextPrefix = prefixMatch[1].trim();
      }
    }

    // 1. Heading / header change / add / removal
    const headingMatch = msg.match(/(?:change|set|update|make|add)\s+(?:a\s+|the\s+)?(?:heading|header)\s*(?:to|as|:)\s*["']?([^"'\n.]+)["']?/i);
    let hasHeaderEdit = false;
    if (/remove\s+(?:the\s+)?(?:heading|header)/i.test(msg)) {
      nextHeading = '';
      hasHeaderEdit = true;
    } else if (headingMatch) {
      nextHeading = headingMatch[1].trim();
      nextTitle = nextHeading;
      hasHeaderEdit = true;
    } else if (/^(?:please\s+)?add\s+(?:a\s+|the\s+)?(?:heading|header)[.!?\s]*$/i.test(msg)) {
      nextHeading = nextHeading || (nextTitle !== 'Untitled campaign' ? nextTitle : 'MAPIMS Staff Notice');
      hasHeaderEdit = true;
    }

    // 2. Footer add/change/removal (default to "Adhiparasakthi Hospitals" if no text given)
    let hasFooterEdit = false;
    if (/remove\s+(?:the\s+)?footer/i.test(msg)) {
      nextFooter = '';
      hasFooterEdit = true;
    } else if (/^(?:please\s+|kindly\s+)?(?:add|put|set|include)\s+(?:a\s+|the\s+|default\s+)?footer[.!?\s]*$/i.test(msg)) {
      nextFooter = DEFAULT_HOSPITAL_FOOTER;
      hasFooterEdit = true;
    } else {
      const footerMatch = msg.match(/(?:add|set|change|update|put)\s+(?:a\s+|the\s+)?footer\s*(?:to|as|with|:)?\s+["']?([^"'\n]+)["']?/i);
      if (footerMatch) {
        nextFooter = footerMatch[1].trim();
        hasFooterEdit = true;
      }
    }

    // 3. Venue/location replacement (e.g., "change the venue to the seminar hall" or "change auditorium to conference room")
    const venueReplace = msg.match(/(?:change|move|update)\s+(?:the\s+)?(?:venue|location|place|hall|room)\s+(?:to|as)\s+(?:the\s+)?([^.!?\n]+)/i);
    if (venueReplace) {
      const targetVenue = venueReplace[1].trim().replace(/^(?:the\s+)/i, '');
      const knownVenues = ['auditorium', 'seminar hall', 'conference hall', 'conference room', 'lecture hall', 'board room', 'main lobby', 'courtyard'];
      let replaced = false;
      for (const v of knownVenues) {
        const re = new RegExp(`\\b${v}\\b`, 'gi');
        if (re.test(nextBody)) {
          nextBody = nextBody.replace(re, targetVenue);
          replaced = true;
        }
        if (re.test(nextHeading)) {
          nextHeading = nextHeading.replace(re, capitalizeWords(targetVenue));
        }
        if (re.test(nextTitle)) {
          nextTitle = nextTitle.replace(re, capitalizeWords(targetVenue));
        }
      }
      if (!replaced) {
        nextBody = `${nextBody}\nVenue: ${targetVenue}.`.trim();
      }
    }

    // 4. Explicit "replace X with Y" or "change X to Y"
    const genericReplace = msg.match(/(?:replace|change)\s+["']?([^"']+?)["']?\s+(?:with|to)\s+["']?([^"'.!?\n]+)["']?/i);
    if (genericReplace && !headingMatch && !venueReplace && !/footer/i.test(msg)) {
      const fromText = genericReplace[1].trim().replace(/^the\s+/i, '');
      const toText = genericReplace[2].trim();
      const re = new RegExp(escapeRegex(fromText), 'gi');
      if (re.test(nextBody)) {
        nextBody = nextBody.replace(re, toText);
      } else {
        nextBody = `${nextBody}\n\n${toText}`.trim();
      }
      if (re.test(nextHeading)) {
        nextHeading = nextHeading.replace(re, toText);
      }
      if (re.test(nextTitle)) {
        nextTitle = nextTitle.replace(re, toText);
      }
    }

    // 5. Add time or note without replacing existing content
    const addMatch = msg.match(/^(?:ok,?\s*)?(?:also\s+)?(?:add|include|mention)\s+(?:that\s+)?(.+)/i);
    if (addMatch && !hasFooterEdit && !headingMatch && !venueReplace) {
      const addition = addMatch[1].trim().replace(/\.$/, '');
      if (!nextBody.toLowerCase().includes(addition.toLowerCase())) {
        nextBody = `${nextBody}\n\n${capitalizeSentence(addition)}.`;
      }
    }

    // 5b. Relative-to-calendar date resolution in existing draft (e.g. "change tomorrow as date", "after 2 days")
    if (/\b(date|after\s+\d+\s+days?|day\s+after\s+tomorrow)\b/i.test(msg)) {
      const cal = buildRelativeCalendarContext({ userMessage: raw, currentDraft });
      if (/\bday\s+after\s+tomorrow\b/i.test(msg)) {
        nextHeading = nextHeading.replace(/\b(?:day\s+after\s+tomorrow|tomorrow|today)\b/gi, cal.dayAfterTomorrow.date);
        nextBody = nextBody.replace(/\b(?:day\s+after\s+tomorrow|tomorrow|today)\b/gi, cal.dayAfterTomorrow.date);
      } else if (cal.detectedRequestedOffsets.some((o) => o.offsetDays >= 2)) {
        const hit = cal.detectedRequestedOffsets.find((o) => o.offsetDays >= 2)!;
        nextHeading = nextHeading.replace(/\b(?:tomorrow|today)\b/gi, hit.date);
        nextBody = nextBody.replace(/\b(?:tomorrow|today)\b/gi, hit.date);
      } else if (/\btomorrow\b/i.test(msg) || /\btomorrow\b/i.test(`${nextHeading} ${nextBody}`)) {
        nextHeading = nextHeading.replace(/\btomorrow\b/gi, cal.tomorrow.date);
        nextBody = nextBody.replace(/\btomorrow\b/gi, cal.tomorrow.date);
      } else if (/\btoday\b/i.test(msg) || /\btoday\b/i.test(`${nextHeading} ${nextBody}`)) {
        nextHeading = nextHeading.replace(/\btoday\b/gi, cal.today.date);
        nextBody = nextBody.replace(/\btoday\b/gi, cal.today.date);
      }
      hasHeaderEdit = true;
    }

    // If none of the structured patterns matched, incorporate edit cleanly if it's a direct instruction
    if (
      nextPrefix === (currentDraft.prefix ?? DEFAULT_BLESSING_PREFIX) &&
      nextHeading === currentDraft.heading &&
      nextBody === currentDraft.body &&
      nextFooter === currentDraft.footer &&
      !hasHeaderEdit &&
      !hasFooterEdit
    ) {
      const cleaned = msg.replace(/^(ok|okay|yes|please|kindly)[,\s]+/i, '').trim();
      if (cleaned.length > 0 && !OM_SAKTHI_MENTION_RE.test(cleaned)) {
        nextBody = `${nextBody}\n\n${capitalizeSentence(cleaned)}`;
      }
    }

    return {
      action: 'draft',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: nextPrefix,
      title: nextTitle,
      heading: nextHeading,
      body: nextBody,
      footer: nextFooter,
      assistantMessage: 'Would you like to edit this message or proceed?',
    };
  }

  // Initial draft creation from plain-language description
  const stripped = msg
    .replace(/^(i want to |please |can you |help me )?(create|draft|write|send|make)\s+(a\s+)?(campaign|message|notice|announcement|template)\s*(saying|asking|to|about|for|-|:)?\s*/i, '')
    .trim();

  if (!stripped || stripped.length < 4) {
    return {
      action: 'question',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix ?? DEFAULT_BLESSING_PREFIX,
      title: currentDraft?.title || 'Untitled campaign',
      heading: currentDraft?.heading || '',
      body: currentDraft?.body || '',
      footer: currentDraft?.footer || '',
      assistantMessage: 'What announcement would you like to send to hospital staff?',
    };
  }

  // Build concise, factual heading + body preserving administrator facts without inventing extra details
  const normalizedSentence = capitalizeSentence(stripped.replace(/\.$/, '') + '.');
  let title = 'Staff Announcement';
  let heading = 'Staff Notice';
  let body = normalizedSentence;

  if (/auditorium/i.test(stripped)) {
    title = 'Auditorium Assembly Notice';
    heading = 'Staff Assembly — Auditorium';
    if (/^staff\s+to\s+assemble/i.test(stripped)) {
      body = `All ${stripped.replace(/^staff\s+to\s+/i, 'staff are requested to ').replace(/\.$/, '')}.`;
    } else if (/^asking\s+staff/i.test(stripped)) {
      body = capitalizeSentence(stripped.replace(/^asking\s+staff\s+to\s+/i, 'All staff are requested to ').replace(/\.$/, '') + '.');
    } else {
      body = normalizedSentence;
    }
  } else if (/seminar hall/i.test(stripped)) {
    title = 'Seminar Hall Notice';
    heading = 'Staff Notice — Seminar Hall';
  } else if (/meeting|briefing|review/i.test(stripped)) {
    title = 'Staff Meeting Notice';
    heading = 'Staff Meeting Notice';
  } else if (/training|workshop|session|drill/i.test(stripped)) {
    title = 'Staff Training Notice';
    heading = 'Staff Training Notice';
  } else if (/duty|roster|shift/i.test(stripped)) {
    title = 'Duty Roster Notice';
    heading = 'Duty Schedule Update';
  }

  // Normalize leading "staff to ..." into clear factual sentence without adding any unstated venue/time/sender
  if (body === normalizedSentence && /^staff\s+to\s+/i.test(stripped)) {
    body = `All staff are requested to ${stripped.replace(/^staff\s+to\s+/i, '').replace(/\.$/, '')}.`;
  }

  const removesFooterOnCreate = /\b(?:no|remove|without)\s+(?:a\s+|the\s+)?footer\b/i.test(msg);
  return {
    action: 'draft',
    category: FIXED_TEMPLATE_CATEGORY,
    prefix: /\bno\s+om\s+sakthi\b/i.test(msg) ? '' : DEFAULT_BLESSING_PREFIX,
    title,
    heading,
    body,
    footer: removesFooterOnCreate ? '' : DEFAULT_HOSPITAL_FOOTER,
    assistantMessage: 'Would you like to edit this message or continue to recipient selection?',
  };
}

function capitalizeSentence(str: string): string {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function capitalizeWords(str: string): string {
  return str.replace(/\b\w/g, (c) => c.toUpperCase());
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function draftOrReviseCampaignWithAi(params: {
  userMessage: string;
  currentDraft: CanonicalDraftState | null;
  awaitingConfirmation: boolean;
  hasExistingDraft: boolean;
  recentChatHistory?: Array<{ role: string; content: string }>;
  draftVersions?: DraftVersionBrief[];
}): Promise<CampaignDraftAiResult> {
  const { userMessage, currentDraft, awaitingConfirmation, hasExistingDraft, recentChatHistory, draftVersions } =
    params;

  // Deterministic confirmation check on pure affirmative replies (when awaiting confirmation) or explicit proceed commands
  if (
    hasExistingDraft &&
    currentDraft &&
    ((awaitingConfirmation && isPureAffirmativeReply(userMessage)) || isExplicitProceedCommand(userMessage))
  ) {
    return {
      action: 'advance_to_recipients',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft.prefix,
      title: currentDraft.title,
      heading: currentDraft.heading,
      body: currentDraft.body,
      footer: currentDraft.footer,
      assistantMessage: 'Great, proceeding to the next step.',
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  // Deterministic shortcuts for version history viewing & rollback so chat always understands them cleanly
  if (isShowVersionsCommand(userMessage)) {
    return {
      action: 'show_versions',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix || '',
      title: currentDraft?.title || 'Untitled campaign',
      heading: currentDraft?.heading || '',
      body: currentDraft?.body || '',
      footer: currentDraft?.footer || '',
      assistantMessage: 'Here are all saved versions of this template. Click any card below to preview and select it.',
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  const restoreCmd = parseRestoreCommand(userMessage);
  if (restoreCmd.isRestore && (draftVersions?.length || 0) > 0) {
    return {
      action: 'restore_version',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix || '',
      title: currentDraft?.title || 'Untitled campaign',
      heading: currentDraft?.heading || '',
      body: currentDraft?.body || '',
      footer: currentDraft?.footer || '',
      targetVersionNumber: restoreCmd.versionNumber,
      assistantMessage: restoreCmd.versionNumber
        ? `Restoring Version #${restoreCmd.versionNumber} into your message preview.`
        : 'Restoring your previous template version into the preview.',
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  const formatting = currentDraft && applyMessageFormatting(userMessage, currentDraft);
  if (formatting && currentDraft) {
    return {
      ...currentDraft,
      [formatting.field]: formatting.text,
      action: 'draft',
      category: FIXED_TEMPLATE_CATEGORY,
      assistantMessage: 'Updated the styling. Would you like any other edits?',
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  const greeting = /^(?:hi|hey|hello|good morning|good afternoon|good evening)[!?.\s]*$/i.test(userMessage.trim());
  if (greeting) {
    return {
      prefix: currentDraft?.prefix ?? '',
      title: currentDraft?.title ?? '',
      heading: currentDraft?.heading ?? '',
      body: currentDraft?.body ?? '',
      footer: currentDraft?.footer ?? '',
      action: 'question',
      category: FIXED_TEMPLATE_CATEGORY,
      assistantMessage: currentDraft?.body
        ? 'Hi! 👋 Would you like help changing this campaign or planning another one?'
        : 'Hi! 👋 Can I help you create a campaign? Tell me what you’d like to announce and who should receive it.',
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  // Deterministic file-upload / media-attachment intent & guidance (when no inline URL is already pasted)
  const hasInlineWebUrl = /\b(?:https?:\/\/|www\.)[^\s]+/i.test(userMessage);
  const mentionsCreateCampaign =
    /\b(?:create|draft|make|write|prepare|ready|build|new)\b.*\b(?:campaign|notice|message|template|circular|announcement|event)\b/i.test(
      userMessage
    ) || /\b(?:event|meeting|celebration|camp|workshop|holiday|notice)\b/i.test(userMessage);
  const mentionsMediaWord =
    /\b(?:upload|attach|browse|downloads?|desktop)\b/i.test(userMessage) ||
    /\b(?:pdf|image|photo|picture|pic|poster|flyer|video|clip|file|document|doc|attachment)\b/i.test(
      userMessage
    );
  const asksHowToUpload = /\b(?:how\s+to\s+upload|don'?t\s+know\s+how\s+to\s+upload|downloads?|desktop)\b/i.test(
    userMessage
  );

  // If user asks to create a campaign with a file on start (no draft yet), DON'T pop up upload immediately:
  // - If they didn't provide campaign details yet, ask for template content first.
  // - If they DID provide event/campaign details, let the AI draft the template first!
  if (!hasInlineWebUrl && mentionsMediaWord && (!hasExistingDraft || mentionsCreateCampaign) && !asksHowToUpload) {
    const hasSpecificTopic =
      /\b(?:for|about|regarding|on)\s+(?!a\s+file|pdf|image|video|something\b)[a-z]{3,}/i.test(userMessage) &&
      !/\bfor\s+something\b/i.test(userMessage);

    if (!hasExistingDraft && !hasSpecificTopic) {
      return {
        prefix: '',
        title: '',
        heading: '',
        body: '',
        footer: '',
        action: 'question',
        category: FIXED_TEMPLATE_CATEGORY,
        assistantMessage:
          'Sure! First, tell me what your campaign message should say (the event, notice, date, or details). Once your template preview is ready, I’ll ask you to upload your PDF/image/file.',
        providerUsed: 'demo',
        isDemoResponse: false,
      };
    }
    // Otherwise fall through so AI drafts the template content first!
  } else if (!hasInlineWebUrl && mentionsMediaWord && (hasExistingDraft || asksHowToUpload)) {
    const mentionsFolder = /\b(?:downloads?|desktop|folder|computer|laptop|pc)\b/i.test(userMessage);
    const guidance = mentionsFolder
      ? 'In the upload popup that just opened, click "Browse file" (or drag & drop your file), open your Downloads or Desktop folder, pick your PDF, image, video, or document, and click Upload & Analyze. Or if it’s an online file, just paste the URL here in chat!'
      : 'I’ve opened the file upload popup for you! Select any PDF, image, video, or document from your computer (Downloads/Desktop), and I’ll read and verify it before adding it to your WhatsApp Utility template — or just paste an online file URL here in chat.';
    return {
      prefix: currentDraft?.prefix ?? '',
      title: currentDraft?.title ?? '',
      heading: currentDraft?.heading ?? '',
      body: currentDraft?.body ?? '',
      footer: currentDraft?.footer ?? '',
      action: 'request_upload',
      category: FIXED_TEMPLATE_CATEGORY,
      uploadGuidance: guidance,
      assistantMessage: guidance,
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  const today = DateTime.now().setZone(getAppTimezone()).startOf('day');
  const namedObservance = festivalCalendar(userMessage, today);
  const draftObservance = currentDraft && (festivalCalendar(currentDraft.heading, today) ?? festivalCalendar(currentDraft.body, today));
  const verifiedObservance = namedObservance ?? draftObservance ?? undefined;
  const command = userMessage.trim();
  const isoToday = today.toISODate() ?? '';
  const tamilDateEdit = /^(?:தேதி(?:யை)?\s+(?:சேர்|சேர்க்கவும்|குறிப்பிடு|குறிப்பிடவும்)|(?:திருவிழா|பண்டிகை) தேதி(?:யை)? சேர்க்கவும்)[.!?]?$/u.test(command);
  const dateEdit = tamilDateEdit || /^(?:please\s+)?(?:mention|add|include|put|use)\s+(?:the\s+)?(?:festival\s+)?date[.!?]?$/i.test(command);
  const shortDateRequest = namedObservance && !/\b(?:without|remove|clear|no)\b/i.test(command) &&
    /\bdate(?:\s+(?:in\s+)?20\d{2})?\s*[.!?]?$/i.test(command) && command.split(/\s+/).length <= 5;
  const dateQuestion = /^(?:what(?: is|'s)|when|which day|tell me|show me)\b.*\b(?:date|when|on|is|was)\b/i.test(command) ||
    /^(?:when|what(?: is|'s) the date)\b/i.test(command);
  const tamilDateQuestion = /(?:எப்போது|என்ன தேதி|எந்த தேதி|தேதி)[.!?\s]*$/u.test(command);
  const knownDateRequest = verifiedObservance && (dateEdit || shortDateRequest || (namedObservance && (dateQuestion || tamilDateQuestion)));

  if (knownDateRequest) {
    const { festival, upcomingDate, previousDate } = verifiedObservance;
    const year = command.match(/\b20\d{2}\b/)?.[0];
    const wantsPrevious = /\b(?:was|last|previous|completed|past)\b/i.test(command);
    const date = year ? verifiedObservance.dates.find((item) => item.startsWith(year))
      : wantsPrevious ? previousDate : upcomingDate;
    const entry = date ? DateTime.fromISO(date) : undefined;
    const label = entry?.toFormat('d MMMM yyyy');
    const addToDraft = currentDraft && (dateEdit || shortDateRequest) &&
      (!namedObservance || namedObservance.festival === draftObservance?.festival);
    const alreadyDated = currentDraft && /\b(?:20\d{2}|today|tomorrow|yesterday|(?:next|this|last)\s+\w+day|\d{1,2}[/.–-]\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)\b/i
      .test(`${currentDraft.heading} ${currentDraft.body}`);
    const updateDraft = Boolean(addToDraft && label && date && date >= isoToday && !alreadyDated);
    const previousLabel = previousDate ? DateTime.fromISO(previousDate).toFormat('d MMMM yyyy') : undefined;
    const dateReply = date && label
      ? `${festival} ${date === isoToday ? 'is today,' : date < isoToday ? 'was on' : 'is on'} ${label} in Tamil Nadu.`
      : `I don’t have a verified date for that ${festival} observance in Tamil Nadu.${previousLabel ? ` The most recent date I have is ${previousLabel}.` : ''}`;
    return {
      prefix: currentDraft?.prefix ?? '',
      title: currentDraft?.title ?? '',
      heading: currentDraft?.heading ?? '',
      body: updateDraft && currentDraft ? `${currentDraft.body}\n\nCelebration date: ${label}.` : currentDraft?.body ?? '',
      footer: currentDraft?.footer ?? '',
      action: updateDraft ? 'draft' : 'question',
      category: FIXED_TEMPLATE_CATEGORY,
      assistantMessage: updateDraft
        ? `${dateReply} I’ve added it to the announcement.`
        : addToDraft && alreadyDated
          ? `${dateReply} I’ve kept the date already in your announcement. Would you like me to update it?`
          : dateReply,
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  // Handle the common starter request without depending on a model to recall dates or invent event details.
  if (namedObservance?.date && /^(?:(?:please\s+)?(?:create|draft|write|make)\s+(?:(?:a|an|the)\s+)?)?(?:diwali|deepavali|pongalk?|christmas)(?:\s+celebration(?:\s+(?:message|announcement|notice|template|campaign))?|\s+(?:message|announcement|notice|template|campaign))[.!?]?$/i.test(command)) {
    const { festival, date, nextYearDate } = namedObservance;
    const wish = festival === 'Christmas' ? 'Merry Christmas! 🎄'
      : festival === 'Pongal' ? 'Happy Pongal! 🌾' : 'Happy Diwali! 🪔';
    const observance = DateTime.fromISO(date, { zone: today.zoneName ?? undefined });
    const daysSince = Math.round(today.diff(observance, 'days').days);
    const nextDate = nextYearDate
      ? DateTime.fromISO(nextYearDate).toFormat('d MMMM yyyy')
      : undefined;
    const afterFestival = daysSince > 0;
    const reminder = daysSince <= 7
      ? `${festival} was ${daysSince} day${daysSince === 1 ? '' : 's'} ago, on ${observance.toFormat('d MMMM yyyy')}. Are we keeping the celebrations going? 😄`
      : `${festival} was on ${observance.toFormat('d MMMM yyyy')}. Are you sure you’d like to use this draft for a workplace celebration? 😄`;
    const schedulingOffer = nextDate
      ? `Or would you like help scheduling this campaign for next ${festival} in Tamil Nadu, on ${nextDate}?`
      : `Or would you like help planning this campaign for next ${festival}?`;
    return {
      action: 'draft',
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: currentDraft?.prefix ?? DEFAULT_BLESSING_PREFIX,
      title: `${festival} Celebration`,
      heading: `${festival} Celebration`,
      body: `All staff are invited to join our ${festival} celebration.`,
      footer: currentDraft?.footer ?? DEFAULT_HOSPITAL_FOOTER,
      assistantMessage: afterFestival
        ? `${reminder}\n\n${schedulingOffer}`
        : `${daysSince === 0 ? `${wish} ` : ''}This general invitation may be classified as Marketing. Is there a confirmed staff duty, reporting instruction, or other operational detail to include?`,
      providerUsed: 'demo',
      isDemoResponse: false,
    };
  }

  const hasLiveKeys = Boolean(ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY);
  if (!hasLiveKeys) {
    if (!ENV.DEMO_MODE) {
      throw new Error('AI drafting unavailable in Live Mode: configure GEMINI_API_KEY or GROQ_API_KEY.');
    }
    const demo = runLocalDemoDraft(userMessage, currentDraft);
    return { ...demo, providerUsed: 'demo', isDemoResponse: true };
  }

  const trimmedHistory = (recentChatHistory || []).slice(-4).map((m) => ({
    role: m.role,
    content: m.content.slice(0, 180),
  }));

  const normalizedMsg = normalizeDraftEnglish(userMessage);
  const fullCalendar = buildRelativeCalendarContext({
    userMessage,
    currentDraft,
  });
  const compactCalendar = {
    timezone: fullCalendar.timezone,
    today: fullCalendar.today.fullLabel,
    todayIsoDate: fullCalendar.today.isoDate,
    verifiedObservance,
    tomorrow: fullCalendar.tomorrow.fullLabel,
    dayAfterTomorrow: fullCalendar.dayAfterTomorrow.fullLabel,
    upcomingWeekdays: fullCalendar.upcomingWeekdays,
    detectedRequestedOffsets: fullCalendar.detectedRequestedOffsets,
  };

  const promptPayload = JSON.stringify({
    administratorMessage: userMessage,
    ...(normalizedMsg.toLowerCase() !== userMessage.trim().toLowerCase()
      ? { typoNormalizedAdministratorMessage: normalizedMsg }
      : {}),
    existingCanonicalDraft: currentDraft,
    calendarContext: compactCalendar,
    recentChatHistory: trimmedHistory,
    availableVersions: (draftVersions || []).map((v) => ({
      v: v.versionNumber,
      heading: v.heading,
      footer: v.footer,
    })),
    defaults: {
      prefix: DEFAULT_BLESSING_PREFIX,
      footer: DEFAULT_HOSPITAL_FOOTER,
      category: FIXED_TEMPLATE_CATEGORY,
    },
  });

  try {
    const { data, provider } = await callWithFallback<unknown>(SYSTEM_PROMPT_DRAFT, promptPayload, {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['draft', 'question', 'advance_to_recipients', 'show_versions', 'restore_version'] },
        category: { type: 'string', enum: [FIXED_TEMPLATE_CATEGORY] },
        prefix: { type: 'string' },
        title: { type: 'string' },
        heading: { type: 'string' },
        body: { type: 'string' },
        footer: { type: 'string' },
        targetVersionNumber: { type: 'integer' },
        assistantMessage: { type: 'string' },
      },
      required: ['action', 'prefix', 'title', 'heading', 'body', 'footer'],
    });

    const rawObj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    if (rawObj.prefix === null || rawObj.prefix === undefined) rawObj.prefix = '';
    if (rawObj.title === null || rawObj.title === undefined) rawObj.title = '';
    if (rawObj.heading === null || rawObj.heading === undefined) rawObj.heading = '';
    if (rawObj.body === null || rawObj.body === undefined) rawObj.body = '';
    if (rawObj.footer === null || rawObj.footer === undefined) rawObj.footer = '';
    if (rawObj.assistantMessage === null || rawObj.assistantMessage === undefined) rawObj.assistantMessage = '';
    if (rawObj.targetVersionNumber === '' || rawObj.targetVersionNumber === 0) rawObj.targetVersionNumber = null;
    if (!['draft', 'question', 'advance_to_recipients', 'show_versions', 'restore_version'].includes(String(rawObj.action))) {
      rawObj.action = String(rawObj.body || '').trim() ? 'draft' : 'question';
    }
    if (rawObj.action === 'advance_to_recipients' && (!hasExistingDraft || !currentDraft)) {
      rawObj.action = 'question';
    }
    const parsed = DraftOutputSchema.parse(rawObj);

    if (parsed.action === 'advance_to_recipients' && currentDraft) {
      return {
        action: 'advance_to_recipients',
        category: FIXED_TEMPLATE_CATEGORY,
        prefix: currentDraft.prefix,
        title: currentDraft.title,
        heading: currentDraft.heading,
        body: currentDraft.body,
        footer: currentDraft.footer,
        assistantMessage: parsed.assistantMessage.trim() || 'Great, proceeding to the next step.',
        providerUsed: provider,
        isDemoResponse: false,
      };
    }

    // Deterministic safeguards for default Om Sakthi prefix & default Adhiparasakthi Hospitals footer
    const removesPrefix = REMOVE_OM_SAKTHI_RE.test(userMessage);
    const mentionsPrefixChange = OM_SAKTHI_MENTION_RE.test(userMessage);
    const removesFooter = /\b(?:no|remove|delete|clear|without)\s+(?:a\s+|the\s+)?footer\b/i.test(userMessage);
    const prevAssistantContent = (trimmedHistory.filter((m) => m.role === 'assistant').slice(-1)[0]?.content || '');
    const prevWasFooterQuestion = /\bfooter\b/i.test(prevAssistantContent);

    let finalPrefix = parsed.prefix.trim();
    if (!hasExistingDraft && parsed.action === 'draft' && !finalPrefix && !removesPrefix) {
      finalPrefix = DEFAULT_BLESSING_PREFIX;
    } else if (hasExistingDraft && currentDraft && parsed.action === 'draft') {
      if (removesPrefix) {
        finalPrefix = '';
      } else if (!mentionsPrefixChange) {
        finalPrefix = currentDraft.prefix;
      }
    }

    let finalFooter = parsed.footer.trim();
    if (!hasExistingDraft && parsed.action === 'draft') {
      if (removesFooter) {
        finalFooter = '';
      } else if (!finalFooter) {
        finalFooter = DEFAULT_HOSPITAL_FOOTER;
      }
    } else if (hasExistingDraft && currentDraft && parsed.action === 'draft') {
      if (removesFooter) {
        finalFooter = '';
      } else if (
        !finalFooter &&
        /^(?:please\s+|kindly\s+)?(?:add|put|set|include|restore)\s+(?:a\s+|the\s+|default\s+)?footer[.!?\s]*$/i.test(userMessage.trim())
      ) {
        finalFooter = DEFAULT_HOSPITAL_FOOTER;
      } else if (!/\bfooter\b/i.test(userMessage) && !prevWasFooterQuestion) {
        finalFooter = currentDraft.footer;
      }
    }

    const resolvedTitle =
      parsed.title.trim() ||
      parsed.heading.trim() ||
      currentDraft?.title ||
      'Staff Announcement';
    return {
      action: parsed.action,
      category: FIXED_TEMPLATE_CATEGORY,
      prefix: finalPrefix,
      title: resolvedTitle,
      heading: parsed.heading.trim(),
      body: parsed.body.trim(),
      footer: finalFooter,
      targetVersionNumber: parsed.targetVersionNumber ?? undefined,
      assistantMessage: parsed.assistantMessage.trim() || (
        parsed.action === 'draft'
          ? 'Would you like to edit this message or proceed?'
          : 'Could you please share the announcement details you would like to include?'
      ),
      providerUsed: provider,
      isDemoResponse: false,
    };
  } catch (err) {
    // Strictly NEVER substitute demo results silently when DEMO_MODE=false
    if (!ENV.DEMO_MODE) {
      throw err;
    }
    throw err;
  }
}

function runDeterministicManualEditReview(
  before: CanonicalDraftState,
  after: CanonicalDraftState
): ManualEditReviewResult {
  const changed: string[] = [];
  if (before.prefix !== after.prefix) changed.push('prefix ("Om Sakthi")');
  if (before.heading !== after.heading) changed.push('heading');
  if (before.body !== after.body) changed.push('message body');
  if (before.footer !== after.footer) changed.push('footer');

  const normPrefix = normalizeDraftEnglish(after.prefix);
  const normHeading = normalizeDraftEnglish(after.heading);
  const normBody = normalizeDraftEnglish(after.body);
  const normFooter = normalizeDraftEnglish(after.footer);

  const hasIssue =
    normPrefix !== after.prefix.trim() ||
    normHeading !== after.heading.trim() ||
    normBody !== after.body.trim() ||
    normFooter !== after.footer.trim();

  const changeText = changed.length > 0 ? changed.join(', ') : 'message content';
  if (hasIssue) {
    return {
      replyMessage: `Nice edit! I noticed you updated the ${changeText}. I also spotted a small spelling/shorthand issue in the edited text — can I change it to clean institutional English for you?`,
      hasSpellingOrGrammarIssue: true,
      suggestedFix: {
        prefix: normPrefix,
        heading: normHeading,
        body: normBody,
        footer: normFooter,
        summary: 'Clean up spelling/shorthand in edited template',
      },
    };
  }

  const suggestion = !after.footer.trim()
    ? `Tip: You can ask me "add footer" anytime to include "${DEFAULT_HOSPITAL_FOOTER}".`
    : 'The phrasing is clear and fits WhatsApp UTILITY operational standards.';

  return {
    replyMessage: `Great update! I noticed you changed the ${changeText}. ${suggestion} Would you like more edits or shall we proceed?`,
    hasSpellingOrGrammarIssue: false,
    suggestedFix: null,
  };
}

export async function analyzeManualDraftEditWithAi(params: {
  beforeDraft: CanonicalDraftState;
  afterDraft: CanonicalDraftState;
}): Promise<ManualEditReviewResult> {
  const { beforeDraft, afterDraft } = params;
  const hasLiveKeys = Boolean(ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY);
  if (!hasLiveKeys) {
    return runDeterministicManualEditReview(beforeDraft, afterDraft);
  }

  try {
    const payload = JSON.stringify({ beforeDraft, afterDraft });
    const { data } = await callWithFallback<unknown>(SYSTEM_PROMPT_MANUAL_REVIEW, payload, {
      type: 'object',
      properties: {
        replyMessage: { type: 'string' },
        hasSpellingOrGrammarIssue: { type: 'boolean' },
        correctedPrefix: { type: 'string' },
        correctedHeading: { type: 'string' },
        correctedBody: { type: 'string' },
        correctedFooter: { type: 'string' },
        correctionSummary: { type: 'string' },
      },
      required: ['replyMessage', 'hasSpellingOrGrammarIssue'],
    });

    const parsed = ManualReviewOutputSchema.parse(data);
    const nextP = (parsed.correctedPrefix || afterDraft.prefix).trim();
    const nextH = (parsed.correctedHeading || afterDraft.heading).trim();
    const nextB = (parsed.correctedBody || afterDraft.body).trim();
    const nextF = (parsed.correctedFooter || afterDraft.footer).trim();
    const actuallyDiffers =
      parsed.hasSpellingOrGrammarIssue &&
      (nextP !== afterDraft.prefix.trim() ||
        nextH !== afterDraft.heading.trim() ||
        nextB !== afterDraft.body.trim() ||
        nextF !== afterDraft.footer.trim());

    let finalReply = parsed.replyMessage.trim();
    const summaryText = parsed.correctionSummary || 'minor spelling correction';
    if (actuallyDiffers && !/can i (?:change|fix|correct|update)|should i/i.test(finalReply)) {
      finalReply = `${finalReply} I noticed a spelling/grammar issue (${summaryText}). Can I change that for you?`.trim();
    } else if (!actuallyDiffers && !afterDraft.footer.trim() && !/footer|suggest|tip|recommend|clear|utility/i.test(finalReply)) {
      finalReply = `${finalReply} Tip: You can also say "add footer" to include "${DEFAULT_HOSPITAL_FOOTER}".`.trim();
    }

    return {
      replyMessage: finalReply,
      hasSpellingOrGrammarIssue: actuallyDiffers,
      suggestedFix: actuallyDiffers
        ? {
            prefix: nextP,
            heading: nextH,
            body: nextB,
            footer: nextF,
            summary: parsed.correctionSummary || 'Fix spelling/grammar in manual edit',
          }
        : null,
    };
  } catch {
    return runDeterministicManualEditReview(beforeDraft, afterDraft);
  }
}

function runLocalDemoReportPlan(question: string, knownDepartments: string[]): ReportQuerySpec {
  const q = question.trim();
  const lower = q.toLowerCase();

  // Protect privacy: reject attempts to retrieve phone numbers or full directory
  if (/phone\s*number|whatsapp\s*number|mobile\s*number|full\s*directory|list\s*all\s*employees/i.test(lower)) {
    return {
      intent: 'unavailable',
      dateRangePreset: 'this_month',
      unavailableReason: 'Employee phone numbers and personal directory records are not exposed through report Q&A.',
    };
  }

  const intent = operationalIntent(q);
  if (intent) {
    return { intent, ...questionPeriod(q), department: knownDepartments.find(d => lower.includes(d.toLowerCase())) };
  }

  // Date range parsing
  let dateRangePreset: ReportQuerySpec['dateRangePreset'] = 'this_month';
  if (/\btoday\b/.test(lower)) dateRangePreset = 'today';
  else if (/\byesterday\b/.test(lower)) dateRangePreset = 'yesterday';
  else if (/\blast\s+week\b/.test(lower)) dateRangePreset = 'last_week';
  else if (/\bthis\s+week\b/.test(lower)) dateRangePreset = 'this_week';
  else if (/\blast\s+month\b/.test(lower)) dateRangePreset = 'last_month';
  else if (/\bthis\s+month\b/.test(lower)) dateRangePreset = 'this_month';
  else if (/\bthis\s+year\b/.test(lower)) dateRangePreset = 'this_year';

  // Metric parsing
  let metric: ReportQuerySpec['metric'];
  if (/\bread\b|\bopened\b/.test(lower)) metric = 'read';
  else if (/\bfail|\bfailed|\bundelivered|\berror/.test(lower)) metric = 'failed';
  else if (/\brepl(y|ies)\b|\bresponded\b/.test(lower)) metric = 'replies';
  else if (/\bsent\b|\bdispatched\b/.test(lower)) metric = 'sent';
  else if (/\bhow\s+many\s+campaigns?\b|\btotal\s+campaigns?\b|\bcampaign\s+count\b/.test(lower)) metric = 'campaigns';

  // Compare campaigns
  if (/\bcompare\b/.test(lower)) {
    if (!metric) {
      return {
        intent: 'clarify',
        dateRangePreset,
        clarificationQuestion: 'Which metric would you like to compare across campaigns (Sent, Read, Failed, or Replies)?',
      };
    }
    const countMatch = lower.match(/\blast\s+(one|two|three|four|five|\d+)\b/);
    const wordToNum: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
    const limit = countMatch ? wordToNum[countMatch[1]] || Number(countMatch[1]) || 3 : 3;

    // Extract topic keyword before "campaigns"
    const topicMatch = lower.match(/(?:last\s+(?:one|two|three|four|five|\d+)\s+)([a-z0-9\s-]+?)\s+campaigns?/);
    const campaignSearch = topicMatch ? topicMatch[1].trim() : undefined;

    return {
      intent: 'compare_campaigns',
      metric,
      dateRangePreset: /\b(today|yesterday|this week|last week|this month|last month|this year)\b/.test(lower)
        ? dateRangePreset
        : 'this_year',
      campaignSearch,
      limit,
    };
  }

  // Top department by metric
  if (/which\s+department|top\s+department|most\s+/.test(lower)) {
    if (!metric) {
      return {
        intent: 'clarify',
        dateRangePreset,
        clarificationQuestion: 'Which metric should I rank departments by (Sent, Read, Failed, Replies, or Campaigns)?',
      };
    }
    return {
      intent: 'top_department_by_metric',
      metric,
      dateRangePreset,
    };
  }

  // Specific department lookup
  const matchedDept = knownDepartments.find((d) => lower.includes(d.toLowerCase()));
  if (matchedDept) {
    if (!metric) {
      return {
        intent: 'clarify',
        dateRangePreset,
        department: matchedDept,
        clarificationQuestion: `Which metric for ${matchedDept} would you like to check (Sent, Read, Failed, Replies, or Campaigns)?`,
      };
    }
    return {
      intent: 'metric_by_department',
      metric,
      dateRangePreset,
      department: matchedDept,
    };
  }

  // Ambiguous short query like "How did auditorium go?"
  if (!metric && /auditorium|notice|campaign/.test(lower)) {
    return {
      intent: 'clarify',
      dateRangePreset,
      clarificationQuestion: 'Could you clarify which metric (Sent, Read, Failed, or Replies) and which campaigns or date range you want to inspect?',
    };
  }

  return {
    intent: 'summary',
    metric: metric || 'sent',
    dateRangePreset,
  };
}

export interface ReportChatTurn {
  question: string;
  answer: string;
}

const FOLLOW_UP_CUE = /^(?:and|also|then|so|ok(?:ay)?|what about|how about|what of|same (?:for|but)|now|only|just|instead|but)\b[\s,]*/i;
const REPORT_SUBJECT = /campaign|messages?|department|\bdept\b|repl|respond|\bread\b|seen|opened|fail|deliver|\bsent\b|send|schedul|\blive\b|running|template|draft|creat|login|recipient|employee|staff/i;
const PERIOD_PHRASE = /\b(?:today|yesterday|tomorrow|(?:this|last|previous|past|next|current) (?:\d+ )?(?:days?|weeks?|months?|years?)|(?:\d+|one|two|three|four|five|six) months? (?:ago|before)|before month|(?:in |for |during )?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?: 20\d{2})?|(?:between |from )?\d{4}-\d{2}-\d{2}(?: (?:to|and) \d{4}-\d{2}-\d{2})?)\b/gi;

/** Returns true when a question leans on earlier turns rather than standing alone. */
export function isReportFollowUp(question: string): boolean {
  const q = question.trim();
  if (FOLLOW_UP_CUE.test(q)) return true;
  if (/\b(it|that|those|them|these|this one|same|the above|previous answer)\b/i.test(q) && q.split(/\s+/).length <= 10) return true;
  return !REPORT_SUBJECT.test(q) && q.split(/\s+/).length <= 6;
}

/** Deterministic merge for when no AI provider is available: carries the last question's subject forward. */
export function mergeReportFollowUp(question: string, previousQuestion: string): string {
  const follow = question.trim().replace(FOLLOW_UP_CUE, '').replace(/[?.!]+$/, '').trim();
  if (!follow) return previousQuestion;
  const prev = previousQuestion.trim().replace(/[?.!]+$/, '');
  const newPeriod = follow.match(PERIOD_PHRASE);
  if (newPeriod && follow.replace(PERIOD_PHRASE, '').replace(/\b(?:in|for|during)\b/gi, '').trim() === '') {
    const base = prev.replace(PERIOD_PHRASE, '').replace(/\s+(?:in|for|during)\s*$/i, '').replace(/\s{2,}/g, ' ').trim();
    return `${base} ${follow}?`;
  }
  return `${prev} ${follow}?`;
}

/**
 * Rewrites a follow-up ("what about last month?", "and for Nursing?") into a standalone
 * report question using the conversation so far. Standalone questions pass through unchanged.
 */
export async function resolveReportFollowUp(question: string, history: ReportChatTurn[]): Promise<string> {
  const clean = question.trim();
  if (!history.length || !isReportFollowUp(clean)) return clean;
  const previous = history[history.length - 1].question;
  if (!ENV.GEMINI_API_KEY && !ENV.GROQ_API_KEY) return mergeReportFollowUp(clean, previous);
  try {
    const { data } = await callWithFallback<unknown>(
      'You rewrite follow-up questions in a hospital WhatsApp campaign reporting chat. Using the conversation history, rewrite the latest question into ONE standalone question that keeps every subject, metric, campaign, department and time period it still relies on from earlier turns, and replaces only what the latest question changes. If it already stands alone, return it unchanged. Do not answer it. Return JSON { "question": string }.',
      JSON.stringify({ history: history.slice(-6), latestQuestion: clean }),
      { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    );
    const rewritten = z.object({ question: z.string().min(1).max(500) }).parse(data).question.trim();
    return rewritten || mergeReportFollowUp(clean, previous);
  } catch {
    return mergeReportFollowUp(clean, previous);
  }
}

export async function planReportQuestionWithAi(params: {
  question: string;
  knownDepartments: string[];
}): Promise<{ spec: ReportQuerySpec; providerUsed: 'gemini' | 'groq' | 'demo'; isDemoResponse: boolean }> {
  const fallback = () => ({
    spec: runLocalDemoReportPlan(params.question, params.knownDepartments),
    providerUsed: 'demo' as const,
    isDemoResponse: true,
  });
  // Common report questions can be answered without provider latency or a generated query.
  // Let the planner handle additional qualifiers such as comparisons and unparsed time windows.
  const local = fallback();
  const localOperational = operationalIntents.some(intent => intent === local.spec.intent);
  const qualified = /\b(between|except|excluding|only|since|until|quarter|annual|yearly|weekly|daily|per day|trend|versus|vs|by month|each month|per month|first \d+|top \d+|last \d+ days?)\b/i.test(params.question);
  if (localOperational && (!qualified || local.spec.intent === 'campaign_months')) return local;
  if ((!ENV.GEMINI_API_KEY && !ENV.GROQ_API_KEY) || /(?:phone|mobile|whatsapp)\s*(?:numbers?|contacts?)|full\s*directory|list\s*all\s*employees/i.test(params.question)) return fallback();
  try {
    const prompt = JSON.stringify({
      question: params.question,
      knownDepartmentsSample: params.knownDepartments.slice(0, 60),
      currentLocalDate: DateTime.now().setZone(getAppTimezone()).toISODate(),
      currentTimezone: ENV.APP_TIMEZONE,
    });

    const { data, provider } = await callWithFallback<unknown>(SYSTEM_PROMPT_REPORT_PLAN, prompt, {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          enum: [...operationalIntents, 'metric_by_department', 'top_department_by_metric', 'compare_campaigns', 'summary', 'clarify', 'unavailable'],
        },
        allTime: { type: 'boolean' },
        metric: { type: 'string', enum: ['sent', 'read', 'failed', 'replies', 'campaigns'] },
        dateRangePreset: {
          type: 'string',
          enum: ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'this_year', 'custom'],
        },
        customFrom: { type: 'string' },
        customTo: { type: 'string' },
        department: { type: 'string' },
        campaignSearch: { type: 'string' },
        limit: { type: 'integer' },
        clarificationQuestion: { type: 'string' },
        unavailableReason: { type: 'string' },
      },
      required: ['intent', 'dateRangePreset'],
    });

    const cleanedSpec: Record<string, unknown> = {};
    if (data && typeof data === 'object') {
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (v !== null && v !== undefined && v !== '') {
          cleanedSpec[k] = v;
        }
      }
    }
    const parsed = ReportQuerySpecSchema.parse(cleanedSpec);
    return { spec: parsed, providerUsed: provider, isDemoResponse: false };
  } catch {
    return fallback();
  }
}

export async function explainReportAnswerWithAi(params: {
  question: string;
  interpretedPeriod: string;
  interpretedFilters: string[];
  computedResults: Record<string, unknown>;
}): Promise<{ answer: string; providerUsed: 'gemini' | 'groq' | 'demo'; isDemoResponse: boolean }> {
  const hasLiveKeys = Boolean(ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY);
  if (!hasLiveKeys) {
    return {
      answer: formatDeterministicReportAnswer(params.computedResults, params.interpretedPeriod),
      providerUsed: 'demo',
      isDemoResponse: true,
    };
  }

  const ExplainSchema = z.object({ answer: z.string().min(1).max(1000) });
  const prompt = JSON.stringify({
    question: params.question,
    interpretedPeriod: params.interpretedPeriod,
    interpretedFilters: params.interpretedFilters,
    verifiedDatabaseResults: params.computedResults,
  });

  const { data, provider } = await callWithFallback<unknown>(
    'Summarize ONLY the verifiedDatabaseResults accurately in 1-3 clear sentences for a hospital administrator. Never invent numbers or extrapolate beyond the provided figures. Return JSON { "answer": string }.',
    prompt,
    {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    }
  );
  const parsed = ExplainSchema.parse(data);
  return { answer: parsed.answer, providerUsed: provider, isDemoResponse: false };
}

function formatDeterministicReportAnswer(results: Record<string, unknown>, periodLabel: string): string {
  const kind = results.kind as string;
  if (kind === 'metric_by_department') {
    const dept = String(results.department);
    const metric = String(results.metric);
    const value = Number(results.value || 0);
    if (results.departmentMissing) {
      return `No records matched department "${dept}" for ${periodLabel}.`;
    }
    return `For ${periodLabel}, ${dept} recorded ${value} ${metric === 'replies' ? 'attributed replies' : metric === 'campaigns' ? 'launched campaigns' : `${metric} messages`}.`;
  }
  if (kind === 'top_department_by_metric') {
    const rows = (results.rows as Array<{ department: string; value: number }>) || [];
    const metric = String(results.metric);
    if (rows.length === 0 || rows[0].value === 0) {
      return `No ${metric} events were recorded across any department during ${periodLabel}.`;
    }
    const top = rows[0];
    const runnerUp = rows[1] ? ` (followed by ${rows[1].department} with ${rows[1].value})` : '';
    return `${top.department} had the highest ${metric} count during ${periodLabel} with ${top.value}${runnerUp}.`;
  }
  if (kind === 'compare_campaigns') {
    const runs = (results.runs as Array<{ title: string; launchedAtIst: string; value: number }>) || [];
    const metric = String(results.metric);
    if (runs.length === 0) {
      return `No launched campaigns matched your query during ${periodLabel}.`;
    }
    const parts = runs.map((r) => `${r.title} (${r.launchedAtIst}): ${r.value} ${metric}`);
    return `Comparison for ${periodLabel} — ${parts.join('; ')}.`;
  }
  const totals = (results.totals as { sent: number; read: number; failed: number; replies: number; campaigns: number }) || {
    sent: 0,
    read: 0,
    failed: 0,
    replies: 0,
    campaigns: 0,
  };
  return `Across ${periodLabel}: ${totals.campaigns} launched campaigns, ${totals.sent} messages sent, ${totals.read} read, ${totals.failed} failed, and ${totals.replies} attributed replies.`;
}
