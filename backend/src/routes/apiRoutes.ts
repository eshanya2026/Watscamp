import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ENV } from '../config/env.js';
import { CAMPAIGN_RULES, normalizePhoneNumber, redactPhoneForLogs } from '../config/rules.js';
import { authenticate, AuthRequest, signAuthToken } from '../middleware/auth.js';
import { UserModel } from '../models/User.js';
import { EmployeeModel } from '../models/Employee.js';
import { CampaignModel } from '../models/Campaign.js';
import { CampaignDraftModel, DraftVersionSnapshot, ICampaignDraft } from '../models/CampaignDraft.js';
import { MessageVersionModel } from '../models/MessageVersion.js';
import { CampaignRunModel } from '../models/CampaignRun.js';
import { RunRecipientModel } from '../models/RunRecipient.js';
import { ProviderTemplateModel } from '../models/ProviderTemplate.js';
import { WatiApiLogModel } from '../models/WatiApiLog.js';
import { ShortLinkModel } from '../models/ShortLink.js';
import { InboundReplyModel } from '../models/InboundReply.js';
import { AuditLogModel } from '../models/AuditLog.js';
import { UserActivityModel } from '../models/UserActivity.js';
import { recordAuditLog } from '../services/auditService.js';
import { parseSelectionExpression } from '../utils/selectionParser.js';
import { buildEmployeeFilterQuery, resolveAndValidateAudience } from '../services/audienceService.js';
import {
  analyzeManualDraftEditWithAi,
  draftOrReviseCampaignWithAi,
  isPureAffirmativeReply,
} from '../services/ai/aiService.js';
import { applyMessageFormatting } from '../services/ai/messageFormatting.js';
import {
  analyzeUploadedMediaForCampaign,
  classifyMediaKind,
  detectUrlUtilityRisk,
  extractUrlsFromText,
  isDirectMediaUrl,
} from '../services/ai/mediaAnalysisService.js';
import {
  processRecipientAssistantCommand,
  translateTamilToEnglishRecipientCommand,
} from '../services/ai/recipientAssistantService.js';
import { compileMessageText, WatiAdapter } from '../services/wati/watiAdapter.js';
import { WahaAdapter } from '../services/wati/wahaAdapter.js';
import { getDashboardAndReportAnalytics, getLiveMonitorRuns } from '../services/reporting/reportingService.js';
import { isCreatorRanking, questionPeriod } from '../services/reporting/operationalPlan.js';
import { operationalReport } from '../services/reporting/operationalReport.js';
import { answerReportQuestion, ReportUserContext } from '../services/reporting/reportQaService.js';
import { CustomReportSpec, generateCustomReport } from '../services/reporting/customReportService.js';
import {
  buildMatchedSpokenReply,
  detectSpokenLanguage,
  resolveStickyConversationLanguage,
  resolveVoiceProfile,
  synthesizeVoiceReply,
  transcribeVoiceCommand,
  VoiceLanguageMode,
  VoiceTtsProviderChoice,
} from '../services/voice/voiceService.js';
import { formatIstDisplay, parseLocalDateTimeToUtc, resolveDateRange } from '../utils/timezone.js';

const router = Router();
const campaignRunChanges = new Set<string>();
const activeRunStatuses = ['Scheduled', 'Queued', 'Sending'];


async function wakeRustDispatcher(): Promise<void> {
  try {
    await fetch(`${ENV.RUST_DISPATCHER_URL}/internal/dispatch/wake`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Rust polls MongoDB durably on interval; wake is purely an optimization
  }
}

function clearDraftTemplateApproval(draft: ICampaignDraft): void {
  draft.providerTemplateName = undefined;
  draft.providerTemplateStatus = undefined;
  draft.templateSubmittedAt = undefined;
  draft.templateApprovedAt = undefined;
  draft.templateRejectionReason = undefined;
}

function sanitizeUserError(msg?: string): string | undefined {
  if (!msg) return undefined;
  return msg.replace(/\bWATI\b/gi, 'WhatsApp gateway');
}

function recordDraftVersion(
  draft: ICampaignDraft,
  source: DraftVersionSnapshot['source'],
  summary: string,
  editor?: { userId: string; name: string }
): void {
  if (!draft.heading.trim() && !draft.body.trim()) return;
  if (!Array.isArray(draft.draftVersions)) {
    draft.draftVersions = [];
  }
  const latest = draft.draftVersions[draft.draftVersions.length - 1];
  if (
    latest &&
    (latest.prefix || '') === (draft.prefix || '') &&
    latest.title === draft.title &&
    latest.heading === draft.heading &&
    latest.body === draft.body &&
    latest.footer === draft.footer
  ) {
    return;
  }
  draft.draftVersions.push({
    editorId: editor?.userId,
    editorName: editor?.name,
    versionNumber: draft.draftVersions.length + 1,
    revision: draft.canonicalRevision,
    prefix: draft.prefix || '',
    title: draft.title || '',
    heading: draft.heading || '',
    body: draft.body || '',
    footer: draft.footer || '',
    source,
    summary,
    createdAt: new Date().toISOString(),
  });
}

function resolvePublicRequestOrigin(req?: Request): string | undefined {
  if (!req) return undefined;
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!rawHost) return undefined;
  const hostOnly = rawHost.split(':')[0].toLowerCase();
  if (hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '0.0.0.0') return undefined;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return `${proto}://${rawHost}`;
}

async function resolveUrlWarningInDraft(
  draft: ICampaignDraft,
  decision: 'keep' | 'adjust' | 'shorten',
  origin: string,
  user: { userId: string; name: string; email: string; role: string }
): Promise<void> {
  const warning = draft.pendingUrlWarning;
  const resolvedState = decision === 'adjust' ? 'adjusted' : decision === 'shorten' ? 'shortened' : 'kept';

  for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
    if (draft.chatMessages[i].urlWarningOffer && !draft.chatMessages[i].urlWarningOffer!.resolved) {
      draft.chatMessages[i].urlWarningOffer!.resolved = resolvedState;
      break;
    }
  }

  if (decision === 'adjust' && warning?.adjustedSuggestion?.body) {
    draft.body = warning.adjustedSuggestion.body;
    draft.pendingUrlWarning = null;
    draft.canonicalRevision += 1;
    draft.step = 'preview';
    draft.awaitingConfirmation = true;
    clearDraftTemplateApproval(draft);
    recordDraftVersion(draft, 'ai_edit', 'Adjusted for 100% Meta Utility delivery', user);
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'Done — I adjusted your message to 100% Meta Utility-safe wording without external marketing links so Meta won’t block delivery. Ready to proceed?',
      createdAt: new Date().toISOString(),
    });
  } else if (decision === 'shorten' && warning?.urls?.length) {
    const cleanOrigin = origin.replace(/\/+$/, '');
    const createdLinks: Array<{ targetUrl: string; shortUrl: string }> = [];
    for (const rawUrl of warning.urls) {
      const targetUrl = String(rawUrl || '').trim();
      if (!/^https?:\/\//i.test(targetUrl)) continue;
      let existing = await ShortLinkModel.findOne({ campaignId: draft.campaignId, targetUrl });
      if (!existing) {
        const shortCode = crypto.randomBytes(4).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || crypto.randomUUID().slice(0, 6);
        existing = await ShortLinkModel.create({
          shortCode,
          targetUrl,
          campaignId: draft.campaignId,
          draftId: draft.draftId,
          createdBy: { userId: user.userId, name: user.name, email: user.email },
        });
        recordAuditLog({
          user,
          category: 'campaign',
          action: 'SHORTLINK_CREATED',
          resourceType: 'shortlink',
          resourceId: existing.shortCode,
          details: `Created shortlink /s/${existing.shortCode} for ${targetUrl}`,
        });
      }
      const shortUrl = `${cleanOrigin}/s/${existing.shortCode}`;
      createdLinks.push({ targetUrl, shortUrl });
      if (draft.heading) draft.heading = draft.heading.split(targetUrl).join(shortUrl);
      if (draft.body) draft.body = draft.body.split(targetUrl).join(shortUrl);
      if (draft.footer) draft.footer = draft.footer.split(targetUrl).join(shortUrl);
    }
    draft.pendingUrlWarning = null;
    draft.canonicalRevision += 1;
    draft.step = 'preview';
    draft.awaitingConfirmation = true;
    clearDraftTemplateApproval(draft);
    recordDraftVersion(draft, 'ai_edit', 'Shortened campaign URL with click tracking', user);
    const summaryList = createdLinks.map((l) => l.shortUrl).join(', ');
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: createdLinks.length
        ? `Done — replaced with tracked shortlink (${summaryList}). Clicks will be tracked automatically in Reports. Ready to proceed?`
        : 'Understood — keeping the URL/link in your template. Say "proceed" or click Continue whenever you are ready.',
      createdAt: new Date().toISOString(),
    });
  } else {
    draft.pendingUrlWarning = null;
    draft.awaitingConfirmation = true;
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'Understood — keeping the URL/link in your template. Say "proceed" or click Continue whenever you are ready.',
      createdAt: new Date().toISOString(),
    });
  }
}

async function syncOrSubmitDraftTemplate(draft: ICampaignDraft, publicOrigin?: string): Promise<void> {
  if (!draft.body.trim()) return;

  if (draft.providerTemplateName) {
    const synced = await WatiAdapter.syncTemplateStatus(draft.providerTemplateName);
    if (synced) {
      draft.providerTemplateStatus = synced.status;
      draft.templateRejectionReason = synced.rejectionReason;
      if (CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses.includes(synced.status)) {
        draft.templateApprovedAt = synced.reviewedAt || draft.templateApprovedAt || new Date();
      } else {
        draft.templateApprovedAt = undefined;
      }
      return;
    }
  }

  let resolved;
  if (draft.isMessageLocked && draft.sourceMessageVersionId) {
    const ver = await MessageVersionModel.findOne({ versionId: draft.sourceMessageVersionId }).lean();
    if (ver) {
      if (ver.providerTemplateName) {
        const synced = await WatiAdapter.syncTemplateStatus(ver.providerTemplateName);
        if (synced) {
          draft.providerTemplateName = ver.providerTemplateName;
          draft.providerTemplateStatus = synced.status;
          draft.templateSubmittedAt = draft.templateSubmittedAt || new Date();
          draft.templateRejectionReason = synced.rejectionReason;
          draft.templateApprovedAt = CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses.includes(synced.status)
            ? synced.reviewedAt || new Date()
            : undefined;
          return;
        }
      }
      resolved = await WatiAdapter.resolveOrSubmitTemplate({
        prefix: ver.prefix || '',
        title: ver.title,
        heading: ver.heading,
        body: ver.body,
        footer: ver.footer,
        templateMode: ver.templateMode,
        fixedTemplateName: ver.templateMode === 'fixed' ? ver.providerTemplateName : undefined,
        parameters: ver.parameters,
      });
    }
  }

  if (!resolved) {
    resolved = await WatiAdapter.resolveOrSubmitTemplate({
      prefix: draft.prefix || '',
      title: draft.title,
      heading: draft.heading,
      body: draft.body,
      footer: draft.footer,
      templateMode: draft.templateMode,
      fixedTemplateName: draft.fixedTemplateName,
      mediaAttachment: draft.mediaAttachment || null,
      publicOrigin,
      demoSimulatePending: WatiAdapter.isDemoMode(),
      demoApprovalDelayMs: WatiAdapter.isDemoMode() ? 2500 : undefined,
    });
  }

  draft.providerTemplateName = resolved.templateName;
  draft.providerTemplateStatus = resolved.status;
  draft.templateSubmittedAt = draft.templateSubmittedAt || new Date();
  draft.templateRejectionReason = resolved.rejectionReason;
  if (CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses.includes(resolved.status)) {
    draft.templateApprovedAt = new Date();
  } else {
    draft.templateApprovedAt = undefined;
  }
}

// 1. Health & Runtime Mode
router.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'healthy',
    service: 'MAPIMS WhatsApp Campaigns API',
    timezone: ENV.APP_TIMEZONE,
    demoMode: ENV.DEMO_MODE,
    watiMode: ENV.WATI_MODE,
    aiProvider: ENV.AI_PROVIDER,
    rulesVersion: CAMPAIGN_RULES.version,
    time: new Date().toISOString(),
  });
});

// 2. Authentication
router.post('/auth/login', async (req: Request, res: Response) => {
  const { email, password } = req.body as { email?: string; password?: string };
  if (!email || !password) {
    res.status(400).json({ success: false, message: 'Email and password are required.' });
    return;
  }

  const user = await UserModel.findOne({ email: String(email).trim().toLowerCase(), active: true });
  if (!user) {
    res.status(401).json({ success: false, message: 'Invalid administrator credentials.' });
    return;
  }

  const valid = await bcrypt.compare(String(password), user.passwordHash);
  if (!valid) {
    res.status(401).json({ success: false, message: 'Invalid administrator credentials.' });
    return;
  }

  user.lastLogin = new Date();
  await user.save();

  const authUser = {
    userId: user.userId,
    name: user.name,
    email: user.email,
    role: user.role,
  };
  const token = signAuthToken(authUser);

  recordAuditLog({
    user: authUser,
    category: 'auth',
    action: 'USER_LOGIN',
    resourceType: 'Session',
    resourceId: authUser.userId,
    details: `${authUser.name} (${authUser.role}) logged in (${authUser.email}).`,
    ipAddress: req.ip,
  });

  res.json({
    success: true,
    token,
    user: authUser,
    runtime: {
      demoMode: ENV.DEMO_MODE,
      watiMode: ENV.WATI_MODE,
      aiProvider: ENV.AI_PROVIDER,
      timezone: ENV.APP_TIMEZONE,
    },
  });
});

router.post('/auth/logout', authenticate, (req: AuthRequest, res: Response) => {
  if (req.user) {
    recordAuditLog({
      user: req.user,
      category: 'auth',
      action: 'USER_LOGOUT',
      resourceType: 'Session',
      resourceId: req.user.userId,
      details: `${req.user.name} (${req.user.role}) logged out.`,
      ipAddress: req.ip,
    });
  }
  res.json({ success: true });
});

router.post('/auth/change-password', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Authentication required.' });
    return;
  }
  const { currentPassword, newPassword } = req.body as { currentPassword?: string; newPassword?: string };
  if (!currentPassword || !newPassword || newPassword.length < 6) {
    res.status(400).json({ success: false, message: 'Current password and a new password (min 6 characters) are required.' });
    return;
  }
  const user = await UserModel.findOne({ userId: req.user.userId });
  if (!user) {
    res.status(404).json({ success: false, message: 'User account not found.' });
    return;
  }
  const valid = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!valid) {
    res.status(400).json({ success: false, message: 'Current password is incorrect.' });
    return;
  }
  user.passwordHash = await bcrypt.hash(newPassword, 10);
  await user.save();

  recordAuditLog({
    user: req.user,
    category: 'auth',
    action: 'PASSWORD_CHANGED',
    resourceType: 'User',
    resourceId: user.userId,
    details: `${user.name} (${user.role}) changed their own password.`,
    ipAddress: req.ip,
  });

  res.json({ success: true, message: 'Password updated successfully.' });
});

// Super Admin User & Role Management
const USER_ROLES = ['Super Admin', 'HR', 'MS', 'MD'] as const;

router.get('/users', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can manage users.' });
    return;
  }
  const users = await UserModel.find({})
    .select('userId name email role active lastLogin createdAt')
    .sort({ createdAt: 1 })
    .lean();
  res.json({
    success: true,
    users: users.map((u) => ({
      ...u,
      lastLoginIst: u.lastLogin ? formatIstDisplay(u.lastLogin) : 'Never',
    })),
  });
});

router.post('/users', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can create users.' });
    return;
  }
  const { name, email, password, role } = req.body as {
    name?: string;
    email?: string;
    password?: string;
    role?: string;
  };
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName || !cleanEmail || !password || password.length < 6) {
    res.status(400).json({ success: false, message: 'Name, email, and password (min 6 chars) are required.' });
    return;
  }
  if (!USER_ROLES.includes(role as (typeof USER_ROLES)[number])) {
    res.status(400).json({ success: false, message: `Role must be one of: ${USER_ROLES.join(', ')}.` });
    return;
  }
  const exists = await UserModel.exists({ email: cleanEmail });
  if (exists) {
    res.status(409).json({ success: false, message: 'A user with this email already exists.' });
    return;
  }

  const userId = `usr_${crypto.randomUUID().slice(0, 8)}`;
  const passwordHash = await bcrypt.hash(password, 10);
  const created = await UserModel.create({
    userId,
    name: cleanName,
    email: cleanEmail,
    passwordHash,
    role,
    active: true,
  });

  recordAuditLog({
    user: req.user,
    category: 'system',
    action: 'USER_CREATED',
    resourceType: 'User',
    resourceId: userId,
    details: `Created user "${cleanName}" (${cleanEmail}) with role ${role}.`,
    ipAddress: req.ip,
  });

  res.status(201).json({
    success: true,
    user: {
      userId: created.userId,
      name: created.name,
      email: created.email,
      role: created.role,
      active: created.active,
      lastLoginIst: 'Never',
    },
  });
});

router.patch('/users/:userId', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can update users.' });
    return;
  }
  const targetId = String(req.params.userId);
  const target = await UserModel.findOne({ userId: targetId });
  if (!target) {
    res.status(404).json({ success: false, message: 'User not found.' });
    return;
  }

  const { name, role, active, newPassword } = req.body as {
    name?: string;
    role?: string;
    active?: boolean;
    newPassword?: string;
  };

  if (target.userId === req.user.userId && active === false) {
    res.status(400).json({ success: false, message: 'You cannot deactivate your own Super Admin account.' });
    return;
  }

  const changes: string[] = [];
  if (typeof name === 'string' && name.trim() && name.trim() !== target.name) {
    target.name = name.trim();
    changes.push(`name="${target.name}"`);
  }
  if (typeof role === 'string' && USER_ROLES.includes(role as (typeof USER_ROLES)[number]) && role !== target.role) {
    target.role = role as (typeof USER_ROLES)[number];
    changes.push(`role=${target.role}`);
  }
  if (typeof active === 'boolean' && active !== target.active) {
    target.active = active;
    changes.push(`active=${active}`);
  }
  if (typeof newPassword === 'string' && newPassword.trim()) {
    if (newPassword.trim().length < 6) {
      res.status(400).json({ success: false, message: 'New password must be at least 6 characters.' });
      return;
    }
    target.passwordHash = await bcrypt.hash(newPassword.trim(), 10);
    changes.push('password_reset');
  }

  await target.save();

  if (changes.length > 0) {
    recordAuditLog({
      user: req.user,
      category: 'system',
      action: changes.includes('password_reset') ? 'USER_PASSWORD_RESET' : 'USER_UPDATED',
      resourceType: 'User',
      resourceId: target.userId,
      details: `Updated user "${target.name}" (${target.email}): ${changes.join(', ')}.`,
      ipAddress: req.ip,
    });
  }

  res.json({
    success: true,
    user: {
      userId: target.userId,
      name: target.name,
      email: target.email,
      role: target.role,
      active: target.active,
      lastLoginIst: target.lastLogin ? formatIstDisplay(target.lastLogin) : 'Never',
    },
  });
});

router.get('/auth/me', authenticate, (req: AuthRequest, res: Response) => {
  res.json({
    success: true,
    user: req.user,
    runtime: {
      demoMode: ENV.DEMO_MODE,
      watiMode: ENV.WATI_MODE,
      aiProvider: ENV.AI_PROVIDER,
      timezone: ENV.APP_TIMEZONE,
    },
  });
});

// 3. Employee Directory & Recipient Selection
function parseListParam(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  }
  return String(val)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatEmployeeDirectoryRow(e: any) {
  const eligible = e.active && e.consentStatus === 'Opted-In' && e.isValidNumber;
  let eligibilityLabel = 'Eligible';
  if (!e.active) eligibilityLabel = 'Inactive';
  else if (e.consentStatus !== 'Opted-In') eligibilityLabel = e.consentStatus;
  else if (!e.isValidNumber) eligibilityLabel = 'Invalid number';

  return {
    employeeId: e.employeeId,
    selectionNumber: e.selectionNumber,
    name: e.name,
    department: e.department,
    designation: e.designation,
    staffType: e.staffType,
    whatsappNumber: e.whatsappNumber,
    maskedNumber: e.maskedNumber,
    active: e.active,
    consentStatus: e.consentStatus,
    isValidNumber: e.isValidNumber,
    eligible,
    eligibilityLabel,
  };
}

router.get('/employees', authenticate, async (req: AuthRequest, res: Response) => {
  const search = req.query.search ? String(req.query.search) : '';
  const departments = parseListParam(req.query.departments);
  const designations = parseListParam(req.query.designations);
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize || 50)));

  const filterQuery = buildEmployeeFilterQuery({ search, departments, designations });

  const [items, totalMatching, allDepartments, allDesignations, totalDirectoryCount] = await Promise.all([
    EmployeeModel.find(filterQuery)
      .sort({ selectionNumber: 1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    EmployeeModel.countDocuments(filterQuery),
    EmployeeModel.distinct('department'),
    EmployeeModel.distinct('designation'),
    EmployeeModel.countDocuments({}),
  ]);

  res.json({
    success: true,
    items: items.map(formatEmployeeDirectoryRow),
    pagination: {
      page,
      pageSize,
      totalMatching,
      totalPages: Math.max(1, Math.ceil(totalMatching / pageSize)),
      totalDirectoryCount,
    },
    facets: {
      departments: allDepartments.sort(),
      designations: allDesignations.sort(),
    },
  });
});

router.post('/employees/by-ids', authenticate, async (req: AuthRequest, res: Response) => {
  const {
    employeeIds = [],
    search = '',
    departments = [],
    designations = [],
    page: rawPage = 1,
    pageSize: rawPageSize = 50,
  } = req.body as {
    employeeIds?: string[];
    search?: string;
    departments?: string[];
    designations?: string[];
    page?: number;
    pageSize?: number;
  };

  const cleanIds = Array.from(new Set((Array.isArray(employeeIds) ? employeeIds : []).map((id) => String(id).trim()).filter(Boolean)));
  const page = Math.max(1, Number(rawPage || 1));
  const pageSize = Math.min(200, Math.max(10, Number(rawPageSize || 50)));

  if (cleanIds.length === 0) {
    const [allDepartments, allDesignations, totalDirectoryCount] = await Promise.all([
      EmployeeModel.distinct('department'),
      EmployeeModel.distinct('designation'),
      EmployeeModel.countDocuments({}),
    ]);
    res.json({
      success: true,
      items: [],
      pagination: { page: 1, pageSize, totalMatching: 0, totalPages: 1, totalDirectoryCount },
      facets: { departments: allDepartments.sort(), designations: allDesignations.sort() },
    });
    return;
  }

  const baseFilter = buildEmployeeFilterQuery({ search, departments, designations });
  const filterQuery = { ...baseFilter, employeeId: { $in: cleanIds } };

  const [items, totalMatching, allDepartments, allDesignations, totalDirectoryCount] = await Promise.all([
    EmployeeModel.find(filterQuery)
      .sort({ selectionNumber: 1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    EmployeeModel.countDocuments(filterQuery),
    EmployeeModel.distinct('department'),
    EmployeeModel.distinct('designation'),
    EmployeeModel.countDocuments({}),
  ]);

  res.json({
    success: true,
    items: items.map(formatEmployeeDirectoryRow),
    pagination: {
      page,
      pageSize,
      totalMatching,
      totalPages: Math.max(1, Math.ceil(totalMatching / pageSize)),
      totalDirectoryCount,
    },
    facets: {
      departments: allDepartments.sort(),
      designations: allDesignations.sort(),
    },
  });
});

router.post('/employees', authenticate, async (req: AuthRequest, res: Response) => {
  const { employeeId, name, department, designation, whatsappNumber, consentStatus, active } = req.body as {
    employeeId?: string;
    name?: string;
    department?: string;
    designation?: string;
    whatsappNumber?: string;
    consentStatus?: 'Opted-In' | 'Opted-Out' | 'Pending Verification' | 'Unknown';
    active?: boolean;
  };

  if (!name?.trim() || !department?.trim() || !designation?.trim() || !whatsappNumber?.trim()) {
    res.status(400).json({
      success: false,
      message: 'Name, department, designation, and WhatsApp number are required.',
    });
    return;
  }

  const norm = normalizePhoneNumber(whatsappNumber);
  const topEmp = await EmployeeModel.findOne({}).sort({ selectionNumber: -1 }).select('selectionNumber').lean();
  const nextSelectionNumber = (topEmp?.selectionNumber || 0) + 1;
  const resolvedEmpId = (employeeId?.trim() || `MAP${10000 + nextSelectionNumber}`).toUpperCase();

  const existing = await EmployeeModel.findOne({ employeeId: resolvedEmpId }).lean();
  if (existing) {
    res.status(409).json({
      success: false,
      message: `Employee ID "${resolvedEmpId}" already exists in the directory.`,
    });
    return;
  }

  const created = await EmployeeModel.create({
    selectionNumber: nextSelectionNumber,
    employeeId: resolvedEmpId,
    name: name.trim(),
    department: department.trim(),
    designation: designation.trim(),
    category: 'Administration',
    staffType: 'Non-Teaching',
    whatsappNumber: norm.isValid ? norm.e164 : whatsappNumber.trim(),
    normalizedPhone: norm.e164,
    maskedNumber: norm.masked,
    isValidNumber: norm.isValid,
    consentStatus: consentStatus || 'Opted-In',
    consentSource: 'Admin Directory Entry',
    active: active !== false,
  });

  await AuditLogModel.create({
    actorId: req.user!.userId,
    actorName: req.user!.name,
    actorRole: req.user!.role,
    action: 'EMPLOYEE_CREATED',
    resourceType: 'Employee',
    resourceId: created.employeeId,
    details: `Added employee ${created.name} (No. ${created.selectionNumber}, ${redactPhoneForLogs(created.whatsappNumber)}).`,
  });

  res.status(201).json({
    success: true,
    employee: {
      employeeId: created.employeeId,
      selectionNumber: created.selectionNumber,
      name: created.name,
      department: created.department,
      designation: created.designation,
      staffType: created.staffType,
      whatsappNumber: created.whatsappNumber,
      maskedNumber: created.maskedNumber,
      active: created.active,
      consentStatus: created.consentStatus,
      isValidNumber: created.isValidNumber,
      eligible: created.active && created.consentStatus === 'Opted-In' && created.isValidNumber,
      eligibilityLabel: created.active && created.consentStatus === 'Opted-In' && created.isValidNumber ? 'Eligible' : 'Ineligible',
    },
  });
});

router.patch('/employees/:employeeId', authenticate, async (req: AuthRequest, res: Response) => {
  const { employeeId } = req.params;
  const { active, consentStatus } = req.body as { active?: boolean; consentStatus?: string };

  const emp = await EmployeeModel.findOne({ employeeId: String(employeeId).toUpperCase() });
  if (!emp) {
    res.status(404).json({ success: false, message: 'Employee not found.' });
    return;
  }

  if (typeof active === 'boolean') emp.active = active;
  if (consentStatus && ['Opted-In', 'Opted-Out', 'Pending Verification', 'Unknown'].includes(consentStatus)) {
    emp.consentStatus = consentStatus as typeof emp.consentStatus;
  }
  await emp.save();

  await AuditLogModel.create({
    actorId: req.user!.userId,
    actorName: req.user!.name,
    actorRole: req.user!.role,
    action: 'EMPLOYEE_UPDATED',
    resourceType: 'Employee',
    resourceId: emp.employeeId,
    details: `Updated eligibility flags (active=${emp.active}, consentStatus=${emp.consentStatus}) without changing selectionNumber ${emp.selectionNumber}.`,
  });

  res.json({ success: true, employee: emp });
});

router.post('/employees/select-all-matching', authenticate, async (req: AuthRequest, res: Response) => {
  const { search, departments, designations } = req.body as {
    search?: string;
    departments?: string[];
    designations?: string[];
  };

  const filterQuery = buildEmployeeFilterQuery({ search, departments, designations });
  const docs = await EmployeeModel.find({
    ...filterQuery,
    active: true,
    consentStatus: 'Opted-In',
    isValidNumber: true,
  })
    .sort({ selectionNumber: 1 })
    .select('employeeId selectionNumber')
    .lean();

  res.json({
    success: true,
    matchedCount: docs.length,
    employeeIds: docs.map((d) => d.employeeId),
  });
});

router.post('/employees/preview-selection', authenticate, async (req: AuthRequest, res: Response) => {
  const { expression, search, departments, designations, selectedEmployeeIds } = req.body as {
    expression?: string;
    search?: string;
    departments?: string[];
    designations?: string[];
    selectedEmployeeIds?: string[];
  };

  const parsed = parseSelectionExpression(String(expression || ''));
  if (!parsed.valid) {
    res.status(400).json({
      success: false,
      valid: false,
      error: parsed.error,
      offendingToken: parsed.offendingToken,
    });
    return;
  }

  const filterQuery = buildEmployeeFilterQuery({ search, departments, designations });
  const selectedSet = new Set((selectedEmployeeIds || []).map((id) => String(id).trim()));

  // Fetch all employees whose selectionNumber is in parsed.numbers
  const [matchingActiveFilterDocs, allReferencedDocs] = await Promise.all([
    EmployeeModel.find({
      ...filterQuery,
      selectionNumber: { $in: parsed.numbers },
    })
      .sort({ selectionNumber: 1 })
      .select('employeeId selectionNumber active consentStatus isValidNumber')
      .lean(),
    EmployeeModel.find({
      selectionNumber: { $in: parsed.numbers },
    })
      .select('employeeId selectionNumber active consentStatus isValidNumber')
      .lean(),
  ]);

  const eligibleInFilter: string[] = [];
  const alreadySelectedInFilter: string[] = [];
  let excludedInFilterCount = 0;

  const matchingFilterNumbers = new Set<number>();
  for (const doc of matchingActiveFilterDocs) {
    matchingFilterNumbers.add(doc.selectionNumber);
    const isEligible = doc.active && doc.consentStatus === 'Opted-In' && doc.isValidNumber;
    if (!isEligible) {
      excludedInFilterCount += 1;
      continue;
    }
    if (selectedSet.has(doc.employeeId)) {
      alreadySelectedInFilter.push(doc.employeeId);
    } else {
      eligibleInFilter.push(doc.employeeId);
    }
  }

  // Numbers in parsed.numbers that either don't exist in DB, were filtered out by active filters, or are ineligible
  const missingOrFilteredOutCount = parsed.numbers.length - matchingFilterNumbers.size;
  const unmatchedOrExcludedCount = missingOrFilteredOutCount + excludedInFilterCount;

  const existingByNumber = new Set(allReferencedDocs.map((d) => d.selectionNumber));
  const missingNumbers = parsed.numbers.filter((n) => !existingByNumber.has(n));

  res.json({
    success: true,
    valid: true,
    requestedCount: parsed.numbers.length,
    matchedCount: eligibleInFilter.length,
    alreadySelectedCount: alreadySelectedInFilter.length,
    unmatchedOrExcludedCount,
    newlyMatchedIds: eligibleInFilter,
    alreadySelectedIds: alreadySelectedInFilter,
    missingNumbersPreview: missingNumbers.slice(0, 15),
  });
});

router.post('/employees/validate-audience', authenticate, async (req: AuthRequest, res: Response) => {
  const { selectedEmployeeIds, currentFilter } = req.body as {
    selectedEmployeeIds?: string[];
    currentFilter?: { search?: string; departments?: string[]; designations?: string[] };
  };
  const ids = Array.isArray(selectedEmployeeIds) ? selectedEmployeeIds : [];
  const resolved = await resolveAndValidateAudience(ids);

  let outsideFilterCount = 0;
  if (currentFilter && ids.length > 0) {
    const filterQuery = buildEmployeeFilterQuery(currentFilter);
    const inFilterCount = await EmployeeModel.countDocuments({
      ...filterQuery,
      employeeId: { $in: ids },
    });
    outsideFilterCount = Math.max(0, ids.length - inFilterCount);
  }

  res.json({
    success: true,
    outsideFilterCount,
    ...resolved,
  });
});

// 4. Dashboard Analytics
router.get('/dashboard', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const range = req.query.range ? String(req.query.range) : 'this_month';
    const from = req.query.from ? String(req.query.from) : undefined;
    const to = req.query.to ? String(req.query.to) : undefined;
    const granularity = req.query.granularity === 'month' ? 'month' : 'day';

    const data = await getDashboardAndReportAnalytics({ range, from, to, granularity });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Invalid dashboard filter parameters.',
    });
  }
});

// 5. Campaigns Home & Detail Drawer
router.get('/campaigns', authenticate, async (_req: AuthRequest, res: Response) => {
  const [campaigns, activeDrafts, latestRuns] = await Promise.all([
    CampaignModel.find({ deletedAt: null }).sort({ updatedAt: -1 }).lean(),
    CampaignDraftModel.find({ status: 'active' }).sort({ updatedAt: -1 }).lean(),
    CampaignRunModel.find({}).sort({ confirmedAt: -1 }).lean(),
  ]);

  const draftByCampaign = new Map(activeDrafts.map((d) => [d.campaignId, d]));
  const runsByCampaign = new Map<string, typeof latestRuns>();
  for (const r of latestRuns) {
    const arr = runsByCampaign.get(r.campaignId) || [];
    arr.push(r);
    runsByCampaign.set(r.campaignId, arr);
  }

  const items = campaigns.map((c) => {
    const draft = draftByCampaign.get(c.campaignId);
    const runs = runsByCampaign.get(c.campaignId) || [];
    const latestRun = runs[0];

    // If a campaign has a latest run, display its run date/status; if only an active draft exists, display Draft
    const hasRun = Boolean(latestRun);
    const displayDate = hasRun ? latestRun!.actualStartedAt || latestRun!.requestedSendAt || latestRun!.confirmedAt : draft?.updatedAt || c.updatedAt;
    const recipientCount = hasRun
      ? latestRun!.metrics?.totalDestinations ?? latestRun!.audienceStats?.uniqueDestinationCount ?? 0
      : draft?.selectedEmployeeIds?.length ?? 0;
    const status = hasRun ? latestRun!.status : 'Draft';

    return {
      campaignId: c.campaignId,
      title: latestRun?.title || draft?.title || c.title,
      status,
      mostRecentDate: displayDate,
      mostRecentDateIst: formatIstDisplay(displayDate),
      recipientCount,
      hasActiveDraft: Boolean(draft),
      activeDraftId: draft?.draftId,
      latestRunId: latestRun?.runId,
      runCount: runs.length,
      canDelete: !runs.some((run) => activeRunStatuses.includes(run.status)),
    };
  });

  res.json({ success: true, items });
});

async function deleteCampaignTemplates(campaignId: string): Promise<number> {
  const [draftNames, fixedNames, versionNames, runNames] = await Promise.all([
    CampaignDraftModel.distinct('providerTemplateName', { campaignId }),
    CampaignDraftModel.distinct('fixedTemplateName', { campaignId }),
    MessageVersionModel.distinct('providerTemplateName', { campaignId }),
    CampaignRunModel.distinct('providerTemplateName', { campaignId }),
  ]);
  const templateNames = [...new Set([...draftNames, ...fixedNames, ...versionNames, ...runNames].filter(Boolean))];
  if (templateNames.length === 0) return 0;

  const templates = await ProviderTemplateModel.find({ templateName: { $in: templateNames } }).lean();
  let retained = templateNames.length - templates.length;
  for (const template of templates) {
    if (template.status === 'DELETED') continue;
    if (!template.contentHash || template.isFixedTemplate || !template.templateName.startsWith('mapims_')) {
      retained += 1;
      continue;
    }

    const providerTemplateName = template.templateName;
    const other = { campaignId: { $ne: campaignId } };
    const [draftRefs, versionRefs, runRefs, activeRun] = await Promise.all([
      CampaignDraftModel.distinct('campaignId', {
        ...other, status: 'active', $or: [{ providerTemplateName }, { fixedTemplateName: providerTemplateName }],
      }),
      MessageVersionModel.distinct('campaignId', { ...other, providerTemplateName }),
      CampaignRunModel.distinct('campaignId', { ...other, providerTemplateName }),
      CampaignRunModel.exists({ ...other, providerTemplateName, status: { $in: activeRunStatuses } }),
    ]);
    const otherCampaignIds = [...new Set([...draftRefs, ...versionRefs, ...runRefs])];
    if (activeRun || (otherCampaignIds.length && await CampaignModel.exists({
      campaignId: { $in: otherCampaignIds }, deletedAt: null,
    }))) {
      retained += 1;
      continue;
    }
    await WatiAdapter.deleteManagedTemplate(template);
  }

  return retained;
}

router.delete('/campaigns/:campaignId', authenticate, async (req: AuthRequest, res: Response) => {
  const campaignId = String(req.params.campaignId);
  if (campaignRunChanges.has(campaignId)) {
    res.status(409).json({ success: false, message: 'A campaign operation is in progress. Try again shortly.' });
    return;
  }

  campaignRunChanges.add(campaignId);
  try {
    if (await CampaignRunModel.exists({ campaignId, status: { $in: activeRunStatuses } })) {
      res.status(409).json({ success: false, message: 'Campaigns with scheduled, queued, or sending runs cannot be deleted.' });
      return;
    }

    const campaign = await CampaignModel.exists({ campaignId });
    if (!campaign) {
      res.status(204).end();
      return;
    }

    const retainedTemplates = await deleteCampaignTemplates(campaignId);
    await CampaignModel.updateOne({ campaignId, deletedAt: null }, { $set: { deletedAt: new Date() } });
    res.json({ success: true, retainedTemplates });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to delete the campaign and its WATI templates. Try again.',
    });
  } finally {
    campaignRunChanges.delete(campaignId);
  }
});

router.get('/campaigns/:campaignId', authenticate, async (req: AuthRequest, res: Response) => {
  const campaignId = String(req.params.campaignId);
  const campaign = await CampaignModel.findOne({ campaignId, deletedAt: null }).lean();
  if (!campaign) {
    res.status(404).json({ success: false, message: 'Campaign not found.' });
    return;
  }

  const [draft, runs, versions] = await Promise.all([
    CampaignDraftModel.findOne({ campaignId, status: 'active' }).lean(),
    CampaignRunModel.find({ campaignId }).sort({ confirmedAt: -1 }).lean(),
    MessageVersionModel.find({ campaignId }).sort({ createdAt: -1 }).lean(),
  ]);

  const latestVersion = versions[0];
  const latestRun = runs[0];

  const messagePreview = latestVersion
    ? {
        prefix: latestVersion.prefix || '',
        heading: latestVersion.heading,
        body: latestVersion.body,
        footer: latestVersion.footer,
        compiledText: latestVersion.compiledText,
        templateMode: latestVersion.templateMode,
      }
    : draft
      ? {
          prefix: draft.prefix || '',
          heading: draft.heading,
          body: draft.body,
          footer: draft.footer,
          compiledText: compileMessageText({
            prefix: draft.prefix || '',
            heading: draft.heading,
            body: draft.body,
            footer: draft.footer,
          }),
          templateMode: draft.templateMode,
        }
      : { prefix: '', heading: '', body: '', footer: '', compiledText: '', templateMode: 'dynamic' };

  res.json({
    success: true,
    campaign: {
      campaignId: campaign.campaignId,
      title: latestRun?.title || draft?.title || campaign.title,
      createdBy: campaign.createdBy,
      messagePreview,
      activeDraftId: draft?.draftId,
      runs: runs.map((r) => ({
        runId: r.runId,
        status: r.status,
        requestedSendAt: r.requestedSendAt,
        requestedSendAtIst: formatIstDisplay(r.requestedSendAt),
        actualStartedAt: r.actualStartedAt,
        actualStartedAtIst: formatIstDisplay(r.actualStartedAt),
        completedAtIst: formatIstDisplay(r.completedAt),
        confirmedBy: r.confirmedBy,
        departmentSnapshot: r.departmentSnapshot,
        audienceStats: r.audienceStats,
        metrics: r.metrics,
        actionableError: r.actionableError,
        providerDiagnostics: r.providerDiagnostics,
      })),
      actions: {
        canContinueDraft: Boolean(draft),
        canUseAgain: Boolean(latestRun),
        canDuplicateAndEdit: Boolean(latestRun || (draft && (draft.heading || draft.body))),
        canViewReport: runs.some((r) =>
          CAMPAIGN_RULES.dispatchRules.launchedRunStatusesForReporting.includes(r.status)
        ),
      },
    },
  });
});

// 6. Drafts, Chat Drafting & Reuse/Duplicate Flows
router.post('/drafts', authenticate, async (req: AuthRequest, res: Response) => {
  const { mode, sourceCampaignId, sourceRunId, clearRecipients } = req.body as {
    mode?: 'new' | 'duplicate' | 'use_again';
    sourceCampaignId?: string;
    sourceRunId?: string;
    clearRecipients?: boolean;
  };

  const userInfo = {
    userId: req.user!.userId,
    name: req.user!.name,
    email: req.user!.email,
  };

  if (sourceCampaignId && (mode === 'use_again' || mode === 'duplicate') &&
    !await CampaignModel.exists({ campaignId: sourceCampaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Source campaign not found.' });
    return;
  }

  if (mode === 'use_again' && sourceCampaignId) {
    const run = sourceRunId
      ? await CampaignRunModel.findOne({ runId: sourceRunId, campaignId: sourceCampaignId }).lean()
      : await CampaignRunModel.findOne({ campaignId: sourceCampaignId }).sort({ confirmedAt: -1 }).lean();

    if (!run) {
      res.status(404).json({ success: false, message: 'Source campaign run not found.' });
      return;
    }

    const version = await MessageVersionModel.findOne({ versionId: run.messageVersionId }).lean();
    if (!version) {
      res.status(404).json({ success: false, message: 'Source message version not found.' });
      return;
    }

    const prevRecipients = clearRecipients
      ? []
      : await RunRecipientModel.find({ runId: run.runId }).select('employeeId').lean();

    const draftId = `drf_${crypto.randomUUID().slice(0, 12)}`;
    const draft = await CampaignDraftModel.create({
      draftId,
      campaignId: run.campaignId,
      status: 'active',
      step: 'recipients',
      canonicalRevision: 1,
      prefix: version.prefix || '',
      title: version.title,
      heading: version.heading,
      body: version.body,
      footer: version.footer,
      templateMode: version.templateMode,
      fixedTemplateName: version.templateMode === 'fixed' ? version.providerTemplateName : undefined,
      providerTemplateName: version.providerTemplateName,
      lockedHeader: version.lockedHeader,
      lockedBodyPrefix: version.lockedBodyPrefix,
      lockedBodySuffix: version.lockedBodySuffix,
      lockedFooter: version.lockedFooter,
      isMessageLocked: true,
      awaitingConfirmation: false,
      chatMessages: [],
      selectedEmployeeIds: prevRecipients.map((r) => r.employeeId),
      sourceCampaignId: run.campaignId,
      sourceRunId: run.runId,
      sourceMessageVersionId: version.versionId,
      createdBy: userInfo,
      updatedBy: userInfo,
    });

    if (draft.providerTemplateName) {
      try {
        await syncOrSubmitDraftTemplate(draft, resolvePublicRequestOrigin(req));
        await draft.save();
      } catch {
        // Non-fatal on draft open; live polling or confirm will report explicit provider error
      }
    }

    res.status(201).json({ success: true, draft });
    return;
  }

  if (mode === 'duplicate' && sourceCampaignId) {
    const campaignId = `cmp_${crypto.randomUUID().slice(0, 12)}`;
    const draftId = `drf_${crypto.randomUUID().slice(0, 12)}`;

    const latestRun = sourceRunId
      ? await CampaignRunModel.findOne({ runId: sourceRunId, campaignId: sourceCampaignId }).lean()
      : await CampaignRunModel.findOne({ campaignId: sourceCampaignId }).sort({ confirmedAt: -1 }).lean();

    let sourceTitle = 'Duplicated Campaign';
    let prefix = '';
    let heading = '';
    let body = '';
    let footer = '';
    let templateMode: 'dynamic' | 'fixed' = 'dynamic';
    let fixedTemplateName: string | undefined;
    let lockedHeader: string | undefined;
    let lockedBodyPrefix: string | undefined;
    let lockedBodySuffix: string | undefined;
    let lockedFooter: string | undefined;

    if (latestRun) {
      const ver = await MessageVersionModel.findOne({ versionId: latestRun.messageVersionId }).lean();
      if (ver) {
        sourceTitle = `${ver.title} (Copy)`;
        prefix = ver.prefix || '';
        heading = ver.heading;
        body = ver.body;
        footer = ver.footer;
        templateMode = ver.templateMode;
        fixedTemplateName = ver.templateMode === 'fixed' ? ver.providerTemplateName : undefined;
        lockedHeader = ver.lockedHeader;
        lockedBodyPrefix = ver.lockedBodyPrefix;
        lockedBodySuffix = ver.lockedBodySuffix;
        lockedFooter = ver.lockedFooter;
      }
    } else {
      const srcDraft = await CampaignDraftModel.findOne({ campaignId: sourceCampaignId }).sort({ updatedAt: -1 }).lean();
      if (!srcDraft) {
        res.status(404).json({ success: false, message: 'Source campaign not found.' });
        return;
      }
      sourceTitle = `${srcDraft.title} (Copy)`;
      prefix = srcDraft.prefix || '';
      heading = srcDraft.heading;
      body = srcDraft.body;
      footer = srcDraft.footer;
      templateMode = srcDraft.templateMode;
      fixedTemplateName = srcDraft.fixedTemplateName;
    }

    await CampaignModel.create({
      campaignId,
      title: sourceTitle,
      latestDraftId: draftId,
      createdBy: userInfo,
    });

    const draft = await CampaignDraftModel.create({
      draftId,
      campaignId,
      status: 'active',
      step: 'preview',
      canonicalRevision: 1,
      prefix,
      title: sourceTitle,
      heading,
      body,
      footer,
      draftVersions:
        heading || body
          ? [
              {
                versionNumber: 1,
                revision: 1,
                prefix,
                title: sourceTitle,
                heading,
                body,
                footer,
                source: 'ai_create',
                summary: 'Duplicated starting template',
                createdAt: new Date().toISOString(),
              },
            ]
          : [],
      templateMode,
      fixedTemplateName,
      lockedHeader,
      lockedBodyPrefix,
      lockedBodySuffix,
      lockedFooter,
      isMessageLocked: false,
      awaitingConfirmation: true,
      chatMessages: [
        {
          id: `msg_${crypto.randomUUID().slice(0, 8)}`,
          role: 'assistant',
          content: 'Would you like to edit this message or proceed?',
          createdAt: new Date().toISOString(),
        },
      ],
      selectedEmployeeIds: [], // Duplicate and edit ALWAYS starts with an empty audience
      sourceCampaignId,
      sourceRunId,
      createdBy: userInfo,
      updatedBy: userInfo,
    });

    res.status(201).json({ success: true, draft });
    return;
  }

  // Brand-new campaign draft
  const campaignId = `cmp_${crypto.randomUUID().slice(0, 12)}`;
  const draftId = `drf_${crypto.randomUUID().slice(0, 12)}`;

  await CampaignModel.create({
    campaignId,
    title: 'Untitled campaign',
    latestDraftId: draftId,
    createdBy: userInfo,
  });

  const draft = await CampaignDraftModel.create({
    draftId,
    campaignId,
    status: 'active',
    step: 'chat',
    canonicalRevision: 1,
    title: 'Untitled campaign',
    heading: '',
    body: '',
    footer: '',
    templateMode: 'dynamic',
    isMessageLocked: false,
    awaitingConfirmation: false,
    chatMessages: [
      {
        id: `msg_${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content: 'How can I help you create your campaign?',
        createdAt: new Date().toISOString(),
      },
    ],
    selectedEmployeeIds: [],
    createdBy: userInfo,
    updatedBy: userInfo,
  });

  res.status(201).json({ success: true, draft });
});

router.get('/drafts/:draftId', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }
  if (draft.providerTemplateName && draft.body.trim()) {
    try {
      const prevStatus = draft.providerTemplateStatus;
      const prevName = draft.providerTemplateName;
      await syncOrSubmitDraftTemplate(draft, resolvePublicRequestOrigin(req));
      if (draft.providerTemplateStatus !== prevStatus || draft.providerTemplateName !== prevName) {
        await draft.save();
      }
    } catch {
      // Surface status polling errors on explicit template-status or confirm endpoints
    }
  }
  res.json({ success: true, draft });
});

router.get('/drafts/:draftId/template-status', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }
  if (!draft.providerTemplateName) {
    res.json({
      success: true,
      templateName: null,
      status: 'NOT_SUBMITTED',
      submittedAt: null,
      approvedAt: null,
      rejectionReason: null,
      draft,
    });
    return;
  }
  try {
    const prevStatus = draft.providerTemplateStatus;
    const prevName = draft.providerTemplateName;
    await syncOrSubmitDraftTemplate(draft, resolvePublicRequestOrigin(req));
    if (draft.providerTemplateStatus !== prevStatus || draft.providerTemplateName !== prevName) {
      await draft.save();
    }
    res.json({
      success: true,
      templateName: draft.providerTemplateName,
      status: draft.providerTemplateStatus,
      submittedAt: draft.templateSubmittedAt,
      approvedAt: draft.templateApprovedAt,
      rejectionReason: draft.templateRejectionReason,
      draft,
    });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to check Meta WhatsApp template status.',
    });
  }
});

router.patch('/drafts/:draftId', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const body = req.body as {
    prefix?: string;
    title?: string;
    heading?: string;
    body?: string;
    footer?: string;
    fromManualEditor?: boolean;
    step?: 'chat' | 'preview' | 'recipients' | 'review';
    selectedEmployeeIds?: string[];
    templateMode?: 'dynamic' | 'fixed';
    fixedTemplateName?: string;
    expectedRevision?: number;
  };

  if (typeof body.expectedRevision === 'number' && body.expectedRevision < draft.canonicalRevision) {
    res.status(409).json({
      success: false,
      staleRevision: true,
      message: 'A newer revision exists.',
      draft,
    });
    return;
  }

  const beforeDraftSnapshot = {
    prefix: draft.prefix || '',
    title: draft.title || '',
    heading: draft.heading || '',
    body: draft.body || '',
    footer: draft.footer || '',
  };

  let contentChanged = false;
  let fixedTemplateApplied = false;

  if (!draft.sourceMessageVersionId && body.templateMode === 'dynamic' && draft.templateMode === 'fixed') {
    draft.templateMode = 'dynamic';
    draft.fixedTemplateName = undefined;
    draft.lockedHeader = undefined;
    draft.lockedBodyPrefix = undefined;
    draft.lockedBodySuffix = undefined;
    draft.lockedFooter = undefined;
    draft.isMessageLocked = false;
    contentChanged = true;
  }

  if (body.templateMode === 'fixed' && body.fixedTemplateName && !draft.sourceMessageVersionId) {
    const tmpl = await ProviderTemplateModel.findOne({ templateName: body.fixedTemplateName }).lean();
    if (tmpl) {
      const synced = await WatiAdapter.syncTemplateStatus(tmpl.templateName);
      if (tmpl.category !== 'UTILITY' || !synced || !CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses.includes(synced.status)) {
        res.status(409).json({ success: false, message: synced?.rejectionReason || 'Select a template approved as Utility.' });
        return;
      }
      draft.templateMode = 'fixed';
      draft.fixedTemplateName = tmpl.templateName;
      draft.prefix = '';
      draft.title = tmpl.headerText || tmpl.templateName;
      draft.heading = tmpl.headerText || '';
      draft.footer = tmpl.footer || '';
      draft.lockedHeader = tmpl.headerText || '';
      draft.lockedFooter = tmpl.footer || '';
      draft.providerTemplateName = tmpl.templateName;
      draft.providerTemplateStatus = synced.status;
      const marker = '{{1}}';
      const hasSingleMarker = tmpl.body.includes(marker) && !tmpl.body.includes('{{2}}');
      const markerIdx = tmpl.body.indexOf(marker);
      if (hasSingleMarker && markerIdx >= 0) {
        draft.lockedBodyPrefix = tmpl.body.slice(0, markerIdx);
        draft.lockedBodySuffix = tmpl.body.slice(markerIdx + marker.length);
        draft.body = tmpl.customParams?.[0]?.paramValue || draft.body || 'Hospital announcement';
        draft.isMessageLocked = false;
      } else {
        draft.lockedBodyPrefix = '';
        draft.lockedBodySuffix = '';
        draft.body = tmpl.body;
        draft.isMessageLocked = true;
      }
      draft.templateSubmittedAt = tmpl.submittedAt || new Date();
      draft.templateApprovedAt = synced.reviewedAt || new Date();
      draft.templateRejectionReason = synced.rejectionReason;
      draft.canonicalRevision += 1;
      if (!draft.draftVersions.length && (beforeDraftSnapshot.heading || beforeDraftSnapshot.body)) {
        draft.draftVersions.push({ ...beforeDraftSnapshot, versionNumber: 1, revision: draft.canonicalRevision - 1, source: 'ai_create', summary: 'Initial draft', createdAt: new Date().toISOString() });
      }
      recordDraftVersion(draft, 'manual_edit', 'Selected approved template', req.user!);
      fixedTemplateApplied = true;
      await CampaignModel.updateOne(
        { campaignId: draft.campaignId },
        { $set: { title: draft.title } }
      );
    }
  } else if (!draft.isMessageLocked) {
    if (typeof body.prefix === 'string' && body.prefix !== (draft.prefix || '')) {
      draft.prefix = body.prefix;
      contentChanged = true;
    }
    if (typeof body.title === 'string' && body.title !== draft.title) {
      draft.title = body.title.trim() || 'Untitled campaign';
      contentChanged = true;
    }
    if (typeof body.heading === 'string' && body.heading !== draft.heading) {
      draft.heading = body.heading;
      contentChanged = true;
    }
    if (typeof body.body === 'string' && body.body !== draft.body) {
      draft.body = body.body;
      contentChanged = true;
    }
    if (typeof body.footer === 'string' && body.footer !== draft.footer) {
      draft.footer = body.footer;
      contentChanged = true;
    }
  }

  if (body.step && ['chat', 'preview', 'recipients', 'review'].includes(body.step)) {
    draft.step = body.step;
  }
  if (Array.isArray(body.selectedEmployeeIds)) {
    draft.selectedEmployeeIds = Array.from(new Set(body.selectedEmployeeIds.map(String)));
  }

  if (contentChanged && !fixedTemplateApplied) {
    if ((!draft.draftVersions || draft.draftVersions.length === 0) && (beforeDraftSnapshot.heading || beforeDraftSnapshot.body)) {
      draft.draftVersions = [
        {
          versionNumber: 1,
          revision: draft.canonicalRevision,
          prefix: beforeDraftSnapshot.prefix,
          title: beforeDraftSnapshot.title,
          heading: beforeDraftSnapshot.heading,
          body: beforeDraftSnapshot.body,
          footer: beforeDraftSnapshot.footer,
          source: 'ai_create',
          summary: 'Initial draft',
          createdAt: new Date().toISOString(),
        },
      ];
    }

    draft.canonicalRevision += 1;
    draft.pendingSpellingFix = null;
    if (draft.templateMode !== 'fixed') {
      clearDraftTemplateApproval(draft);
    }
    recordDraftVersion(
      draft,
      body.fromManualEditor ? 'manual_edit' : 'ai_edit',
      body.fromManualEditor ? 'Manual edit in preview' : 'Updated draft', req.user!
    );
    await CampaignModel.updateOne(
      { campaignId: draft.campaignId },
      { $set: { title: draft.title } }
    );

    if (body.fromManualEditor) {
      const review = await analyzeManualDraftEditWithAi({
        beforeDraft: beforeDraftSnapshot,
        afterDraft: {
          prefix: draft.prefix || '',
          title: draft.title || '',
          heading: draft.heading || '',
          body: draft.body || '',
          footer: draft.footer || '',
        },
      });
      if (review.hasSpellingOrGrammarIssue && review.suggestedFix) {
        draft.pendingSpellingFix = {
          prefix: review.suggestedFix.prefix,
          heading: review.suggestedFix.heading,
          body: review.suggestedFix.body,
          footer: review.suggestedFix.footer,
          summary: review.suggestedFix.summary,
        };
      }
      draft.chatMessages.push({
        id: `msg_${crypto.randomUUID().slice(0, 8)}`,
        role: 'assistant',
        content: review.replyMessage,
        createdAt: new Date().toISOString(),
        ...(review.hasSpellingOrGrammarIssue && review.suggestedFix
          ? {
              spellingFixOffer: {
                prefix: review.suggestedFix.prefix,
                heading: review.suggestedFix.heading,
                body: review.suggestedFix.body,
                footer: review.suggestedFix.footer,
                summary: review.suggestedFix.summary,
                applied: false,
              },
            }
          : {}),
      });
    }
  }
  draft.updatedBy = {
    userId: req.user!.userId,
    name: req.user!.name,
    email: req.user!.email,
  };
  await draft.save();

  const changedParts: string[] = [];
  if (typeof body.title === 'string') changedParts.push(`title="${draft.title}"`);
  if (typeof body.heading === 'string') changedParts.push('heading');
  if (typeof body.body === 'string') changedParts.push('body');
  if (typeof body.footer === 'string') changedParts.push('footer');
  if (typeof body.step === 'string') changedParts.push(`step=${draft.step}`);
  if (Array.isArray(body.selectedEmployeeIds)) changedParts.push(`recipients=${draft.selectedEmployeeIds.length}`);
  if (fixedTemplateApplied) changedParts.push(`fixedTemplate=${draft.fixedTemplateName}`);
  recordAuditLog({
    user: req.user,
    category: 'campaign',
    action: 'CAMPAIGN_DRAFT_UPDATED',
    resourceType: 'CampaignDraft',
    resourceId: draft.draftId,
    details: `Updated campaign "${draft.title}": ${changedParts.length ? changedParts.join(', ') : 'saved draft state'}.`,
    metadata: { campaignId: draft.campaignId, changedParts },
    ipAddress: req.ip,
  });

  res.json({ success: true, draft });
});

interface DraftTurnResult {
  status: number;
  payload: Record<string, unknown>;
  savedDraft?: ICampaignDraft;
  action?: string;
  assistantMessage?: string;
  userMsgId?: string;
  assistantMsgId?: string;
}

async function processDraftChatTurn(params: {
  draft: ICampaignDraft;
  cleanMsg: string;
  displayUserMessage?: string;
  clientRevision?: number;
  user: { userId: string; name: string; email: string };
}): Promise<DraftTurnResult> {
  const { draft, cleanMsg, clientRevision, user } = params;
  const userDisplay = (params.displayUserMessage || cleanMsg).trim();
  const requestRevision = typeof clientRevision === 'number' ? clientRevision : draft.canonicalRevision;
  const hasExistingDraft = Boolean(draft.heading.trim() || draft.body.trim());

  // Handle pending AI spelling-fix confirmation BEFORE normal recipient-advance affirmatives
  if (draft.pendingSpellingFix) {
    const wantsSpellingFix =
      isPureAffirmativeReply(cleanMsg) ||
      (/^(?:yes,?\s*)?(?:please\s+)?(?:fix|change|apply|update|correct)\b/i.test(cleanMsg) &&
        !applyMessageFormatting(cleanMsg, draft));
    const rejectsSpellingFix = /^(?:no|nope|nah|keep\s+it|leave\s+it|skip|ignore|do\s*n[o']?t)/i.test(cleanMsg);

    if (wantsSpellingFix) {
      const fix = draft.pendingSpellingFix;
      if (typeof fix.prefix === 'string') draft.prefix = fix.prefix;
      if (typeof fix.heading === 'string') draft.heading = fix.heading;
      if (typeof fix.body === 'string') draft.body = fix.body;
      if (typeof fix.footer === 'string') draft.footer = fix.footer;
      draft.pendingSpellingFix = null;
      draft.canonicalRevision += 1;
      draft.awaitingConfirmation = true;
      draft.step = 'preview';
      clearDraftTemplateApproval(draft);
      recordDraftVersion(draft, 'ai_edit', fix.summary || 'Applied AI spelling correction', user);

      for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
        if (draft.chatMessages[i].spellingFixOffer) {
          draft.chatMessages[i].spellingFixOffer!.applied = true;
          break;
        }
      }

      const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
      const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
      const assistantContent =
        "Done — I've applied the spelling correction and updated your WhatsApp preview. Would you like any other changes or shall we proceed?";
      draft.chatMessages.push(
        {
          id: userMsgId,
          role: 'user',
          content: userDisplay,
          createdAt: new Date().toISOString(),
        },
        {
          id: assistantMsgId,
          role: 'assistant',
          content: assistantContent,
          createdAt: new Date().toISOString(),
        }
      );
      draft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
      await draft.save();
      return {
        status: 200,
        savedDraft: draft,
        action: 'draft',
        assistantMessage: assistantContent,
        userMsgId,
        assistantMsgId,
        payload: { success: true, action: 'draft', providerUsed: 'demo', isDemoResponse: false, draft },
      };
    }

    if (rejectsSpellingFix) {
      draft.pendingSpellingFix = null;
      const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
      const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
      const assistantContent =
        'No problem — keeping your wording unchanged. Let me know if you want other edits or want to proceed.';
      draft.chatMessages.push(
        {
          id: userMsgId,
          role: 'user',
          content: userDisplay,
          createdAt: new Date().toISOString(),
        },
        {
          id: assistantMsgId,
          role: 'assistant',
          content: assistantContent,
          createdAt: new Date().toISOString(),
        }
      );
      draft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
      await draft.save();
      return {
        status: 200,
        savedDraft: draft,
        action: 'question',
        assistantMessage: assistantContent,
        userMsgId,
        assistantMsgId,
        payload: { success: true, action: 'question', providerUsed: 'demo', isDemoResponse: false, draft },
      };
    }
  }

  // Handle direct online media URL pasted in chat (e.g., https://.../circular.pdf or .jpg)
  const chatUrls = extractUrlsFromText(cleanMsg);
  const directMediaUrl = chatUrls.find((u) => isDirectMediaUrl(u));
  if (directMediaUrl) {
    try {
      const fetchRes = await fetch(directMediaUrl, { signal: AbortSignal.timeout(12_000) });
      if (fetchRes.ok) {
        const arrBuf = await fetchRes.arrayBuffer();
        const buf = Buffer.from(arrBuf);
        if (buf.length > 0 && buf.length <= 18 * 1024 * 1024) {
          const urlPathName = decodeURIComponent(new URL(directMediaUrl).pathname.split('/').pop() || 'online-file');
          const mimeType = fetchRes.headers.get('content-type')?.split(';')[0] || '';
          const analysis = await analyzeUploadedMediaForCampaign({
            fileName: urlPathName,
            mimeType,
            buffer: buf,
            campaignTitle: draft.title,
            campaignHeading: draft.heading,
            campaignBody: draft.body,
          });
          const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
          const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;

          if (analysis.isRelated) {
            draft.mediaAttachment = {
              kind: analysis.kind,
              fileName: urlPathName,
              mimeType: mimeType || 'application/octet-stream',
              sizeBytes: buf.length,
              url: directMediaUrl,
              source: 'url',
              summary: analysis.summary,
              isRelated: true,
              relevanceNote: analysis.relevanceNote,
            };
            draft.pendingMediaReview = null;
            draft.canonicalRevision += 1;
            draft.step = 'preview';
            draft.awaitingConfirmation = true;
            clearDraftTemplateApproval(draft);
            const assistantContent = `I checked your online ${analysis.kind} (${urlPathName}): ${analysis.summary} It matches your campaign, so I’ve attached it to your WATI Utility template preview. Shall we proceed or edit further?`;
            draft.chatMessages.push(
              { id: userMsgId, role: 'user', content: userDisplay, createdAt: new Date().toISOString() },
              { id: assistantMsgId, role: 'assistant', content: assistantContent, createdAt: new Date().toISOString() }
            );
            draft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
            await draft.save();
            return {
              status: 200,
              savedDraft: draft,
              action: 'draft',
              assistantMessage: assistantContent,
              userMsgId,
              assistantMsgId,
              payload: { success: true, action: 'draft', providerUsed: 'demo', isDemoResponse: false, draft },
            };
          } else {
            draft.pendingMediaReview = {
              kind: analysis.kind,
              fileName: urlPathName,
              mimeType: mimeType || 'application/octet-stream',
              sizeBytes: buf.length,
              url: directMediaUrl,
              source: 'url',
              summary: analysis.summary,
              isRelated: false,
              relevanceNote: analysis.relevanceNote,
            };
            const assistantContent = `Are you sure this is the right file? "${urlPathName}" appears to be: ${analysis.summary} (${analysis.relevanceNote}). Should I attach it anyway or would you like to use a different file?`;
            draft.chatMessages.push(
              { id: userMsgId, role: 'user', content: userDisplay, createdAt: new Date().toISOString() },
              {
                id: assistantMsgId,
                role: 'assistant',
                content: assistantContent,
                createdAt: new Date().toISOString(),
                mediaReviewOffer: {
                  fileName: urlPathName,
                  kind: analysis.kind,
                  summary: analysis.summary,
                  isRelated: false,
                  relevanceNote: analysis.relevanceNote,
                },
              }
            );
            draft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
            await draft.save();
            return {
              status: 200,
              savedDraft: draft,
              action: 'question',
              assistantMessage: assistantContent,
              userMsgId,
              assistantMsgId,
              payload: { success: true, action: 'question', providerUsed: 'demo', isDemoResponse: false, draft },
            };
          }
        }
      }
    } catch {
      // Fall through to standard AI chat if remote file cannot be fetched
    }
  }

  let aiResult;
  try {
    aiResult = await draftOrReviseCampaignWithAi({
      userMessage: cleanMsg,
      currentDraft: hasExistingDraft
        ? {
            prefix: draft.prefix || '',
            title: draft.title,
            heading: draft.heading,
            body: draft.body,
            footer: draft.footer,
          }
        : null,
      awaitingConfirmation: draft.awaitingConfirmation,
      hasExistingDraft,
      recentChatHistory: draft.chatMessages.slice(-10).map((m) => ({
        role: m.role,
        content: m.content,
      })),
      draftVersions: draft.draftVersions || [],
    });
  } catch (err) {
    return {
      status: 502,
      payload: {
        success: false,
        message: err instanceof Error ? err.message : 'Unable to generate campaign draft.',
      },
    };
  }

  // Re-fetch latest draft from MongoDB to check if a manual edit happened while AI was generating
  const latestDraft = await CampaignDraftModel.findOne({ draftId: draft.draftId });
  if (!latestDraft) {
    return {
      status: 404,
      payload: { success: false, message: 'Draft no longer exists.' },
    };
  }

  if (
    latestDraft.canonicalRevision > requestRevision &&
    !['show_versions', 'restore_version'].includes(aiResult.action)
  ) {
    return {
      status: 409,
      payload: {
        success: false,
        staleRevision: true,
        message: 'Draft was manually edited while AI was responding; newer manual revision preserved.',
        draft: latestDraft,
      },
    };
  }

  latestDraft.pendingSpellingFix = null;

  if (
    !latestDraft.mediaAttachment &&
    /\b(?:pdf|image|photo|picture|pic|poster|flyer|video|clip|file|document|doc|attachment|attach|upload)\b/i.test(cleanMsg) &&
    !/\b(?:without|no\s+file|skip\s+file|remove\s+file)\b/i.test(cleanMsg)
  ) {
    latestDraft.pendingMediaReminder = true;
  }

  if ((!latestDraft.draftVersions || latestDraft.draftVersions.length === 0) && (latestDraft.heading || latestDraft.body)) {
    recordDraftVersion(latestDraft, 'ai_create', 'Initial template');
  }

  const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
  const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
  const userChatMsg = {
    id: userMsgId,
    role: 'user' as const,
    content: userDisplay,
    createdAt: new Date().toISOString(),
  };

  let finalAssistantMessage = aiResult.assistantMessage;

  if (aiResult.action === 'advance_to_recipients') {
    if (latestDraft.pendingMediaReminder && !latestDraft.mediaAttachment) {
      finalAssistantMessage =
        'Before we move to recipients — earlier you mentioned attaching a file/PDF/image, and none is attached yet! Would you like to upload it now, or continue without a file?';
      latestDraft.awaitingConfirmation = false;
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
        mediaReminderOffer: {},
      });
    } else {
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
      });
      latestDraft.step = 'recipients';
      latestDraft.awaitingConfirmation = false;
    }
  } else if (aiResult.action === 'show_versions') {
    const cards = [...(latestDraft.draftVersions || [])];
    finalAssistantMessage =
      cards.length > 0
        ? aiResult.assistantMessage
        : 'No saved template versions yet — once your first draft is created, every version will appear here.';
    latestDraft.chatMessages.push(userChatMsg, {
      id: assistantMsgId,
      role: 'assistant' as const,
      content: finalAssistantMessage,
      createdAt: new Date().toISOString(),
      ...(cards.length > 0 ? { versionCards: cards } : {}),
    });
  } else if (aiResult.action === 'restore_version') {
    const versions = latestDraft.draftVersions || [];
    let targetVer: DraftVersionSnapshot | undefined;
    if (aiResult.targetVersionNumber) {
      targetVer = versions.find((v) => v.versionNumber === aiResult.targetVersionNumber);
    } else if (versions.length >= 2) {
      for (let i = versions.length - 1; i >= 0; i -= 1) {
        const v = versions[i];
        if (
          v.prefix !== (latestDraft.prefix || '') ||
          v.heading !== latestDraft.heading ||
          v.body !== latestDraft.body ||
          v.footer !== latestDraft.footer
        ) {
          targetVer = v;
          break;
        }
      }
      if (!targetVer) targetVer = versions[versions.length - 2];
    }

    if (!targetVer) {
      finalAssistantMessage =
        versions.length <= 1
          ? 'You are currently viewing the first saved template version — there are no earlier versions to revert to yet.'
          : `Version #${aiResult.targetVersionNumber || ''} was not found. Ask me to "show previous templates" to view all saved cards.`;
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
      });
    } else {
      latestDraft.prefix = targetVer.prefix || '';
      latestDraft.title = targetVer.title;
      latestDraft.heading = targetVer.heading;
      latestDraft.body = targetVer.body;
      latestDraft.footer = targetVer.footer;
      latestDraft.step = 'preview';
      latestDraft.awaitingConfirmation = true;
      latestDraft.canonicalRevision += 1;
      clearDraftTemplateApproval(latestDraft);
      recordDraftVersion(latestDraft, 'restore', `Reverted to Version #${targetVer.versionNumber}`, user);
      await CampaignModel.updateOne(
        { campaignId: latestDraft.campaignId },
        { $set: { title: latestDraft.title } }
      );
      finalAssistantMessage = `Restored Version #${targetVer.versionNumber} (${targetVer.heading || targetVer.title}) into your WhatsApp preview. Would you like further edits or shall we proceed?`;
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
      });
    }
  } else if (aiResult.action === 'draft') {
    const isInitial = (latestDraft.draftVersions || []).length === 0 && !hasExistingDraft;
    latestDraft.prefix = aiResult.prefix;
    latestDraft.title = aiResult.title;
    latestDraft.heading = aiResult.heading;
    latestDraft.body = aiResult.body;
    latestDraft.footer = aiResult.footer;
    latestDraft.step = 'preview';
    latestDraft.canonicalRevision += 1;
    clearDraftTemplateApproval(latestDraft);
    recordDraftVersion(latestDraft, isInitial ? 'ai_create' : 'ai_edit', isInitial ? 'Initial AI draft' : cleanMsg.slice(0, 80), user);
    await CampaignModel.updateOne(
      { campaignId: latestDraft.campaignId },
      { $set: { title: latestDraft.title } }
    );

    const urlRisk = detectUrlUtilityRisk(`${latestDraft.heading}\n${latestDraft.body}`);
    if (urlRisk.hasRiskyUrl) {
      const cleanedBody = latestDraft.body
        .replace(/\b(?:visit|click|open|check|see|at)\s+(?:https?:\/\/|www\.)[^\s]+/gi, 'contact the hospital coordinator office')
        .replace(/\b(?:https?:\/\/|www\.)[^\s]+/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      latestDraft.pendingUrlWarning = {
        urls: urlRisk.urls,
        reason: urlRisk.reason,
        adjustedSuggestion: {
          body: cleanedBody,
          summary: 'Removed link for 100% delivery without Meta blocking',
        },
      };
      latestDraft.awaitingConfirmation = false;
      finalAssistantMessage = `⚠️ Heads up: This message has a link (${urlRisk.urls.join(', ')}). ${urlRisk.reason} Do you want to keep the link and proceed, or should I adjust the template for 100% delivery so Meta won’t block it?`;
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
        urlWarningOffer: {
          urls: urlRisk.urls,
          reason: urlRisk.reason,
        },
      });
    } else {
      latestDraft.pendingUrlWarning = null;
      latestDraft.awaitingConfirmation = true;
      if (latestDraft.pendingMediaReminder && !latestDraft.mediaAttachment) {
        finalAssistantMessage = `${finalAssistantMessage} Since you also mentioned attaching a file, you can upload it now using the 📎 button or say "upload file"!`;
      }
      latestDraft.chatMessages.push(userChatMsg, {
        id: assistantMsgId,
        role: 'assistant' as const,
        content: finalAssistantMessage,
        createdAt: new Date().toISOString(),
      });
    }
  } else if (aiResult.action === 'request_upload') {
    latestDraft.awaitingConfirmation = false;
    latestDraft.chatMessages.push(userChatMsg, {
      id: assistantMsgId,
      role: 'assistant' as const,
      content: finalAssistantMessage,
      createdAt: new Date().toISOString(),
      uploadPrompt: {
        acceptedHint: 'PDF, Image, Video, or Document',
        guidance: aiResult.uploadGuidance || finalAssistantMessage,
      },
    });
  } else {
    latestDraft.awaitingConfirmation = false;
    latestDraft.chatMessages.push(userChatMsg, {
      id: assistantMsgId,
      role: 'assistant' as const,
      content: finalAssistantMessage,
      createdAt: new Date().toISOString(),
    });
  }

  latestDraft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
  await latestDraft.save();

  return {
    status: 200,
    savedDraft: latestDraft,
    action: aiResult.action,
    assistantMessage: finalAssistantMessage,
    userMsgId,
    assistantMsgId,
    payload: {
      success: true,
      action: aiResult.action,
      providerUsed: aiResult.providerUsed,
      isDemoResponse: aiResult.isDemoResponse,
      draft: latestDraft,
    },
  };
}

router.post('/drafts/:draftId/chat', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { message, clientRevision } = req.body as { message?: string; clientRevision?: number };
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    res.status(400).json({ success: false, message: 'Message cannot be empty.' });
    return;
  }

  recordAuditLog({
    user: req.user,
    category: 'chatbot',
    action: 'CAMPAIGN_AI_CHAT',
    resourceType: 'CampaignDraft',
    resourceId: draft.draftId,
    details: `Asked Campaign Assistant on "${draft.title}": "${cleanMsg.slice(0, 260)}"`,
    metadata: { campaignId: draft.campaignId, question: cleanMsg },
    ipAddress: req.ip,
  });

  const result = await processDraftChatTurn({
    draft,
    cleanMsg,
    clientRevision,
    user: req.user!,
  });
  res.status(result.status).json(result.payload);
});

router.post('/drafts/:draftId/voice', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const {
    audioBase64,
    mimeType = 'audio/webm',
    languageMode = 'auto',
    ttsProvider = 'auto',
    voiceReplyEnabled = true,
    clientRevision,
  } = req.body as {
    audioBase64?: string;
    mimeType?: string;
    languageMode?: VoiceLanguageMode;
    ttsProvider?: VoiceTtsProviderChoice;
    voiceReplyEnabled?: boolean;
    clientRevision?: number;
  };

  if (!audioBase64 || typeof audioBase64 !== 'string') {
    res.status(400).json({ success: false, message: 'Audio recording data is required.' });
    return;
  }

  let sttResult;
  try {
    sttResult = await transcribeVoiceCommand({
      audioBase64,
      mimeType,
      languageMode,
      hasExistingDraft: Boolean(draft.heading.trim() || draft.body.trim()),
    });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to transcribe recorded voice message.',
    });
    return;
  }

  const priorUserChat = (draft.chatMessages || []).filter((m) => m.role === 'user');
  const replyLanguage = resolveStickyConversationLanguage({
    currentText: sttResult.transcript,
    currentDetected: sttResult.spokenLanguage,
    recentUserMessages: priorUserChat,
  });

  const turn = await processDraftChatTurn({
    draft,
    cleanMsg: sttResult.englishCommand,
    displayUserMessage: sttResult.transcript,
    clientRevision,
    user: req.user!,
  });

  if (turn.status !== 200 || !turn.savedDraft) {
    res.status(turn.status).json(turn.payload);
    return;
  }

  const spokenText = await buildMatchedSpokenReply({
    assistantMessage: turn.assistantMessage || '',
    action: turn.action || 'draft',
    draftHeading: turn.savedDraft.heading,
    draftBody: turn.savedDraft.body,
    spokenLanguage: replyLanguage,
    awaitingConfirmation: turn.savedDraft.awaitingConfirmation,
    hasVersionCards: (turn.savedDraft.draftVersions || []).length > 0,
  });
  const synth = voiceReplyEnabled
    ? await synthesizeVoiceReply({
        text: spokenText,
        language: replyLanguage,
        providerOverride: ttsProvider,
      })
    : {
        audioBase64: null,
        mimeType: null,
        providerUsed: 'none' as const,
        voiceProfile: resolveVoiceProfile(replyLanguage).voiceProfile,
        spokenText,
        spokenLanguage: replyLanguage,
      };

  // Attach voice metadata onto newly appended user & assistant messages matching the user's spoken language
  const updatedUserMsg = turn.savedDraft.chatMessages.find((m) => m.id === turn.userMsgId);
  if (updatedUserMsg) {
    updatedUserMsg.voiceMeta = {
      inputMode: 'voice',
      spokenLanguage: replyLanguage,
      sttProvider: sttResult.sttProvider,
    };
  }
  const updatedAssistantMsg = turn.savedDraft.chatMessages.find((m) => m.id === turn.assistantMsgId);
  if (updatedAssistantMsg) {
    if (spokenText) {
      updatedAssistantMsg.content = spokenText;
    }
    updatedAssistantMsg.voiceMeta = {
      inputMode: 'voice',
      spokenLanguage: replyLanguage,
      spokenText,
      sttProvider: sttResult.sttProvider,
      ttsProvider: synth.providerUsed,
      voiceProfile: synth.voiceProfile,
      ...(synth.ttsWarning ? { ttsWarning: synth.ttsWarning } : {}),
    };
  }
  await turn.savedDraft.save();

  res.json({
    ...turn.payload,
    draft: turn.savedDraft,
    voice: {
      transcript: sttResult.transcript,
      englishCommand: sttResult.englishCommand,
      spokenLanguage: replyLanguage,
      spokenText,
      sttProvider: sttResult.sttProvider,
      ttsProvider: synth.providerUsed,
      voiceProfile: synth.voiceProfile,
      ttsWarning: synth.ttsWarning,
      audioBase64: synth.audioBase64,
      mimeType: synth.mimeType,
    },
  });
});

router.post('/drafts/:draftId/upload-media', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { fileName, mimeType, fileBase64, url } = req.body as {
    fileName?: string;
    mimeType?: string;
    fileBase64?: string;
    url?: string;
  };

  let buf: Buffer;
  let resolvedName = (fileName || 'uploaded-file').trim();
  let resolvedMime = (mimeType || '').trim();
  let finalUrl = '';
  let source: 'upload' | 'url' = 'upload';

  if (url && typeof url === 'string' && url.trim()) {
    source = 'url';
    finalUrl = url.trim();
    try {
      const parsedUrl = new URL(finalUrl);
      if (/google\./i.test(parsedUrl.hostname) && parsedUrl.pathname.includes('imgres')) {
        const directImg = parsedUrl.searchParams.get('imgurl');
        if (directImg && /^https?:\/\//i.test(directImg)) {
          finalUrl = directImg;
        }
      }
    } catch {
      res.status(400).json({ success: false, message: 'Please enter a valid http/https file URL.' });
      return;
    }

    let fetched: globalThis.Response;
    try {
      fetched = await fetch(finalUrl, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      res.status(400).json({
        success: false,
        message: err instanceof Error ? `Unable to download online file: ${err.message}` : 'Unable to download online file.',
      });
      return;
    }
    if (!fetched.ok) {
      res.status(400).json({ success: false, message: `Unable to fetch online file (HTTP ${fetched.status}).` });
      return;
    }
    const contentType = (fetched.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
      res.status(400).json({
        success: false,
        message: 'This URL points to a webpage (HTML), not a direct PDF, image, or video file. Please paste the direct file URL or upload from your computer.',
      });
      return;
    }
    buf = Buffer.from(await fetched.arrayBuffer());
    if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
      res.status(400).json({ success: false, message: 'Online file must be between 1 byte and 18 MB.' });
      return;
    }
    resolvedMime = resolvedMime || contentType || 'application/octet-stream';
    if (!fileName) {
      try {
        resolvedName = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'online-file');
      } catch {
        resolvedName = 'online-file';
      }
    }
  } else if (fileBase64 && typeof fileBase64 === 'string') {
    const cleanB64 = fileBase64.includes(',') ? fileBase64.split(',').pop() || '' : fileBase64;
    buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
      res.status(400).json({ success: false, message: 'File must be between 1 byte and 18 MB.' });
      return;
    }
    const safeName = resolvedName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80) || 'file';
    const diskName = `${draft.draftId}_${Date.now()}_${safeName}`;
    const campaignsDir = path.resolve(process.cwd(), 'uploads/campaigns');
    fs.mkdirSync(campaignsDir, { recursive: true });
    fs.writeFileSync(path.join(campaignsDir, diskName), buf);
    finalUrl = `/api/uploads/campaigns/${diskName}`;
  } else {
    res.status(400).json({ success: false, message: 'Provide a file upload or online file URL.' });
    return;
  }

  const analysis = await analyzeUploadedMediaForCampaign({
    fileName: resolvedName,
    mimeType: resolvedMime,
    buffer: buf,
    campaignTitle: draft.title,
    campaignHeading: draft.heading,
    campaignBody: draft.body,
  });

  // Mark any active upload prompts as resolved
  for (const msg of draft.chatMessages) {
    if (msg.uploadPrompt && !msg.uploadPrompt.dismissed) {
      msg.uploadPrompt.dismissed = true;
    }
  }

  const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
  const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;

  if (analysis.isRelated) {
    draft.mediaAttachment = {
      kind: analysis.kind,
      fileName: resolvedName,
      mimeType: resolvedMime || 'application/octet-stream',
      sizeBytes: buf.length,
      url: finalUrl,
      source,
      summary: analysis.summary,
      isRelated: true,
      relevanceNote: analysis.relevanceNote,
    };
    draft.pendingMediaReview = null;
    draft.pendingMediaReminder = false;
    draft.canonicalRevision += 1;
    if (draft.heading || draft.body) {
      draft.step = 'preview';
      draft.awaitingConfirmation = true;
    }
    clearDraftTemplateApproval(draft);

    const assistantContent = `I read "${resolvedName}" (${analysis.kind}): ${analysis.summary} It matches your campaign, so I’ve attached it to your WATI Utility template preview. Ready to proceed or want any edits?`;
    draft.chatMessages.push(
      {
        id: userMsgId,
        role: 'user',
        content: `Uploaded ${analysis.kind}: ${resolvedName}`,
        createdAt: new Date().toISOString(),
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: assistantContent,
        createdAt: new Date().toISOString(),
      }
    );
  } else {
    draft.pendingMediaReview = {
      kind: analysis.kind,
      fileName: resolvedName,
      mimeType: resolvedMime || 'application/octet-stream',
      sizeBytes: buf.length,
      url: finalUrl,
      source,
      summary: analysis.summary,
      isRelated: false,
      relevanceNote: analysis.relevanceNote,
    };
    draft.awaitingConfirmation = false;
    const assistantContent = `Are you sure this is the right file? You uploaded "${resolvedName}" — ${analysis.summary} (${analysis.relevanceNote}). It doesn’t seem related to your campaign. Should I attach it anyway or upload a different file?`;
    draft.chatMessages.push(
      {
        id: userMsgId,
        role: 'user',
        content: `Uploaded ${analysis.kind}: ${resolvedName}`,
        createdAt: new Date().toISOString(),
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: assistantContent,
        createdAt: new Date().toISOString(),
        mediaReviewOffer: {
          fileName: resolvedName,
          kind: analysis.kind,
          summary: analysis.summary,
          isRelated: false,
          relevanceNote: analysis.relevanceNote,
        },
      }
    );
  }

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft, analysis });
});

router.post('/drafts/:draftId/cancel-upload', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  draft.pendingMediaReview = null;
  for (const msg of draft.chatMessages) {
    if (msg.uploadPrompt) msg.uploadPrompt.dismissed = true;
  }
  draft.chatMessages.push({
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    content: 'Upload cancelled. If you want to upload again just tell me, or if you want to use an online file just drop the URL here in chat!',
    createdAt: new Date().toISOString(),
  });
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-media-review', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'attach' | 'reject' };
  const pending = draft.pendingMediaReview;
  if (!pending) {
    res.status(400).json({ success: false, message: 'No pending media review to resolve.' });
    return;
  }

  for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
    if (draft.chatMessages[i].mediaReviewOffer && !draft.chatMessages[i].mediaReviewOffer!.resolved) {
      draft.chatMessages[i].mediaReviewOffer!.resolved = decision === 'attach' ? 'attached' : 'rejected';
      break;
    }
  }

  if (decision === 'attach') {
    draft.mediaAttachment = { ...pending };
    draft.pendingMediaReview = null;
    draft.pendingMediaReminder = false;
    draft.canonicalRevision += 1;
    draft.step = 'preview';
    draft.awaitingConfirmation = true;
    clearDraftTemplateApproval(draft);
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: `Okay, I’ve attached "${pending.fileName}" to your WATI Utility template preview. Would you like any other edits or shall we proceed?`,
      createdAt: new Date().toISOString(),
    });
  } else {
    draft.pendingMediaReview = null;
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'No problem — I skipped that file. Please upload the right file or drop an online file URL in chat.',
      createdAt: new Date().toISOString(),
      uploadPrompt: {
        acceptedHint: 'PDF, Image, Video, or Document',
        guidance: 'Pick the right file from your Downloads/Desktop folder or drop an online file URL in chat.',
      },
    });
  }

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-url-warning', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'keep' | 'adjust' | 'shorten' };
  const origin = resolvePublicRequestOrigin(req) || ENV.PUBLIC_MEDIA_ORIGIN || ENV.FRONTEND_ORIGIN || 'http://localhost:1006';
  await resolveUrlWarningInDraft(draft, decision || 'keep', origin, req.user!);

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-media-reminder', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'upload' | 'skip' };
  for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
    if (draft.chatMessages[i].mediaReminderOffer && !draft.chatMessages[i].mediaReminderOffer!.resolved) {
      draft.chatMessages[i].mediaReminderOffer!.resolved = decision === 'upload' ? 'uploaded' : 'skipped';
      break;
    }
  }

  if (decision === 'upload') {
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'Great! Please choose your file in the upload popup (or paste an online file URL).',
      createdAt: new Date().toISOString(),
      uploadPrompt: {
        acceptedHint: 'PDF, Image, Video, or Document',
        guidance: 'Pick your file from Downloads/Desktop or paste an online file URL.',
      },
    });
    draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
    await draft.save();
    res.json({ success: true, action: 'request_upload', draft });
    return;
  }

  draft.pendingMediaReminder = false;
  draft.step = 'recipients';
  draft.awaitingConfirmation = false;
  draft.chatMessages.push({
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    content: 'Okay, continuing without a file attachment — moving to recipient selection.',
    createdAt: new Date().toISOString(),
  });
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, action: 'advance_to_recipients', draft });
});

router.delete('/drafts/:draftId/media', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }
  draft.mediaAttachment = null;
  draft.pendingMediaReview = null;
  draft.canonicalRevision += 1;
  clearDraftTemplateApproval(draft);
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/voice/tts', authenticate, async (req: AuthRequest, res: Response) => {
  const { text, language, ttsProvider = 'auto' } = req.body as {
    text?: string;
    language?: 'auto' | 'en' | 'ta';
    ttsProvider?: VoiceTtsProviderChoice;
  };
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    res.status(400).json({ success: false, message: 'Text is required for speech synthesis.' });
    return;
  }

  const resolvedLang =
    language === 'en' || language === 'ta' ? language : detectSpokenLanguage(cleanText);
  const synth = await synthesizeVoiceReply({
    text: cleanText.slice(0, 480),
    language: resolvedLang,
    providerOverride: ttsProvider,
  });

  res.json({
    success: true,
    ...synth,
  });
});

async function executeRecipientAssistantTurn(params: {
  draft: ICampaignDraft;
  commandEnglish: string;
  userDisplay: string;
  spokenLanguage: 'en' | 'ta';
  clientSelectedEmployeeIds?: string[];
  user: { userId: string; name: string; email: string };
}) {
  const { draft, commandEnglish, userDisplay, spokenLanguage, clientSelectedEmployeeIds, user } = params;
  if (Array.isArray(clientSelectedEmployeeIds)) {
    draft.selectedEmployeeIds = Array.from(new Set(clientSelectedEmployeeIds.map(String)));
  }

  const ranking = isCreatorRanking(commandEnglish)
    ? await operationalReport(commandEnglish, {intent: 'creator_ranking', ...questionPeriod(commandEnglish)})
    : undefined;
  const result: Awaited<ReturnType<typeof processRecipientAssistantCommand>> = ranking ? {
    replyText: [ranking.answer, ...(ranking.tablePreview || []).map(row => `${row.Login}: ${row.Campaigns}`)].join('\n'),
    selectedEmployeeIds: draft.selectedEmployeeIds,
    pendingState: draft.recipientPendingState ?? null,
    uiEffect: { type: 'none' },
  } : await processRecipientAssistantCommand({
    userMessage: commandEnglish,
    originalUserMessage: userDisplay,
    draft: {
      selectedEmployeeIds: draft.selectedEmployeeIds,
      recipientPendingState: draft.recipientPendingState ?? null,
      recipientChatMessages: draft.recipientChatMessages || [],
    },
    spokenLanguage,
  });

  if (!Array.isArray(draft.recipientChatMessages)) {
    draft.recipientChatMessages = [];
  }

  const userMsgId = `rmsg_${crypto.randomUUID().slice(0, 8)}`;
  const assistantMsgId = `rmsg_${crypto.randomUUID().slice(0, 8)}`;

  draft.selectedEmployeeIds = result.selectedEmployeeIds;
  draft.recipientPendingState = result.pendingState;
  draft.recipientChatMessages.push(
    {
      id: userMsgId,
      role: 'user',
      content: userDisplay,
      createdAt: new Date().toISOString(),
    },
    {
      id: assistantMsgId,
      role: 'assistant',
      content: result.replyText,
      createdAt: new Date().toISOString(),
      ...(result.candidateOptions && result.candidateOptions.length > 0
        ? {
            candidateOptions: result.candidateOptions,
            listMode: result.listMode,
            candidateAction: result.candidateAction,
            departmentName: result.departmentName,
          }
        : {}),
    }
  );
  draft.updatedBy = { userId: user.userId, name: user.name, email: user.email };
  await draft.save();

  return {
    draft,
    replyText: result.replyText,
    uiEffect: result.uiEffect,
    userMsgId,
    assistantMsgId,
  };
}

router.post('/drafts/:draftId/recipient-chat', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { message, selectedEmployeeIds, preferredLanguage } = req.body as {
    message?: string;
    selectedEmployeeIds?: string[];
    preferredLanguage?: 'en' | 'ta';
  };
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    res.status(400).json({ success: false, message: 'Message cannot be empty.' });
    return;
  }

  recordAuditLog({
    user: req.user,
    category: 'chatbot',
    action: 'RECIPIENT_AI_CHAT',
    resourceType: 'CampaignDraft',
    resourceId: draft.draftId,
    details: `Asked Recipient Assistant on "${draft.title}": "${cleanMsg.slice(0, 260)}"`,
    metadata: { campaignId: draft.campaignId, question: cleanMsg },
    ipAddress: req.ip,
  });

  const detected = detectSpokenLanguage(cleanMsg);
  const priorRecipientUserMsgs = (draft.recipientChatMessages || []).filter((m) => m.role === 'user');
  const replyLang: 'en' | 'ta' = resolveStickyConversationLanguage({
    currentText: cleanMsg,
    currentDetected: detected === 'ta' ? 'ta' : preferredLanguage === 'ta' && priorRecipientUserMsgs.length === 0 ? 'ta' : detected,
    recentUserMessages: priorRecipientUserMsgs,
  });
  const englishCommand = detected === 'ta' ? await translateTamilToEnglishRecipientCommand(cleanMsg) : cleanMsg;

  const turn = await executeRecipientAssistantTurn({
    draft,
    commandEnglish: englishCommand,
    userDisplay: cleanMsg,
    spokenLanguage: replyLang,
    clientSelectedEmployeeIds: selectedEmployeeIds,
    user: req.user!,
  });

  res.json({
    success: true,
    draft: turn.draft,
    uiEffect: turn.uiEffect,
  });
});

router.post('/drafts/:draftId/recipient-voice', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const {
    audioBase64,
    mimeType = 'audio/webm',
    languageMode = 'auto',
    ttsProvider = 'auto',
    voiceReplyEnabled = true,
    selectedEmployeeIds,
  } = req.body as {
    audioBase64?: string;
    mimeType?: string;
    languageMode?: VoiceLanguageMode;
    ttsProvider?: VoiceTtsProviderChoice;
    voiceReplyEnabled?: boolean;
    selectedEmployeeIds?: string[];
  };

  if (!audioBase64 || typeof audioBase64 !== 'string') {
    res.status(400).json({ success: false, message: 'Audio recording data is required.' });
    return;
  }

  let sttResult;
  try {
    sttResult = await transcribeVoiceCommand({
      audioBase64,
      mimeType,
      languageMode,
      hasExistingDraft: true,
      context: 'recipient',
    });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to transcribe recorded voice message.',
    });
    return;
  }

  const priorRecipientUserMsgs = (draft.recipientChatMessages || []).filter((m) => m.role === 'user');
  const replyLanguage = resolveStickyConversationLanguage({
    currentText: sttResult.transcript,
    currentDetected: sttResult.spokenLanguage,
    recentUserMessages: priorRecipientUserMsgs,
  });

  const turn = await executeRecipientAssistantTurn({
    draft,
    commandEnglish: sttResult.englishCommand,
    userDisplay: sttResult.transcript,
    spokenLanguage: replyLanguage,
    clientSelectedEmployeeIds: selectedEmployeeIds,
    user: req.user!,
  });
  const synth = voiceReplyEnabled
    ? await synthesizeVoiceReply({
        text: turn.replyText,
        language: replyLanguage,
        providerOverride: ttsProvider,
      })
    : {
        audioBase64: null,
        mimeType: null,
        providerUsed: 'none' as const,
        voiceProfile: resolveVoiceProfile(replyLanguage).voiceProfile,
        spokenText: turn.replyText,
        spokenLanguage: replyLanguage,
      };

  const list = turn.draft.recipientChatMessages || [];
  const uMsg = list.find((m) => m.id === turn.userMsgId);
  if (uMsg) {
    uMsg.voiceMeta = {
      inputMode: 'voice',
      spokenLanguage: replyLanguage,
      sttProvider: sttResult.sttProvider,
    };
  }
  const aMsg = list.find((m) => m.id === turn.assistantMsgId);
  if (aMsg) {
    aMsg.voiceMeta = {
      inputMode: 'voice',
      spokenLanguage: replyLanguage,
      spokenText: turn.replyText,
      sttProvider: sttResult.sttProvider,
      ttsProvider: synth.providerUsed,
      voiceProfile: synth.voiceProfile,
      ...(synth.ttsWarning ? { ttsWarning: synth.ttsWarning } : {}),
    };
  }
  await turn.draft.save();

  res.json({
    success: true,
    draft: turn.draft,
    uiEffect: turn.uiEffect,
    voice: {
      transcript: sttResult.transcript,
      englishCommand: sttResult.englishCommand,
      spokenLanguage: replyLanguage,
      spokenText: turn.replyText,
      sttProvider: sttResult.sttProvider,
      ttsProvider: synth.providerUsed,
      voiceProfile: synth.voiceProfile,
      ttsWarning: synth.ttsWarning,
      audioBase64: synth.audioBase64,
      mimeType: synth.mimeType,
    },
  });
});

router.post('/drafts/:draftId/upload-media', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { fileName, mimeType, fileBase64, url } = req.body as {
    fileName?: string;
    mimeType?: string;
    fileBase64?: string;
    url?: string;
  };

  let buf: Buffer;
  let resolvedName = (fileName || 'uploaded-file').trim();
  let resolvedMime = (mimeType || '').trim();
  let finalUrl = '';
  let source: 'upload' | 'url' = 'upload';

  if (url && typeof url === 'string' && url.trim()) {
    source = 'url';
    finalUrl = url.trim();
    try {
      const parsedUrl = new URL(finalUrl);
      if (/google\./i.test(parsedUrl.hostname) && parsedUrl.pathname.includes('imgres')) {
        const directImg = parsedUrl.searchParams.get('imgurl');
        if (directImg && /^https?:\/\//i.test(directImg)) {
          finalUrl = directImg;
        }
      }
    } catch {
      res.status(400).json({ success: false, message: 'Please enter a valid http/https file URL.' });
      return;
    }

    let fetched: globalThis.Response;
    try {
      fetched = await fetch(finalUrl, { signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      res.status(400).json({
        success: false,
        message: err instanceof Error ? `Unable to download online file: ${err.message}` : 'Unable to download online file.',
      });
      return;
    }
    if (!fetched.ok) {
      res.status(400).json({ success: false, message: `Unable to fetch online file (HTTP ${fetched.status}).` });
      return;
    }
    const contentType = (fetched.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
      res.status(400).json({
        success: false,
        message: 'This URL points to a webpage (HTML), not a direct PDF, image, or video file. Please paste the direct file URL or upload from your computer.',
      });
      return;
    }
    buf = Buffer.from(await fetched.arrayBuffer());
    if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
      res.status(400).json({ success: false, message: 'Online file must be between 1 byte and 18 MB.' });
      return;
    }
    resolvedMime = resolvedMime || contentType || 'application/octet-stream';
    if (!fileName) {
      try {
        resolvedName = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'online-file');
      } catch {
        resolvedName = 'online-file';
      }
    }
  } else if (fileBase64 && typeof fileBase64 === 'string') {
    const cleanB64 = fileBase64.includes(',') ? fileBase64.split(',').pop() || '' : fileBase64;
    buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0 || buf.length > 18 * 1024 * 1024) {
      res.status(400).json({ success: false, message: 'File must be between 1 byte and 18 MB.' });
      return;
    }
    const safeName = resolvedName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80) || 'file';
    const diskName = `${draft.draftId}_${Date.now()}_${safeName}`;
    const campaignsDir = path.resolve(process.cwd(), 'uploads/campaigns');
    fs.mkdirSync(campaignsDir, { recursive: true });
    fs.writeFileSync(path.join(campaignsDir, diskName), buf);
    finalUrl = `/api/uploads/campaigns/${diskName}`;
  } else {
    res.status(400).json({ success: false, message: 'Provide a file upload or online file URL.' });
    return;
  }

  const analysis = await analyzeUploadedMediaForCampaign({
    fileName: resolvedName,
    mimeType: resolvedMime,
    buffer: buf,
    campaignTitle: draft.title,
    campaignHeading: draft.heading,
    campaignBody: draft.body,
  });

  // Mark any active upload prompts as resolved
  for (const msg of draft.chatMessages) {
    if (msg.uploadPrompt && !msg.uploadPrompt.dismissed) {
      msg.uploadPrompt.dismissed = true;
    }
  }

  const userMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;
  const assistantMsgId = `msg_${crypto.randomUUID().slice(0, 8)}`;

  if (analysis.isRelated) {
    draft.mediaAttachment = {
      kind: analysis.kind,
      fileName: resolvedName,
      mimeType: resolvedMime || 'application/octet-stream',
      sizeBytes: buf.length,
      url: finalUrl,
      source,
      summary: analysis.summary,
      isRelated: true,
      relevanceNote: analysis.relevanceNote,
    };
    draft.pendingMediaReview = null;
    draft.pendingMediaReminder = false;
    draft.canonicalRevision += 1;
    if (draft.heading || draft.body) {
      draft.step = 'preview';
      draft.awaitingConfirmation = true;
    }
    clearDraftTemplateApproval(draft);

    const assistantContent = `I read "${resolvedName}" (${analysis.kind}): ${analysis.summary} It matches your campaign, so I’ve attached it to your WATI Utility template preview. Ready to proceed or want any edits?`;
    draft.chatMessages.push(
      {
        id: userMsgId,
        role: 'user',
        content: `Uploaded ${analysis.kind}: ${resolvedName}`,
        createdAt: new Date().toISOString(),
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: assistantContent,
        createdAt: new Date().toISOString(),
      }
    );
  } else {
    draft.pendingMediaReview = {
      kind: analysis.kind,
      fileName: resolvedName,
      mimeType: resolvedMime || 'application/octet-stream',
      sizeBytes: buf.length,
      url: finalUrl,
      source,
      summary: analysis.summary,
      isRelated: false,
      relevanceNote: analysis.relevanceNote,
    };
    draft.awaitingConfirmation = false;
    const assistantContent = `Are you sure this is the right file? You uploaded "${resolvedName}" — ${analysis.summary} (${analysis.relevanceNote}). It doesn’t seem related to your campaign. Should I attach it anyway or upload a different file?`;
    draft.chatMessages.push(
      {
        id: userMsgId,
        role: 'user',
        content: `Uploaded ${analysis.kind}: ${resolvedName}`,
        createdAt: new Date().toISOString(),
      },
      {
        id: assistantMsgId,
        role: 'assistant',
        content: assistantContent,
        createdAt: new Date().toISOString(),
        mediaReviewOffer: {
          fileName: resolvedName,
          kind: analysis.kind,
          summary: analysis.summary,
          isRelated: false,
          relevanceNote: analysis.relevanceNote,
        },
      }
    );
  }

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft, analysis });
});

router.post('/drafts/:draftId/cancel-upload', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  draft.pendingMediaReview = null;
  for (const msg of draft.chatMessages) {
    if (msg.uploadPrompt) msg.uploadPrompt.dismissed = true;
  }
  draft.chatMessages.push({
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    content: 'Upload cancelled. If you want to upload again just tell me, or if you want to use an online file just drop the URL here in chat!',
    createdAt: new Date().toISOString(),
  });
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-media-review', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'attach' | 'reject' };
  const pending = draft.pendingMediaReview;
  if (!pending) {
    res.status(400).json({ success: false, message: 'No pending media review to resolve.' });
    return;
  }

  for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
    if (draft.chatMessages[i].mediaReviewOffer && !draft.chatMessages[i].mediaReviewOffer!.resolved) {
      draft.chatMessages[i].mediaReviewOffer!.resolved = decision === 'attach' ? 'attached' : 'rejected';
      break;
    }
  }

  if (decision === 'attach') {
    draft.mediaAttachment = { ...pending };
    draft.pendingMediaReview = null;
    draft.pendingMediaReminder = false;
    draft.canonicalRevision += 1;
    draft.step = 'preview';
    draft.awaitingConfirmation = true;
    clearDraftTemplateApproval(draft);
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: `Okay, I’ve attached "${pending.fileName}" to your WATI Utility template preview. Would you like any other edits or shall we proceed?`,
      createdAt: new Date().toISOString(),
    });
  } else {
    draft.pendingMediaReview = null;
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'No problem — I skipped that file. Please upload the right file or drop an online file URL in chat.',
      createdAt: new Date().toISOString(),
      uploadPrompt: {
        acceptedHint: 'PDF, Image, Video, or Document',
        guidance: 'Pick the right file from your Downloads/Desktop folder or drop an online file URL in chat.',
      },
    });
  }

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-url-warning', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'keep' | 'adjust' | 'shorten' };
  const origin = resolvePublicRequestOrigin(req) || ENV.PUBLIC_MEDIA_ORIGIN || ENV.FRONTEND_ORIGIN || 'http://localhost:1006';
  await resolveUrlWarningInDraft(draft, decision || 'keep', origin, req.user!);

  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

router.post('/drafts/:draftId/resolve-media-reminder', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const { decision } = req.body as { decision?: 'upload' | 'skip' };
  for (let i = draft.chatMessages.length - 1; i >= 0; i -= 1) {
    if (draft.chatMessages[i].mediaReminderOffer && !draft.chatMessages[i].mediaReminderOffer!.resolved) {
      draft.chatMessages[i].mediaReminderOffer!.resolved = decision === 'upload' ? 'uploaded' : 'skipped';
      break;
    }
  }

  if (decision === 'upload') {
    draft.chatMessages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: 'Great! Please choose your file in the upload popup (or paste an online file URL).',
      createdAt: new Date().toISOString(),
      uploadPrompt: {
        acceptedHint: 'PDF, Image, Video, or Document',
        guidance: 'Pick your file from Downloads/Desktop or paste an online file URL.',
      },
    });
    draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
    await draft.save();
    res.json({ success: true, action: 'request_upload', draft });
    return;
  }

  draft.pendingMediaReminder = false;
  draft.step = 'recipients';
  draft.awaitingConfirmation = false;
  draft.chatMessages.push({
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    role: 'assistant',
    content: 'Okay, continuing without a file attachment — moving to recipient selection.',
    createdAt: new Date().toISOString(),
  });
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, action: 'advance_to_recipients', draft });
});

router.delete('/drafts/:draftId/media', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }
  draft.mediaAttachment = null;
  draft.pendingMediaReview = null;
  draft.canonicalRevision += 1;
  clearDraftTemplateApproval(draft);
  draft.updatedBy = { userId: req.user!.userId, name: req.user!.name, email: req.user!.email };
  await draft.save();
  res.json({ success: true, draft });
});

// Restore a specific historical template version by clicking a version card in chat
router.post('/drafts/:draftId/versions/:versionNumber/restore', authenticate, async (req: AuthRequest, res: Response) => {
  const draft = await CampaignDraftModel.findOne({ draftId: String(req.params.draftId) });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Draft not found.' });
    return;
  }

  const verNum = Number(req.params.versionNumber);
  const target = (draft.draftVersions || []).find((v) => v.versionNumber === verNum);
  if (!target) {
    res.status(404).json({ success: false, message: `Template version #${verNum} not found.` });
    return;
  }

  draft.prefix = target.prefix || '';
  draft.title = target.title || draft.title;
  draft.heading = target.heading;
  draft.body = target.body;
  draft.footer = target.footer;
  draft.step = 'preview';
  draft.awaitingConfirmation = true;
  draft.pendingSpellingFix = null;
  draft.canonicalRevision += 1;
  clearDraftTemplateApproval(draft);
  recordDraftVersion(draft, 'restore', `Selected Version #${target.versionNumber}`, req.user!);

  draft.chatMessages.push(
    {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'user',
      content: `Chose Version #${target.versionNumber}: ${target.heading || target.title}`,
      createdAt: new Date().toISOString(),
    },
    {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: `Great choice! I've updated the right-side preview with Version #${target.versionNumber} (${target.heading || target.title}). Would you like to edit anything else or shall we proceed?`,
      createdAt: new Date().toISOString(),
    }
  );

  draft.updatedBy = {
    userId: req.user!.userId,
    name: req.user!.name,
    email: req.user!.email,
  };
  await CampaignModel.updateOne(
    { campaignId: draft.campaignId },
    { $set: { title: draft.title } }
  );
  await draft.save();

  recordAuditLog({
    user: req.user,
    category: 'campaign',
    action: 'CAMPAIGN_VERSION_RESTORED',
    resourceType: 'CampaignDraft',
    resourceId: draft.draftId,
    details: `Restored version v${req.params.versionNumber} on campaign "${draft.title}".`,
    metadata: { campaignId: draft.campaignId, versionNumber: req.params.versionNumber },
    ipAddress: req.ip,
  });

  res.json({ success: true, draft });
});

// 7. Templates & Confirmed Campaign Runs
router.get('/templates', authenticate, async (_req: AuthRequest, res: Response) => {
  try {
    const templates = await WatiAdapter.listTemplates();
    res.json({ success: true, templates });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Failed to load templates.',
    });
  }
});

const ConfirmRunSchema = z.object({
  draftId: z.string().min(1),
  sendMode: z.enum(['now', 'schedule']),
  scheduledLocalDateTime: z.string().optional(),
  confirmationIdempotencyKey: z.string().min(6).max(120),
  demoSimulatePending: z.boolean().optional(),
  demoApprovalDelayMs: z.number().int().min(0).max(120000).optional(),
});

router.post('/runs', authenticate, async (req: AuthRequest, res: Response) => {
  const parsedBody = ConfirmRunSchema.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json({
      success: false,
      message: 'Invalid campaign confirmation payload.',
      issues: parsedBody.error.issues,
    });
    return;
  }

  const input = parsedBody.data;

  // Idempotent replay check (protects against double clicks & client retries)
  const existingRun = await CampaignRunModel.findOne({
    confirmationIdempotencyKey: input.confirmationIdempotencyKey,
  }).lean();
  if (existingRun) {
    res.json({
      success: true,
      idempotentReplay: true,
      run: existingRun,
    });
    return;
  }

  const draft = await CampaignDraftModel.findOne({ draftId: input.draftId });
  if (!draft || !await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
    res.status(404).json({ success: false, message: 'Campaign draft not found.' });
    return;
  }

  if (!draft.body.trim()) {
    res.status(400).json({ success: false, message: 'Campaign message body cannot be empty.' });
    return;
  }

  let requestedSendAt = new Date();
  if (input.sendMode === 'schedule') {
    if (!input.scheduledLocalDateTime) {
      res.status(400).json({ success: false, message: 'Scheduled date and time are required.' });
      return;
    }
    const utcDate = parseLocalDateTimeToUtc(input.scheduledLocalDateTime, ENV.APP_TIMEZONE);
    if (!utcDate) {
      res.status(400).json({ success: false, message: 'Invalid scheduled date/time format.' });
      return;
    }
    if (utcDate.getTime() <= Date.now()) {
      res.status(400).json({
        success: false,
        message: 'Scheduled time must be in the future (' + ENV.APP_TIMEZONE + ').',
      });
      return;
    }
    requestedSendAt = utcDate;
  }

  // Resolve and validate audience snapshot + deduplicate normalized phones
  const audience = await resolveAndValidateAudience(draft.selectedEmployeeIds);
  if (audience.uniqueRecipients.length === 0) {
    res.status(400).json({
      success: false,
      message: 'At least one eligible recipient with a valid opted-in WhatsApp number is required.',
    });
    return;
  }

  // Reuse existing MessageVersion when "Use again" locked the message, or create immutable MessageVersion
  let messageVersionId = draft.sourceMessageVersionId;
  let templateResolution: Awaited<ReturnType<typeof WatiAdapter.resolveOrSubmitTemplate>>;

  if (draft.isMessageLocked && messageVersionId) {
    const existingVer = await MessageVersionModel.findOne({ versionId: messageVersionId }).lean();
    if (!existingVer) {
      res.status(404).json({ success: false, message: 'Locked message version not found.' });
      return;
    }
    const existingSynced = existingVer.providerTemplateName
      ? await WatiAdapter.syncTemplateStatus(existingVer.providerTemplateName)
      : null;
    if (existingSynced && existingVer.providerTemplateName) {
      templateResolution = {
        templateName: existingVer.providerTemplateName,
        status: existingSynced.status,
        compiledText: existingVer.compiledText,
        parameters: existingVer.parameters || [],
        contentHash: existingVer.contentHash,
        reusedExisting: true,
        rejectionReason: existingSynced.rejectionReason,
      };
    } else {
      templateResolution = await WatiAdapter.resolveOrSubmitTemplate({
        prefix: existingVer.prefix || '',
        title: existingVer.title,
        heading: existingVer.heading,
        body: existingVer.body,
        footer: existingVer.footer,
        templateMode: existingVer.templateMode,
        fixedTemplateName: existingVer.templateMode === 'fixed' ? existingVer.providerTemplateName : undefined,
        parameters: existingVer.parameters,
        demoSimulatePending: WatiAdapter.isDemoMode() ? input.demoSimulatePending : undefined,
        demoApprovalDelayMs: WatiAdapter.isDemoMode() ? input.demoApprovalDelayMs : undefined,
      });
    }
  } else {
    try {
      templateResolution = await WatiAdapter.resolveOrSubmitTemplate({
        prefix: draft.prefix || '',
        title: draft.title,
        heading: draft.heading,
        body: draft.body,
        footer: draft.footer,
        templateMode: draft.templateMode,
        fixedTemplateName: draft.fixedTemplateName,
        mediaAttachment: draft.mediaAttachment || null,
        publicOrigin: resolvePublicRequestOrigin(req),
        demoSimulatePending: WatiAdapter.isDemoMode() ? input.demoSimulatePending : undefined,
        demoApprovalDelayMs: WatiAdapter.isDemoMode() ? input.demoApprovalDelayMs : undefined,
      });
    } catch (err) {
      res.status(400).json({
        success: false,
        message: err instanceof Error ? err.message : 'Unable to submit WhatsApp template to Meta/WATI.',
      });
      return;
    }

    messageVersionId = `mver_${crypto.randomUUID().slice(0, 12)}`;
    await MessageVersionModel.create({
      versionId: messageVersionId,
      campaignId: draft.campaignId,
      prefix: draft.prefix || '',
      title: draft.title,
      heading: draft.heading,
      body: draft.body,
      footer: draft.footer,
      templateMode: draft.templateMode,
      providerTemplateName: templateResolution.templateName,
      lockedHeader: draft.lockedHeader,
      lockedBodyPrefix: draft.lockedBodyPrefix,
      lockedBodySuffix: draft.lockedBodySuffix,
      lockedFooter: draft.lockedFooter,
      parameters: templateResolution.parameters,
      mediaAttachment: draft.mediaAttachment || null,
      compiledText: templateResolution.compiledText,
      contentHash: templateResolution.contentHash,
      createdBy: {
        userId: req.user!.userId,
        name: req.user!.name,
        email: req.user!.email,
      },
    });
  }

  const isTemplateRejected = CAMPAIGN_RULES.dispatchRules.rejectedTemplateStatuses.includes(
    templateResolution.status
  );
  const isTemplateUsable = CAMPAIGN_RULES.dispatchRules.usableTemplateStatuses.includes(
    templateResolution.status
  );

  let initialStatus: 'Scheduled' | 'Queued' | 'Needs attention' =
    input.sendMode === 'schedule' ? 'Scheduled' : 'Queued';
  let holdReason: string | undefined;
  let actionableError: string | undefined;
  let providerDiagnostics: string | undefined;

  if (isTemplateRejected) {
    initialStatus = 'Needs attention';
    actionableError = 'This message needs revision before it can be sent.';
    providerDiagnostics = templateResolution.rejectionReason || `Template status: ${templateResolution.status}`;
  } else if (!isTemplateUsable) {
    holdReason = 'awaiting_template_approval';
  }

  const runId = `run_${crypto.randomUUID().slice(0, 12)}`;
  const confirmedAt = new Date();

  if (campaignRunChanges.has(draft.campaignId)) {
    res.status(409).json({ success: false, message: 'A campaign operation is in progress. Try again shortly.' });
    return;
  }
  campaignRunChanges.add(draft.campaignId);
  let createdRun;
  try {
    if (!await CampaignModel.exists({ campaignId: draft.campaignId, deletedAt: null })) {
      res.status(404).json({ success: false, message: 'Campaign not found.' });
      return;
    }
    createdRun = await CampaignRunModel.create({
      runId,
      campaignId: draft.campaignId,
      messageVersionId,
      title: draft.title,
      status: initialStatus,
      senderDepartment: process.env[`${req.user!.role.toUpperCase().replace(/ /g, '_')}_DEPARTMENT`]?.trim() || undefined,
      requestedSendAt,
      confirmedBy: {
        userId: req.user!.userId,
        name: req.user!.name,
        email: req.user!.email,
        role: req.user!.role,
      },
      confirmedAt,
      confirmationIdempotencyKey: input.confirmationIdempotencyKey,
      providerTemplateName: templateResolution.templateName,
      providerTemplateStatus: templateResolution.status,
      holdReason,
      actionableError,
      providerDiagnostics,
      departmentSnapshot: audience.departmentSnapshot,
      audienceStats: audience.audienceStats,
      exclusionsSummary: audience.exclusionsSummary,
      metrics: {
        totalDestinations: audience.uniqueRecipients.length,
        sentCount: 0,
        deliveredCount: 0,
        readCount: 0,
        failedCount: 0,
        replyCount: 0,
      },
      isDemo: WatiAdapter.isDemoMode(),
      demoSimulateApprovalDelayMs: WatiAdapter.isDemoMode() ? input.demoApprovalDelayMs : undefined,
    });
  } catch (err: unknown) {
    // Handle concurrent double-click race hitting unique confirmationIdempotencyKey
    if ((err as { code?: number })?.code === 11000) {
      const winner = await CampaignRunModel.findOne({
        confirmationIdempotencyKey: input.confirmationIdempotencyKey,
      }).lean();
      if (winner) {
        res.json({ success: true, idempotentReplay: true, run: winner });
        return;
      }
    }
    throw err;
  } finally {
    campaignRunChanges.delete(draft.campaignId);
  }

  // Persist indexed RunRecipient records before dispatch
  const recipientDocs = audience.uniqueRecipients.map((r) => ({
    recipientRecordId: `rrec_${crypto.randomUUID().slice(0, 14)}`,
    runId,
    campaignId: draft.campaignId,
    employeeId: r.employeeId,
    selectionNumber: r.selectionNumber,
    employeeName: r.name,
    departmentSnapshot: r.department,
    designationSnapshot: r.designation,
    normalizedPhone: r.normalizedPhone,
    maskedPhone: r.maskedPhone,
    localMessageId: `${runId}_${r.employeeId}`,
    status: 'pending' as const,
    retryCount: 0,
  }));

  if (recipientDocs.length > 0) {
    await RunRecipientModel.insertMany(recipientDocs, { ordered: false });
  }

  // Mark draft converted & update Campaign pointer
  draft.status = 'converted';
  draft.step = 'review';
  await draft.save();

  await CampaignModel.updateOne(
    { campaignId: draft.campaignId },
    {
      $set: {
        title: draft.title,
        latestRunId: runId,
        latestMessageVersionId: messageVersionId,
      },
      $unset: { latestDraftId: '' },
    }
  );

  await AuditLogModel.create({
    actorId: req.user!.userId,
    actorName: req.user!.name,
    actorRole: req.user!.role,
    category: 'campaign',
    action: 'CAMPAIGN_RUN_CONFIRMED',
    resourceType: 'CampaignRun',
    resourceId: runId,
    details: `Confirmed run (${input.sendMode}) for "${draft.title}" — ${recipientDocs.length} unique recipients across ${audience.departmentSnapshot.length} department(s).`,
    metadata: { campaignId: draft.campaignId, sendMode: input.sendMode, recipientCount: recipientDocs.length },
    ipAddress: req.ip,
  });

  // Wake Rust dispatcher asynchronously
  void wakeRustDispatcher();

  res.status(201).json({
    success: true,
    run: createdRun,
  });
});

// 8. Reports & AI Report Questions
router.get('/live-monitor', authenticate, async (_req: AuthRequest, res: Response) => {
  const data = await getLiveMonitorRuns();
  res.json({ success: true, ...data });
});

router.get('/reports', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    const range = req.query.range ? String(req.query.range) : 'this_month';
    const from = req.query.from ? String(req.query.from) : undefined;
    const to = req.query.to ? String(req.query.to) : undefined;
    const department = req.query.department ? String(req.query.department) : undefined;
    const requestedCampaignId = req.query.campaignId ? String(req.query.campaignId).trim() : undefined;
    const granularity = req.query.granularity === 'month' ? 'month' : 'day';

    const [analytics, departmentsList, campaignsList, shortLinksList] = await Promise.all([
      getDashboardAndReportAnalytics({
        range,
        from,
        to,
        department,
        campaignId: requestedCampaignId || undefined,
        granularity,
      }),
      EmployeeModel.distinct('department'),
      CampaignModel.find({ deletedAt: null })
        .sort({ updatedAt: -1 })
        .select('campaignId title')
        .lean(),
      ShortLinkModel.find(requestedCampaignId ? { campaignId: requestedCampaignId } : {})
        .select('shortCode targetUrl campaignId clickCount lastClickedAt')
        .lean(),
    ]);

    const totalShortLinkClicks = shortLinksList.reduce((sum, s) => sum + (s.clickCount || 0), 0);

    res.json({
      success: true,
      ...analytics,
      shortLinks: {
        count: shortLinksList.length,
        totalClicks: totalShortLinkClicks,
      },
      filters: {
        campaigns: campaignsList.map((c) => ({ campaignId: c.campaignId, title: c.title })),
        departments: departmentsList.sort(),
      },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Invalid report parameters.',
    });
  }
});

// Recipient status for the Reports page. Each list uses the same event-date and scope rules as the
// KPI counts, so list lengths match the cards. "all" = everyone messaged (or failed) in the period,
// newest status change first; "unread" = delivered in the period but not read yet.
const RECIPIENT_LIST_METRICS = ['all', 'sent', 'delivered', 'read', 'unread', 'failed', 'replies'] as const;
router.get('/reports/recipients', authenticate, async (req: AuthRequest, res: Response) => {
  const metric = String(req.query.metric || 'all') as (typeof RECIPIENT_LIST_METRICS)[number];
  if (!RECIPIENT_LIST_METRICS.includes(metric)) {
    res.status(400).json({ success: false, message: 'Unknown report list.' });
    return;
  }
  try {
    const range = resolveDateRange({
      range: req.query.range ? String(req.query.range) : 'this_month',
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
    });
    const between = { $gte: range.startUtc, $lte: range.endUtc };
    const department = req.query.department ? String(req.query.department) : undefined;
    const campaignId = req.query.campaignId ? String(req.query.campaignId).trim() : undefined;
    const scope = { ...(department && { departmentSnapshot: department }), ...(campaignId && { campaignId }) };
    const recipientQueries: Record<Exclude<typeof metric, 'replies'>, Record<string, unknown>> = {
      all: { ...scope, $or: [{ sentAt: between }, { failedAt: between }] },
      sent: { ...scope, sentAt: between },
      delivered: { ...scope, deliveredAt: between },
      read: { ...scope, readAt: between },
      unread: { ...scope, deliveredAt: between, readAt: null, failedAt: null },
      failed: { ...scope, failedAt: between },
    };
    const replyQuery = { ...scope, attributionStatus: 'attributed', repliedAt: between };
    const LIMIT = 2000;

    const countEntries = await Promise.all([
      ...Object.entries(recipientQueries).map(async ([key, q]) => [key, await RunRecipientModel.countDocuments(q)] as const),
      InboundReplyModel.countDocuments(replyQuery).then((n) => ['replies', n] as const),
    ]);
    const counts = Object.fromEntries(countEntries);

    if (metric === 'replies') {
      const replies = await InboundReplyModel.find(replyQuery).sort({ repliedAt: -1 }).limit(LIMIT + 1).lean();
      const titles = await runTitles(replies.map((r) => r.runId).filter((id): id is string => !!id));
      res.json({
        success: true, metric, counts, truncated: replies.length > LIMIT,
        rows: replies.slice(0, LIMIT).map((r) => ({
          id: r.replyId, employeeId: r.employeeId || '', employeeName: r.employeeName || r.senderName || 'Name unavailable',
          department: r.departmentSnapshot || 'Unknown', designation: '', maskedPhone: r.senderPhoneMasked,
          campaign: (r.runId && titles.get(r.runId)) || '', runId: r.runId || '', status: 'replied',
          eventAtIst: formatIstDisplay(r.repliedAt), sentAtIst: '', deliveredAtIst: '', readAtIst: '', failedAtIst: '',
          repliedAtIst: formatIstDisplay(r.repliedAt), replyText: r.replyText,
        })),
      });
      return;
    }

    const field = metric === 'all' ? 'updatedAt' : metric === 'unread' ? 'deliveredAt' : `${metric}At`;
    const recipients = await RunRecipientModel.find(recipientQueries[metric]).sort({ [field]: -1 }).limit(LIMIT + 1).lean();
    const titles = await runTitles(recipients.map((r) => r.runId));
    res.json({
      success: true, metric, counts, truncated: recipients.length > LIMIT,
      rows: recipients.slice(0, LIMIT).map((r) => {
        const latest = metric === 'all'
          ? [r.repliedAt, r.readAt, r.failedAt, r.deliveredAt, r.sentAt].find(Boolean)
          : (r as unknown as Record<string, Date | undefined>)[field];
        return {
          id: r.recipientRecordId, employeeId: r.employeeId, employeeName: r.employeeName, department: r.departmentSnapshot,
          designation: r.designationSnapshot, maskedPhone: r.maskedPhone, campaign: titles.get(r.runId) || '', runId: r.runId,
          status: r.repliedAt && r.status !== 'failed' ? 'replied' : r.status, eventAtIst: formatIstDisplay(latest),
          sentAtIst: formatIstDisplay(r.sentAt), deliveredAtIst: formatIstDisplay(r.deliveredAt),
          readAtIst: formatIstDisplay(r.readAt), failedAtIst: formatIstDisplay(r.failedAt), repliedAtIst: formatIstDisplay(r.repliedAt),
          failureReason: r.failedAt ? sanitizeUserError(r.lastError) || 'WhatsApp delivery failed' : undefined,
          errorCode: r.failedAt ? r.lastErrorCode : undefined,
          resendCount: r.resendCount || 0,
          lastResentAtIst: formatIstDisplay(r.lastResentAt),
          lastResentBy: r.lastResentBy,
        };
      }),
    });
  } catch (err) {
    res.status(400).json({ success: false, message: err instanceof Error ? err.message : 'Unable to load the list.' });
  }
});

// "Send again" for one failed recipient: reset it to pending with a fresh message id (so late receipts
// for the failed attempt cannot attach to the new one) and reopen its run so the dispatcher sends it.
router.post('/reports/recipients/:recipientRecordId/resend', authenticate, async (req: AuthRequest, res: Response) => {
  const recipientRecordId = String(req.params.recipientRecordId);
  const existing = await RunRecipientModel.findOne({ recipientRecordId }).select('runId employeeId status resendCount').lean();
  if (!existing) {
    res.status(404).json({ success: false, message: 'Recipient not found.' });
    return;
  }
  if (existing.status !== 'failed') {
    res.status(409).json({ success: false, message: 'Only failed messages can be sent again.' });
    return;
  }
  const run = await CampaignRunModel.findOne({ runId: existing.runId }).select('status').lean();
  if (!run || run.status === 'Cancelled') {
    res.status(409).json({ success: false, message: 'This campaign run was cancelled, so its messages cannot be sent again.' });
    return;
  }
  const now = new Date();
  const attempt = (existing.resendCount || 0) + 1;
  // Guarded on status: 'failed' so a double click cannot queue the same message twice.
  const reset = await RunRecipientModel.findOneAndUpdate(
    { recipientRecordId, status: 'failed' },
    {
      $set: {
        status: 'pending', retryCount: 0, localMessageId: `${existing.runId}_${existing.employeeId}_r${attempt}`,
        resendCount: attempt, lastResentAt: now, lastResentBy: req.user?.name || req.user?.userId || 'unknown',
      },
      $unset: {
        failedAt: 1, sentAt: 1, deliveredAt: 1, readAt: 1, providerMessageId: 1, lastError: 1, lastErrorCode: 1,
        failureCategory: 1, nextAttemptAt: 1, leaseUntil: 1, lastDeliveryPollAt: 1,
      },
    },
    { new: true },
  ).lean();
  if (!reset) {
    res.status(409).json({ success: false, message: 'This message is already being sent again.' });
    return;
  }
  await CampaignRunModel.updateOne(
    // Only finished runs need reopening; Scheduled/Queued runs will send the pending recipient when they start.
    { runId: existing.runId, status: { $in: ['Completed', 'Partially failed', 'Needs attention'] } },
    { $set: { status: 'Sending' }, $unset: { completedAt: 1, actionableError: 1 } },
  );
  res.json({ success: true, status: reset.status, resendCount: attempt });
});

async function runTitles(runIds: string[]): Promise<Map<string, string>> {
  const runs = await CampaignRunModel.find({ runId: { $in: [...new Set(runIds)] } }).select('runId title').lean();
  return new Map(runs.map((r) => [r.runId, r.title]));
}

router.get('/reports/runs/:runId', authenticate, async (req: AuthRequest, res: Response) => {
  const runId = String(req.params.runId);
  const run = await CampaignRunModel.findOne({ runId }).lean();
  if (!run) {
    res.status(404).json({ success: false, message: 'Campaign run not found.' });
    return;
  }

  const [version, recipients, replies] = await Promise.all([
    MessageVersionModel.findOne({ versionId: run.messageVersionId }).lean(),
    RunRecipientModel.find({ runId }).sort({ selectionNumber: 1 }).lean(),
    InboundReplyModel.find({ runId }).sort({ repliedAt: -1 }).lean(),
  ]);

  const replyByRecipientId = new Map(
    replies.filter((rep) => rep.runRecipientId).map((rep) => [rep.runRecipientId!, rep])
  );

  const failureMap = new Map<string, { reason: string; category: string; count: number }>();
  const mappedRecipients = recipients.map((r) => {
    const rep = replyByRecipientId.get(r.recipientRecordId);
    const cleanLastError = sanitizeUserError(r.lastError);
    if (r.status === 'failed') {
      const reason = cleanLastError || 'WhatsApp delivery failed';
      const category = r.failureCategory || 'gateway_error';
      const key = `${category}::${reason}`;
      const cur = failureMap.get(key);
      if (cur) cur.count += 1;
      else failureMap.set(key, { reason, category, count: 1 });
    }
    return {
      recipientRecordId: r.recipientRecordId,
      selectionNumber: r.selectionNumber,
      employeeId: r.employeeId,
      employeeName: r.employeeName,
      department: r.departmentSnapshot,
      designation: r.designationSnapshot,
      maskedPhone: r.maskedPhone,
      status: r.status,
      sentAtIst: formatIstDisplay(r.sentAt),
      deliveredAtIst: formatIstDisplay(r.deliveredAt),
      readAtIst: formatIstDisplay(r.readAt),
      failedAtIst: formatIstDisplay(r.failedAt),
      repliedAtIst: formatIstDisplay(r.repliedAt),
      lastErrorCode: r.lastErrorCode,
      failureCategory: r.failureCategory,
      lastError: cleanLastError,
      replyText: rep?.replyText,
    };
  });

  res.json({
    success: true,
    run: {
      ...run,
      providerDiagnostics: sanitizeUserError(run.providerDiagnostics),
      requestedSendAtIst: formatIstDisplay(run.requestedSendAt),
      actualStartedAtIst: formatIstDisplay(run.actualStartedAt),
      completedAtIst: formatIstDisplay(run.completedAt),
    },
    messageVersion: version,
    exclusionsSummary: run.exclusionsSummary || [],
    failureBreakdown: Array.from(failureMap.values()),
    recipients: mappedRecipients,
  });
});

router.post('/activity/track', authenticate, async (req: AuthRequest, res: Response) => {
  const { page, actionType, summary, durationSeconds, metadata } = req.body as {
    page?: string;
    actionType?: string;
    summary?: string;
    durationSeconds?: number;
    metadata?: Record<string, unknown>;
  };
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Authentication required.' });
    return;
  }
  const cleanSummary = String(summary || '').trim().slice(0, 300);
  if (!cleanSummary) {
    res.status(400).json({ success: false, message: 'Activity summary is required.' });
    return;
  }
  try {
    const doc = await UserActivityModel.create({
      userId: req.user.userId,
      userName: req.user.name,
      userRole: req.user.role,
      page: String(page || '/').slice(0, 120),
      actionType: String(actionType || 'action').slice(0, 60),
      summary: cleanSummary,
      durationSeconds:
        typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds >= 0
          ? Math.round(durationSeconds)
          : undefined,
      metadata: metadata && typeof metadata === 'object' ? metadata : undefined,
    });
    const actType = String(actionType || 'action').slice(0, 60);
    if (actType === 'screen_time') {
      const addSec =
        typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
          ? Math.round(durationSeconds)
          : 0;
      if (addSec > 0) {
        const cleanPage = String(page || '/').slice(0, 120);
        const latestVisit = await AuditLogModel.findOne({
          actorId: req.user.userId,
          action: 'SCREEN_VISITED',
          resourceId: cleanPage,
        }).sort({ createdAt: -1 });
        if (latestVisit) {
          const prevSec = Number((latestVisit.metadata as { durationSeconds?: number } | undefined)?.durationSeconds || 0);
          const totalSec = prevSec + addSec;
          const mins = Math.floor(totalSec / 60);
          const rem = totalSec % 60;
          const fmt = mins > 0 ? (rem > 0 ? `${mins}m ${rem}s` : `${mins}m`) : `${totalSec}s`;
          const baseTitle = latestVisit.details.split(' — ')[0].replace(/\s*\(\/[^)]*\)$/, '');
          latestVisit.details = `${baseTitle} — ${fmt} spent`;
          latestVisit.metadata = { ...(latestVisit.metadata || {}), durationSeconds: totalSec };
          await latestVisit.save().catch(() => {});
        }
      }
    } else {
      const auditCat =
        actType === 'download_report'
          ? 'report'
          : actType.startsWith('chat')
          ? 'chatbot'
          : 'screen';
      const auditAction =
        actType === 'visit_page'
          ? 'SCREEN_VISITED'
          : actType === 'filter_reports'
          ? 'REPORT_FILTERED'
          : actType === 'download_report'
          ? 'REPORT_DOWNLOADED'
          : `UI_${actType.toUpperCase()}`;
      recordAuditLog({
        user: req.user,
        category: auditCat,
        action: auditAction,
        resourceType: 'Screen',
        resourceId: String(page || '/').slice(0, 120),
        details: cleanSummary,
        metadata: metadata && typeof metadata === 'object' ? metadata : undefined,
        ipAddress: req.ip,
      });
    }
    res.json({ success: true, activityId: doc._id });
  } catch (err) {
    res.status(500).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to record activity.',
    });
  }
});

router.get('/activity/recent', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Authentication required.' });
    return;
  }
  const items = await UserActivityModel.find({ userId: req.user.userId })
    .sort({ createdAt: -1 })
    .limit(25)
    .lean();
  res.json({ success: true, activities: items });
});

router.post('/reports/export', authenticate, async (req: AuthRequest, res: Response) => {
  const body = req.body as CustomReportSpec;
  if (!body || !['excel', 'pdf', 'docx', 'csv', 'json'].includes(String(body.format))) {
    res.status(400).json({ success: false, message: 'format must be excel, pdf, docx, csv, or json.' });
    return;
  }
  try {
    const result = await generateCustomReport({
      mode: body.mode === 'comparison' ? 'comparison' : body.mode === 'user_activity' ? 'user_activity' : 'single',
      format: body.format,
      title: body.title,
      campaignIds: Array.isArray(body.campaignIds) ? body.campaignIds.map(String).filter(Boolean) : undefined,
      range: body.range,
      from: body.from,
      to: body.to,
      department: body.department,
      columns: Array.isArray(body.columns) ? body.columns : undefined,
      tatUnit: body.tatUnit,
      roundingMode: body.roundingMode,
      roundingDecimals: body.roundingDecimals,
      includeCharts: body.includeCharts,
    });

    if (req.user) {
      await UserActivityModel.create({
        userId: req.user.userId,
        userName: req.user.name,
        page: '/reports',
        actionType: 'download_report',
        summary: `Downloaded ${body.format.toUpperCase()} report (${body.mode || 'single'}): ${result.fileName}${body.from && body.to ? ` from ${body.from} to ${body.to}` : body.range ? ` (${body.range})` : ''}`,
        metadata: {
          format: body.format,
          mode: body.mode || 'single',
          fileName: result.fileName,
          campaignIds: body.campaignIds,
          range: body.range,
          from: body.from,
          to: body.to,
          department: body.department,
          tatUnit: body.tatUnit,
          roundingMode: body.roundingMode,
          roundingDecimals: body.roundingDecimals,
          columns: body.columns,
        },
      }).catch(() => {});
    }

    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);
    res.setHeader('X-Report-Summary', encodeURIComponent(result.summaryText));
    res.send(result.buffer);
  } catch (err) {
    res.status(400).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to export custom report.',
    });
  }
});

router.post('/reports/ask', authenticate, async (req: AuthRequest, res: Response) => {
  const { question, campaignId, history, userContext } = req.body as {
    question?: string;
    campaignId?: string;
    history?: unknown;
    userContext?: ReportUserContext;
  };
  // Recent chat turns let follow-ups like "what about last month?" reuse the earlier question.
  const chatHistory = (Array.isArray(history) ? history : [])
    .filter((t): t is { question: unknown; answer: unknown } => !!t && typeof t === 'object')
    .map(t => ({ question: String(t.question ?? '').slice(0, 500), answer: String(t.answer ?? '').slice(0, 1200) }))
    .filter(t => t.question.trim())
    .slice(-10);
  if (!question || !String(question).trim()) {
    res.status(400).json({ success: false, message: 'Please enter a reporting question.' });
    return;
  }
  try {
    const selectedCampaign = campaignId
      ? await CampaignModel.findOne({ campaignId: String(campaignId), deletedAt: null })
          .select('campaignId title')
          .lean()
      : null;
    if (campaignId && !selectedCampaign) {
      res.status(404).json({ success: false, message: 'Selected campaign was not found.' });
      return;
    }

    const dbActivities = req.user
      ? await UserActivityModel.find({ userId: req.user.userId })
          .sort({ createdAt: -1 })
          .limit(15)
          .lean()
      : [];

    const mergedContext: ReportUserContext = {
      currentPage: userContext?.currentPage || '/reports',
      pageTitle: userContext?.pageTitle || 'Reports',
      pageState: userContext?.pageState || {},
      recentActivities: [
        ...(Array.isArray(userContext?.recentActivities) ? userContext.recentActivities : []),
        ...dbActivities.map((a) => ({
          timestampIst: a.createdAt ? new Date(a.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '',
          page: a.page,
          actionType: a.actionType,
          summary: a.summary,
          metadata: a.metadata as Record<string, unknown> | undefined,
        })),
      ].slice(0, 20),
    };

    const answer = await answerReportQuestion(
      String(question),
      selectedCampaign ? { campaignId: selectedCampaign.campaignId, title: selectedCampaign.title } : undefined,
      chatHistory,
      mergedContext
    );
    recordAuditLog({
      user: req.user,
      category: 'chatbot',
      action: 'CORA_CHATBOT_QUESTION',
      resourceType: 'CORA_AI',
      resourceId: mergedContext.currentPage || '/reports',
      details: `Asked CORA AI on ${mergedContext.pageTitle || mergedContext.currentPage}: "${String(question).trim().slice(0, 300)}"`,
      metadata: {
        question: String(question).trim(),
        answerPreview: String(answer.answer || '').slice(0, 240),
        campaignId: selectedCampaign?.campaignId,
        campaignTitle: selectedCampaign?.title,
        page: mergedContext.currentPage,
      },
      ipAddress: req.ip,
    });

    res.json({ success: true, ...answer });
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Unable to answer reporting question.',
    });
  }
});

// 9. WATI Webhook proxy (forwards to Rust webhook processor so either URL works)
router.post('/webhooks/wati', async (req: Request, res: Response) => {
  try {
    const sig = req.headers['x-wati-signature'] || req.headers['x-hub-signature-256'] || '';
    const secretHeader = req.headers['x-webhook-secret'] || '';
    console.log(
      `[Webhook Proxy] Forwarding WATI webhook eventType=${String((req.body as { eventType?: string })?.eventType || 'unknown')} sender=${redactPhoneForLogs((req.body as { waId?: string })?.waId)}`
    );
    const upstream = await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/wati`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sig ? { 'x-wati-signature': String(sig) } : {}),
        ...(secretHeader ? { 'x-webhook-secret': String(secretHeader) } : {}),
      },
      body: JSON.stringify(req.body),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Rust webhook service unavailable.',
    });
  }
});

router.post('/webhooks/waha', async (req: Request, res: Response) => {
  try {
    const secretHeader = req.headers['x-webhook-secret'] || '';
    const upstream = await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/waha`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secretHeader ? { 'x-webhook-secret': String(secretHeader) } : {}),
      },
      body: JSON.stringify(req.body),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    res.status(502).json({
      success: false,
      message: err instanceof Error ? err.message : 'Rust webhook service unavailable.',
    });
  }
});

// 10. Explicit Demo Mode Test Endpoints (Strictly disabled when WATI_MODE=live)
router.post('/demo/templates/:templateName/review', authenticate, async (req: AuthRequest, res: Response) => {
  if (!WatiAdapter.isDemoMode()) {
    res.status(403).json({ success: false, message: 'Demo template review is disabled in live mode.' });
    return;
  }
  const { status, reason } = req.body as { status?: 'APPROVED' | 'REJECTED'; reason?: string };
  const templateName = String(req.params.templateName);

  const nextStatus = status === 'REJECTED' ? 'REJECTED' : 'APPROVED';
  const payload = {
    eventType: 'templateReviewed',
    id: `demo_review_${crypto.randomUUID().slice(0, 10)}`,
    templateName,
    statusString: nextStatus,
    newTemplateStatus: nextStatus === 'APPROVED' ? 2 : 3,
    reason: reason || (nextStatus === 'REJECTED' ? 'Rejected in demo verification' : null),
    timestamp: new Date().toISOString(),
  };

  const upstream = await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/wati`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await upstream.json().catch(() => ({}));
  res.status(upstream.status).json({ success: upstream.ok, payload, rustResult: data });
});

router.post('/demo/runs/:runId/simulate-webhooks', authenticate, async (req: AuthRequest, res: Response) => {
  if (!WatiAdapter.isDemoMode()) {
    res.status(403).json({ success: false, message: 'Demo webhook simulation is disabled in live mode.' });
    return;
  }
  const runId = String(req.params.runId);
  const recipients = await RunRecipientModel.find({ runId }).sort({ selectionNumber: 1 }).lean();
  if (recipients.length === 0) {
    res.status(404).json({ success: false, message: 'No recipients found for run.' });
    return;
  }

  let simulatedEvents = 0;
  for (let i = 0; i < recipients.length; i++) {
    const rec = recipients[i];
    if (!rec.providerMessageId && !rec.localMessageId) continue;

    // Delivered
    const delivPayload = {
      eventType: 'sentMessageDELIVERED_v2',
      id: `demo_deliv_${rec.localMessageId}`,
      localMessageId: rec.localMessageId,
      whatsappMessageId: rec.providerMessageId,
      statusString: 'Delivered',
      timestamp: new Date().toISOString(),
    };
    await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/wati`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(delivPayload),
    });
    simulatedEvents += 1;

    // 70% Read
    if (i % 10 < 7) {
      await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/wati`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventType: 'sentMessageREAD_v2',
          id: `demo_read_${rec.localMessageId}`,
          localMessageId: rec.localMessageId,
          whatsappMessageId: rec.providerMessageId,
          statusString: 'Read',
          timestamp: new Date().toISOString(),
        }),
      });
      simulatedEvents += 1;
    }

    // 20% Reply with exact replyContextId
    if (i % 5 === 0 && rec.providerMessageId) {
      await fetch(`${ENV.RUST_DISPATCHER_URL}/webhooks/wati`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventType: 'message',
          id: `demo_reply_${rec.localMessageId}`,
          whatsappMessageId: `wamid.reply.${rec.localMessageId}`,
          replyContextId: rec.providerMessageId,
          waId: rec.normalizedPhone.replace('+', ''),
          senderName: rec.employeeName,
          text: 'Noted, will attend.',
          timestamp: new Date().toISOString(),
        }),
      });
      simulatedEvents += 1;
    }
  }

  res.json({ success: true, simulatedEvents });
});

// 11. Super Admin Audit Log (end-to-end activity, campaign changes, screens, chatbot questions)
router.get('/audit-logs', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can access the Audit Log.' });
    return;
  }
  const actorId = typeof req.query.actorId === 'string' ? req.query.actorId.trim() : '';
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const from = typeof req.query.from === 'string' ? req.query.from.trim() : '';
  const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(200, Math.max(10, Number(req.query.pageSize || 50)));

  const filter: Record<string, unknown> = {};
  if (actorId) filter.actorId = actorId;
  if (category && category !== 'all') filter.category = category;
  if (from || to) {
    const dateFilter: Record<string, Date> = {};
    if (from) dateFilter.$gte = new Date(`${from}T00:00:00+05:30`);
    if (to) dateFilter.$lte = new Date(`${to}T23:59:59+05:30`);
    filter.createdAt = dateFilter;
  }
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ details: rx }, { action: rx }, { actorName: rx }, { actorRole: rx }, { resourceId: rx }];
  }

  const [total, logs, users, categoryCounts] = await Promise.all([
    AuditLogModel.countDocuments(filter),
    AuditLogModel.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .lean(),
    UserModel.find({}).select('userId name role email').sort({ name: 1 }).lean(),
    AuditLogModel.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$category', count: { $sum: 1 } } },
    ]),
  ]);

  res.json({
    success: true,
    total,
    page,
    pageSize,
    logs: logs.map((l) => ({
      ...l,
      timestampIst: l.createdAt ? formatIstDisplay(l.createdAt) : '-',
    })),
    users,
    categoryCounts: Object.fromEntries(categoryCounts.map((c) => [c._id || 'system', c.count])),
  });
});

router.get('/audit-logs/export', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can export the Audit Log.' });
    return;
  }
  const logs = await AuditLogModel.find({}).sort({ createdAt: -1 }).limit(2000).lean();
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Timestamp (IST)', 'User', 'Role', 'Category', 'Action', 'Resource Type', 'Resource ID', 'Details'].map(esc).join(',');
  const rows = logs.map((l) =>
    [
      l.createdAt ? formatIstDisplay(l.createdAt) : '-',
      l.actorName,
      l.actorRole,
      l.category || 'system',
      l.action,
      l.resourceType,
      l.resourceId,
      l.details,
    ]
      .map(esc)
      .join(',')
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="aph_audit_log_${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\uFEFF' + header + '\r\n' + rows.join('\r\n'));
});

router.get('/settings/wati', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can view WATI settings.' });
    return;
  }
  const nowIstDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const startOfTodayIst = new Date(`${nowIstDate}T00:00:00+05:30`);

  const [
    overallCount,
    todayCount,
    rateLimit429Count,
    failedCount,
    byOperationAgg,
    recentLogs,
    liveTemplates,
    approvedTemplates,
    pendingTemplates,
    totalDispatchedRecipients,
  ] = await Promise.all([
    WatiApiLogModel.countDocuments({}),
    WatiApiLogModel.countDocuments({ createdAt: { $gte: startOfTodayIst } }),
    WatiApiLogModel.countDocuments({ statusCode: 429 }),
    WatiApiLogModel.countDocuments({ ok: false }),
    WatiApiLogModel.aggregate<{ _id: string; total: number; okCount: number; errCount: number }>([
      {
        $group: {
          _id: '$operation',
          total: { $sum: 1 },
          okCount: { $sum: { $cond: ['$ok', 1, 0] } },
          errCount: { $sum: { $cond: ['$ok', 0, 1] } },
        },
      },
      { $sort: { total: -1 } },
    ]),
    WatiApiLogModel.find({}).sort({ createdAt: -1 }).limit(20).lean(),
    ProviderTemplateModel.countDocuments({ mode: 'live', status: { $ne: 'DELETED' } }),
    ProviderTemplateModel.countDocuments({ mode: 'live', status: 'APPROVED' }),
    ProviderTemplateModel.countDocuments({ mode: 'live', status: 'PENDING' }),
    RunRecipientModel.countDocuments({}),
  ]);

  const token = ENV.WATI_API_TOKEN || '';
  const maskedToken = token ? `${'•'.repeat(Math.max(4, Math.min(12, token.length - 4)))}${token.slice(-4)}` : 'Not configured';

  res.json({
    success: true,
    wati: {
      mode: ENV.WATI_MODE,
      apiBaseUrl: ENV.WATI_API_BASE_URL || 'Not configured',
      channelNumber: ENV.WATI_CHANNEL_NUMBER || 'Default',
      tokenConfigured: Boolean(token),
      maskedToken,
      webhookSecretConfigured: Boolean(ENV.WATI_WEBHOOK_SECRET),
      webhookPath: '/api/webhooks/wati',
      stats: {
        todayCount,
        overallCount,
        rateLimit429Count,
        failedCount,
        byOperation: byOperationAgg.map((o) => ({
          operation: o._id,
          total: o.total,
          okCount: o.okCount,
          errCount: o.errCount,
        })),
        recentLogs: recentLogs.map((l) => ({
          id: String(l._id),
          operation: l.operation,
          method: l.method,
          endpoint: l.endpoint,
          statusCode: l.statusCode,
          ok: l.ok,
          durationMs: l.durationMs,
          errorMessage: l.errorMessage || '',
          timestampIst: l.createdAt ? formatIstDisplay(l.createdAt) : '-',
        })),
      },
      dbCounts: {
        liveTemplates,
        approvedTemplates,
        pendingTemplates,
        totalDispatchedRecipients,
      },
      waha: {
        configured: WahaAdapter.isConfigured(),
        baseUrl: ENV.WAHA_API_BASE_URL,
        session: ENV.WAHA_SESSION,
        webhookPath: '/api/webhooks/waha',
      },
    },
  });
});

router.post('/settings/waha/test', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can test WAHA connection.' });
    return;
  }
  const result = await WahaAdapter.testConnection();
  recordAuditLog({
    user: req.user,
    category: 'system',
    action: 'WAHA_CONNECTION_TEST',
    resourceType: 'waha',
    resourceId: ENV.WAHA_SESSION,
    details: `${result.ok ? 'Success' : 'Failed'} (${result.statusCode}): ${result.message}`,
  });
  res.json({ success: true, ...result });
});

router.post('/settings/wati/test', authenticate, async (req: AuthRequest, res: Response) => {
  if (!req.user || req.user.role !== 'Super Admin') {
    res.status(403).json({ success: false, message: 'Only Super Admin can test WATI connection.' });
    return;
  }
  const result = await WatiAdapter.testConnection();
  recordAuditLog({
    user: req.user,
    category: 'system',
    action: 'WATI_CONNECTION_TEST',
    resourceType: 'wati',
    resourceId: ENV.WATI_MODE,
    details: `${result.ok ? 'Success' : 'Failed'} (${result.statusCode}): ${result.message}`,
  });
  res.json({ success: true, ...result });
});

export default router;
