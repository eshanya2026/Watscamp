import mongoose, { Schema, Document } from 'mongoose';

export interface IInboundReply extends Document {
  replyId: string;
  providerMessageId: string;
  runId?: string;
  campaignId?: string;
  runRecipientId?: string;
  employeeId?: string;
  employeeName?: string;
  departmentSnapshot?: string;
  attributionStatus: 'attributed' | 'unattributed';
  attributionReason: string;
  replyContextId?: string;
  senderPhoneMasked: string;
  senderName?: string;
  replyText: string;
  repliedAt: Date;
  createdAt: Date;
}

const InboundReplySchema = new Schema<IInboundReply>(
  {
    replyId: { type: String, required: true, unique: true },
    providerMessageId: { type: String, required: true, unique: true, index: true },
    runId: { type: String, index: true },
    campaignId: { type: String, index: true },
    runRecipientId: { type: String, index: true },
    employeeId: { type: String, index: true },
    employeeName: { type: String },
    departmentSnapshot: { type: String, index: true },
    attributionStatus: { type: String, enum: ['attributed', 'unattributed'], required: true, index: true },
    attributionReason: { type: String, required: true },
    replyContextId: { type: String, index: true },
    senderPhoneMasked: { type: String, required: true },
    senderName: { type: String },
    replyText: { type: String, required: true },
    repliedAt: { type: Date, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

InboundReplySchema.index({ attributionStatus: 1, repliedAt: 1 });

export const InboundReplyModel = mongoose.model<IInboundReply>('InboundReply', InboundReplySchema);

