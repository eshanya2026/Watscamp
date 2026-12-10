import mongoose, { Schema, Document } from 'mongoose';

export type AuditCategory = 'auth' | 'screen' | 'campaign' | 'chatbot' | 'report' | 'system';

export interface IAuditLog extends Document {
  actorId: string;
  actorName: string;
  actorRole: string;
  category: AuditCategory;
  action: string;
  resourceType: string;
  resourceId: string;
  details: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  createdAt: Date;
}

const AuditLogSchema = new Schema<IAuditLog>(
  {
    actorId: { type: String, required: true, index: true },
    actorName: { type: String, required: true },
    actorRole: { type: String, required: true, index: true },
    category: {
      type: String,
      enum: ['auth', 'screen', 'campaign', 'chatbot', 'report', 'system'],
      default: 'system',
      index: true,
    },
    action: { type: String, required: true, index: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String, required: true },
    details: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed },
    ipAddress: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AuditLogSchema.index({ createdAt: -1 });
AuditLogSchema.index({ actorId: 1, createdAt: -1 });
AuditLogSchema.index({ category: 1, createdAt: -1 });

export const AuditLogModel = mongoose.model<IAuditLog>('AuditLog', AuditLogSchema);

