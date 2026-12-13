import { createRoot } from 'react-dom/client';
import { PopupPreferencesProvider } from '../popup/preferences';
import { CaptureFrameApp } from './App';
import { bindCaptureFrame } from './frame-connection';
import '../popup/popup.css';
import '../popup/redesign.css';
import '../shared/ui/brand-header.css';
import './frame.css';
import { initCryptoCore } from '../shared/crypto/core';

const container = document.getElementById('root');
if (!container) throw new Error('Capture frame root missing');
const root = createRoot(container);
// The boot message arrives on the iframe load event, which does not wait for a top-level await.
const core = initCryptoCore();
const stop = bindCaptureFrame(window,
  () => chrome.runtime.connect({ name: 'palladin.inline-capture-review.frame.v1' }),
  connection => void core.then(
    () => root.render(<PopupPreferencesProvider><CaptureFrameApp connection={connection} /></PopupPreferencesProvider>),
    connection.failed),
  () => root.render(null));
window.addEventListener('pagehide', stop, { once: true });
