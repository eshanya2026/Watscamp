import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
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

interface RawEmployeeRow {
  employeeId: string;
  name: string;
  department: string;
  designation: string;
  phone: string;
  staffType: string;
  category: string;
  consentSource: string;
}

function resolveEmployeeMasterPath(): string | null {
  const candidates = [
    ENV.EMPLOYEE_MASTER_PATH,
    path.resolve(process.cwd(), '../emp list/Employee List-19.11.2026.xlsx'),
    path.resolve(process.cwd(), 'emp list/Employee List-19.11.2026.xlsx'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function loadMasterEmployees(): Promise<RawEmployeeRow[]> {
  const masterPath = resolveEmployeeMasterPath();
  if (!masterPath) {
    throw new Error(
      'Employee master file not found. Expected emp list/Employee List-19.11.2026.xlsx or EMPLOYEE_MASTER_PATH.'
    );
  }

  if (masterPath.endsWith('.json')) {
    const raw = JSON.parse(fs.readFileSync(masterPath, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.map((item: Record<string, unknown>, idx) => ({
      employeeId: String(item.employeeId || item['employee id'] || item.empid || `EMP${10001 + idx}`).trim().toUpperCase(),
      name: String(item.name || item['employee name'] || `Staff ${idx + 1}`).replace(/\s+/g, ' ').trim(),
      department: String(item.department || 'General Medicine').replace(/\s+/g, ' ').trim(),
      designation: String(item.designation || 'Staff').replace(/\s+/g, ' ').trim(),
      phone: String(item.whatsappNumber || item.whatsapp || item.phone || item['phone no'] || '').trim(),
      staffType: String(item.staffType || 'Non-Teaching'),
      category: String(item.category || 'Medical / Clinical'),
      consentSource: String(item.consentSource || 'HR Master'),
    }));
  }

  if (!masterPath.endsWith('.xlsx')) {
    throw new Error(`Unsupported employee master file format: ${masterPath}`);
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(masterPath);

  const rows: RawEmployeeRow[] = [];
  for (const ws of wb.worksheets) {
    const isNonTeaching = ws.name.toLowerCase().includes('non');
    const staffType = isNonTeaching ? 'Non-Teaching' : 'Teaching';
    const category = isNonTeaching ? 'Administration & Support' : 'Medical / Clinical';

    const headers: string[] = [];
    ws.eachRow((row, rowNumber) => {
      const vals = row.values as unknown[];
      if (rowNumber === 1) {
        for (let c = 1; c < vals.length; c++) {
          headers[c] = String(vals[c] ?? '').trim().toLowerCase();
        }
        return;
      }

      const rec: Record<string, string> = {};
      for (let c = 1; c < vals.length; c++) {
        if (headers[c]) {
          rec[headers[c]] = String(vals[c] ?? '').trim();
        }
      }

      const rawId = rec['employee id'] || rec['employeeid'] || rec['empid'] || '';
      const rawName = (rec['name'] || rec['employee name'] || '').replace(/\s+/g, ' ').trim();
      const rawDept = (rec['department'] || '').replace(/\s+/g, ' ').trim();
      const rawDesig = (rec['designation'] || '').replace(/\s+/g, ' ').trim();
      const rawPhone = rec['phone no'] || rec['phone'] || rec['whatsapp'] || rec['whatsappnumber'] || '';

      if (!rawId && !rawName && !rawPhone) return;

      rows.push({
        employeeId: rawId.toUpperCase(),
        name: rawName,
        department: rawDept || 'General',
        designation: rawDesig || 'Staff',
        phone: rawPhone,
        staffType,
        category,
        consentSource: `HR Master (${ws.name})`,
      });
    });
  }

  return rows;
}

const staffAccounts = [
  { key: 'SUPER_ADMIN', userId: 'u-1', name: 'Super Admin', role: 'Super Admin' },
  { key: 'HR', userId: 'u-hr', name: 'Hospital HR Head', role: 'HR' },
  { key: 'MS', userId: 'u-ms', name: 'Dr. S. Kumar (Medical Superintendent)', role: 'MS' },
  { key: 'MD', userId: 'u-md', name: 'Dr. T. Ramesh (Managing Director)', role: 'MD' },
] as const;

function configuredStaffAccounts() {
  const accounts = staffAccounts.map(({ key, ...account }) => {
    const email = process.env[`${key}_EMAIL`]?.trim().toLowerCase();
    const password = process.env[`${key}_PASSWORD`];
    if (!email || !password) {
      throw new Error(`Configure ${key}_EMAIL and ${key}_PASSWORD in .env`);
    }
    return { ...account, email, password };
  });
  if (new Set(accounts.map(account => account.email)).size !== accounts.length) {
    throw new Error('Staff login email addresses must be distinct');
  }
  return accounts;
}

export async function syncStaffCredentials(options: { requireAll?: boolean; createMissing?: boolean } = {}) {
  const { requireAll, createMissing } = options;
  if (!requireAll && !createMissing && !staffAccounts.some(({ key }) => process.env[`${key}_PASSWORD`])) return;
  const accounts = configuredStaffAccounts();
  const users = await UserModel.find({ $or: [
    { userId: { $in: accounts.map(account => account.userId) } },
    { email: { $in: accounts.map(account => account.email) } },
  ] });

  const issues: string[] = [];
  for (const account of accounts) {
    const user = users.find(candidate => candidate.userId === account.userId);
    if (users.some(candidate => candidate.email === account.email && candidate.userId !== account.userId)) {
      issues.push(`${account.role}: email already belongs to another account`);
    } else if (user && user.role !== account.role) {
      issues.push(`${account.role}: stored role differs`);
    } else if (user && !user.active && (requireAll || createMissing)) {
      issues.push(`${account.role}: inactive`);
    } else if (!user && requireAll && !createMissing) {
      issues.push(`${account.role}: missing`);
    }
  }
  if (issues.length) throw new Error(`Staff login check failed: ${issues.join('; ')}`);

  let created = 0;
  let updated = 0;
  for (const { password, ...account } of accounts) {
    const user = users.find(candidate => candidate.userId === account.userId);
    if (!user) {
      if (createMissing) {
        await UserModel.create({ ...account, active: true, passwordHash: await bcrypt.hash(password, 10) });
        created++;
      }
      continue;
    }
    if (!user.active) continue;
    user.email = account.email;
    if (!(await bcrypt.compare(password, user.passwordHash))) {
      user.passwordHash = await bcrypt.hash(password, 10);
    }
    if (user.isModified()) {
      await user.save();
      updated++;
    }
  }
  return { created, updated };
}

export async function runSeed(options: { resetExisting?: boolean } = {}): Promise<void> {
  const reset = options.resetExisting !== false;

  const accounts = configuredStaffAccounts();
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

  // 1. Seed Administrator Accounts
  if (await UserModel.countDocuments() === 0) {
    const users = await Promise.all(accounts.map(async ({ password, ...account }) => ({
      ...account,
      passwordHash: await bcrypt.hash(password, 10),
      active: true,
    })));
    await UserModel.insertMany(users);
  }

  // 2. Seed Original Employee Directory from Excel Master
  const masterRows = await loadMasterEmployees();
  const seenIds = new Set<string>();
  const employeesToInsert: Array<Record<string, unknown>> = [];

  for (const row of masterRows) {
    const empId = row.employeeId || `EMP${10001 + employeesToInsert.length}`;
    if (seenIds.has(empId)) continue;
    seenIds.add(empId);

    const norm = normalizePhoneNumber(row.phone);
    employeesToInsert.push({
      selectionNumber: employeesToInsert.length + 1,
      employeeId: empId,
      name: row.name || `Staff ${employeesToInsert.length + 1}`,
      category: row.category,
      staffType: row.staffType,
      department: row.department,
      designation: row.designation,
      whatsappNumber: norm.isValid ? norm.e164 : row.phone,
      normalizedPhone: norm.e164,
      maskedNumber: norm.masked,
      isValidNumber: norm.isValid,
      consentStatus: 'Opted-In',
      consentSource: row.consentSource,
      active: true,
    });
  }

  if (employeesToInsert.length > 0) {
    await EmployeeModel.insertMany(employeesToInsert);
  }

  // 3. Seed Base Fixed Provider Template
  const existingTemplates = await ProviderTemplateModel.countDocuments();
  if (existingTemplates === 0) {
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
  }

  console.log(`[Seed] Seeded 4 admin users and ${employeesToInsert.length} real employees from master Excel (no dummy data).`);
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
