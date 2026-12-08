import { useEffect, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import {
  BadgeCheck,
  BatteryFull,
  Camera,
  CheckCheck,
  ChevronLeft,
  EllipsisVertical,
  FileText,
  Film,
  Lock,
  Mic,
  Paperclip,
  Signal,
  Smile,
  Wifi,
} from 'lucide-react';

import { DraftMediaAttachment } from '../types';
import { hasInlineFormatting, MessageText } from './MessageText';

export interface MessageParts {
  prefix?: string;
  heading: string;
  body: string;
  footer: string;
  mediaAttachment?: DraftMediaAttachment | null;
  templateMode?: 'dynamic' | 'fixed';
  lockedHeader?: string;
  lockedBodyPrefix?: string;
  lockedBodySuffix?: string;
  lockedFooter?: string;
}

/** Exact deliverable message text shared by the preview bubble and mobile summary. */
export function resolveMessage(m: MessageParts) {
  const fixed = m.templateMode === 'fixed';
  return {
    prefix: fixed ? '' : (m.prefix || ''),
    heading: fixed && m.lockedHeader ? m.lockedHeader : m.heading,
    body: `${fixed && m.lockedBodyPrefix ? m.lockedBodyPrefix : ''}${m.body}${fixed && m.lockedBodySuffix ? m.lockedBodySuffix : ''}`,
    footer: fixed && m.lockedFooter ? m.lockedFooter : m.footer,
  };
}

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/* ───────────────────────────── Phone Frame ───────────────────────────── */

export function PhoneFrame({
  message,
  size = 'lg',
}: {
  message: MessageParts;
  size?: 'lg' | 'sm' | 'xs';
}) {
  const time = useClock();
  const { prefix, heading, body, footer } = resolveMessage(message);

  const frameDimensions: CSSProperties =
    size === 'lg'
      ? { width: 'min(100%, 320px)', height: 'min(540px, calc(100dvh - 280px))', minHeight: '440px' }
      : size === 'sm'
        ? { width: 'min(100%, 280px)', height: 'min(480px, calc(100dvh - 300px))', minHeight: '390px' }
        : { width: 'min(100%, 236px)', height: 'min(420px, calc(100dvh - 300px))', minHeight: '350px' };

  return (
    <div
      className="relative rounded-[22px] p-[7px] bg-[#1E2924] shadow-[0_24px_48px_-20px_rgba(24,37,31,0.34),0_4px_14px_-4px_rgba(24,37,31,0.18),inset_0_0_0_1px_rgba(255,255,255,0.12)]"
      style={frameDimensions}
    >
      <div
        role="region"
        aria-label="WhatsApp message preview"
        className="h-full w-full rounded-[16px] overflow-hidden flex flex-col bg-[#EFEAE2]"
      >
        {/* Status bar + dark teal gradient WhatsApp header */}
        <div className="bg-gradient-to-r from-[#094D47] via-[#063834] to-[#02211F] text-white shrink-0" aria-hidden="true">
          <div className="h-6 px-4 flex items-center justify-between text-[11px] font-medium tabular-nums opacity-90">
            <span>{time}</span>
            <span className="w-12 h-2.5 rounded-full bg-black/30" />
            <span className="flex items-center gap-1">
              <Signal className="w-3 h-3" />
              <Wifi className="w-3 h-3" />
              <BatteryFull className="w-3.5 h-3.5" />
            </span>
          </div>
          <div className="h-12 px-2.5 flex items-center gap-2 border-t border-white/10">
            <ChevronLeft className="w-4 h-4 opacity-85 shrink-0" />
            <span className="w-8 h-8 rounded-full bg-white flex items-center justify-center shrink-0 shadow-xs">
              <svg viewBox="0 0 20 20" className="w-4.5 h-4.5">
                <rect x="8.25" y="3.5" width="3.5" height="13" rx="0.9" fill="#074742" />
                <rect x="3.5" y="8.25" width="13" height="3.5" rx="0.9" fill="#074742" />
              </svg>
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <span className="text-[13.5px] font-semibold leading-tight truncate">MAPIMS Hospital</span>
                <BadgeCheck className="w-3.5 h-3.5 shrink-0 text-[#4ADE80]" />
              </div>
              <div className="text-[10.5px] text-white/75 leading-tight">Official Staff Broadcast</div>
            </div>
            <EllipsisVertical className="w-4 h-4 opacity-85 shrink-0" />
          </div>
        </div>

        {/* Conversation canvas */}
        <div
          className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 [scrollbar-width:thin]"
          style={{
            backgroundImage:
              'radial-gradient(rgba(23, 99, 68, 0.06) 1px, transparent 1px)',
            backgroundSize: '16px 16px',
          }}
        >
          <div className="flex justify-center mb-3" aria-hidden="true">
            <span className="px-2.5 py-0.5 rounded-[7px] bg-white/90 text-[10.5px] font-medium text-[#54656F] shadow-[0_1px_0.5px_rgba(11,20,26,0.12)]">
              Today
            </span>
          </div>

          {/* White WhatsApp message bubble */}
          <div className="relative max-w-[94%] bg-white rounded-xl rounded-tl-[3px] px-3 pt-2.5 pb-1.5 text-[#111B21] shadow-md break-words [overflow-wrap:anywhere]">
            <span
              aria-hidden="true"
              className="absolute -left-[6px] top-0 w-0 h-0 border-t-[7px] border-t-white border-l-[7px] border-l-transparent"
            />
            {message.mediaAttachment && (
              <div className="mb-2 rounded-lg overflow-hidden border border-[#E5EAE6] bg-[#F5F7F5]">
                {message.mediaAttachment.kind === 'image' ? (
                  <img
                    src={message.mediaAttachment.url}
                    alt={message.mediaAttachment.fileName}
                    className="w-full max-h-36 object-cover"
                  />
                ) : message.mediaAttachment.kind === 'video' ? (
                  <div className="px-2.5 py-2 flex items-center gap-2 text-[12px] text-[#074742]">
                    <Film className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="font-medium truncate">{message.mediaAttachment.fileName}</span>
                  </div>
                ) : (
                  <div className="px-2.5 py-2 flex items-center gap-2 text-[12px] text-[#074742]">
                    <FileText className="w-4 h-4 shrink-0 text-[#B43838]" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium truncate text-[#111B21]">{message.mediaAttachment.fileName}</div>
                      <div className="text-[10.5px] text-[#667781]">
                        {Math.max(1, Math.round((message.mediaAttachment.sizeBytes || 1024) / 1024))} KB · Document
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
            {prefix && (
              <div className="text-[14px] leading-[19px] text-[#111B21] mb-0.5">
                <MessageText text={prefix} boldByDefault />
              </div>
            )}
            {heading && (
              <div className="text-[14px] leading-[19px] text-[#111B21] mb-1">
                <MessageText text={heading} boldByDefault />
              </div>
            )}
            <div className="text-[13px] leading-[19px] whitespace-pre-wrap text-[#1D282F]">
              {body ? <MessageText text={body} /> : <span className="text-[#667781]">Draft preview will appear here.</span>}
            </div>
            {footer && (
              <div className="text-[11.5px] leading-[16px] text-[#667781] mt-2 pt-1.5 border-t border-[#F0F2F1]">
                <MessageText text={footer} />
              </div>
            )}
            <div
              className="flex items-center justify-end gap-1 mt-1 text-[10px] text-[#667781] tabular-nums"
              aria-hidden="true"
            >
              <span>{time}</span>
              <CheckCheck className="w-3.5 h-3.5 text-[#2563EB]" />
            </div>
          </div>
        </div>

        {/* Bottom bar */}
        <div className="shrink-0 px-2 pb-2.5 pt-1.5 flex items-center gap-1.5 bg-[#EFEAE2]" aria-hidden="true">
          <div className="flex-1 h-9 rounded-full bg-white flex items-center gap-2 px-3 text-[#8696A0] shadow-[0_1px_0.5px_rgba(11,20,26,0.08)]">
            <Smile className="w-4 h-4" />
            <span className="flex-1 text-[12px]">Message</span>
            <Paperclip className="w-3.5 h-3.5" />
            <Camera className="w-3.5 h-3.5" />
          </div>
          <span className="w-9 h-9 rounded-full bg-gradient-to-br from-[#094D47] via-[#063834] to-[#02211F] text-white flex items-center justify-center shrink-0 shadow-md">
            <Mic className="w-4 h-4" />
          </span>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────── Stage ─────────────────────────── */

export function PreviewStage({
  message,
  children,
  className = '',
  replacePhone,
  phoneSize = 'lg',
}: {
  message: MessageParts;
  sheenKey?: string;
  children?: ReactNode;
  className?: string;
  /** Rendered in place of the phone (e.g. the manual editor). */
  replacePhone?: ReactNode;
  phoneSize?: 'lg' | 'sm' | 'xs';
}) {
  const compact = phoneSize === 'xs';
  return (
    <div
      className={`studio-grid relative overflow-hidden rounded-2xl border border-[#CDDDD9] flex flex-col items-center justify-center ${compact ? 'gap-3 px-3 py-4' : 'gap-4 px-5 py-6'} ${className}`}
    >
      {!replacePhone && (
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-[#CDDDD9] shadow-md text-[11.5px] font-medium text-[#445C59]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#074742]" aria-hidden="true" />
          <span>WhatsApp Recipient View</span>
          {message.templateMode !== 'fixed' && (
            <span className="ml-1 px-1.5 py-0.5 rounded bg-[#E2F0ED] text-[#074742] text-[10.5px] font-semibold tracking-wide">
              UTILITY
            </span>
          )}
        </div>
      )}

      {replacePhone ?? (
        <div
          className="relative w-full flex justify-center"
          style={{ viewTransitionName: 'phone-preview' } as CSSProperties}
        >
          <PhoneFrame message={message} size={phoneSize} />
        </div>
      )}

      {children && (
        <div className="relative flex flex-wrap items-center justify-center gap-2.5 pt-1">
          {children}
        </div>
      )}
    </div>
  );
}

/* ─────────────────────────── Manual Editor ─────────────────────────── */

const formattingShortcuts = {
  b: ['*', '*'],
  i: ['_', '_'],
  u: ['<u>', '</u>'],
} as const;

function formatSelection(
  event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  setText: (text: string) => void,
  boldByDefault = false,
) {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey || event.nativeEvent.isComposing) return;

  const shortcut = event.key.toLowerCase();
  if (shortcut !== 'b' && shortcut !== 'i' && shortcut !== 'u') return;
  event.preventDefault();

  const field = event.currentTarget;
  const { selectionStart, selectionEnd, value } = field;
  if (selectionStart === null || selectionEnd === null || selectionStart === selectionEnd) return;

  const selected = value.slice(selectionStart, selectionEnd);
  if (!selected.trim()) return;
  const [open, close] = formattingShortcuts[shortcut];
  const leadingSpace = selected.match(/^\s*/)?.[0] ?? '';
  const trailingSpace = selected.match(/\s*$/)?.[0] ?? '';
  const text = selected.trim();
  let start = selectionStart + leadingSpace.length;
  let end = selectionEnd - trailingSpace.length;
  let replacement: string;
  let selectedStart: number;
  let selectedEnd: number;
  let removedStyle = false;

  if (text.includes('\n')) {
    replacement = text.replace(/\S(?:[^\n]*\S)?/g, (line) =>
      line.startsWith(open) && line.endsWith(close) && line.length > open.length + close.length
        ? line.slice(open.length, -close.length)
        : open + line + close,
    );
    selectedStart = start;
    selectedEnd = start + replacement.length;
  } else {
    const wrappers: (readonly [string, string])[] = [];
    for (;;) {
      const wrapper = Object.values(formattingShortcuts).find(([before, after]) =>
        value.slice(0, start).endsWith(before) && value.startsWith(after, end),
      );
      if (!wrapper) break;
      wrappers.unshift(wrapper);
      start -= wrapper[0].length;
      end += wrapper[1].length;
    }

    const matching = wrappers.findIndex(([before]) => before === open);
    removedStyle = matching >= 0;
    if (removedStyle) wrappers.splice(matching, 1);
    else wrappers.push(formattingShortcuts[shortcut]);

    const before = wrappers.map(([marker]) => marker).join('');
    const after = wrappers.reverse().map(([, marker]) => marker).join('');
    replacement = before + text + after;
    selectedStart = start + before.length;
    selectedEnd = selectedStart + text.length;
  }

  const updated = value.slice(0, start) + replacement + value.slice(end);
  if (boldByDefault && removedStyle && !hasInlineFormatting(updated)) {
    setText(`<plain>${updated}</plain>`);
    selectedStart += '<plain>'.length;
    selectedEnd += '<plain>'.length;
  } else {
    setText(updated);
  }
  requestAnimationFrame(() => {
    if (document.activeElement === field) field.setSelectionRange(selectedStart, selectedEnd);
  });
}

export function MessageEditor({
  message,
  onSave,
  onCancel,
}: {
  message: MessageParts;
  onSave: (next: { prefix: string; heading: string; body: string; footer: string }) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [prefix, setPrefix] = useState(message.prefix || '');
  const [heading, setHeading] = useState(message.heading);
  const [body, setBody] = useState(message.body);
  const [footer, setFooter] = useState(message.footer);
  const [saving, setSaving] = useState(false);
  const fixed = message.templateMode === 'fixed';

  async function save() {
    setSaving(true);
    try {
      await onSave({ prefix, heading, body, footer });
    } finally {
      setSaving(false);
    }
  }

  const lockedBox =
    'px-3 py-2 rounded-[8px] bg-[#F1F4F0] border border-[#DCE3DD] text-[13px] text-[#56645C] flex items-start gap-1.5 whitespace-pre-wrap';

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="ops-card w-full max-w-[440px] p-5 space-y-4 anim-rise"
      aria-label="Edit message"
    >
      <div className="border-b border-[#DCE3DD] pb-3">
        <h3 className="text-[16px] font-semibold text-[#18251F]">Edit message</h3>
        <p className="text-[13px] text-[#56645C] mt-0.5">
          Select text and use Ctrl or ⌘ with B for bold, I for italic, or U for underline.
        </p>
      </div>

      {!fixed && (
        <div>
          <label htmlFor="preview-edit-prefix" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
            Bold prefix before header
          </label>
          <input
            id="preview-edit-prefix"
            type="text"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            onKeyDown={(e) => formatSelection(e, setPrefix, true)}
            className="field w-full h-10 px-3 text-[14px] font-bold"
            placeholder="Om Sakthi (optional)"
          />
        </div>
      )}

      <div>
        <label htmlFor="preview-edit-heading" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
          Heading
        </label>
        {fixed && message.lockedHeader ? (
          <div className={lockedBox}>
            <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
            {message.lockedHeader}
          </div>
        ) : (
          <input
            id="preview-edit-heading"
            type="text"
            value={heading}
            onChange={(e) => setHeading(e.target.value)}
            onKeyDown={(e) => formatSelection(e, setHeading, true)}
            className="field w-full h-10 px-3 text-[14px] font-semibold"
            placeholder="Heading"
          />
        )}
      </div>

      <div>
        <label htmlFor="preview-edit-body" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
          Message body
        </label>
        {fixed && message.lockedBodyPrefix && (
          <div className={`${lockedBox} mb-1.5`}>{message.lockedBodyPrefix}</div>
        )}
        <textarea
          id="preview-edit-body"
          rows={7}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => formatSelection(e, setBody)}
          className="field w-full px-3 py-2.5 text-[14px] leading-[21px] resize-y min-h-[140px]"
          placeholder="Write your announcement..."
        />
        {fixed && message.lockedBodySuffix && (
          <div className={`${lockedBox} mt-1.5`}>{message.lockedBodySuffix}</div>
        )}
      </div>

      <div>
        <label htmlFor="preview-edit-footer" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
          Footer (optional)
        </label>
        {fixed && message.lockedFooter ? (
          <div className={lockedBox}>
            <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
            {message.lockedFooter}
          </div>
        ) : (
          <input
            id="preview-edit-footer"
            type="text"
            value={footer}
            onChange={(e) => setFooter(e.target.value)}
            onKeyDown={(e) => formatSelection(e, setFooter)}
            className="field w-full h-10 px-3 text-[13px]"
            placeholder="Optional footer"
          />
        )}
      </div>

      <div className="flex justify-end gap-2 pt-2 border-t border-[#DCE3DD]">
        <button type="button" onClick={onCancel} className="btn-secondary h-10 px-4 text-[13px]">
          Cancel
        </button>
        <button type="submit" disabled={saving || !body.trim()} className="btn-primary h-10 px-5 text-[13px]">
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}
