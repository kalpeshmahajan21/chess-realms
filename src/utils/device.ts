/** Phone-specific presentation: landscape play, fullscreen, and offline support. */

/** A phone (not a tablet or computer): touch-first with a small shortest side. */
export function isPhone(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches && !window.matchMedia?.('(any-pointer: fine)').matches;
  return !!coarse && Math.min(screen.width, screen.height) < 600;
}

/** Running inside the Android/iOS app shell (Capacitor), where the native side locks orientation itself. */
export function isNativeApp(): boolean {
  return typeof window !== 'undefined' && !!(window as Window & { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();
}

/**
 * On phones, go fullscreen and turn to landscape for the match. Must run inside a tap (browsers only allow
 * fullscreen and orientation lock from a user gesture). Silently does nothing where unsupported (iOS Safari).
 */
export async function enterLandscapePlay(): Promise<void> {
  if (!isPhone() || isNativeApp()) return;
  try {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    }
    const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    await o.lock?.('landscape');
  } catch {
    // Not allowed here: the rotate hint covers it.
  }
}

/** Register the offline service worker (production web build only). */
export function registerServiceWorker() {
  if (!import.meta.env.PROD || isNativeApp() || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

/**
 * Publish the height left above an on-screen keyboard as --visible-h (see .sheet-layer in index.css), and keep
 * the field being typed in on screen.
 */
export function trackKeyboard() {
  const vv = window.visualViewport;
  if (!vv) return;
  const update = () => {
    const open = window.innerHeight - vv.height * vv.scale > 120 && vv.scale < 1.05;
    const root = document.documentElement;
    root.dataset.keyboard = open ? 'open' : 'closed';
    root.style.setProperty('--visible-h', `${Math.round(vv.height)}px`);
    if (open) requestAnimationFrame(() => (document.activeElement as HTMLElement | null)?.scrollIntoView?.({ block: 'center' }));
  };
  vv.addEventListener('resize', update);
  update();
}
