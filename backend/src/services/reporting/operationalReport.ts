import { DateTime } from 'luxon';
import { CAMPAIGN_RULES } from '../../config/rules.js';
import { CampaignModel } from '../../models/Campaign.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { CampaignDraftModel } from '../../models/CampaignDraft.js';
import { RunRecipientModel } from '../../models/RunRecipient.js';
import { InboundReplyModel } from '../../models/InboundReply.js';
import { UserModel } from '../../models/User.js';
import { formatIstDisplay, resolveDateRange } from '../../utils/timezone.js';
import type { ReportQuerySpec } from '../ai/aiService.js';
import type { ReportQaResponse } from './reportQaService.js';
import { questionPeriod, runStatesIn } from './operationalPlan.js';

type Row = Record<string, string | number>;
type Campaign = { campaignId: string; title: string };

export async function operationalReport(question: string, spec: ReportQuerySpec, selected?: Campaign): Promise<ReportQaResponse> {
  const explicit = questionPeriod(question);
  const all = spec.allTime ?? (spec.dateRangePreset === 'this_month' && explicit.allTime === true);
  const range = resolveDateRange({ range: spec.dateRangePreset, from: spec.customFrom, to: spec.customTo });
  const dates = all ? undefined : { $gte: range.startUtc, $lte: range.endUtc };
  const period = all ? 'All dates' : range.label;
  const filters = [all ? period : `${period} (${range.fromDate} to ${range.toDate}, ${range.timezone})`];
  function result(answer: string, rows: Row[] = [], clarify = false, available = true): ReportQaResponse {
    return {
      question, answer, needsClarification: clarify, dataAvailable: available && !clarify,
      clarificationQuestion: clarify ? answer : undefined, interpretedFilters: filters,
      interpretedPeriod: { label: period, fromDate: all ? '' : range.fromDate, toDate: all ? '' : range.toDate, timezone: range.timezone },
      tablePreview: rows, providerUsed: 'database', isDemoResponse: false
    };
  }
  let campaign = selected;
  const search = spec.campaignSearch?.trim() || question.match(/["“]([^"”]+)["”]/)?.[1];
  if (!campaign) {
    const titles = await CampaignModel.find({ deletedAt: null }).select('campaignId title').lean();
    const text = (search || question).toLowerCase();
    const exact = titles.filter(c => [c.title, c.campaignId].some(value => value.toLowerCase() === text));
    let matches = exact.length ? exact : titles.filter(c => search
      ? c.title.toLowerCase().includes(text)
      : text.includes(c.campaignId.toLowerCase()) || (c.title.trim() && text.includes(c.title.toLowerCase())));
    if (!matches.length) {
      const tokens = text
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length >= 3 && !['campaign', 'campaigns', 'report', 'this', 'that', 'the', 'for', 'with'].includes(t));
      if (tokens.length > 0) {
        matches = titles.filter(c => tokens.every(t => c.title.toLowerCase().includes(t)));
        if (!matches.length) {
          matches = titles.filter(c => tokens.some(t => c.title.toLowerCase().includes(t)));
        }
      }
    }
    if (matches.length > 1) return result('Several campaigns match. Select one in the campaign filter and ask again.', matches.map(c => ({ Campaign: c.title, ID: c.campaignId })), true);
    campaign = matches[0];
    if (!campaign && (search || /(?:for|of|in)\s+(?:the\s+)?(?!all\b|any\b|every\b|campaigns?\b|this month|last month)[\w -]+?\s+campaign\b|(?:for|in) campaign\s+(?!this|last|yesterday|today)\w/i.test(question) || /\b(this|that|particular|specific|named|called) campaign\b|campaign (?:named|called|id)\b/i.test(question))) {
      return result('Select the campaign in the report filter or give its exact title or ID.', [], true);
    }
  } else if (search) {
    const cleanSearch = search.toLowerCase().replace(/\bcampaigns?\b/g, '').trim();
    if (
      cleanSearch &&
      !campaign.title.toLowerCase().includes(cleanSearch) &&
      campaign.campaignId.toLowerCase() !== cleanSearch
    ) {
      return result('The question names a different campaign from the selected filter. Select the intended campaign and ask again.', [], true);
    }
  }
  const scope = campaign ? { campaignId: campaign.campaignId } : {};
  if (campaign) filters.push(`Campaign: ${campaign.title}`);
  const explicitDeptMention = /\b(?:dept|department)\b/i.test(question);
  const effectiveDept =
    spec.department &&
    campaign &&
    !explicitDeptMention &&
    campaign.title.toLowerCase().includes(spec.department.toLowerCase())
      ? undefined
      : spec.department;
  const dept = effectiveDept ? { departmentSnapshot: effectiveDept } : {};
  if (effectiveDept) {
    filters.push(`Recipient department: ${effectiveDept}`);
    if (!['campaign_delivery', 'reply_people', 'read_people', 'read_every_message', 'recipient_departments'].includes(spec.intent)) {
      return result('This report has no recipient-department breakdown. Ask about deliveries, reads or replies for the department.', [], false, false);
    }
  }

  if (spec.intent === 'recipient_departments' && /\b(send|sent|sending)\b/i.test(question)) {
    const sent = await operationalReport(question, { ...spec, intent: 'sender_departments' }, campaign);
    const received = await operationalReport('Receiving departments', { ...spec, intent: 'recipient_departments' }, campaign);
    const rows = [...(sent.tablePreview || []).map(row => ({ Direction: 'Sending', ...row })),
    ...(received.tablePreview || []).map(row => ({ Direction: 'Receiving', ...row }))];
    return result(sent.answer + ' ' + received.answer, rows);
  }

  if (spec.intent === 'sender_departments') {
    const rows = await CampaignRunModel.aggregate([
      { $match: { ...scope, status: { $in: CAMPAIGN_RULES.dispatchRules.launchedRunStatusesForReporting }, actualStartedAt: dates || { $type: 'date' } } },
      { $group: { _id: { department: { $ifNull: ['$senderDepartment', null] }, campaign: '$campaignId' } } },
      { $group: { _id: '$_id.department', Campaigns: { $sum: 1 } } }, { $sort: { Campaigns: -1, _id: 1 } },
    ]);
    const ranked = rows.filter(r => r._id);
    const missing = rows.find(r => !r._id)?.Campaigns || 0;
    const answer = ranked.length ? `${ranked.filter(r => r.Campaigns === ranked[0].Campaigns).map(r => r._id).join(', ')} led among recorded sending departments with ${ranked[0].Campaigns} distinct campaigns.` : 'No sending department was recorded for a launched campaign in this scope.';
    return result(answer + (missing ? ` ${missing} campaigns have runs without a recorded sending department.` : ''), ranked.map(r => ({ Department: r._id, Campaigns: r.Campaigns })), false, ranked.length > 0);
  }

  if (spec.intent === 'launched_campaigns') {
    const runs = await CampaignRunModel.find({ ...scope, status: { $in: CAMPAIGN_RULES.dispatchRules.launchedRunStatusesForReporting }, actualStartedAt: dates || { $type: 'date' } })
      .select('runId title actualStartedAt').sort({ actualStartedAt: -1 }).lean();
    return result(`${runs.length} launched campaign runs.`, runs.map(r => ({ Campaign: r.title, Run: r.runId, Launched: formatIstDisplay(r.actualStartedAt) })));
  }

  if (spec.intent === 'campaign_months') {
    const counts = await CampaignModel.aggregate<{ _id: string; Campaigns: number }>([
      { $match: { ...scope, deletedAt: null, ...(dates && { createdAt: dates }) } },
      { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: range.timezone } }, Campaigns: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);
    const byMonth = new Map(counts.map(row => [row._id, row.Campaigns]));
    const rows: Row[] = [];
    let month = DateTime.fromISO(dates ? range.fromDate : counts[0]?._id || range.fromDate, { zone: range.timezone }).startOf('month');
    const end = DateTime.fromISO(dates ? range.toDate : DateTime.now().setZone(range.timezone).toISODate()!, { zone: range.timezone });
    while (month <= end) {
      const key = month.toFormat('yyyy-MM');
      rows.push({ Month: key, Campaigns: byMonth.get(key) || 0 });
      month = month.plus({ months: 1 });
    }
    return result(`${counts.reduce((n, row) => n + row.Campaigns, 0)} campaigns created across the months shown.`, rows);
  }

  if (spec.intent === 'campaign_list' || spec.intent === 'creator_ranking') {
    const query = { ...scope, deletedAt: null, ...(dates && { createdAt: dates }) };
    if (spec.intent === 'creator_ranking') {
      const [counts, accounts] = await Promise.all([
        CampaignModel.aggregate<{ _id: string; count: number }>([{ $match: query }, { $group: { _id: '$createdBy.userId', count: { $sum: 1 } } }]),
        UserModel.find({ userId: { $in: ['u-1', 'u-hr', 'u-ms', 'u-md'] } }).select('userId name role').lean(),
      ]);
      const rows = accounts.map(u => ({ Login: u.name, Role: u.role, Campaigns: counts.find(c => c._id === u.userId)?.count || 0 }))
        .sort((a, b) => b.Campaigns - a.Campaigns || a.Login.localeCompare(b.Login));
      const top = rows[0]?.Campaigns || 0;
      return result(top ? `${rows.filter(r => r.Campaigns === top).map(r => r.Login).join(', ')} led with ${top} campaigns created.` : 'The staff logins created 0 campaigns in this period.', rows);
    }
    const campaigns = await CampaignModel.find(query).select('title campaignId createdAt createdBy.name').sort({ createdAt: -1 }).lean();
    return result(`${campaigns.length} campaigns created.`, campaigns.map(c => ({ Campaign: c.title, ID: c.campaignId, Created: formatIstDisplay(c.createdAt), Creator: c.createdBy.name })));
  }

  if (spec.intent === 'campaign_status' || spec.intent === 'campaign_details') {
    const states = spec.intent === 'campaign_status' ? runStatesIn(question) : [];
    // A run counts for the period if anything happened to it then: created, scheduled, launched or finished.
    const inPeriod = dates ? { $or: ['createdAt', 'requestedSendAt', 'actualStartedAt', 'completedAt'].map(field => ({ [field]: dates })) } : {};
    const runs = await CampaignRunModel.find({ ...scope, ...inPeriod, ...(states.length && { status: { $in: states } }) })
      .select('campaignId runId title status requestedSendAt actualStartedAt completedAt confirmedBy.name metrics actionableError holdReason createdAt')
      .sort({ createdAt: -1 }).limit(200).lean();
    const row = (r: typeof runs[number]): Row => ({
      Campaign: r.title, Status: r.status,
      Scheduled: formatIstDisplay(r.requestedSendAt), Launched: formatIstDisplay(r.actualStartedAt), Completed: formatIstDisplay(r.completedAt),
      Sent: r.metrics?.sentCount ?? 0, Delivered: r.metrics?.deliveredCount ?? 0, Read: r.metrics?.readCount ?? 0,
      Failed: r.metrics?.failedCount ?? 0, Replies: r.metrics?.replyCount ?? 0, 'Confirmed by': r.confirmedBy?.name || '—',
    });
    const names = (list: typeof runs) => list.slice(0, 5).map(r => `"${r.title}"`).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');

    if (spec.intent === 'campaign_status') {
      if (states.length) {
        const label = states.map(s => s.toLowerCase()).join(' or ');
        return result(runs.length
          ? `${runs.length} campaign run${runs.length === 1 ? ' is' : 's are'} ${label}: ${names(runs)}.`
          : `No campaign runs are ${label} ${all ? 'yet' : 'in this period'}.`, runs.map(row), false, runs.length > 0);
      }
      const byStatus = new Map<string, number>();
      for (const r of runs) byStatus.set(r.status, (byStatus.get(r.status) || 0) + 1);
      const summary = [...byStatus].sort((a, b) => b[1] - a[1]).map(([status, n]) => `${n} ${status.toLowerCase()}`).join(', ');
      return result(runs.length ? `Campaign run status: ${summary}.` : 'No campaign runs in this period.', runs.map(row), false, runs.length > 0);
    }

    // campaign_details
    if (!campaign) {
      const latest = new Map<string, typeof runs[number]>();
      for (const r of runs) if (!latest.has(r.campaignId)) latest.set(r.campaignId, r);
      const list = [...latest.values()];
      return result(list.length
        ? `Latest run of ${list.length} campaign${list.length === 1 ? '' : 's'}. Select a campaign or name it for its full details.`
        : 'No campaign runs in this period.', list.map(row), false, list.length > 0);
    }
    const info = await CampaignModel.findOne({ campaignId: campaign.campaignId }).select('title createdAt createdBy.name').lean();
    const latest = runs[0];
    const created = info ? `created by ${info.createdBy?.name || 'unknown'} on ${formatIstDisplay(info.createdAt)}` : 'creation details unavailable';
    if (!latest) return result(`"${campaign.title}" was ${created}. It has no runs ${all ? 'yet' : 'in this period'}.`, [], false, !!info);
    const m = latest.metrics || { totalDestinations: 0, sentCount: 0, deliveredCount: 0, readCount: 0, failedCount: 0, replyCount: 0 };
    const when = latest.completedAt ? `finished ${formatIstDisplay(latest.completedAt)}`
      : latest.actualStartedAt ? `launched ${formatIstDisplay(latest.actualStartedAt)}` : `scheduled for ${formatIstDisplay(latest.requestedSendAt)}`;
    const issue = latest.actionableError ? ` Note: ${latest.actionableError}` : latest.holdReason === 'awaiting_template_approval' ? ' It is waiting for template approval.' : '';
    return result(`"${campaign.title}" was ${created}. Latest run is ${latest.status} (${when}): ${m.totalDestinations} recipients, ${m.sentCount} sent, ${m.deliveredCount} delivered, ${m.readCount} read, ${m.failedCount} failed, ${m.replyCount} replies.${runs.length > 1 ? ` ${runs.length} runs in total.` : ''}${issue}`,
      runs.map(row));
  }

  if (spec.intent === 'live_runs' || spec.intent === 'scheduled_runs') {
    const live = spec.intent === 'live_runs';
    const field = live ? 'actualStartedAt' : 'requestedSendAt';
    const runs = await CampaignRunModel.find({ ...scope, status: live ? 'Sending' : 'Scheduled', ...(dates && { [field]: dates }) })
      .select('title runId status requestedSendAt actualStartedAt').sort({ [field]: 1 }).lean();
    return result(`${runs.length} campaign runs currently ${live ? 'sending' : 'scheduled'}.`, runs.map(r => ({
      Campaign: r.title, Run: r.runId, Status: r.status, [live ? 'Started' : 'Scheduled for']: formatIstDisplay(r[field])
    })));
  }

  if (spec.intent === 'reply_people') {
    const replies = await InboundReplyModel.find({
      ...scope,
      ...dept,
      attributionStatus: 'attributed',
      ...(dates && { repliedAt: dates }),
    })
      .sort({ repliedAt: -1 })
      .limit(50)
      .select('employeeId employeeName senderName departmentSnapshot replyText repliedAt')
      .lean();

    if (!replies.length) {
      return result(
        `No attributed replies were received${campaign ? ` for "${campaign.title}"` : ''} in this period.`,
        []
      );
    }

    const uniquePeople = new Set(replies.map((r) => r.employeeId || r.employeeName || r.senderName)).size;
    const summaryLines = replies.slice(0, 5).map((r) => {
      const who = r.employeeName || r.senderName || 'Unknown';
      const where = r.departmentSnapshot ? ` (${r.departmentSnapshot})` : '';
      const when = formatIstDisplay(r.repliedAt);
      return `${who}${where} replied "${r.replyText}" at ${when}`;
    });

    const answer = `${uniquePeople} recipient${uniquePeople === 1 ? '' : 's'} replied${
      campaign ? ` to "${campaign.title}"` : ''
    }: ${summaryLines.join('; ')}${replies.length > 5 ? `; and ${replies.length - 5} more` : ''}.`;

    const rows = replies.map((r) => ({
      Employee: r.employeeName || r.senderName || 'Name unavailable',
      Department: r.departmentSnapshot || 'Unknown',
      'Reply Message': r.replyText,
      'Replied At': formatIstDisplay(r.repliedAt),
    }));
    return result(answer, rows);
  }
  if (spec.intent === 'read_people') {
    const rows = await RunRecipientModel.aggregate([
      { $match: { ...scope, ...dept, readAt: dates || { $type: 'date' } } },
      { $sort: { readAt: 1 } },
      { $group: { _id: '$employeeId', Employee: { $last: '$employeeName' }, Department: { $last: '$departmentSnapshot' }, Read: { $sum: 1 }, last: { $last: '$readAt' } } },
      { $sort: { Read: -1, Employee: 1 } },
    ]);
    const [sentTo] = await RunRecipientModel.aggregate([
      { $match: { ...scope, ...dept, sentAt: dates || { $type: 'date' } } },
      { $group: { _id: '$employeeId' } }, { $count: 'n' },
    ]);
    const of = sentTo?.n ? ` of ${sentTo.n} recipients messaged` : '';
    const answer = rows.length
      ? `${rows.length}${of} read ${campaign ? `"${campaign.title}"` : 'campaign messages'}: ${rows.slice(0, 5).map(r => r.Employee || 'Name unavailable').join(', ')}${rows.length > 5 ? ` and ${rows.length - 5} more` : ''}. Based on WhatsApp read receipts.`
      : `No recipients have a read receipt${campaign ? ` for "${campaign.title}"` : ''} in this period.`;
    return result(answer, rows.map(r => ({
      Employee: r.Employee || 'Name unavailable', Department: r.Department || 'Unknown', 'Messages read': r.Read, 'Last read': formatIstDisplay(r.last),
    })), false, rows.length > 0);
  }
  if (spec.intent === 'read_every_message') {
    const [totals] = await RunRecipientModel.aggregate([
      { $match: { ...scope, ...dept, sentAt: dates || { $type: 'date' } } },
      { $group: { _id: '$employeeId', sent: { $sum: 1 }, read: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$readAt', null] }, null] }, 1, 0] } } } },
      { $group: { _id: null, recipients: { $sum: 1 }, allRead: { $sum: { $cond: [{ $eq: ['$sent', '$read'] }, 1, 0] } } } }
    ]);
    return result(`${totals?.allRead || 0} of ${totals?.recipients || 0} recipients have read receipts for every message sent to them in this scope.`);
  }
  if (spec.intent === 'recipient_departments') {
    const messages = /messages?/i.test(question) && !/campaign/i.test(question);
    const unit = messages ? 'messages' : 'distinct campaigns';
    const rows = await RunRecipientModel.aggregate([
      { $match: { ...scope, ...dept, deliveredAt: dates || { $type: 'date' } } },
      { $group: { _id: { department: '$departmentSnapshot', campaign: messages ? '$recipientRecordId' : '$campaignId' } } },
      { $group: { _id: '$_id.department', Campaigns: { $sum: 1 } } }, { $sort: { Campaigns: -1, _id: 1 } },
      { $project: { _id: 0, Department: '$_id', Campaigns: 1 } }
    ]);
    return result(rows.length ? `${rows.filter(r => r.Campaigns === rows[0].Campaigns).map(r => r.Department).join(', ')} received the most ${unit} (${rows[0].Campaigns}).` : 'No deliveries were recorded.', rows.map(r => ({ Department: r.Department, [messages ? 'Messages' : 'Campaigns']: r.Campaigns })));
  }
  if (spec.intent === 'campaign_delivery') {
    const [sent, delivered, read, failed, replies] = await Promise.all([
      ...['sentAt', 'deliveredAt', 'readAt', 'failedAt'].map(field => RunRecipientModel.countDocuments({ ...scope, ...dept, [field]: dates || { $type: 'date' } })),
      InboundReplyModel.countDocuments({ ...scope, ...dept, attributionStatus: 'attributed', repliedAt: dates || { $type: 'date' } })
    ]);
    return result(`${sent} sent, ${delivered} delivered, ${read} read, ${failed} failed, and ${replies} attributed replies. Each count uses its event date.`,
      [{ Sent: sent, Delivered: delivered, Read: read, Failed: failed, Replies: replies }]);
  }

  if (!campaign) return result('Select a campaign or give its exact title to inspect its creation history.', [], true);
  if (spec.intent === 'recipient_assistant_usage') {
    const drafts = await CampaignDraftModel.find(scope).select('draftId recipientChatMessages.role recipientChatMessages.createdAt').lean();
    const rows: Row[] = [];
    let total = 0;
    for (const draft of drafts) {
      const turns = (draft.recipientChatMessages || []).filter(m => m.role === 'user')
        .map(m => new Date(m.createdAt).getTime()).filter(t => Number.isFinite(t) && (!dates || (t >= +dates.$gte && t <= +dates.$lte))).sort((a, b) => a - b);
      if (!turns.length) continue;
      total += turns.length;
      rows.push({
        Draft: draft.draftId, Commands: turns.length, First: formatIstDisplay(new Date(turns[0])),
        Last: formatIstDisplay(new Date(turns[turns.length - 1])), 'Elapsed seconds': (turns[turns.length - 1] - turns[0]) / 1000
      });
    }
    return result(`${total} recorded recipient-assistant commands. Elapsed time spans the first and last command in each draft and includes idle time.`, rows);
  }
  if (spec.intent === 'creation_duration') {
    const [created, first] = await Promise.all([
      CampaignModel.findOne(scope).select('createdAt').lean(),
      CampaignRunModel.findOne(scope).sort({ confirmedAt: 1 }).select('confirmedAt').lean(),
    ]);
    if (!created || !first?.confirmedAt) return result('No first run confirmation is recorded for this campaign.', [], false, false);
    if (dates && (first.confirmedAt < dates.$gte || first.confirmedAt > dates.$lte)) return result('The first confirmation falls outside this period.');
    const seconds = Math.round((first.confirmedAt.getTime() - created.createdAt.getTime()) / 1000);
    return result(`Elapsed time from campaign creation to first run confirmation was ${Math.floor(seconds / 60)} min ${seconds % 60} sec, including idle time. Active editing time is unavailable.`,
      [{ Created: formatIstDisplay(created.createdAt), Confirmed: formatIstDisplay(first.confirmedAt) }]);
  }
  const drafts = await CampaignDraftModel.find(scope).select('draftId draftVersions firstRecipientStepAt tracksRecipientStep').lean();
  const editors = await UserModel.find({}).select('userId name role').lean();
  const editor = editors.find(user => [user.name, user.role, user.userId].some(label =>
    question.toLowerCase().split(/[^a-z0-9-]+/).includes(label.toLowerCase()) ||
    (label.includes(' ') && question.toLowerCase().includes(label.toLowerCase()))));
  if (editor) filters.push(`Editor: ${editor.name}`);
  let unattributed = 0;
  const beforeProceeding = /before|prior to|proceed/i.test(question);
  const rows: Row[] = [];
  let history = false;
  let missingBoundary = false;
  for (const draft of drafts) {
    const versions = draft.draftVersions || [];
    if (beforeProceeding && !draft.firstRecipientStepAt && !draft.tracksRecipientStep) { missingBoundary = true; continue; }
    if (versions.length) history = true;
    for (let i = 1; i < versions.length; i++) {
      const previous = versions[i - 1], next = versions[i];
      const at = new Date(next.createdAt);
      if ((dates && (at < dates.$gte || at > dates.$lte)) || (beforeProceeding && draft.firstRecipientStepAt && at > draft.firstRecipientStepAt)) continue;
      const fields = (['prefix', 'title', 'heading', 'body', 'footer'] as const).filter(field => (previous[field] || '') !== (next[field] || ''));
      if (editor && next.editorId !== editor.userId) {
        if (fields.length && !next.editorId) unattributed++;
        continue;
      }
      if (fields.length) rows.push({
        Draft: draft.draftId, Version: next.versionNumber, Editor: next.editorName || 'Not recorded', When: formatIstDisplay(at), Source: next.source,
        Changes: fields.map(f => `${f}: ${previous[f] || '(empty)'} → ${next[f] || '(empty)'}`).join('\n')
      });
    }
  }
  return result(history ? `${rows.length} recorded template edits${beforeProceeding ? ' before recipient selection' : ''}, excluding initial versions.${editor ? ' Editor: ' + editor.name + '.' : ''}${unattributed ? ' ' + unattributed + ' edits have no recorded editor.' : ''}${missingBoundary ? ' Some drafts have no recorded recipient-step timestamp.' : ''}` :
    missingBoundary ? 'The first recipient-selection timestamp is unavailable for this draft. Ask for all recorded template changes.' : 'No saved template version history is available.', rows, false, history);
}
