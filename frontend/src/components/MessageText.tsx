import { Fragment, type ReactNode } from 'react';

const inlineFormatting = /(\*[^*\s](?:[^*\n]*[^*\s])?\*|_[^_\s](?:[^_\n]*[^_\s])?_|<u>[^\n]+?<\/u>|<plain>[^\n]+?<\/plain>)/g;

export function hasInlineFormatting(text: string): boolean {
  return text.split(inlineFormatting).length > 1;
}

function renderInline(text: string, boldByDefault = false): ReactNode {
  const parts = text.split(inlineFormatting);
  if (parts.length === 1) {
    return boldByDefault ? <strong className="font-bold">{text}</strong> : text;
  }

  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('*')) {
      return <strong key={index} className="font-bold">{renderInline(part.slice(1, -1))}</strong>;
    }
    if (part.startsWith('_')) return <em key={index}>{renderInline(part.slice(1, -1))}</em>;
    if (part.startsWith('<u>')) return <u key={index}>{renderInline(part.slice(3, -4))}</u>;
    return <Fragment key={index}>{renderInline(part.slice(7, -8))}</Fragment>;
  });
}

export function MessageText({ text, boldByDefault = false }: { text: string; boldByDefault?: boolean }) {
  return renderInline(text, boldByDefault);
}
