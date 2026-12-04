import mongoose, { Schema, Document } from 'mongoose';

export type ProviderTemplateStatus =
  | 'APPROVED'
  | 'PENDING'
  | 'PENDING_INTERNAL'
  | 'DRAFT'
  | 'REJECTED'
  | 'PAUSED'
  | 'DISABLED'
  | 'DELETED';

export interface IProviderTemplate extends Document {
  templateName: string;
  watiTemplateId?: string;
  status: ProviderTemplateStatus;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  headerText?: string;
  body: string;
  footer?: string;
  customParams: Array<{ paramName: string; paramValue: string }>;
  isFixedTemplate: boolean;
  contentHash?: string;
  rejectionReason?: string;
  mode: 'demo' | 'live';
  submittedAt?: Date;
  reviewedAt?: Date;
  autoApproveAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ProviderTemplateSchema = new Schema<IProviderTemplate>(
  {
    templateName: { type: String, required: true, unique: true, index: true },
    watiTemplateId: { type: String, sparse: true },
    status: {
      type: String,
      enum: ['APPROVED', 'PENDING', 'PENDING_INTERNAL', 'DRAFT', 'REJECTED', 'PAUSED', 'DISABLED', 'DELETED'],
      default: 'PENDING',
      index: true,
    },
    category: { type: String, enum: ['UTILITY', 'MARKETING', 'AUTHENTICATION'], default: 'UTILITY' },
    language: { type: String, default: 'en' },
    headerText: { type: String },
    body: { type: String, required: true },
    footer: { type: String },
    customParams: [
      {
        paramName: { type: String, required: true },
        paramValue: { type: String, default: '' },
      },
    ],
    isFixedTemplate: { type: Boolean, default: false },
    contentHash: { type: String, index: true },
    rejectionReason: { type: String },
    mode: { type: String, enum: ['demo', 'live'], default: 'demo' },
    submittedAt: { type: Date },
    reviewedAt: { type: Date },
    autoApproveAt: { type: Date },
  },
  { timestamps: true }
);

export const ProviderTemplateModel = mongoose.model<IProviderTemplate>('ProviderTemplate', ProviderTemplateSchema);

