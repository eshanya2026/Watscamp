import mongoose, { Schema, Document } from 'mongoose';

export type CampaignRunStatus =
  | 'Draft'
  | 'Scheduled'
  | 'Queued'
  | 'Sending'
  | 'Completed'
  | 'Partially failed'
  | 'Needs attention'
  | 'Cancelled';

export interface DepartmentSnapshotEntry {
  department: string;
  recipientCount: number;
}

export interface AudienceExclusionDetail {
  employeeId: string;
  selectionNumber: number;
  name: string;
  department: string;
  reason: 'opted_out' | 'inactive' | 'invalid_number' | 'duplicate_phone';
}

export interface ICampaignRun extends Document {
  runId: string;
  campaignId: string;
  messageVersionId: string;
  title: string;
  status: CampaignRunStatus;
  requestedSendAt: Date;
  actualStartedAt?: Date;
  completedAt?: Date;
  senderDepartment?: string;
  confirmedBy: {
    userId: string;
    name: string;
    email: string;
    role: string;
  };
  confirmedAt: Date;
  confirmationIdempotencyKey?: string;
  providerTemplateName: string;
  providerTemplateStatus: string;
  holdReason?: string;
  actionableError?: string;
  providerDiagnostics?: string;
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
  metrics: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
  isDemo: boolean;
  demoSimulateApprovalDelayMs?: number;
  createdAt: Date;
  updatedAt: Date;
}

const CampaignRunSchema = new Schema<ICampaignRun>(
  {
    runId: { type: String, required: true, unique: true, index: true },
    campaignId: { type: String, required: true, index: true },
    messageVersionId: { type: String, required: true, index: true },
    title: { type: String, required: true },
    status: {
      type: String,
      enum: ['Draft', 'Scheduled', 'Queued', 'Sending', 'Completed', 'Partially failed', 'Needs attention', 'Cancelled'],
      default: 'Queued',
      index: true,
    },
    requestedSendAt: { type: Date, required: true, index: true },
    actualStartedAt: { type: Date, index: true },
    completedAt: { type: Date },
    senderDepartment: String,
    confirmedBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
      role: { type: String, required: true },
    },
    confirmedAt: { type: Date, required: true },
    confirmationIdempotencyKey: { type: String, unique: true, sparse: true },
    providerTemplateName: { type: String, required: true, index: true },
    providerTemplateStatus: { type: String, default: 'PENDING' },
    holdReason: { type: String },
    actionableError: { type: String },
    providerDiagnostics: { type: String },
    departmentSnapshot: [
      {
        department: { type: String, required: true },
        recipientCount: { type: Number, required: true },
      },
    ],
    audienceStats: {
      selectedCount: { type: Number, default: 0 },
      eligibleCount: { type: Number, default: 0 },
      excludedOptOutCount: { type: Number, default: 0 },
      excludedInactiveCount: { type: Number, default: 0 },
      excludedInvalidPhoneCount: { type: Number, default: 0 },
      duplicatePhoneCollapsedCount: { type: Number, default: 0 },
      uniqueDestinationCount: { type: Number, default: 0 },
    },
    exclusionsSummary: [
      {
        employeeId: { type: String },
        selectionNumber: { type: Number },
        name: { type: String },
        department: { type: String },
        reason: { type: String },
      },
    ],
    metrics: {
      totalDestinations: { type: Number, default: 0 },
      sentCount: { type: Number, default: 0 },
      deliveredCount: { type: Number, default: 0 },
      readCount: { type: Number, default: 0 },
      failedCount: { type: Number, default: 0 },
      replyCount: { type: Number, default: 0 },
    },
    isDemo: { type: Boolean, default: true },
    demoSimulateApprovalDelayMs: { type: Number },
  },
  { timestamps: true }
);

CampaignRunSchema.index({ status: 1, requestedSendAt: 1 });
CampaignRunSchema.index({ actualStartedAt: 1, 'departmentSnapshot.department': 1 });

export const CampaignRunModel = mongoose.model<ICampaignRun>('CampaignRun', CampaignRunSchema);

