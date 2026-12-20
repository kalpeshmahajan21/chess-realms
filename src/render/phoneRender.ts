import * as THREE from 'three';

/*
 * The phone rendering path ("direct" quality presets).
 *
 * Computers draw the scene into an HDR buffer and run bloom, tone mapping, grading and FXAA as separate full-screen
 * passes. Phone GPUs are tile based: every one of those passes copies the whole picture through slow shared memory.
 * Here the scene is drawn once, straight to the screen, with hardware 4x MSAA (nearly free on tiles), and tone
 * mapping plus colour grade happen inside each material's shader.
 */

let gradeInstalled = false;

/** ACES tone mapping plus the arenas' shared colour grade, for renderer.toneMapping = CustomToneMapping. */
export function installPhoneToneMapping() {
  if (gradeInstalled) return;
  gradeInstalled = true;
  const chunk = THREE.ShaderChunk as unknown as Record<string, string>;
  chunk.tonemapping_pars_fragment = chunk.tonemapping_pars_fragment.replace(
    'vec3 CustomToneMapping( vec3 color ) { return color; }',
    /* glsl */ `vec3 CustomToneMapping( vec3 color ) {
      vec3 c = pow( ACESFilmicToneMapping( color ), vec3( 0.4545 ) );
      float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
      c = mix( vec3( l ), c, 1.04 );
      c = ( c - 0.5 ) * 1.05 + 0.5;
      c.r += ( l - 0.35 ) * 0.005;
      c.b -= ( l - 0.35 ) * 0.005;
      return pow( clamp( c, 0.0, 1.0 ), vec3( 2.2 ) );
    }`
  );
}

const done = new WeakSet<THREE.Material>();

/**
 * Remove per-pixel work a phone screen cannot show: clear-coat (a second reflection layer), sheen and light
 * refraction through glass (which redraws the whole scene). Surfaces keep their colour, normal and roughness maps.
 */
export function lightenMaterials(root: THREE.Object3D, anisotropy: number) {
  root.traverse(o => {
    const mat = (o as THREE.Mesh).material;
    if (!mat) return;
    for (const m of Array.isArray(mat) ? mat : [mat]) {
      if (done.has(m)) continue;
      done.add(m);
      for (const v of Object.values(m)) {
        const t = v as THREE.Texture | null;
        if (t && t.isTexture && t.anisotropy > anisotropy) {
          t.anisotropy = anisotropy;
          t.needsUpdate = true;
        }
      }
      const p = m as THREE.MeshPhysicalMaterial;
      if (!p.isMeshPhysicalMaterial) continue;
      if (p.transmission > 0) {
        // See-through gems and glass become tinted, glossy translucency.
        const piece = p.name.startsWith('piece-');
        p.transmission = 0;
        p.dispersion = 0;
        p.thickness = 0;
        if (!piece) {
          p.transparent = true;
          p.opacity = Math.min(p.opacity, 0.35);
          p.depthWrite = false;
        }
      }
      if (p.clearcoat > 0) {
        // Fold the polish into the base layer so varnished wood and stone still shine.
        p.roughness *= 1 - 0.35 * p.clearcoat;
        p.clearcoat = 0;
        p.clearcoatMap = p.clearcoatNormalMap = p.clearcoatRoughnessMap = null;
      }
      p.sheen = 0;
      p.iridescence = 0;
      p.needsUpdate = true;
    }
  });
}

/** Scenery lives on this layer; the board, pieces and effects stay on layer 0. */
export const SCENERY_LAYER = 1;

export function markScenery(root: THREE.Object3D) {
  root.traverse(o => {
    // Lights stay on layer 0 so they light both.
    if ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite) o.layers.set(SCENERY_LAYER);
  });
}

/**
 * While the camera is still, the scenery is drawn once and kept (picture and depth); each following frame only
 * redraws the board, pieces and effects over it. Moves then cost about a third of a full frame, so they can run
 * at full sharpness.
 */
export class SceneryCache {
  private color: THREE.FramebufferTexture | null = null;
  private depth: THREE.WebGLRenderTarget | null = null;
  private quad: THREE.Mesh;
  private quadScene = new THREE.Scene();
  private quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private mat: THREE.ShaderMaterial;
  private depthMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
  private view = new THREE.Matrix4();
  private size = new THREE.Vector2();
  private valid = false;

  constructor(private renderer: THREE.WebGLRenderer) {
    this.mat = new THREE.ShaderMaterial({
      uniforms: { tColor: { value: null }, tDepth: { value: null } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: 'uniform sampler2D tColor; uniform highp sampler2D tDepth; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(tColor, vUv).rgb, 1.0); gl_FragDepth = texture2D(tDepth, vUv).r; }',
      depthFunc: THREE.AlwaysDepth,
      toneMapped: false,
    });
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);
    // Shadows always include the scenery, even in a pass that only draws the pieces.
    const sm = renderer.shadowMap as unknown as { render: (l: THREE.Light[], s: THREE.Scene, c: THREE.Camera) => void };
    const render = sm.render;
    sm.render = (lights, scene, camera) => {
      const mask = camera.layers.mask;
      camera.layers.enable(SCENERY_LAYER);
      render.call(sm, lights, scene, camera);
      camera.layers.mask = mask;
    };
  }

  invalidate() {
    this.valid = false;
  }

  render(scene: THREE.Scene, camera: THREE.Camera) {
    const r = this.renderer;
    r.setRenderTarget(null);
    r.getDrawingBufferSize(this.size);
    camera.updateMatrixWorld();
    const { width: w, height: h } = this.size;
    if (!this.valid || !this.color || this.color.image.width !== w || this.color.image.height !== h || !this.view.equals(camera.matrixWorld)) {
      this.capture(scene, camera, w, h);
    }
    const auto = r.autoClear;
    r.autoClear = false;
    r.clear();
    r.render(this.quadScene, this.quadCamera);
    const bg = scene.background;
    scene.background = null;
    camera.layers.set(0);
    r.render(scene, camera);
    camera.layers.enable(SCENERY_LAYER);
    scene.background = bg;
    r.autoClear = auto;
  }

  private capture(scene: THREE.Scene, camera: THREE.Camera, w: number, h: number) {
    const r = this.renderer;
    if (!this.color || this.color.image.width !== w || this.color.image.height !== h) {
      this.free();
      this.color = new THREE.FramebufferTexture(w, h);
      this.color.minFilter = this.color.magFilter = THREE.NearestFilter;
      this.depth = new THREE.WebGLRenderTarget(w, h, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
      this.depth.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      this.mat.uniforms.tColor.value = this.color;
      this.mat.uniforms.tDepth.value = this.depth.depthTexture;
    }
    const sm = r.shadowMap.needsUpdate;
    camera.layers.set(SCENERY_LAYER);
    // Lights sit on layer 0: without them the scenery would go dark, so let them through but hide the meshes.
    camera.layers.enable(0);
    const hidden: THREE.Object3D[] = [];
    const hide = (o: THREE.Object3D) => { if (o.visible) { o.visible = false; hidden.push(o); } };
    scene.traverseVisible(o => {
      if (o.layers.isEnabled(0) && ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite)) hidden.push(o);
    });
    hidden.forEach(o => { o.visible = false; });
    r.shadowMap.needsUpdate = false;
    r.render(scene, camera);
    r.copyFramebufferToTexture(this.color);
    // Depth of the solid scenery only: leaves and glass must not cut holes in the pieces.
    scene.traverseVisible(o => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      const one = Array.isArray(m) ? m[0] : m;
      if (one && (one.transparent || one.alphaTest > 0 || !one.depthWrite || (o as THREE.Points).isPoints)) this.later.push(o);
    });
    this.later.forEach(hide);
    this.later.length = 0;
    scene.overrideMaterial = this.depthMat;
    r.setRenderTarget(this.depth);
    r.clear();
    r.render(scene, camera);
    r.setRenderTarget(null);
    scene.overrideMaterial = null;
    hidden.forEach(o => { o.visible = true; });
    r.shadowMap.needsUpdate = sm;
    this.view.copy(camera.matrixWorld);
    this.valid = true;
  }
  private later: THREE.Object3D[] = [];

  private free() {
    this.color?.dispose();
    this.depth?.depthTexture?.dispose();
    this.depth?.dispose();
    this.color = this.depth = null;
  }

  dispose() {
    this.free();
    this.mat.dispose();
    this.depthMat.dispose();
    this.quad.geometry.dispose();
  }
}
