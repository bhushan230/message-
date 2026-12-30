import { useMemo, useState } from 'react';
import { Search, Sparkles, X } from 'lucide-react';
import type { GifItem } from '../types';

const CATEGORIES = ['All', 'Love', 'Haha', 'Hype', 'Mood', 'Cute', 'Hello'];

interface GifPickerProps {
  gifs: GifItem[] | null;
  onPick: (gif: GifItem) => void;
  onClose: () => void;
  busy?: boolean;
}

export function GifPicker({ gifs, onPick, onClose, busy = false }: GifPickerProps) {
  const [category, setCategory] = useState('All');
  const [query, setQuery] = useState('');

  const filtered = useMemo(() => {
    if (!gifs) return [];
    const q = query.trim().toLowerCase();
    return gifs.filter((g) => {
      if (category !== 'All' && !g.categories.includes(category.toLowerCase())) return false;
      if (!q) return true;
      return `${g.title} ${g.tags}`.toLowerCase().includes(q);
    });
  }, [gifs, category, query]);

  return (
    <div className="gif-picker" role="dialog" aria-label="Reaction GIFs">
      <div className="gif-head">
        <div className="gif-title">
          <span className="gif-title-icon"><Sparkles size={15} /></span>
          <div>
            <strong>Reaction GIFs</strong>
            <small>Encrypted before they leave your device</small>
          </div>
        </div>
        <button type="button" className="icon-btn icon-btn--ghost" onClick={onClose} aria-label="Close GIF picker">
          <X size={17} />
        </button>
      </div>

      <div className="gif-search">
        <Search size={16} />
        <input
          type="search"
          placeholder="Search moods, moments, chaos…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search GIFs"
          autoFocus
        />
        {query && (
          <button type="button" onClick={() => setQuery('')} aria-label="Clear search"><X size={14} /></button>
        )}
      </div>

      <div className="gif-cats" role="tablist" aria-label="GIF categories">
        {CATEGORIES.map((cat) => (
          <button
            key={cat}
            type="button"
            role="tab"
            aria-selected={category === cat}
            className={category === cat ? 'is-active' : ''}
            onClick={() => setCategory(cat)}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="gif-grid-wrap">
        {!gifs ? (
          <div className="gif-skeletons" aria-label="Loading GIFs">
            {Array.from({ length: 9 }).map((_, i) => <span key={i} style={{ animationDelay: `${i * 70}ms` }} />)}
          </div>
        ) : filtered.length === 0 ? (
          <div className="gif-empty">
            <span>Nothing matches “{query}”.</span>
            <small>Try “hug”, “laugh”, “fire” or browse a category.</small>
          </div>
        ) : (
          <div className="gif-grid">
            {filtered.map((gif) => (
              <button
                key={gif.id}
                type="button"
                className="gif-tile"
                onClick={() => onPick(gif)}
                disabled={busy}
                title={`Send “${gif.title}”`}
                aria-label={`Send GIF: ${gif.title}`}
              >
                <img src={gif.file} alt={gif.title} loading="lazy" draggable={false} />
                <span className="gif-tile-title">{gif.title}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="gif-foot">
        <span>{gifs ? `${filtered.length} of ${gifs.length} picks` : 'Loading library…'}</span>
        <span>GIFs by GIPHY · sent as encrypted media</span>
      </div>
    </div>
  );
}
