import type { CSSProperties } from 'react';

interface BrandMarkProps {
  size?: number;
  glow?: boolean;
}

/** Sotto's mark: an editorial italic "s" in a warm-mint tile with a fading whisper dot. */
export function BrandMark({ size = 40, glow = true }: BrandMarkProps) {
  const style: CSSProperties = {
    width: size,
    height: size,
    fontSize: size * 0.72,
    borderRadius: Math.round(size * 0.3),
    boxShadow: glow ? '0 10px 34px -10px rgba(124, 245, 196, 0.65), inset 0 1px 0 rgba(255,255,255,0.55)' : undefined,
  };
  return (
    <span className="brand-mark" style={style} aria-hidden="true">
      <span className="brand-mark-letter">s</span>
      <span className="brand-mark-dot" />
    </span>
  );
}

export function BrandWord({ compact = false }: { compact?: boolean }) {
  return (
    <span className={`brand-word ${compact ? 'brand-word--compact' : ''}`}>
      <span className="brand-word-name">sotto</span>
      {!compact && <span className="brand-word-tag">private messenger</span>}
    </span>
  );
}
