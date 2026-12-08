import test from 'node:test';
import assert from 'node:assert/strict';
import { Settings } from 'luxon';
import { parseSelectionExpression } from '../utils/selectionParser.js';
import { resolveDateRange, formatBucketKey } from '../utils/timezone.js';
import {
  DEFAULT_BLESSING_PREFIX,
  DEFAULT_HOSPITAL_FOOTER,
  FIXED_TEMPLATE_CATEGORY,
  OM_SAKTHI_MENTION_RE,
  REMOVE_OM_SAKTHI_RE,
  buildRelativeCalendarContext,
  draftOrReviseCampaignWithAi,
  isCampaignHistoryRequest,
  isExplicitProceedCommand,
  isPureAffirmativeReply,
  normalizeDraftEnglish,
} from '../services/ai/aiService.js';
import { applyMessageFormatting } from '../services/ai/messageFormatting.js';
import { buildWhatsAppTemplateText, compileMessageText, computeMessageContentHash, getUtilityTemplateState } from '../services/wati/watiAdapter.js';
import {
  buildMatchedSpokenReply,
  detectSpokenLanguage,
  resolveStickyConversationLanguage,
  resolveVoiceProfile,
  synthesizeVoiceReply,
} from '../services/voice/voiceService.js';
import {
  matchEmployeesByIdentifier,
  parseOrdinalSelection,
  resolveDepartmentName,
  resolveScheduleDateTimeText,
  splitMemberQueries,
} from '../services/ai/recipientAssistantService.js';
import {
  CAMPAIGN_RULES,
  evaluateEmployeeEligibility,
  normalizePhoneNumber,
  redactPhoneForLogs,
  sanitizeTemplateParam,
} from '../config/rules.js';

test('parseSelectionExpression handles 1-35,46-57,88,101-503 to exactly 451 unique numbers', () => {
  const res = parseSelectionExpression('1-35,46-57,88,101-503');
  assert.equal(res.valid, true);
  assert.equal(res.numbers.length, 451);
  assert.equal(res.numbers[0], 1);
  assert.equal(res.numbers[res.numbers.length - 1], 503);
});

test('parseSelectionExpression deduplicates overlapping ranges and trims whitespace', () => {
  const res = parseSelectionExpression(' 1 - 10 , 5-12 , 8 , 8 ');
  assert.equal(res.valid, true);
  assert.deepEqual(res.numbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('parseSelectionExpression rejects reversed and malformed tokens with offendingToken', () => {
  const rev = parseSelectionExpression('1-5, 50-10');
  assert.equal(rev.valid, false);
  assert.equal(rev.offendingToken, '50-10');
  assert.match(rev.error || '', /50-10/);

  const bad = parseSelectionExpression('1-5, foo, 9');
  assert.equal(bad.valid, false);
  assert.equal(bad.offendingToken, 'foo');

  const dbl = parseSelectionExpression('1-5-9');
  assert.equal(dbl.valid, false);
  assert.equal(dbl.offendingToken, '1-5-9');
});

test('resolveDateRange handles Asia/Kolkata midnight and Monday-start week boundaries', () => {
  // 2026-12-03T12:00:00+05:30 is Thursday 3 Dec 2026 IST
  const now = new Date('2026-12-03T06:30:00.000Z');
  const today = resolveDateRange({ range: 'today', now, timezone: 'Asia/Kolkata' });
  assert.equal(today.fromDate, '2026-12-03');
  assert.equal(today.toDate, '2026-12-03');
  // Midnight IST is 18:30 UTC of previous UTC calendar day
  assert.equal(today.startUtc.toISOString(), '2026-12-02T18:30:00.000Z');
  assert.equal(today.endUtc.toISOString(), '2026-12-03T18:29:59.999Z');

  // Event at 2026-12-02T18:45:00Z = 2026-12-03 00:15 IST -> Today bucket in IST
  const midnightCrossing = new Date('2026-12-02T18:45:00.000Z');
  assert.equal(formatBucketKey(midnightCrossing, 'day', 'Asia/Kolkata'), '2026-12-03');

  const week = resolveDateRange({ range: 'this_week', now, timezone: 'Asia/Kolkata' });
  assert.equal(week.fromDate, '2026-11-30'); // Monday
  assert.equal(week.toDate, '2026-12-06');   // Sunday
});

test('isPureAffirmativeReply only triggers on pure confirmation without edit instructions', async () => {
  assert.equal(isPureAffirmativeReply('OK'), true);
  assert.equal(isPureAffirmativeReply('yes'), true);
  assert.equal(isPureAffirmativeReply('proceed'), true);
  assert.equal(isPureAffirmativeReply('ok template'), true);
  assert.equal(isPureAffirmativeReply('proceed campaign'), true);
  assert.equal(isPureAffirmativeReply('Proceed to the next step'), true);
  assert.equal(isPureAffirmativeReply('Proceed பண்ணிடலாம் next step-க்கு.'), true);
  assert.equal(isExplicitProceedCommand('Proceed பண்ணிடலாம் next step-க்கு.'), true);
  assert.equal(isExplicitProceedCommand('Let\'s move to the next step'), true);
  assert.equal(isExplicitProceedCommand('OK'), false);
  assert.equal(isPureAffirmativeReply('OK, change the venue to the seminar hall'), false);
  assert.equal(isPureAffirmativeReply('Yes please add 4 PM'), false);
  assert.equal(isPureAffirmativeReply('Proceed but change the footer'), false);

  const advance = await draftOrReviseCampaignWithAi({
    currentDraft: {
      prefix: 'Om Sakthi',
      title: 'Christmas Celebration',
      heading: 'Christmas Celebration — 25 Dec 2026',
      body: 'All staff are invited to join our Christmas celebration.',
      footer: 'Adhiparasakthi Hospitals',
    },
    hasExistingDraft: true,
    awaitingConfirmation: false,
    userMessage: 'Proceed பண்ணிடலாம் next step-க்கு.',
  });
  assert.equal(advance.action, 'advance_to_recipients');
});

test('shared campaign rules normalize phones, sanitize params, and redact logs', () => {
  assert.equal(CAMPAIGN_RULES.timezoneDefault, 'Asia/Kolkata');
  const norm = normalizePhoneNumber('98400 00001');
  assert.equal(norm.isValid, true);
  assert.equal(norm.e164, '+919840000001');

  assert.equal(sanitizeTemplateParam('Hello\n\n  world\t!'), 'Hello world !');
  assert.equal(redactPhoneForLogs('+919840000123'), '[redacted-***0123]');

  assert.equal(
    evaluateEmployeeEligibility({
      active: true,
      consentStatus: 'Opted-In',
      normalizedPhone: '+919840000001',
    }).eligible,
    true
  );
  assert.equal(
    evaluateEmployeeEligibility({
      active: true,
      consentStatus: 'Opted-Out',
      normalizedPhone: '+919840000001',
    }).reason,
    'opted_out'
  );
});

test('fixed UTILITY category and local English spelling normalization work as expected', () => {
  assert.equal(FIXED_TEMPLATE_CATEGORY, 'UTILITY');
  assert.equal(DEFAULT_BLESSING_PREFIX, 'Om Sakthi');
  assert.equal(DEFAULT_HOSPITAL_FOOTER, 'Adhiparasakthi Hospitals');
  assert.equal(
    normalizeDraftEnglish('pls infrom all staffs to assemle in auditirum tmrw for safey meting'),
    'please inform all staff to assemble in auditorium tomorrow for safety meeting'
  );
  assert.equal(normalizeDraftEnglish('Adhiparasakthi hospiitaal'), 'Adhiparasakthi Hospitals');
  assert.equal(normalizeDraftEnglish('changeb tmrv as date'), 'change tomorrow as date');
  assert.equal(REMOVE_OM_SAKTHI_RE.test('remove om shakthi'), true);
  assert.equal(REMOVE_OM_SAKTHI_RE.test('remove on shakthi'), true);
  assert.equal(REMOVE_OM_SAKTHI_RE.test('remove om sakthi'), true);
  assert.equal(OM_SAKTHI_MENTION_RE.test('change om shakti to Om Namah'), true);
});

test('buildRelativeCalendarContext computes exact Asia/Kolkata dates for tomorrow and after N days', () => {
  // 2026-12-04T05:27:00.000Z is Friday 4 Dec 2026 10:57 IST
  const ctx = buildRelativeCalendarContext({
    userMessage: 'changeb tmrv as date and also check after 2 days',
    now: new Date('2026-12-04T05:27:00.000Z'),
    timezone: 'Asia/Kolkata',
  });
  assert.equal(ctx.today.date, '04 Dec 2026');
  assert.equal(ctx.tomorrow.date, '05 Dec 2026');
  assert.equal(ctx.dayAfterTomorrow.date, '06 Dec 2026');
  assert.equal(ctx.upcomingWeekdays['Monday'], '07 Dec 2026');
  assert.equal(ctx.detectedRequestedOffsets.find((d) => d.offsetDays === 1)?.date, '05 Dec 2026');
  assert.equal(ctx.detectedRequestedOffsets.find((d) => d.offsetDays === 2)?.date, '06 Dec 2026');
});

test('compileMessageText and contentHash place Om Sakthi prefix before heading', () => {
  const compiled = compileMessageText({
    prefix: 'Om Sakthi',
    heading: 'Monday Leave Notice',
    body: 'Monday has been declared a leave day.',
    footer: 'Adhiparasakthi Hospitals',
  });
  assert.equal(
    compiled,
    'Om Sakthi\n\nMonday Leave Notice\n\nMonday has been declared a leave day.\n\nAdhiparasakthi Hospitals'
  );
  const hashWithPrefix = computeMessageContentHash({
    templateMode: 'dynamic',
    prefix: 'Om Sakthi',
    heading: 'Monday Leave Notice',
    body: 'Monday has been declared a leave day.',
    footer: 'Adhiparasakthi Hospitals',
  });
  const hashWithoutPrefix = computeMessageContentHash({
    templateMode: 'dynamic',
    prefix: '',
    heading: 'Monday Leave Notice',
    body: 'Monday has been declared a leave day.',
    footer: 'Adhiparasakthi Hospitals',
  });
  assert.notEqual(hashWithPrefix, hashWithoutPrefix);
});


test('targeted style changes preserve wording and the other styles', async () => {
  const draft = {
    heading: 'Pongal Celebration - 07 Dec 2026 after 2 PM',
    body: 'All staff are invited to attend.',
    footer: 'Adhiparasakthi Hospitals',
  };
  assert.deepEqual(applyMessageFormatting(
    'Pongal Celebration - 07 Dec 2026 after 2 PM\nmake pongal as bold, balance as normal text in header', draft,
  ), { field: 'heading', text: '*Pongal* Celebration - 07 Dec 2026 after 2 PM' });
  const result = await draftOrReviseCampaignWithAi({
    userMessage: 'make Pongal bold, keep the rest normal in the header',
    currentDraft: { ...draft, title: 'Pongal Celebration', prefix: 'Om Sakthi' },
    hasExistingDraft: true,
    awaitingConfirmation: true,
  });
  assert.equal(result.action, 'draft');
  assert.equal(result.heading, '*Pongal* Celebration - 07 Dec 2026 after 2 PM');
  assert.equal(result.title, 'Pongal Celebration');
  assert.equal(result.body, draft.body);
  assert.equal(result.footer, draft.footer);
  assert.equal(applyMessageFormatting('make Pongal normal in the header', draft)?.text,
    'Pongal *Celebration - 07 Dec 2026 after 2 PM*');
  assert.equal(applyMessageFormatting('unbold Pongal in the header', { ...draft, heading: '*Pongal* Celebration' })?.text,
    '<plain>Pongal Celebration</plain>');
  assert.equal(applyMessageFormatting('make “All staff” italic in the body', draft)?.text,
    '_All staff_ are invited to attend.');
  assert.equal(applyMessageFormatting('underline Hospitals in the footer', draft)?.text,
    'Adhiparasakthi <u>Hospitals</u>');
  assert.equal(applyMessageFormatting('make staff normal in the body',
    { ...draft, body: 'All *staff* are _invited_ to attend.' })?.text, 'All staff are _invited_ to attend.');
});

test('WhatsApp payload preserves transferable styles and strips preview-only markup', () => {
  assert.deepEqual(buildWhatsAppTemplateText({
    prefix: 'Om Sakthi',
    heading: '*Pongal* Celebration',
    body: 'All <u>staff</u> are invited.',
    footer: '_Adhiparasakthi_ Hospitals',
  }), {
    header: 'Om Sakthi',
    body: '*Pongal* Celebration\n\nAll staff are invited.\n\n_Adhiparasakthi_ Hospitals',
    footer: '',
  });
  assert.deepEqual(buildWhatsAppTemplateText({
    heading: '<plain>Pongal Celebration</plain>', body: 'All staff are invited.', footer: 'Adhiparasakthi Hospitals',
  }), {
    header: '', body: 'Pongal Celebration\n\nAll staff are invited.', footer: 'Adhiparasakthi Hospitals',
  });
  assert.deepEqual(buildWhatsAppTemplateText({
    prefix: '_Om Sakthi_', heading: '*Pongal* Celebration - *<u>07 Dec 2026</u>*',
    body: 'All staff are invited.', footer: '',
  }), {
    header: '', body: '_Om Sakthi_\n\n*Pongal* Celebration - *07 Dec 2026*\n\nAll staff are invited.', footer: '',
  });
});

test('festival date follow-ups use the next local observance and preserve explicit event dates', async () => {
  const originalNow = Settings.now;
  Settings.now = () => Date.parse('2026-12-04T06:00:00Z');
  try {
    const input = { currentDraft: null, hasExistingDraft: false, awaitingConfirmation: false };
    const starter = await draftOrReviseCampaignWithAi({ ...input, userMessage: 'pongalk celebration' });
    assert.equal(starter.action, 'draft');
    assert.equal(starter.heading, 'Pongal Celebration');
    assert.doesNotMatch(starter.assistantMessage, /Happy Pongal/);
    const currentDraft = {
      title: starter.title, heading: starter.heading, body: starter.body, prefix: starter.prefix, footer: starter.footer,
    };
    for (const userMessage of ['mention the date', 'pongal date']) {
      const result = await draftOrReviseCampaignWithAi({ ...input, currentDraft, hasExistingDraft: true, userMessage });
      assert.equal(result.action, 'draft');
      assert.match(result.body, /Celebration date: 15 January 2027/);
    }
    const datedDraft = { ...currentDraft, body: 'Our workplace celebration is on 16 Jan 2027.' };
    const dateOnly = await draftOrReviseCampaignWithAi({
      ...input, currentDraft: datedDraft, hasExistingDraft: true, userMessage: 'mention the date',
    });
    assert.equal(dateOnly.action, 'question');
    assert.equal(dateOnly.body, datedDraft.body);
    const previous = await draftOrReviseCampaignWithAi({ ...input, userMessage: 'When was Diwali?' });
    assert.match(previous.assistantMessage, /8 November 2026/);
    const upcoming = await draftOrReviseCampaignWithAi({ ...input, userMessage: 'when is Diwali?' });
    assert.match(upcoming.assistantMessage, /28 October 2027/);
    const aliases = await draftOrReviseCampaignWithAi({ ...input, userMessage: 'Thai Poosam date' });
    assert.match(aliases.assistantMessage, /22 January 2027/);
    for (const [userMessage, date] of [
      ['மாட்டுப் பொங்கல் எப்போது?', '16 January 2027'],
      ['when is Kaanum Pongal?', '17 January 2027'],
      ['Bhogi date', '14 January 2027'],
      ['ஆடிப்பெருக்கு தேதி', '3 August 2027'],
      ['பங்குனி உத்திரம் எப்போது?', '22 March 2027'],
      ['when was Karthigai Deepam?', '24 November 2026'],
      ['when is Karthigai Deepam?', '11 December 2027'],
    ]) {
      const result = await draftOrReviseCampaignWithAi({ ...input, userMessage });
      assert.equal(result.action, 'question');
      assert.ok(result.assistantMessage.includes(date), result.assistantMessage);
    }
    const tamilFollowup = await draftOrReviseCampaignWithAi({
      ...input, currentDraft: { ...currentDraft, heading: 'பங்குனி உத்திரம்' },
      hasExistingDraft: true, userMessage: 'தேதியை சேர்க்கவும்',
    });
    assert.equal(tamilFollowup.action, 'draft');
    assert.match(tamilFollowup.body, /22 March 2027/);
  } finally {
    Settings.now = originalNow;
  }
});

test('APPROVED requires a verified Utility category before sending', () => {
  const recategorized = getUtilityTemplateState({ status: 'APPROVED', category: 'Marketing' });
  assert.equal(recategorized.category, 'MARKETING');
  assert.equal(recategorized.status, 'REJECTED');
  assert.match(recategorized.rejectionReason ?? '', /classified this template as MARKETING/);
  assert.equal(getUtilityTemplateState({ status: 'APPROVED', category: ' AUTHENTICATION ' }).status, 'REJECTED');
  assert.equal(getUtilityTemplateState({ status: 'APPROVED' }).status, 'PENDING');
  assert.equal(getUtilityTemplateState({ status: 'APPROVED', category: 'utility' }).status, 'APPROVED');
  assert.equal(getUtilityTemplateState({ status: 'REJECTED', category: 'UTILITY', reason: 'Provider reason' }).rejectionReason, 'Provider reason');
});

test('detectSpokenLanguage identifies Tamil script, Tanglish, English, and explicit overrides', () => {
  assert.equal(detectSpokenLanguage('நாளை காலை கூட்டம் அறிவிப்பு உருவாக்கு'), 'ta');
  assert.equal(detectSpokenLanguage('Naalaiku evening auditorium-la meeting podu'), 'ta');
  assert.equal(detectSpokenLanguage('Footer la Adhiparasakthi Hospitals podunga'), 'ta');
  assert.equal(detectSpokenLanguage('Create a staff meeting notice for tomorrow', 'tamil'), 'ta');
  assert.equal(detectSpokenLanguage('Remind all nursing staff about the 4 PM briefing'), 'en');
  assert.equal(detectSpokenLanguage('Remind all nursing staff', undefined, 'ta'), 'ta');
  assert.equal(detectSpokenLanguage('நாளை கூட்டம்', undefined, 'en'), 'en');
  assert.deepEqual(resolveVoiceProfile('ta'), {
    voiceProfile: 'tamil-female',
    gender: 'female',
    verbaLanguage: 'ta-IN',
    verbaLang: 'ta',
    verbaVoice: 'female',
  });

  // Sticky language: 1 or 2 English phrases keep 'ta', 3 consecutive English messages switch to 'en', 1 Tamil word switches right back
  assert.equal(
    resolveStickyConversationLanguage({
      currentText: 'go ahead',
      currentDetected: 'en',
      recentUserMessages: [{ content: 'IT department select பண்ணு', voiceMeta: { spokenLanguage: 'ta' } }],
    }),
    'ta'
  );
  assert.equal(
    resolveStickyConversationLanguage({
      currentText: 'do it',
      currentDetected: 'en',
      recentUserMessages: [
        { content: 'IT department select பண்ணு', voiceMeta: { spokenLanguage: 'ta' } },
        { content: 'go ahead', voiceMeta: { spokenLanguage: 'ta' } },
      ],
    }),
    'ta'
  );
  assert.equal(
    resolveStickyConversationLanguage({
      currentText: 'select nursing',
      currentDetected: 'en',
      recentUserMessages: [
        { content: 'IT department select பண்ணு', voiceMeta: { spokenLanguage: 'ta' } },
        { content: 'go ahead' },
        { content: 'do it' },
      ],
    }),
    'en'
  );
  assert.equal(
    resolveStickyConversationLanguage({
      currentText: 'சரி proceed',
      currentDetected: 'ta',
      recentUserMessages: [
        { content: 'go ahead' },
        { content: 'do it' },
        { content: 'select nursing' },
      ],
    }),
    'ta'
  );
});

test('synthesizeVoiceReply tries Sarvam Bulbul v3 first and falls back cleanly or reports diagnostics', async () => {
  const sarvamOk = await synthesizeVoiceReply({
    text: 'வணக்கம், டெம்ப்ளேட் தயார்.',
    language: 'ta',
    providerOverride: 'auto',
    sarvamSynthesizer: async () => ({ audioBase64: 'UklGRg==', mimeType: 'audio/wav' }),
    verbaSynthesizer: async () => {
      throw new Error('Should not reach Verba when Sarvam succeeds');
    },
    geminiSynthesizer: async () => {
      throw new Error('Should not reach Gemini when Sarvam succeeds');
    },
  });
  assert.equal(sarvamOk.providerUsed, 'sarvam');
  assert.equal(sarvamOk.voiceProfile, 'tamil-female');
  assert.equal(sarvamOk.audioBase64, 'UklGRg==');
  assert.equal(sarvamOk.ttsWarning, undefined);

  const fallbackToGemini = await synthesizeVoiceReply({
    text: 'Draft ready.',
    language: 'en',
    providerOverride: 'auto',
    sarvamSynthesizer: async () => {
      throw new Error('SARVAM_API_KEY is not configured');
    },
    geminiSynthesizer: async () => ({ audioBase64: 'AAAA', mimeType: 'audio/wav' }),
  });
  assert.equal(fallbackToGemini.providerUsed, 'gemini');
  assert.equal(fallbackToGemini.audioBase64, 'AAAA');
  assert.match(fallbackToGemini.ttsWarning || '', /SARVAM_API_KEY/);

  const directGemini = await synthesizeVoiceReply({
    text: 'Hello',
    language: 'en',
    providerOverride: 'gemini',
    sarvamSynthesizer: async () => {
      throw new Error('Sarvam should not run when Gemini explicitly chosen');
    },
    geminiSynthesizer: async () => ({ audioBase64: 'R0VN', mimeType: 'audio/wav' }),
  });
  assert.equal(directGemini.providerUsed, 'gemini');
  assert.equal(directGemini.ttsWarning, undefined);

  const bothFailed = await synthesizeVoiceReply({
    text: 'வணக்கம்',
    language: 'ta',
    providerOverride: 'auto',
    sarvamSynthesizer: async () => {
      throw new Error('Sarvam missing key');
    },
    geminiSynthesizer: async () => {
      throw new Error('Gemini billing disabled');
    },
  });
  assert.equal(bothFailed.providerUsed, 'none');
  assert.equal(bothFailed.audioBase64, null);
  assert.match(bothFailed.ttsWarning || '', /Sarvam missing key/);
  assert.match(bothFailed.ttsWarning || '', /Gemini billing disabled/);
});

test('spoken campaign history shortcuts preserve explicit edit and restore commands', async () => {
  for (const request of [
    'Previous campaign kaamikka sonnen.',
    'previous campaign',
    'Show me the previous campaigns',
    'முந்தைய campaign காட்டுங்க',
    'Tell me about previous campaign',
    'What is my previous campaign?',
    'Show me the list of previous campaigns',
    'previous campaign list',
    'previous campaign pathi sollunga',
    'பிரிவியஸ் கேம்பெயின்',
    'முந்தைய கேம்பெயின் பத்தி சொல்லுங்க',
    'பழைய கேம்பெயின் லிஸ்ட் காட்டுங்க',
  ]) {
    assert.equal(isCampaignHistoryRequest(request), true, request);
  }
  for (const request of [
    'delete previous campaign',
    'previous campaign delete pannunga',
    'restore previous campaign',
    'edit previous campaign footer',
    'create a campaign like previous campaign',
    'remind all staff about the previous campaign',
  ]) {
    assert.equal(isCampaignHistoryRequest(request), false, request);
  }

  for (const request of ['Tell me about previous campaign', 'Show me the list of previous campaigns', 'பிரிவியஸ் கேம்பெயின்']) {
    const res = await draftOrReviseCampaignWithAi({
      currentDraft: {
        prefix: 'Om Sakthi',
        title: 'Staff Notice',
        heading: 'Staff Notice',
        body: 'All staff are requested to assemble.',
        footer: 'Adhiparasakthi Hospitals',
      },
      hasExistingDraft: true,
      awaitingConfirmation: true,
      userMessage: request,
    });
    assert.equal(res.action, 'show_versions', request);
  }
});

test('buildMatchedSpokenReply replies in English for English speech and Tamil+English mixed for Tamil speech', async () => {
  const enReply = await buildMatchedSpokenReply({
    assistantMessage: 'Would you like to edit this message or proceed?',
    action: 'draft',
    spokenLanguage: 'en',
    awaitingConfirmation: true,
  });
  assert.equal(enReply, 'Would you like to edit this message or proceed?');
  assert.doesNotMatch(enReply, /[\u0B80-\u0BFF]/);

  const enShowVersions = await buildMatchedSpokenReply({
    assistantMessage: 'Here are all saved versions.',
    action: 'show_versions',
    spokenLanguage: 'en',
    hasVersionCards: true,
  });
  assert.match(enShowVersions, /previous template versions/i);
  assert.doesNotMatch(enShowVersions, /[\u0B80-\u0BFF]/);

  const taShowVersions = await buildMatchedSpokenReply({
    assistantMessage: 'Here are all saved versions.',
    action: 'show_versions',
    spokenLanguage: 'ta',
    hasVersionCards: true,
  });
  assert.match(taShowVersions, /[\u0B80-\u0BFF]/);
  assert.match(taShowVersions, /Previous template versions/i);

  const taAdvance = await buildMatchedSpokenReply({
    assistantMessage: 'Proceeding.',
    action: 'advance_to_recipients',
    spokenLanguage: 'ta',
  });
  assert.match(taAdvance, /[\u0B80-\u0BFF]/);
});

test('recipient assistant resolvers handle departments, ordinals, duplicate disambiguation, fuzzy names, and schedules', () => {
  const depts = ['IT', 'ENT', 'Nursing', 'General Medicine', 'House Keeping'];
  assert.equal(resolveDepartmentName('IT department', depts), 'IT');
  assert.equal(resolveDepartmentName('ent', depts), 'ENT');
  assert.equal(resolveDepartmentName('housekeeping', depts), 'House Keeping');
  assert.equal(resolveDepartmentName('gm', depts), 'General Medicine');

  assert.deepEqual(parseOrdinalSelection('choose the first 3 members and 6th member', 10), [1, 2, 3, 6]);
  assert.deepEqual(parseOrdinalSelection('last 2', 7), [6, 7]);

  const candidates = [
    {
      employeeId: 'EMP60473',
      selectionNumber: 10,
      name: 'Shreya S',
      department: 'IT',
      designation: 'Developer',
      whatsappNumber: '9551234567',
      normalizedPhone: '+919551234567',
      maskedNumber: '955****567',
    },
    {
      employeeId: 'EMP60488',
      selectionNumber: 11,
      name: 'Shreya R',
      department: 'IT',
      designation: 'Analyst',
      whatsappNumber: '9840011223',
      normalizedPhone: '+919840011223',
      maskedNumber: '984****223',
    },
    {
      employeeId: 'EMP60501',
      selectionNumber: 12,
      name: 'Nandha Kumar',
      department: 'IT',
      designation: 'SysAdmin',
      whatsappNumber: '9887766554',
      normalizedPhone: '+919887766554',
      maskedNumber: '988****554',
    },
  ];

  assert.equal(matchEmployeesByIdentifier(candidates, 'Shreya').length, 2);
  assert.equal(matchEmployeesByIdentifier(candidates, 'she has phone number start from 955')[0]?.employeeId, 'EMP60473');
  assert.equal(matchEmployeesByIdentifier(candidates, 'she has initial S')[0]?.employeeId, 'EMP60473');
  assert.equal(matchEmployeesByIdentifier(candidates, 'employee number 60488')[0]?.employeeId, 'EMP60488');
  assert.equal(matchEmployeesByIdentifier(candidates, 'nadtha kumar')[0]?.employeeId, 'EMP60501');

  const realLikeCandidates = [
    ...candidates,
    {
      employeeId: '60262',
      selectionNumber: 420,
      name: 'Mr Manivel Rasankam',
      department: 'Information Technology',
      designation: 'L1 Support Engineer',
      whatsappNumber: '+918072758256',
      normalizedPhone: '+918072758256',
      maskedNumber: '+91 ••••• 8256',
    },
    {
      employeeId: '60488_REAL',
      selectionNumber: 402,
      name: 'Mr Sethumathavan K P',
      department: 'Human Resources',
      designation: 'Junior Assistant',
      whatsappNumber: '+918300836939',
      normalizedPhone: '+918300836939',
      maskedNumber: '+91 ••••• 6939',
    },
    {
      employeeId: '60511',
      selectionNumber: 925,
      name: 'Ms Oviyadharshini R',
      department: 'Operation',
      designation: 'Guest Relation Executive',
      whatsappNumber: '+918925497326',
      normalizedPhone: '+918925497326',
      maskedNumber: '+91 ••••• 7326',
    },
  ];
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Manivel Rasakkan Rasakkanam')[0]?.employeeId, '60262');
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Sethu Madhavan')[0]?.employeeId, '60488_REAL');
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Oviya Darshini')[0]?.employeeId, '60511');
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Rasankam')[0]?.employeeId, '60262');
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Manivel')[0]?.employeeId, '60262');
  assert.equal(matchEmployeesByIdentifier(realLikeCandidates, 'Oviyadharshini')[0]?.employeeId, '60511');
  assert.deepEqual(splitMemberQueries(['Sethu Madhavan from HR department.']), ['Sethu Madhavan']);

  assert.deepEqual(splitMemberQueries(['only Priya and Rajesh from that list']), ['Priya', 'Rajesh']);
  assert.deepEqual(splitMemberQueries(['Priya, Rajesh, and Karthik']), ['Priya', 'Rajesh', 'Karthik']);
  assert.deepEqual(splitMemberQueries(['these 2 members Priya and Rajesh']), ['Priya', 'Rajesh']);
  assert.deepEqual(splitMemberQueries(['Nandha Kumar']), ['Nandha Kumar']);

  const originalNow = Settings.now;
  const fixedNow = new Date('2026-12-05T06:00:00Z');
  Settings.now = () => fixedNow.getTime();
  try {
    const sched = resolveScheduleDateTimeText('tomorrow at 10:30 AM', fixedNow);
    assert.equal(sched.valid, true);
    assert.equal(sched.date, '2026-12-06');
    assert.equal(sched.time, '10:30');

    const dateOnly = resolveScheduleDateTimeText('tomorrow', fixedNow);
    assert.equal(dateOnly.valid, false);
    assert.equal(dateOnly.missing, 'time');
  } finally {
    Settings.now = originalNow;
  }
});
