import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  MessageSquare,
  Mic,
  Paperclip,
  Pencil,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Upload,
  UserRound,
  Volume2,
  X,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { CampaignDraft, DraftVersionSnapshot, EmployeeRecord } from '../types';
import { MessageEditor, MessageParts, PhoneFrame, PreviewStage, resolveMessage } from '../components/PhonePreview';
import { MessageText } from '../components/MessageText';
import { MultiSelectDropdown } from '../components/MultiSelectDropdown';
import { validateSelectionSyntax } from '../utils/selectionParser';

/**
 * Runs a state update inside a View Transition so the phone (view-transition-name: phone-preview)
 * glides between workspace layouts. Falls back to an immediate update when unsupported or when the
 * user prefers reduced motion.
 */
function withViewTransition(update: () => void) {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (!doc.startViewTransition || reduce) {
    update();
    return;
  }
  doc.startViewTransition(() => flushSync(update));
}

interface PreviewSelectionResult {
  valid: boolean;
  requestedCount?: number;
  matchedCount?: number;
  alreadySelectedCount?: number;
  unmatchedOrExcludedCount?: number;
  newlyMatchedIds?: string[];
  error?: string;
}

interface AudienceValidation {
  outsideFilterCount: number;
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
  exclusionsSummary: Array<{
    employeeId: string;
    selectionNumber: number;
    name: string;
    department: string;
    reason: string;
  }>;
}

interface ConfirmedRunView {
  runId: string;
  campaignId: string;
  title: string;
  status: string;
  holdReason?: string;
  providerTemplateName?: string;
  providerTemplateStatus?: string;
  requestedSendAt: string;
  actualStartedAt?: string;
  actionableError?: string;
  metrics: {
    totalDestinations: number;
    sentCount: number;
    deliveredCount: number;
    readCount: number;
    failedCount: number;
    replyCount: number;
  };
}

function detectDraftConversationLanguage(draft: CampaignDraft | null): 'en' | 'ta' {
  if (!draft) return 'en';
  const combined = [...(draft.recipientChatMessages || []), ...(draft.chatMessages || [])].reverse();
  for (const msg of combined) {
    if (msg.voiceMeta?.spokenLanguage === 'ta' || msg.voiceMeta?.spokenLanguage === 'en') {
      return msg.voiceMeta.spokenLanguage;
    }
    if (/[\u0B80-\u0BFF]/.test(msg.content)) {
      return 'ta';
    }
    if (/\b(?:pannu|pannunga|kaattu|kaattunga|sollu|sollunga|naalaiku|venum|vendam|illa|iruku|podu|maathu)\b/i.test(msg.content)) {
      return 'ta';
    }
  }
  return 'en';
}

type RecipientUiEffect =
  | { type: 'none' }
  | { type: 'filter_department'; department: string }
  | { type: 'clear_filters' }
  | { type: 'proceed_to_live_monitor'; delayMs: number }
  | {
      type: 'proceed_to_schedule_review';
      scheduledDate: string;
      scheduledTime: string;
      delayMs: number;
    };

function formatRecordingSeconds(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma === -1) {
        reject(new Error('Failed to encode audio recording.'));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error('Failed to read recorded audio.'));
    reader.readAsDataURL(blob);
  });
}

const idleChatPrompts = [
  'Still there? 👋 Tell me what you’d like to announce, and I’ll help you create a campaign.',
  'Stuck on what to write? 🥺 Just share the topic and who it’s for. A few words are enough.',
];

export function CampaignWorkspacePage() {
  const { draftId } = useParams<{ draftId?: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();
  const userInitials = (user?.name || 'Admin')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('') || 'AD';

  const [draft, setDraft] = useState<CampaignDraft | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(true);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [errorBanner, setErrorBanner] = useState('');

  // Chat composer & AI generation state
  const [composerText, setComposerText] = useState('');
  const [idlePromptCount, setIdlePromptCount] = useState(0);
  const [failedMessage, setFailedMessage] = useState('');
  const [aiPending, setAiPending] = useState(false);
  const [mobileTab, setMobileTab] = useState<'chat' | 'preview'>('chat');
  const [editing, setEditing] = useState(false);
  const latestRevisionRef = useRef<number>(1);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Voice chat & TTS playback state
  const [recordingState, setRecordingState] = useState<'idle' | 'recording' | 'processing'>('idle');
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [voiceStatusNote, setVoiceStatusNote] = useState('');
  const [playingMsgId, setPlayingMsgId] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<number | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const discardRecordingRef = useRef(false);
  const advanceStepTimerRef = useRef<number | null>(null);
  const voiceTargetRef = useRef<'template' | 'recipient'>('template');
  const recipientActionTimerRef = useRef<number | null>(null);

  // Recipient AI Assistant state
  const [recipientAiOpen, setRecipientAiOpen] = useState(false);
  const [recipientPopupDismissed, setRecipientPopupDismissed] = useState(false);
  const [recipientChatInput, setRecipientChatInput] = useState('');
  const [recipientAiPending, setRecipientAiPending] = useState(false);
  const recipientChatEndRef = useRef<HTMLDivElement>(null);
  const recipientTextareaRef = useRef<HTMLTextAreaElement>(null);

  // Recipient Picker state
  const [search, setSearch] = useState('');
  const [departments, setDepartments] = useState<string[]>([]);
  const [designations, setDesignations] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const [employees, setEmployees] = useState<EmployeeRecord[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [deptOptions, setDeptOptions] = useState<string[]>([]);
  const [desigOptions, setDesigOptions] = useState<string[]>([]);
  const [loadingEmployees, setLoadingEmployees] = useState(false);

  // Advanced selection input state
  const [rangeInput, setRangeInput] = useState('');
  const [rangePreview, setRangePreview] = useState<PreviewSelectionResult | null>(null);
  const [rangeError, setRangeError] = useState('');
  const [applyingRange, setApplyingRange] = useState(false);

  // Audience validation & Review state
  const [audienceValidation, setAudienceValidation] = useState<AudienceValidation | null>(null);
  const [sendMode, setSendMode] = useState<'now' | 'schedule'>('now');
  const [schedDate, setSchedDate] = useState('');
  const [schedTime, setSchedTime] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  const [confirmedRun, setConfirmedRun] = useState<ConfirmedRunView | null>(null);
  const [advancingToRecipients, setAdvancingToRecipients] = useState(false);
  const [approvalAlertOpen, setApprovalAlertOpen] = useState(false);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadSelectedFile, setUploadSelectedFile] = useState<File | null>(null);
  const [uploadUrlInput, setUploadUrlInput] = useState('');
  const [uploadError, setUploadError] = useState('');
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const idempotencyKeyRef = useRef<string>(
    `idem_${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`}`
  );
  const prevTmplStatusRef = useRef<string | undefined>(undefined);
  const notifiedTemplateRef = useRef<string | undefined>(undefined);

  // Initialize or restore draft
  useEffect(() => {
    let active = true;
    async function loadOrCreate() {
      setLoadingDraft(true);
      setErrorBanner('');
      try {
        if (!draftId) {
          const created = await apiFetch<{ draft: CampaignDraft }>('/drafts', {
            method: 'POST',
            body: JSON.stringify({ mode: 'new' }),
          });
          if (active) {
            navigate(`/campaigns/draft/${created.draft.draftId}`, { replace: true });
          }
          return;
        }
        const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draftId}`);
        if (active) {
          setDraft(res.draft);
          latestRevisionRef.current = res.draft.canonicalRevision;
        }
      } catch (err) {
        if (active) {
          setErrorBanner(err instanceof Error ? err.message : 'Unable to load campaign draft.');
        }
      } finally {
        if (active) setLoadingDraft(false);
      }
    }
    void loadOrCreate();
    return () => {
      active = false;
    };
  }, [draftId, navigate]);

  // Default schedule date/time (tomorrow 10:00 IST)
  useEffect(() => {
    if (!schedDate) {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const ist = new Date(tomorrow.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
      const yyyy = ist.getFullYear();
      const mm = String(ist.getMonth() + 1).padStart(2, '0');
      const dd = String(ist.getDate()).padStart(2, '0');
      setSchedDate(`${yyyy}-${mm}-${dd}`);
      setSchedTime('10:00');
    }
  }, [schedDate]);

  // Cleanup mic stream, active voice playback, and pending step-advance timer on unmount
  useEffect(() => {
    return () => {
      if (advanceStepTimerRef.current) window.clearTimeout(advanceStepTimerRef.current);
      if (recipientActionTimerRef.current) window.clearTimeout(recipientActionTimerRef.current);
      if (recordingTimerRef.current) window.clearInterval(recordingTimerRef.current);
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        discardRecordingRef.current = true;
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
      activeAudioRef.current?.pause();
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  // Auto-scroll chat
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [draft?.chatMessages.length, aiPending, idlePromptCount]);

  useEffect(() => {
    recipientChatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [draft?.recipientChatMessages?.length, recipientAiPending, recipientAiOpen]);

  const isChatStep = draft?.step === 'chat' || draft?.step === 'preview';
  const hasComposerInput = Boolean(composerText.trim());
  useEffect(() => {
    setIdlePromptCount(0);
    if (!isChatStep || aiPending || editing || hasComposerInput || recordingState !== 'idle') return;

    let timeouts: number[] = [];
    const clearTimers = () => timeouts.forEach((timeout) => window.clearTimeout(timeout));
    const chatIsVisible = () => !document.hidden && Boolean(textareaRef.current?.offsetParent);
    const startTimers = () => {
      clearTimers();
      if (!chatIsVisible()) return;
      timeouts = [90_000, 180_000].map((delay, index) => window.setTimeout(() => {
        if (chatIsVisible()) setIdlePromptCount(index + 1);
      }, delay));
    };

    startTimers();
    document.addEventListener('visibilitychange', startTimers);
    return () => {
      clearTimers();
      document.removeEventListener('visibilitychange', startTimers);
    };
  }, [draft?.draftId, draft?.chatMessages.length, isChatStep, mobileTab, aiPending, editing, hasComposerInput]);

  // Auto-resize composer textarea
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      // Empty: keep a single line so a long placeholder never wraps into a clipped second line.
      if (!composerText) return;
      textareaRef.current.style.height = `${Math.min(160, textareaRef.current.scrollHeight)}px`;
    }
  }, [composerText]);

  const selectedIdsKey = showSelectedOnly ? (draft?.selectedEmployeeIds || []).join(',') : '';

  // Reset pagination on filter changes
  useEffect(() => {
    setPage(1);
  }, [search, departments, designations, showSelectedOnly]);

  // Turn off selected-only view automatically when selection becomes empty
  useEffect(() => {
    if (showSelectedOnly && draft && draft.selectedEmployeeIds.length === 0) {
      setShowSelectedOnly(false);
    }
  }, [showSelectedOnly, draft?.selectedEmployeeIds.length]);

  // Load directory rows when in recipients step
  useEffect(() => {
    if (!draft || draft.step !== 'recipients') return;
    let active = true;
    async function loadEmps() {
      setLoadingEmployees(true);
      try {
        let res: {
          items: EmployeeRecord[];
          pagination: { totalMatching: number; totalPages: number };
          facets: { departments: string[]; designations: string[] };
        };

        if (showSelectedOnly) {
          res = await apiFetch('/employees/by-ids', {
            method: 'POST',
            body: JSON.stringify({
              employeeIds: draft?.selectedEmployeeIds || [],
              page,
              pageSize: 50,
              search: search.trim(),
              departments,
              designations,
            }),
          });
        } else {
          const qs = new URLSearchParams();
          qs.set('page', String(page));
          qs.set('pageSize', '50');
          if (search.trim()) qs.set('search', search.trim());
          if (departments.length > 0) qs.set('departments', departments.join(','));
          if (designations.length > 0) qs.set('designations', designations.join(','));

          res = await apiFetch<{
            items: EmployeeRecord[];
            pagination: { totalMatching: number; totalPages: number };
            facets: { departments: string[]; designations: string[] };
          }>(`/employees?${qs.toString()}`);
        }

        if (!active) return;
        setEmployees(res.items);
        setTotalMatching(res.pagination.totalMatching);
        setTotalPages(res.pagination.totalPages);
        setDeptOptions(res.facets.departments);
        setDesigOptions(res.facets.designations);
      } catch (err) {
        if (active) {
          setErrorBanner(err instanceof Error ? err.message : 'Unable to load employees.');
        }
      } finally {
        if (active) setLoadingEmployees(false);
      }
    }
    void loadEmps();
    return () => {
      active = false;
    };
  }, [draft?.step, page, search, departments, designations, showSelectedOnly, selectedIdsKey]);

  // Validate audience & outside-filter count whenever selectedEmployeeIds or filters change
  useEffect(() => {
    if (!draft || (draft.step !== 'recipients' && draft.step !== 'review')) return;
    let active = true;
    async function validate() {
      try {
        const res = await apiFetch<{ success: boolean } & AudienceValidation>(
          '/employees/validate-audience',
          {
            method: 'POST',
            body: JSON.stringify({
              selectedEmployeeIds: draft!.selectedEmployeeIds,
              currentFilter: { search, departments, designations },
            }),
          }
        );
        if (active) setAudienceValidation(res);
      } catch {
        // ignore transient validation error
      }
    }
    void validate();
    return () => {
      active = false;
    };
  }, [draft?.selectedEmployeeIds, draft?.step, search, departments, designations]);

  // Live preview of advanced selection input before committing Apply
  useEffect(() => {
    if (!draft || draft.step !== 'recipients') return;
    const trimmed = rangeInput.trim();
    if (!trimmed) {
      setRangePreview(null);
      setRangeError('');
      return;
    }

    const localCheck = validateSelectionSyntax(trimmed);
    if (!localCheck.valid) {
      setRangePreview(null);
      setRangeError(localCheck.error || 'Invalid selection input.');
      return;
    }

    let active = true;
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<PreviewSelectionResult>('/employees/preview-selection', {
          method: 'POST',
          body: JSON.stringify({
            expression: trimmed,
            search,
            departments,
            designations,
            selectedEmployeeIds: draft.selectedEmployeeIds,
          }),
        });
        if (!active) return;
        setRangePreview(res);
        setRangeError('');
      } catch (err) {
        if (!active) return;
        setRangePreview(null);
        setRangeError(err instanceof Error ? err.message : 'Invalid selection input.');
      }
    }, 150);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [rangeInput, search, departments, designations, draft?.selectedEmployeeIds, draft?.step]);

  // Poll confirmed run in background so Queued -> Sending -> Delivered/Read updates live while open
  useEffect(() => {
    if (!confirmedRun) return;
    const stillActive =
      ['Queued', 'Scheduled', 'Sending'].includes(confirmedRun.status) ||
      (confirmedRun.status !== 'Cancelled' &&
        confirmedRun.metrics.readCount + confirmedRun.metrics.failedCount < confirmedRun.metrics.totalDestinations);
    if (!stillActive) return;
    const timer = setInterval(async () => {
      try {
        const res = await apiFetch<{ run: ConfirmedRunView }>(`/reports/runs/${confirmedRun.runId}`);
        setConfirmedRun(res.run);
      } catch {
        // ignore
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [
    confirmedRun?.runId,
    confirmedRun?.status,
    confirmedRun?.metrics?.readCount,
    confirmedRun?.metrics?.failedCount,
    confirmedRun?.metrics?.totalDestinations,
  ]);

  // Poll Meta WhatsApp template approval status while selecting recipients or reviewing send
  const currentTmplStatus = (draft?.providerTemplateStatus || '').toUpperCase();
  const isTmplApproved = currentTmplStatus === 'APPROVED';
  const isTmplRejected = ['REJECTED', 'DISABLED', 'PAUSED', 'DELETED'].includes(currentTmplStatus);
  const isTmplPending =
    Boolean(
      draft &&
        draft.providerTemplateName &&
        (draft.step === 'recipients' || draft.step === 'review') &&
        draft.body.trim()
    ) &&
    !isTmplApproved &&
    !isTmplRejected;

  useEffect(() => {
    if (!draft) return;
    if (draft.step !== 'recipients' && draft.step !== 'review') {
      prevTmplStatusRef.current = undefined;
      setApprovalAlertOpen(false);
      return;
    }

    const key = `${draft.providerTemplateName || ''}:${draft.canonicalRevision}`;
    if (isTmplApproved && notifiedTemplateRef.current !== key) {
      notifiedTemplateRef.current = key;
      setApprovalAlertOpen(true);
    }
    prevTmplStatusRef.current = currentTmplStatus;
  }, [draft?.step, draft?.providerTemplateName, draft?.canonicalRevision, currentTmplStatus, isTmplApproved]);

  useEffect(() => {
    if (!draft || !isTmplPending) return;
    let active = true;

    async function checkStatus() {
      try {
        const res = await apiFetch<{
          status?: string;
          draft: CampaignDraft;
        }>(`/drafts/${draft!.draftId}/template-status`);
        if (!active || !res.draft) return;
        setDraft((prev) => {
          if (!prev) return res.draft;
          if (
            prev.providerTemplateStatus === res.draft.providerTemplateStatus &&
            prev.providerTemplateName === res.draft.providerTemplateName &&
            prev.templateApprovedAt === res.draft.templateApprovedAt
          ) {
            return prev;
          }
          return {
            ...prev,
            providerTemplateName: res.draft.providerTemplateName,
            providerTemplateStatus: res.draft.providerTemplateStatus,
            templateSubmittedAt: res.draft.templateSubmittedAt,
            templateApprovedAt: res.draft.templateApprovedAt,
            templateRejectionReason: res.draft.templateRejectionReason,
          };
        });
      } catch {
        // Retry cleanly on next interval
      }
    }

    void checkStatus();
    const timer = setInterval(() => {
      void checkStatus();
    }, 850);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [draft?.draftId, isTmplPending]);

  async function patchDraft(updates: Partial<CampaignDraft> & { expectedRevision?: number; fromManualEditor?: boolean }) {
    if (!draft) return;
    setSaveState('saving');
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}`, {
        method: 'PATCH',
        body: JSON.stringify(updates),
      });
      if (updates.step && updates.step !== draft.step) {
        withViewTransition(() => setDraft(res.draft));
      } else {
        setDraft(res.draft);
      }
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');
    } catch (err) {
      setSaveState('idle');
      setErrorBanner(err instanceof Error ? err.message : 'Failed to autosave draft.');
    }
  }

  async function handleSelectVersionCard(versionNumber: number) {
    if (!draft || restoringVersion !== null) return;
    setRestoringVersion(versionNumber);
    setErrorBanner('');
    setSaveState('saving');
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(
        `/drafts/${draft.draftId}/versions/${versionNumber}/restore`,
        { method: 'POST', body: '{}' }
      );
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setEditing(false);
      setSaveState('saved');
    } catch (err) {
      setSaveState('idle');
      setErrorBanner(err instanceof Error ? err.message : 'Unable to restore selected template version.');
    } finally {
      setRestoringVersion(null);
    }
  }

  function applyChatTurnDraft(nextDraft: CampaignDraft, action: string, prevStep: CampaignDraft['step']) {
    if (advanceStepTimerRef.current) {
      window.clearTimeout(advanceStepTimerRef.current);
      advanceStepTimerRef.current = null;
    }

    if (action === 'advance_to_recipients' && prevStep !== 'recipients') {
      // Keep the assistant reply visible & audible for 2 seconds before switching to recipient selection
      setDraft({ ...nextDraft, step: prevStep === 'chat' ? 'preview' : prevStep });
      advanceStepTimerRef.current = window.setTimeout(() => {
        advanceStepTimerRef.current = null;
        withViewTransition(() => {
          setDraft((curr) => (curr ? { ...curr, step: 'recipients' } : nextDraft));
        });
      }, 2000);
      return;
    }

    if (action === 'request_upload') {
      setUploadError('');
      setUploadSelectedFile(null);
      setUploadUrlInput('');
      setUploadModalOpen(true);
    }

    if (nextDraft.step !== prevStep) {
      withViewTransition(() => setDraft(nextDraft));
    } else {
      setDraft(nextDraft);
    }
  }

  async function handleSendChat(overrideMessage?: string) {
    if (!draft || aiPending) return;
    const text = (overrideMessage ?? composerText).trim();
    if (!text) return;

    setAiPending(true);
    setErrorBanner('');
    setFailedMessage('');
    if (!overrideMessage) {
      setComposerText('');
    }

    const requestRevision = latestRevisionRef.current;

    // Optimistically show user message in chat list
    const optimisticUserMsg = {
      id: `opt_${Date.now()}`,
      role: 'user' as const,
      content: text,
      createdAt: new Date().toISOString(),
    };
    setDraft((prev) =>
      prev ? { ...prev, chatMessages: [...prev.chatMessages, optimisticUserMsg] } : prev
    );

    try {
      const res = await apiFetch<{
        action: 'draft' | 'question' | 'advance_to_recipients' | 'show_versions' | 'restore_version' | 'request_upload';
        draft: CampaignDraft;
      }>(`/drafts/${draft.draftId}/chat`, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          clientRevision: requestRevision,
        }),
      });

      // Protect newer manual revision from stale AI response
      if (latestRevisionRef.current > requestRevision && res.action !== 'show_versions' && res.action !== 'restore_version') {
        return;
      }

      applyChatTurnDraft(res.draft, res.action, draft.step);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');
    } catch (err) {
      // Revert optimistic message and restore input for Retry
      setDraft((prev) =>
        prev
          ? {
            ...prev,
            chatMessages: prev.chatMessages.filter((m) => m.id !== optimisticUserMsg.id),
          }
          : prev
      );
      setComposerText(text);
      setFailedMessage(text);
      setErrorBanner(err instanceof Error ? err.message : 'Draft generation failed.');
    } finally {
      setAiPending(false);
    }
  }

  function openUploadModal() {
    setUploadError('');
    setUploadSelectedFile(null);
    setUploadUrlInput('');
    setUploadModalOpen(true);
  }

  async function handleUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!draft || uploadBusy) return;
    if (!uploadSelectedFile && !uploadUrlInput.trim()) {
      setUploadError('Please choose a file from your computer or paste an online file URL.');
      return;
    }

    setUploadBusy(true);
    setUploadError('');
    try {
      let body: Record<string, unknown>;
      if (uploadSelectedFile) {
        if (uploadSelectedFile.size > 18 * 1024 * 1024) {
          setUploadError('File size must be 18 MB or less.');
          setUploadBusy(false);
          return;
        }
        const fileBase64 = await blobToBase64(uploadSelectedFile);
        body = {
          fileName: uploadSelectedFile.name,
          mimeType: uploadSelectedFile.type || 'application/octet-stream',
          fileBase64,
        };
      } else {
        body = { url: uploadUrlInput.trim() };
      }

      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}/upload-media`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');
      setUploadModalOpen(false);
      setUploadSelectedFile(null);
      setUploadUrlInput('');
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Unable to upload and analyze file.');
    } finally {
      setUploadBusy(false);
    }
  }

  async function handleCancelUploadModal() {
    setUploadModalOpen(false);
    setUploadError('');
    if (!draft) return;
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}/cancel-upload`, {
        method: 'POST',
      });
      setDraft(res.draft);
    } catch {
      // Non-fatal if cancel message fails to persist
    }
  }

  async function handleResolveMediaReview(decision: 'attach' | 'reject') {
    if (!draft || aiPending) return;
    setAiPending(true);
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}/resolve-media-review`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      if (decision === 'reject') {
        openUploadModal();
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to update file review.');
    } finally {
      setAiPending(false);
    }
  }

  async function handleResolveUrlWarning(decision: 'keep' | 'adjust' | 'shorten') {
    if (!draft || aiPending) return;
    setAiPending(true);
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}/resolve-url-warning`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to update URL preference.');
    } finally {
      setAiPending(false);
    }
  }

  async function handleResolveMediaReminder(decision: 'upload' | 'skip') {
    if (!draft || aiPending) return;
    setAiPending(true);
    try {
      const res = await apiFetch<{ action: string; draft: CampaignDraft }>(
        `/drafts/${draft.draftId}/resolve-media-reminder`,
        {
          method: 'POST',
          body: JSON.stringify({ decision }),
        }
      );
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      if (decision === 'upload' || res.action === 'request_upload') {
        openUploadModal();
      }
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to continue.');
    } finally {
      setAiPending(false);
    }
  }

  async function handleRemoveMediaAttachment() {
    if (!draft) return;
    try {
      const res = await apiFetch<{ draft: CampaignDraft }>(`/drafts/${draft.draftId}/media`, {
        method: 'DELETE',
      });
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to remove attached file.');
    }
  }

  function stopVoicePlayback() {
    if (activeAudioRef.current) {
      activeAudioRef.current.pause();
      activeAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setPlayingMsgId(null);
  }

  function speakBrowserFallback(text: string, lang: 'en' | 'ta', messageId: string): boolean {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return false;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang === 'ta' ? 'ta-IN' : 'en-IN';
      const voices = window.speechSynthesis.getVoices();
      const matched =
        lang === 'ta'
          ? voices.find(
              (v) =>
                v.lang.toLowerCase().startsWith('ta') &&
                /female|pallavi|kalpana|shruti|lekha|valluvar.*f|woman/i.test(v.name)
            ) || voices.find((v) => v.lang.toLowerCase().startsWith('ta'))
          : voices.find(
              (v) =>
                (v.lang.toLowerCase() === 'en-in' || v.lang.toLowerCase().startsWith('en')) &&
                /female|heera|raveena|neerja|priya|veena|samantha|aria|jenny/i.test(v.name)
            ) || voices.find((v) => v.lang.toLowerCase() === 'en-in' || v.lang.toLowerCase().startsWith('en'));
      if (lang === 'ta') {
        utterance.pitch = 1.05;
      }
      if (matched) utterance.voice = matched;
      utterance.onend = () => setPlayingMsgId((curr) => (curr === messageId ? null : curr));
      utterance.onerror = () => setPlayingMsgId((curr) => (curr === messageId ? null : curr));
      setPlayingMsgId(messageId);
      window.speechSynthesis.speak(utterance);
      return true;
    } catch {
      return false;
    }
  }

  function playBase64Audio(
    audioBase64: string,
    mimeType: string,
    messageId: string,
    fallbackText?: string,
    fallbackLang: 'en' | 'ta' = 'en'
  ) {
    stopVoicePlayback();
    try {
      const audio = new Audio(`data:${mimeType};base64,${audioBase64}`);
      activeAudioRef.current = audio;
      setPlayingMsgId(messageId);
      audio.onended = () => setPlayingMsgId((curr) => (curr === messageId ? null : curr));
      audio.onerror = () => {
        setPlayingMsgId((curr) => (curr === messageId ? null : curr));
        if (fallbackText) speakBrowserFallback(fallbackText, fallbackLang, messageId);
      };
      void audio.play().catch(() => {
        setPlayingMsgId((curr) => (curr === messageId ? null : curr));
        if (fallbackText) speakBrowserFallback(fallbackText, fallbackLang, messageId);
      });
    } catch {
      setPlayingMsgId(null);
    }
  }

  async function handleSendVoiceBlob(blob: Blob, recordedMime: string) {
    if (!draft) return;
    setRecordingState('processing');
    setAiPending(true);
    setErrorBanner('');
    setVoiceStatusNote('');
    const requestRevision = latestRevisionRef.current;

    const optimisticUserMsg = {
      id: `opt_voice_${Date.now()}`,
      role: 'user' as const,
      content: 'Transcribing your voice message…',
      createdAt: new Date().toISOString(),
      voiceMeta: { inputMode: 'voice' as const },
    };
    setDraft((prev) =>
      prev ? { ...prev, chatMessages: [...prev.chatMessages, optimisticUserMsg] } : prev
    );

    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await apiFetch<{
        action: 'draft' | 'question' | 'advance_to_recipients' | 'show_versions' | 'restore_version';
        draft: CampaignDraft;
        voice: {
          transcript: string;
          spokenLanguage: 'en' | 'ta';
          spokenText: string;
          sttProvider: string;
          ttsProvider: 'sarvam' | 'verba' | 'gemini' | 'none';
          ttsWarning?: string;
          audioBase64: string | null;
          mimeType: string | null;
        };
      }>(`/drafts/${draft.draftId}/voice`, {
        method: 'POST',
        body: JSON.stringify({
          audioBase64,
          mimeType: recordedMime || 'audio/webm',
          languageMode: 'auto',
          ttsProvider: 'auto',
          voiceReplyEnabled: true,
          clientRevision: requestRevision,
        }),
      });

      if (latestRevisionRef.current > requestRevision && res.action !== 'show_versions' && res.action !== 'restore_version') {
        return;
      }

      applyChatTurnDraft(res.draft, res.action, draft.step);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');

      const latestAssistant = [...res.draft.chatMessages].reverse().find((m) => m.role === 'assistant');
      const replyId = latestAssistant?.id || `voice_reply_${Date.now()}`;

      if (res.voice.audioBase64 && res.voice.mimeType) {
        playBase64Audio(
          res.voice.audioBase64,
          res.voice.mimeType,
          replyId,
          res.voice.spokenText,
          res.voice.spokenLanguage
        );
      } else if (res.voice.spokenText) {
        const browserSpoke = speakBrowserFallback(res.voice.spokenText, res.voice.spokenLanguage, replyId);
        setVoiceStatusNote(
          res.voice.ttsWarning
            ? `${browserSpoke ? 'Using browser speech fallback — ' : ''}${res.voice.ttsWarning}`
            : browserSpoke
              ? 'Using browser speech fallback.'
              : 'Audio synthesis unavailable.'
        );
      }
    } catch (err) {
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              chatMessages: prev.chatMessages.filter((m) => m.id !== optimisticUserMsg.id),
            }
          : prev
      );
      setErrorBanner(err instanceof Error ? err.message : 'Unable to process voice message.');
    } finally {
      setAiPending(false);
      setRecordingState('idle');
    }
  }

  async function handleStartVoiceRecording(target: 'template' | 'recipient' = 'template') {
    if (!draft || aiPending || recipientAiPending || recordingState !== 'idle') return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        setErrorBanner(
          `Voice mic requires HTTPS or localhost. To enable it on ${window.location.origin} in Chrome, open chrome://flags/#unsafely-treat-insecure-origin-as-secure, add ${window.location.origin}, and relaunch.`
        );
      } else {
        setErrorBanner('Microphone recording is not supported in this browser.');
      }
      return;
    }

    voiceTargetRef.current = target;
    stopVoicePlayback();
    setErrorBanner('');
    setVoiceStatusNote('');

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
      const chosenMime = preferredTypes.find((type) => MediaRecorder.isTypeSupported(type)) || '';
      const recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);

      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      discardRecordingRef.current = false;
      setRecordingSeconds(0);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        if (recordingTimerRef.current) {
          window.clearInterval(recordingTimerRef.current);
          recordingTimerRef.current = null;
        }
        mediaStreamRef.current?.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;

        if (discardRecordingRef.current) {
          audioChunksRef.current = [];
          setRecordingState('idle');
          return;
        }

        const outMime = recorder.mimeType || chosenMime || 'audio/webm';
        const audioBlob = new Blob(audioChunksRef.current, { type: outMime });
        audioChunksRef.current = [];
        if (audioBlob.size < 250) {
          setRecordingState('idle');
          setErrorBanner('Recording was too short. Hold or speak for at least 1 second.');
          return;
        }
        void (voiceTargetRef.current === 'recipient'
          ? handleSendRecipientVoiceBlob(audioBlob, outMime)
          : handleSendVoiceBlob(audioBlob, outMime));
      };

      recorder.start(250);
      setRecordingState('recording');
      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((prev) => {
          const next = prev + 1;
          if (next >= 90) {
            handleStopAndSendRecording();
          }
          return next;
        });
      }, 1000);
    } catch (err) {
      setRecordingState('idle');
      setErrorBanner(
        err instanceof Error && /permission|denied|notallowed/i.test(err.message)
          ? 'Microphone access was blocked. Allow microphone permission and try again.'
          : 'Unable to access your microphone.'
      );
    }
  }

  function handleStopAndSendRecording() {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      discardRecordingRef.current = false;
      mediaRecorderRef.current.stop();
    }
  }

  function handleCancelVoiceRecording() {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      discardRecordingRef.current = true;
      mediaRecorderRef.current.stop();
    } else {
      setRecordingState('idle');
    }
  }

  async function handleReplayMessageAudio(msgId: string, text: string, language?: 'en' | 'ta') {
    if (playingMsgId === msgId) {
      stopVoicePlayback();
      return;
    }
    stopVoicePlayback();
    const targetLang = language || (/[\u0B80-\u0BFF]/.test(text) ? 'ta' : 'en');
    setVoiceStatusNote('');

    try {
      const res = await apiFetch<{
        audioBase64: string | null;
        mimeType: string | null;
        providerUsed: 'sarvam' | 'verba' | 'gemini' | 'none';
        voiceProfile?: string;
        spokenText: string;
        spokenLanguage?: 'en' | 'ta';
        ttsWarning?: string;
      }>('/voice/tts', {
        method: 'POST',
        body: JSON.stringify({
          text,
          language: targetLang,
          ttsProvider: 'auto',
        }),
      });

      const spokenLang = res.spokenLanguage || targetLang;
      if (res.audioBase64 && res.mimeType) {
        playBase64Audio(res.audioBase64, res.mimeType, msgId, text, spokenLang);
      } else {
        const spoke = speakBrowserFallback(text, spokenLang, msgId);
        setVoiceStatusNote(
          res.ttsWarning
            ? `${spoke ? 'Browser voice fallback — ' : ''}${res.ttsWarning}`
            : spoke
              ? 'Browser voice fallback.'
              : 'Speech synthesis unavailable.'
        );
      }
    } catch (err) {
      const spoke = speakBrowserFallback(text, targetLang, msgId);
      if (!spoke) {
        setErrorBanner(err instanceof Error ? err.message : 'Unable to play voice reply.');
      }
    }
  }

  function applyRecipientUiEffect(nextDraft: CampaignDraft, effect?: RecipientUiEffect) {
    if (!effect || effect.type === 'none') return;
    if (recipientActionTimerRef.current) {
      window.clearTimeout(recipientActionTimerRef.current);
      recipientActionTimerRef.current = null;
    }
    if (effect.type === 'filter_department') {
      setSearch('');
      setDesignations([]);
      setDepartments([effect.department]);
      return;
    }
    if (effect.type === 'clear_filters') {
      setSearch('');
      setDesignations([]);
      setDepartments([]);
      return;
    }
    if (effect.type === 'proceed_to_live_monitor') {
      recipientActionTimerRef.current = window.setTimeout(async () => {
        recipientActionTimerRef.current = null;
        try {
          setConfirming(true);
          await apiFetch<{ run: ConfirmedRunView }>('/runs', {
            method: 'POST',
            body: JSON.stringify({
              draftId: nextDraft.draftId,
              sendMode: 'now',
              confirmationIdempotencyKey: idempotencyKeyRef.current,
            }),
          });
          navigate('/live');
        } catch (err) {
          setErrorBanner(err instanceof Error ? err.message : 'Unable to launch campaign.');
        } finally {
          setConfirming(false);
        }
      }, effect.delayMs || 2000);
      return;
    }
    if (effect.type === 'proceed_to_schedule_review') {
      setSendMode('schedule');
      setSchedDate(effect.scheduledDate);
      setSchedTime(effect.scheduledTime);
      recipientActionTimerRef.current = window.setTimeout(() => {
        recipientActionTimerRef.current = null;
        void patchDraft({ step: 'review' });
      }, effect.delayMs || 1500);
    }
  }

  async function handleSendRecipientChat(overrideMessage?: string) {
    if (!draft || recipientAiPending) return;
    const text = (overrideMessage ?? recipientChatInput).trim();
    if (!text) return;

    setRecipientAiPending(true);
    setErrorBanner('');
    if (!overrideMessage) {
      setRecipientChatInput('');
    }

    const optimisticUserMsg = {
      id: `opt_r_${Date.now()}`,
      role: 'user' as const,
      content: text,
      createdAt: new Date().toISOString(),
    };
    setDraft((prev) =>
      prev
        ? { ...prev, recipientChatMessages: [...(prev.recipientChatMessages || []), optimisticUserMsg] }
        : prev
    );

    try {
      const res = await apiFetch<{
        draft: CampaignDraft;
        uiEffect: RecipientUiEffect;
      }>(`/drafts/${draft.draftId}/recipient-chat`, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          selectedEmployeeIds: draft.selectedEmployeeIds,
          preferredLanguage: detectDraftConversationLanguage(draft),
        }),
      });
      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');
      applyRecipientUiEffect(res.draft, res.uiEffect);
    } catch (err) {
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              recipientChatMessages: (prev.recipientChatMessages || []).filter((m) => m.id !== optimisticUserMsg.id),
            }
          : prev
      );
      if (!overrideMessage) setRecipientChatInput(text);
      setErrorBanner(err instanceof Error ? err.message : 'Recipient assistant request failed.');
    } finally {
      setRecipientAiPending(false);
    }
  }

  async function handleSendRecipientVoiceBlob(blob: Blob, recordedMime: string) {
    if (!draft) return;
    setRecordingState('processing');
    setRecipientAiPending(true);
    setErrorBanner('');
    setVoiceStatusNote('');

    const optimisticUserMsg = {
      id: `opt_rv_${Date.now()}`,
      role: 'user' as const,
      content: 'Transcribing your voice message…',
      createdAt: new Date().toISOString(),
      voiceMeta: { inputMode: 'voice' as const },
    };
    setDraft((prev) =>
      prev
        ? { ...prev, recipientChatMessages: [...(prev.recipientChatMessages || []), optimisticUserMsg] }
        : prev
    );

    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await apiFetch<{
        draft: CampaignDraft;
        uiEffect: RecipientUiEffect;
        voice: {
          transcript: string;
          spokenLanguage: 'en' | 'ta';
          spokenText: string;
          ttsProvider: 'sarvam' | 'verba' | 'gemini' | 'none';
          ttsWarning?: string;
          audioBase64: string | null;
          mimeType: string | null;
        };
      }>(`/drafts/${draft.draftId}/recipient-voice`, {
        method: 'POST',
        body: JSON.stringify({
          audioBase64,
          mimeType: recordedMime || 'audio/webm',
          languageMode: 'auto',
          ttsProvider: 'auto',
          voiceReplyEnabled: true,
          selectedEmployeeIds: draft.selectedEmployeeIds,
        }),
      });

      setDraft(res.draft);
      latestRevisionRef.current = res.draft.canonicalRevision;
      setSaveState('saved');

      const latestAssistant = [...(res.draft.recipientChatMessages || [])].reverse().find((m) => m.role === 'assistant');
      const replyId = latestAssistant?.id || `r_voice_reply_${Date.now()}`;

      if (res.voice.audioBase64 && res.voice.mimeType) {
        playBase64Audio(
          res.voice.audioBase64,
          res.voice.mimeType,
          replyId,
          res.voice.spokenText,
          res.voice.spokenLanguage
        );
      } else if (res.voice.spokenText) {
        const browserSpoke = speakBrowserFallback(res.voice.spokenText, res.voice.spokenLanguage, replyId);
        setVoiceStatusNote(
          res.voice.ttsWarning
            ? `${browserSpoke ? 'Using browser speech fallback — ' : ''}${res.voice.ttsWarning}`
            : browserSpoke
              ? 'Using browser speech fallback.'
              : 'Audio synthesis unavailable.'
        );
      }

      applyRecipientUiEffect(res.draft, res.uiEffect);
    } catch (err) {
      setDraft((prev) =>
        prev
          ? {
              ...prev,
              recipientChatMessages: (prev.recipientChatMessages || []).filter((m) => m.id !== optimisticUserMsg.id),
            }
          : prev
      );
      setErrorBanner(err instanceof Error ? err.message : 'Unable to process voice selection command.');
    } finally {
      setRecipientAiPending(false);
      setRecordingState('idle');
    }
  }

  function toggleCandidateEmployeeId(employeeId: string) {
    if (!draft) return;
    const exists = draft.selectedEmployeeIds.includes(employeeId);
    const next = exists
      ? draft.selectedEmployeeIds.filter((id) => id !== employeeId)
      : [...draft.selectedEmployeeIds, employeeId];
    updateSelectedIds(next);
  }

  async function handleSaveManualPreviewEdit(next: {
    prefix: string;
    heading: string;
    body: string;
    footer: string;
  }) {
    if (!draft) return;
    // Immediately advance local revision ref so any older in-flight AI response cannot overwrite this manual edit
    const expectedRevision = latestRevisionRef.current;
    latestRevisionRef.current = expectedRevision + 1;
    setEditing(false);
    await patchDraft({
      prefix: next.prefix,
      heading: next.heading,
      body: next.body,
      footer: next.footer,
      fromManualEditor: true,
      expectedRevision,
    });
  }

  function updateSelectedIds(nextIds: string[]) {
    if (!draft) return;
    const deduped = Array.from(new Set(nextIds));
    setDraft({ ...draft, selectedEmployeeIds: deduped });
    void patchDraft({ selectedEmployeeIds: deduped });
  }

  function toggleRowSelection(emp: EmployeeRecord) {
    if (!draft || !emp.eligible) return;
    const exists = draft.selectedEmployeeIds.includes(emp.employeeId);
    const next = exists
      ? draft.selectedEmployeeIds.filter((id) => id !== emp.employeeId)
      : [...draft.selectedEmployeeIds, emp.employeeId];
    updateSelectedIds(next);
  }

  function handleSelectThisPage() {
    if (!draft) return;
    const pageEligibleIds = employees.filter((e) => e.eligible).map((e) => e.employeeId);
    updateSelectedIds([...draft.selectedEmployeeIds, ...pageEligibleIds]);
  }

  async function handleSelectAllMatching() {
    if (!draft) return;
    try {
      const res = await apiFetch<{ employeeIds: string[] }>('/employees/select-all-matching', {
        method: 'POST',
        body: JSON.stringify({ search, departments, designations }),
      });
      updateSelectedIds([...draft.selectedEmployeeIds, ...res.employeeIds]);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Unable to select matching employees.');
    }
  }

  function handleClearSelection() {
    updateSelectedIds([]);
  }

  async function handleApplyRange() {
    if (!draft || !rangeInput.trim() || applyingRange) return;
    setApplyingRange(true);
    setRangeError('');
    try {
      const res = await apiFetch<PreviewSelectionResult>('/employees/preview-selection', {
        method: 'POST',
        body: JSON.stringify({
          expression: rangeInput.trim(),
          search,
          departments,
          designations,
          selectedEmployeeIds: draft.selectedEmployeeIds,
        }),
      });
      if (!res.valid) {
        setRangeError(res.error || 'Invalid selection expression.');
        return;
      }
      const nextIds = [...draft.selectedEmployeeIds, ...(res.newlyMatchedIds || [])];
      updateSelectedIds(nextIds);
      setRangeInput('');
      setRangePreview(null);
    } catch (err) {
      setRangeError(err instanceof Error ? err.message : 'Invalid selection input.');
    } finally {
      setApplyingRange(false);
    }
  }

  const eligibleSelectedCount = audienceValidation?.audienceStats.eligibleCount ?? draft?.selectedEmployeeIds.length ?? 0;

  async function handleConfirmRun() {
    if (!draft || confirming) return;
    setConfirmError('');

    let scheduledLocalDateTime: string | undefined;
    if (sendMode === 'schedule') {
      if (!schedDate || !schedTime) {
        setConfirmError('Choose both date and time for scheduling.');
        return;
      }
      scheduledLocalDateTime = `${schedDate}T${schedTime}`;
      const chosen = new Date(`${schedDate}T${schedTime}:00+05:30`);
      if (Number.isNaN(chosen.getTime()) || chosen.getTime() <= Date.now()) {
        setConfirmError('Scheduled send time must be in the future (Asia/Kolkata).');
        return;
      }
    }

    setConfirming(true);
    try {
      const res = await apiFetch<{ run: ConfirmedRunView }>('/runs', {
        method: 'POST',
        body: JSON.stringify({
          draftId: draft.draftId,
          sendMode,
          scheduledLocalDateTime,
          confirmationIdempotencyKey: idempotencyKeyRef.current,
        }),
      });
      setConfirmedRun(res.run);
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : 'Unable to confirm campaign run.');
    } finally {
      setConfirming(false);
    }
  }

  if (loadingDraft) {
    return <div className="py-16 text-center text-[15px] text-[#56645C]">Loading campaign workspace…</div>;
  }

  if (!draft) {
    return (
      <div className="ops-card p-6 space-y-3 max-w-[640px]">
        <div className="section-title text-[#A73535]">Unable to open campaign</div>
        <p className="text-[15px] text-[#56645C]">{errorBanner || 'Draft was not found.'}</p>
        <button type="button" onClick={() => navigate('/campaigns')} className="btn-secondary h-11 px-5 text-[14px]">
          Back to Campaigns
        </button>
      </div>
    );
  }

  // Confirmed Run Summary Screen
  if (confirmedRun) {
    const needsRevision = confirmedRun.status === 'Needs attention';
    const waitingMetaApproval =
      ['Queued', 'Scheduled'].includes(confirmedRun.status) &&
      (confirmedRun.holdReason === 'awaiting_template_approval' ||
        confirmedRun.providerTemplateStatus !== 'APPROVED');
    const isQueuedOrSending = ['Queued', 'Scheduled', 'Sending'].includes(confirmedRun.status);

    return (
      <div className="max-w-[780px] mx-auto">
        <div className="ops-card p-6 md:p-8 space-y-5 anim-rise">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="page-title">{confirmedRun.title}</h1>
              <p className="text-[15px] text-[#56645C] mt-1">
                Status:{' '}
                <strong
                  className={
                    needsRevision ? 'text-[#A73535]' : confirmedRun.status === 'Completed' ? 'text-[#176344]' : 'text-[#18251F]'
                  }
                >
                  {waitingMetaApproval ? `${confirmedRun.status} · Awaiting Meta approval` : confirmedRun.status}
                </strong>
              </p>
            </div>
            {confirmedRun.providerTemplateName && (
              <span className="text-[12px] font-mono px-2.5 py-1 rounded-lg bg-[#EEF4F2] border border-[#CDDDD9] text-[#074742]">
                {confirmedRun.providerTemplateName}
              </span>
            )}
          </div>

          {isQueuedOrSending && (
            <div
              role="status"
              className="rounded-xl border border-[#CDDDD9] bg-[#E2F0ED]/55 px-4 py-3 text-[13.5px] text-[#0F2321] flex items-start gap-2.5"
            >
              <Clock className="w-4 h-4 text-[#074742] shrink-0 mt-0.5 animate-pulse" aria-hidden="true" />
              <div>
                {waitingMetaApproval
                  ? 'Your campaign is queued on the server and waiting for official Meta template approval. Once approved, messages will be dispatched automatically to all selected recipients — even if you close Chrome.'
                  : 'Your campaign is running on the server in the background. You can safely close Chrome or monitor live delivery progress in Reports.'}
              </div>
            </div>
          )}

          {needsRevision && (
            <div className="border border-[#EBC7C7] bg-[#FBEFEF] rounded-[12px] p-4 space-y-3">
              <p className="text-[14px] font-medium text-[#A73535]">
                {confirmedRun.actionableError || 'This message needs revision before it can be sent.'}
              </p>
              <button
                type="button"
                onClick={async () => {
                  const dup = await apiFetch<{ draft: CampaignDraft }>('/drafts', {
                    method: 'POST',
                    body: JSON.stringify({
                      mode: 'duplicate',
                      sourceCampaignId: confirmedRun.campaignId,
                      sourceRunId: confirmedRun.runId,
                    }),
                  });
                  setConfirmedRun(null);
                  navigate(`/campaigns/draft/${dup.draft.draftId}`);
                }}
                className="btn-primary h-10 px-5 text-[14px]"
              >
                Edit message
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            {[
              { label: 'Destinations', value: confirmedRun.metrics.totalDestinations, tone: 'text-[#0F2321]' },
              { label: 'Sent', value: confirmedRun.metrics.sentCount, tone: 'text-[#074742]' },
              { label: 'Delivered', value: confirmedRun.metrics.deliveredCount, tone: 'text-[#0D6B63]' },
              { label: 'Read', value: confirmedRun.metrics.readCount, tone: 'text-[#2563EB]' },
              { label: 'Failed', value: confirmedRun.metrics.failedCount, tone: 'text-[#B43838]' },
            ].map((m) => (
              <div key={m.label} className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-4">
                <div className="text-[13px] text-[#526663]">{m.label}</div>
                <div className={`text-[24px] leading-[30px] font-semibold tabular-nums mt-1 ${m.tone}`}>{m.value}</div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-3 pt-1">
            <button type="button" onClick={() => navigate('/campaigns')} className="btn-primary h-11 px-6 text-[15px]">
              Back to Campaigns
            </button>
            <button
              type="button"
              onClick={() => navigate('/live')}
              className="btn-secondary h-11 px-5 text-[15px]"
            >
              View live monitor
            </button>
            <button
              type="button"
              onClick={async () => {
                const res = await apiFetch<{ draft: CampaignDraft }>('/drafts', {
                  method: 'POST',
                  body: JSON.stringify({
                    mode: 'use_again',
                    sourceCampaignId: confirmedRun.campaignId,
                    sourceRunId: confirmedRun.runId,
                    clearRecipients: true,
                  }),
                });
                setConfirmedRun(null);
                navigate(`/campaigns/draft/${res.draft.draftId}`);
              }}
              className="btn-secondary h-11 px-5 text-[14.5px]"
            >
              Use template for other recipients
            </button>
          </div>
        </div>
      </div>
    );
  }

  const hasDraftMessage = Boolean(draft.heading.trim() || draft.body.trim());
  const message: MessageParts = {
    prefix: draft.prefix || '',
    heading: draft.heading,
    body: draft.body,
    footer: draft.footer,
    mediaAttachment: draft.mediaAttachment || null,
    templateMode: draft.templateMode,
    lockedHeader: draft.lockedHeader,
    lockedBodyPrefix: draft.lockedBodyPrefix,
    lockedBodySuffix: draft.lockedBodySuffix,
    lockedFooter: draft.lockedFooter,
  };
  const resolved = resolveMessage(message);
  const stepIndex = draft.step === 'recipients' ? 1 : draft.step === 'review' ? 2 : 0;
  const canContinue = draft.step === 'preview' && hasDraftMessage && !aiPending;
  const goToRecipients = async () => {
    if (advancingToRecipients) return;
    setEditing(false);
    setAdvancingToRecipients(true);
    try {
      await patchDraft({ step: 'recipients' });
    } finally {
      setAdvancingToRecipients(false);
    }
  };

  const metaApprovalBanner =
    draft.step === 'recipients' || draft.step === 'review' ? (
      isTmplPending ? (
        <div
          role="status"
          aria-live="polite"
          className="mb-4 rounded-2xl border border-[#E5C998] bg-gradient-to-r from-[#FFFDF7] to-[#FEF7EC] shadow-md px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <span className="w-9 h-9 rounded-xl bg-[#FEF0D6] text-[#9A5B13] border border-[#E9CA92] flex items-center justify-center shrink-0">
              <Clock className="w-4.5 h-4.5 animate-pulse" aria-hidden="true" />
            </span>
            <div>
              <div className="text-[14px] font-semibold text-[#162624] flex flex-wrap items-center gap-2">
                <span>Submitted to Meta for WhatsApp template approval</span>
                {draft.templateMode !== 'fixed' && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-lg bg-[#E2F0ED] border border-[#CDDDD9] text-[#074742]">
                    UTILITY
                  </span>
                )}
                {draft.providerTemplateName && (
                  <span className="text-[12px] font-mono px-2 py-0.5 rounded-lg bg-white border border-[#E9CA92] text-[#9A5B13]">
                    {draft.providerTemplateName}
                  </span>
                )}
              </div>
              <p className="text-[13px] text-[#526663] mt-0.5">
                {draft.step === 'recipients'
                  ? 'Select recipients below meanwhile — you can also start & queue the campaign right away and our server will dispatch once Meta approves.'
                  : 'You can start this campaign right away — the server will deliver to selected recipients automatically upon Meta approval, even if you close Chrome.'}
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-[#E9CA92] text-[12px] font-medium text-[#9A5B13] shadow-xs">
            Pending Meta review…
          </span>
        </div>
      ) : isTmplRejected ? (
        <div
          role="alert"
          className="mb-4 rounded-2xl border border-[#EBC7C7] bg-[#FDF0F0] shadow-md px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div>
            <div className="text-[14px] font-semibold text-[#B43838]">
              Meta rejected this WhatsApp template
            </div>
            <p className="text-[13px] text-[#7D2626] mt-0.5">
              {draft.templateRejectionReason || 'Edit your campaign message before submitting again.'}
            </p>
          </div>
          {!draft.isMessageLocked && (
            <button
              type="button"
              onClick={() => patchDraft({ step: 'preview' })}
              className="btn-secondary h-9 px-3.5 text-[13px] text-[#B43838] border-[#EBC7C7]"
            >
              Back to edit
            </button>
          )}
        </div>
      ) : isTmplApproved && approvalAlertOpen ? (
        <div
          role="status"
          aria-live="polite"
          className="mb-4 rounded-2xl bg-gradient-to-r from-[#094D47] via-[#063834] to-[#02211F] text-white shadow-lg px-4 py-3.5 flex flex-wrap items-center justify-between gap-3 border border-white/15 anim-rise"
        >
          <div className="flex items-start gap-3">
            <span className="w-9 h-9 rounded-xl bg-white/15 border border-white/25 text-[#5EEAD4] flex items-center justify-center shrink-0">
              <BellRing className="w-4.5 h-4.5" aria-hidden="true" />
            </span>
            <div>
              <div className="text-[14.5px] font-semibold text-white flex flex-wrap items-center gap-2">
                <span>WhatsApp template approved by Meta</span>
                {draft.templateMode !== 'fixed' && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-lg bg-white/15 border border-white/25 text-[#5EEAD4]">
                    UTILITY
                  </span>
                )}
                {draft.providerTemplateName && (
                  <span className="text-[11.5px] font-mono px-2 py-0.5 rounded-lg bg-white/12 border border-white/20 text-teal-100">
                    {draft.providerTemplateName}
                  </span>
                )}
              </div>
              <p className="text-[13px] text-teal-100/90 mt-0.5">
                {draft.step === 'recipients'
                  ? eligibleSelectedCount > 0
                    ? `Ready for your confirmation before sending to ${eligibleSelectedCount} selected recipients.`
                    : 'WhatsApp template approved — finish selecting recipients, then confirm to send.'
                  : 'WhatsApp template is approved by Meta. Confirm recipient details below to send.'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {draft.step === 'recipients' && eligibleSelectedCount > 0 && (
              <button
                type="button"
                onClick={() => patchDraft({ step: 'review' })}
                className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl bg-white text-[#063834] font-semibold text-[13px] shadow-md hover:bg-teal-50 transition-colors cursor-pointer"
              >
                Review &amp; confirm send
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setApprovalAlertOpen(false)}
              aria-label="Dismiss Meta approval notification"
              className="w-8 h-8 rounded-xl flex items-center justify-center text-teal-100 hover:bg-white/15 hover:text-white focus-visible:outline-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      ) : null
    ) : null;

  // Desktop: panels fill the viewport under the floating nav and page header.
  const workspaceHeight = 'lg:h-[calc(100dvh-208px)] lg:min-h-[560px]';

  const workspaceHeader = (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 mb-4 md:mb-6">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={() => navigate('/campaigns')}
          aria-label="Back to Campaigns"
          className="btn-secondary w-10 h-10 shrink-0"
        >
          <ArrowLeft className="w-[18px] h-[18px]" aria-hidden="true" />
        </button>
        <h1 className="page-title truncate">Create campaign</h1>
      </div>

      <div className="flex items-center gap-4 min-w-0">
        {draft.title && hasDraftMessage && (
          <span className="hidden xl:inline text-[13px] text-[#56645C] truncate max-w-[260px]" title={draft.title}>
            {draft.title}
          </span>
        )}
        <StepIndicator current={stepIndex} />
        <div aria-live="polite" className="text-[13px] text-[#56645C] flex items-center gap-1.5 min-w-[56px]">
          {saveState === 'saving' && <span>Saving…</span>}
          {saveState === 'saved' && (
            <>
              <Check className="w-3.5 h-3.5 text-[#176344]" aria-hidden="true" />
              <span>Saved</span>
            </>
          )}
        </div>
      </div>
    </div>
  );

  const lastAssistantIdx = draft.chatMessages.map((m) => m.role).lastIndexOf('assistant');

  const draftCard = (
    <div className="rounded-2xl bg-white border border-[#D8E3E0] shadow-md px-4 py-3.5 text-[#162624]">
      {resolved.prefix && <div className="text-[14.5px] leading-[20px] text-[#074742] mb-0.5"><MessageText text={resolved.prefix} boldByDefault /></div>}
      {resolved.heading && <div className="text-[15px] leading-[21px] mb-1"><MessageText text={resolved.heading} boldByDefault /></div>}
      <div className="text-[14px] leading-[21px] whitespace-pre-wrap break-words"><MessageText text={resolved.body} /></div>
      {resolved.footer && <div className="text-[12.5px] leading-[18px] text-[#526663] mt-2 pt-1.5 border-t border-[#E6ECEA]"><MessageText text={resolved.footer} /></div>}
    </div>
  );

  const starterPrompts = [
    'Ask all staff to assemble in the auditorium today at 4:00 PM for a clinical briefing.',
    'Remind nursing and ward staff about the NABH hand-hygiene audit tomorrow morning.',
    'Notify pharmacy and ICU leads about revised night-shift handoff instructions.',
  ];

  // Chat Panel Element
  const chatPanel = (heightClass: string) => (
    <section aria-label="Campaign assistant" className={`ops-card flex flex-col overflow-hidden ${heightClass}`}>
      <div role="log" aria-live="polite" aria-relevant="additions" className="flex-1 overflow-y-auto overscroll-contain px-4 py-5 md:px-6 md:py-6 space-y-5">
        {draft.chatMessages.length === 0 && (
          <ChatRow role="assistant" userInitials={userInitials}>
            <Bubble role="assistant">How can I help you create your campaign?</Bubble>
          </ChatRow>
        )}

        {draft.chatMessages.map((msg, idx) => (
          <ChatRow
            key={msg.id}
            role={msg.role}
            userInitials={userInitials}
            voiceTag={msg.voiceMeta?.inputMode === 'voice' ? (msg.voiceMeta.spokenLanguage === 'ta' ? 'Tamil / Tanglish Voice' : 'Voice') : undefined}
          >
            {msg.role === 'assistant' && msg.versionCards && msg.versionCards.length > 0 ? (
              <div className="space-y-3 w-full max-w-[min(100%,760px)]">
                <Bubble role="assistant">{msg.content}</Bubble>
                <VersionHistory
                  versions={msg.versionCards}
                  draft={draft}
                  restoringVersion={restoringVersion}
                  onSelect={handleSelectVersionCard}
                />
              </div>
            ) : msg.role === 'assistant' && msg.spellingFixOffer ? (
              <div className="space-y-2">
                <Bubble role="assistant">{msg.content}</Bubble>
                {!msg.spellingFixOffer.applied && draft.pendingSpellingFix && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleSendChat('Yes, please fix the spelling')}
                      className="btn-primary h-8 px-3 text-[12.5px]"
                    >
                      Yes, fix spelling
                    </button>
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleSendChat('No, keep it as is')}
                      className="btn-secondary h-8 px-3 text-[12.5px]"
                    >
                      Keep as is
                    </button>
                  </div>
                )}
              </div>
            ) : msg.role === 'assistant' && msg.uploadPrompt ? (
              <div className="space-y-2">
                <Bubble role="assistant">{msg.content}</Bubble>
                {!msg.uploadPrompt.dismissed && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={openUploadModal}
                      className="btn-primary h-8 px-3 text-[12.5px]"
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      Open file upload
                    </button>
                  </div>
                )}
              </div>
            ) : msg.role === 'assistant' && msg.mediaReviewOffer ? (
              <div className="space-y-2">
                <Bubble role="assistant">{msg.content}</Bubble>
                {!msg.mediaReviewOffer.resolved && draft.pendingMediaReview && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveMediaReview('attach')}
                      className="btn-primary h-8 px-3 text-[12.5px]"
                    >
                      Attach anyway
                    </button>
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveMediaReview('reject')}
                      className="btn-secondary h-8 px-3 text-[12.5px]"
                    >
                      Upload different file
                    </button>
                  </div>
                )}
              </div>
            ) : msg.role === 'assistant' && msg.urlWarningOffer ? (
              <div className="space-y-2">
                <Bubble role="assistant">{msg.content}</Bubble>
                {!msg.urlWarningOffer.resolved && draft.pendingUrlWarning && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveUrlWarning('adjust')}
                      className="btn-primary h-8 px-3 text-[12.5px]"
                    >
                      Adjust for 100% delivery
                    </button>
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveUrlWarning('shorten')}
                      className="btn-secondary h-8 px-3 text-[12.5px] border-[#A6CBC4] text-[#074742] hover:bg-[#E2F0ED]"
                    >
                      Shorten link
                    </button>
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveUrlWarning('keep')}
                      className="btn-secondary h-8 px-3 text-[12.5px]"
                    >
                      Keep link &amp; proceed
                    </button>
                  </div>
                )}
              </div>
            ) : msg.role === 'assistant' && msg.mediaReminderOffer ? (
              <div className="space-y-2">
                <Bubble role="assistant">{msg.content}</Bubble>
                {!msg.mediaReminderOffer.resolved && draft.pendingMediaReminder && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveMediaReminder('upload')}
                      className="btn-primary h-8 px-3 text-[12.5px]"
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      Upload file now
                    </button>
                    <button
                      type="button"
                      disabled={aiPending}
                      onClick={() => void handleResolveMediaReminder('skip')}
                      className="btn-secondary h-8 px-3 text-[12.5px]"
                    >
                      Continue without file
                    </button>
                  </div>
                )}
              </div>
            ) : msg.role === 'assistant' && idx === lastAssistantIdx && hasDraftMessage && draft.awaitingConfirmation ? (
              <>
                <Bubble role="assistant">
                  {msg.voiceMeta?.spokenLanguage === 'ta' ? 'உங்கள் வாட்ஸ்அப் டெம்ப்ளேட் தயார்.' : 'Your draft is ready.'}
                </Bubble>
                <div className="max-w-[min(100%,560px)] w-full">{draftCard}</div>
                <AssistantReply content={msg.content} />
              </>
            ) : (
              msg.role === 'assistant'
                ? <AssistantReply content={msg.content} />
                : <Bubble role="user">{msg.content}</Bubble>
            )}
            {msg.role === 'assistant' && msg.content.trim() && (
              <div className="flex items-center gap-2 pl-0.5">
                <button
                  type="button"
                  onClick={() =>
                    void handleReplayMessageAudio(
                      msg.id,
                      msg.voiceMeta?.spokenText || msg.content,
                      msg.voiceMeta?.spokenLanguage
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-medium text-[#355551] bg-[#EEF4F2] hover:bg-[#E2F0ED] border border-[#CDDDD9] transition-colors"
                >
                  {playingMsgId === msg.id ? (
                    <>
                      <Square className="w-3 h-3 fill-current text-[#B43838]" aria-hidden="true" />
                      Stop voice
                    </>
                  ) : (
                    <>
                      <Volume2 className="w-3.5 h-3.5 text-[#074742]" aria-hidden="true" />
                      Listen
                    </>
                  )}
                </button>
              </div>
            )}
          </ChatRow>
        ))}

        {!hasDraftMessage && draft.chatMessages.length <= 1 && !aiPending && (
          <div className="pl-12 md:pl-14 pt-1 space-y-2.5">
            <div className="text-[12px] font-medium uppercase tracking-[0.04em] text-[#56645C]">
              Common hospital notices — click to prefill
            </div>
            <div className="grid grid-cols-1 gap-2 max-w-[560px]">
              {starterPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => {
                    setComposerText(prompt);
                    textareaRef.current?.focus();
                  }}
                  className="text-left text-[13.5px] leading-[19px] px-4 py-3 rounded-xl bg-white border border-[#CDDDD9] shadow-md text-[#0F2321] hover:border-[#074742] hover:bg-[#E2F0ED]/55 transition-all"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {idleChatPrompts.slice(0, idlePromptCount).map((prompt) => (
          <ChatRow key={prompt} role="assistant">
            <Bubble role="assistant">{prompt}</Bubble>
          </ChatRow>
        ))}

        {aiPending && (
          <ChatRow role="assistant" userInitials={userInitials}>
            <Bubble role="assistant">
              <span className="inline-flex items-center gap-2">
                {hasDraftMessage ? 'Updating your draft' : "I'll draft your campaign message."}
                <span className="inline-flex items-center gap-1" aria-label="Generating">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-1" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-2" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-3" />
                </span>
              </span>
            </Bubble>
          </ChatRow>
        )}

        <div ref={chatEndRef} />
      </div>

      {errorBanner && (
        <div
          role="alert"
          className="mx-4 md:mx-6 mb-2 px-4 py-2.5 rounded-[10px] border border-[#EBC7C7] bg-[#FBEFEF] flex items-center justify-between gap-2 text-[13px] text-[#A73535]"
        >
          <span>{errorBanner}</span>
          {failedMessage && (
            <button
              type="button"
              onClick={() => handleSendChat(failedMessage)}
              className="inline-flex items-center gap-1 font-semibold underline shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              Retry
            </button>
          )}
        </div>
      )}

      {/* Composer pinned to the bottom of the panel */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSendChat();
        }}
        className="shrink-0 px-3 pb-3 pt-2 md:px-6 md:pb-5 border-t border-[#EBF0EB] bg-[#F7F8F5]/60"
      >
        {draft.mediaAttachment && (
          <div className="mb-2 rounded-xl border border-[#C5DDD7] bg-[#F4FAF8] px-3 py-2 flex items-center justify-between gap-2 text-[12.5px]">
            <div className="flex items-center gap-2 min-w-0">
              <FileText className="w-4 h-4 text-[#074742] shrink-0" aria-hidden="true" />
              <span className="font-medium text-[#0F2321] truncate">{draft.mediaAttachment.fileName}</span>
              <span className="text-[11px] px-1.5 py-0.5 rounded bg-white border border-[#C5DDD7] text-[#074742] uppercase shrink-0">
                {draft.mediaAttachment.kind}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleRemoveMediaAttachment()}
              className="text-[#56645C] hover:text-[#A73535] p-1 rounded-lg"
              title="Remove attached file"
              aria-label="Remove attached file"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
        {recordingState === 'recording' ? (
          <div className="field flex items-center justify-between gap-3 px-3.5 py-2 border-[#B43838]/40 bg-[#FDF0F0]/55">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-2.5 h-2.5 rounded-full bg-[#B43838] animate-pulse shrink-0" aria-hidden="true" />
              <span className="text-[13.5px] font-medium text-[#7D2626] truncate">
                Recording ({formatRecordingSeconds(recordingSeconds)}) — speak in Tamil or English…
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleCancelVoiceRecording}
                className="btn-secondary h-9 px-3 text-[12.5px]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleStopAndSendRecording}
                className="btn-primary h-9 px-3.5 text-[12.5px] bg-[#B43838] hover:bg-[#962D2D]"
              >
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                Stop & Send
              </button>
            </div>
          </div>
        ) : (
          <div className="field flex items-end gap-2 pl-3.5 pr-1.5 py-1.5">
            <Sparkles className="w-[18px] h-[18px] text-[#074742] mb-[10px] shrink-0" aria-hidden="true" />
            <textarea
              ref={textareaRef}
              rows={1}
              aria-label="Describe your announcement or edit instruction"
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendChat();
                }
              }}
              placeholder={
                recordingState === 'processing'
                  ? 'Transcribing voice message…'
                  : hasDraftMessage
                    ? 'Refine message, speak Tamil/English, or reply OK…'
                    : 'Type or tap mic — speak in Tamil or English…'
              }
              className="field-bare flex-1 min-w-0 bg-transparent resize-none py-2 text-[14.5px] leading-[21px] text-[#18251F] max-h-[160px]"
            />
            <button
              type="button"
              onClick={openUploadModal}
              disabled={aiPending || recordingState !== 'idle'}
              aria-label="Attach PDF, image, video, or file"
              title="Upload PDF, image, video, or document"
              className="btn-secondary w-10 h-10 p-0 shrink-0 rounded-xl border-[#CDDDD9] text-[#074742] hover:bg-[#E2F0ED] disabled:opacity-45"
            >
              <Paperclip className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => void handleStartVoiceRecording('template')}
              disabled={aiPending || recordingState !== 'idle'}
              aria-label="Speak voice message"
              title="Speak in Tamil, Tanglish, or English"
              className="btn-secondary w-10 h-10 p-0 shrink-0 rounded-xl border-[#CDDDD9] text-[#074742] hover:bg-[#E2F0ED] disabled:opacity-45"
            >
              <Mic className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
            <button
              type="submit"
              aria-label="Send"
              disabled={aiPending || !composerText.trim()}
              className="btn-primary w-10 h-10 shrink-0 disabled:opacity-45"
            >
              <ArrowUp className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
          </div>
        )}

        {voiceStatusNote && (
          <div className="mt-1.5 text-[11.5px] text-[#445C59] flex items-center justify-between gap-2 px-1">
            <span className="truncate">{voiceStatusNote}</span>
            <button
              type="button"
              onClick={() => setVoiceStatusNote('')}
              className="text-[#56645C] hover:text-[#18251F] shrink-0"
              aria-label="Dismiss voice notice"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {canContinue && (
          <div className="flex justify-end mt-3">
            <button
              type="button"
              onClick={goToRecipients}
              disabled={advancingToRecipients}
              className="btn-primary h-[44px] px-5 text-[14px] w-full sm:w-auto disabled:opacity-60"
            >
              {advancingToRecipients ? 'Continuing…' : 'Continue to recipients'}
              <ArrowRight className="w-[17px] h-[17px]" aria-hidden="true" />
            </button>
          </div>
        )}
      </form>
    </section>
  );

  const uploadModal = uploadModalOpen ? (
    <div
      className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-media-modal-title"
    >
      <div className="bg-white rounded-2xl border border-[#DCE3DD] shadow-2xl w-full max-w-[500px] overflow-hidden anim-rise">
        <div className="px-5 py-4 border-b border-[#DCE3DD] flex items-center justify-between gap-3 bg-[#F7F9F8]">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032623] text-[#5EEAD4] flex items-center justify-center shadow-sm">
              <Upload className="w-4 h-4" aria-hidden="true" />
            </span>
            <div>
              <h3 id="upload-media-modal-title" className="text-[16px] font-semibold text-[#0F2321]">
                Upload file for Utility template
              </h3>
              <p className="text-[12px] text-[#56645C]">
                PDF, Image, Video, or Document — AI will read &amp; verify it before attaching
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleCancelUploadModal()}
            aria-label="Cancel upload"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[#56645C] hover:bg-[#EBF0EB]"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={(e) => void handleUploadSubmit(e)} className="p-5 space-y-4">
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const dropped = e.dataTransfer.files?.[0];
              if (dropped) {
                setUploadSelectedFile(dropped);
                setUploadError('');
              }
            }}
            className="rounded-xl border-2 border-dashed border-[#A6CBC4] bg-[#F4FAF8] p-5 text-center space-y-2.5"
          >
            <input
              ref={uploadInputRef}
              type="file"
              accept="*/*"
              className="hidden"
              onChange={(e) => {
                const picked = e.target.files?.[0] || null;
                setUploadSelectedFile(picked);
                setUploadError('');
              }}
            />
            <div className="text-[13.5px] font-medium text-[#0F2321]">
              {uploadSelectedFile
                ? `Selected: ${uploadSelectedFile.name} (${Math.max(1, Math.round(uploadSelectedFile.size / 1024))} KB)`
                : 'Drag & drop any file here, or browse from Downloads / Desktop'}
            </div>
            <p className="text-[12px] text-[#56645C]">
              Supports PDF, PNG/JPG, MP4 video, Word, Excel, or text files (up to 18 MB).
            </p>
            <button
              type="button"
              onClick={() => uploadInputRef.current?.click()}
              className="btn-secondary h-9 px-4 text-[13px]"
            >
              Browse file from computer
            </button>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="upload-online-url" className="block text-[12.5px] font-medium text-[#56645C]">
              Or paste an online file URL (PDF / image / video link)
            </label>
            <input
              id="upload-online-url"
              type="url"
              value={uploadUrlInput}
              onChange={(e) => {
                setUploadUrlInput(e.target.value);
                setUploadError('');
              }}
              placeholder="https://example.com/hospital-circular.pdf"
              className="field w-full h-10 px-3 text-[13.5px]"
            />
          </div>

          {uploadError && (
            <div className="rounded-xl bg-[#FDF0F0] border border-[#EBC7C7] px-3 py-2 text-[12.5px] text-[#A73535] flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>{uploadError}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#EBF0EB]">
            <button
              type="button"
              disabled={uploadBusy}
              onClick={() => void handleCancelUploadModal()}
              className="btn-secondary h-10 px-4 text-[13.5px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={uploadBusy || (!uploadSelectedFile && !uploadUrlInput.trim())}
              className="btn-primary h-10 px-5 text-[13.5px] disabled:opacity-50"
            >
              {uploadBusy ? 'Reading & analyzing…' : 'Upload & Analyze'}
            </button>
          </div>
        </form>
      </div>
    </div>
  ) : null;

  // STEP 1: Initial Chat-Only View (before any draft text or media attachment exists)
  if (draft.step === 'chat' && !hasDraftMessage && !draft.mediaAttachment) {
    return (
      <div>
        {workspaceHeader}
        <div className="max-w-[760px] mx-auto anim-rise">
          {chatPanel(`h-[calc(100dvh-170px)] min-h-[320px] ${workspaceHeight}`)}
        </div>
        {uploadModal}
      </div>
    );
  }

  // STEP 2: 60% Chat / 40% Phone Preview Split (or Chat/Preview Tabs below 1024px)
  if (draft.step === 'chat' || draft.step === 'preview') {
    return (
      <div>
        {workspaceHeader}

        <div
          role="tablist"
          aria-label="Workspace view"
          className="lg:hidden grid grid-cols-2 p-1 rounded-[10px] bg-[#EBF0EB] border border-[#DCE3DD] w-full mb-4"
        >
          {(['chat', 'preview'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              role="tab"
              id={`ws-tab-${tab}`}
              aria-selected={mobileTab === tab}
              aria-controls={`ws-panel-${tab}`}
              onClick={() => setMobileTab(tab)}
              className={`h-9 rounded-[7px] text-[13.5px] font-medium transition-colors ${mobileTab === tab
                  ? 'bg-white text-[#18251F] shadow-xs border border-[#DCE3DD]'
                  : 'text-[#56645C]'
                }`}
            >
              {tab === 'chat' ? 'Chat' : 'Preview'}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-6 items-stretch">
          <div id="ws-panel-chat" className={mobileTab === 'preview' ? 'hidden lg:block' : 'block'}>
            {chatPanel(`h-[calc(100dvh-210px)] lg:h-[calc(100dvh-226px)] min-h-[320px] ${workspaceHeight}`)}
          </div>

          <div
            id="ws-panel-preview"
            className={`${mobileTab === 'chat' ? 'hidden lg:flex' : 'flex'} panel-transition`}
          >
            <PreviewStage
              message={message}
              sheenKey={draft.draftId}
              className={`w-full h-auto lg:h-[calc(100dvh-226px)] min-h-[460px] lg:min-h-[560px] ${workspaceHeight}`}
              replacePhone={
                editing ? (
                  <div className="w-full max-h-full overflow-y-auto flex justify-center py-1">
                    <MessageEditor
                      message={message}
                      onSave={handleSaveManualPreviewEdit}
                      onCancel={() => setEditing(false)}
                    />
                  </div>
                ) : undefined
              }
            >
              {!editing && !draft.isMessageLocked && (
                <button type="button" onClick={() => setEditing(true)} className="btn-secondary h-[44px] px-4 text-[14px]">
                  <Pencil className="w-4 h-4" aria-hidden="true" />
                  Edit message
                </button>
              )}
              {!editing && !draft.sourceMessageVersionId && draft.templateMode === 'fixed' && (
                <button
                  type="button"
                  onClick={() => patchDraft({ templateMode: 'dynamic' })}
                  className="btn-secondary h-[44px] px-4 text-[13.5px]"
                >
                  Use custom message
                </button>
              )}
              {!editing && canContinue && (
                <button
                  type="button"
                  onClick={goToRecipients}
                  disabled={advancingToRecipients}
                  className="lg:hidden btn-primary h-[44px] px-5 text-[14px] disabled:opacity-60"
                >
                  {advancingToRecipients ? 'Continuing…' : 'Continue to recipients'}
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </PreviewStage>
          </div>
        </div>
        {uploadModal}
      </div>
    );
  }

  const canEditTemplateBeforeApproval =
    (draft.step === 'recipients' || draft.step === 'review') &&
    !draft.isMessageLocked &&
    !draft.providerTemplateName;

  const isCompactRecipientView = draft.step === 'recipients' && recipientAiOpen;
  const conversationLanguage = detectDraftConversationLanguage(draft);

  const messageColumn = (
    <div className="lg:sticky lg:top-[84px] panel-transition">
      <div className="hidden lg:block">
        <PreviewStage
          message={message}
          phoneSize={isCompactRecipientView ? 'xs' : 'lg'}
          className={isCompactRecipientView ? 'min-h-[500px]' : workspaceHeight}
        >
          {canEditTemplateBeforeApproval && (
            <button type="button" onClick={() => patchDraft({ step: 'preview' })} className="btn-secondary h-[44px] px-5 text-[14px]">
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              Back to edit
            </button>
          )}
        </PreviewStage>
      </div>
      <CompactMessage
        message={message}
        onEdit={canEditTemplateBeforeApproval ? () => patchDraft({ step: 'preview' }) : undefined}
      />
    </div>
  );

  // STEP 3: Recipient Selection (2-col default, or 3-col when Recipient AI panel is open)
  if (draft.step === 'recipients') {
    const selectedSet = new Set(draft.selectedEmployeeIds);
    const outsideCount = audienceValidation?.outsideFilterCount ?? 0;
    const recipientMsgs = draft.recipientChatMessages || [];
    const popupPromptText =
      conversationLanguage === 'ta'
        ? 'வணக்கம்! Recipient selection-க்கு நான் help பண்ணவா?'
        : 'Can I help with recipient selection?';
    const recipientGreeting =
      conversationLanguage === 'ta'
        ? 'வணக்கம்! Recipient selection-க்கு help பண்ணவா? ("Select all", "IT department except Shreya", அல்லது "Proceed" சொல்லுங்க)'
        : 'Hi! Can I help with recipient selection? Ask me to select everyone, a department (e.g. "Select IT department except Shreya"), deselect someone, proceed, or schedule.';

    return (
      <div>
        {workspaceHeader}
        {metaApprovalBanner}

        <div
          className={
            recipientAiOpen
              ? 'grid grid-cols-1 lg:grid-cols-[248px_minmax(0,1fr)_350px] xl:grid-cols-[264px_minmax(0,1.25fr)_380px] gap-4 items-start'
              : 'grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6 items-start'
          }
        >
          {messageColumn}

          <section aria-labelledby="recipients-title" className="ops-card flex flex-col min-w-0">
            <div className="p-5 md:p-6 space-y-4 border-b border-[#DCE3DD]">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 id="recipients-title" className="section-title">
                  Select recipients
                </h2>
                <button
                  type="button"
                  disabled={draft.selectedEmployeeIds.length === 0 && !showSelectedOnly}
                  onClick={() => setShowSelectedOnly((prev) => !prev)}
                  title={showSelectedOnly ? 'Show full employee directory' : 'Click to view only selected recipients'}
                  className={`px-3.5 py-1 rounded-full border shadow-xs text-[13px] font-semibold tabular-nums transition-colors disabled:opacity-60 ${
                    showSelectedOnly
                      ? 'bg-[#074742] border-[#074742] text-white hover:bg-[#053531]'
                      : 'bg-[#E2F0ED] border-[#A6CBC4] text-[#074742] hover:bg-[#D1E8E2]'
                  }`}
                >
                  {showSelectedOnly
                    ? `Showing selected (${draft.selectedEmployeeIds.length}) ×`
                    : `${draft.selectedEmployeeIds.length} selected · View`}
                </button>
              </div>

              {draft.isMessageLocked && (
                <div className="rounded-xl border border-[#A6CBC4] bg-[#E2F0ED]/55 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[13px] text-[#0F2321]">
                  <span>
                    Reusing template{' '}
                    <span className="font-mono font-semibold text-[#074742]">
                      {draft.providerTemplateName || 'locked message'}
                    </span>{' '}
                    — keep previous recipients or clear to choose a new group.
                  </span>
                  {draft.selectedEmployeeIds.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearSelection}
                      className="font-semibold text-[#074742] underline hover:text-[#042E2B]"
                    >
                      Clear &amp; pick new recipients
                    </button>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="relative">
                  <Search className="w-4 h-4 text-[#56645C] absolute left-3.5 top-3.5 pointer-events-none" aria-hidden="true" />
                  <input
                    type="text"
                    aria-label="Search name, employee ID, or WhatsApp number"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search staff…"
                    className="field w-full h-11 pl-10 pr-3 text-[14px]"
                  />
                </div>
                <MultiSelectDropdown label="Department" options={deptOptions} selected={departments} onChange={setDepartments} />
                <MultiSelectDropdown label="Designation" options={desigOptions} selected={designations} onChange={setDesignations} />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="advanced-selection" className="block text-[13px] font-medium text-[#56645C]">
                  Select by directory No. ranges
                </label>
                <div className="flex gap-2">
                  <input
                    id="advanced-selection"
                    type="text"
                    inputMode="numeric"
                    value={rangeInput}
                    onChange={(e) => setRangeInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleApplyRange();
                      }
                    }}
                    placeholder="1-35,46-57,88,101-503"
                    aria-describedby="advanced-selection-status"
                    className="field flex-1 min-w-0 h-11 px-3.5 text-[14px] tabular-nums"
                  />
                  <button
                    type="button"
                    disabled={!rangeInput.trim() || Boolean(rangeError) || applyingRange}
                    onClick={handleApplyRange}
                    className="btn-primary h-11 px-5 text-[14px] disabled:opacity-45"
                  >
                    Apply
                  </button>
                </div>
                <div id="advanced-selection-status">
                  {rangeError && (
                    <p role="alert" className="text-[13px] text-[#A73535]">
                      {rangeError}
                    </p>
                  )}
                  {rangePreview && rangePreview.valid && !rangeError && (
                    <p className="text-[13px] text-[#56645C] tabular-nums">
                      <strong className="text-[#176344]">{rangePreview.matchedCount}</strong> matched ·{' '}
                      <strong className="text-[#18251F]">{rangePreview.alreadySelectedCount}</strong> already selected ·{' '}
                      <strong className="text-[#18251F]">{rangePreview.unmatchedOrExcludedCount}</strong> unmatched or excluded
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button type="button" onClick={handleSelectThisPage} className="btn-secondary h-8 px-3 text-[13px]">
                    Select this page
                  </button>
                  <button type="button" onClick={handleSelectAllMatching} className="btn-secondary h-8 px-3 text-[13px] tabular-nums">
                    Select all matching ({totalMatching})
                  </button>
                  <button
                    type="button"
                    disabled={draft.selectedEmployeeIds.length === 0 && !showSelectedOnly}
                    onClick={() => setShowSelectedOnly((prev) => !prev)}
                    className={`h-8 px-3 rounded-[8px] border text-[13px] font-medium tabular-nums transition-colors disabled:opacity-50 ${
                      showSelectedOnly
                        ? 'bg-[#074742] border-[#074742] text-white'
                        : 'bg-[#F3FAF8] border-[#A6CBC4] text-[#074742] hover:bg-[#E2F0ED]'
                    }`}
                  >
                    {showSelectedOnly ? 'Show all staff' : `View selected (${draft.selectedEmployeeIds.length})`}
                  </button>
                  <button
                    type="button"
                    onClick={handleClearSelection}
                    className="h-8 px-3 rounded-[8px] text-[13px] font-medium text-[#56645C] hover:text-[#A73535] hover:bg-[#FBEFEF] transition-colors"
                  >
                    Clear selection
                  </button>
                </div>
                {outsideCount > 0 && !showSelectedOnly && (
                  <span className="text-[12px] text-[#56645C] tabular-nums">{outsideCount} selected outside current filter</span>
                )}
              </div>

              {showSelectedOnly && audienceValidation && audienceValidation.departmentSnapshot.length > 0 && (
                <div className="rounded-xl bg-[#F4FAF8] border border-[#C5DDD7] px-3.5 py-2.5 flex flex-wrap items-center gap-2 text-[12.5px]">
                  <span className="font-semibold text-[#074742]">Selected breakdown:</span>
                  {audienceValidation.departmentSnapshot.map((dc) => (
                    <button
                      key={dc.department}
                      type="button"
                      onClick={() =>
                        setDepartments((prev) =>
                          prev.length === 1 && prev[0] === dc.department ? [] : [dc.department]
                        )
                      }
                      className={`px-2.5 py-0.5 rounded-full border tabular-nums transition-colors ${
                        departments.length === 1 && departments[0] === dc.department
                          ? 'bg-[#074742] border-[#074742] text-white'
                          : 'bg-white border-[#C5DDD7] text-[#18251F] hover:bg-[#E2F0ED]'
                      }`}
                    >
                      {dc.department}: {dc.recipientCount}
                    </button>
                  ))}
                  {departments.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setDepartments([])}
                      className="text-[12px] text-[#074742] underline ml-1"
                    >
                      All selected depts
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[14px]">
                <thead className="bg-[#F1F4F0] text-[#56645C]">
                  <tr>
                    <th className="py-2.5 pl-5 pr-2 border-b border-[#DCE3DD] w-10">
                      <span className="sr-only">Select</span>
                    </th>
                    <th className="py-2.5 px-3 text-[13px] font-medium border-b border-[#DCE3DD]">No.</th>
                    <th className="py-2.5 px-3 text-[13px] font-medium border-b border-[#DCE3DD]">Employee ID</th>
                    <th className="py-2.5 px-3 text-[13px] font-medium border-b border-[#DCE3DD]">Name</th>
                    <th className="py-2.5 px-3 text-[13px] font-medium border-b border-[#DCE3DD]">Department &amp; Designation</th>
                    <th className="py-2.5 px-3 text-[13px] font-medium border-b border-[#DCE3DD]">Phone No.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EBF0EB] bg-white">
                  {loadingEmployees ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#56645C]">
                        Loading directory…
                      </td>
                    </tr>
                  ) : employees.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#56645C]">
                        No matching employees found.
                      </td>
                    </tr>
                  ) : (
                    employees.map((emp) => {
                      const checked = selectedSet.has(emp.employeeId);
                      return (
                        <tr
                          key={emp.employeeId}
                          className={`transition-colors ${!emp.eligible ? 'bg-[#EEF4F2] text-[#445C59]' : checked ? 'bg-[#E2F0ED]/70' : 'hover:bg-[#EEF4F2]'
                            }`}
                        >
                          <td className="py-2.5 pl-5 pr-2 align-top">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!emp.eligible}
                              aria-label={`Select ${emp.name} (No. ${emp.selectionNumber})`}
                              onChange={() => toggleRowSelection(emp)}
                              className="mt-1 w-4 h-4 accent-[#074742]"
                            />
                          </td>
                          <td className="py-2.5 px-3 align-top tabular-nums text-[#56645C]">{emp.selectionNumber}</td>
                          <td className="py-2.5 px-3 align-top tabular-nums font-medium text-[#18251F]">{emp.employeeId}</td>
                          <td className="py-2.5 px-3 align-top">
                            <div className="text-[#18251F] font-medium">{emp.name}</div>
                            {!emp.eligible && <div className="text-[12px] text-[#A73535]">Excluded: {emp.eligibilityLabel}</div>}
                          </td>
                          <td className="py-2.5 px-3 align-top">
                            <div className="text-[#18251F]">{emp.department}</div>
                            <div className="text-[12px] text-[#56645C]">{emp.designation}</div>
                          </td>
                          <td className="py-2.5 px-3 align-top tabular-nums text-[13px] text-[#18251F] whitespace-nowrap">
                            {emp.whatsappNumber || emp.maskedNumber || '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            <div className="px-5 py-3 border-t border-[#DCE3DD] flex items-center justify-between text-[13px] text-[#56645C]">
              <span className="tabular-nums">
                Page {page} of {totalPages}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="btn-secondary h-9 px-4 text-[13px] disabled:opacity-45"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="btn-secondary h-9 px-4 text-[13px] disabled:opacity-45"
                >
                  Next
                </button>
              </div>
            </div>

            <div className="sticky bottom-0 z-20 px-5 py-3.5 md:px-6 bg-white/95 backdrop-blur-md border-t border-[#DCE3DD] rounded-b-[12px] flex flex-wrap items-center justify-between gap-3">
              <div className="text-[14px] text-[#18251F] tabular-nums">
                <strong>{eligibleSelectedCount}</strong> eligible recipients selected
                {audienceValidation && audienceValidation.audienceStats.duplicatePhoneCollapsedCount > 0 && (
                  <span className="text-[#56645C]"> · {audienceValidation.audienceStats.uniqueDestinationCount} unique numbers</span>
                )}
              </div>
              <button
                type="button"
                disabled={eligibleSelectedCount === 0}
                onClick={() => patchDraft({ step: 'review' })}
                className="btn-primary h-[44px] w-full sm:w-auto px-6 text-[14px] disabled:opacity-45"
              >
                Continue
                <ArrowRight className="w-[17px] h-[17px]" aria-hidden="true" />
              </button>
            </div>
          </section>

          {recipientAiOpen && (
            <section
              aria-label="Recipient selection assistant"
              className="ops-card flex flex-col overflow-hidden min-w-0 h-[560px] lg:h-[calc(100dvh-160px)] lg:sticky lg:top-[84px]"
            >
              <div className="shrink-0 px-4 py-3 border-b border-[#DCE3DD] bg-[#F7FAF9] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#094D47] via-[#063834] to-[#02211F] text-white flex items-center justify-center shrink-0">
                    <Sparkles className="w-4 h-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold text-[#0F2321] truncate">Recipient assistant</div>
                    <div className="text-[11.5px] text-[#56645C] truncate">
                      {draft.selectedEmployeeIds.length} selected · Voice &amp; text
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setRecipientAiOpen(false)}
                  aria-label="Minimize recipient assistant"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-[#56645C] hover:bg-[#E2F0ED] hover:text-[#074742] transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div
                role="log"
                aria-live="polite"
                aria-relevant="additions"
                className="flex-1 overflow-y-auto overscroll-contain px-3.5 py-4 space-y-3.5"
              >
                <ChatRow role="assistant" userInitials={userInitials}>
                  <Bubble role="assistant">{recipientGreeting}</Bubble>
                  {recipientMsgs.length === 0 && !recipientAiPending && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {(conversationLanguage === 'ta'
                        ? [
                            'Select all members',
                            'IT department except Shreya',
                            'Schedule this campaign',
                          ]
                        : [
                            'Select all members',
                            'Select IT department',
                            'Schedule this campaign',
                          ]
                      ).map((q) => (
                        <button
                          key={q}
                          type="button"
                          onClick={() => void handleSendRecipientChat(q)}
                          className="text-[12px] px-2.5 py-1 rounded-full bg-white border border-[#CDDDD9] text-[#074742] hover:bg-[#E2F0ED] transition-colors"
                        >
                          {q}
                        </button>
                      ))}
                    </div>
                  )}
                </ChatRow>

                {recipientMsgs.map((msg) => (
                  <ChatRow
                    key={msg.id}
                    role={msg.role}
                    userInitials={userInitials}
                    voiceTag={
                      msg.voiceMeta?.inputMode === 'voice'
                        ? msg.voiceMeta.spokenLanguage === 'ta'
                          ? 'Tamil / Tanglish Voice'
                          : 'Voice'
                        : undefined
                    }
                  >
                    {msg.role === 'assistant' ? (
                      <div className="space-y-2 w-full">
                        <AssistantReply content={msg.content} />
                        {msg.candidateOptions && msg.candidateOptions.length > 0 && (
                          <div className="space-y-1.5 pt-0.5 max-h-[220px] overflow-y-auto pr-0.5">
                            {msg.candidateOptions.map((cand) => {
                              const isChecked = selectedSet.has(cand.employeeId);
                              return (
                                <button
                                  key={cand.employeeId}
                                  type="button"
                                  disabled={recipientAiPending}
                                  onClick={() => {
                                    if (msg.listMode === 'disambiguate') {
                                      void handleSendRecipientChat(cand.employeeId);
                                    } else {
                                      toggleCandidateEmployeeId(cand.employeeId);
                                    }
                                  }}
                                  className={`w-full text-left rounded-xl border px-3 py-2 text-[12.5px] transition-all flex items-center justify-between gap-2 ${
                                    msg.listMode === 'department_list' && isChecked
                                      ? 'border-[#074742] bg-[#E2F0ED]/70 text-[#0F2321]'
                                      : 'border-[#CDDDD9] bg-white hover:border-[#074742] hover:bg-[#EEF4F2]'
                                  }`}
                                >
                                  <div className="min-w-0">
                                    <div className="font-semibold text-[#0F2321] truncate">
                                      {cand.positionInDept ? `#${cand.positionInDept} · ` : ''}
                                      {cand.name}
                                    </div>
                                    <div className="text-[11px] text-[#56645C] truncate tabular-nums">
                                      {cand.employeeId} · {cand.designation} · {cand.maskedNumber}
                                    </div>
                                  </div>
                                  <span
                                    className={`shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                                      msg.listMode === 'disambiguate'
                                        ? 'bg-[#EEF4F2] text-[#074742]'
                                        : isChecked
                                          ? 'bg-[#074742] text-white'
                                          : 'bg-[#EEF4F2] text-[#445C59]'
                                    }`}
                                  >
                                    {msg.listMode === 'disambiguate'
                                      ? msg.candidateAction === 'deselect'
                                        ? 'Deselect'
                                        : 'Select'
                                      : isChecked
                                        ? 'Selected'
                                        : 'Add'}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                        {msg.content.trim() && (
                          <div className="flex items-center gap-2 pl-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                void handleReplayMessageAudio(
                                  msg.id,
                                  msg.voiceMeta?.spokenText || msg.content,
                                  msg.voiceMeta?.spokenLanguage
                                )
                              }
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-medium text-[#355551] bg-[#EEF4F2] hover:bg-[#E2F0ED] border border-[#CDDDD9] transition-colors"
                            >
                              {playingMsgId === msg.id ? (
                                <>
                                  <Square className="w-3 h-3 fill-current text-[#B43838]" aria-hidden="true" />
                                  Stop voice
                                </>
                              ) : (
                                <>
                                  <Volume2 className="w-3.5 h-3.5 text-[#074742]" aria-hidden="true" />
                                  Listen
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <Bubble role="user">{msg.content}</Bubble>
                    )}
                  </ChatRow>
                ))}

                {recipientAiPending && (
                  <ChatRow role="assistant" userInitials={userInitials}>
                    <Bubble role="assistant">
                      <span className="inline-flex items-center gap-2">
                        Updating selection
                        <span className="inline-flex items-center gap-1" aria-label="Processing">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-1" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-2" />
                          <span className="w-1.5 h-1.5 rounded-full bg-[#074742] dot-3" />
                        </span>
                      </span>
                    </Bubble>
                  </ChatRow>
                )}
                <div ref={recipientChatEndRef} />
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleSendRecipientChat();
                }}
                className="shrink-0 p-3 border-t border-[#EBF0EB] bg-[#F7F8F5]/80"
              >
                {recordingState === 'recording' && voiceTargetRef.current === 'recipient' ? (
                  <div className="field flex items-center justify-between gap-2 px-3 py-2 border-[#B43838]/40 bg-[#FDF0F0]/55">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2 h-2 rounded-full bg-[#B43838] animate-pulse shrink-0" aria-hidden="true" />
                      <span className="text-[12.5px] font-medium text-[#7D2626] truncate">
                        Recording ({formatRecordingSeconds(recordingSeconds)})…
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={handleCancelVoiceRecording}
                        className="btn-secondary h-8 px-2.5 text-[12px]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleStopAndSendRecording}
                        className="btn-primary h-8 px-3 text-[12px] bg-[#B43838] hover:bg-[#962D2D]"
                      >
                        Send
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="field flex items-end gap-1.5 p-1.5">
                    <textarea
                      ref={recipientTextareaRef}
                      rows={2}
                      value={recipientChatInput}
                      onChange={(e) => setRecipientChatInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendRecipientChat();
                        }
                      }}
                      placeholder="Select, remove, or proceed…"
                      disabled={recipientAiPending || recordingState === 'processing'}
                      className="flex-1 resize-none bg-transparent px-2.5 py-1.5 text-[13.5px] leading-[18px] text-[#0F2321] placeholder:text-[#56645C] focus:outline-none max-h-[100px] disabled:opacity-60"
                    />
                    <button
                      type="button"
                      onClick={() => void handleStartVoiceRecording('recipient')}
                      disabled={recipientAiPending || recordingState !== 'idle'}
                      aria-label="Speak recipient selection command"
                      title="Speak in Tamil or English"
                      className="w-9 h-9 rounded-[10px] border border-[#CDDDD9] bg-[#EEF4F2] text-[#074742] hover:bg-[#E2F0ED] flex items-center justify-center shrink-0 transition-colors disabled:opacity-45"
                    >
                      <Mic className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="submit"
                      disabled={!recipientChatInput.trim() || recipientAiPending || recordingState !== 'idle'}
                      aria-label="Send recipient command"
                      className="btn-primary w-9 h-9 p-0 shrink-0 rounded-[10px] disabled:opacity-35"
                    >
                      <ArrowUp className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                )}

                {voiceStatusNote && (
                  <div className="mt-1.5 text-[11px] text-[#445C59] flex items-center justify-between gap-2 px-1">
                    <span className="truncate">{voiceStatusNote}</span>
                    <button
                      type="button"
                      onClick={() => setVoiceStatusNote('')}
                      className="text-[#56645C] hover:text-[#0F2321] shrink-0"
                    >
                      Dismiss
                    </button>
                  </div>
                )}
              </form>
            </section>
          )}
        </div>

        {!recipientAiOpen && (
          <div className="fixed bottom-5 right-5 z-40 flex flex-col items-end gap-2.5">
            {!recipientPopupDismissed && (
              <div className="relative max-w-[280px] rounded-2xl border border-[#A6CBC4] bg-white shadow-xl px-4 py-3 pr-8 text-[13px] leading-[18px] text-[#0F2321] anim-rise">
                <button
                  type="button"
                  onClick={() => setRecipientPopupDismissed(true)}
                  aria-label="Dismiss assistant tip"
                  className="absolute top-2 right-2 w-5 h-5 rounded-full flex items-center justify-center text-[#56645C] hover:bg-[#EEF4F2] hover:text-[#0F2321]"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setRecipientAiOpen(true)}
                  className="text-left font-medium text-[#074742] hover:underline"
                >
                  {popupPromptText}
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setRecipientAiOpen(true)}
              aria-label="Open AI recipient selection assistant"
              className="w-14 h-14 rounded-full bg-gradient-to-br from-[#094D47] via-[#063834] to-[#02211F] text-white shadow-[0_14px_30px_-8px_rgba(7,71,66,0.55)] hover:scale-105 active:scale-95 transition-transform flex items-center justify-center relative border border-white/20"
            >
              <MessageSquare className="w-6 h-6" aria-hidden="true" />
              <span className="absolute -top-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-[#5EEAD4] border-2 border-[#EEF4F2]" />
            </button>
          </div>
        )}
      </div>
    );
  }

  // STEP 4: Review, Send Now, or Schedule
  const stats = audienceValidation?.audienceStats;
  const hasExclusions =
    stats &&
    (stats.excludedOptOutCount > 0 ||
      stats.excludedInactiveCount > 0 ||
      stats.excludedInvalidPhoneCount > 0 ||
      stats.duplicatePhoneCollapsedCount > 0);

  return (
    <div>
      {workspaceHeader}
      {metaApprovalBanner}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6 items-start">
        {messageColumn}

        <section aria-labelledby="review-title" className="ops-card flex flex-col">
          <div className="p-5 md:p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 id="review-title" className="section-title">
                Review and send
              </h2>
              <button type="button" onClick={() => patchDraft({ step: 'recipients' })} className="btn-secondary h-9 px-4 text-[13px]">
                Change recipients
              </button>
            </div>

            <div className="rounded-2xl border border-[#CDDDD9] bg-white shadow-md p-5 space-y-4">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-[15px] text-[#445C59]">Unique WhatsApp destinations</span>
                <span className="text-[32px] leading-[38px] font-semibold text-[#074742] tabular-nums">
                  {stats?.uniqueDestinationCount ?? draft.selectedEmployeeIds.length}
                </span>
              </div>

              {hasExclusions && stats && (
                <div className="text-[13px] text-[#56645C] pt-3 border-t border-[#DCE3DD] space-y-1 tabular-nums">
                  {stats.excludedOptOutCount > 0 && <div>Excluded opted-out staff: {stats.excludedOptOutCount}</div>}
                  {stats.excludedInactiveCount > 0 && <div>Excluded inactive staff: {stats.excludedInactiveCount}</div>}
                  {stats.excludedInvalidPhoneCount > 0 && (
                    <div>Excluded invalid WhatsApp numbers: {stats.excludedInvalidPhoneCount}</div>
                  )}
                  {stats.duplicatePhoneCollapsedCount > 0 && (
                    <div>Deduplicated shared phone numbers: {stats.duplicatePhoneCollapsedCount}</div>
                  )}
                </div>
              )}

              {audienceValidation && audienceValidation.departmentSnapshot.length > 0 && (
                <div className="pt-3 border-t border-[#DCE3DD]">
                  <div className="text-[13px] font-medium text-[#56645C] mb-2">Department breakdown</div>
                  <div className="flex flex-wrap gap-1.5">
                    {audienceValidation.departmentSnapshot.map((d) => (
                      <span key={d.department} className="px-3 py-1 rounded-full bg-white border border-[#DCE3DD] text-[13px] text-[#18251F] tabular-nums">
                        {d.department}: {d.recipientCount}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <fieldset className="space-y-3">
              <legend className="text-[15px] font-semibold text-[#18251F] mb-3">Delivery schedule</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(['now', 'schedule'] as const).map((mode) => (
                  <label
                    key={mode}
                    className={`flex items-center gap-3 p-4 rounded-xl border shadow-md cursor-pointer transition-all ${sendMode === mode ? 'border-[#074742] bg-[#E2F0ED]/70' : 'border-[#CDDDD9] bg-white hover:bg-[#EEF4F2]'
                      }`}
                  >
                    <input
                      type="radio"
                      name="sendMode"
                      checked={sendMode === mode}
                      onChange={() => setSendMode(mode)}
                      className="w-4 h-4 accent-[#074742]"
                    />
                    <span className="text-[15px] font-medium text-[#0F2321]">{mode === 'now' ? 'Send now' : 'Schedule'}</span>
                  </label>
                ))}
              </div>

              {sendMode === 'schedule' && (
                <div className="p-4 rounded-xl border border-[#D8E3E0] bg-white shadow-md grid grid-cols-1 sm:grid-cols-3 gap-3 items-end anim-rise">
                  <div>
                    <label htmlFor="sched-date" className="block text-[13px] font-medium text-[#56645C] mb-1.5">
                      Date
                    </label>
                    <input
                      id="sched-date"
                      type="date"
                      value={schedDate}
                      onChange={(e) => setSchedDate(e.target.value)}
                      className="field w-full h-11 px-3 text-[14px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="sched-time" className="block text-[13px] font-medium text-[#56645C] mb-1.5">
                      Time
                    </label>
                    <input
                      id="sched-time"
                      type="time"
                      value={schedTime}
                      onChange={(e) => setSchedTime(e.target.value)}
                      className="field w-full h-11 px-3 text-[14px]"
                    />
                  </div>
                  <div>
                    <div className="text-[13px] font-medium text-[#56645C] mb-1.5">Timezone</div>
                    <div className="h-11 px-3 rounded-[8px] border border-[#DCE3DD] bg-white flex items-center text-[14px] text-[#56645C]">
                      Asia/Kolkata (IST)
                    </div>
                  </div>
                </div>
              )}
            </fieldset>

            {/* WhatsApp Meta Approval & Queueing Status */}
            <div
              className={`rounded-2xl border shadow-md p-4 flex flex-wrap items-center justify-between gap-3 ${isTmplApproved
                  ? 'border-[#A6CBC4] bg-[#E2F0ED]/70'
                  : isTmplRejected
                    ? 'border-[#EBC7C7] bg-[#FDF0F0]'
                    : draft.providerTemplateName
                      ? 'border-[#E5C998] bg-[#FEF7EC]'
                      : 'border-[#CDDDD9] bg-[#F7FAF9]'
                }`}
            >
              <div className="flex items-start gap-3">
                <span
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${isTmplApproved
                      ? 'bg-gradient-to-br from-[#094D47] to-[#032623] text-[#5EEAD4]'
                      : isTmplRejected
                        ? 'bg-white text-[#B43838] border border-[#EBC7C7]'
                        : draft.providerTemplateName
                          ? 'bg-white text-[#9A5B13] border border-[#E9CA92]'
                          : 'bg-[#E2F0ED] text-[#074742] border border-[#CDDDD9]'
                    }`}
                >
                  {isTmplApproved ? (
                    <CheckCircle2 className="w-4.5 h-4.5" aria-hidden="true" />
                  ) : (
                    <Clock className={`w-4.5 h-4.5 ${draft.providerTemplateName ? 'animate-pulse' : ''}`} aria-hidden="true" />
                  )}
                </span>
                <div>
                  <div className="text-[14px] font-semibold text-[#0F2321]">
                    {isTmplApproved
                      ? 'WhatsApp template approved by Meta — ready to send'
                      : isTmplRejected
                        ? 'Meta rejected this WhatsApp template'
                        : draft.providerTemplateName
                          ? 'Meta template review in progress — you can still start now'
                          : 'Ready to submit to Meta for approval'}
                  </div>
                  <div className="text-[12.5px] text-[#445C59] mt-0.5 tabular-nums">
                    {isTmplApproved
                      ? `Template ${draft.providerTemplateName || ''} is approved. Confirm recipient count and schedule to send.`
                      : isTmplRejected
                        ? draft.templateRejectionReason || 'Revise the message before submitting.'
                        : draft.providerTemplateName
                          ? 'Clicking start queues the campaign on the server now and automatically dispatches to selected recipients once Meta approves — even if you close Chrome.'
                          : 'Your template will be submitted to Meta for WhatsApp approval when you click "Start the campaign" — use Back to edit if you want any changes first.'}
                  </div>
                </div>
              </div>
              <span
                className={`px-3 py-1 rounded-full text-[12px] font-semibold border shadow-xs ${isTmplApproved
                    ? 'bg-white text-[#074742] border-[#A6CBC4]'
                    : isTmplRejected
                      ? 'bg-white text-[#B43838] border-[#EBC7C7]'
                      : draft.providerTemplateName
                        ? 'bg-white text-[#9A5B13] border-[#E9CA92]'
                        : 'bg-white text-[#074742] border-[#CDDDD9]'
                  }`}
              >
                {isTmplApproved ? 'Approved' : isTmplRejected ? 'Rejected' : draft.providerTemplateName ? 'Pending Meta' : 'Not submitted'}
              </span>
            </div>

            {confirmError && (
              <div role="alert" className="text-[14px] text-[#A73535]">
                {confirmError}
              </div>
            )}
          </div>

          <div className="sticky bottom-0 z-20 px-5 py-4 md:px-6 bg-white/95 border-t border-[#DCE3DD] rounded-b-[12px] flex justify-end">
            <button
              type="button"
              disabled={confirming || isTmplRejected || (stats?.uniqueDestinationCount ?? 0) === 0}
              onClick={handleConfirmRun}
              className="btn-primary h-[44px] w-full sm:w-auto px-7 text-[14px] disabled:opacity-45"
            >
              {confirming ? 'Starting campaign…' : 'Start the campaign'}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

/* ───────────────────────────── Pieces ───────────────────────────── */

const STEPS = ['Message', 'Recipients', 'Review'] as const;

function StepIndicator({ current }: { current: number }) {
  return (
    <ol className="hidden md:flex items-center gap-1.5 text-[13px]" aria-label="Campaign steps">
      {STEPS.map((label, i) => {
        const state = i < current ? 'done' : i === current ? 'current' : 'todo';
        return (
          <li key={label} className="flex items-center gap-1.5" aria-current={state === 'current' ? 'step' : undefined}>
            {i > 0 && <span className="w-5 h-px bg-[#DCE3DD]" aria-hidden="true" />}
            <span
              className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full font-medium shadow-xs ${state === 'current'
                  ? 'bg-[#E2F0ED] text-[#074742] border border-[#A6CBC4]'
                  : state === 'done'
                    ? 'text-[#0F2321]'
                    : 'text-[#445C59]'
                }`}
            >
              {state === 'done' && <Check className="w-3.5 h-3.5 text-[#074742]" aria-hidden="true" />}
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function VersionHistory({
  versions,
  draft,
  restoringVersion,
  onSelect,
}: {
  versions: DraftVersionSnapshot[];
  draft: CampaignDraft;
  restoringVersion: number | null;
  onSelect: (versionNumber: number) => Promise<void>;
}) {
  const pageSize = 3;
  const lastPage = Math.max(0, Math.ceil(versions.length / pageSize) - 1);
  const [selectedPage, setSelectedPage] = useState(0);
  const page = Math.min(selectedPage, lastPage);
  const pageVersions = versions.slice(page * pageSize, (page + 1) * pageSize);

  return (
    <>
      <div
        role="group"
        aria-label="Previous template versions"
        className="grid grid-cols-3 gap-2.5"
      >
        {pageVersions.map((v) => {
          const isActive =
            (v.prefix || '') === (draft.prefix || '') &&
            v.heading === draft.heading &&
            v.body === draft.body &&
            v.footer === draft.footer;
          const busy = restoringVersion === v.versionNumber;
          return (
            <button
              key={v.versionNumber}
              type="button"
              disabled={restoringVersion !== null}
              onClick={() => void onSelect(v.versionNumber)}
              className={`min-w-0 text-left rounded-xl border p-3 bg-white shadow-sm hover:border-[#074742] hover:shadow-md transition-all flex flex-col justify-between gap-2 cursor-pointer disabled:opacity-60 ${isActive ? 'border-[#074742] ring-2 ring-[#074742]/20 bg-[#E2F0ED]/35' : 'border-[#D8E3E0]'
                }`}
            >
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#EEF4F2] text-[#074742] tabular-nums">
                    v{v.versionNumber}
                  </span>
                  <span className="text-[10.5px] font-medium text-[#56645C] truncate">
                    {busy ? 'Loading…' : isActive ? 'Active in preview' : v.source.replace('_', ' ')}
                  </span>
                </div>
                {v.prefix && (
                  <div className="text-[12.5px] text-[#074742] truncate"><MessageText text={v.prefix} boldByDefault /></div>
                )}
                {v.heading && (
                  <div className="text-[13px] text-[#18251F] line-clamp-1"><MessageText text={v.heading} boldByDefault /></div>
                )}
                <p className="text-[12px] leading-[17px] text-[#445C59] line-clamp-4 whitespace-pre-wrap break-words">
                  <MessageText text={v.body} />
                </p>
              </div>
              {v.footer && (
                <div className="text-[11px] text-[#56645C] pt-1.5 border-t border-[#EBF0EB] truncate">
                  <MessageText text={v.footer} />
                </div>
              )}
            </button>
          );
        })}
      </div>
      <nav aria-label="Template version pages" className="flex justify-end gap-2">
        <button
          type="button"
          aria-label="Previous version page"
          className="btn-secondary size-11"
          disabled={page === 0}
          onClick={() => setSelectedPage(page - 1)}
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Next version page"
          className="btn-secondary size-11"
          disabled={page === lastPage}
          onClick={() => setSelectedPage(page + 1)}
        >
          <ArrowRight className="size-4" aria-hidden="true" />
        </button>
        <span className="sr-only" aria-live="polite">Page {page + 1} of {lastPage + 1}</span>
      </nav>
    </>
  );
}

function ChatRow({
  role,
  userInitials = 'AD',
  voiceTag,
  children,
}: {
  role: 'user' | 'assistant';
  userInitials?: string;
  voiceTag?: string;
  children: ReactNode;
}) {
  const isUser = role === 'user';
  return (
    <div className={`flex items-start gap-2.5 md:gap-3.5 anim-rise ${isUser ? 'justify-end' : 'justify-start'}`}>
      {isUser ? (
        <>
          <div className="min-w-0 flex-1 flex flex-col items-end gap-1.5">
            <span className="text-[11px] font-medium text-[#56645C] pr-0.5 select-none inline-flex items-center gap-1">
              {voiceTag && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded bg-[#E2F0ED] text-[#074742] text-[10px] font-semibold">
                  <Mic className="w-2.5 h-2.5" aria-hidden="true" />
                  {voiceTag}
                </span>
              )}
              You
            </span>
            <span className="sr-only">You said:</span>
            {children}
          </div>
          <span
            className="w-8 h-8 md:w-9 md:h-9 rounded-full bg-[#E2F0ED] border border-[#9ECAC1] shadow-sm text-[#074742] text-[11.5px] font-bold flex items-center justify-center shrink-0 mt-4"
            aria-hidden="true"
          >
            {userInitials || <UserRound className="w-4 h-4" strokeWidth={1.8} />}
          </span>
        </>
      ) : (
        <>
          <span
            className="w-8 h-8 md:w-9 md:h-9 rounded-full bg-gradient-to-br from-[#094D47] via-[#063834] to-[#02211F] text-[#5EEAD4] shadow-md flex items-center justify-center shrink-0 mt-4"
            aria-hidden="true"
          >
            <Sparkles className="w-4 h-4" strokeWidth={1.8} />
          </span>
          <div className="min-w-0 flex-1 flex flex-col items-start gap-2">
            <span className="text-[11px] font-medium text-[#56645C] pl-0.5 select-none">MAPIMS Assistant</span>
            <span className="sr-only">Assistant:</span>
            {children}
          </div>
        </>
      )}
    </div>
  );
}

function AssistantReply({ content }: { content: string }) {
  return content.split(/\n\s*\n/).map((paragraph, index) => (
    <Bubble key={index} role="assistant">{paragraph}</Bubble>
  ));
}

function Bubble({ role, children }: { role: 'user' | 'assistant'; children: ReactNode }) {
  const isUser = role === 'user';
  return (
    <div
      className={`max-w-[min(86%,560px)] rounded-2xl px-4 py-2.5 text-[14.5px] leading-[21px] whitespace-pre-wrap break-words shadow-sm ${isUser
          ? 'rounded-tr-[4px] bg-gradient-to-br from-[#094D47] via-[#074742] to-[#032623] text-white border border-[#053632] shadow-md'
          : 'rounded-tl-[4px] bg-white border border-[#DCE3DD] text-[#162624]'
        }`}
    >
      {children}
    </div>
  );
}

/** Below 1024px the approved message collapses to a summary that can expand to the phone. */
function CompactMessage({ message, onEdit }: { message: MessageParts; onEdit?: () => void }) {
  const [open, setOpen] = useState(false);
  const { heading, body } = resolveMessage(message);
  return (
    <div className="lg:hidden ops-card p-3.5 mb-1 space-y-2.5">
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] text-[#18251F] truncate"><MessageText text={heading || 'Campaign message'} boldByDefault /></div>
          <p className="text-[13.5px] text-[#56645C] line-clamp-2 mt-0.5 whitespace-pre-wrap"><MessageText text={body} /></p>
        </div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((p) => !p)}
          className="btn-secondary h-8 px-2.5 text-[12.5px] shrink-0"
        >
          {open ? 'Hide' : 'Expand'}
          {open ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
        </button>
      </div>
      {onEdit && (
        <div className="flex items-center justify-end pt-2 border-t border-[#EBF0EB]">
          <button type="button" onClick={onEdit} aria-label="Back to edit" className="btn-secondary h-8 px-3 text-[12.5px]">
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            Back to edit
          </button>
        </div>
      )}
      {open && (
        <div className="pt-2 flex flex-col items-center gap-3 anim-rise">
          <PhoneFrame message={message} />
        </div>
      )}
    </div>
  );
}
