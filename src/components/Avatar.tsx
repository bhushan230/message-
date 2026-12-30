import { useMemo, type CSSProperties, type ReactNode } from 'react';
import { avatarGradient, initialOf } from '../lib/format';

interface AvatarProps {
  username: string;
  src?: string | null;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  decorative?: boolean;
}

export function Avatar({ username, src, className = '', style, children, decorative = false }: AvatarProps) {
  const [gradA, gradB] = useMemo(() => avatarGradient(username), [username]);
  return (
    <span
      className={`avatar ${src ? 'avatar--photo' : ''} ${className}`.trim()}
      style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})`, ...style }}
      aria-hidden={decorative || undefined}
    >
      {src ? (
        <img className="avatar-img" src={src} alt="" draggable={false} />
      ) : (
        initialOf(username)
      )}
      {children}
    </span>
  );
}
