import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DateTime } from 'luxon';
import mongoose from 'mongoose';
import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import apiRoutes from '../routes/apiRoutes.js';
import { signAuthToken } from '../middleware/auth.js';
import { CampaignDraftModel } from '../models/CampaignDraft.js';
import { ENV } from '../config/env.js';
import { operationalIntent, questionPeriod } from '../services/reporting/operationalPlan.js';
import { answerReportQuestion } from '../services/reporting/reportQaService.js';

test('report questions distinguish calendar months, current runs, people and messages', () => {
  const now = DateTime.fromISO('2026-01-01T00:05:00', { zone: 'Asia/Kolkata' });
  assert.deepEqual(questionPeriod('two months ago', now), {
    dateRangePreset: 'custom', customFrom: '2025-11-01', customTo: '2025-11-30',
  });
  assert.equal(questionPeriod('before month', now).dateRangePreset, 'last_month');
  assert.equal(operationalIntent('How many user as seen all the message?'), 'read_every_message');
  assert.equal(operationalIntent('Which login user has created more campaigns?'), 'creator_ranking');
  assert.equal(operationalIntent('who are all have replied for the campaign message'), 'reply_people');
  assert.equal(operationalIntent('which department sent more campaigns?'), 'sender_departments');
  assert.equal(operationalIntent('which dept received more campaigns?'), 'recipient_departments');
  assert.equal(operationalIntent('who as read that message'), 'read_people');
  assert.equal(operationalIntent('which user asd read the campiagn'), 'read_people');
  assert.equal(operationalIntent('how many users have read this campaign?'), 'read_people');
  assert.equal(operationalIntent('How many messages were read?'), 'campaign_delivery');
  assert.equal(operationalIntent('what campaign is completed now'), 'campaign_status');
  assert.equal(operationalIntent('which campaign failed'), 'campaign_status');
  assert.equal(operationalIntent('status of all campaigns'), 'campaign_status');
  assert.equal(operationalIntent('what campaign is scheduled'), 'scheduled_runs');
  assert.equal(operationalIntent('show details of Quality Meeting campaign'), 'campaign_details');
  assert.equal(operationalIntent('which campaigns are running now'), 'live_runs');
  assert.equal(operationalIntent('How many failed messages for "Fire drill"?'), 'campaign_delivery');
});

// REPORT_TEST_MONGO_URI points to a test server. Every run uses a new disposable database.
test('report answers come from scoped campaign, receipt, reply and draft records', {
  skip: !process.env.REPORT_TEST_MONGO_URI,
}, async () => {
  await mongoose.connect(process.env.REPORT_TEST_MONGO_URI!, { dbName: 'report_test_' + randomUUID().replaceAll('-', '') });
  const db = mongoose.connection.db!;
  const keys = { GEMINI_API_KEY: ENV.GEMINI_API_KEY, GROQ_API_KEY: ENV.GROQ_API_KEY };
  Object.assign(ENV, { GEMINI_API_KEY: '', GROQ_API_KEY: '' });
  try {
    const now = DateTime.now().setZone('Asia/Kolkata');
    const day = now.minus({ days: 1 }).startOf('day').plus({ hours: 10 }).toJSDate();
    const prev = now.minus({ months: 1 }).startOf('month').toJSDate();
    const selected = { campaignId: 'c1', title: 'Fire drill' };
    await db.collection('campaigns').insertMany([
      { ...selected, createdAt: day, createdBy: { userId: 'u-hr', name: 'HR lead' } },
      { campaignId: 'c2', title: 'Other notice', createdAt: prev, createdBy: { userId: 'u-md', name: 'MD lead' } },
    ]);
    await db.collection('users').insertMany([
      { userId: 'u-hr', name: 'HR lead', role: 'HR', email: 'hr@test.invalid' },
      { userId: 'u-md', name: 'MD lead', role: 'MD', email: 'md@test.invalid' },
    ]);
    await db.collection('campaignruns').insertMany([
      { ...selected, runId: 'r1', status: 'Sending', actualStartedAt: day, confirmedAt: new Date(+day + 120000), senderDepartment: 'HR' },
      { campaignId: 'c2', title: 'Other notice', runId: 'r2', status: 'Scheduled', requestedSendAt: now.plus({ months: 2 }).toJSDate() },
    ]);
    await db.collection('runrecipients').insertMany([
      ...['a', 'a', 'b'].map((employeeId, i) => ({
        campaignId: 'c1', runId: 'r' + i, employeeId, recipientRecordId: 'rr' + i, localMessageId: 'm' + i, normalizedPhone: 'p' + i,
        departmentSnapshot: 'Nursing', sentAt: day, deliveredAt: day, ...(i !== 1 && { readAt: day })
      })),
      { campaignId: 'c1', employeeId: 'd', runId: 'rf', recipientRecordId: 'rf', localMessageId: 'bad', normalizedPhone: 'bad', failedAt: day },
      { campaignId: 'c2', employeeId: 'd', runId: 'rf2', recipientRecordId: 'rf2', localMessageId: 'bad2', normalizedPhone: 'bad2', failedAt: day },
    ]);
    await db.collection('inboundreplies').insertMany(['attributed', 'attributed', 'unattributed'].map((attributionStatus, i) => ({
      campaignId: 'c1', employeeId: 'a', employeeName: 'Staff A', departmentSnapshot: 'Nursing', replyId: 'rep' + i, providerMessageId: 'p' + i, attributionStatus, repliedAt: day
    })));
    await db.collection('campaigndrafts').insertOne({
      draftId: 'd1', campaignId: 'c1', firstRecipientStepAt: new Date(+day + 10000),
      draftVersions: ['First text', 'Updated text', 'Later text'].map((body, i) => ({ body, versionNumber: i + 1, source: 'manual_edit', editorName: 'HR lead', createdAt: new Date(+day + i * 10000).toISOString() }))
    });
    const ask = answerReportQuestion;
    assert.equal((await ask('List yesterday campaigns')).tablePreview?.length, 1);
    assert.match((await ask('Which campaign is scheduled?')).answer, /1 campaign runs/);
    assert.match((await ask('Which campaign is live?')).answer, /1 campaign runs/);
    assert.match((await ask('Which campaign is completed?')).answer, /No campaign runs are completed/);
    assert.match((await ask('Status of all campaigns')).answer, /1 sending, 1 scheduled|1 scheduled, 1 sending/);
    const details = await ask('Show details of the Fire drill campaign');
    assert.match(details.answer, /"Fire drill" was created by HR lead/);
    assert.match(details.answer, /Latest run is Sending/);
    assert.match((await ask('Which login created more campaigns?')).answer, /HR lead, MD lead led/);
    assert.equal((await ask('How many failed messages for "Fire drill"?')).tablePreview?.[0].Failed, 1);
    assert.equal((await ask('How many failed messages for "Unknown"?')).needsClarification, true);
    assert.match((await ask('How many users have seen all the messages?', selected)).answer, /1 of 2/);
    assert.equal((await ask('Who replied to this campaign?', selected)).tablePreview?.[0].Replies, 2);
    const readers = await ask('Which users read this campaign?', selected);
    assert.deepEqual(readers.tablePreview?.map(r => r['Messages read']), [1, 1]);
    assert.match(readers.answer, /2 of 2 recipients messaged read "Fire drill"/);
    assert.equal((await ask('Which department received more campaigns?')).tablePreview?.[0].Campaigns, 1);
    assert.equal((await ask('Which department sent more campaigns?')).tablePreview?.[0].Department, 'HR');
    assert.match((await ask('How long did creating this campaign take?', selected)).answer, /2 min 0 sec/);
    const edits = await ask('What template edits were made before proceeding?', selected);
    assert.match(edits.answer, /1 recorded template edits/);
    assert.match(String(edits.tablePreview?.[0].Changes), /First text → Updated text/);
    const months = await ask('How many campaigns this month and last month?');
    assert.equal(months.tablePreview?.length, 2);
    assert.equal(months.tablePreview?.reduce((sum, row) => sum + Number(row.Campaigns), 0), 2);
    const login = { userId: 'u-hr', role: 'HR' as const, name: 'HR lead', email: 'hr@test.invalid' };
    const draft = await CampaignDraftModel.create({ campaignId: 'c2', draftId: 'chat', createdBy: login, updatedBy: login, selectedEmployeeIds: ['a'] });
    draft.step = 'recipients';
    await draft.save();
    assert.ok(draft.firstRecipientStepAt);
    const app = express().use(express.json()).use('/api', apiRoutes);
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const post = (path: string, body: object) => fetch(origin + '/api' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + signAuthToken(login) }, body: JSON.stringify(body)
      });
      const report = await post('/reports/ask', { question: 'Who replied?', campaignId: 'c1' });
      assert.equal(report.status, 200);
      assert.equal((await report.json()).tablePreview[0].Employee, 'Staff A');
      const missing = await post('/reports/ask', { question: 'Who replied?', campaignId: 'missing' });
      assert.equal(missing.status, 404);
      const reply = await post('/drafts/chat/recipient-chat', { message: 'Which of the four logins created the most campaigns?' });
      const chat = await reply.json();
      assert.equal(reply.status, 200);
      assert.deepEqual(chat.draft.selectedEmployeeIds, ['a']);
      assert.match(chat.draft.recipientChatMessages.at(-1).content, /HR lead, MD lead led/);
      const usage = await ask('How much time was spent using recipient AI?', { campaignId: 'c2', title: 'Other notice' });
      assert.equal(usage.tablePreview?.[0].Commands, 1);
    } finally {
      server.close();
    }
  } finally {
    Object.assign(ENV, keys);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('report follow-ups reuse the earlier question without an AI provider', async () => {
  const { isReportFollowUp, mergeReportFollowUp, resolveReportFollowUp } = await import('../services/ai/aiService.js');
  assert.equal(isReportFollowUp('What about last month?'), true);
  assert.equal(isReportFollowUp('and for Nursing?'), true);
  assert.equal(isReportFollowUp('Which campaigns are scheduled?'), false);
  assert.equal(mergeReportFollowUp('what about last month?', 'How many messages were read this month?'), 'How many messages were read last month?');
  assert.equal(mergeReportFollowUp('and for Nursing?', 'How many messages failed yesterday?'), 'How many messages failed yesterday for Nursing?');
  const keys = { GEMINI_API_KEY: ENV.GEMINI_API_KEY, GROQ_API_KEY: ENV.GROQ_API_KEY };
  Object.assign(ENV, { GEMINI_API_KEY: '', GROQ_API_KEY: '' });
  try {
    const history = [{ question: 'Which campaigns were launched this week?', answer: '2 campaigns.' }];
    assert.equal(await resolveReportFollowUp('What about last week?', history), 'Which campaigns were launched last week?');
    assert.equal(await resolveReportFollowUp('Which campaigns are scheduled?', history), 'Which campaigns are scheduled?');
    assert.equal(await resolveReportFollowUp('What about last week?', []), 'What about last week?');
  } finally {
    Object.assign(ENV, keys);
  }
});
