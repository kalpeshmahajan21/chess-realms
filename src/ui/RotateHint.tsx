import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Smartphone } from 'lucide-react';
import { enterLandscapePlay, isNativeApp, isPhone } from '../utils/device.ts';
import { tap } from './kit.tsx';

/**
 * Chess Realms plays sideways on phones: the board, the arena and the HUD all have room to breathe.
 * When a match is on and the phone is held upright, this asks the player to turn it (once per session they
 * can choose to stay in portrait).
 */
export function RotateHint({ active }: { active: boolean }) {
  const [portrait, setPortrait] = useState(() => typeof window !== 'undefined' && window.matchMedia('(orientation: portrait)').matches);
  const [dismissed, setDismissed] = useState(() => sessionStorage.getItem('cr_keep_portrait') === '1');
  useEffect(() => {
    const mq = window.matchMedia('(orientation: portrait)');
    const on = () => setPortrait(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  const show = active && portrait && !dismissed && isPhone() && !isNativeApp();
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          className="rotate-hint fixed inset-0 z-[60] grid place-items-center p-8 text-center"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          role="dialog"
          aria-label="Turn your phone sideways"
        >
          <div className="max-w-[300px]">
            <motion.div
              className="mx-auto mb-6 grid place-items-center"
              style={{ color: 'var(--accent)' }}
              animate={{ rotate: [0, 0, -90, -90, 0] }}
              transition={{ duration: 2.6, times: [0, 0.25, 0.5, 0.85, 1], repeat: Infinity, ease: 'easeInOut' }}
              aria-hidden="true"
            >
              <Smartphone size={64} strokeWidth={1.4} />
            </motion.div>
            <h2 className="t-title2">Turn your phone sideways</h2>
            <p className="t-subhead c-2 mt-2">Chess Realms is made for landscape: a bigger board and the whole arena around it.</p>
            <button className="btn btn-primary mt-6 w-full" onClick={() => { tap(); void enterLandscapePlay(); }}>
              Go fullscreen
            </button>
            <button
              className="btn btn-ghost mt-2 w-full"
              onClick={() => {
                tap();
                sessionStorage.setItem('cr_keep_portrait', '1');
                setDismissed(true);
              }}
            >
              Keep playing upright
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
