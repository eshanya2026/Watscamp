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
  isPureAffirmativeReply,
  normalizeDraftEnglish,
} from '../services/ai/aiService.js';
import { applyMessageFormatting } from '../services/ai/messageFormatting.js';
import { buildWhatsAppTemplateText, compileMessageText, computeMessageContentHash, getUtilityTemplateState } from '../services/wati/watiAdapter.js';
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

test('isPureAffirmativeReply only triggers on pure confirmation without edit instructions', () => {
  assert.equal(isPureAffirmativeReply('OK'), true);
  assert.equal(isPureAffirmativeReply('yes'), true);
  assert.equal(isPureAffirmativeReply('proceed'), true);
  assert.equal(isPureAffirmativeReply('OK, change the venue to the seminar hall'), false);
  assert.equal(isPureAffirmativeReply('Yes please add 4 PM'), false);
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
