import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Pencil,
  RotateCcw,
  Search,
  Sparkles,
  UserRound,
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

function formatIstPreviewFromInputs(dateStr: string, timeStr: string): string {
  if (!dateStr || !timeStr) return 'scheduled time';
  const dt = new Date(`${dateStr}T${timeStr}:00+05:30`);
  if (Number.isNaN(dt.getTime())) return 'scheduled time';
  const day = dt.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
  const time = dt
    .toLocaleTimeString('en-IN', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    })
    .toUpperCase();
  return `${day}, ${time} IST`;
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
  const idempotencyKeyRef = useRef<string>(`idem_${crypto.randomUUID()}`);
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

  // Auto-scroll chat
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [draft?.chatMessages.length, aiPending, idlePromptCount]);

  const isChatStep = draft?.step === 'chat' || draft?.step === 'preview';
  const hasComposerInput = Boolean(composerText.trim());
  useEffect(() => {
    setIdlePromptCount(0);
    if (!isChatStep || aiPending || editing || hasComposerInput) return;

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

  // Reset pagination on filter changes
  useEffect(() => {
    setPage(1);
  }, [search, departments, designations]);

  // Load directory rows when in recipients step
  useEffect(() => {
    if (!draft || draft.step !== 'recipients') return;
    let active = true;
    async function loadEmps() {
      setLoadingEmployees(true);
      try {
        const qs = new URLSearchParams();
        qs.set('page', String(page));
        qs.set('pageSize', '50');
        if (search.trim()) qs.set('search', search.trim());
        if (departments.length > 0) qs.set('departments', departments.join(','));
        if (designations.length > 0) qs.set('designations', designations.join(','));

        const res = await apiFetch<{
          items: EmployeeRecord[];
          pagination: { totalMatching: number; totalPages: number };
          facets: { departments: string[]; designations: string[] };
        }>(`/employees?${qs.toString()}`);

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
  }, [draft?.step, page, search, departments, designations]);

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
    Boolean(draft && (draft.step === 'recipients' || draft.step === 'review') && draft.body.trim()) &&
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
        action: 'draft' | 'question' | 'advance_to_recipients' | 'show_versions' | 'restore_version';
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

      const stepChanged = res.draft.step !== draft.step;
      if (stepChanged) {
        withViewTransition(() => setDraft(res.draft));
      } else {
        setDraft(res.draft);
      }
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

  const scheduleLabel = useMemo(() => {
    if (sendMode === 'now') {
      const count = audienceValidation?.audienceStats.uniqueDestinationCount ?? eligibleSelectedCount;
      return `Send to ${count} recipients`;
    }
    return `Schedule for ${formatIstPreviewFromInputs(schedDate, schedTime)}`;
  }, [sendMode, audienceValidation, eligibleSelectedCount, schedDate, schedTime]);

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
              onClick={() => navigate(`/reports?campaignId=${encodeURIComponent(confirmedRun.campaignId)}`)}
              className="btn-secondary h-11 px-5 text-[15px]"
            >
              View live report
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
          <ChatRow key={msg.id} role={msg.role} userInitials={userInitials}>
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
            ) : msg.role === 'assistant' && idx === lastAssistantIdx && hasDraftMessage && draft.awaitingConfirmation ? (
              <>
                <Bubble role="assistant">Your draft is ready.</Bubble>
                <div className="max-w-[min(100%,560px)] w-full">{draftCard}</div>
                <AssistantReply content={msg.content} />
              </>
            ) : (
              msg.role === 'assistant'
                ? <AssistantReply content={msg.content} />
                : <Bubble role="user">{msg.content}</Bubble>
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
              hasDraftMessage
                ? 'Refine message or reply OK…'
                : 'Describe your announcement…'
            }
            className="field-bare flex-1 min-w-0 bg-transparent resize-none py-2 text-[14.5px] leading-[21px] text-[#18251F] max-h-[160px]"
          />
          <button
            type="submit"
            aria-label="Send"
            disabled={aiPending || !composerText.trim()}
            className="btn-primary w-10 h-10 shrink-0 disabled:opacity-45"
          >
            <ArrowUp className="w-[18px] h-[18px]" aria-hidden="true" />
          </button>
        </div>

        {canContinue && (
          <div className="flex justify-end mt-3">
            <button
              type="button"
              onClick={goToRecipients}
              disabled={advancingToRecipients}
              className="btn-primary h-[44px] px-5 text-[14px] w-full sm:w-auto disabled:opacity-60"
            >
              {advancingToRecipients ? 'Submitting to Meta…' : 'Continue to recipients'}
              <ArrowRight className="w-[17px] h-[17px]" aria-hidden="true" />
            </button>
          </div>
        )}
      </form>
    </section>
  );

  // STEP 1: Initial Chat-Only View (before any draft exists)
  if (draft.step === 'chat' && !hasDraftMessage) {
    return (
      <div>
        {workspaceHeader}
        <div className="max-w-[760px] mx-auto anim-rise">
          {chatPanel(`h-[calc(100dvh-170px)] min-h-[320px] ${workspaceHeight}`)}
        </div>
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
            {chatPanel(`h-[calc(100dvh-226px)] min-h-[320px] ${workspaceHeight}`)}
          </div>

          <div
            id="ws-panel-preview"
            className={`${mobileTab === 'chat' ? 'hidden lg:flex' : 'flex'} panel-transition`}
          >
            <PreviewStage
              message={message}
              sheenKey={draft.draftId}
              className={`w-full h-[calc(100dvh-226px)] min-h-[560px] ${workspaceHeight}`}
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
                  {advancingToRecipients ? 'Submitting to Meta…' : 'Continue to recipients'}
                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </PreviewStage>
          </div>
        </div>
      </div>
    );
  }

  const messageColumn = (
    <div className="lg:sticky lg:top-[84px] panel-transition">
      <div className="hidden lg:block">
        <PreviewStage message={message} className={workspaceHeight}>
          {draft.step === 'recipients' && !draft.isMessageLocked && (
            <button type="button" onClick={() => patchDraft({ step: 'preview' })} className="btn-secondary h-[44px] px-5 text-[14px]">
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              Back to edit
            </button>
          )}
        </PreviewStage>
      </div>
      <CompactMessage
        message={message}
        onEdit={draft.step === 'recipients' && !draft.isMessageLocked ? () => patchDraft({ step: 'preview' }) : undefined}
      />
    </div>
  );

  // STEP 3: Recipient Selection (40% Phone Left, 60% Employee Picker Right)
  if (draft.step === 'recipients') {
    const selectedSet = new Set(draft.selectedEmployeeIds);
    const outsideCount = audienceValidation?.outsideFilterCount ?? 0;

    return (
      <div>
        {workspaceHeader}
        {metaApprovalBanner}

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-6 items-start">
          {messageColumn}

          <section aria-labelledby="recipients-title" className="ops-card flex flex-col">
            <div className="p-5 md:p-6 space-y-4 border-b border-[#DCE3DD]">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 id="recipients-title" className="section-title">
                  Select recipients
                </h2>
                <span className="px-3.5 py-1 rounded-full bg-[#E2F0ED] border border-[#A6CBC4] shadow-xs text-[13px] font-semibold text-[#074742] tabular-nums">
                  {draft.selectedEmployeeIds.length} selected
                </span>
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
                    onClick={handleClearSelection}
                    className="h-8 px-3 rounded-[8px] text-[13px] font-medium text-[#56645C] hover:text-[#A73535] hover:bg-[#FBEFEF] transition-colors"
                  >
                    Clear selection
                  </button>
                </div>
                {outsideCount > 0 && (
                  <span className="text-[12px] text-[#56645C] tabular-nums">{outsideCount} selected outside current filter</span>
                )}
              </div>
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
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EBF0EB] bg-white">
                  {loadingEmployees ? (
                    <tr>
                      <td colSpan={5} className="py-10 text-center text-[#56645C]">
                        Loading directory…
                      </td>
                    </tr>
                  ) : employees.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-10 text-center text-[#56645C]">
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
        </div>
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
                    : 'border-[#E5C998] bg-[#FEF7EC]'
                }`}
            >
              <div className="flex items-start gap-3">
                <span
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${isTmplApproved
                      ? 'bg-gradient-to-br from-[#094D47] to-[#032623] text-[#5EEAD4]'
                      : isTmplRejected
                        ? 'bg-white text-[#B43838] border border-[#EBC7C7]'
                        : 'bg-white text-[#9A5B13] border border-[#E9CA92]'
                    }`}
                >
                  {isTmplApproved ? (
                    <CheckCircle2 className="w-4.5 h-4.5" aria-hidden="true" />
                  ) : (
                    <Clock className="w-4.5 h-4.5 animate-pulse" aria-hidden="true" />
                  )}
                </span>
                <div>
                  <div className="text-[14px] font-semibold text-[#0F2321]">
                    {isTmplApproved
                      ? 'WhatsApp template approved by Meta — ready to send'
                      : isTmplRejected
                        ? 'Meta rejected this WhatsApp template'
                        : 'Meta template review in progress — you can still start now'}
                  </div>
                  <div className="text-[12.5px] text-[#445C59] mt-0.5 tabular-nums">
                    {isTmplApproved
                      ? `Template ${draft.providerTemplateName || ''} is approved. Confirm recipient count and schedule to send.`
                      : isTmplRejected
                        ? draft.templateRejectionReason || 'Revise the message before submitting.'
                        : 'Clicking send queues the campaign on the server now and automatically dispatches to selected recipients once Meta approves — even if you close Chrome.'}
                  </div>
                </div>
              </div>
              <span
                className={`px-3 py-1 rounded-full text-[12px] font-semibold border shadow-xs ${isTmplApproved
                    ? 'bg-white text-[#074742] border-[#A6CBC4]'
                    : isTmplRejected
                      ? 'bg-white text-[#B43838] border-[#EBC7C7]'
                      : 'bg-white text-[#9A5B13] border-[#E9CA92]'
                  }`}
              >
                {isTmplApproved ? 'Approved' : isTmplRejected ? 'Rejected' : 'Pending Meta'}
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
              {confirming
                ? 'Confirming…'
                : isTmplPending && sendMode === 'now'
                  ? `Start & send on Meta approval (${stats?.uniqueDestinationCount ?? draft.selectedEmployeeIds.length} ${(stats?.uniqueDestinationCount ?? draft.selectedEmployeeIds.length) === 1 ? 'recipient' : 'recipients'})`
                  : scheduleLabel}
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
  const lastPage = Math.ceil(versions.length / pageSize) - 1;
  const [selectedPage, setSelectedPage] = useState(lastPage);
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
  children,
}: {
  role: 'user' | 'assistant';
  userInitials?: string;
  children: ReactNode;
}) {
  const isUser = role === 'user';
  return (
    <div className={`flex items-start gap-2.5 md:gap-3.5 anim-rise ${isUser ? 'justify-end' : 'justify-start'}`}>
      {isUser ? (
        <>
          <div className="min-w-0 flex-1 flex flex-col items-end gap-1.5">
            <span className="text-[11px] font-medium text-[#56645C] pr-0.5 select-none">You</span>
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
