import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/manrope';
import '@fontsource/instrument-serif/400.css';
import '@fontsource/instrument-serif/400-italic.css';
import './styles/index.css';
import App from './App';

// Screen sharing is intentionally disabled in Sotto. The relay also sends
// `Permissions-Policy: display-capture=()`, but lock the browser API down here
// too so no script in the app can capture a screen or window.
try {
  if (typeof navigator !== 'undefined' && navigator.mediaDevices) {
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      configurable: false,
      writable: false,
      value: () => Promise.reject(
        new DOMException('Screen sharing is disabled in Sotto.', 'NotAllowedError'),
      ),
    });
  }
} catch {
  /* ignore if the browser refuses to redefine the method */
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Offline shell caching only in production builds.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
