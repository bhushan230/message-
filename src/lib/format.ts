const AVATAR_GRADIENTS = [
  ['#7cf5c4', '#1fb58f'],
  ['#b7a6ff', '#6c5ce7'],
  ['#ffb199', '#ff6b6b'],
  ['#ffd479', '#f0a132'],
  ['#8fd3ff', '#3b82f6'],
  ['#ff9ad5', '#d946a3'],
  ['#a7f3d0', '#34d399'],
  ['#fda4af', '#e11d48'],
] as const;

export function displayName(username: string): string {
  if (!username) return '';
  return username.charAt(0).toUpperCase() + username.slice(1);
}

export function avatarGradient(username: string): [string, string] {
  let hash = 0;
  for (let i = 0; i < username.length; i++) hash = (hash * 31 + username.charCodeAt(i)) >>> 0;
  return [...AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length]] as [string, string];
}

export function initialOf(name: string): string {
  return (name || '?').trim().charAt(0).toUpperCase() || '?';
}

export function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m >= 60) {
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatDayLabel(ts: number, nowTs = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(nowTs);
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(n) - startOf(d)) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays > 1 && diffDays < 7) {
    return d.toLocaleDateString(undefined, { weekday: 'long' });
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === n.getFullYear() ? undefined : 'numeric' });
}

export function formatLastSeen(ts: number | null | undefined): string {
  if (!ts) return 'Offline';
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60_000) return 'Last seen just now';
  if (diff < 3_600_000) return `Last seen ${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `Last seen ${formatClock(ts)}`;
  return `Last seen ${new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatExpiry(seconds: number): string {
  if (seconds <= 0) return 'expired';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function uid(): string {
  return globalThis.crypto.randomUUID();
}
