import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { getNativePlatform } from './api/client';
import './styles/index.css';

document.documentElement.dataset.platform = getNativePlatform();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => Promise.all(regs.map((r) => r.unregister())))
    .catch(() => undefined);
}

// Reset any residual viewport scroll offset after iOS soft-keyboard dismissal
window.addEventListener('focusout', () => {
  window.setTimeout(() => {
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }, 60);
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
