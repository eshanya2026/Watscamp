/**
 * The CORA AI robot, drawn as SVG (traced from report-ai-bot.png) so its eyes can move:
 * open eyes that blink every few seconds, switching to the happy ^^ eyes when the parent
 * `.group` is hovered or focused. Animations live in index.css (cora-blink).
 */
export function RobotLogo({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 512 512" aria-hidden="true" className={`cora-robot ${className}`}>
      <rect width="512" height="512" fill="#0E8F8F" />
      <g fill="#fff">
        {/* antenna */}
        <circle cx="256" cy="156" r="24" />
        <rect x="244" y="176" width="24" height="26" />
        {/* ears */}
        <rect x="120" y="281" width="48" height="60" rx="12" />
        <rect x="344" y="281" width="48" height="60" rx="12" />
      </g>
      {/* head: thick outline, large top corners, small bottom corners */}
      <path d="M156 355 V281 A73 73 0 0 1 229 208 H283 A73 73 0 0 1 356 281 V355 A12 12 0 0 1 344 367 H168 A12 12 0 0 1 156 355 Z"
        fill="none" stroke="#fff" strokeWidth="24" strokeLinejoin="round" />
      {/* the thin notch where each ear meets the head */}
      <rect x="143" y="305" width="26" height="12" fill="#0E8F8F" />
      <rect x="343" y="305" width="26" height="12" fill="#0E8F8F" />
      {/* open eyes (blink) */}
      <g className="cora-eyes-open" fill="#fff">
        <ellipse className="cora-eye" cx="212" cy="302" rx="17" ry="21" />
        <ellipse className="cora-eye" cx="299" cy="302" rx="17" ry="21" />
      </g>
      {/* happy closed eyes, as in the original logo */}
      <g className="cora-eyes-happy" fill="#fff">
        <path d="M190.7 310 A24 24 0 1 1 233.3 310 A25 25 0 0 0 190.7 310 Z" />
        <path d="M277.2 310 A24 24 0 1 1 319.8 310 A25 25 0 0 0 277.2 310 Z" />
      </g>
    </svg>
  );
}
