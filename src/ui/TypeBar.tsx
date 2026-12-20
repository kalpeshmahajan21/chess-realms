import React, { useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Check } from 'lucide-react';
import { isTouchDevice } from '../config/quality.ts';
import { isNativeApp } from '../utils/device.ts';
import { tap } from './kit.tsx';

/*
 * Typing on a phone held sideways leaves about a quarter of the screen above the keyboard. Instead of squeezing a
 * whole dialog in there, tapping a text field opens this bar: label, field and button in one row, always visible.
 */
interface TypeRequest {
  label: string;
  value: string;
  placeholder?: string;
  maxLength?: number;
  uppercase?: boolean;
  action?: string;
  onChange: (v: string) => void;
  onSubmit?: (v: string) => void;
}

let openBar: ((r: TypeRequest) => void) | null = null;

export const usesTypeBar = () => isTouchDevice() || isNativeApp();

export function TypeBar() {
  const [req, setReq] = useState<TypeRequest | null>(null);
  const [value, setValue] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    openBar = r => {
      // Mount and focus inside the tap itself: browsers only open the keyboard for a direct touch.
      flushSync(() => { setReq(r); setValue(r.value); });
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    };
    return () => { openBar = null; };
  }, []);

  // Android's "hide keyboard" arrow leaves the field focused: when the screen grows back, close the bar.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!req || !vv) return;
    const full = Math.max(screen.width, screen.height) > 0 ? Math.min(screen.width, screen.height) : 0;
    let wasSmall = vv.height < full * 0.7;
    const check = () => {
      const small = vv.height < full * 0.7;
      if (wasSmall && !small) setReq(null);
      wasSmall = small;
    };
    vv.addEventListener('resize', check);
    return () => vv.removeEventListener('resize', check);
  }, [req]);

  if (!req) return null;
  const change = (v: string) => {
    const next = req.uppercase ? v.toUpperCase() : v;
    setValue(next);
    req.onChange(next);
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    tap();
    setReq(null);
    req.onSubmit?.(value);
  };
  return createPortal(
    <div className="type-layer" onPointerDown={e => { if (e.target === e.currentTarget) setReq(null); }}>
      <form className="type-bar" onSubmit={submit}>
        <label className="type-label" htmlFor="type-bar-input">{req.label}</label>
        <div className="type-row">
          <input
            id="type-bar-input"
            ref={input}
            className={`field ${req.uppercase ? 't-mono tracking-widest' : ''}`}
            value={value}
            placeholder={req.placeholder}
            maxLength={req.maxLength}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize={req.uppercase ? 'characters' : 'words'}
            enterKeyHint="done"
            onChange={e => change(e.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={!value.trim()} onPointerDown={e => e.preventDefault()}>
            <Check size={18} strokeWidth={2.6} /> {req.action ?? 'Done'}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}

/** A text field that types in place on computers and through the bar on phones and tablets. */
export function TextField({
  label, value, onChange, onSubmit, action, uppercase, className = 'field', placeholder, maxLength, autoFocus,
}: Omit<TypeRequest, 'onSubmit'> & { onSubmit?: (v: string) => void; className?: string; autoFocus?: boolean }) {
  const viaBar = usesTypeBar();
  const open = () => openBar?.({ label, value, placeholder, maxLength, uppercase, action, onChange, onSubmit });
  return (
    <input
      className={className}
      value={value}
      placeholder={placeholder}
      maxLength={maxLength}
      aria-label={label}
      autoFocus={autoFocus && !viaBar}
      readOnly={viaBar}
      inputMode={viaBar ? 'none' : undefined}
      onClick={viaBar ? open : undefined}
      onChange={e => onChange(uppercase ? e.target.value.toUpperCase() : e.target.value)}
      onKeyDown={e => {
        if (e.key !== 'Enter' || !onSubmit || e.currentTarget.form) return;
        if (value.trim()) onSubmit(value);
      }}
    />
  );
}
