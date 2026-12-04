import mongoose, { Schema, Document } from 'mongoose';

export type DraftStep = 'chat' | 'preview' | 'recipients' | 'review';
export type TemplateMode = 'dynamic' | 'fixed';

export interface DraftVersionSnapshot {
  versionNumber: number;
  revision: number;
  prefix: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  source: 'ai_create' | 'ai_edit' | 'manual_edit' | 'restore';
  summary: string;
  createdAt: string;
}

export interface PendingSpellingFix {
  prefix?: string;
  title?: string;
  heading?: string;
  body?: string;
  footer?: string;
  summary: string;
}

export interface DraftChatMessage {
  id: string;
  role: 'assistant' | 'user';
  content: string;
  createdAt: string;
  versionCards?: DraftVersionSnapshot[];
  spellingFixOffer?: PendingSpellingFix & { applied?: boolean };
}

export interface ICampaignDraft extends Document {
  draftId: string;
  campaignId: string;
  status: 'active' | 'converted';
  step: DraftStep;
  canonicalRevision: number;
  prefix: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  draftVersions: DraftVersionSnapshot[];
  pendingSpellingFix?: PendingSpellingFix | null;
  templateMode: TemplateMode;
  fixedTemplateName?: string;
  lockedHeader?: string;
  lockedBodyPrefix?: string;
  lockedBodySuffix?: string;
  lockedFooter?: string;
  templateParams?: Record<string, string>;
  isMessageLocked: boolean;
  awaitingConfirmation: boolean;
  pendingClarification?: string;
  providerTemplateName?: string;
  providerTemplateStatus?: string;
  templateSubmittedAt?: Date;
  templateApprovedAt?: Date;
  templateRejectionReason?: string;
  chatMessages: DraftChatMessage[];
  selectedEmployeeIds: string[];
  sourceCampaignId?: string;
  sourceRunId?: string;
  sourceMessageVersionId?: string;
  createdBy: {
    userId: string;
    name: string;
    email: string;
  };
  updatedBy: {
    userId: string;
    name: string;
    email: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

const CampaignDraftSchema = new Schema<ICampaignDraft>(
  {
    draftId: { type: String, required: true, unique: true, index: true },
    campaignId: { type: String, required: true, index: true },
    status: { type: String, enum: ['active', 'converted'], default: 'active', index: true },
    step: { type: String, enum: ['chat', 'preview', 'recipients', 'review'], default: 'chat' },
    canonicalRevision: { type: Number, default: 1 },
    prefix: { type: String, default: '' },
    title: { type: String, default: 'Untitled campaign', trim: true },
    heading: { type: String, default: '' },
    body: { type: String, default: '' },
    footer: { type: String, default: '' },
    draftVersions: [
      {
        versionNumber: { type: Number, required: true },
        revision: { type: Number, required: true },
        prefix: { type: String, default: '' },
        title: { type: String, default: '' },
        heading: { type: String, default: '' },
        body: { type: String, default: '' },
        footer: { type: String, default: '' },
        source: { type: String, enum: ['ai_create', 'ai_edit', 'manual_edit', 'restore'], required: true },
        summary: { type: String, default: '' },
        createdAt: { type: String, required: true },
      },
    ],
    pendingSpellingFix: { type: Schema.Types.Mixed, default: null },
    templateMode: { type: String, enum: ['dynamic', 'fixed'], default: 'dynamic' },
    fixedTemplateName: { type: String },
    lockedHeader: { type: String },
    lockedBodyPrefix: { type: String },
    lockedBodySuffix: { type: String },
    lockedFooter: { type: String },
    templateParams: { type: Schema.Types.Mixed },
    isMessageLocked: { type: Boolean, default: false },
    awaitingConfirmation: { type: Boolean, default: false },
    pendingClarification: { type: String, default: '' },
    providerTemplateName: { type: String },
    providerTemplateStatus: { type: String },
    templateSubmittedAt: { type: Date },
    templateApprovedAt: { type: Date },
    templateRejectionReason: { type: String },
    chatMessages: [
      {
        id: { type: String, required: true },
        role: { type: String, enum: ['assistant', 'user'], required: true },
        content: { type: String, required: true },
        createdAt: { type: String, required: true },
        versionCards: { type: Schema.Types.Mixed },
        spellingFixOffer: { type: Schema.Types.Mixed },
      },
    ],
    selectedEmployeeIds: [{ type: String }],
    sourceCampaignId: { type: String },
    sourceRunId: { type: String },
    sourceMessageVersionId: { type: String },
    createdBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
    },
    updatedBy: {
      userId: { type: String, required: true },
      name: { type: String, required: true },
      email: { type: String, required: true },
    },
  },
  { timestamps: true }
);

export const CampaignDraftModel = mongoose.model<ICampaignDraft>('CampaignDraft', CampaignDraftSchema);

