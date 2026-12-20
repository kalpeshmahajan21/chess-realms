import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import '@fontsource/cinzel/600.css';
import '@fontsource/cinzel/700.css';
import '@fontsource-variable/manrope';
import './index.css';
import { isTouchDevice } from './config/quality.ts';
import { isNativeApp, registerServiceWorker, trackKeyboard } from './utils/device.ts';

createRoot(document.getElementById('root')!).render(<App />);
registerServiceWorker();
trackKeyboard();
if (isTouchDevice() || isNativeApp()) document.documentElement.dataset.touch = '';
