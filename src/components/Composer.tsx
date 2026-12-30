import {
  useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent,
} from 'react';
import { ImagePlus, LoaderCircle, Send, Smile, X } from 'lucide-react';
import type { GifItem } from '../types';
import { GifPicker } from './GifPicker';

const INSERT_EMOJIS = [
  '😀', '😂', '🥹', '😍', '🥰', '😘', '😎', '🤔', '😴', '😭', '🔥', '✨',
  '💀', '👀', '🙌', '👏', '🫶', '💚', '💜', '🌙', '☕', '🍜', '🎉', '❤️',
];

const MAX_TEXT = 4000;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

interface ComposerProps {
  partnerName: string;
  gifs: GifItem[] | null;
  connected: boolean;
  onSendText: (text: string) => Promise<boolean>;
  onSendGif: (gif: GifItem) => Promise<boolean>;
  onSendImage: (file: File) => Promise<boolean>;
  onTypingActivity: () => void;
  onStopTyping: () => void;
  toast: (t: { kind: 'info' | 'success' | 'warning' | 'error'; title: string; detail?: string }) => void;
}

export function Composer({
  partnerName, gifs, connected, onSendText, onSendGif, onSendImage, onTypingActivity, onStopTyping, toast,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [sendingText, setSendingText] = useState(false);
  const [sendingGifId, setSendingGifId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [gifOpen, setGifOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const gifWrapRef = useRef<HTMLDivElement>(null);
  const gifPickerRef = useRef<HTMLDivElement>(null);
  const emojiWrapRef = useRef<HTMLDivElement>(null);
  const dragDepthRef = useRef(0);

  const busy = sendingText || uploading || sendingGifId !== null;
  const disabled = !connected;

  function resizeArea() {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }

  useEffect(() => {
    resizeArea();
    // Re-measure once layout settles (mobile media queries, fonts, viewport changes).
    const raf = requestAnimationFrame(resizeArea);
    const onResize = () => resizeArea();
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, [text]);

  // Close popovers on outside click / Escape.
  useEffect(() => {
    if (!gifOpen && !emojiOpen) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      const gifInside = (gifWrapRef.current?.contains(target) ?? false) || (gifPickerRef.current?.contains(target) ?? false);
      if (gifOpen && !gifInside) setGifOpen(false);
      if (emojiOpen && emojiWrapRef.current && !emojiWrapRef.current.contains(target)) setEmojiOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { setGifOpen(false); setEmojiOpen(false); }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [gifOpen, emojiOpen]);

  useEffect(() => {
    if (!connected) onStopTyping();
  }, [connected, onStopTyping]);

  async function sendCurrentText() {
    const trimmed = text.trim();
    if (!trimmed || busy || disabled) return;
    setSendingText(true);
    const ok = await onSendText(trimmed);
    setSendingText(false);
    if (ok) {
      setText('');
      onStopTyping();
      requestAnimationFrame(() => {
        resizeArea();
        areaRef.current?.focus();
      });
    }
  }

  async function handleImageFile(file: File) {
    if (!file.type.startsWith('image/')) {
      return false;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast({ kind: 'warning', title: 'Image is too large', detail: 'Keep encrypted images under 12 MB.' });
      return false;
    }
    setUploading(true);
    const ok = await onSendImage(file);
    setUploading(false);
    return ok;
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendCurrentText();
    }
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const value = e.target.value.slice(0, MAX_TEXT);
    setText(value);
    if (value.trim()) onTypingActivity();
    else onStopTyping();
  }

  async function onFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleImageFile(file);
  }

  async function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItem = items.find((it) => it.kind === 'file' && it.type.startsWith('image/'));
    if (imageItem) {
      const file = imageItem.getAsFile();
      if (file) {
        e.preventDefault();
        await handleImageFile(file);
      }
    }
  }

  function onDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  }

  async function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const file = Array.from(e.dataTransfer?.files || []).find((f) => f.type.startsWith('image/'));
    if (file) await handleImageFile(file);
  }

  async function pickGif(gif: GifItem) {
    if (sendingGifId || !connected) return;
    setSendingGifId(gif.id);
    const ok = await onSendGif(gif);
    setSendingGifId(null);
    if (ok) setGifOpen(false);
  }

  function insertEmoji(emoji: string) {
    const el = areaRef.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const next = (text.slice(0, start) + emoji + text.slice(end)).slice(0, MAX_TEXT);
    setText(next);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = Math.min(start + emoji.length, next.length);
      el?.setSelectionRange(pos, pos);
      resizeArea();
    });
    if (next.trim()) onTypingActivity();
  }

  return (
    <div
      className={`composer-dock ${dragOver ? 'is-dragging' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragOver && (
        <div className="drop-veil">
          <ImagePlus size={26} />
          <span>Drop to encrypt &amp; send</span>
        </div>
      )}

      <div className="composer">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="sr-only"
          onChange={onFileChange}
          aria-label="Attach an image"
          tabIndex={-1}
        />

        <div className="composer-tools">
          <button
            type="button"
            className="composer-tool"
            onClick={() => fileRef.current?.click()}
            disabled={disabled || busy}
            aria-label="Send an image"
            title="Send an image (encrypted)"
          >
            {uploading ? <LoaderCircle size={20} className="spin" /> : <ImagePlus size={20} />}
          </button>

          <div className="composer-pop-wrap" ref={emojiWrapRef}>
            <button
              type="button"
              className={`composer-tool ${emojiOpen ? 'is-active' : ''}`}
              onClick={() => { setEmojiOpen((v) => !v); setGifOpen(false); }}
              disabled={disabled}
              aria-label="Insert an emoji"
              aria-expanded={emojiOpen}
              title="Emoji"
            >
              <Smile size={20} />
            </button>
            {emojiOpen && (
              <div className="emoji-pop" role="dialog" aria-label="Insert emoji">
                <div className="emoji-pop-head">
                  <span>Quick emoji</span>
                  <button type="button" onClick={() => setEmojiOpen(false)} aria-label="Close emoji picker"><X size={13} /></button>
                </div>
                <div className="emoji-grid">
                  {INSERT_EMOJIS.map((emoji) => (
                    <button key={emoji} type="button" onClick={() => insertEmoji(emoji)} aria-label={`Insert ${emoji}`}>{emoji}</button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="composer-pop-wrap" ref={gifWrapRef}>
            <button
              type="button"
              className={`composer-tool composer-tool--gif ${gifOpen ? 'is-active' : ''}`}
              onClick={() => { setGifOpen((v) => !v); setEmojiOpen(false); }}
              disabled={disabled}
              aria-label="Open reaction GIFs"
              aria-expanded={gifOpen}
              title="Reaction GIFs"
            >
              {sendingGifId ? <LoaderCircle size={17} className="spin" /> : <span className="gif-text-icon">GIF</span>}
            </button>
          </div>
        </div>

        <textarea
          ref={areaRef}
          className="composer-input"
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={(e) => void onPaste(e)}
          placeholder={disabled ? 'Reconnecting to your encrypted relay…' : `Message ${partnerName}…`}
          aria-label="Message"
          maxLength={MAX_TEXT}
          disabled={disabled}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />

        {text.length > MAX_TEXT - 500 && (
          <span className="composer-count">{MAX_TEXT - text.length}</span>
        )}

        <button
          type="button"
          className="send-btn"
          onClick={() => void sendCurrentText()}
          disabled={disabled || busy || !text.trim()}
          aria-label="Send message"
          title="Send (Enter)"
        >
          {sendingText ? <LoaderCircle size={19} className="spin" /> : <Send size={19} />}
        </button>
      </div>

      {gifOpen && (
        <>
          <button type="button" className="gif-scrim" aria-label="Close GIF picker" onClick={() => setGifOpen(false)} />
          <div className="gif-picker-anchor" ref={gifPickerRef}>
            <GifPicker
              gifs={gifs}
              onPick={(gif) => void pickGif(gif)}
              onClose={() => setGifOpen(false)}
              busy={sendingGifId !== null}
            />
          </div>
        </>
      )}

      <div className="composer-hint">
        <span><kbd>Enter</kbd> send · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line</span>
        <span className="composer-hint-e2ee"><span className="status-dot status-dot--mint" /> Encrypted on this device</span>
      </div>
    </div>
  );
}
