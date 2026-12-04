import { EmployeeModel, IEmployee } from '../models/Employee.js';
import { CAMPAIGN_RULES, evaluateEmployeeEligibility, normalizePhoneNumber } from '../config/rules.js';
import { AudienceExclusionDetail, DepartmentSnapshotEntry } from '../models/CampaignRun.js';

export interface EmployeeFilterParams {
  search?: string;
  departments?: string[];
  designations?: string[];
}

export function buildEmployeeFilterQuery(filters: EmployeeFilterParams): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  const andConditions: Record<string, unknown>[] = [];

  if (filters.departments && filters.departments.length > 0) {
    andConditions.push({ department: { $in: filters.departments } });
  }
  if (filters.designations && filters.designations.length > 0) {
    andConditions.push({ designation: { $in: filters.designations } });
  }
  if (filters.search && filters.search.trim()) {
    const q = filters.search.trim();
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digitsOnly = q.replace(/[^0-9]/g, '');
    const searchOr: Record<string, unknown>[] = [
      { name: { $regex: escaped, $options: 'i' } },
      { employeeId: { $regex: escaped, $options: 'i' } },
      { whatsappNumber: { $regex: escaped, $options: 'i' } },
    ];
    if (digitsOnly.length >= 3) {
      searchOr.push({ normalizedPhone: { $regex: digitsOnly } });
    }
    andConditions.push({ $or: searchOr });
  }

  if (andConditions.length === 1) {
    return andConditions[0];
  }
  if (andConditions.length > 1) {
    query.$and = andConditions;
  }
  return query;
}

export interface ResolvedAudienceResult {
  uniqueRecipients: Array<{
    employeeId: string;
    selectionNumber: number;
    name: string;
    department: string;
    designation: string;
    normalizedPhone: string;
    maskedPhone: string;
  }>;
  departmentSnapshot: DepartmentSnapshotEntry[];
  audienceStats: {
    selectedCount: number;
    eligibleCount: number;
    excludedOptOutCount: number;
    excludedInactiveCount: number;
    excludedInvalidPhoneCount: number;
    duplicatePhoneCollapsedCount: number;
    uniqueDestinationCount: number;
  };
  exclusionsSummary: AudienceExclusionDetail[];
}

export async function resolveAndValidateAudience(selectedEmployeeIds: string[]): Promise<ResolvedAudienceResult> {
  const uniqueIds = Array.from(new Set(selectedEmployeeIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return {
      uniqueRecipients: [],
      departmentSnapshot: [],
      audienceStats: {
        selectedCount: 0,
        eligibleCount: 0,
        excludedOptOutCount: 0,
        excludedInactiveCount: 0,
        excludedInvalidPhoneCount: 0,
        duplicatePhoneCollapsedCount: 0,
        uniqueDestinationCount: 0,
      },
      exclusionsSummary: [],
    };
  }

  const employees = await EmployeeModel.find({ employeeId: { $in: uniqueIds } })
    .sort({ selectionNumber: 1 })
    .lean<IEmployee[]>();

  let excludedOptOutCount = 0;
  let excludedInactiveCount = 0;
  let excludedInvalidPhoneCount = 0;
  let duplicatePhoneCollapsedCount = 0;
  let eligibleCount = 0;

  const exclusionsSummary: AudienceExclusionDetail[] = [];
  const seenPhones = new Set<string>();
  const uniqueRecipients: ResolvedAudienceResult['uniqueRecipients'] = [];
  const deptCounts = new Map<string, number>();

  for (const emp of employees) {
    const elig = evaluateEmployeeEligibility(emp);
    if (!elig.eligible) {
      if (elig.reason === 'inactive') excludedInactiveCount += 1;
      else if (elig.reason === 'opted_out') excludedOptOutCount += 1;
      else excludedInvalidPhoneCount += 1;

      exclusionsSummary.push({
        employeeId: emp.employeeId,
        selectionNumber: emp.selectionNumber,
        name: emp.name,
        department: emp.department,
        reason: elig.reason as AudienceExclusionDetail['reason'],
      });
      continue;
    }

    eligibleCount += 1;
    const norm = normalizePhoneNumber(emp.normalizedPhone || emp.whatsappNumber);
    if (CAMPAIGN_RULES.recipientEligibility.deduplicateByNormalizedPhone && seenPhones.has(norm.e164)) {
      duplicatePhoneCollapsedCount += 1;
      exclusionsSummary.push({
        employeeId: emp.employeeId,
        selectionNumber: emp.selectionNumber,
        name: emp.name,
        department: emp.department,
        reason: 'duplicate_phone',
      });
      continue;
    }

    seenPhones.add(norm.e164);
    uniqueRecipients.push({
      employeeId: emp.employeeId,
      selectionNumber: emp.selectionNumber,
      name: emp.name,
      department: emp.department,
      designation: emp.designation,
      normalizedPhone: norm.e164,
      maskedPhone: norm.masked,
    });

    deptCounts.set(emp.department, (deptCounts.get(emp.department) || 0) + 1);
  }

  const departmentSnapshot: DepartmentSnapshotEntry[] = Array.from(deptCounts.entries())
    .map(([department, recipientCount]) => ({ department, recipientCount }))
    .sort((a, b) => b.recipientCount - a.recipientCount || a.department.localeCompare(b.department));

  return {
    uniqueRecipients,
    departmentSnapshot,
    audienceStats: {
      selectedCount: employees.length,
      eligibleCount,
      excludedOptOutCount,
      excludedInactiveCount,
      excludedInvalidPhoneCount,
      duplicatePhoneCollapsedCount,
      uniqueDestinationCount: uniqueRecipients.length,
    },
    exclusionsSummary: exclusionsSummary.slice(0, 100),
  };
}
