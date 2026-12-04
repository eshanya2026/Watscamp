import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import { DateTime } from 'luxon';
import { ENV } from '../config/env.js';
import { connectDatabase } from '../config/db.js';
import { normalizePhoneNumber } from '../config/rules.js';
import { UserModel } from '../models/User.js';
import { EmployeeModel } from '../models/Employee.js';
import { CampaignModel } from '../models/Campaign.js';
import { CampaignDraftModel } from '../models/CampaignDraft.js';
import { MessageVersionModel } from '../models/MessageVersion.js';
import { ProviderTemplateModel } from '../models/ProviderTemplate.js';
import { CampaignRunModel } from '../models/CampaignRun.js';
import { RunRecipientModel } from '../models/RunRecipient.js';
import { ProviderEventModel } from '../models/ProviderEvent.js';
import { InboundReplyModel } from '../models/InboundReply.js';
import { AuditLogModel } from '../models/AuditLog.js';
import { computeMessageContentHash, compileMessageText } from '../services/wati/watiAdapter.js';

const DEPARTMENTS_AND_DESIGNATIONS: Array<{
  department: string;
  weight: number;
  designations: string[];
  category: string;
  staffType: string;
}> = [
  {
    department: 'Nursing',
    weight: 18,
    designations: ['Staff Nurse', 'Senior Staff Nurse', 'Trainee Staff Nurse', 'Ward Incharge', 'Nursing Superintendent'],
    category: 'Medical / Clinical',
    staffType: 'Non-Teaching',
  },
  {
    department: 'General Medicine',
    weight: 5,
    designations: ['Professor', 'Associate Professor', 'Assistant Professor', 'Senior Resident', 'Junior Resident'],
    category: 'Medical / Clinical',
    staffType: 'Teaching',
  },
  {
    department: 'Anaesthesiology',
    weight: 4,
    designations: ['Professor', 'Assistant Professor', 'Senior Resident', 'OT Technician'],
    category: 'Medical / Clinical',
    staffType: 'Teaching',
  },
  {
    department: 'Central Laboratory',
    weight: 5,
    designations: ['Lab Technician', 'Senior Lab Technician', 'Biochemist', 'Microbiologist'],
    category: 'Diagnostics',
    staffType: 'Non-Teaching',
  },
  {
    department: 'Emergency',
    weight: 4,
    designations: ['Emergency Care Technician', 'Medical Officer', 'Staff Nurse', 'Senior Resident'],
    category: 'Medical / Clinical',
    staffType: 'Non-Teaching',
  },
  {
    department: 'ICU',
    weight: 4,
    designations: ['ICU Technician', 'Senior Staff Nurse', 'Critical Care Specialist'],
    category: 'Medical / Clinical',
    staffType: 'Non-Teaching',
  },
  {
    department: 'House Keeping',
    weight: 5,
    designations: ['Housekeeping Supervisor', 'Ward Attender', 'Sanitation Worker'],
    category: 'Support Services',
    staffType: 'Non-Teaching',
  },
  {
    department: 'Operations',
    weight: 4,
    designations: ['Executive', 'Junior Executive', 'Operations Coordinator', 'Guest Relations Executive'],
    category: 'Administration',
    staffType: 'Non-Teaching',
  },
  {
    department: 'Radiology',
    weight: 3,
    designations: ['Radiographer', 'Associate Professor', 'CT Technician'],
    category: 'Diagnostics',
    staffType: 'Non-Teaching',
  },
  {
    department: 'Pharmacy',
    weight: 3,
    designations: ['Pharmacist', 'Senior Pharmacist', 'Pharmacy Storekeeper'],
    category: 'Medical / Clinical',
    staffType: 'Non-Teaching',
  },
  {
    department: 'Cardiology',
    weight: 2,
    designations: ['Professor', 'Senior Resident', 'Echo Technician'],
    category: 'Medical / Clinical',
    staffType: 'Teaching',
  },
  {
    department: 'Paediatrics',
    weight: 2,
    designations: ['Professor', 'Assistant Professor', 'NICU Nurse'],
    category: 'Medical / Clinical',
    staffType: 'Teaching',
  },
];

const FIRST_NAMES = [
  'Aarav', 'Ananya', 'Aravind', 'Bhavani', 'Deepak', 'Divya', 'Ganesan', 'Harini', 'Karthik', 'Kavitha',
  'Lakshmi', 'Madhan', 'Meenakshi', 'Nandhini', 'Nithya', 'Praveen', 'Priya', 'Raghav', 'Rajesh', 'Ramesh',
  'Revathi', 'Sangeetha', 'Saravanan', 'Sathish', 'Selvi', 'Shankar', 'Siva', 'Subha', 'Suresh', 'Vignesh',
];
const LAST_INITIALS = ['K', 'M', 'N', 'P', 'R', 'S', 'T', 'V', 'A', 'B'];

function buildDepartmentSlots(): Array<(typeof DEPARTMENTS_AND_DESIGNATIONS)[number]> {
  const slots: Array<(typeof DEPARTMENTS_AND_DESIGNATIONS)[number]> = [];
  for (const item of DEPARTMENTS_AND_DESIGNATIONS) {
    for (let i = 0; i < item.weight; i++) {
      slots.push(item);
    }
  }
  return slots;
}

async function loadExternalMasterEmployees(): Promise<Array<Record<string, unknown>> | null> {
  const masterPath = ENV.EMPLOYEE_MASTER_PATH;
  if (!masterPath || !fs.existsSync(masterPath)) return null;

  if (masterPath.endsWith('.json')) {
    const raw = JSON.parse(fs.readFileSync(masterPath, 'utf8'));
    return Array.isArray(raw) ? raw : null;
  }

  if (masterPath.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(masterPath);
    const ws = wb.worksheets[0];
    if (!ws) return null;
    const headers: string[] = [];
    const rows: Array<Record<string, unknown>> = [];
    ws.eachRow((row, rowNumber) => {
      const vals = row.values as unknown[];
      if (rowNumber === 1) {
        for (let c = 1; c < vals.length; c++) {
          headers[c] = String(vals[c] || '').trim().toLowerCase();
        }
      } else {
        const rec: Record<string, unknown> = {};
        for (let c = 1; c < vals.length; c++) {
          if (headers[c]) rec[headers[c]] = vals[c];
        }
        rows.push(rec);
      }
    });
    return rows;
  }
  return null;
}

/**
 * Parses local test contacts from SEED_TEST_CONTACTS (JSON array or "Name:Phone,..." list)
 * so real handset numbers stay in gitignored .env rather than source control.
 */
function parseSeedTestContacts(
  raw: string
): Array<{ selectionNumber: number; employeeId: string; name: string; phone: string }> {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const entries: Array<{ name: string; phone: string }> = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.name === 'string' && typeof item.phone === 'string') {
            entries.push({ name: item.name.trim(), phone: item.phone.trim() });
          }
        }
      }
    } catch {
      return [];
    }
  } else {
    for (const part of trimmed.split(',')) {
      const colonIdx = part.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = part.slice(0, colonIdx).trim();
      const phone = part.slice(colonIdx + 1).trim();
      if (name && phone) entries.push({ name, phone });
    }
  }

  return entries.map((entry, idx) => {
    const selectionNumber = 556 + idx;
    return {
      selectionNumber,
      employeeId: `MAP${10000 + selectionNumber}`,
      name: entry.name,
      phone: entry.phone,
    };
  });
}

export async function runSeed(options: { resetExisting?: boolean } = {}): Promise<void> {
  const reset = options.resetExisting !== false;

  if (reset) {
    await Promise.all([
      UserModel.deleteMany({}),
      EmployeeModel.deleteMany({}),
      CampaignModel.deleteMany({}),
      CampaignDraftModel.deleteMany({}),
      MessageVersionModel.deleteMany({}),
      ProviderTemplateModel.deleteMany({}),
      CampaignRunModel.deleteMany({}),
      RunRecipientModel.deleteMany({}),
      ProviderEventModel.deleteMany({}),
      InboundReplyModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  }

  // 1. Seed Administrator Accounts (reusing MAPIMS account roles & naming conventions)
  const passwordHash = await bcrypt.hash('mapims2026', 10);
  await UserModel.insertMany([
    {
      userId: 'u-1',
      name: 'Super Admin',
      email: 'superadmin@mapims.org',
      passwordHash,
      role: 'Super Admin',
      active: true,
    },
    {
      userId: 'u-hr',
      name: 'Hospital HR Head',
      email: 'hr@mapims.org',
      passwordHash,
      role: 'HR',
      active: true,
    },
    {
      userId: 'u-ms',
      name: 'Dr. S. Kumar (Medical Superintendent)',
      email: 'ms@mapims.org',
      passwordHash,
      role: 'MS',
      active: true,
    },
    {
      userId: 'u-md',
      name: 'Dr. T. Ramesh (Managing Director)',
      email: 'md@mapims.org',
      passwordHash,
      role: 'MD',
      active: true,
    },
  ]);

  // 2. Seed Employee Directory (from external master if configured, else 554-record MAPIMS demo roster)
  const externalRows = await loadExternalMasterEmployees();
  const employeesToInsert: Array<Record<string, unknown>> = [];

  if (externalRows && externalRows.length > 0) {
    externalRows.forEach((raw, idx) => {
      const empId = String(raw.employeeId || raw['employee id'] || raw.empid || `EMP${10001 + idx}`).trim().toUpperCase();
      const name = String(raw.name || raw['employee name'] || `Staff ${idx + 1}`).trim();
      const dept = String(raw.department || 'General Medicine').trim();
      const desig = String(raw.designation || 'Staff').trim();
      const phoneRaw = String(raw.whatsappNumber || raw.whatsapp || raw.phone || '').trim();
      const norm = normalizePhoneNumber(phoneRaw);
      employeesToInsert.push({
        selectionNumber: idx + 1,
        employeeId: empId,
        name,
        category: String(raw.category || 'Medical / Clinical'),
        staffType: String(raw.staffType || 'Non-Teaching'),
        department: dept,
        designation: desig,
        whatsappNumber: norm.isValid ? norm.e164 : phoneRaw,
        normalizedPhone: norm.e164,
        maskedNumber: norm.masked,
        isValidNumber: norm.isValid,
        consentStatus: raw.consentStatus || 'Opted-In',
        consentSource: String(raw.consentSource || 'HR Master'),
        active: raw.active !== false,
      });
    });
  } else {
    const slots = buildDepartmentSlots();
    // Generate 1..555 skipping 550 so 1..503 are 100% present & eligible (451 match for 1-35,46-57,88,101-503)
    // and 541..555 demonstrate opted-out, inactive, invalid number, duplicate phone, and missing number 550.
    for (let selNo = 1; selNo <= 555; selNo++) {
      if (selNo === 550) continue; // Intentional missing selection number for unavailable-number verification

      const slot = slots[(selNo - 1) % slots.length];
      const desig = slot.designations[(selNo - 1) % slot.designations.length];
      const first = FIRST_NAMES[(selNo - 1) % FIRST_NAMES.length];
      const init = LAST_INITIALS[Math.floor((selNo - 1) / FIRST_NAMES.length) % LAST_INITIALS.length];
      const prefix = slot.staffType === 'Teaching' ? 'Dr ' : '';
      const name = `${prefix}${first} ${init}`;
      const employeeId = `MAP${String(10000 + selNo)}`;

      let whatsappRaw = `+9198400${String(selNo).padStart(5, '0')}`;
      let active = true;
      let consentStatus: 'Opted-In' | 'Opted-Out' = 'Opted-In';

      if (selNo >= 541 && selNo <= 543) {
        consentStatus = 'Opted-Out';
      } else if (selNo >= 544 && selNo <= 545) {
        active = false;
      } else if (selNo === 546) {
        whatsappRaw = '98400'; // Invalid short phone number
      } else if (selNo === 547) {
        whatsappRaw = `+9198400${String(504).padStart(5, '0')}`; // Duplicate normalized phone of #504
      }

      const norm = normalizePhoneNumber(whatsappRaw);
      employeesToInsert.push({
        selectionNumber: selNo,
        employeeId,
        name,
        category: slot.category,
        staffType: slot.staffType,
        department: slot.department,
        designation: desig,
        whatsappNumber: norm.isValid ? norm.e164 : whatsappRaw,
        normalizedPhone: norm.e164,
        maskedNumber: norm.masked,
        isValidNumber: norm.isValid,
        consentStatus,
        consentSource: 'MAPIMS Demo Roster',
        active,
      });
    }

    // Add dedicated authorized test handsets only when configured via gitignored SEED_TEST_CONTACTS env var
    const authorizedTestHandsets = parseSeedTestContacts(ENV.SEED_TEST_CONTACTS);
    for (const testContact of authorizedTestHandsets) {
      const testNorm = normalizePhoneNumber(testContact.phone);
      employeesToInsert.push({
        selectionNumber: testContact.selectionNumber,
        employeeId: testContact.employeeId,
        name: testContact.name,
        category: 'Administration',
        staffType: 'Non-Teaching',
        department: 'Operations',
        designation: 'Test Coordinator',
        whatsappNumber: testNorm.e164,
        normalizedPhone: testNorm.e164,
        maskedNumber: testNorm.masked,
        isValidNumber: testNorm.isValid,
        consentStatus: 'Opted-In',
        consentSource: 'Authorized Test Handset',
        active: true,
      });
    }
  }

  await EmployeeModel.insertMany(employeesToInsert);
  const allEmployees = await EmployeeModel.find({ active: true, consentStatus: 'Opted-In', isValidNumber: true })
    .sort({ selectionNumber: 1 })
    .lean();

  // 3. Seed Fixed & Dynamic Provider Templates
  const fixedText = 'Om Sakthi,\nMAPIMS Hospital Circular\n\n{{1}}\n\nKindly follow the above instructions.';
  await ProviderTemplateModel.insertMany([
    {
      templateName: 'mapims_fixed_circular',
      watiTemplateId: 'demo_fixed_circular',
      status: 'APPROVED',
      category: 'UTILITY',
      language: 'en',
      headerText: 'MAPIMS Official Notice',
      body: fixedText,
      footer: 'Medical Superintendent Office',
      customParams: [{ paramName: '1', paramValue: 'Staff briefing at 10:00 AM' }],
      isFixedTemplate: true,
      mode: 'demo',
      submittedAt: new Date(Date.now() - 86400_000 * 30),
      reviewedAt: new Date(Date.now() - 86400_000 * 29),
    },
  ]);

  // 4. Seed Realistic Historical Runs & Midnight IST Crossing Events
  const tz = ENV.APP_TIMEZONE || 'Asia/Kolkata';
  const nowIst = DateTime.now().setZone(tz);
  const todayIstStart = nowIst.startOf('day');
  const yesterdayIst = nowIst.minus({ days: 1 });
  // Choose a date earlier in the current week (or today morning if today is Monday) so This Week & This Month include Run 2
  const thisWeekDay = nowIst.weekday === 1 ? todayIstStart.plus({ hours: 7 }) : nowIst.minus({ days: Math.min(2, nowIst.weekday - 1) }).startOf('day').plus({ hours: 11 });
  const lastMonthIst = nowIst.minus({ months: 1 }).set({ day: 15, hour: 10, minute: 0, second: 0, millisecond: 0 });
  const tomorrowIst = nowIst.plus({ days: 1 }).set({ hour: 10, minute: 0, second: 0, millisecond: 0 });

  const adminActor = {
    userId: 'u-1',
    name: 'Super Admin',
    email: 'superadmin@mapims.org',
    role: 'Super Admin',
  };

  const nursingPool = allEmployees.filter((e) => e.department === 'Nursing');
  const emergencyPool = allEmployees.filter((e) => e.department === 'Emergency');
  const icuPool = allEmployees.filter((e) => e.department === 'ICU');
  const houseKeepingPool = allEmployees.filter((e) => e.department === 'House Keeping');
  const opsPool = allEmployees.filter((e) => e.department === 'Operations');
  const genMedPool = allEmployees.filter((e) => e.department === 'General Medicine');
  const labPool = allEmployees.filter((e) => e.department === 'Central Laboratory');

  async function seedCompletedRun(params: {
    campaignId: string;
    runId: string;
    versionId: string;
    title: string;
    heading: string;
    body: string;
    footer: string;
    launchedAt: Date;
    recipients: typeof allEmployees;
    outcomes: (idx: number, rec: (typeof allEmployees)[number]) => {
      status: 'sent' | 'delivered' | 'read' | 'failed';
      sentAt?: Date;
      deliveredAt?: Date;
      readAt?: Date;
      failedAt?: Date;
      repliedAt?: Date;
      replyText?: string;
      error?: string;
    };
  }) {
    const contentHash = computeMessageContentHash({
      templateMode: 'dynamic',
      heading: params.heading,
      body: params.body,
      footer: params.footer,
    });
    const templateName = `mapims_seed_${params.campaignId}`;

    await ProviderTemplateModel.create({
      templateName,
      watiTemplateId: `demo_${params.campaignId}`,
      status: 'APPROVED',
      category: 'UTILITY',
      language: 'en',
      headerText: params.heading,
      body: params.body,
      footer: params.footer,
      customParams: [],
      isFixedTemplate: false,
      contentHash,
      mode: 'demo',
      submittedAt: new Date(params.launchedAt.getTime() - 3600_000),
      reviewedAt: new Date(params.launchedAt.getTime() - 1800_000),
    });

    await CampaignModel.create({
      campaignId: params.campaignId,
      title: params.title,
      latestRunId: params.runId,
      latestMessageVersionId: params.versionId,
      createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
    });

    await MessageVersionModel.create({
      versionId: params.versionId,
      campaignId: params.campaignId,
      title: params.title,
      heading: params.heading,
      body: params.body,
      footer: params.footer,
      templateMode: 'dynamic',
      providerTemplateName: templateName,
      parameters: [],
      compiledText: compileMessageText({
        heading: params.heading,
        body: params.body,
        footer: params.footer,
      }),
      contentHash,
      createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
    });

    const deptCounts = new Map<string, number>();
    let sentCount = 0;
    let deliveredCount = 0;
    let readCount = 0;
    let failedCount = 0;
    let replyCount = 0;

    const runRecDocs: Array<Record<string, unknown>> = [];
    const replyDocs: Array<Record<string, unknown>> = [];
    const eventDocs: Array<Record<string, unknown>> = [];

    params.recipients.forEach((rec, idx) => {
      deptCounts.set(rec.department, (deptCounts.get(rec.department) || 0) + 1);
      const out = params.outcomes(idx, rec);
      const recipientRecordId = `rrec_${params.runId}_${rec.employeeId}`;
      const localMessageId = `${params.runId}_${rec.employeeId}`;
      const providerMessageId = `wamid.seed.${params.runId}.${rec.employeeId}`;

      if (out.sentAt) sentCount += 1;
      if (out.deliveredAt) deliveredCount += 1;
      if (out.readAt) readCount += 1;
      if (out.failedAt) failedCount += 1;
      if (out.repliedAt) replyCount += 1;

      runRecDocs.push({
        recipientRecordId,
        runId: params.runId,
        campaignId: params.campaignId,
        employeeId: rec.employeeId,
        selectionNumber: rec.selectionNumber,
        employeeName: rec.name,
        departmentSnapshot: rec.department,
        designationSnapshot: rec.designation,
        normalizedPhone: rec.normalizedPhone,
        maskedPhone: rec.maskedNumber,
        localMessageId,
        providerMessageId,
        status: out.status,
        sentAt: out.sentAt,
        deliveredAt: out.deliveredAt,
        readAt: out.readAt,
        failedAt: out.failedAt,
        repliedAt: out.repliedAt,
        retryCount: 0,
        lastError: out.error,
      });

      if (out.sentAt) {
        eventDocs.push({
          providerEventId: `ev_sent_${localMessageId}`,
          eventType: 'templateMessageSent_v2',
          runId: params.runId,
          runRecipientId: recipientRecordId,
          localMessageId,
          providerMessageId,
          templateName,
          occurredAt: out.sentAt,
          source: 'demo',
          rawSummary: { status: 'SENT' },
        });
      }
      if (out.readAt) {
        eventDocs.push({
          providerEventId: `ev_read_${localMessageId}`,
          eventType: 'sentMessageREAD_v2',
          runId: params.runId,
          runRecipientId: recipientRecordId,
          localMessageId,
          providerMessageId,
          templateName,
          occurredAt: out.readAt,
          source: 'demo',
          rawSummary: { status: 'READ' },
        });
      }
      if (out.repliedAt && out.replyText) {
        replyDocs.push({
          replyId: `rep_${params.runId}_${rec.employeeId}`,
          providerMessageId: `wamid.reply.${params.runId}.${rec.employeeId}`,
          runId: params.runId,
          campaignId: params.campaignId,
          runRecipientId: recipientRecordId,
          employeeId: rec.employeeId,
          employeeName: rec.name,
          departmentSnapshot: rec.department,
          attributionStatus: 'attributed',
          attributionReason: 'Matched replyContextId to outbound providerMessageId',
          replyContextId: providerMessageId,
          senderPhoneMasked: rec.maskedNumber,
          senderName: rec.name,
          replyText: out.replyText,
          repliedAt: out.repliedAt,
        });
      }
    });

    const departmentSnapshot = Array.from(deptCounts.entries())
      .map(([department, recipientCount]) => ({ department, recipientCount }))
      .sort((a, b) => b.recipientCount - a.recipientCount);

    await CampaignRunModel.create({
      runId: params.runId,
      campaignId: params.campaignId,
      messageVersionId: params.versionId,
      title: params.title,
      status: failedCount > 0 && sentCount > 0 ? 'Partially failed' : 'Completed',
      requestedSendAt: params.launchedAt,
      actualStartedAt: params.launchedAt,
      completedAt: new Date(params.launchedAt.getTime() + 180_000),
      confirmedBy: adminActor,
      confirmedAt: new Date(params.launchedAt.getTime() - 60_000),
      confirmationIdempotencyKey: `seed_idem_${params.runId}`,
      providerTemplateName: templateName,
      providerTemplateStatus: 'APPROVED',
      departmentSnapshot,
      audienceStats: {
        selectedCount: params.recipients.length,
        eligibleCount: params.recipients.length,
        excludedOptOutCount: 0,
        excludedInactiveCount: 0,
        excludedInvalidPhoneCount: 0,
        duplicatePhoneCollapsedCount: 0,
        uniqueDestinationCount: params.recipients.length,
      },
      exclusionsSummary: [],
      metrics: {
        totalDestinations: params.recipients.length,
        sentCount,
        deliveredCount,
        readCount,
        failedCount,
        replyCount,
      },
      isDemo: true,
    });

    await RunRecipientModel.insertMany(runRecDocs);
    if (eventDocs.length > 0) await ProviderEventModel.insertMany(eventDocs);
    if (replyDocs.length > 0) await InboundReplyModel.insertMany(replyDocs);
  }

  // Run 1: Launched Yesterday 23:30 IST with reads crossing midnight into Today 00:15 IST (18:45 UTC yesterday!)
  const yest2330 = yesterdayIst.set({ hour: 23, minute: 30, second: 0, millisecond: 0 });
  const yest2335 = yesterdayIst.set({ hour: 23, minute: 35, second: 0, millisecond: 0 }).toUTC().toJSDate();
  const yest2336 = yesterdayIst.set({ hour: 23, minute: 36, second: 0, millisecond: 0 }).toUTC().toJSDate();
  const yest2350 = yesterdayIst.set({ hour: 23, minute: 50, second: 0, millisecond: 0 }).toUTC().toJSDate();
  const today0015 = todayIstStart.plus({ minutes: 15 }).toUTC().toJSDate();
  const today0025 = todayIstStart.plus({ minutes: 25 }).toUTC().toJSDate();

  await seedCompletedRun({
    campaignId: 'cmp_seed_auditorium_1',
    runId: 'run_seed_auditorium_1',
    versionId: 'mver_seed_auditorium_1',
    title: 'Auditorium Clinical Briefing',
    heading: 'Clinical Briefing — Main Auditorium',
    body: 'Duty leads from Nursing and Emergency are requested to attend the clinical briefing in the auditorium.',
    footer: 'Medical Superintendent Office',
    launchedAt: yest2330.toUTC().toJSDate(),
    recipients: [...nursingPool.slice(0, 12), ...emergencyPool.slice(0, 6)],
    outcomes: (idx, rec) => {
      if (rec.department === 'Emergency' && idx >= 16) {
        return { status: 'failed', failedAt: yest2336, error: 'Meta 131026: Handset unreachable' };
      }
      if (idx < 8) {
        return { status: 'read', sentAt: yest2335, deliveredAt: yest2335, readAt: yest2350 };
      }
      if (idx < 14) {
        // Sent yesterday, read today at 00:15 IST (midnight IST crossing!)
        return {
          status: 'read',
          sentAt: yest2335,
          deliveredAt: yest2335,
          readAt: today0015,
          repliedAt: idx < 11 ? today0025 : undefined,
          replyText: idx < 11 ? 'Acknowledged, attending the briefing.' : undefined,
        };
      }
      return { status: 'delivered', sentAt: yest2335, deliveredAt: yest2335 };
    },
  });

  // Run 2: Auditorium Infection Control Review (This Week + This Month; House Keeping has 3 failures)
  const r2Sent = thisWeekDay.plus({ minutes: 5 }).toUTC().toJSDate();
  const r2Read = thisWeekDay.plus({ minutes: 25 }).toUTC().toJSDate();
  const r2Fail = thisWeekDay.plus({ minutes: 6 }).toUTC().toJSDate();
  const r2Reply = thisWeekDay.plus({ minutes: 40 }).toUTC().toJSDate();

  await seedCompletedRun({
    campaignId: 'cmp_seed_auditorium_2',
    runId: 'run_seed_auditorium_2',
    versionId: 'mver_seed_auditorium_2',
    title: 'Auditorium Infection Control Review',
    heading: 'Infection Control Review — Auditorium',
    body: 'Representatives from Nursing, ICU, and House Keeping are requested to assemble in the auditorium for infection control review.',
    footer: 'Infection Control Committee',
    launchedAt: thisWeekDay.toUTC().toJSDate(),
    recipients: [...nursingPool.slice(12, 22), ...icuPool.slice(0, 6), ...houseKeepingPool.slice(0, 6)],
    outcomes: (idx, rec) => {
      if (rec.department === 'House Keeping' && idx >= 19) {
        return { status: 'failed', failedAt: r2Fail, error: 'Meta 131026: Recipient unavailable' };
      }
      if (idx < 15) {
        return {
          status: 'read',
          sentAt: r2Sent,
          deliveredAt: r2Sent,
          readAt: r2Read,
          repliedAt: idx < 5 ? r2Reply : undefined,
          replyText: idx < 5 ? 'Confirmed attendance.' : undefined,
        };
      }
      return { status: 'delivered', sentAt: r2Sent, deliveredAt: r2Sent };
    },
  });

  // Run 3: Auditorium Fire Safety Drill (Last Month; Nursing reads = 20 last month)
  const r3Sent = lastMonthIst.plus({ minutes: 4 }).toUTC().toJSDate();
  const r3Read = lastMonthIst.plus({ minutes: 22 }).toUTC().toJSDate();
  const r3Fail = lastMonthIst.plus({ minutes: 5 }).toUTC().toJSDate();
  const r3Reply = lastMonthIst.plus({ minutes: 35 }).toUTC().toJSDate();

  await seedCompletedRun({
    campaignId: 'cmp_seed_auditorium_3',
    runId: 'run_seed_auditorium_3',
    versionId: 'mver_seed_auditorium_3',
    title: 'Auditorium Fire Safety Drill',
    heading: 'Fire Safety Drill — Auditorium',
    body: 'Scheduled fire safety orientation for Nursing and Operations staff in the auditorium.',
    footer: 'Safety & Operations',
    launchedAt: lastMonthIst.toUTC().toJSDate(),
    recipients: [...nursingPool.slice(22, 47), ...opsPool.slice(0, 10)],
    outcomes: (idx, rec) => {
      if (rec.department === 'Operations' && idx >= 33) {
        return { status: 'failed', failedAt: r3Fail, error: 'Meta 131026: Number unreachable' };
      }
      if (rec.department === 'Nursing' && idx < 20) {
        return {
          status: 'read',
          sentAt: r3Sent,
          deliveredAt: r3Sent,
          readAt: r3Read,
          repliedAt: idx < 7 ? r3Reply : undefined,
          replyText: idx < 7 ? 'Will be present for the drill.' : undefined,
        };
      }
      if (idx >= 25 && idx < 31) {
        return { status: 'read', sentAt: r3Sent, deliveredAt: r3Sent, readAt: r3Read };
      }
      return { status: 'delivered', sentAt: r3Sent, deliveredAt: r3Sent };
    },
  });

  // Run 4: Today 09:15 IST (OPD Duty Roster Update)
  const today0915 = todayIstStart.plus({ hours: 9, minutes: 15 });
  const today0918 = today0915.plus({ minutes: 3 }).toUTC().toJSDate();
  const today0930 = today0915.plus({ minutes: 15 }).toUTC().toJSDate();
  const today0942 = today0915.plus({ minutes: 27 }).toUTC().toJSDate();

  await seedCompletedRun({
    campaignId: 'cmp_seed_opd_4',
    runId: 'run_seed_opd_4',
    versionId: 'mver_seed_opd_4',
    title: 'OPD Duty Roster Update',
    heading: 'OPD Duty Schedule',
    body: 'Updated OPD duty timings are effective from today afternoon across General Medicine and Central Laboratory.',
    footer: 'Hospital Operations',
    launchedAt: today0915.toUTC().toJSDate(),
    recipients: [...genMedPool.slice(0, 8), ...labPool.slice(0, 6)],
    outcomes: (idx) => {
      if (idx < 9) {
        return {
          status: 'read',
          sentAt: today0918,
          deliveredAt: today0918,
          readAt: today0930,
          repliedAt: idx < 2 ? today0942 : undefined,
          replyText: idx < 2 ? 'Received updated roster.' : undefined,
        };
      }
      return { status: 'delivered', sentAt: today0918, deliveredAt: today0918 };
    },
  });

  // Run 5: Future Scheduled Run (Tomorrow 10:00 IST) -> Excluded from Total campaigns KPI & dept chart
  const schedHeading = 'Monthly Ward Audit Reminder';
  const schedBody = 'Ward audit documentation checklists are due tomorrow afternoon.';
  const schedHash = computeMessageContentHash({
    templateMode: 'dynamic',
    heading: schedHeading,
    body: schedBody,
    footer: '',
  });
  await ProviderTemplateModel.create({
    templateName: 'mapims_seed_ward_audit',
    watiTemplateId: 'demo_ward_audit',
    status: 'APPROVED',
    category: 'UTILITY',
    language: 'en',
    headerText: schedHeading,
    body: schedBody,
    customParams: [],
    isFixedTemplate: false,
    contentHash: schedHash,
    mode: 'demo',
    submittedAt: nowIst.toUTC().toJSDate(),
    reviewedAt: nowIst.toUTC().toJSDate(),
  });
  await CampaignModel.create({
    campaignId: 'cmp_seed_scheduled_5',
    title: 'Monthly Ward Audit Reminder',
    latestRunId: 'run_seed_scheduled_5',
    latestMessageVersionId: 'mver_seed_scheduled_5',
    createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
  });
  await MessageVersionModel.create({
    versionId: 'mver_seed_scheduled_5',
    campaignId: 'cmp_seed_scheduled_5',
    title: 'Monthly Ward Audit Reminder',
    heading: schedHeading,
    body: schedBody,
    footer: '',
    templateMode: 'dynamic',
    providerTemplateName: 'mapims_seed_ward_audit',
    parameters: [],
    compiledText: compileMessageText({ heading: schedHeading, body: schedBody, footer: '' }),
    contentHash: schedHash,
    createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
  });
  const futureRecs = nursingPool.slice(47, 57);
  await CampaignRunModel.create({
    runId: 'run_seed_scheduled_5',
    campaignId: 'cmp_seed_scheduled_5',
    messageVersionId: 'mver_seed_scheduled_5',
    title: 'Monthly Ward Audit Reminder',
    status: 'Scheduled',
    requestedSendAt: tomorrowIst.toUTC().toJSDate(),
    confirmedBy: adminActor,
    confirmedAt: nowIst.toUTC().toJSDate(),
    confirmationIdempotencyKey: 'seed_idem_scheduled_5',
    providerTemplateName: 'mapims_seed_ward_audit',
    providerTemplateStatus: 'APPROVED',
    departmentSnapshot: [{ department: 'Nursing', recipientCount: futureRecs.length }],
    audienceStats: {
      selectedCount: futureRecs.length,
      eligibleCount: futureRecs.length,
      excludedOptOutCount: 0,
      excludedInactiveCount: 0,
      excludedInvalidPhoneCount: 0,
      duplicatePhoneCollapsedCount: 0,
      uniqueDestinationCount: futureRecs.length,
    },
    exclusionsSummary: [],
    metrics: {
      totalDestinations: futureRecs.length,
      sentCount: 0,
      deliveredCount: 0,
      readCount: 0,
      failedCount: 0,
      replyCount: 0,
    },
    isDemo: true,
  });
  await RunRecipientModel.insertMany(
    futureRecs.map((rec) => ({
      recipientRecordId: `rrec_sched5_${rec.employeeId}`,
      runId: 'run_seed_scheduled_5',
      campaignId: 'cmp_seed_scheduled_5',
      employeeId: rec.employeeId,
      selectionNumber: rec.selectionNumber,
      employeeName: rec.name,
      departmentSnapshot: rec.department,
      designationSnapshot: rec.designation,
      normalizedPhone: rec.normalizedPhone,
      maskedPhone: rec.maskedNumber,
      localMessageId: `run_seed_scheduled_5_${rec.employeeId}`,
      status: 'pending',
      retryCount: 0,
    }))
  );

  // Campaign 6: Active Draft (excluded from Total campaigns KPI)
  await CampaignModel.create({
    campaignId: 'cmp_seed_draft_6',
    title: 'Pharmacy Inventory Verification',
    latestDraftId: 'drf_seed_draft_6',
    createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
  });
  await CampaignDraftModel.create({
    draftId: 'drf_seed_draft_6',
    campaignId: 'cmp_seed_draft_6',
    status: 'active',
    step: 'preview',
    canonicalRevision: 2,
    title: 'Pharmacy Inventory Verification',
    heading: 'Pharmacy Stock Check',
    body: 'Pharmacy staff are requested to complete the monthly cold-chain stock verification by 4:00 PM.',
    footer: 'Pharmacy Store',
    templateMode: 'dynamic',
    isMessageLocked: false,
    awaitingConfirmation: true,
    chatMessages: [
      {
        id: 'm1',
        role: 'assistant',
        content: 'How can I help you create your campaign?',
        createdAt: nowIst.minus({ hours: 2 }).toISO()!,
      },
      {
        id: 'm2',
        role: 'user',
        content: 'Ask pharmacy staff to complete the monthly cold-chain stock verification by 4:00 PM.',
        createdAt: nowIst.minus({ hours: 2 }).plus({ seconds: 10 }).toISO()!,
      },
      {
        id: 'm3',
        role: 'assistant',
        content: 'Would you like to edit this message or continue to recipient selection?',
        createdAt: nowIst.minus({ hours: 2 }).plus({ seconds: 12 }).toISO()!,
      },
    ],
    selectedEmployeeIds: [],
    createdBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
    updatedBy: { userId: adminActor.userId, name: adminActor.name, email: adminActor.email },
  });

  // Unattributed inbound reply (no replyContextId -> left unattributed rather than guessing)
  await InboundReplyModel.create({
    replyId: 'rep_unattributed_seed_1',
    providerMessageId: 'wamid.unattributed.seed.1',
    attributionStatus: 'unattributed',
    attributionReason: 'No verified replyContextId or matching recent outbound localMessageId context.',
    senderPhoneMasked: '+91 ••••• 0015',
    senderName: 'Staff Member',
    replyText: 'Thank you, noted.',
    repliedAt: today0942,
  });

  console.log(`[Seed] Seeded 4 admin users, ${employeesToInsert.length} employees, 6 campaigns (4 launched runs + 1 scheduled + 1 draft).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  connectDatabase()
    .then(() => runSeed({ resetExisting: true }))
    .then(() => {
      console.log('[Seed] Done.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Seed] Failed:', err);
      process.exit(1);
    });
}

