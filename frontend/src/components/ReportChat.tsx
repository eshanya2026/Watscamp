import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, ChevronDown, Download, Loader2, SquarePen, X } from 'lucide-react';
import { apiFetch, getStoredToken } from '../api/client';
import { useActivity } from '../context/ActivityContext';
import { RobotLogo } from './RobotLogo';

interface DownloadAction {
  spec: Record<string, unknown>;
  label: string;
  format: 'excel' | 'pdf' | 'docx' | 'csv' | 'json';
}

interface Answer {
  answer: string;
  resolvedQuestion?: string;
  interpretedFilters: string[];
  interpretedPeriod?: { label: string };
  tablePreview?: Record<string, string | number>[];
  downloadAction?: DownloadAction;
  needsClarification: boolean;
  suggestions?: string[];
  isDemoResponse: boolean;
}

interface Turn {
  question: string;
  scope: string;
  answer?: Answer;
  error?: string;
}

const ASSISTANT_NAME = 'CORA AI';
const CHAT_STORAGE_KEY = 'aph_connect_cora_chat_v1';

export function ReportChat({ campaignId, campaignTitle }: { campaignId?: string; campaignTitle?: string }) {
  const { pageTitle, pageState, trackAction, getUserContextPayload } = useActivity();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [openDownloadIdx, setOpenDownloadIdx] = useState<number | null>(null);
  const [turns, setTurns] = useState<Turn[]>(() => {
    try {
      const raw = sessionStorage.getItem(CHAT_STORAGE_KEY);
      return raw ? (JSON.parse(raw) as Turn[]) : [];
    } catch {
      return [];
    }
  });
  const launcher = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLInputElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const restoreFocus = useRef(false);
  const activeCampaignId = campaignId || (typeof pageState.campaignId === 'string' ? pageState.campaignId : '');
  const activeCampaignTitle = campaignTitle || (typeof pageState.campaignTitle === 'string' ? pageState.campaignTitle : '');
  const scope = activeCampaignId
    ? `${pageTitle} · ${activeCampaignTitle || activeCampaignId}`
    : `${pageTitle} · All campaigns`;
  const last = turns.at(-1);
  const loading = !!last && !last.answer && !last.error;

  useEffect(() => {
    try {
      sessionStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(turns.slice(-20)));
    } catch {
      // ignore storage quota
    }
  }, [turns]);

  useEffect(() => {
    if (open) composer.current?.focus();
    else if (restoreFocus.current) {
      launcher.current?.focus();
      restoreFocus.current = false;
    }
  }, [open]);

  useEffect(() => {
    const log = transcript.current;
    if (open && log) log.scrollTop = log.scrollHeight;
  }, [turns, open]);

  function close() {
    restoreFocus.current = true;
    setOpen(false);
  }

  // Starts a fresh conversation: clears the transcript, so follow-ups stop using earlier turns.
  function newChat() {
    setTurns([]);
    sessionStorage.removeItem(CHAT_STORAGE_KEY);
    setInput('');
    composer.current?.focus();
  }

  async function downloadCustomReport(action: DownloadAction, key: string) {
    if (downloadingKey) return;
    setDownloadingKey(key);
    try {
      const token = getStoredToken();
      const res = await fetch('/api/reports/export', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(action.spec),
      });
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(errData.message || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || '';
      const match = disp.match(/filename="?([^"]+)"?/i);
      const fileName = match?.[1] || `aph_report.${action.format === 'excel' ? 'xlsx' : action.format}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      trackAction('download_report', `Downloaded ${action.format.toUpperCase()} report: ${fileName}`, action.spec);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Unable to download report.');
    } finally {
      setDownloadingKey(null);
    }
  }

  async function ask(text: string) {
    const question = text.trim();
    if (!question || pending.current) return;
    pending.current = true;
    setInput('');
    // Earlier answered turns, so follow-ups ("what about last month?") keep their context.
    const history = turns.filter(item => item.answer).slice(-10).map(item => ({
      question: item.answer!.resolvedQuestion || item.question,
      answer: item.answer!.answer,
    }));
    const turn: Turn = { question, scope };
    setTurns(previous => [...previous, turn]);
    function finish(outcome: Partial<Turn>) {
      setTurns(previous => previous.map(item => item === turn ? { ...turn, ...outcome } : item));
    }
    try {
      const answer = await apiFetch<Answer>('/reports/ask', {
        method: 'POST',
        body: JSON.stringify({
          question,
          campaignId: activeCampaignId || undefined,
          history,
          userContext: getUserContextPayload(),
        }),
      });
      finish({ answer });
    } catch (error) {
      finish({ error: error instanceof Error ? error.message : 'Could not load the report answer.' });
    } finally {
      pending.current = false;
    }
  }

  const examples = activeCampaignId
    ? ['Export PDF report with charts & TAT', 'Which Meta or WATI rules caused failures?', 'What page am I on & what did I do?']
    : ['Compare two campaigns in Excel (3 sheets)', 'What page am I on & what did I do?', 'Export this month report as PDF with charts'];

  return createPortal(
    <div className="fixed z-40 flex flex-col items-end gap-3 right-[max(1rem,env(safe-area-inset-right))] bottom-[max(1rem,env(safe-area-inset-bottom))]">
      {open && (
        <section id="report-chat" role="dialog" aria-label={ASSISTANT_NAME} onKeyDown={event => {
          if (event.key === 'Escape') { event.stopPropagation(); close(); }
        }} className="anim-rise flex h-[min(36rem,calc(100dvh-8rem))] w-[min(26rem,calc(100vw-2rem))] origin-bottom-right flex-col overflow-hidden rounded-2xl border border-[#B9D0CA] bg-white shadow-2xl">
          <header className="flex items-center gap-3 bg-[#074742] px-4 py-3 text-white">
            <RobotLogo className="size-9 shrink-0 rounded-xl ring-1 ring-white/25" />
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold">{ASSISTANT_NAME}</h2>
              <p className="truncate text-xs text-[#C9E6DE]" title={scope}>{scope}</p>
            </div>
            <div className="flex items-center gap-0.5">
              <button type="button" aria-label="New chat" title="New chat" disabled={loading} onClick={newChat}
                className="grid size-10 place-items-center rounded-full hover:bg-white/10 disabled:opacity-40"><SquarePen size={18} /></button>
              <button type="button" aria-label={`Close ${ASSISTANT_NAME}`} title="Close" onClick={close}
                className="grid size-10 place-items-center rounded-full hover:bg-white/10"><X size={19} /></button>
            </div>
          </header>
          <div ref={transcript} role="log" aria-label="Report conversation" aria-live="polite"
            className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain bg-[#F6FAF8] px-4 py-4 text-sm leading-relaxed">
            {!turns.length && (
              <div className="space-y-2">
                <p className="mb-3 font-medium text-[#203A34]">What would you like to know about your campaigns?</p>
                {examples.map(example => <button key={example} type="button" onClick={() => void ask(example)}
                  className="block rounded-xl border border-[#C6D9D2] bg-white px-3 py-2 text-left text-[#074742] hover:bg-[#E8F3EE]">{example}</button>)}
              </div>
            )}
            {turns.map((turn, index) => (
              <div key={index} className="space-y-2">
                <div className="ml-auto w-fit max-w-[90%] break-words rounded-2xl rounded-br-sm bg-[#074742] px-3 py-2 text-white">
                  <span className="sr-only">You asked about {turn.scope}. </span>{turn.question}
                </div>
                <div className="min-w-0 break-words rounded-2xl rounded-bl-sm border border-[#DCE7E2] bg-white px-3 py-2.5">
                  {turn.answer ? <>
                    <p className="whitespace-pre-line">{turn.answer.answer.replace(/\*\*/g, '')}</p>
                    {turn.answer.downloadAction && (
                      <div className="relative mt-2.5 inline-block">
                        <button
                          type="button"
                          disabled={Boolean(downloadingKey)}
                          onClick={() => setOpenDownloadIdx(prev => (prev === index ? null : index))}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-[#B9D0CA] bg-[#F4F9F7] px-2.5 py-1.5 text-xs font-semibold text-[#074742] transition hover:bg-[#E2F0ED] disabled:opacity-60"
                        >
                          {downloadingKey?.startsWith(`${index}-`) ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <Download size={12} />
                          )}
                          {downloadingKey?.startsWith(`${index}-`) ? 'Generating…' : 'Download'}
                          <ChevronDown size={12} />
                        </button>
                        {openDownloadIdx === index && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-xl border border-[#DCE7E2] bg-[#F8FBFA] p-1.5 shadow-sm">
                            {(
                              [
                                { fmt: 'pdf', label: 'PDF' },
                                { fmt: 'docx', label: 'Word' },
                                { fmt: 'excel', label: 'Excel' },
                                { fmt: 'csv', label: 'CSV' },
                              ] as const
                            ).map(({ fmt, label }) => {
                              const btnKey = `${index}-${fmt}`;
                              return (
                                <button
                                  key={fmt}
                                  type="button"
                                  disabled={Boolean(downloadingKey)}
                                  onClick={() => {
                                    setOpenDownloadIdx(null);
                                    void downloadCustomReport(
                                      {
                                        ...turn.answer!.downloadAction!,
                                        format: fmt,
                                        spec: { ...turn.answer!.downloadAction!.spec, format: fmt },
                                      },
                                      btnKey
                                    );
                                  }}
                                  className="inline-flex items-center gap-1 rounded-md bg-white px-2.5 py-1 text-xs font-medium text-[#074742] border border-[#CDE0DA] hover:bg-[#074742] hover:text-white transition"
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </> : turn.error ? <p role="alert" className="text-[#993632]">{turn.error}</p> : 'Checking reports…'}
                </div>
              </div>
            ))}
          </div>
          <form className="flex items-center gap-2 border-t border-[#DCE7E2] bg-white p-3"
            onSubmit={event => { event.preventDefault(); void ask(input); }}>
            <input ref={composer} aria-label="Report question" placeholder="Ask about reports…" value={input}
              onChange={event => setInput(event.target.value)} className="field min-w-0 flex-1 px-3 py-2 text-base" />
            <button type="submit" aria-label="Send report question" disabled={!input.trim() || loading}
              className="grid size-11 shrink-0 place-items-center rounded-full bg-[#074742] text-white disabled:opacity-40"><ArrowUp size={20} /></button>
          </form>
        </section>
      )}
      {/* The orb stays put: the robot opens the chat, and while open it turns into a close button. */}
      <button ref={launcher} type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? 'report-chat' : undefined}
        aria-label={open ? `Close ${ASSISTANT_NAME}` : `Open ${ASSISTANT_NAME}`}
        onClick={() => (open ? close() : setOpen(true))}
        className="group relative grid size-13 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#074742]">
        {!open && <>
          <span aria-hidden="true" className="cora-orb-glow absolute inset-0 rounded-full bg-[#074742]" />
          <span aria-hidden="true" className="cora-orb-glow cora-orb-glow-late absolute inset-0 rounded-full bg-[#074742]" />
        </>}
        {open ? (
          <span aria-hidden="true" key="close"
            className="cora-orb-swap relative grid size-13 place-items-center rounded-full bg-[#074742] text-white shadow-[0_8px_24px_-6px_rgba(7,71,66,0.7)] ring-2 ring-white transition-colors group-hover:bg-[#095950]">
            <X size={22} strokeWidth={2.5} />
          </span>
        ) : (
          <RobotLogo key="robot" className="cora-orb-swap relative size-13 rounded-full shadow-[0_8px_24px_-6px_rgba(7,71,66,0.65)] ring-2 ring-white" />
        )}
        {!open && (
          <span aria-hidden="true"
            className="pointer-events-none absolute bottom-full right-0 mb-3 origin-bottom-right translate-y-1 scale-95 whitespace-nowrap rounded-2xl border border-[#CDE5DF] bg-white px-4 py-2.5 text-left opacity-0 shadow-xl transition-all duration-200 ease-out group-hover:translate-y-0 group-hover:scale-100 group-hover:opacity-100 group-focus-visible:translate-y-0 group-focus-visible:scale-100 group-focus-visible:opacity-100 motion-reduce:transition-none">
            <span className="block text-[14px] font-semibold text-[#18251F]">Hi, I&apos;m {ASSISTANT_NAME} <span className="cora-wave inline-block">👋</span></span>
            <span className="block text-[12px] text-[#56645C]">Ask me anything about your reports</span>
            <span className="absolute -bottom-[7px] right-[19px] size-3.5 rotate-45 border-b border-r border-[#CDE5DF] bg-white" />
          </span>
        )}
      </button>
    </div>, document.body);
}
