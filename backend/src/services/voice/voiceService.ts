import { GoogleGenAI } from '@google/genai';
import { ENV } from '../../config/env.js';
import { callWithFallback, isCampaignHistoryRequest, isExplicitProceedCommand, isGeminiBillingBlocked, markGeminiBillingBlocked } from '../ai/aiService.js';

export type SpokenLanguage = 'en' | 'ta';
export type VoiceLanguageMode = 'auto' | 'en' | 'ta';
export type VoiceTtsProviderChoice = 'auto' | 'sarvam' | 'verba' | 'gemini';
export type VoiceTtsProviderUsed = 'sarvam' | 'verba' | 'gemini' | 'none';

export interface VoiceSynthesisResult {
  audioBase64: string | null;
  mimeType: string | null;
  providerUsed: VoiceTtsProviderUsed;
  voiceProfile: string;
  spokenText: string;
  spokenLanguage: SpokenLanguage;
  ttsWarning?: string;
}

export interface TranscribeVoiceResult {
  transcript: string;
  englishCommand: string;
  spokenLanguage: SpokenLanguage;
  sttProvider: 'sarvam' | 'gemini' | 'groq';
}

const TAMIL_UNICODE_RE = /[\u0B80-\u0BFF]/;
const TANGLISH_CUE_RE =
  /\b(?:naalaiku|naalai|nalai|nalaiku|innaiku|inniku|inaiku|innaikku|nethu|pannu|pannunga|pannungo|podu|podunga|venum|vendam|vena|kooda|koodathu|maathu|maathunga|maathi|thooku|thookidu|eduthudu|eduthudunga|edunga|sollu|sollunga|anuppu|anuppunga|vanakkam|nandri|iruku|irukku|irukka|illa|illai|ellaam|ellam|ellarkum|ellaarukkum|ellarukkum|mattum|vaanga|ponga|kaalai|maalai|madhiyam|mani|maniku|kudunga|serunga|serkkanum|kaattu|kaattunga|kaami|kaamikka|kaaminga|sonnen|sonnaen|pathi|enna|ennenna|paarunga|thaan|than|mela|keela|munnaadi|pinnaadi|innoru|pazhaya|puthu|thethi)\b|[a-z0-9]{2,}[-'](?:la|ku|kku|oda|um|aa)\b|\b(?:footer|header|prefix|body|title|template|message|staff|auditorium|meeting|leave|date|time|evening|morning|afternoon|pm|am)\s+(?:la|ku|kku|oda)\b/i;

/**
 * Selects the spoken voice profile: both Tamil and Tanglish ('ta') strictly use the Tamil Female model.
 */
export function resolveVoiceProfile(language: SpokenLanguage): {
  voiceProfile: string;
  gender: 'female' | 'male';
  verbaLanguage: string;
  verbaLang: SpokenLanguage;
  verbaVoice: string;
} {
  if (language === 'ta') {
    return {
      voiceProfile: 'tamil-female',
      gender: 'female',
      verbaLanguage: 'ta-IN',
      verbaLang: 'ta',
      verbaVoice: ENV.VERBA_TAMIL_VOICE || 'female',
    };
  }
  return {
    voiceProfile: `english-${ENV.VERBA_TTS_VOICE}`,
    gender: ENV.VERBA_TTS_VOICE,
    verbaLanguage: 'en-IN',
    verbaLang: 'en',
    verbaVoice: ENV.VERBA_TTS_VOICE,
  };
}

const GROQ_STT_MODELS = ['whisper-large-v3', 'whisper-large-v3-turbo'] as const;
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

function mimeToExtension(mimeType: string): string {
  const clean = mimeType.toLowerCase().split(';')[0].trim();
  if (clean.includes('webm')) return 'webm';
  if (clean.includes('ogg') || clean.includes('opus')) return 'ogg';
  if (clean.includes('wav')) return 'wav';
  if (clean.includes('mp4') || clean.includes('m4a')) return 'm4a';
  if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3';
  return 'webm';
}

/**
 * Detects whether a voice utterance was Tamil/Tanglish ('ta') or English ('en'),
 * honoring explicit user selection when not in 'auto' mode.
 */
export function detectSpokenLanguage(
  transcript: string,
  whisperDetectedLanguage?: string,
  mode: VoiceLanguageMode = 'auto'
): SpokenLanguage {
  if (mode === 'ta' || mode === 'en') return mode;
  if (TAMIL_UNICODE_RE.test(transcript)) return 'ta';
  const lang = (whisperDetectedLanguage || '').trim().toLowerCase();
  if (lang === 'ta' || lang === 'tamil' || lang.startsWith('ta-')) return 'ta';
  if (TANGLISH_CUE_RE.test(transcript)) return 'ta';
  return 'en';
}

/**
 * Sticky bilingual conversation language resolver:
 * - Even ONE Tamil/Tanglish word immediately switches to 'ta' (Tamil script + English words).
 * - If the user was previously in Tamil ('ta') and switches to short English phrases
 *   like "go ahead" or "do it", stay in 'ta' until 3 consecutive English-only messages occur.
 */
export function resolveStickyConversationLanguage(params: {
  currentText: string;
  currentDetected: SpokenLanguage;
  recentUserMessages: Array<{
    content: string;
    voiceMeta?: { spokenLanguage?: SpokenLanguage };
  }>;
}): SpokenLanguage {
  if (params.currentDetected === 'ta' || detectSpokenLanguage(params.currentText) === 'ta') {
    return 'ta';
  }

  const userTurns = params.recentUserMessages || [];
  let hasPriorTamil = false;
  let consecutiveEn = 1; // count current English turn

  for (let i = userTurns.length - 1; i >= 0; i -= 1) {
    const turn = userTurns[i];
    const turnLang =
      turn.voiceMeta?.spokenLanguage || detectSpokenLanguage(turn.content || '');
    if (turnLang === 'ta') {
      hasPriorTamil = true;
      break;
    }
    consecutiveEn += 1;
  }

  if (!hasPriorTamil) {
    return 'en';
  }

  return consecutiveEn >= 3 ? 'en' : 'ta';
}

async function transcribeWithGeminiAudio(
  audioBase64: string,
  mimeType: string,
  mode: VoiceLanguageMode
): Promise<{ transcript: string; detectedLanguage: SpokenLanguage } | null> {
  if (!ENV.GEMINI_API_KEY || isGeminiBillingBlocked()) return null;

  const cleanMime = mimeType.split(';')[0].trim() || 'audio/webm';
  const ai = new GoogleGenAI({ apiKey: ENV.GEMINI_API_KEY });
  const langHint =
    mode === 'ta'
      ? 'The speaker is speaking Tamil or Tanglish (Tamil mixed with English).'
      : mode === 'en'
        ? 'The speaker is speaking Indian English.'
        : 'The speaker may speak English, Tamil, or mixed Tanglish.';

  for (const model of ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']) {
    try {
      const interaction = await ai.interactions.create(
        {
          model,
          input: [
            {
              type: 'text',
              text: `${langHint} Transcribe this hospital admin audio verbatim and return JSON with {"transcript": string, "spokenLanguage": "en" | "ta"}. Use "ta" whenever Tamil or Tanglish words appear.`,
            },
            {
              type: 'audio',
              data: audioBase64,
              mime_type: cleanMime,
            },
          ],
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                transcript: { type: 'string' },
                spokenLanguage: { type: 'string', enum: ['en', 'ta'] },
              },
              required: ['transcript', 'spokenLanguage'],
            },
          },
        },
        { maxRetries: 0 }
      );
      const raw = interaction.output_text?.trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { transcript?: string; spokenLanguage?: string };
      if (parsed.transcript?.trim()) {
        return {
          transcript: parsed.transcript.trim(),
          detectedLanguage: mode !== 'auto' ? mode : parsed.spokenLanguage === 'ta' ? 'ta' : 'en',
        };
      }
    } catch (err) {
      if (markGeminiBillingBlocked(err)) break;
    }
  }
  return null;
}

async function transcribeWithSarvamStt(
  audioBase64: string,
  mimeType: string,
  mode: VoiceLanguageMode
): Promise<{ transcript: string; detectedLanguage?: string }> {
  const apiKey = ENV.SARVAM_API_KEY.trim();
  if (!apiKey || apiKey.includes('your-sarvam-')) {
    throw new Error('SARVAM_API_KEY is not configured for Sarvam STT.');
  }

  const audioBuffer = Buffer.from(audioBase64, 'base64');
  if (audioBuffer.byteLength === 0) {
    throw new Error('Recorded audio is empty.');
  }
  if (audioBuffer.byteLength > MAX_AUDIO_BYTES) {
    throw new Error('Voice clip is too large (max 8 MB). Please keep clips shorter.');
  }

  const cleanMime = mimeType.split(';')[0].trim() || 'audio/webm';
  const ext = mimeToExtension(cleanMime);
  const models = Array.from(new Set([ENV.SARVAM_STT_MODEL || 'saaras:v4', 'saaras:v3']));
  let lastError = 'Sarvam STT failed.';

  for (const model of models) {
    const form = new FormData();
    form.append('file', new Blob([audioBuffer], { type: cleanMime }), `voice.${ext}`);
    form.append('model', model);
    form.append('mode', 'codemix');
    form.append('language_code', mode === 'ta' ? 'ta-IN' : mode === 'en' ? 'en-IN' : 'unknown');

    const res = await fetch('https://api.sarvam.ai/speech-to-text', {
      method: 'POST',
      headers: { 'api-subscription-key': apiKey },
      body: form,
    });

    if (res.ok) {
      const json = (await res.json()) as { transcript?: string; language_code?: string };
      const text = String(json.transcript || '').trim();
      if (!text) {
        throw new Error('No speech was detected in the recording. Please try speaking again.');
      }
      return { transcript: text, detectedLanguage: json.language_code };
    }

    const errText = await res.text().catch(() => '');
    lastError = `Sarvam STT (${model}) HTTP ${res.status}: ${errText.slice(0, 200)}`;
    if (res.status !== 429 && res.status < 500) break;
  }

  throw new Error(lastError);
}

async function transcribeWithGroqWhisper(
  audioBase64: string,
  mimeType: string,
  mode: VoiceLanguageMode
): Promise<{ transcript: string; whisperLanguage?: string }> {
  if (!ENV.GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is not configured for voice transcription.');
  }

  const audioBuffer = Buffer.from(audioBase64, 'base64');
  if (audioBuffer.byteLength === 0) {
    throw new Error('Recorded audio is empty.');
  }
  if (audioBuffer.byteLength > MAX_AUDIO_BYTES) {
    throw new Error('Voice clip is too large (max 8 MB). Please keep clips shorter.');
  }

  const cleanMime = mimeType.split(';')[0].trim() || 'audio/webm';
  const ext = mimeToExtension(cleanMime);
  let lastError = 'Voice transcription failed.';

  for (const model of GROQ_STT_MODELS) {
    const form = new FormData();
    form.append('file', new Blob([audioBuffer], { type: cleanMime }), `voice.${ext}`);
    form.append('model', model);
    form.append('response_format', 'verbose_json');
    if (mode === 'ta' || mode === 'en') {
      form.append('language', mode);
    }
    form.append(
      'prompt',
      'MAPIMS, Adhiparasakthi Hospitals, Om Sakthi, WhatsApp campaign, template, footer, header, Pongal, auditorium, tomorrow, after 2 days.'
    );

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ENV.GROQ_API_KEY}` },
      body: form,
    });

    if (res.ok) {
      const json = (await res.json()) as { text?: string; language?: string };
      const text = String(json.text || '').trim();
      if (!text) {
        throw new Error('No speech was detected in the recording. Please try speaking again.');
      }
      return { transcript: text, whisperLanguage: json.language };
    }

    const errText = await res.text().catch(() => '');
    lastError = `Groq STT (${model}) HTTP ${res.status}: ${errText.slice(0, 200)}`;
    if (res.status !== 429 && res.status < 500) break;
  }

  throw new Error(lastError);
}

const VOICE_INTENT_SYSTEM_PROMPT = `You convert spoken hospital staff commands (Tamil, Tanglish, or Indian English) for a WhatsApp campaign builder into clean English commands so the campaign AI creates/edits an English WhatsApp Utility template.

Rules:
1. Preserve exact nouns, event names, times, counts, offsets ("tomorrow", "after 2 days", "Monday"), version numbers, and literal keywords ("Om Sakthi", "Adhiparasakthi Hospitals", "previous templates", "continue to recipients", "remove footer", "add header").
2. Translate Tamil or Tanglish instructions accurately into clear, concise imperative English (e.g., "நாளை மதியம் 2 மணிக்கு பொங்கல் விழா நோட்டீஸ் உருவாக்கு" -> "Create a Pongal celebration notice tomorrow at 2 PM").
3. If the speaker asks to view, list, check, or asks about previous/old/past campaigns or saved template versions (e.g., "முந்தைய கேம்பெயின்", "பழைய கேம்பெயின் லிஸ்ட் காட்டுங்க", "பிரிவியஸ் கேம்பெயின்", "previous campaign பத்தி சொல்லுங்க"), output "show previous templates" (unless they explicitly ask to edit, delete, or restore/revert one).
4. If the speaker confirms the draft or asks to proceed, continue, or move to the next step / recipient selection without requesting edits (e.g., "Proceed பண்ணிடலாம் next step-க்கு", "அடுத்த step-க்கு போங்க", "சரி proceed பண்ணு", "continue to recipients"), output "proceed".
5. Set spokenLanguage to "ta" if the original transcript contains Tamil words or Tanglish; otherwise "en".
6. Output JSON only: {"englishCommand": string, "spokenLanguage": "en" | "ta"}.`;

const RECIPIENT_VOICE_INTENT_SYSTEM_PROMPT = `You convert spoken hospital staff commands (Tamil, Tanglish, or Indian English) for a WhatsApp campaign recipient selector into clean English commands.

Rules:
1. Preserve ALL exact person names (including single first names or last names without Mr/Ms/Mrs/Dr), initials ("initial S"), employee IDs ("60473", "MAP10001"), phone prefixes/digits ("starts from 955"), department names ("IT", "ENT", "ICU", "Nursing", "Operations"), designations, counts/ordinals ("all", "only 3", "first 3 and 6th"), dates, and times.
2. CRITICAL TAMIL NAME CONTEXT RULE: Many Tamil staff names are also common Tamil words (e.g., சக்தி = Sakthi, செல்வம் = Selvam, மணி/மணிவேல் = Mani/Manivel, அன்பு = Anbu, அருள் = Arul, பிரியா = Priya, சத்யா = Sathya, தேவி = Devi, நித்யா = Nithya, மலர் = Malar, கவிதா = Kavitha, ஓவியா = Oviya, வெற்றி = Vetri, முருகன் = Murugan, சிவா = Siva, சுபா = Subha, கண்ணன் = Kannan, நந்தகுமார் = Nandhakumar). When used in recipient commands (select/add/remove/deselect/find/confirm/phone/number/dept/who), ALWAYS treat them as PERSON NAMES and transliterate them to English names (e.g., "சக்தியை select பண்ணு" -> "Select Sakthi", "செல்வம் phone number சொல்லு" -> "Tell me Selvam's phone number", "அன்புவை remove பண்ணு" -> "Remove Anbu") — NEVER translate them literally into English nouns like "power", "wealth", "love", "flower", or "painting"! Strip Tamil case suffixes cleanly ("சக்தியை" -> "Sakthi", "ரமேஷை" -> "Ramesh").
3. Translate Tamil or Tanglish instructions accurately into clear imperative English, keeping "and" between multiple names (e.g., "அந்த list-ல Priya and Rajesh இவங்க 2 பேரை மட்டும் remove பண்ணுங்க" -> "Remove Priya and Rajesh from that list", "IT department-la Shreya-va thavira ellaarayum select pannunga" -> "Select all members in IT department except Shreya", "955-la start aagura number" -> "phone number starts from 955", "முதல் 3 பேரும் 6-வது ஆளும்" -> "choose the first 3 members and 6th member", "proceed pannunga" -> "proceed").
4. Set spokenLanguage to "ta" if the original transcript contains Tamil words or Tanglish; otherwise "en".
5. Output JSON only: {"englishCommand": string, "spokenLanguage": "en" | "ta"}.`;

const VOICE_INTENT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    englishCommand: { type: 'string' },
    spokenLanguage: { type: 'string', enum: ['en', 'ta'] },
  },
  required: ['englishCommand', 'spokenLanguage'],
};

/**
 * Transcribes browser mic audio and translates Tamil/Tanglish commands into
 * clean English instructions for the campaign drafter while preserving spoken language metadata.
 */
export async function transcribeVoiceCommand(params: {
  audioBase64: string;
  mimeType: string;
  languageMode?: VoiceLanguageMode;
  hasExistingDraft?: boolean;
  context?: 'template' | 'recipient';
}): Promise<TranscribeVoiceResult> {
  const mode = params.languageMode || 'auto';
  const contextMode = params.context || 'template';

  let transcript = '';
  let spokenLanguage: SpokenLanguage = mode === 'ta' ? 'ta' : 'en';
  let sttProvider: 'sarvam' | 'gemini' | 'groq' = 'sarvam';

  if (ENV.SARVAM_API_KEY && !ENV.SARVAM_API_KEY.includes('your-sarvam-')) {
    try {
      const sarvam = await transcribeWithSarvamStt(params.audioBase64, params.mimeType, mode);
      transcript = sarvam.transcript;
      spokenLanguage = detectSpokenLanguage(transcript, sarvam.detectedLanguage, mode);
      sttProvider = 'sarvam';
    } catch (sarvamErr) {
      if (!ENV.GROQ_API_KEY && !ENV.GEMINI_API_KEY) {
        throw sarvamErr;
      }
    }
  }

  if (!transcript && ENV.AI_PROVIDER === 'gemini') {
    const gem = await transcribeWithGeminiAudio(params.audioBase64, params.mimeType, mode);
    if (gem) {
      transcript = gem.transcript;
      spokenLanguage = gem.detectedLanguage;
      sttProvider = 'gemini';
    }
  }

  if (!transcript) {
    try {
      const groq = await transcribeWithGroqWhisper(params.audioBase64, params.mimeType, mode);
      transcript = groq.transcript;
      spokenLanguage = detectSpokenLanguage(transcript, groq.whisperLanguage, mode);
      sttProvider = 'groq';
    } catch (groqErr) {
      if (ENV.AI_PROVIDER !== 'gemini') {
        const gem = await transcribeWithGeminiAudio(params.audioBase64, params.mimeType, mode);
        if (gem) {
          transcript = gem.transcript;
          spokenLanguage = gem.detectedLanguage;
          sttProvider = 'gemini';
        }
      }
      if (!transcript) throw groqErr;
    }
  }

  let englishCommand = transcript;
  const needsTranslation = spokenLanguage === 'ta' || TAMIL_UNICODE_RE.test(transcript) || TANGLISH_CUE_RE.test(transcript);

  if (contextMode === 'template' && isExplicitProceedCommand(transcript)) {
    englishCommand = 'proceed';
    if (mode === 'auto' && !TAMIL_UNICODE_RE.test(transcript) && !TANGLISH_CUE_RE.test(transcript)) {
      spokenLanguage = 'en';
    }
  } else if (contextMode === 'template' && isCampaignHistoryRequest(transcript)) {
    englishCommand = 'show previous templates';
    if (mode === 'auto' && !TAMIL_UNICODE_RE.test(transcript) && !TANGLISH_CUE_RE.test(transcript)) {
      spokenLanguage = 'en';
    }
  } else if (needsTranslation && !ENV.DEMO_MODE) {
    try {
      const result = await callWithFallback<{ englishCommand?: string; spokenLanguage?: SpokenLanguage }>(
        contextMode === 'recipient' ? RECIPIENT_VOICE_INTENT_SYSTEM_PROMPT : VOICE_INTENT_SYSTEM_PROMPT,
        JSON.stringify({
          transcript,
          hasExistingDraft: Boolean(params.hasExistingDraft),
        }),
        VOICE_INTENT_SCHEMA
      );
      if (result.data.englishCommand?.trim()) {
        englishCommand = result.data.englishCommand.trim();
      }
      if (mode === 'auto' && (result.data.spokenLanguage === 'ta' || result.data.spokenLanguage === 'en')) {
        spokenLanguage = result.data.spokenLanguage;
      }
    } catch {
      // Keep original transcript as fallback so campaign flow never aborts on translation hiccup
    }
    if (contextMode === 'template' && isExplicitProceedCommand(englishCommand)) {
      englishCommand = 'proceed';
    } else if (contextMode === 'template' && isCampaignHistoryRequest(englishCommand)) {
      englishCommand = 'show previous templates';
    }
  }

  return {
    transcript,
    englishCommand,
    spokenLanguage,
    sttProvider,
  };
}

const TAMIL_REPLY_SYSTEM_PROMPT = `You convert the MAPIMS campaign assistant's reply into natural, polite Tamil + English mixed speech for Sarvam Chaitra TTS.

Rules:
1. ALWAYS write ALL Tamil words in **Tamil script (தமிழ் எழுத்துக்கள்)** using natural, friendly, modern spoken Tamil slang mixed with English UI/hospital terms ("template", "WhatsApp preview", "header", "footer", "edit", "proceed", "date", "Adhiparasakthi Hospitals", "Om Sakthi").
   - STRICTLY NO TANGLISH (romanized Tamil): NEVER write Tamil words in English letters like "pannirukkom", "pannalama", "irukku", "sollunga", "ungalukku", "namba", "paarkalam".
   - Good: "சூப்பர், உங்கள் English WhatsApp template ரெடி ஆயிடுச்சு! Preview check பண்ணிட்டு, edit பண்ணணுமா இல்ல proceed பண்ணிடலாமா?"
   - Bad (NEVER do this): "Ungal English WhatsApp template ready aayiduchu. Preview check pannitu edit pannanuma?"
2. Do NOT mention recipients or recipient selection in template chat replies.
3. Always ask briefly if they want any edits or to proceed when awaitingConfirmation is true. Keep it warm, crisp, and under 240 characters.
4. Output JSON only: {"spokenText": string}.`;

const TAMIL_REPLY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    spokenText: { type: 'string' },
  },
  required: ['spokenText'],
};

/**
 * Produces the spoken assistant string matching the user's detected language:
 * - 'en': crisp, natural English
 * - 'ta': natural Tamil + English mixed style
 * leaving the WhatsApp campaign template itself in formal English.
 */
export async function buildMatchedSpokenReply(params: {
  assistantMessage: string;
  action: string;
  draftHeading?: string;
  draftBody?: string;
  spokenLanguage: SpokenLanguage;
  awaitingConfirmation?: boolean;
  hasVersionCards?: boolean;
}): Promise<string> {
  const cleanReply = params.assistantMessage.trim();

  if (params.spokenLanguage === 'en') {
    if (params.action === 'advance_to_recipients') {
      return cleanReply || 'Great, proceeding to the next step.';
    }
    if (params.action === 'show_versions') {
      if (params.hasVersionCards === false) {
        return 'No saved template versions yet. Create a draft first and your saved versions will appear here.';
      }
      return 'Here are your previous template versions below. Click any card to select it.';
    }
    if (cleanReply) {
      return cleanReply.slice(0, 320);
    }
    return params.awaitingConfirmation
      ? 'Your WhatsApp template is ready. Would you like any edits or shall we proceed?'
      : 'Please share the announcement details you would like to send.';
  }

  // Fast deterministic Tamil + English mixed phrases for standard navigation/version actions or demo mode
  if (params.action === 'advance_to_recipients') {
    return 'சரி, அடுத்த step-க்குப் போறோம்.';
  }
  if (params.action === 'show_versions') {
    if (params.hasVersionCards === false) {
      return 'இன்னும் saved template versions எதுவும் இல்லை. முதலில் ஒரு draft உருவாக்குங்க, அதன்பிறகு versions இங்கே வரும்.';
    }
    return 'Previous template versions எல்லாம் கீழே show பண்ணியிருக்கேன். தேவையானதை click பண்ணுங்க.';
  }
  if (ENV.DEMO_MODE || (!ENV.GROQ_API_KEY && !ENV.GEMINI_API_KEY)) {
    return params.awaitingConfirmation
      ? 'உங்கள் English WhatsApp template ready. Edit பண்ணணுமா அல்லது proceed பண்ணலாமா?'
      : 'தயவுசெய்து campaign details-ஐ கொஞ்சம் clear-ஆ சொல்லுங்க.';
  }

  try {
    const res = await callWithFallback<{ spokenText?: string }>(
      TAMIL_REPLY_SYSTEM_PROMPT,
      JSON.stringify({
        action: params.action,
        assistantMessage: cleanReply,
        draftHeading: params.draftHeading || '',
        draftBodyPreview: (params.draftBody || '').slice(0, 140),
        awaitingConfirmation: Boolean(params.awaitingConfirmation),
      }),
      TAMIL_REPLY_SCHEMA
    );
    if (res.data.spokenText?.trim()) {
      return res.data.spokenText.trim().slice(0, 320);
    }
  } catch {
    // Fall back gracefully to crisp deterministic Tamil + English mixed summary
  }

  return params.awaitingConfirmation
    ? 'உங்கள் English WhatsApp template update ஆகிவிட்டது. Edit பண்ணணுமா அல்லது proceed பண்ணலாமா?'
    : 'தயவுசெய்து announcement details-ஐ சொல்லுங்க.';
}

let cachedGeminiTamilFemaleVoice: string | null = null;

async function resolveGeminiVoice(ai: GoogleGenAI, language: SpokenLanguage): Promise<string> {
  if (language !== 'ta') {
    return ENV.GEMINI_TTS_VOICE || 'Kore';
  }
  if (cachedGeminiTamilFemaleVoice) {
    return cachedGeminiTamilFemaleVoice;
  }
  try {
    const page = await ai.voices.list({
      language_code: ['ta-IN', 'ta'],
      gender: ['female'],
      type: ['prebuilt'],
      page_size: 10,
    });
    const voices = (page as { voices?: Array<{ id?: string; name?: string }> })?.voices || [];
    const firstId = voices[0]?.id || voices[0]?.name;
    if (firstId) {
      cachedGeminiTamilFemaleVoice = firstId;
      return firstId;
    }
  } catch {
    // Fall back safely to configured prebuilt female studio voice ('Kore') with ta-IN locale
  }
  cachedGeminiTamilFemaleVoice = ENV.GEMINI_TAMIL_VOICE || 'Kore';
  return cachedGeminiTamilFemaleVoice;
}

async function callVerbaTts(
  text: string,
  language: SpokenLanguage
): Promise<{ audioBase64: string; mimeType: string }> {
  if (!ENV.VERBA_TTS_URL) {
    throw new Error('VERBA_TTS_URL is not configured in .env');
  }

  const profile = resolveVoiceProfile(language);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (ENV.VERBA_TTS_API_KEY) {
      headers.Authorization = `Bearer ${ENV.VERBA_TTS_API_KEY}`;
    }

    const res = await fetch(ENV.VERBA_TTS_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text,
        model: 'verba-tts-indic-zero',
        language: profile.verbaLanguage,
        lang: profile.verbaLang,
        voice: profile.verbaVoice,
        speaker: profile.verbaVoice,
        gender: profile.gender,
        voiceModel: profile.voiceProfile,
        speed: 1.0,
        format: 'wav',
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Verba TTS HTTP ${res.status}: ${errBody.slice(0, 180) || res.statusText}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.startsWith('audio/') || contentType === 'application/octet-stream') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0) throw new Error('Verba TTS returned empty audio stream.');
      return {
        audioBase64: buf.toString('base64'),
        mimeType: contentType.startsWith('audio/') ? contentType.split(';')[0] : 'audio/wav',
      };
    }

    const json = (await res.json()) as {
      audioBase64?: string;
      audio?: string;
      data?: string;
      audioContent?: string;
      mimeType?: string;
      mime_type?: string;
    };
    const b64 = json.audioBase64 || json.audio || json.data || json.audioContent;
    if (!b64 || typeof b64 !== 'string') {
      throw new Error('Verba TTS JSON response did not contain audio data.');
    }
    return {
      audioBase64: b64,
      mimeType: json.mimeType || json.mime_type || 'audio/wav',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function callGeminiTts(
  text: string,
  language: SpokenLanguage
): Promise<{ audioBase64: string; mimeType: string }> {
  if (!ENV.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  if (isGeminiBillingBlocked()) {
    throw new Error('HTTP 403: Gemini API billing is required for Gemini TTS on this key');
  }

  const ai = new GoogleGenAI({
    apiKey: ENV.GEMINI_API_KEY,
    httpOptions: { apiVersion: 'v1beta' },
  });

  try {
    const voiceName = await resolveGeminiVoice(ai, language);
    const interaction = await ai.interactions.create(
      {
        model: ENV.GEMINI_TTS_MODEL,
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text,
                annotations: [
                  {
                    type: 'speech_metadata',
                    style:
                      language === 'ta'
                        ? 'warm, clear, polite Tamil female hospital coordinator'
                        : 'warm, clear, polite hospital coordinator',
                  },
                ],
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [
            {
              voice: voiceName,
              language: language === 'ta' ? 'ta-IN' : 'en-IN',
            },
          ],
        },
        store: false,
      },
      { maxRetries: 0 }
    );

    const out = interaction.output_audio;
    if (!out?.data) {
      throw new Error('Gemini TTS returned empty audio output.');
    }
    return {
      audioBase64: out.data,
      mimeType: out.mime_type || 'audio/wav',
    };
  } catch (err) {
    markGeminiBillingBlocked(err);
    throw err;
  }
}

async function callSarvamTts(
  text: string,
  language: SpokenLanguage
): Promise<{ audioBase64: string; mimeType: string }> {
  const apiKey = ENV.SARVAM_API_KEY.trim();
  if (!apiKey || apiKey.includes('your-sarvam-')) {
    throw new Error('SARVAM_API_KEY is not configured in .env');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);

  try {
    const model = ENV.SARVAM_TTS_MODEL || 'bulbul:v4-flash';
    const speaker =
      language === 'ta'
        ? ENV.SARVAM_TAMIL_SPEAKER || 'chaitra_hi_customer'
        : ENV.SARVAM_TTS_SPEAKER || 'chaitra_hi_customer';

    const payload: Record<string, unknown> = {
      text: text.slice(0, 500),
      target_language_code: language === 'ta' ? 'ta-IN' : 'en-IN',
      speaker,
      model,
      pace: ENV.SARVAM_TTS_PACE,
      speech_sample_rate: ENV.SARVAM_TTS_SAMPLE_RATE,
      enable_preprocessing: true,
    };
    if (model.includes('v4')) {
      payload.loudness = ENV.SARVAM_TTS_LOUDNESS;
    }

    const res = await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(`Sarvam Bulbul v3 HTTP ${res.status}: ${errBody.slice(0, 200) || res.statusText}`);
    }

    const json = (await res.json()) as {
      audios?: string[];
      audio?: string;
      data?: string;
    };
    const b64 = json.audios?.[0] || json.audio || json.data;
    if (!b64 || typeof b64 !== 'string') {
      throw new Error('Sarvam Bulbul v3 returned no audio bytes.');
    }
    return {
      audioBase64: b64,
      mimeType: 'audio/wav',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Synthesizes spoken reply audio using the configured primary TTS engine ('sarvam' Bulbul v3 first by default)
 * with transparent fallback to Gemini/Verba TTS if enabled. Never fakes audio bytes on failure.
 */
export async function synthesizeVoiceReply(params: {
  text: string;
  language: SpokenLanguage;
  providerOverride?: VoiceTtsProviderChoice;
  sarvamSynthesizer?: (text: string, language: SpokenLanguage) => Promise<{ audioBase64: string; mimeType: string }>;
  verbaSynthesizer?: (text: string, language: SpokenLanguage) => Promise<{ audioBase64: string; mimeType: string }>;
  geminiSynthesizer?: (text: string, language: SpokenLanguage) => Promise<{ audioBase64: string; mimeType: string }>;
}): Promise<VoiceSynthesisResult> {
  const { voiceProfile } = resolveVoiceProfile(params.language);
  const text = params.text.trim();
  if (!text) {
    return {
      audioBase64: null,
      mimeType: null,
      providerUsed: 'none',
      voiceProfile,
      spokenText: '',
      spokenLanguage: params.language,
    };
  }

  const sarvamFn = params.sarvamSynthesizer || callSarvamTts;
  const verbaFn = params.verbaSynthesizer || callVerbaTts;
  const geminiFn = params.geminiSynthesizer || callGeminiTts;

  const choice = params.providerOverride && params.providerOverride !== 'auto'
    ? params.providerOverride
    : ENV.VOICE_TTS_PROVIDER;

  const order: Array<'sarvam' | 'verba' | 'gemini'> = [choice];
  if (ENV.VOICE_TTS_FALLBACK !== 'none' && ENV.VOICE_TTS_FALLBACK !== choice) {
    order.push(ENV.VOICE_TTS_FALLBACK);
  }

  const failures: string[] = [];
  for (const provider of order) {
    try {
      const audio =
        provider === 'sarvam'
          ? await sarvamFn(text, params.language)
          : provider === 'verba'
            ? await verbaFn(text, params.language)
            : await geminiFn(text, params.language);
      return {
        audioBase64: audio.audioBase64,
        mimeType: audio.mimeType,
        providerUsed: provider,
        voiceProfile,
        spokenText: text,
        spokenLanguage: params.language,
        ...(failures.length > 0 ? { ttsWarning: failures.join(' | ') } : {}),
      };
    } catch (err) {
      failures.push(`${provider}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    audioBase64: null,
    mimeType: null,
    providerUsed: 'none',
    voiceProfile,
    spokenText: text,
    spokenLanguage: params.language,
    ttsWarning: failures.join(' | '),
  };
}

