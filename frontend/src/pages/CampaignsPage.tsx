import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Calendar, Info, Plus, Search, Trash2, Users, X } from 'lucide-react';
import { apiFetch } from '../api/client';
import { CampaignDetail, CampaignListItem } from '../types';

function statusTone(status: string) {
  switch (status) {
    case 'Completed':
      return {
        pill: 'bg-[#E2F0ED] text-[#074742] border-[#A6CBC4]',
        stripe: 'bg-gradient-to-b from-[#094D47] via-[#063834] to-[#02211F]',
        dot: 'bg-[#074742]',
      };
    case 'Sending':
    case 'Queued':
      return {
        pill: 'bg-[#EFF6FF] text-[#1D4ED8] border-[#BFDBFE]',
        stripe: 'bg-[#2563EB]',
        dot: 'bg-[#2563EB]',
      };
    case 'Scheduled':
      return {
        pill: 'bg-[#F5F3FF] text-[#6D28D9] border-[#DDD6FE]',
        stripe: 'bg-[#6D28D9]',
        dot: 'bg-[#6D28D9]',
      };
    case 'Needs attention':
      return {
        pill: 'bg-[#FBEFEF] text-[#A73535] border-[#EBC7C7]',
        stripe: 'bg-[#A73535]',
        dot: 'bg-[#A73535]',
      };
    case 'Partially failed':
      return {
        pill: 'bg-[#FEF7EC] text-[#9A5B13] border-[#F3D9B1]',
        stripe: 'bg-[#D97706]',
        dot: 'bg-[#D97706]',
      };
    default:
      return {
        pill: 'bg-[#F1F4F0] text-[#56645C] border-[#DCE3DD]',
        stripe: 'bg-[#8A968F]',
        dot: 'bg-[#8A968F]',
      };
  }
}

export function CampaignsPage() {
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState<CampaignListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [deletionNotice, setDeletionNotice] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);

  const [statusFilter, setStatusFilter] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState('');

  // Drawer state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      try {
        const res = await apiFetch<{ items: CampaignListItem[] }>('/campaigns');
        if (active) setCampaigns(res.items);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load campaigns.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, []);

  async function handleStartNew() {
    if (creating) return;
    setCreating(true);
    try {
      const res = await apiFetch<{ draft: { draftId: string } }>('/drafts', {
        method: 'POST',
        body: JSON.stringify({ mode: 'new' }),
      });
      navigate(`/campaigns/draft/${res.draft.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start campaign.');
      setCreating(false);
    }
  }

  async function handleDelete(item: CampaignListItem) {
    if (deleting || !window.confirm(`Delete “${item.title}” and its unused WATI templates created by this app? Past delivery records are kept.`)) return;

    setDeleting(item.campaignId);
    setError('');
    setDeletionNotice('');
    try {
      const { retainedTemplates } = await apiFetch<{ retainedTemplates?: number }>(
        `/campaigns/${encodeURIComponent(item.campaignId)}`, { method: 'DELETE' },
      );
      if (retainedTemplates) {
        setDeletionNotice('Campaign deleted. Shared or externally managed templates were kept in WATI.');
      }
      setCampaigns((current) => current.filter((campaign) => campaign.campaignId !== item.campaignId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete the campaign.');
    } finally {
      setDeleting(null);
    }
  }

  async function openDrawer(campaignId: string) {
    setDrawerOpen(true);
    setDetailLoading(true);
    setDetail(null);
    try {
      const res = await apiFetch<{ campaign: CampaignDetail }>(`/campaigns/${campaignId}`);
      setDetail(res.campaign);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load campaign details.');
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleUseAgain(campaignId: string, runId?: string, clearRecipients = false) {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await apiFetch<{ draft: { draftId: string } }>('/drafts', {
        method: 'POST',
        body: JSON.stringify({
          mode: 'use_again',
          sourceCampaignId: campaignId,
          sourceRunId: runId,
          clearRecipients,
        }),
      });
      navigate(`/campaigns/draft/${res.draft.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reuse campaign.');
    } finally {
      setActionBusy(false);
    }
  }

  async function handleDuplicateAndEdit(campaignId: string, runId?: string) {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      const res = await apiFetch<{ draft: { draftId: string } }>('/drafts', {
        method: 'POST',
        body: JSON.stringify({ mode: 'duplicate', sourceCampaignId: campaignId, sourceRunId: runId }),
      });
      navigate(`/campaigns/draft/${res.draft.draftId}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to duplicate campaign.');
    } finally {
      setActionBusy(false);
    }
  }

  const filterTabs = ['All', 'Draft', 'Scheduled', 'Completed', 'Partially failed', 'Needs attention'];
  const filteredCampaigns = campaigns.filter((c) => {
    const matchesStatus =
      statusFilter === 'All' ||
      (statusFilter === 'Scheduled'
        ? c.status === 'Scheduled' || c.status === 'Queued' || c.status === 'Sending'
        : c.status === statusFilter);
    const q = searchQuery.trim().toLowerCase();
    const matchesQuery = !q || c.title.toLowerCase().includes(q);
    return matchesStatus && matchesQuery;
  });

  const latestRun = detail?.runs?.[0];

  return (
    <div className="space-y-6">
      {/* Section 1: Title + One Prominent Start New Campaign Action */}
      <section className="flex flex-wrap items-center justify-between gap-4 pb-2 border-b border-[#E3E8E4]">
        <div>
          <h1 className="page-title">Campaigns</h1>
          <p className="text-[14px] text-[#56645C] mt-1">
            Staff announcement drafts, active dispatches, and previous runs.
          </p>
        </div>

        <button
          type="button"
          onClick={handleStartNew}
          disabled={creating}
          className="btn-primary h-[44px] px-5 text-[14px] w-full sm:w-auto disabled:opacity-60"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          {creating ? 'Creating draft…' : 'Start new campaign'}
        </button>
      </section>

      {error && (
        <div
          role="alert"
          className="text-[13.5px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[10px] p-4"
        >
          {error}
        </div>
      )}

      {deletionNotice && (
        <p role="status" className="ops-card p-4 text-sm text-[#445C59]">{deletionNotice}</p>
      )}

      {/* Compact filter bar for scanning */}
      <section className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter campaigns by status">
          {filterTabs.map((tab) => {
            const active = statusFilter === tab;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setStatusFilter(tab)}
                aria-pressed={active}
                className={`h-9 px-3.5 rounded-xl text-[13px] font-medium transition-all ${
                  active
                    ? 'bg-gradient-to-r from-[#0B554F] via-[#063834] to-[#032220] text-white shadow-md'
                    : 'bg-white text-[#445C59] border border-[#CDDDD9] shadow-xs hover:text-[#0F2321] hover:border-[#7DB8B0]'
                }`}
              >
                {tab}
              </button>
            );
          })}
        </div>

        <div className="relative w-full sm:w-[260px]">
          <Search className="w-4 h-4 text-[#56645C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter by campaign title…"
            aria-label="Filter by campaign title"
            className="field w-full h-9 pl-9 pr-3 text-[13px]"
          />
        </div>
      </section>

      {/* Section 2: Compact campaign cards (title, recent date, recipient count, status, info icon; zero message bodies/counts) */}
      <section aria-label="Campaign list">
        {loading ? (
          <div className="ops-card p-6 text-[14px] text-[#56645C]">Loading campaigns…</div>
        ) : filteredCampaigns.length === 0 ? (
          <div className="ops-card p-8 text-center space-y-2">
            <p className="text-[15px] font-medium text-[#18251F]">No campaigns match the current view</p>
            <p className="text-[13px] text-[#56645C]">
              Start a new campaign or switch filters above to see earlier announcements.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {filteredCampaigns.map((item) => {
              const tone = statusTone(item.status);
              return (
                <article
                  key={item.campaignId}
                  className="ops-card-interactive relative overflow-hidden pl-5 pr-4 py-4 flex flex-col justify-between gap-3.5"
                >
                  <span
                    aria-hidden="true"
                    className={`absolute left-0 top-0 bottom-0 w-[4px] ${tone.stripe}`}
                  />

                  <div className="flex items-start justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => openDrawer(item.campaignId)}
                      className="text-left text-[15px] leading-[21px] font-semibold text-[#0F2321] hover:text-[#074742] transition-colors line-clamp-1"
                    >
                      {item.title}
                    </button>

                    <div className="flex shrink-0 gap-1">
                      <button
                        type="button"
                        onClick={() => openDrawer(item.campaignId)}
                        aria-label={`Campaign details for ${item.title}`}
                        className="w-8 h-8 rounded-xl flex items-center justify-center text-[#445C59] hover:text-[#074742] hover:bg-[#E2F0ED] transition-colors shrink-0 -mt-1 -mr-1"
                      >
                        <Info className="w-[17px] h-[17px]" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(item)}
                        disabled={!item.canDelete || deleting !== null}
                        aria-label={deleting === item.campaignId ? `Deleting ${item.title}` : `Delete ${item.title}`}
                        title={item.canDelete ? 'Delete campaign' : 'Campaign has an active run'}
                        className="size-8 rounded-xl flex items-center justify-center text-[#A73535] hover:bg-[#FBEFEF] disabled:opacity-40"
                      >
                        <Trash2 className="size-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border font-medium ${tone.pill}`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} aria-hidden="true" />
                      {item.status}
                    </span>

                    <div className="flex items-center gap-3 text-[#56645C] tabular-nums">
                      <span className="inline-flex items-center gap-1">
                        <Calendar className="w-3.5 h-3.5 opacity-75" aria-hidden="true" />
                        {item.mostRecentDateIst}
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium text-[#18251F]">
                        <Users className="w-3.5 h-3.5 text-[#56645C]" aria-hidden="true" />
                        {item.recipientCount}
                      </span>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Right Detail Drawer (420px desktop, full-screen sheet mobile) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div
            className="fixed inset-0 bg-[#18251F]/35 backdrop-blur-[1px]"
            onClick={() => setDrawerOpen(false)}
            aria-hidden="true"
          />
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Campaign details"
            className="relative z-10 w-full md:w-[420px] h-full bg-white border-l border-[#D8E3E0] md:rounded-l-2xl shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="h-14 px-5 border-b border-[#DCE3DD] flex items-center justify-between gap-3 shrink-0">
              <h2 className="text-[15.5px] font-semibold text-[#18251F] truncate">
                {detail?.title || 'Campaign details'}
              </h2>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close details"
                className="w-8 h-8 rounded-[8px] flex items-center justify-center text-[#56645C] hover:bg-[#F1F4F0] hover:text-[#18251F]"
              >
                <X className="w-[18px] h-[18px]" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {detailLoading || !detail ? (
                <p className="text-[14px] text-[#56645C]">Loading campaign details…</p>
              ) : (
                <>
                  {/* WhatsApp-styled message preview */}
                  <div>
                    <div className="text-[12.5px] font-semibold uppercase tracking-[0.04em] text-[#56645C] mb-2">
                      Message preview
                    </div>
                    <div className="rounded-2xl bg-[#EFEAE2] border border-[#D8E3E0] shadow-md p-3.5">
                      <div className="bg-white rounded-xl px-3.5 py-2.5 shadow-md space-y-1.5">
                        {detail.messagePreview.prefix && (
                          <div className="text-[13.5px] font-bold text-[#074742]">
                            {detail.messagePreview.prefix}
                          </div>
                        )}
                        {detail.messagePreview.heading && (
                          <div className="text-[13.5px] font-bold text-[#18251F]">
                            {detail.messagePreview.heading}
                          </div>
                        )}
                        <div className="text-[13px] leading-[19px] text-[#18251F] whitespace-pre-wrap">
                          {detail.messagePreview.body || 'No message drafted yet.'}
                        </div>
                        {detail.messagePreview.footer && (
                          <div className="text-[11.5px] text-[#56645C] pt-1 border-t border-[#F0F2F1]">
                            {detail.messagePreview.footer}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Latest Run Metrics & Audience */}
                  {latestRun && (
                    <>
                      {latestRun.status === 'Needs attention' && latestRun.actionableError && (
                        <div className="border border-[#EBC7C7] bg-[#FBEFEF] rounded-[10px] p-3 text-[13px] text-[#A73535]">
                          {latestRun.actionableError}
                        </div>
                      )}

                      <div>
                        <div className="text-[12.5px] font-semibold uppercase tracking-[0.04em] text-[#56645C] mb-2">
                          Delivery metrics
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-[13px]">
                          <div className="rounded-xl border border-[#CDDDD9] bg-white shadow-md p-3.5">
                            <div className="text-[#445C59]">Sent</div>
                            <div className="text-[20px] font-semibold text-[#074742] tabular-nums mt-0.5">
                              {latestRun.metrics.sentCount}
                            </div>
                          </div>
                          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-3.5">
                            <div className="text-[#526663]">Delivered</div>
                            <div className="text-[20px] font-semibold text-[#0D6B63] tabular-nums mt-0.5">
                              {latestRun.metrics.deliveredCount}
                            </div>
                          </div>
                          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-3.5">
                            <div className="text-[#526663]">Read</div>
                            <div className="text-[20px] font-semibold text-[#2563EB] tabular-nums mt-0.5">
                              {latestRun.metrics.readCount}
                            </div>
                          </div>
                          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-3.5">
                            <div className="text-[#526663]">Failed</div>
                            <div className="text-[20px] font-semibold text-[#B43838] tabular-nums mt-0.5">
                              {latestRun.metrics.failedCount}
                            </div>
                          </div>
                          <div className="rounded-xl border border-[#D8E3E0] bg-white shadow-md p-3.5">
                            <div className="text-[#526663]">Replies</div>
                            <div className="text-[20px] font-semibold text-[#6D28D9] tabular-nums mt-0.5">
                              {latestRun.metrics.replyCount}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div>
                        <div className="text-[12.5px] font-semibold uppercase tracking-[0.04em] text-[#56645C] mb-2">
                          Audience snapshot ({latestRun.audienceStats.uniqueDestinationCount} unique)
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {latestRun.departmentSnapshot.map((d) => (
                            <span
                              key={d.department}
                              className="px-2.5 py-1 rounded-[8px] bg-[#F1F4F0] border border-[#DCE3DD] text-[12px] text-[#18251F] tabular-nums"
                            >
                              {d.department}: {d.recipientCount}
                            </span>
                          ))}
                        </div>
                      </div>
                    </>
                  )}

                  {/* Run History */}
                  <div>
                    <div className="text-[12.5px] font-semibold uppercase tracking-[0.04em] text-[#56645C] mb-2">
                      Run history ({detail.runs.length})
                    </div>
                    {detail.runs.length === 0 ? (
                      <div className="text-[13px] text-[#56645C]">Draft has not been dispatched yet.</div>
                    ) : (
                      <div className="space-y-2">
                        {detail.runs.map((r) => {
                          const rTone = statusTone(r.status);
                          return (
                            <div
                              key={r.runId}
                              className="border border-[#D8E3E0] rounded-xl shadow-md p-3.5 text-[13px] space-y-1 bg-white"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span
                                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[12px] font-medium ${rTone.pill}`}
                                >
                                  {r.status}
                                </span>
                                <span className="font-medium text-[#18251F] tabular-nums">
                                  {r.metrics.totalDestinations} recipients
                                </span>
                              </div>
                              <div className="text-[12px] text-[#56645C] tabular-nums pt-0.5">
                                Requested: {r.requestedSendAtIst}
                              </div>
                              <div className="text-[12px] text-[#56645C] tabular-nums">
                                Started: {r.actualStartedAtIst}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            {detail && (
              <div className="p-4 border-t border-[#DCE3DD] bg-[#F7F8F5] space-y-2 shrink-0">
                {detail.actions.canContinueDraft && detail.activeDraftId && (
                  <button
                    type="button"
                    onClick={() => navigate(`/campaigns/draft/${detail.activeDraftId}`)}
                    className="btn-primary w-full h-[44px] text-[14px]"
                  >
                    Continue draft
                  </button>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {detail.actions.canUseAgain && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => handleUseAgain(detail.campaignId, latestRun?.runId, false)}
                      className="btn-primary h-[44px] px-3 text-[13px] disabled:opacity-50"
                    >
                      Use again
                    </button>
                  )}

                  {detail.actions.canDuplicateAndEdit && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => handleDuplicateAndEdit(detail.campaignId, latestRun?.runId)}
                      className="btn-secondary h-[44px] px-3 text-[13px] disabled:opacity-50"
                    >
                      Duplicate and edit
                    </button>
                  )}
                </div>

                {detail.actions.canUseAgain && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => handleUseAgain(detail.campaignId, latestRun?.runId, true)}
                    className="btn-secondary w-full h-10 text-[13px] disabled:opacity-50"
                  >
                    Use template for different recipients
                  </button>
                )}

                {detail.actions.canViewReport && (
                  <button
                    type="button"
                    onClick={() => navigate(`/reports?campaignId=${encodeURIComponent(detail.campaignId)}`)}
                    className="btn-secondary w-full h-10 text-[13px]"
                  >
                    View report
                  </button>
                )}
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
