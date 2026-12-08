import { DateTime } from 'luxon';
import { ENV } from '../../config/env.js';
import { EmployeeModel, IEmployee } from '../../models/Employee.js';
import {
  ICampaignDraft,
  RecipientCandidateOption,
  RecipientPendingState,
} from '../../models/CampaignDraft.js';
import { getAppTimezone } from '../../utils/timezone.js';
import { parseSelectionExpression } from '../../utils/selectionParser.js';
import { callWithFallback } from './aiService.js';

export type RecipientUiEffect =
  | { type: 'none' }
  | { type: 'filter_department'; department: string }
  | { type: 'clear_filters' }
  | { type: 'proceed_to_live_monitor'; delayMs: number }
  | {
      type: 'proceed_to_schedule_review';
      scheduledDate: string;
      scheduledTime: string;
      delayMs: number;
    };

export interface RecipientAssistantTurnResult {
  replyText: string;
  selectedEmployeeIds: string[];
  pendingState: RecipientPendingState | null;
  candidateOptions?: RecipientCandidateOption[];
  listMode?: 'disambiguate' | 'department_list';
  candidateAction?: 'select' | 'deselect';
  departmentName?: string;
  uiEffect: RecipientUiEffect;
}

interface PlannedRecipientCommand {
  op:
    | 'select_all'
    | 'clear_all'
    | 'select_department'
    | 'deselect_department'
    | 'select_members'
    | 'deselect_members'
    | 'show_department_list'
    | 'status_summary'
    | 'disambiguate'
    | 'ask_add_more'
    | 'proceed_now'
    | 'request_schedule'
    | 'question';
  department?: string;
  designations?: string[];
  replaceSelection?: boolean;
  excludeNames?: string[];
  names?: string[];
  identifiers?: string[];
  ordinals?: number[];
  requestedLimit?: number;
  rangeExpression?: string;
  query?: string;
  dateIso?: string;
  time24?: string;
  reply?: string;
}

const PLANNER_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: [
        'select_all',
        'clear_all',
        'select_department',
        'deselect_department',
        'select_members',
        'deselect_members',
        'show_department_list',
        'status_summary',
        'disambiguate',
        'ask_add_more',
        'proceed_now',
        'request_schedule',
        'question',
      ],
    },
    department: { type: 'string' },
    designations: { type: 'array', items: { type: 'string' } },
    replaceSelection: { type: 'boolean' },
    excludeNames: { type: 'array', items: { type: 'string' } },
    names: { type: 'array', items: { type: 'string' } },
    identifiers: { type: 'array', items: { type: 'string' } },
    ordinals: { type: 'array', items: { type: 'integer' } },
    requestedLimit: { type: 'integer' },
    rangeExpression: { type: 'string' },
    query: { type: 'string' },
    dateIso: { type: 'string' },
    time24: { type: 'string' },
    reply: { type: 'string' },
  },
  required: ['op'],
};

const RECIPIENT_PLANNER_PROMPT = `You parse a hospital administrator's recipient-selection instruction into a structured JSON action.

Context passed in JSON:
- administratorMessage: user's request
- knownDepartments: exact list of department names in the hospital directory
- knownDesignations: exact list of designations/roles in the hospital directory
- activeDepartmentFocus: department currently being discussed (if any)
- hasPendingDisambiguation: true if the assistant just asked "which person?"
- awaitingScheduleDateTime: true if the assistant just asked for schedule date & time
- selectedCount: how many recipients are currently selected
- currentlySelectedStaff: list of currently selected staff (when <= 50) with employeeId, name, department
- recentChatHistory: last few conversation turns so you know who "him", "her", "them", "avan", "ivan", "aval", "ival", "avar", "that person" refers to

Rules:
1. "select all", "all members", "everyone", "all recipients" -> op: "select_all".
2. "clear", "deselect all", "unselect everyone", "remove all" -> op: "clear_all".
3. "select IT department except Shreya" or "select Operations without Priya and Rajesh" or "deselect Sethu Madhavan and select everyone else in HR department" or "remove Priya from IT and select the rest" -> op: "select_department", department: best match from knownDepartments, excludeNames: ["Sethu Madhavan"] (ALWAYS split multiple names into separate array elements, and NEVER put "select all other", "everyone else", or "the rest" into names or excludeNames!). Set replaceSelection: true ONLY if user says "only <dept>", "replace with <dept>", or "switch to <dept>".
4. "I want to select ENT department but only 3 members" -> op: "select_department", department: "ENT", requestedLimit: 3 (only when specific names/positions are NOT given yet!).
5. "select all Staff Nurses" or "select Staff Nurse in Nursing" -> op: "select_department" (if department given) or op: "select_members" (if no department), with designations: [best match(es) from knownDesignations].
6. "choose the first 3 members and 6th member" / "select 1, 2, 3 and 6" -> op: "select_members", department: activeDepartmentFocus (or mentioned dept), ordinals: [1, 2, 3, 6].
7. "select numbers 1 to 10" / "select 1-35, 46-57" -> op: "select_members", rangeExpression: "1-35,46-57".
8. "select Aarav and Bhavani" / "select Sakthi" / "select Selvam" / "select Rasankam" / "select Oviya Darshini, I don't know her department" -> op: "select_members", names: ["Aarav", "Bhavani"] (ALWAYS split multiple names into separate array elements!). Support first-name-only, last-name-only, or partial names without Mr/Ms/Mrs/Dr. Even if the user just types/says a bare name (like "Sakthi") when NOT answering a disambiguation or question, treat it as op: "select_members". When the user says they don't know the department, OMIT department so all departments are searched — NEVER return "status_summary" when a person name is given to select!
9. "show ENT list" / "show the list" / "list members in IT" -> op: "show_department_list", department: best match or activeDepartmentFocus.
10. "how many selected" / "which departments are selected" / "show summary" -> op: "status_summary" (ONLY when no person is being selected, deselected, or looked up! NEVER use "status_summary" if the user says "I want to select <name> but I don't know which department" — that MUST be "select_members"!).
11. If the user asks WHY the count changed, WHO was removed/excluded/missing, WHAT changed, OR asks to CHECK / CONFIRM / TELL / FIND any staff member's phone number, department, designation, employee ID, or details (e.g., "tell me Shreya's phone number", "confirm Rajesh's department and number", "what is 60473's designation?", "why 37 instead of 39?") -> ALWAYS return op: "question" (NEVER "select_members" or "status_summary" unless they explicitly ask to select/add/remove!).
12. "deselect Nadtha Kumar" / "remove Priya and Rajesh from that list" -> op: "deselect_members", names: ["Priya", "Rajesh"] (ALWAYS split multiple names into separate array elements, stripping filler words like "only", "from that list", "these 2 people"!). Include department only if explicitly named.
13. "I want to select one more department too" / "add another department" -> op: "ask_add_more".
14. If hasPendingDisambiguation is true and the user gives an initial ("S"), phone prefix/digits ("starts from 955"), employee number ("60473"), name, or "first/second", return op: "disambiguate", query: full identifying phrase.
15. "proceed", "go ahead", "okay proceed", "start campaign", "send now", "launch" (when NOT asking to schedule) -> op: "proceed_now".
16. "schedule", "schedule this campaign", or giving date & time when awaitingScheduleDateTime is true -> op: "request_schedule", dateIso ("YYYY-MM-DD" if stated or resolved from todayIst), time24 ("HH:mm" 24-hour if stated).
17. If the user uses pronouns or Tamil/Tanglish references ("him", "her", "them", "that person", "that member", "avan", "ivan", "aval", "ival", "avar", "avanga", "அவன்", "இவன்", "அவள்", "இவள்", "அவர்", "அவரை", "அவங்களை"), ALWAYS resolve them from recentChatHistory to the exact person(s) just discussed (use their full name or Employee ID in names / excludeNames — NEVER output "him", "her", or "them" literally!).
18. When the user speaks a slightly misspelled, spaced, or repeated name (e.g. "Manivel Rasakkan Rasakkanam" vs "Mr Manivel Rasankam", or "Sethu Madhavan" vs "Mr Sethumathavan K P"), match it to the closest person in currentlySelectedStaff or recentChatHistory and output their exact employeeId or name.
19. Never invent employee IDs or counts; only extract the intent and identifiers. Output valid JSON only.`;

const TAMIL_RECIPIENT_TRANSLATE_PROMPT = `Translate the hospital administrator's Tamil or Tanglish recipient-selection command into clear, concise imperative English.
Preserve ALL exact names (including single first names or last names without Mr/Ms/Mrs/Dr), initials, employee IDs, phone digits, department names ("IT", "ENT", "ICU", "Nursing", "Operations"), designations, numbers ("first 3", "6th"), dates, and times.
CRITICAL TAMIL NAME CONTEXT RULE: Tamil words like சக்தி (Sakthi), செல்வம் (Selvam), மணி/மணிவேல் (Mani/Manivel), அன்பு (Anbu), அருள் (Arul), பிரியா (Priya), சத்யா (Sathya), தேவி (Devi), நித்யா (Nithya), மலர் (Malar), கவிதா (Kavitha), ஓவியா (Oviya), வெற்றி (Vetri), முருகன் (Murugan), சிவா (Siva), சுபா (Subha), கண்ணன் (Kannan) are PERSON NAMES in recipient commands — ALWAYS transliterate them as person names ("Sakthi", "Selvam", "Anbu", "Malar", "Oviya") and strip case suffixes ("சக்தியை" -> "Sakthi"), NEVER translate them literally as "power", "wealth", "love", "flower", or "painting"!
For multi-person commands like "அந்த list-ல Priya and Rajesh இவங்க 2 பேரை மட்டும் remove பண்ணுங்க", translate cleanly as "Remove Priya and Rajesh from that list" (keep "and" between names).
For compound exclusion commands like "Sethu Madhavan-ஐ மட்டும் deselect பண்ணிட்டு, மீதி HR department-ல இருக்க எல்லாரையும் select பண்ணு", translate cleanly as "Select HR department except Sethu Madhavan".
If the user wants to select someone but says they don't know their department (e.g. "Oviya Darshini-ன்றவங்கள select பண்ணோம். But அவங்க எந்த department-ன்னு தெரியல"), translate cleanly as "Select Oviya Darshini across all departments".
Output JSON only: {"englishCommand": string}.`;

const TAMIL_RECIPIENT_REPLY_PROMPT = `Convert the MAPIMS recipient-selection assistant reply into natural, polite, human-like Tamil + English mixed speech for Sarvam Chaitra TTS.
STRICT RULES:
1. ALWAYS write ALL Tamil words in **Tamil script (தமிழ் எழுத்துக்கள்)** using natural, friendly, modern spoken Tamil slang (e.g. "சூப்பர்", "சரிங்க", "சேர்த்துட்டேன்", "பண்ணிடலாம்", "கொஞ்சம் சொல்லுங்க") mixed naturally with English UI/hospital words ("select", "deselect", "remove", "department", "members", "list", "proceed", "schedule", "Live Monitor", employee names, and department names).
   - STRICTLY NO TANGLISH (romanized Tamil): NEVER write Tamil words in English letters like "pannirukkom", "pannalama", "irukanga", "sollunga", "ungalukku", "namba", "keela", "paarkalam", "perum", "avan", "ivanga".
   - Good: "சரிங்க, Sakthi பெயர்ல 11 members Nephrology, Cardiology, Information Technology மாதிரி departments-ல இருக்காங்க. எந்த department-ன்னு சொல்லுங்க, இல்லனா கீழ tap பண்ணுங்க!"
   - Bad (NEVER do this): "Sakthi-nu search pannapo 11 members irukanga. Enga department sollunga."
2. Preserve ALL exact numbers, counts (like "39 → 37" or "5 + 7 = 12"), full phone numbers (like "+919842323330"), employee names, employee IDs, designations, reasons, and department names accurately — NEVER mask or alter phone numbers.
3. Translate ONLY what is stated in the input reply — NEVER invent extra advice or contradict the input.
4. Keep it simple, warm, and easy for a non-technical user to understand (under 360 characters). Output JSON only: {"spokenText": string}.`;

const RECIPIENT_QUESTION_PROMPT = `You are the MAPIMS APH Connect Recipient Assistant helping a hospital administrator.
Answer the administrator's question directly, warmly, and clearly like a helpful human colleague.

Context provided in JSON:
- question: what the administrator just asked
- recentChatHistory: chronological turns showing what was selected, deselected, or changed earlier
- currentSelectedTotal: exact count currently selected
- currentBreakdown: exact selected count per department
- unselectedEligibleInSelectedDepts: eligible staff in the selected/focused department(s) who are currently NOT selected (e.g. because they were deselected or excluded)
- ineligibleInSelectedDepts: staff in the selected/focused department(s) who are excluded automatically (e.g. Opted-Out, inactive, or invalid WhatsApp number)
- directoryMatches: matching employees found across the entire hospital directory for any name, employee ID, phone number, department, or designation mentioned in the question (includes full whatsappNumber, department, designation, staffType, employeeId, selectionNumber, isSelected, eligibilityStatus)

Rules:
1. If the administrator asks for a staff member's phone number, department, designation, employee ID, or wants to confirm/find someone, use directoryMatches to give their EXACT name, employeeId, department, designation, whatsappNumber (full number), and whether they are currently selected/eligible. If multiple people match, list each match clearly so they can confirm the right person.
2. If the administrator asks WHY the current count is what it is or what changed, explain step-by-step using recentChatHistory, currentBreakdown, unselectedEligibleInSelectedDepts, and ineligibleInSelectedDepts, naming exact employee IDs.
3. NEVER invent names, phone numbers, employee IDs, or counts that are not in the JSON context.
4. Do NOT give a generic "You have X selected, click Proceed" canned response — actually answer their question like a human! At the end, you may briefly offer to select/deselect or look up someone else if they want.
5. Keep the answer concise, natural, and easy to follow (3-5 sentences max). Output JSON only: {"answer": string}.`;

export function splitMemberQueries(rawInputs: string[]): string[] {
  const out: string[] = [];
  for (const raw of rawInputs) {
    if (!raw || !raw.trim()) continue;
    const cleaned = raw
      .replace(/\b(?:from|in|of|on)\s+(?:the\s+|that\s+|this\s+|selected\s+|current\s+)?(?:[a-z0-9\s&/-]{1,35}\s+)?(?:list|selection|directory|group|department|dept)\b.*$/i, '')
      .replace(/\b(?:these|those)?\s*\d+\s+(?:members?|people|persons?|staff|employees?)\b/gi, '')
      .replace(/^(?:only|just|these|those|the|both(?:\s+of\s+them)?)\s+/i, '')
      .replace(/\b(?:members?|people|persons?|staff|employees?|only|just|please|kindly)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    const parts = cleaned
      .split(/\s*(?:,|;|&|\band\b|\bமற்றும்\b)\s*/iu)
      .map((p) => p.replace(/^[\s-]+|[\s.-]+$/g, '').trim())
      .filter(Boolean);
    for (const part of parts) {
      if (!out.includes(part)) out.push(part);
    }
  }
  return out;
}

function phoneticCompact(value: string): string {
  return normalizeText(value)
    .replace(/\b(?:mr|mrs|ms|dr|prof|miss|sir|madam)\b/g, ' ')
    .replace(/\b[a-z]\b/g, ' ')
    .replace(/\s+/g, '')
    .replace(/(?:th|dh)/g, 't')
    .replace(/bh/g, 'b')
    .replace(/ph/g, 'f')
    .replace(/gh/g, 'g')
    .replace(/kh/g, 'k')
    .replace(/sh/g, 's')
    .replace(/aa/g, 'a')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/([a-z])\1+/g, '$1');
}

function stripTitlesAndInitials(value: string): string {
  return normalizeText(value)
    .replace(/\b(?:mr|mrs|ms|dr|prof|miss|sir|madam)\b/g, ' ')
    .replace(/\b[a-z]\b/g, ' ')
    .replace(/\s+/g, '');
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

function getPhoneVariants(emp: Pick<IEmployee, 'normalizedPhone' | 'whatsappNumber'>): {
  fullDigits: string;
  localDigits: string;
} {
  const fullDigits = String(emp.normalizedPhone || emp.whatsappNumber || '').replace(/[^0-9]/g, '');
  let localDigits = fullDigits;
  if (fullDigits.length > 10 && fullDigits.startsWith('91')) {
    localDigits = fullDigits.slice(2);
  } else if (fullDigits.length > 10 && fullDigits.startsWith('0')) {
    localDigits = fullDigits.replace(/^0+/, '');
  }
  return { fullDigits, localDigits };
}

export function resolveDepartmentName(input: string | undefined, knownDepartments: string[]): string | undefined {
  if (!input || !input.trim()) return undefined;
  const cleaned = normalizeText(input)
    .replace(/\b(?:department|dept|team|ward|staff|members?|employees?|people|of|the|in|from)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;

  // 1. Exact case-insensitive match
  const exact = knownDepartments.find((d) => normalizeText(d) === cleaned);
  if (exact) return exact;

  // 2. Acronym match (e.g. "gm" -> "General Medicine", "cl" -> "Central Laboratory")
  const acronymMatch = knownDepartments.find((d) => {
    const words = normalizeText(d).split(' ').filter(Boolean);
    const acronym = words.map((w) => w[0]).join('');
    return words.length > 1 && acronym === cleaned.replace(/\s+/g, '');
  });
  if (acronymMatch) return acronymMatch;

  // 3. Space-stripped match (e.g., "housekeeping" -> "House Keeping")
  const compact = cleaned.replace(/\s+/g, '');
  const compactMatch = knownDepartments.find((d) => normalizeText(d).replace(/\s+/g, '') === compact);
  if (compactMatch) return compactMatch;

  // 4. Token / substring match (avoid tiny 1-char matches)
  if (cleaned.length >= 2) {
    const subMatch = knownDepartments.find((d) => {
      const nd = normalizeText(d);
      return nd.includes(cleaned) || cleaned.includes(nd);
    });
    if (subMatch) return subMatch;
  }

  return undefined;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  first: 1,
  two: 2,
  second: 2,
  three: 3,
  third: 3,
  four: 4,
  fourth: 4,
  five: 5,
  fifth: 5,
  six: 6,
  sixth: 6,
  seven: 7,
  seventh: 7,
  eight: 8,
  eighth: 8,
  nine: 9,
  ninth: 9,
  ten: 10,
  tenth: 10,
};

export function parseOrdinalSelection(input: string, totalInDept: number): number[] {
  const s = input.toLowerCase();
  const result: number[] = [];
  const pushPos = (n: number) => {
    if (Number.isInteger(n) && n >= 1 && (totalInDept === 0 || n <= totalInDept) && !result.includes(n)) {
      result.push(n);
    }
  };

  // "first N"
  for (const m of s.matchAll(/\bfirst\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi)) {
    const count = WORD_NUMBERS[m[1]] || Number(m[1]);
    if (Number.isFinite(count) && count > 0) {
      for (let i = 1; i <= count; i += 1) pushPos(i);
    }
  }

  // "last N"
  if (totalInDept > 0) {
    for (const m of s.matchAll(/\blast\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi)) {
      const count = WORD_NUMBERS[m[1]] || Number(m[1]);
      if (Number.isFinite(count) && count > 0) {
        const start = Math.max(1, totalInDept - count + 1);
        for (let i = start; i <= totalInDept; i += 1) pushPos(i);
      }
    }
  }

  // Ranges like "1-3" or "2 to 5"
  for (const m of s.matchAll(/\b(\d+)\s*(?:-|to)\s*(\d+)\b/gi)) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start >= 1 && end >= start && end - start <= 50) {
      for (let i = start; i <= end; i += 1) pushPos(i);
    }
  }

  // Explicit ordinals like "6th", "2nd", "sixth"
  for (const m of s.matchAll(/\b(\d+)(?:st|nd|rd|th)\b/gi)) {
    pushPos(Number(m[1]));
  }
  for (const [word, num] of Object.entries(WORD_NUMBERS)) {
    if (
      ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'].includes(word) &&
      new RegExp(`\\b${word}\\b`, 'i').test(s) &&
      !/\bfirst\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(s)
    ) {
      pushPos(num);
    } else if (
      ['sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'second', 'third', 'fourth', 'fifth'].includes(word) &&
      new RegExp(`\\b${word}\\b`, 'i').test(s)
    ) {
      pushPos(num);
    }
  }

  // Standalone numbers after "and" or commas when phrased like "choose 1, 2, 3 and 6" or "member 6"
  if (/\b(?:member|members|number|no\.?|choose|pick|select)\b/i.test(s)) {
    const cleaned = s
      .replace(/\bfirst\s+\d+\b/gi, '')
      .replace(/\blast\s+\d+\b/gi, '')
      .replace(/\bonly\s+\d+\s+members?\b/gi, '');
    for (const m of cleaned.matchAll(/\b(\d{1,3})\b/g)) {
      pushPos(Number(m[1]));
    }
  }

  return result;
}

export function matchEmployeesByIdentifier<
  T extends Pick<IEmployee, 'employeeId' | 'selectionNumber' | 'name' | 'department' | 'designation' | 'whatsappNumber' | 'normalizedPhone' | 'maskedNumber'>
>(employees: T[], query: string): T[] {
  const raw = query.trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();

  // 1. Ordinal selection among candidates ("first one", "2nd", "second")
  if (employees.length > 1) {
    if (/\b(?:1st|first(?:\s+one)?)\b/i.test(lower)) return [employees[0]];
    if (/\b(?:2nd|second(?:\s+one)?)\b/i.test(lower) && employees[1]) return [employees[1]];
    if (/\b(?:3rd|third(?:\s+one)?)\b/i.test(lower) && employees[2]) return [employees[2]];
  }

  // 2. Phone prefix / ending / digits match
  const phonePrefixMatch = lower.match(/(?:starts?\s*(?:with|from)|starting\s*(?:with|from)|prefix)\s*[:#-]?\s*(\d{2,12})/i);
  if (phonePrefixMatch) {
    const prefix = phonePrefixMatch[1];
    const hits = employees.filter((e) => {
      const { fullDigits, localDigits } = getPhoneVariants(e);
      return localDigits.startsWith(prefix) || fullDigits.startsWith(prefix);
    });
    if (hits.length > 0) return hits;
  }

  const phoneEndingMatch = lower.match(/(?:ends?\s*(?:with|in)|ending\s*(?:with|in)|last\s*\d*\s*digits?)\s*[:#-]?\s*(\d{2,10})/i);
  if (phoneEndingMatch) {
    const suffix = phoneEndingMatch[1];
    const hits = employees.filter((e) => {
      const { fullDigits, localDigits } = getPhoneVariants(e);
      return localDigits.endsWith(suffix) || fullDigits.endsWith(suffix);
    });
    if (hits.length > 0) return hits;
  }

  // 3. Employee ID / numeric ID / phone digits fallback
  const idTokens = raw.match(/\b(?:[A-Z]{2,6}\d{2,}|\d{3,})\b/gi) || [];
  if (idTokens.length > 0) {
    const idHits = employees.filter((e) => {
      const empIdLower = e.employeeId.toLowerCase();
      const { fullDigits, localDigits } = getPhoneVariants(e);
      return idTokens.some((tok) => {
        const tl = tok.toLowerCase();
        if (empIdLower === tl || empIdLower.endsWith(tl) || empIdLower.includes(tl)) return true;
        if (/^\d{3,}$/.test(tl)) {
          return localDigits.startsWith(tl) || localDigits.includes(tl) || fullDigits.includes(tl);
        }
        return false;
      });
    });
    if (idHits.length > 0) return idHits;
  }

  // 4. Initial match ("she has initial S", "initial S", "Shreya S", or single letter "S")
  const initialMatch =
    lower.match(/\binitial\s*(?:is|=|:)?\s*([a-z])\b/i) ||
    lower.match(/^\s*([a-z])\s*$/i) ||
    lower.match(/\b([a-z])\s+initial\b/i);
  if (initialMatch) {
    const letter = initialMatch[1].toLowerCase();
    const hits = employees.filter((e) => {
      const nameTokens = normalizeText(e.name).split(' ').filter(Boolean);
      return nameTokens.some((t) => t === letter) || (nameTokens.length > 1 && nameTokens[nameTokens.length - 1].startsWith(letter));
    });
    if (hits.length > 0) return hits;
  }

  // 5. Name match (exact substring -> multi-token -> fuzzy Levenshtein)
  const cleanQuery = normalizeText(raw)
    .replace(/\b(?:she|he|her|his|has|have|is|the|a|an|with|name|named|called|member|employee|staff|person|only|deselect|remove|select|pick|choose)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanQuery) return [];

  const exactSub = employees.filter((e) => normalizeText(e.name).includes(cleanQuery));
  if (exactSub.length > 0) return exactSub;

  const rawQTokens = cleanQuery
    .split(' ')
    .filter((t) => Boolean(t) && !/^(?:mr|mrs|ms|dr|prof|miss)$/i.test(t));
  const qTokens = Array.from(new Set(rawQTokens));
  if (qTokens.length === 0) return [];

  // Score each employee by token match / fuzzy Levenshtein / phonetic similarity
  const allScored = employees.map((e) => {
    const eTokens = normalizeText(e.name)
      .split(' ')
      .filter((t) => Boolean(t) && !/^(?:mr|mrs|ms|dr|prof|miss)$/i.test(t));
    let matchedTokens = 0;
    let strongTokenMatches = 0;
    let totalDist = 0;
    for (const qt of qTokens) {
      let bestDist = Infinity;
      const pqt = phoneticCompact(qt);
      for (const et of eTokens) {
        if (et === qt) {
          bestDist = 0;
          break;
        }
        if (qt.length >= 2 && et.startsWith(qt)) {
          bestDist = Math.min(bestDist, 0.25);
        } else if (qt.length === 1 && et === qt) {
          bestDist = 0;
        } else if (qt.length >= 4 && et.length >= 4) {
          const d = levenshtein(qt, et);
          const pd = pqt && phoneticCompact(et) ? levenshtein(pqt, phoneticCompact(et)) : d;
          const eff = Math.min(d, pd + 0.25);
          const maxAllowed = qt.length >= 6 ? 2.25 : 1.25;
          if (eff <= maxAllowed) {
            bestDist = Math.min(bestDist, eff);
          }
        }
      }
      if (bestDist < Infinity) {
        matchedTokens += 1;
        totalDist += bestDist;
        if (qt.length >= 4 && bestDist <= 1.25) {
          strongTokenMatches += 1;
        }
      }
    }
    return { emp: e, matchedTokens, strongTokenMatches, totalDist };
  });

  const fullMatches = allScored.filter((item) => item.matchedTokens === qTokens.length);
  if (fullMatches.length > 0) {
    const minDist = Math.min(...fullMatches.map((s) => s.totalDist));
    return fullMatches.filter((s) => s.totalDist <= minDist + 0.5).map((s) => s.emp);
  }

  // Partial nearest-match fallback when STT repeats or slightly mishears a surname
  // (e.g. "Manivel Rasakkan Rasakkanam" -> "Mr Manivel Rasankam")
  if (qTokens.length >= 2) {
    const partialMatches = allScored.filter((item) => item.strongTokenMatches >= 1);
    if (partialMatches.length > 0) {
      const maxMatched = Math.max(...partialMatches.map((s) => s.matchedTokens));
      const topTier = partialMatches.filter((s) => s.matchedTokens === maxMatched);
      const minDist = Math.min(...topTier.map((s) => s.totalDist));
      return topTier.filter((s) => s.totalDist <= minDist + 0.5).map((s) => s.emp);
    }
  }

  // 6. Joined / spaced & phonetic nearest-match fallback (e.g. "Sethu Madhavan" -> "Mr Sethumathavan K P")
  const compactQ = stripTitlesAndInitials(cleanQuery);
  const phoneticQ = phoneticCompact(cleanQuery);
  if (compactQ.length >= 4) {
    const compactScored = employees
      .map((e) => {
        const compactE = stripTitlesAndInitials(e.name);
        const phoneticEFull = phoneticCompact(e.name);
        if (!compactE) return { emp: e, dist: Infinity };

        if (compactE.includes(compactQ) || compactQ.includes(compactE) || phoneticEFull.includes(phoneticQ)) {
          return { emp: e, dist: 0.25 };
        }
        const d1 = levenshtein(compactQ, compactE);
        const d2 = levenshtein(phoneticQ, phoneticEFull);
        const best = Math.min(d1, d2);
        const maxAllowed = Math.max(2, Math.floor(Math.max(compactQ.length, compactE.length) * 0.28));
        return { emp: e, dist: best <= maxAllowed ? best : Infinity };
      })
      .filter((item) => item.dist < Infinity);

    if (compactScored.length > 0) {
      const minDist = Math.min(...compactScored.map((s) => s.dist));
      return compactScored.filter((s) => s.dist <= minDist + 0.5).map((s) => s.emp);
    }
  }

  return [];
}

export function resolveScheduleDateTimeText(
  input: string,
  now: Date = new Date()
): { valid: boolean; date?: string; time?: string; displayIst?: string; missing?: 'date' | 'time' | 'both'; error?: string } {
  const tz = getAppTimezone();
  const nowIst = DateTime.fromJSDate(now, { zone: tz });
  const lower = input.toLowerCase();

  let targetDay: DateTime | null = null;
  if (/\btoday\b|\binnaiku\b|\binniku\b/i.test(lower)) {
    targetDay = nowIst.startOf('day');
  } else if (/\bday\s+after\s+tomorrow\b/i.test(lower)) {
    targetDay = nowIst.startOf('day').plus({ days: 2 });
  } else if (/\btomorrow\b|\bnaalaiku\b|\bnaalai\b/i.test(lower)) {
    targetDay = nowIst.startOf('day').plus({ days: 1 });
  } else {
    const isoMatch = lower.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
    if (isoMatch) {
      const dt = DateTime.fromObject(
        { year: Number(isoMatch[1]), month: Number(isoMatch[2]), day: Number(isoMatch[3]) },
        { zone: tz }
      );
      if (dt.isValid) targetDay = dt;
    }
    if (!targetDay) {
      const dmyMatch = lower.match(/\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+(20\d{2}))?\b/i);
      if (dmyMatch) {
        const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
        const monthIdx = months.indexOf(dmyMatch[2].slice(0, 3).toLowerCase()) + 1;
        const year = dmyMatch[3] ? Number(dmyMatch[3]) : nowIst.year;
        const dt = DateTime.fromObject({ year, month: monthIdx, day: Number(dmyMatch[1]) }, { zone: tz });
        if (dt.isValid) targetDay = dt;
      }
    }
    if (!targetDay) {
      const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
      for (const wd of weekdays) {
        if (new RegExp(`\\b${wd}\\b`, 'i').test(lower)) {
          for (let offset = 1; offset <= 7; offset += 1) {
            const candidate = nowIst.startOf('day').plus({ days: offset });
            if (candidate.toFormat('cccc').toLowerCase() === wd) {
              targetDay = candidate;
              break;
            }
          }
          break;
        }
      }
    }
  }

  let hour24: number | null = null;
  let minute = 0;
  const timeMatch = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/i);
  if (timeMatch && (timeMatch[2] !== undefined || timeMatch[3] !== undefined || /\b(?:at|time|mani|maniku)\s+\d{1,2}\b/i.test(lower))) {
    let h = Number(timeMatch[1]);
    const m = timeMatch[2] ? Number(timeMatch[2]) : 0;
    const meridiem = (timeMatch[3] || '').replace(/\./g, '').toLowerCase();
    if (meridiem === 'pm' && h < 12) h += 12;
    if (meridiem === 'am' && h === 12) h = 0;
    if (!meridiem && /\b(?:evening|night|afternoon)\b/i.test(lower) && h >= 1 && h <= 11) {
      h += 12;
    }
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      hour24 = h;
      minute = m;
    }
  }

  if (!targetDay && hour24 === null) return { valid: false, missing: 'both' };
  if (!targetDay) return { valid: false, missing: 'date' };
  if (hour24 === null) return { valid: false, missing: 'time' };

  const combined = targetDay.set({ hour: hour24, minute, second: 0, millisecond: 0 });
  if (combined <= nowIst) {
    return {
      valid: false,
      error: `Scheduled time (${combined.toFormat('dd LLL yyyy, hh:mm a')} IST) must be in the future.`,
    };
  }

  return {
    valid: true,
    date: combined.toFormat('yyyy-MM-dd'),
    time: combined.toFormat('HH:mm'),
    displayIst: combined.toFormat('dd LLL yyyy, hh:mm a'),
  };
}

function tryDeterministicRecipientPlan(
  userMessage: string,
  knownDepartments: string[],
  pendingState: RecipientPendingState | null
): PlannedRecipientCommand | null {
  const s = userMessage.trim();
  const lower = s.toLowerCase();

  // 0. If awaiting schedule date/time
  if (pendingState?.awaitingScheduleDateTime) {
    if (/\b(?:cancel|never\s*mind|stop|back)\b/i.test(lower)) {
      return { op: 'question', reply: 'Okay, cancelled scheduling. Let me know if you want to adjust recipients or proceed.' };
    }
    const parsedDt = resolveScheduleDateTimeText(s);
    if (parsedDt.valid && parsedDt.date && parsedDt.time) {
      return { op: 'request_schedule', dateIso: parsedDt.date, time24: parsedDt.time };
    }
    return { op: 'request_schedule' };
  }

  // 1. If awaiting disambiguation (initial, phone prefix, employee ID, ordinal, name)
  if (pendingState?.disambiguation) {
    if (/\b(?:cancel|skip|never\s*mind|none)\b/i.test(lower)) {
      return { op: 'question', reply: 'Okay, skipped that change. Let me know what else you want to adjust.' };
    }
    if (!/\b(?:proceed|schedule|select\s+all|clear)\b/i.test(lower)) {
      return { op: 'disambiguate', query: s };
    }
  }

  // 2. Schedule / Proceed commands
  if (/\bschedule\b/i.test(lower)) {
    const parsedDt = resolveScheduleDateTimeText(s);
    return {
      op: 'request_schedule',
      ...(parsedDt.valid ? { dateIso: parsedDt.date, time24: parsedDt.time } : {}),
    };
  }

  if (
    /^(?:ok|okay|yes|yep|yeah|sure|please|now)?[,\s]*(?:go\s*ahead|proceed|start|launch|send\s*now|confirm)(?:\s+(?:with\s+)?(?:the\s+)?campaign)?[.!?\s]*$/i.test(
      lower
    ) ||
    (pendingState?.awaitingProceedConfirm && /^(?:ok|okay|yes|yep|yeah|sure|go\s*ahead|do\s*it)[.!?\s]*$/i.test(lower))
  ) {
    return { op: 'proceed_now' };
  }

  // 3. Select all / clear all
  if (
    /\b(?:select|choose|pick|add|include)\s+(?:all|every)\s*(?:members?|recipients?|employees?|staff|people|everyone)?\b/i.test(lower) ||
    /^(?:all\s+(?:members?|recipients?|employees?|staff)|everyone)[.!?\s]*$/i.test(lower)
  ) {
    if (!knownDepartments.some((d) => lower.includes(normalizeText(d))) && !/\bexcept\b|\bwithout\b|\bdepartment\b/i.test(lower)) {
      return { op: 'select_all' };
    }
  }
  if (/^(?:clear|unselect\s+all|deselect\s+all|remove\s+all|reset)(?:\s+selection)?[.!?\s]*$/i.test(lower)) {
    return { op: 'clear_all' };
  }

  // 4. Ask to select one more department
  if (/\b(?:one\s+more|another)\s+department\b/i.test(lower) && !knownDepartments.some((d) => new RegExp(`\\b${normalizeText(d)}\\b`, 'i').test(normalizeText(lower)))) {
    return { op: 'ask_add_more' };
  }

  // 4b. Selection status / summary query
  if (
    /\b(?:how\s+many|who\s+(?:is|are)|which\s+departments?|show\s+(?:me\s+)?(?:the\s+)?summary|selected\s+count|selection\s+status)\b/i.test(
      lower
    )
  ) {
    return { op: 'status_summary' };
  }

  // 5. Show department list
  const detectedDept = findMentionedDepartment(lower, knownDepartments);
  if (/\b(?:show|display|view|see|open)\b.*\b(?:list|members?|employees?|staff)\b/i.test(lower)) {
    const targetDept = detectedDept || pendingState?.departmentFocus?.department;
    if (targetDept) {
      return { op: 'show_department_list', department: targetDept };
    }
  }

  // 6. Select department with optional except/without ("select the IT department all member except Shreya")
  if (detectedDept && /\b(?:except|without|exclude|excluding|leaving|not)\b/i.test(lower)) {
    const exceptMatch = s.match(/\b(?:except|without|exclude|excluding|leaving\s+out|not)\s+(?:the\s+)?(.+)$/i);
    const excludeNames = exceptMatch ? splitMemberQueries([exceptMatch[1]]) : [];
    return {
      op: 'select_department',
      department: detectedDept,
      replaceSelection: /\b(?:only|replace\s+with|switch\s+to)\b/i.test(lower),
      excludeNames,
    };
  }

  // 7. Partial department limit ("I want to select the ENT department but only 3 members")
  if (detectedDept && /\bonly\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:members?|people|staff|employees?)\b/i.test(lower)) {
    const limMatch = lower.match(/\bonly\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i);
    const lim = limMatch ? WORD_NUMBERS[limMatch[1]] || Number(limMatch[1]) : undefined;
    return {
      op: 'select_department',
      department: detectedDept,
      requestedLimit: lim && Number.isFinite(lim) ? lim : 3,
    };
  }

  // 8. Ordinal member choice ("choose the first 3 members and 6th member")
  const ordinals = parseOrdinalSelection(lower, 0);
  if (
    ordinals.length > 0 &&
    /\b(?:choose|select|pick|add|first|last|\d+(?:st|nd|rd|th))\b/i.test(lower) &&
    !/\b(?:deselect|remove|exclude|unselect)\b/i.test(lower)
  ) {
    return {
      op: 'select_members',
      department: detectedDept || pendingState?.departmentFocus?.department,
      ordinals,
    };
  }

  // 9. Deselect specific member(s) ("deselect nadtha kumar", "remove only Priya and Rajesh from that list")
  // Do NOT hijack compound "deselect X and select everyone else in <dept>" commands
  const hasSelectRestOfDept =
    /\b(?:select|add|pick|choose|include)\b.*\b(?:all|everyone|everybody|rest|other|others|remaining)\b/i.test(lower);
  const deselectMatch = !hasSelectRestOfDept
    ? s.match(/^(?:please\s+|kindly\s+)?(?:i\s+want\s+to\s+|can\s+you\s+)?(?:deselect|unselect|remove|exclude|drop)\s+(.+)$/i)
    : null;
  if (deselectMatch) {
    const rawTarget = deselectMatch[1].trim();
    const cleanedNames = splitMemberQueries([rawTarget]);
    if (
      detectedDept &&
      cleanedNames.length === 1 &&
      normalizeText(cleanedNames[0]) === normalizeText(detectedDept)
    ) {
      return { op: 'deselect_department', department: detectedDept };
    }
    if (cleanedNames.length > 0 && !cleanedNames.every(isPronounReference)) {
      return {
        op: 'deselect_members',
        department: detectedDept,
        names: cleanedNames,
      };
    }
  }

  // 10. Plain department selection ("select IT department", "add Nursing department", "only ICU")
  if (detectedDept && /\b(?:select|add|choose|pick|include|all|only|replace|switch)\b/i.test(lower) && !/\b(?:deselect|remove|unselect)\b/i.test(lower)) {
    return {
      op: 'select_department',
      department: detectedDept,
      replaceSelection: /\b(?:replace\s+with|switch\s+to|only\s+[a-z0-9\s]+department)\b/i.test(lower),
    };
  }

  // 11. Select specific member(s) when user says they don't know the department
  // (e.g. "Okay, I want to select Shakti. But I don't know which department.", "Select Oviya Darshini across all departments")
  if (
    !detectedDept &&
    !/\b(?:deselect|remove|unselect|exclude|drop)\b/i.test(lower) &&
    /\b(?:select|add|pick|choose)\b/i.test(lower) &&
    (/\b(?:don'?t|do\s+not|not)\s+know\b.*\b(?:department|dept)\b/i.test(lower) ||
      /\b(?:across\s+all|any)\s+departments?\b/i.test(lower))
  ) {
    const unknownDeptMatch = s.match(
      /(?:select|add|pick|choose)\s+([a-z][a-z\s.'-]{1,45}?)(?:\s*(?:,|\.|!|\?|but|though|however|across|from\s+any|i\s+don'?t|and\s+i\s+don'?t).*)$/i
    );
    if (unknownDeptMatch) {
      const cleanedNames = splitMemberQueries([unknownDeptMatch[1]]);
      if (cleanedNames.length > 0 && !cleanedNames.every(isPronounReference)) {
        return {
          op: 'select_members',
          names: cleanedNames,
        };
      }
    }
  }

  return null;
}

function findMentionedDepartment(lowerText: string, knownDepartments: string[]): string | undefined {
  const norm = normalizeText(lowerText);
  // Sort longest first so "General Medicine" matches before shorter acronyms
  const sorted = [...knownDepartments].sort((a, b) => b.length - a.length);
  for (const dept of sorted) {
    const nd = normalizeText(dept);
    if (new RegExp(`\\b${nd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm)) {
      return dept;
    }
  }
  // Try department phrase extraction ("IT department", "department of ENT")
  const phraseMatch = lowerText.match(/(?:([a-z0-9\s]{2,25})\s+department|department\s+(?:of\s+)?([a-z0-9\s]{2,25}))/i);
  if (phraseMatch) {
    const candidate = (phraseMatch[1] || phraseMatch[2] || '').trim();
    const resolved = resolveDepartmentName(candidate, knownDepartments);
    if (resolved) return resolved;
  }
  return undefined;
}

function toCandidateOption(emp: IEmployee, positionInDept?: number): RecipientCandidateOption {
  const { localDigits } = getPhoneVariants(emp);
  return {
    employeeId: emp.employeeId,
    selectionNumber: emp.selectionNumber,
    ...(positionInDept !== undefined ? { positionInDept } : {}),
    name: emp.name,
    department: emp.department,
    designation: emp.designation,
    maskedNumber: emp.maskedNumber,
    phoneLast4: localDigits.slice(-4),
  };
}

function formatCandidateListText(candidates: IEmployee[]): string {
  if (candidates.length <= 3) {
    return candidates.map((c) => `${c.name} (${c.department})`).join(', ');
  }
  const uniqueDepts = Array.from(new Set(candidates.map((c) => c.department).filter(Boolean)));
  if (uniqueDepts.length <= 1) {
    const sampleNames = candidates.slice(0, 3).map((c) => c.name).join(', ');
    return `in ${uniqueDepts[0] || 'the directory'} (including ${sampleNames})`;
  }
  const deptSample = uniqueDepts.slice(0, 4).join(', ');
  const moreNote = uniqueDepts.length > 4 ? ', and more' : '';
  return `across departments like ${deptSample}${moreNote}`;
}

async function computeSelectionSummary(selectedIds: string[]): Promise<{
  eligibleIds: string[];
  total: number;
  byDepartment: Array<{ department: string; count: number }>;
}> {
  if (selectedIds.length === 0) {
    return { eligibleIds: [], total: 0, byDepartment: [] };
  }
  const docs = await EmployeeModel.find({
    employeeId: { $in: selectedIds },
    active: true,
    consentStatus: 'Opted-In',
    isValidNumber: true,
  })
    .sort({ selectionNumber: 1 })
    .select('employeeId department')
    .lean();

  const counts = new Map<string, number>();
  for (const d of docs) {
    counts.set(d.department, (counts.get(d.department) || 0) + 1);
  }
  const byDepartment = Array.from(counts.entries()).map(([department, count]) => ({ department, count }));
  return {
    eligibleIds: docs.map((d) => d.employeeId),
    total: docs.length,
    byDepartment,
  };
}

function formatBreakdownText(byDepartment: Array<{ department: string; count: number }>, total: number): string {
  if (byDepartment.length <= 1) return `total ${total} member${total === 1 ? '' : 's'}`;
  const sumExpr = byDepartment.map((d) => d.count).join(' + ');
  const deptDesc = byDepartment.map((d) => `${d.department} (${d.count})`).join(', ');
  return `${deptDesc} — ${sumExpr} = total ${total} members`;
}

export async function translateTamilToEnglishRecipientCommand(text: string): Promise<string> {
  if (ENV.DEMO_MODE || (!ENV.GEMINI_API_KEY && !ENV.GROQ_API_KEY)) {
    return text;
  }
  try {
    const res = await callWithFallback<{ englishCommand?: string }>(
      TAMIL_RECIPIENT_TRANSLATE_PROMPT,
      text,
      {
        type: 'object',
        properties: { englishCommand: { type: 'string' } },
        required: ['englishCommand'],
      }
    );
    return res.data.englishCommand?.trim() || text;
  } catch {
    return text;
  }
}

export async function formatRecipientReplyForLanguage(
  englishReply: string,
  language: 'en' | 'ta'
): Promise<string> {
  if (language !== 'ta') return englishReply;
  if (ENV.DEMO_MODE || (!ENV.GEMINI_API_KEY && !ENV.GROQ_API_KEY)) {
    return englishReply;
  }
  try {
    const res = await callWithFallback<{ spokenText?: string }>(
      TAMIL_RECIPIENT_REPLY_PROMPT,
      englishReply,
      {
        type: 'object',
        properties: { spokenText: { type: 'string' } },
        required: ['spokenText'],
      }
    );
    return res.data.spokenText?.trim() || englishReply;
  } catch {
    return englishReply;
  }
}

const LOOKUP_STOP_WORDS = new Set([
  'tell', 'give', 'show', 'find', 'check', 'confirm', 'verify', 'know', 'want', 'need', 'please',
  'what', 'which', 'who', 'whose', 'where', 'why', 'how', 'when', 'is', 'are', 'was', 'were',
  'the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'from', 'with', 'about', 'and', 'or',
  'her', 'his', 'their', 'she', 'he', 'they', 'them', 'me', 'my', 'you', 'your', 'only', 'just',
  'phone', 'number', 'mobile', 'contact', 'whatsapp', 'dept', 'department', 'designation', 'role',
  'post', 'details', 'detail', 'info', 'information', 'employee', 'staff', 'member', 'members',
  'person', 'people', 'someone', 'anyone', 'selected', 'deselected', 'removed', 'count', 'total',
  'starting', 'now', 'changed', 'change', 'happened', 'other', 'another', 'one', 'two',
]);

async function lookupDirectoryMatchesForQuestion(
  questionText: string,
  englishText: string,
  selectedSet: Set<string>
) {
  const combined = `${questionText} ${englishText}`.trim();
  const numericTokens = Array.from(new Set(combined.match(/\b\d{3,12}\b/g) || []));
  const wordTokens = Array.from(
    new Set(
      combined
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !LOOKUP_STOP_WORDS.has(w) && !/^\d+$/.test(w))
    )
  ).slice(0, 8);

  const orClauses: Array<Record<string, unknown>> = [];
  for (const num of numericTokens) {
    const escaped = num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    orClauses.push({ employeeId: { $regex: escaped, $options: 'i' } });
    orClauses.push({ whatsappNumber: { $regex: escaped } });
    orClauses.push({ normalizedPhone: { $regex: escaped } });
    const asNum = Number(num);
    if (Number.isInteger(asNum) && asNum > 0 && asNum < 100000) {
      orClauses.push({ selectionNumber: asNum });
    }
  }
  for (const tok of wordTokens) {
    const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    orClauses.push({ name: { $regex: escaped, $options: 'i' } });
    orClauses.push({ department: { $regex: escaped, $options: 'i' } });
    orClauses.push({ designation: { $regex: escaped, $options: 'i' } });
    orClauses.push({ employeeId: { $regex: escaped, $options: 'i' } });
  }

  if (orClauses.length === 0) return [];

  const docs = await EmployeeModel.find({ $or: orClauses })
    .sort({ selectionNumber: 1 })
    .limit(30)
    .select('selectionNumber employeeId name department designation staffType whatsappNumber active consentStatus isValidNumber')
    .lean();

  // Rank exact name/ID matches higher than generic department/designation hits
  const scored = docs.map((d) => {
    const haystackNameId = `${d.name} ${d.employeeId}`.toLowerCase();
    let score = 0;
    for (const num of numericTokens) {
      if (d.employeeId.toLowerCase().includes(num.toLowerCase()) || d.whatsappNumber.includes(num)) {
        score += 5;
      }
    }
    for (const tok of wordTokens) {
      if (haystackNameId.includes(tok)) score += 3;
      else score += 1;
    }
    return { d, score };
  });
  scored.sort((a, b) => b.score - a.score);

  return scored.slice(0, 15).map(({ d }) => {
    const eligible = d.active && d.consentStatus === 'Opted-In' && d.isValidNumber;
    const eligibilityStatus = !d.active
      ? 'Inactive'
      : d.consentStatus !== 'Opted-In'
        ? `Consent: ${d.consentStatus}`
        : !d.isValidNumber
          ? 'Invalid WhatsApp number'
          : 'Eligible';
    return {
      selectionNumber: d.selectionNumber,
      employeeId: d.employeeId,
      name: d.name,
      department: d.department,
      designation: d.designation,
      staffType: d.staffType,
      whatsappNumber: d.whatsappNumber,
      isSelected: selectedSet.has(d.employeeId),
      eligible,
      eligibilityStatus,
    };
  });
}

async function answerRecipientQuestion(params: {
  question: string;
  englishQuestion?: string;
  currentSelected: string[];
  departmentFocus?: string;
  chatMessages: Array<{ role: string; content: string; createdAt?: string }>;
  fallbackReply?: string;
}): Promise<string> {
  const summary = await computeSelectionSummary(params.currentSelected);
  const activeDepts = Array.from(
    new Set([
      ...summary.byDepartment.map((d) => d.department),
      ...(params.departmentFocus ? [params.departmentFocus] : []),
    ])
  );

  const selectedSet = new Set(summary.eligibleIds);
  const [deptStaff, directoryMatches] = await Promise.all([
    activeDepts.length
      ? EmployeeModel.find({ department: { $in: activeDepts } })
          .sort({ selectionNumber: 1 })
          .select('employeeId name department designation active consentStatus isValidNumber')
          .lean()
      : Promise.resolve([]),
    lookupDirectoryMatchesForQuestion(
      params.question,
      params.englishQuestion || params.question,
      selectedSet
    ),
  ]);

  const unselectedEligibleInSelectedDepts = deptStaff
    .filter(
      (e) =>
        e.active &&
        e.consentStatus === 'Opted-In' &&
        e.isValidNumber &&
        !selectedSet.has(e.employeeId)
    )
    .slice(0, 25)
    .map((e) => ({
      employeeId: e.employeeId,
      name: e.name,
      department: e.department,
      designation: e.designation,
    }));

  const ineligibleInSelectedDepts = deptStaff
    .filter((e) => !e.active || e.consentStatus !== 'Opted-In' || !e.isValidNumber)
    .slice(0, 25)
    .map((e) => ({
      employeeId: e.employeeId,
      name: e.name,
      department: e.department,
      reason: !e.active
        ? 'Inactive'
        : e.consentStatus !== 'Opted-In'
          ? `Consent: ${e.consentStatus}`
          : 'Invalid WhatsApp number',
    }));

  const recentChatHistory = params.chatMessages.slice(-14).map((m) => ({
    role: m.role,
    text: m.content,
  }));

  if (!ENV.DEMO_MODE && (ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY)) {
    try {
      const res = await callWithFallback<{ answer?: string }>(
        RECIPIENT_QUESTION_PROMPT,
        JSON.stringify({
          question: params.question,
          recentChatHistory,
          currentSelectedTotal: summary.total,
          currentBreakdown: summary.byDepartment,
          unselectedEligibleInSelectedDepts,
          ineligibleInSelectedDepts,
          directoryMatches,
        }),
        {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        }
      );
      if (res.data.answer?.trim()) {
        return res.data.answer.trim();
      }
    } catch {
      // Fall through to deterministic grounded explanation
    }
  }

  const parts: string[] = [];
  if (directoryMatches.length > 0) {
    const formatted = directoryMatches
      .slice(0, 5)
      .map(
        (m) =>
          `${m.name} (${m.employeeId}, ${m.department} — ${m.designation}, Phone: ${m.whatsappNumber}, ${m.isSelected ? 'Currently Selected' : 'Not Selected'})`
      )
      .join('; ');
    parts.push(`Matching staff details: ${formatted}.`);
  }
  parts.push(
    summary.total > 0
      ? `Right now ${summary.total} eligible recipient${summary.total === 1 ? ' is' : 's are'} selected (${formatBreakdownText(summary.byDepartment, summary.total)}).`
      : 'No recipients are currently selected.'
  );
  if (unselectedEligibleInSelectedDepts.length > 0) {
    const names = unselectedEligibleInSelectedDepts
      .slice(0, 6)
      .map((e) => `${e.name} (${e.employeeId})`)
      .join(', ');
    parts.push(
      `In the selected department(s), ${unselectedEligibleInSelectedDepts.length} eligible member(s) are currently unselected: ${names}.`
    );
  }
  if (ineligibleInSelectedDepts.length > 0) {
    const names = ineligibleInSelectedDepts
      .slice(0, 5)
      .map((e) => `${e.name} (${e.employeeId} — ${e.reason})`)
      .join(', ');
    parts.push(
      `${ineligibleInSelectedDepts.length} member(s) were automatically excluded as ineligible: ${names}.`
    );
  }
  if (parts.length === 1 && params.fallbackReply) {
    return params.fallbackReply;
  }
  return parts.join(' ');
}

const PRONOUN_REFERENCE_RE =
  /^(?:him|her|them|they|he|she|that\s+person|this\s+person|that\s+member|this\s+member|that\s+staff|this\s+staff|same\s+person|the\s+person|the\s+member|avan|ivan|aval|ival|avar|avarai|avanai|avalai|avanga|avangala|அவன்|இவன்|அவள்|இவள்|அவர்|அவரை|அவங்களை|அவனை|அவளை)$/iu;

function isPronounReference(value: string): boolean {
  return PRONOUN_REFERENCE_RE.test(value.trim());
}

async function resolvePronounTargetsFromHistory(
  chatMessages: Array<{ role: string; content: string }>
): Promise<string[]> {
  const recent = [...chatMessages].slice(-8).reverse();
  for (const msg of recent) {
    const text = msg.content || '';
    // Ignore 10-12 digit phone numbers by matching standalone 5-digit IDs or MAP10xxx IDs
    const idMatches = Array.from(
      new Set(text.match(/\b(?:MAP\d{4,6}|\d{5})\b/gi) || [])
    );
    if (idMatches.length > 0) {
      const existing = await EmployeeModel.find({
        employeeId: { $in: idMatches.map((id) => id.toUpperCase()) },
      })
        .select('employeeId')
        .lean();
      if (existing.length > 0) {
        return existing.map((e) => e.employeeId);
      }
    }

    // Fallback: look for titled names ("Mr Sakthi Selvam J", "Ms Shreya S", "Dr Ramesh T")
    const titled = Array.from(
      new Set(text.match(/\b(?:Mr|Mrs|Ms|Dr)\.?\s+[A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]*){0,3}/g) || [])
    );
    if (titled.length > 0) {
      return titled.map((n) => n.replace(/\s+/g, ' ').trim());
    }
  }
  return [];
}

export async function processRecipientAssistantCommand(params: {
  userMessage: string;
  originalUserMessage?: string;
  draft: Pick<ICampaignDraft, 'selectedEmployeeIds' | 'recipientPendingState'> & {
    recipientChatMessages?: Array<{ role: string; content: string; createdAt?: string }>;
  };
  spokenLanguage?: 'en' | 'ta';
}): Promise<RecipientAssistantTurnResult> {
  const [knownDepartments, knownDesignations] = await Promise.all([
    EmployeeModel.distinct('department').then((d) => d.sort()),
    EmployeeModel.distinct('designation').then((d) => d.sort()),
  ]);
  let currentSelected = Array.from(new Set(params.draft.selectedEmployeeIds || []));
  const pendingState: RecipientPendingState = { ...(params.draft.recipientPendingState || {}) };

  const recentHistoryForPlanner = (params.draft.recipientChatMessages || [])
    .slice(-8)
    .map((m) => ({ role: m.role, text: m.content }));

  let plan = tryDeterministicRecipientPlan(params.userMessage, knownDepartments, pendingState);

  if (!plan && !ENV.DEMO_MODE && (ENV.GEMINI_API_KEY || ENV.GROQ_API_KEY)) {
    try {
      const todayIst = DateTime.now().setZone(getAppTimezone()).toISODate() || '';
      const currentlySelectedStaff =
        currentSelected.length > 0 && currentSelected.length <= 50
          ? await EmployeeModel.find({ employeeId: { $in: currentSelected } })
              .sort({ selectionNumber: 1 })
              .select('employeeId name department')
              .lean()
              .then((docs) => docs.map((d) => ({ employeeId: d.employeeId, name: d.name, department: d.department })))
          : [];
      const llmRes = await callWithFallback<PlannedRecipientCommand>(
        RECIPIENT_PLANNER_PROMPT,
        JSON.stringify({
          administratorMessage: params.userMessage,
          originalMessage: params.originalUserMessage || params.userMessage,
          knownDepartments,
          knownDesignations,
          activeDepartmentFocus: pendingState.departmentFocus?.department || null,
          hasPendingDisambiguation: Boolean(pendingState.disambiguation),
          awaitingScheduleDateTime: Boolean(pendingState.awaitingScheduleDateTime),
          selectedCount: currentSelected.length,
          currentlySelectedStaff,
          recentChatHistory: recentHistoryForPlanner,
          todayIst,
        }),
        PLANNER_SCHEMA
      );
      if (llmRes.data?.op) {
        plan = llmRes.data;
      }
    } catch {
      // Fall through to helpful fallback below
    }
  }

  // Fallback: if pronoun-based remove/select in DEMO_MODE or LLM omitted target, resolve from chat history
  if (!plan && /\b(?:deselect|unselect|remove|exclude|drop|select|add)\b/i.test(params.userMessage)) {
    const isRemove = /\b(?:deselect|unselect|remove|exclude|drop)\b/i.test(params.userMessage);
    const historyTargets = await resolvePronounTargetsFromHistory(params.draft.recipientChatMessages || []);
    if (historyTargets.length > 0) {
      plan = {
        op: isRemove ? 'deselect_members' : 'select_members',
        names: historyTargets,
      };
    }
  }

  // If planner returned a literal pronoun ("him", "her", "them", "avan", "avar", etc.), replace from history
  if (plan) {
    if (plan.names?.some(isPronounReference)) {
      const resolved = await resolvePronounTargetsFromHistory(params.draft.recipientChatMessages || []);
      const nonPronouns = plan.names.filter((n) => !isPronounReference(n));
      plan.names = Array.from(new Set([...nonPronouns, ...resolved]));
    }
    if (plan.excludeNames?.some(isPronounReference)) {
      const resolved = await resolvePronounTargetsFromHistory(params.draft.recipientChatMessages || []);
      const nonPronouns = plan.excludeNames.filter((n) => !isPronounReference(n));
      plan.excludeNames = Array.from(new Set([...nonPronouns, ...resolved]));
    }
  }

  if (!plan) {
    // Check if the user typed/spoke a bare department name or bare employee first/last name
    const deptGuess = resolveDepartmentName(params.userMessage, knownDepartments);
    if (deptGuess) {
      plan = { op: 'select_department', department: deptGuess };
    } else {
      const bareNameClean = params.userMessage.trim();
      if (bareNameClean.length >= 3 && !/\b(?:why|who|what|how|when|where|confirm|phone|number|dept|department|designation|\?)\b/i.test(bareNameClean)) {
        const allEligible = await EmployeeModel.find({
          active: true,
          consentStatus: 'Opted-In',
          isValidNumber: true,
        })
          .select('employeeId selectionNumber name department designation whatsappNumber normalizedPhone maskedNumber')
          .lean<IEmployee[]>();
        const bareHits = matchEmployeesByIdentifier(allEligible, bareNameClean);
        if (bareHits.length > 0) {
          plan = { op: 'select_members', names: [bareNameClean] };
        }
      }
      if (!plan) {
        plan = {
          op: 'question',
          reply:
            'Tell me which department or staff members you want to select or deselect (for example: "Select all members", "Select IT department except Shreya", or "Proceed").',
        };
      }
    }
  }

  let replyText = '';
  let nextPending: RecipientPendingState | null = null;
  let candidateOptions: RecipientCandidateOption[] | undefined;
  let listMode: 'disambiguate' | 'department_list' | undefined;
  let candidateAction: 'select' | 'deselect' | undefined;
  let departmentName: string | undefined;
  let uiEffect: RecipientUiEffect = { type: 'none' };

  switch (plan.op) {
    case 'select_all': {
      const allDocs = await EmployeeModel.find({
        active: true,
        consentStatus: 'Opted-In',
        isValidNumber: true,
      })
        .sort({ selectionNumber: 1 })
        .select('employeeId')
        .lean();
      currentSelected = allDocs.map((d) => d.employeeId);
      nextPending = { awaitingProceedConfirm: true };
      uiEffect = { type: 'clear_filters' };
      replyText = `I've selected all ${currentSelected.length} eligible recipients in the directory. Can I proceed with the campaign?`;
      break;
    }

    case 'clear_all': {
      currentSelected = [];
      nextPending = null;
      replyText = 'Cleared the recipient selection. Tell me which department or members you want to select.';
      break;
    }

    case 'ask_add_more': {
      nextPending = { ...(pendingState.departmentFocus ? { departmentFocus: pendingState.departmentFocus } : {}) };
      replyText =
        'Okay, tell me which department or specific member names you want to add — you can ask me to select or deselect any member.';
      break;
    }

    case 'status_summary': {
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      nextPending = {
        ...(pendingState.departmentFocus ? { departmentFocus: pendingState.departmentFocus } : {}),
        awaitingProceedConfirm: summary.total > 0,
      };
      replyText =
        summary.total > 0
          ? `Currently selected: ${formatBreakdownText(summary.byDepartment, summary.total)}. Can we proceed with the campaign?`
          : 'No recipients are selected yet. Tell me which department or members you want to select.';
      break;
    }

    case 'show_department_list': {
      const dept = resolveDepartmentName(plan.department, knownDepartments) || pendingState.departmentFocus?.department;
      if (!dept) {
        replyText = `Please specify which department list you'd like to see (${knownDepartments.slice(0, 6).join(', ')}…).`;
        break;
      }
      const deptDocs = await EmployeeModel.find({
        department: dept,
        active: true,
        consentStatus: 'Opted-In',
        isValidNumber: true,
      })
        .sort({ selectionNumber: 1 })
        .lean<IEmployee[]>();
      nextPending = { departmentFocus: { department: dept } };
      candidateOptions = deptDocs.slice(0, 25).map((e, idx) => toCandidateOption(e, idx + 1));
      listMode = 'department_list';
      candidateAction = 'select';
      departmentName = dept;
      uiEffect = { type: 'filter_department', department: dept };
      replyText = `Here are the ${deptDocs.length} eligible members in ${dept}. Click any members below or tell me their names or positions (for example, "first 3 and 6th").`;
      break;
    }

    case 'select_department': {
      const dept = resolveDepartmentName(plan.department, knownDepartments);
      if (!dept) {
        replyText = `I couldn't match that department. Available departments include: ${knownDepartments.join(', ')}.`;
        break;
      }
      const matchedDesignations = (plan.designations || [])
        .map((des) => knownDesignations.find((kd) => normalizeText(kd) === normalizeText(des)) || knownDesignations.find((kd) => normalizeText(kd).includes(normalizeText(des))))
        .filter((x): x is string => Boolean(x));

      const deptDocs = await EmployeeModel.find({
        department: dept,
        ...(matchedDesignations.length > 0 ? { designation: { $in: matchedDesignations } } : {}),
        active: true,
        consentStatus: 'Opted-In',
        isValidNumber: true,
      })
        .sort({ selectionNumber: 1 })
        .lean<IEmployee[]>();

      if (deptDocs.length === 0) {
        replyText = `There are no eligible opted-in members in ${dept}.`;
        break;
      }

      // Partial selection ask (e.g. "I want ENT department, but only 3 members")
      if (plan.requestedLimit && (!plan.ordinals || plan.ordinals.length === 0) && (!plan.names || plan.names.length === 0)) {
        nextPending = { departmentFocus: { department: dept, requestedLimit: plan.requestedLimit } };
        candidateOptions = deptDocs.slice(0, 25).map((e, idx) => toCandidateOption(e, idx + 1));
        listMode = 'department_list';
        candidateAction = 'select';
        departmentName = dept;
        uiEffect = { type: 'filter_department', department: dept };
        replyText = `Okay, ${dept} has ${deptDocs.length} eligible members. Tell me the specific member names you want, or pick from the ${dept} list below (you can also say positions like "first ${plan.requestedLimit} and 6th").`;
        break;
      }

      // Add (or replace) eligible members of dept
      const selectedSet = new Set(plan.replaceSelection ? [] : currentSelected);
      for (const doc of deptDocs) {
        selectedSet.add(doc.employeeId);
      }

      // Handle exclusions ("except Shreya", "without Priya and Rajesh")
      const excludes = splitMemberQueries(plan.excludeNames || []);
      if (excludes.length > 0) {
        const ambiguousNames: Array<{ query: string; matches: IEmployee[] }> = [];
        const removedNames: string[] = [];
        const notFoundNames: string[] = [];

        for (const ex of excludes) {
          const matches = matchEmployeesByIdentifier(deptDocs, ex);
          if (matches.length === 1) {
            selectedSet.delete(matches[0].employeeId);
            removedNames.push(matches[0].name);
          } else if (matches.length > 1) {
            ambiguousNames.push({ query: ex, matches });
          } else {
            notFoundNames.push(ex);
          }
        }

        currentSelected = Array.from(selectedSet);
        const summary = await computeSelectionSummary(currentSelected);
        currentSelected = summary.eligibleIds;

        if (ambiguousNames.length > 0) {
          const firstAmb = ambiguousNames[0];
          nextPending = {
            departmentFocus: { department: dept },
            disambiguation: {
              action: 'deselect',
              department: dept,
              nameQuery: firstAmb.query,
              candidates: firstAmb.matches.map((m) => ({
                employeeId: m.employeeId,
                selectionNumber: m.selectionNumber,
                name: m.name,
                department: m.department,
                designation: m.designation,
                maskedNumber: m.maskedNumber,
                normalizedPhone: m.normalizedPhone,
                whatsappNumber: m.whatsappNumber,
              })),
            },
          };
          candidateOptions = firstAmb.matches.map((m) => toCandidateOption(m));
          listMode = 'disambiguate';
          candidateAction = 'deselect';
          departmentName = dept;
          replyText = `I selected all ${deptDocs.length} members from ${dept}, and found ${firstAmb.matches.length} people named "${firstAmb.query}" (${formatCandidateListText(firstAmb.matches)}). Which one should I remove? Tell me or tap their name below.`;
          break;
        }

        nextPending = { departmentFocus: { department: dept }, awaitingProceedConfirm: true };
        const deptCount = summary.byDepartment.find((d) => d.department === dept)?.count ?? 0;
        const removedNote = removedNames.length > 0 ? ` and deselected ${removedNames.join(', ')}` : '';
        const missingNote = notFoundNames.length > 0 ? ` (no member matching "${notFoundNames.join(', ')}" was found in ${dept})` : '';
        replyText = `Selected ${deptCount} members from ${dept}${removedNote}${missingNote} (${formatBreakdownText(summary.byDepartment, summary.total)}). Can we proceed with the campaign?`;
        break;
      }

      currentSelected = Array.from(selectedSet);
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      nextPending = { departmentFocus: { department: dept }, awaitingProceedConfirm: true };
      replyText = `Selected all ${deptDocs.length} eligible members from ${dept} (${formatBreakdownText(summary.byDepartment, summary.total)}). Can we proceed with the campaign?`;
      break;
    }

    case 'select_members': {
      const explicitDept = resolveDepartmentName(plan.department, knownDepartments);
      // Only fall back to departmentFocus for ordinal/position picks ("first 3", "6th"),
      // NOT when selecting by explicit name(s) without a stated department!
      const useFocusDept = Boolean(plan.ordinals && plan.ordinals.length > 0);
      const dept = explicitDept || (useFocusDept ? pendingState.departmentFocus?.department : undefined);
      const matchedDesignations = (plan.designations || [])
        .map((des) => knownDesignations.find((kd) => normalizeText(kd) === normalizeText(des)) || knownDesignations.find((kd) => normalizeText(kd).includes(normalizeText(des))))
        .filter((x): x is string => Boolean(x));

      const pool = await EmployeeModel.find({
        ...(dept ? { department: dept } : {}),
        ...(matchedDesignations.length > 0 ? { designation: { $in: matchedDesignations } } : {}),
        active: true,
        consentStatus: 'Opted-In',
        isValidNumber: true,
      })
        .sort({ selectionNumber: 1 })
        .lean<IEmployee[]>();

      const selectedSet = new Set(plan.replaceSelection ? [] : currentSelected);
      const added: IEmployee[] = [];
      let pendingAmb: { query: string; hits: IEmployee[] } | null = null;
      const notFound: string[] = [];

      if (plan.ordinals && plan.ordinals.length > 0) {
        for (const pos of plan.ordinals) {
          const emp = pool[pos - 1];
          if (emp) {
            selectedSet.add(emp.employeeId);
            added.push(emp);
          }
        }
      } else if (plan.rangeExpression) {
        const parsed = parseSelectionExpression(plan.rangeExpression);
        if (parsed.valid) {
          const matched = pool.filter((e) => parsed.numbers.includes(e.selectionNumber));
          for (const emp of matched) {
            selectedSet.add(emp.employeeId);
            added.push(emp);
          }
        }
      } else if (matchedDesignations.length > 0 && !(plan.names?.length || plan.identifiers?.length)) {
        for (const emp of pool) {
          selectedSet.add(emp.employeeId);
          added.push(emp);
        }
      } else {
        const queries = splitMemberQueries([...(plan.names || []), ...(plan.identifiers || [])]);
        for (const q of queries) {
          const hits = matchEmployeesByIdentifier(pool, q);
          if (hits.length === 1) {
            selectedSet.add(hits[0].employeeId);
            added.push(hits[0]);
          } else if (hits.length > 1 && !pendingAmb) {
            pendingAmb = { query: q, hits };
          } else if (hits.length === 0) {
            notFound.push(q);
          }
        }
      }

      currentSelected = Array.from(selectedSet);
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;

      if (pendingAmb) {
        nextPending = {
          ...(dept ? { departmentFocus: { department: dept } } : {}),
          disambiguation: {
            action: 'select',
            department: dept,
            nameQuery: pendingAmb.query,
            candidates: pendingAmb.hits.map((m) => ({
              employeeId: m.employeeId,
              selectionNumber: m.selectionNumber,
              name: m.name,
              department: m.department,
              designation: m.designation,
              maskedNumber: m.maskedNumber,
              normalizedPhone: m.normalizedPhone,
              whatsappNumber: m.whatsappNumber,
            })),
          },
        };
        candidateOptions = pendingAmb.hits.map((m) => toCandidateOption(m));
        listMode = 'disambiguate';
        candidateAction = 'select';
        departmentName = dept;
        const addedNote = added.length > 0 ? `Added ${added.map((a) => a.name).join(', ')}. ` : '';
        replyText = `${addedNote}I found ${pendingAmb.hits.length} people matching "${pendingAmb.query}" ${formatCandidateListText(pendingAmb.hits)}. Which one should I select? Tell me their department or tap their name below.`;
        break;
      }

      nextPending = {
        ...(dept ? { departmentFocus: { department: dept } } : {}),
        awaitingProceedConfirm: summary.total > 0,
      };
      if (added.length === 0) {
        replyText = `I couldn't find matching members${notFound.length ? ` for ${notFound.join(', ')}` : ''}${dept ? ` in ${dept}` : ''}. Please share the member names or positions.`;
      } else {
        const addedNames = added.slice(0, 5).map((a) => `${a.name} (${a.employeeId})`).join(', ') + (added.length > 5 ? ` and ${added.length - 5} more` : '');
        const resolvedDeptLabel = dept || (added.length === 1 ? added[0].department : undefined);
        const missingNote = notFound.length > 0 ? ` (couldn't find ${notFound.join(', ')})` : '';
        replyText = `All done — added ${added.length} member${added.length === 1 ? '' : 's'}${resolvedDeptLabel ? ` from ${resolvedDeptLabel}` : ''} (${addedNames})${missingNote}. Selected ${formatBreakdownText(summary.byDepartment, summary.total)}. Can we proceed with the campaign?`;
      }
      break;
    }

    case 'deselect_department': {
      const dept = resolveDepartmentName(plan.department, knownDepartments);
      if (!dept) {
        replyText = 'Please specify which department you want to deselect.';
        break;
      }
      const deptIds = new Set(
        (await EmployeeModel.find({ department: dept }).select('employeeId').lean()).map((d) => d.employeeId)
      );
      currentSelected = currentSelected.filter((id) => !deptIds.has(id));
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      nextPending = { awaitingProceedConfirm: summary.total > 0 };
      replyText = `Removed ${dept} from the selection. You now have ${formatBreakdownText(summary.byDepartment, summary.total)}.`;
      break;
    }

    case 'deselect_members': {
      const dept = resolveDepartmentName(plan.department, knownDepartments);
      const queries = splitMemberQueries([...(plan.names || []), ...(plan.identifiers || [])]);
      const matchedDesignations = (plan.designations || [])
        .map((des) => knownDesignations.find((kd) => normalizeText(kd) === normalizeText(des)) || knownDesignations.find((kd) => normalizeText(kd).includes(normalizeText(des))))
        .filter((x): x is string => Boolean(x));

      if (queries.length === 0 && !plan.rangeExpression && matchedDesignations.length === 0) {
        replyText = 'Please tell me the name, employee ID, or phone digits of the member you want to deselect.';
        break;
      }

      const allSelectedDocs = await EmployeeModel.find({
        employeeId: { $in: currentSelected },
      })
        .sort({ selectionNumber: 1 })
        .lean<IEmployee[]>();
      const deptScopedSelected = dept ? allSelectedDocs.filter((d) => d.department === dept) : allSelectedDocs;

      const removed: IEmployee[] = [];
      const removedIds = new Set<string>();
      const notSelected: string[] = [];
      const notFound: string[] = [];
      let pendingAmb: { query: string; hits: IEmployee[] } | null = null;

      if (plan.rangeExpression) {
        const parsed = parseSelectionExpression(plan.rangeExpression);
        if (parsed.valid) {
          for (const emp of deptScopedSelected) {
            if (parsed.numbers.includes(emp.selectionNumber)) {
              removedIds.add(emp.employeeId);
              removed.push(emp);
            }
          }
        }
      } else if (matchedDesignations.length > 0 && queries.length === 0) {
        for (const emp of deptScopedSelected) {
          if (matchedDesignations.includes(emp.designation)) {
            removedIds.add(emp.employeeId);
            removed.push(emp);
          }
        }
      } else {
        const allDirectoryDocs = await EmployeeModel.find(dept ? { department: dept } : {})
          .sort({ selectionNumber: 1 })
          .lean<IEmployee[]>();

        for (const q of queries) {
          let hits = matchEmployeesByIdentifier(deptScopedSelected, q);
          if (hits.length === 0 && dept) {
            hits = matchEmployeesByIdentifier(allSelectedDocs, q);
          }
          if (hits.length === 1) {
            if (!removedIds.has(hits[0].employeeId)) {
              removedIds.add(hits[0].employeeId);
              removed.push(hits[0]);
            }
          } else if (hits.length > 1 && !pendingAmb) {
            pendingAmb = { query: q, hits };
          } else if (hits.length === 0) {
            const dirHits = matchEmployeesByIdentifier(allDirectoryDocs, q);
            if (dirHits.length > 0) {
              notSelected.push(dirHits[0].name);
            } else {
              notFound.push(q);
            }
          }
        }
      }

      currentSelected = currentSelected.filter((id) => !removedIds.has(id));
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;

      if (pendingAmb) {
        nextPending = {
          ...(pendingState.departmentFocus ? { departmentFocus: pendingState.departmentFocus } : {}),
          disambiguation: {
            action: 'deselect',
            department: dept,
            nameQuery: pendingAmb.query,
            candidates: pendingAmb.hits.map((m) => ({
              employeeId: m.employeeId,
              selectionNumber: m.selectionNumber,
              name: m.name,
              department: m.department,
              designation: m.designation,
              maskedNumber: m.maskedNumber,
              normalizedPhone: m.normalizedPhone,
              whatsappNumber: m.whatsappNumber,
            })),
          },
        };
        candidateOptions = pendingAmb.hits.map((m) => toCandidateOption(m));
        listMode = 'disambiguate';
        candidateAction = 'deselect';
        const removedNote = removed.length > 0 ? `Removed ${removed.map((r) => `${r.name} (${r.employeeId})`).join(' and ')}. ` : '';
        replyText = `${removedNote}I found ${pendingAmb.hits.length} selected people matching "${pendingAmb.query}" ${formatCandidateListText(pendingAmb.hits)}. Which one should I remove? Tell me or tap their name below.`;
        break;
      }

      if (removed.length > 0) {
        nextPending = {
          ...(pendingState.departmentFocus ? { departmentFocus: pendingState.departmentFocus } : {}),
          awaitingProceedConfirm: summary.total > 0,
        };
        const removedLabel = removed.map((r) => `${r.name} (${r.employeeId})`).join(' and ');
        const extraNotes: string[] = [];
        if (notSelected.length > 0) extraNotes.push(`${notSelected.join(', ')} not in current selection`);
        if (notFound.length > 0) extraNotes.push(`couldn't find ${notFound.join(', ')}`);
        const suffix = extraNotes.length > 0 ? ` (${extraNotes.join('; ')})` : '';
        replyText = `Okay, I removed ${removedLabel}${suffix}. You now have ${formatBreakdownText(summary.byDepartment, summary.total)}.${summary.total > 0 ? ' Can we proceed with the campaign?' : ''}`;
      } else if (notSelected.length > 0) {
        replyText = `${notSelected.join(', ')} ${notSelected.length === 1 ? 'is' : 'are'} not currently in your selected list.`;
      } else {
        replyText = `I couldn't find any selected member matching ${notFound.map((n) => `"${n}"`).join(', ') || `"${queries.join(', ')}"`}.`;
      }
      break;
    }

    case 'disambiguate': {
      const disambig = pendingState.disambiguation;
      if (!disambig) {
        replyText = 'Tell me which department or member you would like to select or deselect.';
        break;
      }
      const query = (plan.query || params.userMessage).trim();
      const candList = disambig.candidates as unknown as IEmployee[];
      let matched = matchEmployeesByIdentifier(candList, query);
      if (matched.length === 0) {
        const candDepts = Array.from(new Set(candList.map((c) => c.department)));
        const matchedDept = resolveDepartmentName(query, candDepts);
        if (matchedDept) {
          matched = candList.filter((c) => c.department === matchedDept);
        }
      }
      if (matched.length === 0) {
        const normQ = normalizeText(query);
        if (normQ.length >= 3) {
          matched = candList.filter(
            (c) =>
              normalizeText(c.department).includes(normQ) ||
              normalizeText(c.designation).includes(normQ)
          );
        }
      }

      if (matched.length === 0) {
        nextPending = pendingState;
        candidateOptions = disambig.candidates.map((m) => toCandidateOption(m as unknown as IEmployee));
        listMode = 'disambiguate';
        candidateAction = disambig.action;
        departmentName = disambig.department;
        replyText = `None of the "${disambig.nameQuery}" candidates matched "${query}". Please specify their department, designation, initial, employee ID, or click one below.`;
        break;
      }

      if (matched.length > 1) {
        nextPending = {
          ...pendingState,
          disambiguation: {
            ...disambig,
            candidates: matched as unknown as NonNullable<RecipientPendingState['disambiguation']>['candidates'],
          },
        };
        candidateOptions = matched.map((m) => toCandidateOption(m as unknown as IEmployee));
        listMode = 'disambiguate';
        candidateAction = disambig.action;
        departmentName = disambig.department;
        replyText = `I still found ${matched.length} people matching that (${formatCandidateListText(matched as unknown as IEmployee[])}). Which one do you want? You can also tap their name below.`;
        break;
      }

      const chosen = matched[0];
      if (disambig.action === 'deselect') {
        currentSelected = currentSelected.filter((id) => id !== chosen.employeeId);
      } else {
        currentSelected = Array.from(new Set([...currentSelected, chosen.employeeId]));
      }
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      nextPending = {
        ...(disambig.department ? { departmentFocus: { department: disambig.department } } : {}),
        awaitingProceedConfirm: summary.total > 0,
      };
      const deptCount = disambig.department
        ? summary.byDepartment.find((d) => d.department === disambig.department)?.count
        : undefined;
      const verb = disambig.action === 'deselect' ? 'deselected' : 'selected';
      replyText =
        disambig.action === 'deselect' && disambig.department && deptCount !== undefined
          ? `Got it — ${verb} ${chosen.name} (${chosen.employeeId}). We kept ${deptCount} members of ${disambig.department} without ${chosen.name} (${formatBreakdownText(summary.byDepartment, summary.total)}). Can we proceed with the campaign?`
          : `Got it — ${verb} ${chosen.name} (${chosen.employeeId}). ${formatBreakdownText(summary.byDepartment, summary.total)}. Can we proceed with the campaign?`;
      break;
    }

    case 'proceed_now': {
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      if (summary.total === 0) {
        replyText = 'Please select at least one eligible recipient before proceeding.';
        break;
      }
      nextPending = null;
      uiEffect = { type: 'proceed_to_live_monitor', delayMs: 2000 };
      replyText = `Proceeding to launch your campaign for ${summary.total} recipient${summary.total === 1 ? '' : 's'} — opening Live Monitor now.`;
      break;
    }

    case 'request_schedule': {
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      if (summary.total === 0) {
        replyText = 'Please select at least one eligible recipient before scheduling the campaign.';
        break;
      }

      let dateIso = plan.dateIso;
      let time24 = plan.time24;
      if (!dateIso || !time24) {
        const parsedDt = resolveScheduleDateTimeText(params.userMessage);
        if (parsedDt.valid) {
          dateIso = parsedDt.date;
          time24 = parsedDt.time;
        } else if (parsedDt.error) {
          nextPending = { awaitingScheduleDateTime: true };
          replyText = `${parsedDt.error} Please share a future date and time in IST.`;
          break;
        }
      }

      if (!dateIso || !time24) {
        nextPending = { awaitingScheduleDateTime: true };
        replyText = 'Sure! What date and time (IST) would you like to schedule this campaign for?';
        break;
      }

      const tz = getAppTimezone();
      const dt = DateTime.fromISO(`${dateIso}T${time24}`, { zone: tz });
      if (!dt.isValid || dt <= DateTime.now().setZone(tz)) {
        nextPending = { awaitingScheduleDateTime: true };
        replyText = 'Please provide a valid future date and time (IST) to schedule this campaign.';
        break;
      }

      nextPending = null;
      uiEffect = {
        type: 'proceed_to_schedule_review',
        scheduledDate: dt.toFormat('yyyy-MM-dd'),
        scheduledTime: dt.toFormat('HH:mm'),
        delayMs: 1500,
      };
      replyText = `Scheduled for ${dt.toFormat('dd LLL yyyy, hh:mm a')} IST. Moving to the Review step now.`;
      break;
    }

    case 'question':
    default: {
      const summary = await computeSelectionSummary(currentSelected);
      currentSelected = summary.eligibleIds;
      nextPending = {
        ...(pendingState.departmentFocus ? { departmentFocus: pendingState.departmentFocus } : {}),
        awaitingProceedConfirm: summary.total > 0,
      };
      replyText = await answerRecipientQuestion({
        question: params.originalUserMessage || params.userMessage,
        englishQuestion: params.userMessage,
        currentSelected,
        departmentFocus: pendingState.departmentFocus?.department,
        chatMessages: params.draft.recipientChatMessages || [],
        fallbackReply: plan.reply,
      });
      break;
    }
  }

  const finalReply = await formatRecipientReplyForLanguage(replyText, params.spokenLanguage || 'en');

  return {
    replyText: finalReply,
    selectedEmployeeIds: currentSelected,
    pendingState: nextPending,
    candidateOptions,
    listMode,
    candidateAction,
    departmentName,
    uiEffect,
  };
}
