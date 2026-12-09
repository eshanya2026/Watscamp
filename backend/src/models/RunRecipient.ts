import mongoose, { Schema, Document } from 'mongoose';

export type RecipientDispatchStatus =
  | 'pending'
  | 'dispatching'
  | 'reconciling'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

export interface IRunRecipient extends Document {
  recipientRecordId: string;
  runId: string;
  campaignId: string;
  employeeId: string;
  selectionNumber: number;
  employeeName: string;
  departmentSnapshot: string;
  designationSnapshot: string;
  normalizedPhone: string;
  maskedPhone: string;
  localMessageId: string;
  providerMessageId?: string;
  status: RecipientDispatchStatus;
  sentAt?: Date;
  deliveredAt?: Date;
  readAt?: Date;
  failedAt?: Date;
  repliedAt?: Date;
  retryCount: number;
  nextAttemptAt?: Date;
  leaseUntil?: Date;
  lastErrorCode?: string;
  lastError?: string;
  failureCategory?: string;
  lastDeliveryPollAt?: Date;
  /** Manual "Send again" from Reports: how many times, when, and by whom. */
  resendCount?: number;
  lastResentAt?: Date;
  lastResentBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const RunRecipientSchema = new Schema<IRunRecipient>(
  {
    recipientRecordId: { type: String, required: true, unique: true, index: true },
    runId: { type: String, required: true, index: true },
    campaignId: { type: String, required: true, index: true },
    employeeId: { type: String, required: true },
    selectionNumber: { type: Number, required: true },
    employeeName: { type: String, required: true },
    departmentSnapshot: { type: String, required: true, index: true },
    designationSnapshot: { type: String, required: true },
    normalizedPhone: { type: String, required: true },
    maskedPhone: { type: String, required: true },
    localMessageId: { type: String, required: true, unique: true },
    providerMessageId: { type: String, sparse: true, index: true },
    status: {
      type: String,
      enum: ['pending', 'dispatching', 'reconciling', 'sent', 'delivered', 'read', 'failed'],
      default: 'pending',
      index: true,
    },
    sentAt: { type: Date, index: true },
    deliveredAt: { type: Date, index: true },
    readAt: { type: Date, index: true },
    failedAt: { type: Date, index: true },
    repliedAt: { type: Date, index: true },
    retryCount: { type: Number, default: 0 },
    nextAttemptAt: { type: Date },
    leaseUntil: { type: Date },
    lastErrorCode: { type: String },
    lastError: { type: String },
    failureCategory: { type: String },
    lastDeliveryPollAt: { type: Date },
    resendCount: { type: Number, default: 0 },
    lastResentAt: { type: Date },
    lastResentBy: { type: String },
  },
  { timestamps: true }
);

RunRecipientSchema.index({ runId: 1, employeeId: 1 }, { unique: true });
RunRecipientSchema.index({ runId: 1, normalizedPhone: 1 }, { unique: true });
RunRecipientSchema.index({ runId: 1, status: 1, nextAttemptAt: 1 });

export const RunRecipientModel = mongoose.model<IRunRecipient>('RunRecipient', RunRecipientSchema);

