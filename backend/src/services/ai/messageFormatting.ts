const inlineFormatting = /(\*[^*\s](?:[^*\n]*[^*\s])?\*|_[^_\s](?:[^_\n]*[^_\s])?_|<u>[^\n]+?<\/u>|<plain>[^\n]+?<\/plain>)/g;

export function hasInlineFormatting(text: string): boolean {
  return text.split(inlineFormatting).length > 1;
}

export function toWhatsAppText(text: string): string {
  return text.replace(/<u>([^\n]+?)<\/u>|<plain>([^\n]+?)<\/plain>/g,
    (_match, underlined, plain) => underlined ?? plain);
}

const styles = 'normal|plain|bold|italic|italics|underline|underlined';
const fields = 'header|heading|body|footer';
const changeStyle = new RegExp(
  `^(?:please\\s+)?(?:make|change|set|format)\\s+(.+?)\\s+(?:as |to )?(${styles})\\s+in\\s+(?:the\\s+)?(${fields})[.!?]?$`,
  'i',
);
const applyStyle = new RegExp(
  `^(?:please\\s+)?(bold|italicize|underline|unbold)\\s+(.+?)\\s+in\\s+(?:the\\s+)?(${fields})[.!?]?$`,
  'i',
);
const styleSelection = new RegExp(
  `^(?:please\\s+)?(?:in\\s+(?:the\\s+)?(${fields})[, :]\\s*)(?:make|change|set|format)\\s+(.+?)\\s+(?:as |to )?(${styles})[.!?]?$`,
  'i',
);
const styleWithNormalRemainder = new RegExp(
  `^(?:please\\s+)?make\\s+(.+?)\\s+(?:as\\s+)?(${styles}),\\s*(?:keep\\s+)?(?:the\\s+)?(?:rest|balance)\\s+(?:as\\s+)?normal(?:\\s+text)?\\s+in\\s+(?:the\\s+)?(${fields})[.!?]?$`,
  'i',
);

function wrap(text: string, style: string): string {
  return text.replace(/\S(?:.*\S)?/g, (value) => {
    if (style === 'bold' || style === '*') return `*${value}*`;
    if (style.startsWith('italic') || style === '_') return `_${value}_`;
    if (style.startsWith('underline') || style === '<u>') return `<u>${value}</u>`;
    return value;
  });
}

function unwrap(part: string): [text: string, style: string] {
  if (part.startsWith('<plain>')) return [part.slice(7, -8), ''];
  if (part.startsWith('<u>')) return [part.slice(3, -4), '<u>'];
  return [part.slice(1, -1), part[0]];
}

export function applyMessageFormatting(
  message: string,
  draft: { heading: string; body: string; footer: string },
): { field: 'heading' | 'body' | 'footer'; text: string } | undefined {
  const command = message.trim();
  const [firstLine, instruction, ...remainingLines] = command.split(/\r?\n/);
  const plainHeadingText = draft.heading.split(inlineFormatting)
    .map((part, index) => index % 2 ? unwrap(part)[0] : part).join('');
  const remainder = styleWithNormalRemainder.exec(
    instruction && remainingLines.length === 0 && firstLine.trim() === plainHeadingText ? instruction : command,
  );
  const change = remainder ?? changeStyle.exec(command);
  const apply = applyStyle.exec(command);
  const selection = styleSelection.exec(command);
  let [, target, style, fieldName] = change ?? (apply && ['', apply[2], apply[1], apply[3]]) ??
    (selection && ['', selection[2], selection[3], selection[1]]) ?? [];
  if (!fieldName || !target || !style) return undefined;

  const field = /^(header|heading)$/i.test(fieldName) ? 'heading' : fieldName.toLowerCase() as 'body' | 'footer';
  target = target.replace(/^["“‘']|["”’']$/g, '').trim();
  if (!target) return undefined;
  style = style.toLowerCase();

  const parts = draft[field].split(inlineFormatting);
  const exactText = new RegExp(
    `(?<![\\p{L}\\p{N}])${target.replace(/[.*+?^$${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`,
    'iu',
  );
  const plainHeading = parts.length === 1 && field === 'heading';
  let found = false;
  const formatted = parts.map((part, index) => {
    const [text, existingStyle] = index % 2 ? unwrap(part) : [part, plainHeading ? 'bold' : ''];
    const inheritedStyle = remainder ? '' : existingStyle;
    const match = found ? null : exactText.exec(text);
    if (!match) return wrap(text, inheritedStyle);

    found = true;
    return wrap(text.slice(0, match.index), inheritedStyle) +
      wrap(match[0], style) +
      wrap(text.slice(match.index + match[0].length), inheritedStyle);
  }).join('');

  if (!found) return undefined;
  return {
    field,
    text: field === 'heading' && !hasInlineFormatting(formatted) ? `<plain>${formatted}</plain>` : formatted,
  };
}
