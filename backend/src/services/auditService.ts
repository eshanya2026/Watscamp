import { AuditCategory, AuditLogModel } from '../models/AuditLog.js';

export interface RecordAuditParams {
  user?: { userId: string; name: string; role: string } | null;
  category: AuditCategory;
  action: string;
  resourceType: string;
  resourceId: string;
  details: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
}

export function recordAuditLog(params: RecordAuditParams): void {
  if (!params.user) return;
  AuditLogModel.create({
    actorId: params.user.userId,
    actorName: params.user.name,
    actorRole: params.user.role,
    category: params.category,
    action: params.action,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    details: params.details.slice(0, 1200),
    metadata: params.metadata,
    ipAddress: params.ipAddress,
  }).catch(() => {});
}

