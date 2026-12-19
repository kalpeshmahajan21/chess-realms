import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { Accessibility, Camera, CloudDownload, Clapperboard, Crown, Eye, Gauge, Grid3x3, Hand, Music, Rotate3d, ShieldCheck, Sparkles, Swords, Type, Volume2, VolumeX } from 'lucide-react';
import { game } from '../game/GameController.ts';
import { useStore } from '../game/store.ts';
import { resolveQuality } from '../config/quality.ts';
import type { CinematicMode, GameSettings, GraphicsQuality, PieceSetId, TextSize } from '../types.ts';
import { Segmented, Sheet, Slider, Switch, spring, tap } from './kit.tsx';
import { ALL_ARENAS, downloadAllArenas, offlineArenaCount } from '../render/realms/prefetch.ts';
import { isNativeApp } from '../utils/device.ts';

type Tab = 'game' | 'graphics' | 'audio' | 'access';

export function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const st = useStore(game.store, s => s.settings);
  const [tab, setTab] = useState<Tab>('game');
  const set = (patch: Partial<GameSettings>) => game.updateSettings(patch);

  return (
    <Sheet open={open} onClose={onClose} title="Settings" width={540}>
      <div className="px-6 pb-4">
        <div className="set-tabs" role="tablist" aria-label="Settings section">
          {TABS.map(t => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className="set-tab"
              onClick={() => { if (tab !== t.id) { tap(); setTab(t.id); } }}
            >
              {tab === t.id && <motion.span layoutId="set-tab-bg" className="set-tab-bg" transition={spring} />}
              <t.icon size={18} strokeWidth={2.2} />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="scroll-y px-6 pb-6 space-y-5" style={{ minHeight: 340 }}>
        {tab === 'game' && (
          <>
            <Group title="Board">
              <Row icon={Grid3x3} label="Show legal moves" hint="Dots for moves, rings for captures">
                <Switch label="Show legal moves" checked={st.showLegalMoves} onChange={v => set({ showLegalMoves: v })} />
              </Row>
              <Row icon={Crown} label="Coordinates">
                <Switch label="Coordinates" checked={st.showCoordinates} onChange={v => set({ showCoordinates: v })} />
              </Row>
              <Row icon={Rotate3d} label="Rotate camera each turn" hint="Local two-player games">
                <Switch label="Rotate camera each turn" checked={st.autoRotateCamera} onChange={v => set({ autoRotateCamera: v })} />
              </Row>
              <Row icon={ShieldCheck} label="Confirm before resigning">
                <Switch label="Confirm before resigning" checked={st.confirmResign} onChange={v => set({ confirmResign: v })} />
              </Row>
            </Group>
            <Group title="Cinematics">
              <Row
                icon={Clapperboard}
                label="Capture cinematics"
                hint={st.reducedMotion ? 'Paused while Reduce motion is on' : 'A short close-up on every capture · click or Space to skip'}
              >
                <Switch
                  label="Capture cinematics"
                  checked={st.cinematics !== 'off'}
                  onChange={v => set({ cinematics: (v ? 'all' : 'off') as CinematicMode })}
                />
              </Row>
            </Group>
            <Group title="Piece set">
              <div className="p-3">
                <Segmented<PieceSetId>
                  label="Piece set"
                  value={st.pieceSet}
                  onChange={v => set({ pieceSet: v })}
                  options={[
                    { value: 'staunton', label: 'Tournament Staunton' },
                    { value: 'warrior', label: 'Gilded Warriors' },
                  ]}
                />
              </div>
            </Group>
          </>
        )}

        {tab === 'graphics' && (
          <>
            <Group title="Quality">
              <div className="p-3">
                <div className="flex items-center gap-3 mb-3 px-1">
                  <span className="set-row-icon" aria-hidden="true"><Gauge size={16} /></span>
                  <span className="t-body">Graphics quality</span>
                </div>
                <Segmented<GraphicsQuality>
                  label="Graphics quality"
                  value={st.graphicsQuality}
                  onChange={v => set({ graphicsQuality: v })}
                  options={[
                    { value: 'auto', label: 'Auto' },
                    { value: 'low', label: 'Low' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'high', label: 'High' },
                  ]}
                />
                <p className="t-footnote c-3 mt-2 px-1">
                  {st.graphicsQuality === 'auto' ? `Auto picked ${resolveQuality('auto')} for this device. ` : ''}
                  Resolution also adapts automatically to keep play smooth.
                </p>
              </div>
            </Group>
            <Group title="Atmosphere">
              <Row icon={Sparkles} label="Ambient effects" hint="Petals, embers, dust and arena animation">
                <Switch label="Ambient effects" checked={st.ambientEffects} onChange={v => set({ ambientEffects: v })} />
              </Row>
            </Group>
            {!isNativeApp() && (
              <Group title="Offline">
                <OfflineRow />
              </Group>
            )}
          </>
        )}

        {tab === 'audio' && (
          <Group title="Sound">
            <Row icon={VolumeX} label="Mute all">
              <Switch label="Mute all" checked={st.muted} onChange={v => set({ muted: v })} />
            </Row>
            <SliderRow icon={Volume2} label="Master" value={st.masterVolume} onChange={v => set({ masterVolume: v })} disabled={st.muted} />
            <SliderRow icon={Music} label="Music & ambience" value={st.musicVolume} onChange={v => set({ musicVolume: v })} disabled={st.muted} />
            <SliderRow icon={Swords} label="Sound effects" value={st.sfxVolume} onChange={v => set({ sfxVolume: v })} disabled={st.muted} />
          </Group>
        )}

        {tab === 'access' && (
          <>
            <Group title="Motion">
              <Row icon={Accessibility} label="Reduce motion" hint="Instant moves, no cinematics, shake or idle drift">
                <Switch label="Reduce motion" checked={st.reducedMotion} onChange={v => set({ reducedMotion: v })} />
              </Row>
              <Row icon={Hand} label="Haptics" hint="Vibration on supported phones">
                <Switch label="Haptics" checked={st.haptics} onChange={v => set({ haptics: v })} />
              </Row>
            </Group>
            <Group title="Visibility">
              <Row icon={Eye} label="High-visibility move hints" hint="Large green dots and red capture rings">
                <Switch label="High-visibility move hints" checked={st.highVisibilityHints} onChange={v => set({ highVisibilityHints: v })} />
              </Row>
              <div className="row">
                <span className="set-row-icon" aria-hidden="true"><Type size={16} /></span>
                <span className="row-label t-body">Text size</span>
                <Segmented<TextSize>
                  label="Text size"
                  className="w-[210px]"
                  value={st.textSize}
                  onChange={v => set({ textSize: v })}
                  options={[
                    { value: 'small', label: 'A−' },
                    { value: 'default', label: 'A' },
                    { value: 'large', label: 'A+' },
                  ]}
                />
              </div>
            </Group>
            <Group title="Camera">
              <SliderRow icon={Camera} label="Orbit sensitivity" value={st.cameraSensitivity} min={0.4} max={2} onChange={v => set({ cameraSensitivity: v })} format={v => `${v.toFixed(1)}×`} />
            </Group>
          </>
        )}
      </div>
    </Sheet>
  );
}

type Icon = React.ComponentType<{ size?: number; strokeWidth?: number }>;

/** Store every arena on the device at full quality, so they open instantly and work with no connection. */
function OfflineRow() {
  const total = ALL_ARENAS.length;
  const [ready, setReady] = useState<number | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; mb: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    offlineArenaCount().then(n => live && setReady(n)).catch(() => live && setReady(0));
    return () => {
      live = false;
    };
  }, []);
  const busy = !!progress && progress.done < progress.total;
  const start = async () => {
    tap();
    setFailed(false);
    const ok = await downloadAllArenas((done, all, bytes) => setProgress({ done, total: all, mb: bytes / 1048576 }));
    setFailed(!ok);
    setReady(await offlineArenaCount().catch(() => 0));
  };
  const allReady = ready === total;
  const hint = busy
    ? `Downloading… ${Math.round((progress!.done / progress!.total) * 100)}% (${progress!.mb.toFixed(0)} MB)`
    : failed
      ? 'Some files did not download. Check your connection and try again.'
      : allReady
        ? 'All arenas are stored on this device at full quality and play offline.'
        : `${ready ?? '…'} of ${total} arenas stored. Download the rest to play offline and skip loading.`;
  return (
    <div className="row">
      <span className="set-row-icon" aria-hidden="true"><CloudDownload size={16} /></span>
      <div className="row-label">
        <div className="t-body">Arenas offline</div>
        <div className="t-footnote c-3">{hint}</div>
        {busy && (
          <div className="mt-2 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--fill-2)' }}>
            <div className="h-full rounded-full" style={{ width: `${(progress!.done / progress!.total) * 100}%`, background: 'var(--accent)', transition: 'width 0.2s' }} />
          </div>
        )}
      </div>
      <button className="btn btn-secondary btn-sm" disabled={busy || allReady} onClick={() => void start()}>
        {allReady ? 'Ready' : busy ? 'Working' : 'Download'}
      </button>
    </div>
  );
}

const TABS: { id: Tab; label: string; icon: Icon }[] = [
  { id: 'game', label: 'Game', icon: Swords },
  { id: 'graphics', label: 'Graphics', icon: Sparkles },
  { id: 'audio', label: 'Sound', icon: Music },
  { id: 'access', label: 'Comfort', icon: Accessibility },
];

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <div className="ornament-title mb-2.5 px-1">{title}</div>
      <div className="group-card">{children}</div>
    </section>
  );
}

function Row({ label, hint, icon: I, children }: { label: string; hint?: string; icon?: Icon; children: React.ReactNode }) {
  return (
    <div className="row">
      {I && <span className="set-row-icon" aria-hidden="true"><I size={16} /></span>}
      <div className="row-label">
        <div className="t-body">{label}</div>
        {hint && <div className="t-footnote c-3">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

function SliderRow({ label, value, onChange, min = 0, max = 1, disabled, format, icon: I }: { label: string; value: number; onChange: (v: number) => void; min?: number; max?: number; disabled?: boolean; format?: (v: number) => string; icon?: Icon }) {
  return (
    <div className="row" style={{ opacity: disabled ? 0.4 : 1, pointerEvents: disabled ? 'none' : undefined }}>
      {I && <span className="set-row-icon" aria-hidden="true"><I size={16} /></span>}
      <div className="row-label">
        <div className="flex justify-between">
          <span className="t-body">{label}</span>
          <span className="t-subhead c-2 tabular">{format ? format(value) : `${Math.round(value * 100)}%`}</span>
        </div>
        <Slider label={label} value={value} min={min} max={max} step={0.01} onChange={onChange} />
      </div>
    </div>
  );
}
