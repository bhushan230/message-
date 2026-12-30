import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import {
  AlertCircle, Check, CheckCheck, Clock3, Flame, ImageOff, LoaderCircle, SmilePlus, X,
} from 'lucide-react';
import type { ChatMessage, ClientStatus, MessagePayload } from '../types';
import { formatClock } from '../lib/format';

const QUICK_REACTIONS = [
  '❤️', '😂', '😮', '😢', '🔥', '👍', '👎', '🙏',
  '🥰', '😍', '😡', '🎉', '👏', '💯', '🤔', '😭',
  '😅', '🥳', '😎', '🤯', '😱', '🫶', '💔', '✨',
  '💪', '👌', '🙌', '🤝', '🍕', '☕', '🌙', '⭐',
  '😘', '🤗', '🤩', '😴', '🤣', '😇', '🥺', '😤',
  '💀', '🤡', '👀', '🧠', '💚', '💙', '💜', '🧡',
  '😻', '🌸', '⚡', '🏆', '🎯', '🚀', '🍻', '🥂',
];

const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f)+$/u;

function cleanEmoji(raw: string): string | null {
  const value = raw.replace(/\s+/g, '');
  if (!value || value.length > 16) return null;
  try {
    return EMOJI_RE.test(value) && /\p{Extended_Pictographic}/u.test(value) ? value : null;
  } catch {
    return null;
  }
}

function Ticks({ status }: { status: ClientStatus }) {
  if (status === 'sending') {
    return <Clock3 size={13} className="tick tick--muted" aria-label="Sending" />;
  }
  if (status === 'failed') {
    return <AlertCircle size={14} className="tick tick--failed" aria-label="Failed to send" />;
  }
  if (status === 'sent') {
    return <Check size={15} className="tick tick--single" aria-label="Sent" data-tick="single" />;
  }
  if (status === 'delivered') {
    return <CheckCheck size={16} className="tick tick--double" aria-label="Delivered" data-tick="double" />;
  }
  return <CheckCheck size={16} className="tick tick--blue" aria-label="Read" data-tick="read" />;
}

function isOnlyEmoji(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 14) return false;
  try {
    return /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s)+$/u.test(trimmed) && /\p{Extended_Pictographic}/u.test(trimmed);
  } catch {
    return false;
  }
}

interface MessageBubbleProps {
  message: ChatMessage;
  isMine: boolean;
  onReact: (id: string, emoji: string) => void;
  onOpenMedia: (url: string, mime: string, title: string) => void;
}

export function MessageBubble({ message, isMine, onReact, onOpenMedia }: MessageBubbleProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerBelow, setPickerBelow] = useState(false);
  const [customEmoji, setCustomEmoji] = useState('');
  const [remaining, setRemaining] = useState<number | null>(null);
  const [loadedMedia, setLoadedMedia] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const payload: MessagePayload = message.payload;
  const isMedia = payload.kind === 'image' || payload.kind === 'gif';
  const burning = message.status === 'read' && !message.vanishing;
  const vanishing = !!message.vanishing;

  useEffect(() => {
    if (!burning || !message.vanishAt || vanishing) {
      setRemaining(null);
      return;
    }
    const update = () => setRemaining(Math.max(0, Math.ceil((message.vanishAt! - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 100);
    return () => window.clearInterval(timer);
  }, [burning, message.vanishAt, vanishing]);

  useLayoutEffect(() => {
    if (!pickerOpen) {
      setPickerBelow(false);
      return;
    }
    const tools = toolsRef.current;
    const picker = tools?.querySelector<HTMLElement>('.reaction-picker');
    if (!tools || !picker) return;
    const place = () => {
      const toolsRect = tools.getBoundingClientRect();
      const pickerRect = picker.getBoundingClientRect();
      const header = document.querySelector<HTMLElement>('.chat-header');
      const topLimit = (header?.getBoundingClientRect().bottom ?? 0) + 8;
      setPickerBelow(pickerRect.top < topLimit && toolsRect.bottom + 8 + pickerRect.height <= window.innerHeight);
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [pickerOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (toolsRef.current && !toolsRef.current.contains(e.target as Node)) setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPickerOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickerOpen]);

  const myReaction = message.reactions.me;
  const peerReaction = message.reactions.peer;
  const reactions: Array<{ emoji: string; count: number; mine: boolean }> = [];
  if (myReaction) reactions.push({ emoji: myReaction, count: peerReaction === myReaction ? 2 : 1, mine: true });
  if (peerReaction && peerReaction !== myReaction) reactions.push({ emoji: peerReaction, count: 1, mine: false });

  const burnMs = message.readAt && message.vanishAt ? Math.max(400, message.vanishAt - message.readAt) : 10_000;

  function closePicker() {
    setPickerOpen(false);
    setCustomEmoji('');
  }

  function submitCustomEmoji(e: FormEvent) {
    e.preventDefault();
    const emoji = cleanEmoji(customEmoji);
    if (!emoji) return;
    onReact(message.id, emoji);
    closePicker();
  }

  return (
    <div
      className={`msg-row ${isMine ? 'msg-row--me' : 'msg-row--them'} ${vanishing ? 'is-vanishing' : ''} ${burning ? 'is-burning' : ''}`}
      data-message-id={message.id}
      data-status={message.status}
    >
      <div className="msg-stack">
        <div
          className={[
            'bubble',
            isMine ? 'bubble--me' : 'bubble--them',
            payload.kind === 'text' && isOnlyEmoji(payload.text) ? 'bubble--jumbo' : '',
            payload.kind === 'gif' ? 'bubble--gif' : '',
            payload.kind === 'image' ? 'bubble--image' : '',
            burning ? 'is-burning' : '',
            vanishing ? 'is-vanishing' : '',
          ].filter(Boolean).join(' ')}
          style={burning ? ({ '--burn-ms': `${burnMs}ms` } as CSSProperties) : undefined}
        >
          {burning && <span className="burn-strip" aria-hidden="true" />}

          {vanishing ? (
            <div className="bubble-vanishing">
              <Flame size={15} />
              <span>Vanishing…</span>
            </div>
          ) : payload.kind === 'text' ? (
            <div className="bubble-text">{payload.text}</div>
          ) : (
            <div className="bubble-media">
              <div className={`media-frame ${payload.kind === 'gif' ? 'media-frame--gif' : ''}`}>
                {message.mediaUrl ? (
                  <>
                    <img
                      src={message.mediaUrl}
                      alt={payload.kind === 'gif' ? payload.title : (payload.caption || 'Encrypted image')}
                      draggable={false}
                      className={loadedMedia ? 'is-loaded' : ''}
                      onLoad={() => setLoadedMedia(true)}
                      onClick={() => onOpenMedia(message.mediaUrl!, payload.media.mime, payload.kind === 'gif' ? payload.title : 'Encrypted image')}
                    />
                    {!loadedMedia && <span className="media-shimmer" aria-hidden="true" />}
                    {payload.kind === 'gif' && <span className="gif-badge">GIF</span>}
                  </>
                ) : message.mediaLoading ? (
                  <div className="media-decrypting">
                    <LoaderCircle size={20} className="spin" />
                    <span>Decrypting…</span>
                  </div>
                ) : (
                  <div className="media-decrypting media-decrypting--failed">
                    <ImageOff size={20} />
                    <span>Unavailable</span>
                  </div>
                )}
              </div>
              {payload.kind === 'gif' && <div className="gif-caption">{payload.title}</div>}
              {payload.kind === 'image' && payload.caption && <div className="image-caption">{payload.caption}</div>}
            </div>
          )}

          {!vanishing && (
            <div className="msg-meta">
              {burning && remaining !== null && (
                <span className="burn-count" aria-label={`Vanishing in ${remaining} seconds`}>
                  <Flame size={11} /> {Math.max(1, remaining)}s
                </span>
              )}
              <time dateTime={new Date(message.createdAt).toISOString()}>{formatClock(message.createdAt)}</time>
              {isMine && <Ticks status={message.status} />}
            </div>
          )}
        </div>

        {reactions.length > 0 && !vanishing && (
          <div className={`reactions ${isMine ? 'reactions--me' : ''}`}>
            {reactions.map((r) => (
              <span
                key={r.emoji}
                className={`reaction-pill ${r.mine ? 'is-mine' : ''}`}
                title={r.mine ? 'Your reaction' : 'Their reaction'}
              >
                <span>{r.emoji}</span>
                {r.count > 1 && <small>{r.count}</small>}
              </span>
            ))}
          </div>
        )}
      </div>

      {!vanishing && (
        <div className={`msg-tools ${pickerOpen ? 'is-open' : ''}`} ref={toolsRef}>
          <button
            type="button"
            className="msg-tool-btn"
            onClick={() => setPickerOpen((v) => !v)}
            aria-label="React to message"
            title="React"
          >
            <SmilePlus size={16} />
          </button>
          {pickerOpen && (
            <div className={`reaction-picker ${isMine ? 'reaction-picker--me' : ''} ${pickerBelow ? 'reaction-picker--below' : ''}`} role="dialog" aria-label="Pick a reaction">
              <div className="reaction-picker-head">
                <span>React</span>
                <button type="button" onClick={closePicker} aria-label="Close reactions"><X size={13} /></button>
              </div>
              <div className="reaction-grid">
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className={myReaction === emoji ? 'is-active' : ''}
                    onClick={() => {
                      onReact(message.id, emoji);
                      closePicker();
                    }}
                    aria-label={`React with ${emoji}`}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              <form className="reaction-custom" onSubmit={submitCustomEmoji}>
                <input
                  value={customEmoji}
                  onChange={(e) => setCustomEmoji(e.target.value)}
                  placeholder="Any emoji…"
                  aria-label="React with any emoji"
                  maxLength={16}
                  autoComplete="off"
                  spellCheck={false}
                />
                <button type="submit" disabled={!cleanEmoji(customEmoji)}>React</button>
              </form>
              {myReaction && (
                <button
                  type="button"
                  className="reaction-remove"
                  onClick={() => { onReact(message.id, ''); closePicker(); }}
                >
                  Remove my reaction
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
