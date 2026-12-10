import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType, HeadingLevel } from 'docx';
import { CampaignModel } from '../../models/Campaign.js';
import { CampaignRunModel } from '../../models/CampaignRun.js';
import { CampaignDraftModel } from '../../models/CampaignDraft.js';
import { UserActivityModel } from '../../models/UserActivity.js';
import { UserModel } from '../../models/User.js';
import { formatIstDisplay } from '../../utils/timezone.js';

export interface UserCreatorStat {
  userId: string;
  name: string;
  email: string;
  role: string;
  campaignsCreated: number;
  campaignsLaunched: number;
  campaignTitles: string[];
  totalScreenSeconds: number;
  campaignCreationSeconds: number;
  screens: Array<{ screen: string; seconds: number }>;
}

export interface DepartmentCampaignStat {
  department: string;
  campaignCount: number;
  totalRecipients: number;
  deliveredCount: number;
  readCount: number;
}

export interface ActivitySummaryBundle {
  generatedAtIst: string;
  users: UserCreatorStat[];
  departments: DepartmentCampaignStat[];
  campaigns: Array<{
    campaignId: string;
    title: string;
    creatorName: string;
    creatorRole: string;
    creatorEmail: string;
    status: string;
    departments: string[];
    createdAtIst: string;
  }>;
}

export function formatDurationHuman(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export async function buildActivitySummaryBundle(): Promise<ActivitySummaryBundle> {
  const [users, campaigns, runs, drafts, screenActivities] = await Promise.all([
    UserModel.find({ active: true }).select('userId name email role').lean(),
    CampaignModel.find({ deletedAt: null }).sort({ createdAt: -1 }).lean(),
    CampaignRunModel.find({}).sort({ createdAt: -1 }).lean(),
    CampaignDraftModel.find({}).select('campaignId createdBy createdAt updatedAt').lean(),
    UserActivityModel.find({ actionType: 'screen_time' }).lean(),
  ]);

  const userById = new Map(users.map((u) => [u.userId, u]));
  const statMap = new Map<string, UserCreatorStat>();

  const ensureUser = (uid: string, name: string, email: string, role?: string): UserCreatorStat => {
    const known = userById.get(uid);
    const key = uid || email || name;
    const existing = statMap.get(key);
    if (existing) return existing;
    const created: UserCreatorStat = {
      userId: uid,
      name: known?.name || name || 'Unknown',
      email: known?.email || email || '-',
      role: known?.role || role || 'Staff',
      campaignsCreated: 0,
      campaignsLaunched: 0,
      campaignTitles: [],
      totalScreenSeconds: 0,
      campaignCreationSeconds: 0,
      screens: [],
    };
    statMap.set(key, created);
    return created;
  };

  for (const u of users) {
    ensureUser(u.userId, u.name, u.email, u.role);
  }

  const runByCampaign = new Map<string, typeof runs[number]>();
  for (const r of runs) {
    if (!runByCampaign.has(r.campaignId)) runByCampaign.set(r.campaignId, r);
  }

  const campaignList: ActivitySummaryBundle['campaigns'] = [];

  for (const c of campaigns) {
    const uid = c.createdBy?.userId || '';
    const uStat = ensureUser(uid, c.createdBy?.name || 'Admin', c.createdBy?.email || '');
    uStat.campaignsCreated += 1;
    if (uStat.campaignTitles.length < 10) uStat.campaignTitles.push(c.title);

    const run = runByCampaign.get(c.campaignId);
    if (run) {
      const launchUser = ensureUser(
        run.confirmedBy?.userId || uid,
        run.confirmedBy?.name || uStat.name,
        run.confirmedBy?.email || uStat.email,
        run.confirmedBy?.role || uStat.role
      );
      launchUser.campaignsLaunched += 1;
    }

    campaignList.push({
      campaignId: c.campaignId,
      title: c.title,
      creatorName: uStat.name,
      creatorRole: uStat.role,
      creatorEmail: uStat.email,
      status: run?.status || 'Draft',
      departments: (run?.departmentSnapshot || []).map((d) => d.department),
      createdAtIst: formatIstDisplay(c.createdAt),
    });
  }

  // Screen time per user & per screen
  const screenPerUser = new Map<string, Map<string, number>>();
  for (const act of screenActivities) {
    const secs = Number(act.durationSeconds || 0);
    if (secs <= 0) continue;
    const uStat = ensureUser(act.userId, act.userName, '', act.userRole);
    uStat.totalScreenSeconds += secs;
    const screenName = String((act.metadata as { screenTitle?: string } | undefined)?.screenTitle || act.page || 'Other');
    if (
      act.page.startsWith('/campaigns/new') ||
      act.page.startsWith('/campaigns/draft') ||
      /create campaign|campaign draft/i.test(screenName)
    ) {
      uStat.campaignCreationSeconds += secs;
    }
    const uScreens = screenPerUser.get(uStat.userId || uStat.name) || new Map<string, number>();
    uScreens.set(screenName, (uScreens.get(screenName) || 0) + secs);
    screenPerUser.set(uStat.userId || uStat.name, uScreens);
  }

  // Fallback: if no screen_time logs yet for a user who created drafts, estimate from draft createdAt -> updatedAt
  for (const d of drafts) {
    const uid = d.createdBy?.userId || '';
    const uStat = statMap.get(uid);
    if (uStat && uStat.campaignCreationSeconds === 0 && d.createdAt && d.updatedAt) {
      const diffSec = Math.max(0, Math.round((new Date(d.updatedAt).getTime() - new Date(d.createdAt).getTime()) / 1000));
      if (diffSec > 0 && diffSec < 86400) {
        uStat.campaignCreationSeconds += diffSec;
        if (uStat.totalScreenSeconds === 0) uStat.totalScreenSeconds += diffSec;
      }
    }
  }

  for (const u of statMap.values()) {
    const sMap = screenPerUser.get(u.userId || u.name);
    if (sMap) {
      u.screens = Array.from(sMap.entries())
        .map(([screen, seconds]) => ({ screen, seconds }))
        .sort((a, b) => b.seconds - a.seconds);
    }
    if (u.totalScreenSeconds < u.campaignCreationSeconds) {
      u.totalScreenSeconds = u.campaignCreationSeconds;
    }
  }

  // Department campaign counts
  const deptMap = new Map<string, { campaigns: Set<string>; totalRecipients: number; deliveredCount: number; readCount: number }>();
  for (const r of runs) {
    for (const d of r.departmentSnapshot || []) {
      const entry = deptMap.get(d.department) || {
        campaigns: new Set<string>(),
        totalRecipients: 0,
        deliveredCount: 0,
        readCount: 0,
      };
      entry.campaigns.add(r.campaignId);
      entry.totalRecipients += d.recipientCount || 0;
      entry.deliveredCount += r.metrics?.deliveredCount || 0;
      entry.readCount += r.metrics?.readCount || 0;
      deptMap.set(d.department, entry);
    }
  }

  const departments: DepartmentCampaignStat[] = Array.from(deptMap.entries())
    .map(([department, v]) => ({
      department,
      campaignCount: v.campaigns.size,
      totalRecipients: v.totalRecipients,
      deliveredCount: v.deliveredCount,
      readCount: v.readCount,
    }))
    .sort((a, b) => b.campaignCount - a.campaignCount || b.totalRecipients - a.totalRecipients);

  const sortedUsers = Array.from(statMap.values()).sort(
    (a, b) => b.campaignsCreated - a.campaignsCreated || b.campaignCreationSeconds - a.campaignCreationSeconds
  );

  return {
    generatedAtIst: formatIstDisplay(new Date()),
    users: sortedUsers,
    departments,
    campaigns: campaignList,
  };
}

export async function generateActivityWordBuffer(bundle: ActivitySummaryBundle): Promise<Buffer> {
  const mkRow = (cells: string[], bold = false) =>
    new TableRow({
      children: cells.map(
        (text) =>
          new TableCell({
            children: [new Paragraph({ children: [new TextRun({ text, bold, size: 18 })] })],
          })
      ),
    });

  const userTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      mkRow(['User', 'Role', 'Campaigns Created', 'Campaign Creation Time', 'Total Screen Time', 'Screen Breakdown'], true),
      ...bundle.users.map((u) =>
        mkRow([
          u.name,
          u.role,
          String(u.campaignsCreated),
          formatDurationHuman(u.campaignCreationSeconds),
          formatDurationHuman(u.totalScreenSeconds),
          u.screens.length ? u.screens.map((s) => `${s.screen}: ${formatDurationHuman(s.seconds)}`).join(', ') : 'No screen logs yet',
        ])
      ),
    ],
  });

  const deptTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      mkRow(['Department', 'Campaigns', 'Target Recipients'], true),
      ...bundle.departments.slice(0, 20).map((d) =>
        mkRow([d.department, String(d.campaignCount), String(d.totalRecipients)])
      ),
    ],
  });

  const campTable = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      mkRow(['Campaign', 'Created By', 'Role', 'Status', 'Created At (IST)'], true),
      ...bundle.campaigns.slice(0, 30).map((c) =>
        mkRow([c.title, c.creatorName, c.creatorRole, c.status, c.createdAtIst])
      ),
    ],
  });

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({ text: 'APH Connect — User Activity, Screen Time & Campaign Attribution Report', heading: HeadingLevel.HEADING_1 }),
          new Paragraph({ text: `Generated at (IST): ${bundle.generatedAtIst}` }),
          new Paragraph({ text: '' }),
          new Paragraph({ text: '1. Login / User Campaign Creation & Screen Time', heading: HeadingLevel.HEADING_2 }),
          userTable,
          new Paragraph({ text: '' }),
          new Paragraph({ text: '2. Department-Wise Campaign Count', heading: HeadingLevel.HEADING_2 }),
          deptTable,
          new Paragraph({ text: '' }),
          new Paragraph({ text: '3. Campaign Creator Attribution', heading: HeadingLevel.HEADING_2 }),
          campTable,
        ],
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

export async function generateActivityReport(format: 'excel' | 'pdf' | 'docx' | 'csv' | 'json') {
  const bundle = await buildActivitySummaryBundle();
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === 'docx') {
    const buffer = await generateActivityWordBuffer(bundle);
    return {
      buffer,
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileName: `aph_user_activity_report_${stamp}.docx`,
      summaryText: `Generated Word (.docx) user activity, screen-time & campaign attribution report.`,
    };
  }

  if (format === 'excel') {
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet('User & Screen Time');
    s1.addRow(['User', 'Role', 'Email', 'Campaigns Created', 'Campaigns Launched', 'Campaign Creation Time', 'Total Screen Time', 'Per-Screen Breakdown']);
    for (const u of bundle.users) {
      s1.addRow([
        u.name,
        u.role,
        u.email,
        u.campaignsCreated,
        u.campaignsLaunched,
        formatDurationHuman(u.campaignCreationSeconds),
        formatDurationHuman(u.totalScreenSeconds),
        u.screens.map((s) => `${s.screen}: ${formatDurationHuman(s.seconds)}`).join(' | '),
      ]);
    }
    const s2 = wb.addWorksheet('Department Campaigns');
    s2.addRow(['Department', 'Campaigns', 'Target Recipients']);
    for (const d of bundle.departments) s2.addRow([d.department, d.campaignCount, d.totalRecipients]);

    const s3 = wb.addWorksheet('Campaign Creators');
    s3.addRow(['Campaign ID', 'Title', 'Created By', 'Role', 'Status', 'Departments', 'Created At (IST)']);
    for (const c of bundle.campaigns) {
      s3.addRow([c.campaignId, c.title, c.creatorName, c.creatorRole, c.status, c.departments.join(', '), c.createdAtIst]);
    }
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    return {
      buffer: buf,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileName: `aph_user_activity_report_${stamp}.xlsx`,
      summaryText: `Generated 3-sheet Excel user activity, screen-time & department campaign report.`,
    };
  }

  if (format === 'pdf') {
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 36, bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageW = doc.page.width - 72;
      const drawTable = (
        title: string,
        headers: Array<{ label: string; width: number }>,
        rows: string[][],
        startY: number
      ): number => {
        let cy = startY;
        if (cy > 690) {
          doc.addPage();
          cy = 40;
        }
        doc.fillColor('#074742').font('Helvetica-Bold').fontSize(11).text(title, 36, cy);
        cy += 18;

        const drawHeader = () => {
          doc.roundedRect(36, cy, pageW, 22, 3).fill('#074742');
          let hx = 42;
          doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8);
          for (const h of headers) {
            doc.text(h.label, hx, cy + 7, { width: h.width - 8 });
            hx += h.width;
          }
          cy += 22;
        };
        drawHeader();

        rows.forEach((row, rIdx) => {
          doc.font('Helvetica').fontSize(8);
          let maxH = 14;
          row.forEach((cell, cIdx) => {
            const h = doc.heightOfString(cell || '-', { width: headers[cIdx].width - 8 });
            if (h > maxH) maxH = h;
          });
          const rowH = maxH + 10;
          if (cy + rowH > 775) {
            doc.addPage();
            cy = 40;
            drawHeader();
          }
          doc
            .rect(36, cy, pageW, rowH)
            .fillAndStroke(rIdx % 2 === 1 ? '#F7FAF9' : '#FFFFFF', '#E2E8F0');
          let cx = 42;
          row.forEach((cell, cIdx) => {
            doc
              .fillColor(cIdx === 0 ? '#0F172A' : '#334155')
              .font(cIdx === 0 ? 'Helvetica-Bold' : 'Helvetica')
              .fontSize(8)
              .text(cell || '-', cx, cy + 5, { width: headers[cIdx].width - 8 });
            cx += headers[cIdx].width;
          });
          cy += rowH;
        });
        return cy + 14;
      };

      // Header Banner
      doc.roundedRect(36, 32, pageW, 50, 8).fill('#074742');
      doc
        .fillColor('#FFFFFF')
        .font('Helvetica-Bold')
        .fontSize(14)
        .text('APH Connect — User Activity & Screen Time Report', 48, 44);
      doc
        .fillColor('#CCFBF1')
        .font('Helvetica')
        .fontSize(8.5)
        .text(`Generated: ${bundle.generatedAtIst}`, 48, 63);

      let y = 94;

      // Top KPI Cards
      const topCreator = bundle.users.find((u) => u.campaignsCreated > 0);
      const topDept = bundle.departments[0];
      const totalScreenAll = bundle.users.reduce((s, u) => s + u.totalScreenSeconds, 0);
      const kpis = [
        { label: 'Active Logins', value: String(bundle.users.length), color: '#074742' },
        { label: 'Total Campaigns', value: String(bundle.campaigns.length), color: '#0D9488' },
        { label: 'Total Screen Time', value: formatDurationHuman(totalScreenAll), color: '#2563EB' },
        {
          label: 'Top Creator / Dept',
          value: topCreator ? `${topCreator.role} (${topCreator.campaignsCreated})` : topDept?.department || '-',
          color: '#6D28D9',
        },
      ];
      const boxW = (pageW - 18) / 4;
      kpis.forEach((k, idx) => {
        const bx = 36 + idx * (boxW + 6);
        doc.roundedRect(bx, y, boxW, 44, 5).fillAndStroke('#FFFFFF', '#D6E2DF');
        doc.fillColor('#64748B').font('Helvetica').fontSize(7.5).text(k.label, bx + 8, y + 7, { width: boxW - 16 });
        doc.fillColor(k.color).font('Helvetica-Bold').fontSize(10).text(k.value, bx + 8, y + 21, { width: boxW - 16 });
      });
      y += 56;

      // Visual Bar Chart of Screen Time by Screen
      const screenTotals = new Map<string, number>();
      for (const u of bundle.users) {
        for (const s of u.screens) {
          screenTotals.set(s.screen, (screenTotals.get(s.screen) || 0) + s.seconds);
        }
      }
      const screenBars = Array.from(screenTotals.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);
      if (screenBars.length > 0) {
        const chartH = 126;
        doc.roundedRect(36, y, pageW, chartH, 6).fillAndStroke('#F7FAF9', '#D6E2DF');
        doc.fillColor('#074742').font('Helvetica-Bold').fontSize(10).text('Time Spent by Screen (All Logins)', 48, y + 10);
        const cTop = y + 32;
        const cBot = y + chartH - 26;
        const maxSec = Math.max(1, ...screenBars.map((b) => b[1]));
        const slotW = (pageW - 24) / screenBars.length;
        const bw = Math.min(40, slotW * 0.55);
        doc.moveTo(48, cBot).lineTo(36 + pageW - 12, cBot).strokeColor('#CBD5E1').lineWidth(0.8).stroke();
        screenBars.forEach(([label, secs], idx) => {
          const bx = 48 + idx * slotW + (slotW - bw) / 2;
          const bh = Math.max(3, (secs / maxSec) * (cBot - cTop - 12));
          doc.roundedRect(bx, cBot - bh, bw, bh, 3).fill('#0D9488');
          doc.fillColor('#0F172A').font('Helvetica-Bold').fontSize(7.5).text(formatDurationHuman(secs), bx - 6, cBot - bh - 11, { width: bw + 12, align: 'center' });
          doc.fillColor('#475569').font('Helvetica').fontSize(7.2).text(label.slice(0, 15), bx - 10, cBot + 5, { width: bw + 20, align: 'center' });
        });
        y += chartH + 14;
      }

      // 1. User & Screen Time Table
      y = drawTable(
        '1. Login / User Campaign Creation & Screen Time',
        [
          { label: 'User', width: 105 },
          { label: 'Role', width: 52 },
          { label: 'Created', width: 45 },
          { label: 'Creation Time', width: 65 },
          { label: 'Total Time', width: 58 },
          { label: 'Screen Breakdown', width: pageW - 325 },
        ],
        bundle.users.map((u) => [
          u.name,
          u.role,
          String(u.campaignsCreated),
          formatDurationHuman(u.campaignCreationSeconds),
          formatDurationHuman(u.totalScreenSeconds),
          u.screens.length ? u.screens.map((s) => `${s.screen} (${formatDurationHuman(s.seconds)})`).join(', ') : 'No screen activity yet',
        ]),
        y
      );

      // 2. Department Table
      if (bundle.departments.length > 0) {
        y = drawTable(
          '2. Department-Wise Campaign Count',
          [
            { label: 'Department', width: pageW - 180 },
            { label: 'Campaigns', width: 80 },
            { label: 'Target Recipients', width: 100 },
          ],
          bundle.departments.slice(0, 15).map((d) => [d.department, String(d.campaignCount), String(d.totalRecipients)]),
          y
        );
      }

      // 3. Campaign Creator Attribution Table
      if (bundle.campaigns.length > 0) {
        drawTable(
          '3. Campaign Creator Attribution',
          [
            { label: 'Campaign', width: 165 },
            { label: 'Created By', width: 100 },
            { label: 'Role', width: 62 },
            { label: 'Status', width: 68 },
            { label: 'Created At (IST)', width: pageW - 395 },
          ],
          bundle.campaigns.slice(0, 20).map((c) => [c.title, c.creatorName, c.creatorRole, c.status, c.createdAtIst]),
          y
        );
      }

      // Page footers
      const range = doc.bufferedPageRange();
      for (let i = 0; i < range.count; i += 1) {
        doc.switchToPage(i);
        doc
          .fillColor('#94A3B8')
          .font('Helvetica')
          .fontSize(7.5)
          .text(`APH Connect · Page ${i + 1} of ${range.count}`, 36, doc.page.height - 26, {
            width: pageW,
            align: 'right',
          });
      }

      doc.end();
    });
    return {
      buffer,
      contentType: 'application/pdf',
      fileName: `aph_user_activity_report_${stamp}.pdf`,
      summaryText: `Generated PDF user activity & screen-time report.`,
    };
  }

  if (format === 'csv') {
    const lines = ['User,Role,Campaigns Created,Campaign Creation Time,Total Screen Time,Screens'];
    for (const u of bundle.users) {
      const screens = u.screens.map((s) => `${s.screen}:${formatDurationHuman(s.seconds)}`).join('; ');
      lines.push(`"${u.name}","${u.role}",${u.campaignsCreated},"${formatDurationHuman(u.campaignCreationSeconds)}","${formatDurationHuman(u.totalScreenSeconds)}","${screens}"`);
    }
    return {
      buffer: Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf-8'),
      contentType: 'text/csv; charset=utf-8',
      fileName: `aph_user_activity_report_${stamp}.csv`,
      summaryText: `Generated CSV user activity & screen-time report.`,
    };
  }

  return {
    buffer: Buffer.from(JSON.stringify(bundle, null, 2), 'utf-8'),
    contentType: 'application/json; charset=utf-8',
    fileName: `aph_user_activity_report_${stamp}.json`,
    summaryText: `Generated JSON user activity & screen-time report.`,
  };
}

