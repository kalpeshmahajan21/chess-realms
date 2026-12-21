import { isNativeApp } from '../utils/device.ts';
import { shareScreenshot } from '../utils/native.ts';
import * as THREE from 'three';
import type { GameController, GameState, ViewEvents } from '../game/GameController.ts';
import { soundEngine } from '../audio/soundEngine.ts';
import { ArenaManager } from '../graphics/arenas/arenaManager.ts';
import { getArenaTheme, ArenaTheme } from '../config/arenaThemes.ts';
import { isTouchDevice, lowerAutoTier, presetFor, resolveQuality, QualityPreset, ResolvedQuality } from '../config/quality.ts';
import { TIMING } from '../config/gameConfig.ts';
import { Animator } from './anim.ts';
import { BoardView, squareCenter, squareFromPoint } from './BoardView.ts';
import { PieceView } from './PieceView.ts';
import { CameraRig } from './CameraRig.ts';
import { Effects } from './Effects.ts';
import { PostFX, buildEnvironment } from './PostFX.ts';
import { installPhoneToneMapping, lightenMaterials, markScenery, SCENERY_LAYER, SceneryCache } from './phoneRender.ts';
import { batchStatic } from './staticBatch.ts';
import { REALM_FACTORIES } from './realms/index.ts';
import { AssetScope, enableGpuTextures, setLiteAssets } from './realms/assets.ts';
import { ALL_ARENAS, holdPrefetch, idlePrefetchOk, prefetchArenas } from './realms/prefetch.ts';
import type { Realm } from './realms/types.ts';
import type { ScannedBoard } from './BoardView.ts';
import type { ArenaId } from '../audio/soundEngine.ts';

/** Ground level of arena scenery relative to the board surface (the board sits on a pedestal). */
const SCENERY_DROP = -0.85;

/** Moving-frame resolutions this phone settled on last time. */
const RATIO_KEY = 'cr_phone_ratio_v1';
function savedRatios(): { full: number; cached: number } {
  try {
    const v = JSON.parse(localStorage.getItem(RATIO_KEY) ?? '');
    if (v.full > 0.5 && v.cached > 0.5) return { full: v.full, cached: v.cached };
  } catch { /* first run */ }
  return { full: 1.3, cached: 2 };
}

/** Apps: how many other arenas to keep built in memory (all seven on most phones, fewer with little RAM). */
const BUDGET_KEY = 'cr_arena_budget_v1';
const PREBUILD_FLAG = 'cr_prebuilding_v1';
function arenaBudget(): number {
  try {
    // The app was closed by the system while preparing arenas last time: too much for this phone.
    if (localStorage.getItem(PREBUILD_FLAG)) {
      localStorage.removeItem(PREBUILD_FLAG);
      localStorage.setItem(BUDGET_KEY, '2');
    }
    const saved = Number(localStorage.getItem(BUDGET_KEY));
    if (saved) return saved;
  } catch { /* storage off */ }
  const gb = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
  return gb >= 8 ? 7 : gb >= 4 ? 4 : 1;
}

const SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    gl_Position = p.xyww;
  }
`;
const SKY_FRAG = /* glsl */ `
  uniform vec3 uTop, uHorizon, uBottom, uSun, uSunColor;
  varying vec3 vDir;
  void main() {
    float y = vDir.y;
    vec3 c = y > 0.0 ? mix(uHorizon, uTop, pow(clamp(y, 0.0, 1.0), 0.55)) : mix(uHorizon, uBottom, pow(clamp(-y, 0.0, 1.0), 0.35));
    float sun = max(dot(normalize(vDir), normalize(uSun)), 0.0);
    c += uSunColor * (pow(sun, 64.0) * 0.6 + pow(sun, 6.0) * 0.12);
    gl_FragColor = vec4(c, 1.0);
    #include <colorspace_fragment>
  }
`;

/** One capture cinematic: who took whom, where, and which camera shot framed it. */
export interface CinematicEvent {
  attacker: { type: string; color: string };
  victim: { type: string; color: string };
  from: number;
  to: number;
  shot: 0 | 1 | 2 | 3;
}

interface PointerState {
  id: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  mode: 'none' | 'piece' | 'orbit';
  sq: number | null;
  moved: boolean;
  /** Piece was already selected before this press (a tap then deselects it). */
  wasSelected: boolean;
}

export class ChessScene {
  private renderer!: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private rig: CameraRig;
  private post!: PostFX;
  private animator = new Animator();
  private board = new BoardView();
  private pieces = new PieceView(this.animator);
  private effects = new Effects();
  private arena = new ArenaManager();
  private sun = new THREE.DirectionalLight(0xffffff, 2.5);
  private rim = new THREE.DirectionalLight(0xffffff, 0.6);
  private hemi = new THREE.HemisphereLight(0xffffff, 0x222222, 0.6);
  private sky: THREE.Mesh;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private theme!: ArenaTheme;
  private quality!: QualityPreset;
  private qualityName!: ResolvedQuality;
  private builtArena: ArenaId | null = null;
  private realm: Realm | null = null;
  private boardScope: AssetScope | null = null;
  private arenaToken = 0;
  private pmrem: THREE.PMREMGenerator | null = null;
  private menuPolar = 1.02;
  private moveChain: Promise<void> = Promise.resolve();
  /** Every capture cinematic that has played: { attacker, victim, from, to, shot }. */
  readonly cinematicLog: CinematicEvent[] = [];
  private shotIndex = 0;
  private unsubs: (() => void)[] = [];
  private raf = 0;
  private last = performance.now();
  private running = false;
  private disposed = false;
  private hover: number | null = null;
  private pointers = new Map<number, PointerState>();
  private pinchDist = 0;
  private raycaster = new THREE.Raycaster();
  private ndc = new THREE.Vector2();
  private plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -(TIMING.liftHeight + 0.12));
  private shadowDirty = 3;
  private slowmo = 0;
  private frameTimes: number[] = [];
  private pixelRatio = 1;
  /** Phone path: resolution while moving (tuned to the device), and whether the still frame is already drawn. */
  private ratios = savedRatios();
  private sampleKind: 'full' | 'cached' = 'full';
  private moveSamples: number[] = [];
  private resting = false;
  private scenery: SceneryCache | null = null;
  private useScenery = false;
  private ambientAtRest = false;
  private lastActivity = 0;
  private lastRender = 0;
  private tickCount = 0;
  private slowChecks = 0;
  /** A lower Auto tier was chosen mid-match; applied in full at the menu. */
  private tierPending = false;
  /** How long the last arena took to load and build (ms), for tests. */
  private lastArenaMs = 0;
  /** Recently used arenas kept built (see realmCacheLimit). */
  private realmCache = new Map<ArenaId, { realm: Realm; scanned: ScannedBoard | null; boardScope: AssetScope; quality: ResolvedQuality }>();
  private prevScanned: ScannedBoard | null = null;
  /** Apps: the arena being built in the background right now (see prebuildArenas). */
  private prebuilding: { id: ArenaId; done: Promise<void> } | null = null;
  private arenaBudget = arenaBudget();
  private adaptCooldown = 2;
  private prevState: GameState | null = null;
  private moveInFlight = false;
  private width = 1;
  private height = 1;

  constructor(private container: HTMLElement, private game: GameController) {
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    this.width = w;
    this.height = h;
    this.renderer = new THREE.WebGLRenderer({ antialias: isTouchDevice(), powerPreference: 'high-performance', stencil: false });
    // Checking shader logs forces each compile to finish synchronously (and defeats parallel compiling):
    // keep it for development only, so arena switches don't stall.
    this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    enableGpuTextures(this.renderer);
    if (isTouchDevice()) {
      installPhoneToneMapping();
      this.renderer.toneMapping = THREE.CustomToneMapping;
      this.scenery = new SceneryCache(this.renderer);
    } else {
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    }
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;outline:none';
    this.renderer.domElement.tabIndex = -1;
    container.appendChild(this.renderer.domElement);

    this.rig = new CameraRig(w / h);
    this.rig.resize(w / h, h, safeInsets());
    this.rig.camera.layers.enable(SCENERY_LAYER);
    // Near things first: whatever they cover is then skipped instead of shaded and painted over.
    this.renderer.setOpaqueSort((a, b) => a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || a.z - b.z || a.id - b.id);

    const skyMat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uTop: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uBottom: { value: new THREE.Color() },
        uSun: { value: new THREE.Vector3(0, 1, 0) },
        uSunColor: { value: new THREE.Color() },
      },
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(150, 32, 16), skyMat);
    this.sky.renderOrder = -10;
    this.sky.frustumCulled = false;

    this.sun.castShadow = true;
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -7.2;
    sc.right = sc.top = 7.2;
    sc.near = 1;
    sc.far = 60;
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun, this.sun.target, this.rim, this.hemi, this.sky);
    this.scene.add(this.board.group, this.pieces.group, this.effects.group, this.arena.landmarkGroup, this.arena.lightsGroup);
    this.arena.landmarkGroup.position.y = SCENERY_DROP;
    this.arena.lightsGroup.position.y = SCENERY_DROP;

    this.applyQuality(this.game.state.settings.graphicsQuality, true);
    const firstArena = this.setArena(this.game.state.arena, true);
    this.configurePieces(true);
    this.pieces.sync(this.game.engine.state.board);
    this.board.setCoordinatesVisible(this.game.state.settings.showCoordinates);
    this.rig.orbit(0.05);

    this.bindEvents();
    this.bindInput();
    this.prevState = this.game.state;
    this.unsubs.push(this.game.store.subscribe(() => this.onState(this.game.state)));
    this.onState(this.game.state);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(container);
    this.unsubs.push(() => ro.disconnect());
    const vis = () => {
      // Closing the app from here on is the player's doing, not a memory problem.
      if (document.hidden) localStorage.removeItem(PREBUILD_FLAG);
      return document.hidden ? this.stop() : this.start();
    };
    document.addEventListener('visibilitychange', vis);
    this.unsubs.push(() => document.removeEventListener('visibilitychange', vis));
    const lost = (e: Event) => {
      e.preventDefault();
      this.stop();
      // Usually the phone ran out of graphics memory: keep fewer arenas ready from now on.
      this.arenaBudget = Math.min(this.arenaBudget, 2);
      localStorage.setItem(BUDGET_KEY, '2');
      this.game.toast('Graphics were reset by the system — recovering…', 'warning');
    };
    const restored = () => {
      this.shadowDirty = 3;
      this.start();
    };
    this.renderer.domElement.addEventListener('webglcontextlost', lost);
    this.renderer.domElement.addEventListener('webglcontextrestored', restored);

    this.start();
    if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) (window as unknown as { __scene: unknown }).__scene = {
      self: this, rig: this.rig, renderer: this.renderer, scene: this.scene, THREE, cinematics: this.cinematicLog,
      // Frame pacing diagnostics for tests: rendered ticks so far, and why the scene counts as active.
      perf: () => ({ arena: this.builtArena, arenaMs: this.lastArenaMs, ticks: this.tickCount, resting: this.resting, ratios: { ...this.ratios }, ratio: this.pixelRatio, ambientAtRest: this.ambientAtRest, sinceActivity: Math.round(performance.now() - this.lastActivity), busy: this.animator.busy, rigMoving: this.rig.moving, slowmo: this.slowmo > 0 }),
    };
    // Leave the loading screen once the first arena (and its real-world assets) is on screen.
    void firstArena.finally(() => {
      requestAnimationFrame(() => this.game.setSceneReady(true));
      // A few seconds after the first arena is up, quietly fetch the others so switching is near-instant.
      window.setTimeout(() => {
        if (this.disposed) return;
        if (isNativeApp()) void this.prebuildArenas();
        else if (idlePrefetchOk(isTouchDevice())) prefetchArenas(ALL_ARENAS);
      }, isNativeApp() ? 1200 : 4000);
    });
  }

  // ------------------------------------------------------------------ configuration
  private applyQuality(q: GameState['settings']['graphicsQuality'], initial = false) {
    const name = resolveQuality(q);
    if (!initial && name === this.qualityName) return;
    this.qualityName = name;
    this.tierPending = false;
    this.quality = presetFor(name);
    this.resting = false;
    // Phones get the same full-resolution arenas as computers (they can be stored offline from Settings);
    // only the Low tier uses the lighter files.
    setLiteAssets(name === 'low');
    this.pixelRatio = this.maxPixelRatio();
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(this.width, this.height, false);
    // three r186 folds soft shadows into PCF; the kernel radius controls penumbra softness.
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.sun.shadow.radius = this.quality.softShadows ? 3.5 : 1;
    this.sun.shadow.mapSize.set(this.quality.shadowMapSize, this.quality.shadowMapSize);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
    this.post?.dispose();
    this.post = new PostFX(this.renderer, this.scene, this.rig.camera, this.quality, this.width, this.height);
    if (this.theme) this.post.applyTheme(this.theme.light);
    this.effects.intensity = this.quality.particles;
    this.effects.setViewportHeight(this.height, this.pixelRatio);
    this.shadowDirty = 3;
    if (!initial) {
      this.clearRealmCache(); // built for the old quality tier
      void this.setArena(this.game.state.arena, true).then(() => this.prebuildArenas());
      if (this.configurePieces()) this.pieces.sync(this.game.engine.state.board, { rebuild: true });
    }
  }

  /**
   * Auto stepped down during a match. Rebuilding the arena and pieces for the lower tier would freeze the game
   * for seconds, so only lighten what can change instantly; the full switch happens back at the menu.
   */
  private easeQuality() {
    if (this.tierPending) return;
    this.tierPending = true;
    const lower = presetFor(resolveQuality('auto'));
    this.quality = { ...this.quality, maxPixelRatio: lower.maxPixelRatio, minPixelRatio: lower.minPixelRatio, pixelBudget: lower.pixelBudget, particles: lower.particles };
    this.effects.intensity = lower.particles;
    // A smaller shadow map is the biggest saving on weak GPUs and needs no shader changes.
    this.sun.shadow.mapSize.set(lower.shadowMapSize, lower.shadowMapSize);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
    this.shadowDirty = 3;
  }

  /** Build every shader the match can need (hit rings, debris, hints…) now, so none compiles mid-capture. */
  private warmShaders() {
    const prev = this.renderer.getRenderTarget();
    try {
      this.renderer.setRenderTarget(this.post.composer?.renderTarget1 ?? null);
      this.renderer.compile(this.scene, this.rig.camera);
      this.effects.drawOnce(() => this.renderFrame(0));
      this.keepShaders();
    } finally {
      this.renderer.setRenderTarget(prev);
    }
  }

  /** Phone path: strip shading work that cannot be seen at that size. Safe to call again for new objects. */
  private tuneMaterials() {
    if (this.quality.direct) lightenMaterials(this.scene, this.quality.anisotropy);
  }

  private configurePieces(force = false): boolean {
    const s = this.game.state;
    const changed = this.pieces.configure(s.settings.pieceSet, this.quality.pieceSegments, this.qualityName !== 'low' && !this.quality.direct, s.p1, s.p2);
    return changed || force;
  }

  /**
   * Build an arena. The four realistic arenas are async realms (real HDRIs, photos, scans, models);
   * the others use the procedural v1 builders. A newer request cancels an older one still loading.
   */
  private async setArena(id: ArenaId, force = false): Promise<void> {
    if (!force && id === this.builtArena) return;
    this.builtArena = id;
    const token = ++this.arenaToken;
    const t0 = performance.now();
    const theme = getArenaTheme(id);
    const factory = REALM_FACTORIES[id];

    let realm: Realm | null = null;
    let scanned: ScannedBoard | null = null;
    let boardScope = new AssetScope();
    // Picked while it is being built in the background: let that finish instead of starting over.
    if (!force && this.prebuilding?.id === id) {
      this.game.setArenaLoading(true);
      await this.prebuilding.done;
      if (token !== this.arenaToken || this.disposed) return;
      this.game.setArenaLoading(false);
    }
    // A recently used arena kept in memory comes back instantly, with no download or rebuild.
    const cached = force ? undefined : this.realmCache.get(id);
    if (cached && cached.quality === this.qualityName) {
      this.realmCache.delete(id);
      realm = cached.realm;
      scanned = cached.scanned;
      boardScope.dispose();
      boardScope = cached.boardScope;
    } else if (factory || theme.board.scan) {
      this.game.setArenaLoading(true);
      const releasePrefetch = holdPrefetch();
      try {
        [realm, scanned] = await Promise.all([
          factory ? factory({ renderer: this.renderer, quality: this.quality, qualityName: this.qualityName }) : Promise.resolve(null),
          theme.board.scan ? this.loadScannedBoard(theme.board.scan, boardScope) : Promise.resolve(null),
        ]);
      } catch (err) {
        console.error(`[arena] ${id} failed to load`, err);
        this.game.toast('Some arena assets could not be loaded — showing a simpler version.', 'warning');
        realm = null;
        scanned = null;
      } finally {
        releasePrefetch();
        if (token === this.arenaToken) this.game.setArenaLoading(false);
      }
      if (token !== this.arenaToken || this.disposed) {
        realm?.dispose();
        boardScope.dispose();
        return;
      }
    }

    // Tear down whatever was there before (or keep it for a quick switch back).
    const prevId = this.theme?.id;
    if (this.realm) {
      this.scene.remove(this.realm.group);
      if (prevId && prevId !== id && this.realmCacheLimit() > 0 && this.boardScope) {
        this.stashRealm(prevId, this.realm, this.prevScanned, this.boardScope);
        this.boardScope = null;
      } else {
        this.realm.dispose();
      }
      this.realm = null;
    }
    this.arena.clear();
    this.boardScope?.dispose();
    this.boardScope = boardScope;
    this.prevScanned = scanned;
    this.theme = theme;

    this.applyThemeLighting();
    if (realm) {
      this.realm = realm;
      this.capRealmLights(realm.group);
      this.scene.add(realm.group);
      this.applyRealmLighting(realm);
    } else {
      this.buildLegacyArena(id);
    }

    this.board.build(theme.board, this.qualityName === 'high' ? 2048 : 1024, { stand: realm ? realm.boardStand : 'pedestal', scanned });
    this.board.setCoordinatesVisible(this.game.state.settings.showCoordinates);
    const s = this.game.state;
    this.effects.setAmbient(theme.light.ambientParticles, s.settings.ambientEffects && !s.settings.reducedMotion, this.quality.particles);
    soundEngine.playArenaAmbient(id);
    this.lastArenaMs = Math.round(performance.now() - t0);
    this.shadowDirty = 3;
    // The arena may change the preferred camera angle.
    this.updateCameraIntent(this.game.state, null);
    if (this.quality.direct) {
      for (const o of [this.realm?.group, this.arena.landmarkGroup, this.sky]) if (o) markScenery(o);
      this.scenery?.invalidate();
      this.resting = false;
    }
    this.tuneMaterials();
    this.warmShaders();
  }

  private async loadScannedBoard(scan: NonNullable<ArenaTheme['board']['scan']>, scope: AssetScope): Promise<ScannedBoard> {
    const [ld, ln, dd, dn, frame] = await Promise.all([
      scope.image(`tex/${scan.light}/diff.jpg`),
      scope.image(`tex/${scan.light}/nor.jpg`),
      scope.image(`tex/${scan.dark}/diff.jpg`),
      scope.image(`tex/${scan.dark}/nor.jpg`),
      scope.pbr(scan.frame),
    ]);
    return {
      light: { diff: ld, nor: ln, tint: scan.lightTint, filter: scan.lightFilter },
      dark: { diff: dd, nor: dn, tint: scan.darkTint, filter: scan.darkFilter },
      frame,
      frameColor: scan.frameColor,
    };
  }

  /** Lighting from a realm's real HDR environment. */
  private applyRealmLighting(realm: Realm) {
    const L = realm.lighting;
    this.renderer.toneMappingExposure = L.exposure;
    // Fog is always present (zero density when an arena has none): toggling it would recompile every shader.
    this.scene.fog = L.fog ? new THREE.FogExp2(L.fog.color, L.fog.density) : new THREE.FogExp2(0x000000, 0);
    this.sun.color.setHex(L.sunColor);
    this.sun.intensity = L.sunIntensity;
    this.sun.position.copy(L.sunDir).normalize().multiplyScalar(40);
    if (L.rim) {
      this.rim.color.setHex(L.rim.color);
      this.rim.intensity = L.rim.intensity;
      this.rim.position.copy(L.rim.dir).normalize().multiplyScalar(30);
    } else {
      this.rim.intensity = 0;
    }
    this.hemi.intensity = L.hemiIntensity;
    this.sky.visible = false;
    this.envRT?.dispose();
    this.envRT = null;
    if (L.prefiltered) {
      this.scene.environment = L.environment;
    } else {
      this.pmrem ??= new THREE.PMREMGenerator(this.renderer);
      this.envRT = this.pmrem.fromEquirectangular(L.environment);
      this.scene.environment = this.envRT.texture;
    }
    this.scene.environmentIntensity = L.envIntensity;
    this.scene.environmentRotation.set(0, L.envRotation, 0);
    // Realm tables and stages are wider than the board: widen the shadow frustum to cover them.
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -14;
    sc.right = sc.top = 14;
    sc.far = 120;
    sc.updateProjectionMatrix();
    this.rig.preferredPolar = realm.seatPolar ?? 0.92;
    this.menuPolar = realm.menuPolar ?? Math.max(1.02, this.rig.preferredPolar + 0.04);
    // Players can pull back and tilt to look around the whole arena (outdoor arenas allow more).
    this.rig.maxZoom = realm.maxZoom ?? 1.7;
    this.rig.maxPolar = realm.maxPolar ?? 1.32;
    this.rig.camera.far = realm.far;
    this.rig.camera.updateProjectionMatrix();
    this.post.applyRealm(L.bloom, L.grade);
  }

  /** Baseline lighting from the arena theme (used directly by the procedural arenas). */
  private applyThemeLighting() {
    const L = this.theme.light;
    this.sky.visible = true;
    this.scene.environmentIntensity = 1;
    this.scene.environmentRotation.set(0, 0, 0);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -7.2;
    sc.right = sc.top = 7.2;
    sc.far = 60;
    sc.updateProjectionMatrix();
    this.rig.preferredPolar = 0.92;
    this.menuPolar = 1.02;
    this.rig.maxZoom = 1.7;
    this.rig.maxPolar = 1.32;
    this.rig.camera.far = 220;
    this.rig.camera.updateProjectionMatrix();
    this.renderer.toneMappingExposure = L.exposure;
    this.scene.fog = new THREE.FogExp2(L.fogColor, L.fogDensity);
    this.sun.color.setHex(L.sunColor);
    this.sun.intensity = L.sunIntensity;
    this.sun.position.set(...L.sunDir).normalize().multiplyScalar(22);
    this.rim.color.setHex(L.envKey);
    this.rim.intensity = L.sunIntensity * 0.25;
    this.rim.position.set(-L.sunDir[0], L.sunDir[1] * 0.6, -L.sunDir[2]).normalize().multiplyScalar(20);
    this.hemi.color.setHex(L.skyColor);
    this.hemi.groundColor.setHex(L.groundColor);
    this.hemi.intensity = L.hemiIntensity;
    const u = (this.sky.material as THREE.ShaderMaterial).uniforms;
    u.uTop.value.setHex(L.envTop).multiplyScalar(0.8);
    u.uHorizon.value.setHex(L.fogColor);
    u.uBottom.value.setHex(L.fogColor).multiplyScalar(0.6);
    u.uSun.value.set(...L.sunDir).normalize();
    u.uSunColor.value.setHex(L.sunColor);

    this.envRT?.dispose();
    this.envRT = buildEnvironment(this.renderer, L);
    this.scene.environment = this.envRT.texture;
    this.post.applyTheme(L);
  }

  /** Procedural v1 scenery: build, cap its point lights, then merge everything static. */
  private buildLegacyArena(id: ArenaId) {
    this.arena.landmarkGroup.position.y = 0;
    this.arena.setupArena(id, this.scene);
    this.arena.landmarkGroup.position.y = SCENERY_DROP;
    this.limitArenaLights();
    const s = this.game.state;
    const stats = batchStatic(this.arena.landmarkGroup, dt => this.arena.update(dt, 'w', s.p1.name, s.p2.name, 1, false));
    if (import.meta.env.DEV) console.info(`[arena] ${id}: ${stats.meshesBefore} meshes -> ${stats.meshesAfter} (${stats.dynamic} animated)`);
    this.arena.setAmbientEffects(s.settings.ambientEffects, s.settings.ambientEffects ? 1 : 0);
  }

  private limitArenaLights() {
    const lights: THREE.Light[] = [];
    const collect = (o: THREE.Object3D) => {
      if ((o as THREE.PointLight).isPointLight || (o as THREE.SpotLight).isSpotLight) lights.push(o as THREE.Light);
    };
    this.arena.landmarkGroup.traverse(collect);
    this.arena.lightsGroup.traverse(collect);
    // The scenery's own directional/hemisphere lights would double the rig's lighting.
    const extra: THREE.Object3D[] = [];
    this.arena.lightsGroup.traverse(o => {
      if ((o as THREE.DirectionalLight).isDirectionalLight || (o as THREE.HemisphereLight).isHemisphereLight) extra.push(o);
    });
    extra.forEach(o => o.parent?.remove(o));
    lights.sort((a, b) => b.intensity - a.intensity);
    lights.slice(this.quality.maxPointLights).forEach(l => l.parent?.remove(l));
  }

  /** Fixed number of point lights every arena uses (phones 2, computers up to 4). */
  private pointLightSlots(): number {
    return Math.min(this.quality.maxPointLights, 4);
  }

  /** How many previous arenas stay built in memory: none on Low, two on phones/tablets, three on computers. */
  private realmCacheLimit(): number {
    if (this.qualityName === 'low') return 0;
    if (isNativeApp()) return this.arenaBudget;
    return isTouchDevice() ? 2 : 3;
  }

  /**
   * Apps: build the other arenas in the background while the player is in the menus, so choosing one is instant.
   * One at a time, textures sent to the GPU one per frame, and never during a match.
   */
  private async prebuildArenas() {
    if (!isNativeApp() || this.prebuilding || !this.realmCacheLimit()) return;
    const waitForMenu = async () => {
      while (!this.disposed && (this.game.state.screen === 'playing' || this.game.state.arenaLoading || document.hidden)) {
        await new Promise(r => window.setTimeout(r, 500));
      }
    };
    for (const id of ALL_ARENAS) {
      await waitForMenu();
      if (this.disposed || this.realmCache.size >= this.realmCacheLimit()) break;
      const factory = REALM_FACTORIES[id];
      if (!factory || id === this.builtArena || this.realmCache.has(id)) continue;
      const quality = this.qualityName;
      const scan = getArenaTheme(id).board.scan;
      const boardScope = new AssetScope();
      const build = async () => {
        let realm: Realm | null = null;
        try {
          const [r, scanned] = await Promise.all([
            factory({ renderer: this.renderer, quality: this.quality, qualityName: quality }),
            scan ? this.loadScannedBoard(scan, boardScope) : Promise.resolve(null),
          ]);
          realm = r;
          await this.uploadRealm(realm);
          if (this.disposed || quality !== this.qualityName || id === this.builtArena) throw new Error('no longer needed');
          this.realmCache.set(id, { realm, scanned, boardScope, quality });
        } catch (err) {
          if (import.meta.env.DEV) console.info(`[arena] ${id} not prebuilt`, err);
          realm?.dispose();
          boardScope.dispose();
        }
      };
      localStorage.setItem(PREBUILD_FLAG, '1');
      this.prebuilding = { id, done: build() };
      await this.prebuilding.done;
      this.prebuilding = null;
      localStorage.removeItem(PREBUILD_FLAG);
    }
  }

  /** Send a background arena's textures and shaders to the GPU without dropping frames. */
  private async uploadRealm(realm: Realm) {
    const nextFrame = () => new Promise<void>(r => window.setTimeout(r, 24));
    this.capRealmLights(realm.group);
    if (this.quality.direct) {
      markScenery(realm.group);
      lightenMaterials(realm.group, this.quality.anisotropy);
    }
    const textures = new Set<THREE.Texture>();
    realm.group.traverse(o => {
      for (const m of [(o as THREE.Mesh).material ?? []].flat()) {
        for (const v of Object.values(m)) if ((v as THREE.Texture | null)?.isTexture) textures.add(v as THREE.Texture);
      }
    });
    for (const t of textures) {
      this.renderer.initTexture(t);
      await nextFrame();
    }
    // Shaders depend on the lights around them: compile in a stand-in scene lit like the real one.
    const stage = new THREE.Scene();
    stage.fog = new THREE.FogExp2(0x000000, 0);
    stage.environment = this.scene.environment;
    const sun = this.sun.clone();
    sun.shadow.mapSize.set(64, 64);
    stage.add(sun, this.rim.clone(), this.hemi.clone(), realm.group);
    await this.renderer.compileAsync(stage, this.rig.camera);
    // The board, pieces and effects need their own version for this room's lights.
    for (const g of [this.board.group, this.pieces.group, this.effects.group]) await this.renderer.compileAsync(g, this.rig.camera, stage);
    this.keepShaders();
    await nextFrame();
    if (!this.disposed && this.game.state.screen !== 'playing') {
      // Draw it once into a few hidden pixels so its geometry is on the GPU, then put the real picture straight back.
      const view = this.renderer.getViewport(new THREE.Vector4());
      this.renderer.setRenderTarget(null);
      this.renderer.setViewport(0, 0, 4, 4);
      this.renderer.shadowMap.needsUpdate = true;
      this.renderer.render(stage, this.rig.camera);
      this.renderer.setViewport(view);
      this.keepShaders();
      this.scenery?.invalidate();
      this.shadowDirty = Math.max(this.shadowDirty, 1);
      this.resting = false;
      this.renderFrame(0);
    }
    sun.shadow.map?.dispose();
    stage.remove(realm.group);
  }

  /** Apps: never throw a compiled shader away, so returning to a room or a board style needs no recompiling. */
  private keepShaders() {
    if (!isNativeApp()) return;
    for (const p of this.renderer.info.programs ?? []) {
      if (this.keptShaders.has(p)) continue;
      this.keptShaders.add(p);
      (p as unknown as { usedTimes: number }).usedTimes++;
    }
  }
  private keptShaders = new WeakSet<object>();

  private stashRealm(id: ArenaId, realm: Realm, scanned: ScannedBoard | null, boardScope: AssetScope) {
    this.realmCache.delete(id);
    this.realmCache.set(id, { realm, scanned, boardScope, quality: this.qualityName });
    // Evict the oldest beyond the limit.
    while (this.realmCache.size > this.realmCacheLimit()) {
      const [oldId, old] = this.realmCache.entries().next().value!;
      this.realmCache.delete(oldId);
      old.realm.dispose();
      old.boardScope.dispose();
    }
  }

  private clearRealmCache() {
    for (const c of this.realmCache.values()) {
      c.realm.dispose();
      c.boardScope.dispose();
    }
    this.realmCache.clear();
  }

  /**
   * Every point/spot light costs work on every lit pixel. Keep only the tier's budget (strongest first);
   * phones get two, which is where most of the per-pixel cost went.
   */
  private capRealmLights(group: THREE.Object3D) {
    const lights: THREE.Light[] = [];
    group.traverse(o => {
      if ((o as THREE.PointLight).isPointLight) lights.push(o as THREE.Light);
    });
    lights.sort((a, b) => b.intensity - a.intensity);
    const keep = this.pointLightSlots();
    const direct = this.quality.direct;
    lights.slice(keep).forEach(l => l.parent?.remove(l));
    // Shaders are compiled for an exact light count. Pad every arena to the same count (unused lights
    // stay dark) so switching arenas reuses the compiled shaders instead of recompiling all of them.
    // Phones skip the padding: an unused light still costs time on every pixel.
    for (let i = Math.min(lights.length, keep); i < keep && !direct; i++) {
      const pad = new THREE.PointLight(0x000000, 0, 1);
      pad.name = 'light-slot';
      group.add(pad);
    }
    const spots: THREE.SpotLight[] = [];
    group.traverse(o => {
      if ((o as THREE.SpotLight).isSpotLight) spots.push(o as THREE.SpotLight);
    });
    spots.slice(direct ? 1 : 2).forEach(l => l.parent?.remove(l));
    for (let i = spots.length; i < 2 && !direct; i++) {
      const pad = new THREE.SpotLight(0x000000, 0, 1);
      pad.name = 'light-slot';
      group.add(pad);
    }
  }

  // ------------------------------------------------------------------ store reactions
  private onState(s: GameState) {
    this.markActive();
    const p = this.prevState;
    this.prevState = s;
    if (!p || p.arena !== s.arena) this.transitionArena(s.arena);
    if (!p || p.settings.graphicsQuality !== s.settings.graphicsQuality) this.applyQuality(s.settings.graphicsQuality);
    else if (this.tierPending && s.screen === 'menu') this.applyQuality(s.settings.graphicsQuality);
    if (!p || p.settings.showCoordinates !== s.settings.showCoordinates) this.board.setCoordinatesVisible(s.settings.showCoordinates);
    if (p && (p.settings.ambientEffects !== s.settings.ambientEffects || p.settings.reducedMotion !== s.settings.reducedMotion)) {
      this.arena.setAmbientEffects(s.settings.ambientEffects, s.settings.ambientEffects ? 1 : 0);
      this.effects.setAmbient(this.theme.light.ambientParticles, s.settings.ambientEffects && !s.settings.reducedMotion, this.quality.particles);
    }
    if (
      p &&
      (p.settings.pieceSet !== s.settings.pieceSet || p.p1.material !== s.p1.material || p.p2.material !== s.p2.material || p.p1.color !== s.p1.color)
    ) {
      if (this.configurePieces() && !this.moveInFlight) {
        this.pieces.sync(this.game.engine.state.board, { rebuild: true });
        this.tuneMaterials();
        this.shadowDirty = 2;
      }
    }
    this.rig.sensitivity = s.settings.cameraSensitivity;
    // The idle camera drift reads as a wobbling board on a hand-held screen, so phones and tablets keep it still.
    this.rig.idleSway = !s.settings.reducedMotion && !isTouchDevice();

    // Camera intent
    if (!p || p.screen !== s.screen || p.cameraPreset !== s.cameraPreset || p.viewPick !== s.viewPick || p.turn !== s.turn || p.replay.active !== s.replay.active || p.p1.color !== s.p1.color) {
      this.updateCameraIntent(s, p);
    }
    this.updateHighlights(s);
    this.updateTension(s);
    if (p && p.selected !== s.selected) this.pieces.setLift(s.selected, s.selected !== null ? 0.1 : 0);
    if (s.screen !== 'playing' && this.hover !== null) this.hover = null;
  }

  private transitionArena(id: ArenaId) {
    if (id === this.builtArena) return;
    // Quick dip to black hides the rebuild hitch.
    this.post.fade = 1;
    window.setTimeout(() => {
      if (this.disposed) return;
      void this.setArena(id).finally(() => {
        // Only reveal once the latest requested arena is in place.
        if (this.builtArena === id) this.post.fade = 0;
      });
    }, 220);
  }

  private viewerSide(s: GameState): 'w' | 'b' {
    if (s.mode === 'pass_and_play') return s.settings.autoRotateCamera ? s.turn : 'w';
    return s.p1.color;
  }

  private updateCameraIntent(s: GameState, p: GameState | null) {
    if (this.rig.inCinematic) return;
    if (s.screen === 'menu' || s.screen === 'loading') {
      this.rig.orbit(s.settings.reducedMotion ? 0 : 0.045, this.menuPolar, 1.12, 0);
      return;
    }
    if (s.screen === 'gameover' && !s.replay.active) {
      this.rig.orbit(s.settings.reducedMotion ? 0 : 0.09, 0.98, 1.08, 0.2);
      return;
    }
    const side = this.viewerSide(s);
    this.rig.sunAzimuth = Math.atan2(this.sun.position.x, this.sun.position.z);
    const picked = !!p && p.screen === 'playing' && p.viewPick !== s.viewPick;
    if (picked) this.rig.resetAdjust();
    // Two players on one device: walk round to the other side, keeping the view this player likes.
    if (p?.screen === 'playing' && !picked && s.mode === 'pass_and_play' && p.turn !== s.turn && p.replay.active === s.replay.active) {
      if (side !== this.viewerSide(p) && s.cameraPreset !== 'white' && s.cameraPreset !== 'black' && s.cameraPreset !== 'side') {
        this.rig.changeSeat(() => this.applyView(s, side));
      }
      return;
    }
    this.applyView(s, side, p);
  }

  private applyView(s: GameState, side: 'w' | 'b', p: GameState | null = null) {
    switch (s.cameraPreset) {
      case 'wide':
        return this.rig.seat(side, 3.4, true);
      case 'white':
        return this.rig.seat('w');
      case 'black':
        return this.rig.seat('b');
      case 'side':
        return this.rig.sideView();
      case 'top':
        return this.rig.topView(side);
      default:
        // Turn changes only re-seat in pass-and-play; elsewhere the camera stays with the local player.
        if (!p || p.screen !== 'playing' || p.cameraPreset !== 'auto' || p.viewPick !== s.viewPick || s.mode === 'pass_and_play' || p.p1.color !== s.p1.color || p.replay.active !== s.replay.active) {
          this.rig.seat(side);
        }
    }
  }

  private updateHighlights(s: GameState) {
    const playing = s.screen === 'playing' || s.screen === 'gameover';
    this.board.setHighlights({
      lastMove: playing ? s.lastMove : null,
      selected: s.screen === 'playing' ? s.selected : null,
      targets: s.screen === 'playing' && s.settings.showLegalMoves ? s.targets : [],
      hover: s.screen === 'playing' ? this.hover : null,
      cursor: s.screen === 'playing' ? s.cursor : null,
      check: playing ? s.checkSquare : -1,
      hint: s.hint,
      highVisibility: s.settings.highVisibilityHints,
    });
  }

  private updateTension(s: GameState) {
    let t = 0;
    if (s.screen === 'playing' && !s.result && !s.replay.active) {
      const localTurn = this.game.isLocalColor(s.turn);
      if (s.checkSquare >= 0) t = localTurn ? 0.75 : 0.35;
      if (s.settings.clockMode !== 'none' && localTurn) {
        const left = s.turn === 'w' ? s.whiteTime : s.blackTime;
        if (left < TIMING.lowClockSeconds && s.sanHistory.length > 0) t = Math.max(t, 0.45 + (1 - left / TIMING.lowClockSeconds) * 0.45);
      }
    }
    this.post.tension = s.settings.reducedMotion ? t * 0.5 : t;
    soundEngine.setTension(t);
  }

  // ------------------------------------------------------------------ controller events
  private bindEvents() {
    const on = <K extends keyof ViewEvents>(k: K, h: (p: ViewEvents[K]) => void | Promise<void>) => this.unsubs.push(this.game.on(k, h));

    on('sync', async ({ intro }) => {
      this.animator.finishAll();
      this.animator.endSkip();
      this.effects.clear();
      if (this.configurePieces()) {
        await this.pieces.sync(this.game.engine.state.board, { rebuild: true });
      }
      const s = this.game.state;
      if (intro && !s.settings.reducedMotion) {
        const side = this.viewerSide(s);
        this.rig.introFrom(side, () => this.applyView(s, side));
        this.shadowDirty = 60;
        await this.pieces.sync(this.game.engine.state.board, { intro: true, reducedMotion: s.settings.reducedMotion });
      } else {
        await this.pieces.sync(this.game.engine.state.board, {});
      }
      this.shadowDirty = 3;
    });

    // Moves (and their capture cinematics) play strictly one at a time, in arrival order.
    on('move', payload => {
      const run = this.moveChain.then(() => this.playMove(payload));
      this.moveChain = run.catch(err => console.error('[move] animation failed', err));
      return this.moveChain;
    });

    on('gameOver', ({ winner }) => {
      const s = this.game.state;
      if (s.settings.reducedMotion) return;
      if (winner) {
        const accent = new THREE.Color(this.theme.accent).getHex();
        this.effects.fireworks([accent, 0xffffff, 0xffd166, 0x7cc4ff], 7);
      }
    });

    on('skip', () => {
      this.animator.finishAll();
      this.slowmo = 0;
      this.animator.timeScale = 1;
      if (this.rig.inCinematic) this.rig.release(6);
    });

    on('screenshot', () => {
      this.renderFrame(0);
      try {
        const url = this.renderer.domElement.toDataURL('image/png');
        const name = `chess-realms-${this.builtArena}-${Date.now()}.png`;
        if (isNativeApp()) {
          shareScreenshot(url, name).catch(() => this.game.toast('Screenshot is not available on this device.', 'warning'));
          return;
        }
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        this.game.toast('Screenshot saved', 'success');
      } catch {
        this.game.toast('Screenshot is not available on this device.', 'warning');
      }
    });
  }

  /**
   * Frame a capture. Four shots are used in strict rotation so consecutive captures never look the same:
   *  0 over-the-shoulder of the attacker · 1 low-angle hero shot on the attacker (tracks it)
   *  2 side tracking shot · 3 slow orbit around the impact square.
   */
  private async openShot(move: ViewEvents['move']['move'], victimSq: number) {
    const shot = (this.shotIndex++ % 4) as CinematicEvent['shot'];
    const attacker = this.pieces.get(move.from);
    const from = squareCenter(move.from);
    const to = squareCenter(victimSq);
    const attackDir = to.clone().sub(from).setY(0);
    if (attackDir.lengthSq() < 1e-6) attackDir.set(0, 0, -1);
    attackDir.normalize();
    const side = new THREE.Vector3(-attackDir.z, 0, attackDir.x);
    // Pick the side of the move that faces the player's seat so shots never start from behind a wall of pieces.
    if (side.dot(this.rig.camera.position.clone().setY(0)) < 0) side.negate();
    const track = () => attacker?.mesh.position ?? to;
    this.cinematicLog.push({ attacker: move.piece, victim: move.captured!, from: move.from, to: move.to, shot });

    switch (shot) {
      case 0:
        this.rig.focus(to, attackDir.clone().negate().addScaledVector(side, 0.6).normalize(), 3.4, 1.05);
        break;
      case 1:
        this.rig.focus(from, attackDir.clone().addScaledVector(side, 0.35).normalize(), 3.0, 1.36, { track, lift: 0.55, lambda: 3.8 });
        break;
      case 2:
        this.rig.focus(from, side, 4.3, 1.16, { track, lift: 0.4, lambda: 4.2 });
        break;
      case 3:
        this.rig.focus(to, side.clone().addScaledVector(attackDir, -0.4).normalize(), 3.8, 1.0, { orbitSpeed: 0.55 });
        break;
    }
    await this.animator.wait(0.4);
  }

  private async playMove({ move, isCheck, isMate, cinematic }: ViewEvents['move']) {
    const s = this.game.state;
    const reduced = s.settings.reducedMotion;
    this.moveInFlight = true;
    this.hover = null;
    const material = (this.pieces.get(move.from)?.material ?? s.p1.material) as string;
    const victimSq = move.isEnPassant ? (move.piece.color === 'w' ? move.to - 8 : move.to + 8) : move.to;
    const victimMat = move.captured ? this.pieces.materialAt(victimSq) : null;
    const victimColor = new THREE.Color(0xdddddd);
    if (victimMat && 'color' in victimMat) victimColor.copy((victimMat as THREE.MeshStandardMaterial).color);

    try {
      if (cinematic && !reduced && move.captured) await this.openShot(move, victimSq);

      await this.pieces.animateMove(
        move,
        {
          onImpact: info => {
            const away = new THREE.Vector3().subVectors(info.impactPoint, squareCenter(move.from)).setY(0).normalize();
            this.effects.impact(info.impactPoint, victimColor, away, new THREE.Color(this.theme.accent).getHex());
            soundEngine.playCaptureSound(move.to % 8, material);
            this.arena.onCombatImpact();
            this.realm?.onImpact?.(info.impactPoint);
            if (!reduced) {
              this.rig.shake(cinematic ? 0.55 : 0.32);
              this.rig.kickFov(cinematic ? -3.5 : -1.5);
              if (cinematic) this.slowmo = 0.55;
            }
          },
          onLand: info => {
            this.effects.landing(squareCenter(info.move.to), info.move.piece.type === 'n' ? 1.2 : 0.8);
            if (isMate) soundEngine.playCheckmateSound();
            else if (isCheck) soundEngine.playCheckSound(move.to % 8);
            else if (!move.captured) soundEngine.playMoveSound(move.to % 8, material);
            if (isCheck || isMate) {
              const kingSq = this.game.state.checkSquare;
              if (kingSq >= 0) this.effects.checkPulse(squareCenter(kingSq));
              if (!reduced) this.rig.shake(isMate ? 0.5 : 0.15);
            }
            if (move.isCastling) soundEngine.playMoveSound((move.to % 8) ^ 1, material);
          },
          onPromote: obj => {
            this.effects.sparkle(obj.mesh.position, new THREE.Color(this.theme.accent).getHex(), 60, 1.2);
            soundEngine.playGameStart();
          },
        },
        { reducedMotion: reduced, slowImpact: cinematic }
      );
      if (cinematic && !reduced && !this.animator.isSkipping) await this.animator.wait(0.35);
    } finally {
      if (this.rig.inCinematic) this.rig.release();
      this.animator.endSkip();
      this.slowmo = 0;
      this.moveInFlight = false;
      this.shadowDirty = 2;
      // Materials may have changed mid-move (rare); re-sync quietly.
      if (this.configurePieces()) this.pieces.sync(this.game.engine.state.board, { rebuild: true });
      else this.pieces.sync(this.game.engine.state.board);
    }
  }

  // ------------------------------------------------------------------ input
  private bindInput() {
    const el = this.renderer.domElement;
    const opts = { passive: false } as AddEventListenerOptions;
    const down = (e: PointerEvent) => { this.markActive(); this.onPointerDown(e); };
    const move = (e: PointerEvent) => { this.markActive(); this.onPointerMove(e); };
    const up = (e: PointerEvent) => { this.markActive(); this.onPointerUp(e); };
    const leave = () => {
      if (this.hover !== null) {
        this.hover = null;
        this.updateHighlights(this.game.state);
      }
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      this.markActive();
      this.rig.zoomBy(Math.exp(e.deltaY * 0.0012));
    };
    const ctx = (e: Event) => e.preventDefault();
    el.addEventListener('pointerdown', down, opts);
    el.addEventListener('pointermove', move, opts);
    el.addEventListener('pointerup', up, opts);
    el.addEventListener('pointercancel', up, opts);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('wheel', wheel, opts);
    el.addEventListener('contextmenu', ctx);
    this.unsubs.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('contextmenu', ctx);
    });
  }

  private setRay(x: number, y: number) {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.rig.camera);
  }

  /**
   * Square under the pointer: tall pieces win over the board square behind them. While a piece is selected,
   * a press on the middle of a legal destination (where its dot is) plays the move even if the head of a
   * piece standing in front overlaps that spot on screen.
   */
  private pickSquare(x: number, y: number): number | null {
    this.setRay(x, y);
    const under = this.pieces.pick(this.raycaster.ray);
    const hit = this.raycaster.ray.intersectPlane(this.plane, new THREE.Vector3());
    const ground = hit ? squareFromPoint(hit.x, hit.z) : null;
    if (!under.length) return ground;
    const { selected, targets, turn } = this.game.state;
    // Where pieces overlap on screen (the d and e pawns behind the queen and king), a press goes to the
    // nearest one that can actually move.
    if (ground !== null && !under.includes(ground) && this.game.engine.getPiece(ground)) under.push(ground);
    let viaPiece = under[0];
    if (under.length > 1 && this.game.engine.getPiece(viaPiece)?.color === turn) {
      const movable = new Set(this.game.engine.generateLegalMoves().map(m => m.from));
      viaPiece = under.find(sq => movable.has(sq)) ?? viaPiece;
    }
    const isTarget = (sq: number) => targets.some(t => t.sq === sq);
    if (selected !== null && hit && ground !== null && ground !== viaPiece && isTarget(ground) && !isTarget(viaPiece)) {
      const c = squareCenter(ground);
      if (Math.hypot(hit.x - c.x, hit.z - c.z) < 0.34) return ground;
    }
    return viaPiece;
  }

  private onPointerDown(e: PointerEvent) {
    e.preventDefault();
    this.renderer.domElement.setPointerCapture?.(e.pointerId);
    this.game.hideCursor();
    const ps: PointerState = { id: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, mode: 'none', sq: null, moved: false, wasSelected: false };
    this.pointers.set(e.pointerId, ps);
    if (this.pointers.size === 2) {
      // Second finger: switch to pinch/orbit, cancel any piece drag.
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      for (const p of this.pointers.values()) {
        if (p.mode === 'piece' && p.sq !== null) void this.pieces.cancelDrag(p.sq);
        p.mode = 'orbit';
      }
      return;
    }
    const s = this.game.state;
    if (s.screen !== 'playing') {
      ps.mode = 'orbit';
      return;
    }
    if (s.animating) {
      this.game.skipAnimation();
      ps.mode = 'orbit';
      return;
    }
    const sq = this.pickSquare(e.clientX, e.clientY);
    ps.sq = sq;
    ps.wasSelected = sq !== null && s.selected === sq;
    if (sq !== null && this.game.beginDrag(sq)) {
      ps.mode = 'piece';
    } else {
      ps.mode = sq !== null && s.selected !== null && s.targets.some(t => t.sq === sq) ? 'none' : 'orbit';
    }
  }

  private onPointerMove(e: PointerEvent) {
    const ps = this.pointers.get(e.pointerId);
    if (!ps) {
      this.updateHover(e.clientX, e.clientY);
      return;
    }
    const dx = e.clientX - ps.x;
    const dy = e.clientY - ps.y;
    ps.x = e.clientX;
    ps.y = e.clientY;
    if (!ps.moved && Math.hypot(e.clientX - ps.startX, e.clientY - ps.startY) > 6) {
      ps.moved = true;
      if (ps.mode === 'piece' && ps.sq !== null) {
        this.pieces.beginDrag(ps.sq);
        soundEngine.playClickSound();
      }
    }
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (this.pinchDist > 0) this.rig.zoomBy(this.pinchDist / d);
      this.pinchDist = d;
      this.rig.rotateBy(dx * 0.5, dy * 0.5, this.height);
      return;
    }
    if (ps.mode === 'orbit' && ps.moved) {
      this.rig.rotateBy(dx, dy, this.height);
    } else if (ps.mode === 'piece' && ps.moved && ps.sq !== null) {
      this.setRay(e.clientX, e.clientY);
      const hit = new THREE.Vector3();
      if (this.raycaster.ray.intersectPlane(this.dragPlane, hit)) {
        hit.x = THREE.MathUtils.clamp(hit.x, -4.3, 4.3);
        hit.z = THREE.MathUtils.clamp(hit.z, -4.3, 4.3);
        this.dragTarget = hit;
        this.dragSq = ps.sq;
        const over = squareFromPoint(hit.x, hit.z);
        if (over !== this.hover) {
          this.hover = over;
          this.updateHighlights(this.game.state);
        }
      }
    }
  }

  private dragTarget: THREE.Vector3 | null = null;
  private dragSq: number | null = null;

  private onPointerUp(e: PointerEvent) {
    const ps = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinchDist = 0;
    if (!ps) return;
    const s = this.game.state;
    if (ps.mode === 'piece' && ps.sq !== null) {
      if (ps.moved) {
        const target = this.dragTarget ? squareFromPoint(this.dragTarget.x, this.dragTarget.z) : null;
        this.dragTarget = null;
        this.dragSq = null;
        const moved = this.game.dropOn(ps.sq, target);
        if (!moved) {
          void this.pieces.cancelDrag(ps.sq);
          if (target !== null && target !== ps.sq) soundEngine.playClickSound();
        }
      } else {
        // Plain tap: the press already selected it; a second tap deselects.
        if (ps.wasSelected) this.game.clearSelection();
      }
      return;
    }
    if (!ps.moved && s.screen === 'playing') {
      const sq = this.pickSquare(e.clientX, e.clientY);
      if (sq !== null) this.game.pressSquare(sq);
      else this.game.clearSelection();
    }
  }

  private updateHover(x: number, y: number) {
    const s = this.game.state;
    if (s.screen !== 'playing' || s.animating) return;
    const sq = this.pickSquare(x, y);
    let hover: number | null = null;
    let cursor = 'grab';
    if (sq !== null) {
      const piece = this.game.engine.getPiece(sq);
      const ownTurn = piece && piece.color === s.turn && this.game.isLocalColor(s.turn) && !this.game.isAITurn();
      const target = s.targets.some(t => t.sq === sq);
      if (ownTurn || target) {
        hover = sq;
        cursor = 'pointer';
      }
    }
    this.renderer.domElement.style.cursor = cursor;
    if (hover !== this.hover) {
      this.hover = hover;
      this.pieces.setLift(s.selected ?? hover, s.selected !== null ? 0.1 : hover !== null ? 0.05 : 0);
      this.updateHighlights(s);
    }
  }

  // ------------------------------------------------------------------ loop
  private start() {
    if (this.running || this.disposed) return;
    this.running = true;
    this.last = performance.now();
    const loop = () => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      const now = performance.now();
      if (this.quality.direct) {
        this.phoneFrame(now);
        return;
      }
      const dt = Math.min(0.05, (now - this.last) / 1000);
      this.last = now;
      this.tick(dt);
    };
    this.raf = requestAnimationFrame(loop);
  }

  private stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  /**
   * Phones: while something moves, draw at the sharpest resolution this phone can keep smooth. As soon as the
   * picture is still, draw it once at full native resolution and stop, so it looks crisp and the phone stays cool.
   * Phones with power to spare keep the ambient animation (petals, water, flames) running at 30 fps meanwhile.
   */
  private phoneFrame(now: number) {
    const moving = now - this.lastActivity < 350 || this.shadowDirty > 0 || this.post.settling;
    // 60 fps is plenty: 90 and 120 Hz screens would only add heat.
    if (moving && now - this.lastRender < 14) return;
    if (!moving && this.resting) {
      if (!this.ambientAtRest || now - this.lastRender < 32) return;
    }
    // Waking from rest: the time the picture stood still is not animation time. Counting it made every camera
    // turn and piece move start with a jump.
    const waking = moving && this.resting && !this.ambientAtRest;
    const dt = waking ? 1 / 60 : Math.min(0.05, (now - this.last) / 1000);
    const real = now - this.lastRender;
    this.last = now;
    this.lastRender = now;
    // Pieces moving in front of a still camera: keep the scenery, redraw the rest at full sharpness.
    this.useScenery = moving && !this.ambientAtRest && !this.rig.moving && !this.rig.inCinematic && !this.orbiting;
    if (this.useScenery) {
      this.setRatio(Math.min(this.maxPixelRatio(), this.ratios.cached));
      if (!this.resting) this.tuneRatio('cached', real);
      this.resting = false;
      this.tick(dt);
      this.useScenery = false;
    } else if (moving) {
      this.setRatio(Math.min(this.maxPixelRatio(), this.ratios.full));
      if (!this.resting) this.tuneRatio('full', real);
      this.resting = false;
      this.tick(dt);
    } else if (!this.resting) {
      this.resting = true;
      this.moveSamples.length = 0;
      this.setRatio(this.maxPixelRatio());
      this.tick(dt);
    } else {
      this.tick(dt);
    }
  }

  /**
   * Pick the resolution for moving frames from the measured frame time, and remember it for next time.
   * Full frames (the camera moves) and cached-scenery frames (only pieces move) cost very different amounts,
   * so each has its own.
   */
  private tuneRatio(kind: 'full' | 'cached', frameMs: number) {
    if (frameMs > 400) return; // a pause (tab switch, arena load), not a slow frame
    if (this.sampleKind !== kind) this.moveSamples.length = 0;
    this.sampleKind = kind;
    this.moveSamples.push(frameMs);
    if (this.moveSamples.length < 12) return;
    // The median ignores one-off hitches such as a garbage collection.
    const ms = this.moveSamples.sort((x, y) => x - y)[6];
    this.moveSamples.length = 0;
    const max = this.maxPixelRatio();
    const now = Math.min(max, this.ratios[kind]);
    let next = now;
    if (ms > 21) next = now * Math.max(0.6, Math.sqrt(17 / ms));
    else if (ms < 17.5 && now < max) next = now * 1.06;
    next = Math.max(kind === 'full' ? this.quality.minPixelRatio : 1.25, Math.min(max, next));
    // Cost of one full-resolution frame, estimated from the moving ones.
    if (kind === 'full') this.ambientAtRest = ms * (max / now) ** 2 < 30;
    if (Math.abs(next - now) > 0.04) {
      this.ratios[kind] = next;
      try {
        localStorage.setItem(RATIO_KEY, JSON.stringify(this.ratios));
      } catch { /* storage off: tuned again next time */ }
    }
  }

  /** A finger is turning the camera (it may pause for a moment without letting go). */
  private get orbiting() {
    for (const p of this.pointers.values()) if (p.mode === 'orbit' && p.moved) return true;
    return false;
  }

  private setRatio(ratio: number) {
    if (Math.abs(ratio - this.pixelRatio) < 0.02) return;
    this.pixelRatio = ratio;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(this.width, this.height, false);
    this.effects.setViewportHeight(this.height, ratio);
  }

  /** Note that something is happening on screen (input, animation, camera travel): keep full frame rate. */
  private markActive() {
    this.lastActivity = performance.now();
  }

  private tick(dt: number) {
    this.tickCount++;
    // Slow motion around cinematic impacts, eased back to normal speed.
    if (this.slowmo > 0) this.slowmo -= dt;
    const targetScale = this.slowmo > 0 ? 0.3 : 1;
    this.animator.timeScale += (targetScale - this.animator.timeScale) * Math.min(1, dt * 10);
    const gdt = dt * this.animator.timeScale;

    this.animator.update(dt);
    if (this.dragSq !== null && this.dragTarget) this.pieces.dragTo(this.dragSq, this.dragTarget, dt);
    this.pieces.update(dt, performance.now() / 1000);
    this.board.update(dt);
    this.effects.update(gdt);
    const s = this.game.state;
    if (this.realm) this.realm.update(gdt, performance.now() / 1000);
    else this.arena.update(gdt, s.turn, s.p1.name, s.p2.name, s.sanHistory.length + 1, s.cameraPreset === 'top');
    this.rig.update(dt);
    const sunSide = Math.atan2(this.sun.position.x, this.sun.position.z);
    this.board.setGlare(Math.max(0, -Math.cos(this.rig.azimuth - sunSide)));

    // Moving pieces: refresh shadows every other frame (30 Hz looks identical and halves the shadow cost).
    if ((this.animator.busy || this.dragSq !== null) && this.tickCount % 2 === 0) this.shadowDirty = Math.max(this.shadowDirty, 1);
    if (this.animator.busy || this.dragSq !== null || this.rig.moving || this.slowmo > 0) this.markActive();
    this.renderFrame(dt);
    if (!this.quality.direct) this.adaptResolution(dt);
  }

  private renderFrame(dt: number) {
    if (this.shadowDirty > 0) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowDirty--;
    }
    this.sky.position.copy(this.rig.camera.position);
    if (this.useScenery && this.scenery) {
      this.post.renderOverlay();
      this.scenery.render(this.scene, this.rig.camera);
      return;
    }
    this.scenery?.invalidate();
    this.post.render(dt);
  }

  /** Drop resolution when frames are slow, raise it again when there is headroom. */
  private adaptResolution(dt: number) {
    this.frameTimes.push(dt);
    if (this.frameTimes.length < 45) return;
    this.adaptCooldown -= this.frameTimes.reduce((a, b) => a + b, 0);
    const avg = this.frameTimes.reduce((a, b) => a + b, 0) / this.frameTimes.length;
    this.frameTimes.length = 0;
    if (this.adaptCooldown > 0) return;
    // Changing resolution reallocates every buffer (a visible hitch): wait for a quiet moment, never mid-capture.
    if (this.animator.busy || this.rig.inCinematic || this.game.state.animating) return;
    const max = this.maxPixelRatio();
    let next = this.pixelRatio;
    // Already at the lowest resolution and still slow: on Auto, step down a quality tier (remembered).
    if (avg > 1 / 40 && this.pixelRatio <= this.quality.minPixelRatio + 0.01) {
      this.slowChecks++;
      if (this.slowChecks >= 3 && this.game.state.settings.graphicsQuality === 'auto' && this.qualityName !== 'low') {
        this.slowChecks = 0;
        lowerAutoTier(this.qualityName);
        if (this.game.state.screen === 'playing') this.easeQuality();
        else this.applyQuality('auto');
        return;
      }
    } else {
      this.slowChecks = 0;
    }
    if (avg > 1 / 45) next = Math.max(this.quality.minPixelRatio, this.pixelRatio - 0.15);
    else if (avg < 1 / 58 && this.pixelRatio < max) next = Math.min(max, this.pixelRatio + 0.1);
    const before = this.pixelRatio;
    if (Math.abs(next - before) > 0.01) {
      this.pixelRatio = next;
      this.renderer.setPixelRatio(next);
      this.renderer.setSize(this.width, this.height, false);
      this.post.setSize(this.width, this.height);
      this.effects.setViewportHeight(this.height, next);
      // Going back up is optional, so take it slowly; this also stops the ratio bouncing up and down.
      this.adaptCooldown = next > before ? 8 : 2;
      // Resizing clears the canvas; redraw now so the browser never shows a blank (black) frame.
      this.renderFrame(0);
    }
  }

  /** Highest pixel ratio allowed: device DPR, the tier's cap, and the tier's pixel budget for this canvas size. */
  private maxPixelRatio(): number {
    const area = Math.max(1, this.width * this.height);
    const byBudget = Math.sqrt((this.quality.pixelBudget * 1e6) / area);
    return Math.max(this.quality.minPixelRatio, Math.min(window.devicePixelRatio || 1, this.quality.maxPixelRatio, byBudget));
  }

  private resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    if (w === this.width && h === this.height) return;
    // An on-screen keyboard squeezes the page for a moment; the typing bar covers the scene, so leave it alone.
    if (this.quality.direct && document.activeElement?.id === 'type-bar-input') {
      window.setTimeout(() => !this.disposed && this.resize(), 400);
      return;
    }
    this.width = w;
    this.height = h;
    // A bigger canvas may push past the pixel budget; drop the ratio before resizing.
    const maxRatio = this.maxPixelRatio();
    if (this.pixelRatio > maxRatio) {
      this.pixelRatio = maxRatio;
      this.renderer.setPixelRatio(maxRatio);
    }
    this.renderer.setSize(w, h, false);
    this.post.setSize(w, h);
    this.rig.resize(w / h, h, safeInsets());
    this.effects.setViewportHeight(h, this.pixelRatio);
    this.updateCameraIntent(this.game.state, null);
    // Same as above: redraw straight away so rotating a phone or resizing a window never flashes black.
    this.resting = false;
    if (this.running && !this.disposed) this.renderFrame(0);
  }

  dispose() {
    this.disposed = true;
    this.stop();
    this.unsubs.forEach(u => u());
    this.pieces.clear();
    this.board.dispose();
    this.effects.dispose();
    this.post.dispose();
    this.scenery?.dispose();
    this.envRT?.dispose();
    this.realm?.dispose();
    this.clearRealmCache();
    this.boardScope?.dispose();
    this.pmrem?.dispose();
    soundEngine.stopAmbient();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

/** Notch and rounded-corner margins in CSS pixels. */
function safeInsets(): { left: number; right: number } {
  const el = document.createElement('div');
  // Same minimum margins as .hud-cards and .hud-dock in index.css.
  el.style.cssText = 'position:fixed;visibility:hidden;padding-left:max(12px,env(safe-area-inset-left));padding-right:max(10px,env(safe-area-inset-right))';
  document.body.appendChild(el);
  const cs = getComputedStyle(el);
  const out = { left: parseFloat(cs.paddingLeft) || 0, right: parseFloat(cs.paddingRight) || 0 };
  el.remove();
  return out;
}
