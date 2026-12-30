import { AlertTriangle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import type { ToastItem } from '../types';

interface ToastHostProps {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}

const ICONS = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: ShieldAlert,
} as const;

export function ToastHost({ toasts, onDismiss }: ToastHostProps) {
  return (
    <div className="toast-host" role="status" aria-live="polite">
      {toasts.map((t) => {
        const Icon = ICONS[t.kind] ?? Info;
        return (
          <div key={t.id} className={`toast toast--${t.kind}`}>
            <span className="toast-icon">
              <Icon size={17} strokeWidth={2.2} />
            </span>
            <div className="toast-copy">
              <strong>{t.title}</strong>
              {t.detail && <span>{t.detail}</span>}
            </div>
            <button className="toast-close" onClick={() => onDismiss(t.id)} aria-label="Dismiss notification">
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
