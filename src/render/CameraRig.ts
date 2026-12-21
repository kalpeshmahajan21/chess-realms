import * as THREE from 'three';
import { damp, dampAngle } from './anim.ts';

interface View {
  azimuth: number; // 0 = behind White (+z), PI = behind Black
  polar: number; // angle from vertical
  distance: number;
  target: THREE.Vector3;
  /** Where the target sits on screen, as a fraction of the viewport away from its centre (right / down). */
  ox: number;
  oy: number;
}

/** What the player changed about a seat view by dragging and pinching. Kept when the camera changes sides. */
interface Adjust {
  azimuth: number;
  polar: number;
  zoom: number;
}

const ADJUST_KEY = 'cr_view_adjust_v1';
const TURN_SWING = 0.95; // seconds for the camera to walk round the board between turns

const BOARD_RADIUS = 6.1; // board + frame half-diagonal-ish, used for framing

/**
 * Smooth third-person orbit camera for the board.
 * Everything is damped so presets, turn changes, cinematics and user drags blend without snapping.
 */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  private current: View;
  private desired: View;
  private stored: View | null = null; // view to return to after a cinematic
  private track: (() => THREE.Vector3) | null = null;
  private trackLift = 0.35;
  private lambda = 4.2;
  private orbitSpeed = 0; // rad/s, for menu and victory
  private trauma = 0;
  private fovKick = 0;
  private baseFov = 40;
  private time = 0;
  private userActive = 0; // seconds since last user input (idle sway fades in)
  idleSway = true;
  sensitivity = 1;
  private aspect = 1;
  /** Fraction of the viewport height not covered by HUD (only matters on short screens). */
  private usableHeight = 1;
  private viewportHeight = 900;
  private sideHud = false;
  private insets = { left: 0, right: 0 };
  /** The seat view before the player's own changes; null while the camera is not theirs (menu, victory). */
  private base: { azimuth: number; polar: number; distance: number } | null = null;
  private adjust: Adjust = loadAdjust();
  private savesAdjust = false;
  private swing: { t: number; from: View; turn: number } | null = null;
  /** Direction of the sun: half turns pass on this side, because facing the sun makes polished floors flare white. */
  sunAzimuth = 0;
  /** Arena-specific seat angle (photo arenas sit lower so the horizon is in frame). */
  preferredPolar = 0.92;
  /** Furthest pull-back (× framing distance) and lowest tilt the player may orbit to; set per arena. */
  maxZoom = 1.7;
  maxPolar = 1.32;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(this.baseFov, aspect, 0.1, 220);
    this.aspect = aspect;
    const d = this.fitDistance(0.95);
    this.current = { azimuth: 0.6, polar: 0.95, distance: d * 1.6, target: new THREE.Vector3(0, -0.2, 0), ox: 0, oy: 0 };
    this.desired = { azimuth: 0, polar: 0.95, distance: d, target: new THREE.Vector3(0, 0, 0), ox: 0, oy: 0 };
    this.apply();
  }

  /** Distance that frames the board for the current aspect ratio and polar angle. */
  fitDistance(polar = this.desired?.polar ?? 0.95, padding = 1.08): number {
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.aspect);
    // When looking down steeply the board's projected depth shrinks; allow closer framing.
    const depthFactor = THREE.MathUtils.lerp(0.78, 1, Math.min(1, polar / 1.1));
    const needV = (BOARD_RADIUS * depthFactor) / Math.tan(vFov / 2) / this.usableHeight;
    // Horizontally only the frame's half-width (plus a little margin) has to fit.
    const needH = 5.15 / Math.tan(hFov / 2);
    return Math.max(needV * 0.86, needH) * padding;
  }

  resize(aspect: number, viewportHeight = 900, insets = { left: 0, right: 0 }) {
    this.aspect = aspect;
    this.viewportHeight = viewportHeight;
    this.insets = insets;
    // Phones held sideways put the HUD at the sides (see .hud-dock in index.css), so the board may use
    // nearly the whole height; other short screens keep bars above and below it.
    const sideHud = viewportHeight <= 520 && viewportHeight * aspect >= 600;
    this.sideHud = sideHud;
    this.usableHeight = sideHud ? 0.94 : viewportHeight < 600 ? Math.max(0.55, (viewportHeight - 150) / viewportHeight) : 1;
    this.camera.aspect = aspect;
    // Slightly wider lens in portrait so the board isn't tiny.
    this.baseFov = aspect < 0.8 ? 46 : aspect < 1.2 ? 42 : 38;
    this.camera.updateProjectionMatrix();
  }

  // ------------------------------------------------------------------ presets
  setView(azimuth: number, polar: number, distanceScale = 1, lambda = 4.2) {
    this.orbitSpeed = 0;
    this.swing = null;
    this.base = null;
    this.desired.azimuth = azimuth;
    this.desired.polar = polar;
    this.desired.distance = this.fitDistance(polar) * distanceScale;
    this.desired.ox = this.desired.oy = 0;
    this.desired.target.set(0, polar < 0.2 ? 0 : -0.15, polar < 0.2 ? 0 : 0.25 * Math.cos(azimuth));
    this.lambda = lambda;
  }

  /** Forget the player's own zoom and angle (they picked a view from the menu). */
  resetAdjust() {
    this.adjust = { azimuth: 0, polar: 0, zoom: 1 };
    saveAdjust(this.adjust);
  }

  /** A new match starts facing the board, but at the zoom and tilt the player likes. */
  resetTurnAngle() {
    this.adjust.azimuth = 0;
  }

  /** Put the player's own zoom and angle back on top of the view that was just set. */
  private keepAdjust(saves: boolean) {
    const d = this.desired;
    this.base = { azimuth: d.azimuth, polar: d.polar, distance: d.distance };
    this.savesAdjust = saves;
    d.azimuth += this.adjust.azimuth;
    d.polar = THREE.MathUtils.clamp(d.polar + this.adjust.polar, 0.0001, this.maxPolar);
    d.distance *= this.adjust.zoom;
  }

  private noteAdjust() {
    if (!this.base || this.stored) return;
    const d = this.desired;
    this.adjust = { azimuth: d.azimuth - this.base.azimuth, polar: d.polar - this.base.polar, zoom: d.distance / this.base.distance };
    if (this.savesAdjust) saveAdjust(this.adjust);
  }

  /** Walk round to the view just set, starting and stopping gently (turn changes in two-player games). */
  private startSwing(from: View) {
    let turn = (this.desired.azimuth - from.azimuth) % (Math.PI * 2);
    if (turn > Math.PI) turn -= Math.PI * 2;
    if (turn < -Math.PI) turn += Math.PI * 2;
    if (Math.abs(turn) > Math.PI * 0.6) {
      const other = turn > 0 ? turn - Math.PI * 2 : turn + Math.PI * 2;
      const facing = (t: number) => Math.cos(from.azimuth + t / 2 - this.sunAzimuth);
      if (Math.abs(other) < Math.PI * 1.4 && facing(other) > facing(turn)) turn = other;
    }
    this.swing = { t: 0, from, turn };
  }

  /** The other player's turn on a shared device: same view, other side of the board. */
  changeSeat(set: () => void) {
    const from = this.cloneView(this.current);
    set();
    this.startSwing(from);
  }

  /**
   * Phones held sideways: the closest view that keeps the whole board clear of the player cards on the left and
   * the buttons on the right. Tries a range of tilts, since a steeper one makes the board taller and narrower.
   */
  private closeSeat(az: number, lambda: number) {
    const H = this.viewportHeight;
    const W = H * this.aspect;
    const left = this.insets.left + 200;
    const right = W - this.insets.right - 66;
    const top = 8;
    const bottom = H - 6;
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.baseFov) / 2);
    const bounds = (polar: number, d: number) => {
      const b = { x: 0, y0: Infinity, y1: -Infinity };
      const s = Math.sin(polar);
      const c = Math.cos(polar);
      // Frame corners, and the heads of the tallest pieces on the far side.
      for (const [x, y, z] of [[4.8, 0, 4.8], [4.8, 0, -4.8], [3.7, 1.6, -3.5]]) {
        const depth = d - y * c - z * s;
        const px = (x / (depth * tanV)) * (H / 2);
        const py = (-(y * s - z * c) / (depth * tanV)) * (H / 2);
        b.x = Math.max(b.x, px);
        b.y0 = Math.min(b.y0, py);
        b.y1 = Math.max(b.y1, py);
      }
      return b;
    };
    let best = { polar: 0.72, d: Infinity };
    for (let polar = 0.6; polar <= 0.88; polar += 0.02) {
      let lo = 7;
      let hi = 60;
      for (let i = 0; i < 22; i++) {
        const mid = (lo + hi) / 2;
        const b = bounds(polar, mid);
        if (b.x * 2 <= right - left && b.y1 - b.y0 <= bottom - top) hi = mid;
        else lo = mid;
      }
      if (hi < best.d) best = { polar, d: hi };
    }
    this.setView(az, best.polar, 1, lambda);
    const b = bounds(best.polar, best.d);
    this.desired.distance = best.d;
    this.desired.target.set(0, 0, 0);
    this.desired.ox = ((left + right) / 2 - W / 2) / W;
    this.desired.oy = ((top + bottom) / 2 - H / 2 - (b.y0 + b.y1) / 2) / H;
  }

  /** Player seat view for a side; `wide` pulls back to show more of the arena. */
  seat(side: 'w' | 'b', lambda = 3.4, wide = false) {
    this.setSeat(side, lambda, wide);
    this.keepAdjust(!wide);
  }

  private setSeat(side: 'w' | 'b', lambda: number, wide: boolean) {
    if (this.sideHud && !wide) return this.closeSeat(side === 'w' ? 0 : Math.PI, lambda);
    // Portrait phones: a real 3D angle (the arena shows above the board); the 2D button gives the flat view.
    const polar = this.aspect < 0.75 ? 1.0 : this.aspect < 1.1 ? Math.min(0.9, this.preferredPolar) : this.preferredPolar;
    const az = side === 'w' ? 0 : Math.PI;
    this.setView(az, polar, 1, lambda);
    if (this.aspect < 0.75) {
      // Portrait: aim a little past the board so it sits lower (near the thumbs) and the arena fills the top.
      this.desired.target.z = -1.5 * Math.cos(az);
      this.desired.distance *= wide ? 1.3 : 1.04;
    } else if (wide && !this.sideHud) {
      this.desired.distance *= 1.25;
    }
  }

  sideView() {
    this.setView(Math.PI / 2, 1.0, 1.02);
    this.keepAdjust(false);
  }

  /** Flat "2D" view from the player's side. A slight tilt keeps king, queen and bishop tops recognisable. */
  topView(side: 'w' | 'b') {
    this.setView(side === 'w' ? 0 : Math.PI, 0.16, 0.9);
    this.keepAdjust(false);
  }

  /** Slow continuous orbit (menu backdrop, victory). */
  orbit(speed: number, polar = 1.02, distanceScale = 1.12, height = 0) {
    this.orbitSpeed = speed;
    this.swing = null;
    this.base = null;
    this.desired.ox = this.desired.oy = 0;
    this.desired.polar = polar;
    this.desired.distance = this.fitDistance(polar) * distanceScale;
    this.desired.target.set(0, height, 0);
    this.lambda = 1.6;
  }

  /** Start far away and sweep in to the view chosen by `set` (match intro). */
  introFrom(side: 'w' | 'b', set: () => void) {
    const az = side === 'w' ? 0 : Math.PI;
    this.current.azimuth = az + 1.4;
    this.current.polar = 1.18;
    this.current.distance = this.fitDistance(1.1) * 1.9;
    this.current.target.set(0, 0.8, 0);
    this.current.ox = this.current.oy = 0;
    this.resetTurnAngle();
    set();
    this.lambda = 1.9;
  }

  // ------------------------------------------------------------------ cinematics
  /** Close dramatic shot of a point; call release() to return. */
  /**
   * Close cinematic shot. The view the player had is stored once and restored by release().
   * `track` makes the target follow a moving point (e.g. the attacking piece); `orbitSpeed` circles it.
   */
  focus(point: THREE.Vector3, fromDir: THREE.Vector3, distance = 3.6, polar = 1.12, opts: { lambda?: number; track?: () => THREE.Vector3; orbitSpeed?: number; lift?: number } = {}) {
    if (!this.stored) this.stored = this.cloneView(this.desired);
    this.swing = null;
    this.desired.ox = this.desired.oy = 0;
    const az = Math.atan2(fromDir.x, fromDir.z);
    this.orbitSpeed = opts.orbitSpeed ?? 0;
    this.track = opts.track ?? null;
    this.trackLift = opts.lift ?? 0.35;
    this.desired.azimuth = az;
    this.desired.polar = polar;
    this.desired.distance = distance;
    this.desired.target.copy(point).setY(point.y + this.trackLift);
    this.lambda = opts.lambda ?? 3.2;
  }

  /** Return to exactly the view the player had before the cinematic. Safe to call more than once. */
  release(lambda = 3.6) {
    this.track = null;
    if (this.stored) {
      this.desired = this.cloneView(this.stored);
      this.stored = null;
      this.orbitSpeed = 0;
    }
    this.lambda = lambda;
  }

  /** True while the camera is still travelling, orbiting, shaking or tracking (used to decide the frame rate). */
  get moving(): boolean {
    // A slow showcase orbit (menu, victory) looks the same at 30 fps, so it does not count as motion.
    if (this.orbitSpeed !== 0 && !this.track && this.trauma <= 0.001) return false;
    const c = this.current;
    const d = this.desired;
    let da = Math.abs(c.azimuth - d.azimuth) % (Math.PI * 2);
    if (da > Math.PI) da = Math.PI * 2 - da;
    return (
      !!this.swing || Math.abs(c.ox - d.ox) > 0.0004 || Math.abs(c.oy - d.oy) > 0.0004 || !!this.track || this.trauma > 0.001 || Math.abs(this.fovKick) > 0.02 ||
      da > 0.0008 || Math.abs(c.polar - d.polar) > 0.0008 || Math.abs(c.distance - d.distance) > 0.004 || c.target.distanceTo(d.target) > 0.002
    );
  }

  get inCinematic() {
    return this.stored !== null;
  }

  shake(amount: number) {
    this.trauma = Math.min(1, this.trauma + amount);
  }

  kickFov(degrees: number) {
    this.fovKick += degrees;
  }

  // ------------------------------------------------------------------ user input
  rotateBy(dxPixels: number, dyPixels: number, viewportHeight: number) {
    const k = (Math.PI / Math.max(320, viewportHeight)) * 1.15 * this.sensitivity;
    this.orbitSpeed = 0;
    this.swing = null;
    this.desired.azimuth -= dxPixels * k;
    this.desired.polar = THREE.MathUtils.clamp(this.desired.polar - dyPixels * k, 0.0001, this.maxPolar);
    this.lambda = 10;
    this.userActive = 0;
    this.noteAdjust();
  }

  zoomBy(factor: number) {
    const fit = this.fitDistance(this.desired.polar);
    this.desired.distance = THREE.MathUtils.clamp(this.desired.distance * factor, Math.min(fit, this.base?.distance ?? fit) * 0.55, fit * this.maxZoom);
    this.swing = null;
    this.lambda = 8;
    this.userActive = 0;
    this.noteAdjust();
  }

  // ------------------------------------------------------------------ frame
  update(dt: number) {
    this.time += dt;
    this.userActive += dt;
    if (this.orbitSpeed) this.desired.azimuth += this.orbitSpeed * dt;
    if (this.track) {
      const p = this.track();
      this.desired.target.set(p.x, p.y + this.trackLift, p.z);
    }

    const c = this.current;
    const d = this.desired;
    if (this.swing) {
      const w = this.swing;
      w.t = Math.min(1, w.t + dt / TURN_SWING);
      const e = w.t * w.t * w.t * (w.t * (w.t * 6 - 15) + 10); // smootherstep: no jolt at either end
      const mix = THREE.MathUtils.lerp;
      c.azimuth = w.from.azimuth + w.turn * e;
      c.polar = mix(w.from.polar, d.polar, e);
      // Corners stick out half way round, so step back a little there.
      c.distance = mix(w.from.distance, d.distance, e) * (1 + 0.14 * Math.sin(Math.PI * e) * Math.min(1, Math.abs(w.turn) / Math.PI));
      c.target.lerpVectors(w.from.target, d.target, e);
      c.ox = mix(w.from.ox, d.ox, e);
      c.oy = mix(w.from.oy, d.oy, e);
      if (w.t >= 1) this.swing = null;
      this.settle(dt);
      return;
    }
    // An eased approach never quite arrives: the last, invisible part of the glide would keep the whole scene
    // redrawing for two more seconds. Settle faster once the remaining distance is tiny.
    let da = Math.abs(c.azimuth - d.azimuth) % (Math.PI * 2);
    if (da > Math.PI) da = Math.PI * 2 - da;
    const left = Math.max(da, Math.abs(c.polar - d.polar), Math.abs(c.distance - d.distance) * 0.1, c.target.distanceTo(d.target) * 0.15);
    const k = this.lambda * (this.track || this.orbitSpeed ? 1 : 1 + 4 * Math.max(0, 1 - left / 0.04));
    c.azimuth = dampAngle(c.azimuth, d.azimuth, k, dt);
    c.polar = damp(c.polar, d.polar, k, dt);
    c.distance = damp(c.distance, d.distance, k * 0.9, dt);
    c.target.x = damp(c.target.x, d.target.x, k, dt);
    c.target.y = damp(c.target.y, d.target.y, k, dt);
    c.target.z = damp(c.target.z, d.target.z, k, dt);
    c.ox = damp(c.ox, d.ox, k, dt);
    c.oy = damp(c.oy, d.oy, k, dt);
    this.settle(dt);
  }

  /** Fade out shakes and lens kicks, then place the camera. */
  private settle(dt: number) {
    this.trauma = Math.max(0, this.trauma - dt * 1.6);
    this.fovKick = damp(this.fovKick, 0, 3.5, dt);
    if (Math.abs(this.fovKick) < 0.08) this.fovKick = 0;
    this.apply();
  }

  private apply() {
    const c = this.current;
    let az = c.azimuth;
    let polar = c.polar;
    // Gentle idle "breathing" so the scene never feels frozen.
    if (this.idleSway && !this.stored && this.orbitSpeed === 0 && c.polar > 0.2) {
      const fade = Math.min(1, Math.max(0, (this.userActive - 2) / 3));
      az += Math.sin(this.time * 0.13) * 0.035 * fade * Math.min(1, this.aspect);
      polar += Math.sin(this.time * 0.17 + 1.3) * 0.012 * fade;
    }
    const sinP = Math.sin(polar);
    const cam = this.camera;
    cam.position.set(
      c.target.x + sinP * Math.sin(az) * c.distance,
      c.target.y + Math.cos(polar) * c.distance,
      c.target.z + sinP * Math.cos(az) * c.distance
    );
    if (this.trauma > 0) {
      const s = this.trauma * this.trauma * 0.12;
      const t = this.time * 30;
      cam.position.x += (Math.sin(t * 1.1) + Math.sin(t * 2.3) * 0.5) * s;
      cam.position.y += (Math.sin(t * 1.7 + 2) + Math.sin(t * 3.1) * 0.5) * s;
    }
    // Keep "up" stable for the top view so it doesn't spin at the pole.
    if (polar < 0.01) cam.up.set(-Math.sin(az), 0, -Math.cos(az));
    else cam.up.set(0, 1, 0);
    cam.lookAt(c.target);
    const fov = this.baseFov + this.fovKick;
    // Scenery between the camera and the board must never block the game: push the near plane out
    // in proportion to the orbit distance (the board's nearest edge is ~45% of the way in).
    const near = THREE.MathUtils.clamp(c.distance * 0.4, 0.1, 7);
    if (Math.abs(cam.fov - fov) > 0.01 || Math.abs(cam.near - near) > 0.02) {
      cam.fov = fov;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
    // Slide the picture (not the camera) so the board sits in the free part of the screen.
    const v = cam.view;
    if (c.ox || c.oy || v?.enabled) {
      const h = this.viewportHeight;
      const w = h * this.aspect;
      const x = -c.ox * w;
      const y = -c.oy * h;
      if (!v || !v.enabled || v.fullWidth !== w || v.fullHeight !== h || Math.abs(v.offsetX - x) > 0.01 || Math.abs(v.offsetY - y) > 0.01) {
        cam.setViewOffset(w, h, x, y, w, h);
      }
    }
  }

  private cloneView(v: View): View {
    return { azimuth: v.azimuth, polar: v.polar, distance: v.distance, target: v.target.clone(), ox: v.ox, oy: v.oy };
  }

  get azimuth() {
    return this.current.azimuth;
  }
}

/** The player's preferred zoom and tilt, remembered between matches (not the angle they happened to look from). */
function loadAdjust(): Adjust {
  const none = { azimuth: 0, polar: 0, zoom: 1 };
  try {
    const a = JSON.parse(localStorage.getItem(ADJUST_KEY) ?? 'null');
    if (!Number.isFinite(a?.polar) || !Number.isFinite(a?.zoom)) return none;
    return { azimuth: 0, polar: THREE.MathUtils.clamp(a.polar, -1, 1), zoom: THREE.MathUtils.clamp(a.zoom, 0.5, 2.5) };
  } catch {
    return none;
  }
}

let saveTimer = 0;
function saveAdjust(a: Adjust) {
  // Called for every pointer move of a drag: write once it pauses.
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(ADJUST_KEY, JSON.stringify({ polar: a.polar, zoom: a.zoom }));
    } catch { /* storage off: not remembered */ }
  }, 400);
}
