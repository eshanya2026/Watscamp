export type UserRole = 'Super Admin' | 'HR' | 'MS' | 'MD';

export interface AuthUser {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
}

export interface RuntimeInfo {
  demoMode: boolean;
  watiMode: 'demo' | 'live';
  aiProvider: 'gemini' | 'groq';
  timezone: string;
}

export type DateRangePreset =
  | 'today'
  | 'yesterday'
  | 'this_week'
  | 'this_month'
  | 'this_year'
  | 'custom';

export interface ActivityBucket {
  key: string;
  label: string;
  fullDateLabel: string;
  sent: number;
  read: number;
  failed: number;
  replies: number;
}

export interface DepartmentCount {
  department: string;
  count: number;
}

export interface DepartmentBreakdownRow {
  department: string;
  campaigns: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  replies: number;
}

export interface RunFailureReasonSummary {
  reason: string;
  category: string;
  count: number;
}

export interface LiveMonitorRunRow {
  runId: string;
  campaignId: string;
  title: string;
  status: string;
  holdReason?: string;
  providerTemplateName: string;
  providerTemplateStatus: string;
  actionableError?: string;
  providerDiagnostics?: string;
  requestedSendAt?: string;
  requestedSendAtIst: string;
  actualStartedAtIst: string;
  completedAtIst: string;
  confirmedAtIst?: string;
  departments: string[];
  excludedCount: number;
  metrics: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
  failureReasons: RunFailureReasonSummary[];
}

export interface DashboardReportData {
  dateRange: {
    preset: string;
    timezone: string;
    fromDate: string;
    toDate: string;
    label: string;
  };
  granularity: 'day' | 'month';
  kpis: {
    totalCampaigns: number;
    messagesSent: number;
    messagesDelivered?: number;
    messagesRead: number;
    messagesFailed: number;
    repliesReceived: number;
  };
  activitySeries: ActivityBucket[];
  campaignsByDepartment: DepartmentCount[];
  departmentBreakdown: DepartmentBreakdownRow[];
  runs: ReportRunRow[];
  monitorRuns?: LiveMonitorRunRow[];
  filters?: {
    campaigns: Array<{ campaignId: string; title: string }>;
    departments: string[];
  };
}

export interface ReportRunRow {
  runId: string;
  campaignId: string;
  title: string;
  status: string;
  requestedSendAt: string;
  requestedSendAtIst: string;
  actualStartedAt?: string;
  actualStartedAtIst: string;
  departments: string[];
  totalDestinations: number;
  sent: number;
  delivered?: number;
  read: number;
  failed: number;
  replies: number;
  failureReasons?: RunFailureReasonSummary[];
  lifetimeMetrics?: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
}

export interface CampaignListItem {
  campaignId: string;
  title: string;
  status: string;
  mostRecentDate: string;
  mostRecentDateIst: string;
  recipientCount: number;
  hasActiveDraft: boolean;
  activeDraftId?: string;
  latestRunId?: string;
  runCount: number;
  canDelete: boolean;
}

export interface CampaignDetail {
  campaignId: string;
  title: string;
  createdBy: { name: string; email: string };
  messagePreview: {
    prefix?: string;
    heading: string;
    body: string;
    footer: string;
    compiledText: string;
    templateMode: 'dynamic' | 'fixed';
  };
  activeDraftId?: string;
  runs: Array<{
    runId: string;
    status: string;
    requestedSendAtIst: string;
    actualStartedAtIst: string;
    completedAtIst: string;
    confirmedBy: { name: string; email: string; role: string };
    departmentSnapshot: Array<{ department: string; recipientCount: number }>;
    audienceStats: {
      selectedCount: number;
      eligibleCount: number;
      excludedOptOutCount: number;
      excludedInactiveCount: number;
      excludedInvalidPhoneCount: number;
      duplicatePhoneCollapsedCount: number;
      uniqueDestinationCount: number;
    };
    metrics: {
      totalDestinations: number;
      sentCount: number;
      deliveredCount: number;
      readCount: number;
      failedCount: number;
      replyCount: number;
    };
    actionableError?: string;
    providerDiagnostics?: string;
  }>;
  actions: {
    canContinueDraft: boolean;
    canUseAgain: boolean;
    canDuplicateAndEdit: boolean;
    canViewReport: boolean;
  };
}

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
    resolved?: 'kept' | 'adjusted';
  };
  mediaReminderOffer?: {
    resolved?: 'uploaded' | 'skipped';
  };
  voiceMeta?: VoiceChatMeta;
}

export interface CampaignDraft {
  draftId: string;
  campaignId: string;
  status: 'active' | 'converted';
  step: 'chat' | 'preview' | 'recipients' | 'review';
  canonicalRevision: number;
  prefix?: string;
  title: string;
  heading: string;
  body: string;
  footer: string;
  draftVersions?: DraftVersionSnapshot[];
  pendingSpellingFix?: PendingSpellingFix | null;
  mediaAttachment?: DraftMediaAttachment | null;
  pendingMediaReview?: PendingMediaReview | null;
  pendingUrlWarning?: PendingUrlWarning | null;
  pendingMediaReminder?: boolean;
  templateMode: 'dynamic' | 'fixed';
  fixedTemplateName?: string;
  lockedHeader?: string;
  lockedBodyPrefix?: string;
  lockedBodySuffix?: string;
  lockedFooter?: string;
  isMessageLocked: boolean;
  awaitingConfirmation: boolean;
  providerTemplateName?: string;
  providerTemplateStatus?: string;
  templateSubmittedAt?: string;
  templateApprovedAt?: string;
  templateRejectionReason?: string;
  chatMessages: DraftChatMessage[];
  recipientChatMessages?: RecipientChatMessage[];
  selectedEmployeeIds: string[];
  sourceCampaignId?: string;
  sourceRunId?: string;
  sourceMessageVersionId?: string;
}

export interface EmployeeRecord {
  employeeId: string;
  selectionNumber: number;
  name: string;
  department: string;
  designation: string;
  staffType: string;
  whatsappNumber: string;
  maskedNumber: string;
  active: boolean;
  consentStatus: 'Opted-In' | 'Opted-Out' | 'Pending Verification' | 'Unknown';
  isValidNumber: boolean;
  eligible: boolean;
  eligibilityLabel: string;
}

