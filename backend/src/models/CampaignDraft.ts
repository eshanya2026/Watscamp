import mongoose, { Schema, Document } from 'mongoose';

export type DraftStep = 'chat' | 'preview' | 'recipients' | 'review';
export type TemplateMode = 'dynamic' | 'fixed';

export interface DraftVersionSnapshot {
  editorName?: string;
  editorId?: string;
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

export interface VoiceChatMeta {
  inputMode?: 'voice' | 'text';
  spokenLanguage?: 'en' | 'ta';
  spokenText?: string;
  sttProvider?: string;
  ttsProvider?: 'sarvam' | 'verba' | 'gemini' | 'none';
  voiceProfile?: string;
  ttsWarning?: string;
}

export interface RecipientCandidateOption {
  employeeId: string;
  selectionNumber: number;
  positionInDept?: number;
  name: string;
  department: string;
  designation: string;
  maskedNumber: string;
  phoneLast4?: string;
}

export interface RecipientChatMessage {
  id: string;
  role: 'assistant' | 'user';
  content: string;
  createdAt: string;
  candidateOptions?: RecipientCandidateOption[];
  listMode?: 'disambiguate' | 'department_list';
  candidateAction?: 'select' | 'deselect';
  departmentName?: string;
  voiceMeta?: VoiceChatMeta;
}

export interface RecipientPendingState {
  disambiguation?: {
    action: 'select' | 'deselect';
    department?: string;
    nameQuery: string;
    candidates: Array<{
      employeeId: string;
      selectionNumber: number;
      name: string;
      department: string;
      designation: string;
      maskedNumber: string;
      normalizedPhone: string;
      whatsappNumber: string;
    }>;
  };
  departmentFocus?: {
    department: string;
    requestedLimit?: number;
  };
  awaitingProceedConfirm?: boolean;
  awaitingScheduleDateTime?: boolean;
}

export interface DraftMediaAttachment {
  kind: 'image' | 'video' | 'document';
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  source: 'upload' | 'url';
  summary?: string;
  isRelated?: boolean;
  relevanceNote?: string;
}

export interface PendingMediaReview extends DraftMediaAttachment {
  summary: string;
  isRelated: boolean;
  relevanceNote: string;
}

export interface PendingUrlWarning {
  urls: string[];
  reason: string;
  adjustedSuggestion?: {
    body: string;
    summary: string;
  };
}

export interface DraftChatMessage {
  id: string;
  role: 'assistant' | 'user';
  content: string;
  createdAt: string;
  versionCards?: DraftVersionSnapshot[];
  spellingFixOffer?: PendingSpellingFix & { applied?: boolean };
  uploadPrompt?: { acceptedHint: string; guidance?: string; dismissed?: boolean };
  mediaReviewOffer?: {
    fileName: string;
    kind: string;
    summary: string;
    isRelated: boolean;
    relevanceNote: string;
    resolved?: 'attached' | 'rejected';
  };
  urlWarningOffer?: {
    urls: string[];
    reason: string;
    resolved?: 'kept' | 'adjusted' | 'shortened';
  };
  mediaReminderOffer?: {
    resolved?: 'uploaded' | 'skipped';
  };
  voiceMeta?: VoiceChatMeta;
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
  tracksRecipientStep?: boolean;
  firstRecipientStepAt?: Date;
  draftVersions: DraftVersionSnapshot[];
  pendingSpellingFix?: PendingSpellingFix | null;
  mediaAttachment?: DraftMediaAttachment | null;
  pendingMediaReview?: PendingMediaReview | null;
  pendingUrlWarning?: PendingUrlWarning | null;
  pendingMediaReminder?: boolean;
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
  recipientChatMessages?: RecipientChatMessage[];
  recipientPendingState?: RecipientPendingState | null;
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
    tracksRecipientStep: Boolean,
    firstRecipientStepAt: Date,
    draftVersions: [
      {
        editorName: String,
        editorId: String,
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
    mediaAttachment: { type: Schema.Types.Mixed, default: null },
    pendingMediaReview: { type: Schema.Types.Mixed, default: null },
    pendingUrlWarning: { type: Schema.Types.Mixed, default: null },
    pendingMediaReminder: { type: Boolean, default: false },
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
        uploadPrompt: { type: Schema.Types.Mixed },
        mediaReviewOffer: { type: Schema.Types.Mixed },
        urlWarningOffer: { type: Schema.Types.Mixed },
        mediaReminderOffer: { type: Schema.Types.Mixed },
        voiceMeta: { type: Schema.Types.Mixed },
      },
    ],
    recipientChatMessages: [
      {
        id: { type: String, required: true },
        role: { type: String, enum: ['assistant', 'user'], required: true },
        content: { type: String, required: true },
        createdAt: { type: String, required: true },
        candidateOptions: { type: Schema.Types.Mixed },
        listMode: { type: String, enum: ['disambiguate', 'department_list'] },
        candidateAction: { type: String, enum: ['select', 'deselect'] },
        departmentName: { type: String },
        voiceMeta: { type: Schema.Types.Mixed },
      },
    ],
    recipientPendingState: { type: Schema.Types.Mixed, default: null },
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

CampaignDraftSchema.pre('save', function () {
  if (this.isNew) this.tracksRecipientStep = true;
  if (this.tracksRecipientStep && !this.firstRecipientStepAt && this.isModified('step') && this.step === 'recipients') {
    this.firstRecipientStepAt = new Date();
  }
});

export const CampaignDraftModel = mongoose.model<ICampaignDraft>('CampaignDraft', CampaignDraftSchema);

