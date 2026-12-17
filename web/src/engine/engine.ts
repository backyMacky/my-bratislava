import * as THREE from 'three';
import { U, makeNoise } from './env.ts';
import { City } from './tiles.ts';
import { CameraRig } from './camera.ts';
import { Post } from './post.ts';
import { depthMaterial } from './buildings.ts';
import { SETTINGS, TIERS, guessTier, type Tier } from './device.ts';
import { treeUniforms } from './trees.ts';
import { MODES, MODE_FADE, type ModeId, type RenderMode } from './modes.ts';
import { WaterReflTracker } from './water.ts';

export class SoftwareOnly extends Error {}
/** Renderer, shadow pass and frame loop. Knows nothing about data. */
export class Engine {
  r: THREE.WebGLRenderer; scene = new THREE.Scene(); city = new City(); rig: CameraRig; post: Post;
  private sCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 2); private sRT!: THREE.WebGLRenderTarget; private sScene = new THREE.Scene();
  private bg!: THREE.Mesh; private resizeObs: ResizeObserver; private onWinResize: () => void;
  private projScreenMat = new THREE.Matrix4();
  private sOrigin = new THREE.Vector3(); private sRight = new THREE.Vector3(); private sUp = new THREE.Vector3();
  private clearCol = new THREE.Color();
  private drawBuf: THREE.Object3D[] = []; private savedMats: any[] = []; private savedVis: boolean[] = []; private emptyChildren: THREE.Object3D[] = [];
  private reflStamp = 0; private reflTracker = new WaterReflTracker();
  onFrame: ((dt: number, t: number) => void)[] = []; casters: THREE.Object3D[] = []; fps = 60; frameMs = 16; night = 0; /** 0 full day … 1 sun at or below the horizon: the grade eases its contrast */ soft = 0; exposure = 1; time = 0; tier: Tier = 'high'; gpu = ''; scale = 1; private auto = true; private slow = 0; private fast = 0; private ceiling = 3; private settle = 0; private rCam = new THREE.PerspectiveCamera(); get quality() { return this.tier; } flash = 0; paused = false;
  frustum = new THREE.Frustum();
  /** display mode: see modes.ts. Listeners hear every change, including a fall back to the default. */
  mode: ModeId = 'default'; onMode: ((m: RenderMode) => void)[] = []; private modeK = 0;
  private modeTick = this.onFrame.push((dt) => this.fadeMode(dt));
  setMode(id: ModeId): RenderMode {
    try { const m = MODES[id]; if (!m) throw new Error('unknown mode ' + id); if (m.edges) { this.post.edges = m.edges; this.post.edgeFailed = false; } this.mode = id; }
    catch (e) { console.warn('display mode:', e); this.mode = 'default'; }
    const m = MODES[this.mode]; for (const f of this.onMode) { try { f(m); } catch { /* a listener must not break the switch */ } } return m;
  }
  private fadeMode(dt: number) {
    if (this.post.edgeFailed) { this.post.edgeFailed = false; this.modeK = 0; if (this.mode !== 'default') this.setMode('default'); return; }
    const to = MODES[this.mode].edges ? 1 : 0; if (this.modeK === to) return;
    this.modeK = to ? Math.min(1, this.modeK + dt / MODE_FADE.in) : Math.max(0, this.modeK - dt / MODE_FADE.out); this.post.edgeK = this.modeK; if (this.modeK === 0) this.post.dropEdges();
  }
  constructor(public canvas: HTMLCanvasElement, allowSoftware = false) {
    this.r = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: false }); this.r.autoClear = false; this.r.outputColorSpace = THREE.LinearSRGBColorSpace; this.r.toneMapping = THREE.NoToneMapping; this.r.info.autoReset = false; this.r.sortObjects = true;
    const gl = this.r.getContext(), dbg = gl.getExtension('WEBGL_debug_renderer_info'); this.gpu = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? ''); if (guessTier(this.gpu) === 'software' && !allowSoftware) { this.r.dispose(); throw new SoftwareOnly(this.gpu); }
    this.post = new Post(this.r); U.uNoise.value = makeNoise(); this.rig = new CameraRig(canvas, (ray, o) => this.city.ground(ray, o), (x, z) => (this.city.heightData ? this.city.height(x, z) : 5)); this.scene.add(this.city.group); this.scene.matrixAutoUpdate = false;
    const bg = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({ uniforms: { ...U, ip: { value: new THREE.Matrix4() } }, depthTest: false, depthWrite: false, vertexShader: 'varying vec3 vD; uniform mat4 ip; void main(){ vec4 a=ip*vec4(position.xy,1.,1.); vD=a.xyz/a.w-cameraPosition; gl_Position=vec4(position.xy,1.,1.); }', fragmentShader: `precision highp float; varying vec3 vD; uniform vec3 uHorizon,uZenith,uFogCol,uSunDir,uSunCol,uMoonDir; uniform float uNight,uMoon,uCloud; float h(vec3 p){return fract(sin(dot(p,vec3(12.9,78.2,37.7)))*43758.5);} void main(){ vec3 d=normalize(vD); vec3 c=mix(uFogCol,mix(uHorizon,uZenith,1.-exp(-max(d.y,0.)*4.)),smoothstep(-.02,.10,d.y)); float s=max(dot(d,uSunDir),0.); c+=uSunCol*(pow(s,1800.)*8.+pow(s,24.)*.12)*(1.-uCloud*.8); vec3 q=floor(d*420.); float st=step(.9975,h(q)); c+=st*uNight*(1.-uCloud)*.5*smoothstep(0.,.2,d.y); c+=vec3(.8,.85,1.)*smoothstep(.99985,.9999,dot(d,uMoonDir))*uNight*2.*uMoon; gl_FragColor=vec4(c,1.); }` }));
    bg.frustumCulled = false; bg.renderOrder = -100; bg.onBeforeRender = (_r, _s, cam) => { (bg.material as THREE.ShaderMaterial).uniforms.ip.value.multiplyMatrices(cam.matrixWorld, (cam as THREE.PerspectiveCamera).projectionMatrixInverse); }; this.scene.add(bg); this.bg = bg;
    this.onWinResize = () => this.resize(); addEventListener('resize', this.onWinResize);
    this.resizeObs = new ResizeObserver(() => this.resize()); this.resizeObs.observe(canvas.parentElement!);
  }
  private setShadow(n: number) { this.sRT?.depthTexture?.dispose(); this.sRT?.dispose(); this.sRT = new THREE.WebGLRenderTarget(n, n, { depthBuffer: true }); const d = new THREE.DepthTexture(n, n, THREE.UnsignedIntType); d.compareFunction = THREE.LessEqualCompare; d.minFilter = d.magFilter = THREE.LinearFilter; this.sRT.depthTexture = d; U.uShadowMap.value = d; U.uShadowTexel.value = 1 / n; /* allocate now: at night the shadow pass may never run, and an unallocated depth texture makes every draw invalid */ this.r.setRenderTarget(this.sRT); this.r.clear(); this.r.setRenderTarget(null); }
  setQuality(q: Tier | 'auto') { this.auto = q === 'auto'; const g = q === 'auto' ? guessTier(this.gpu) : q; this.ceiling = 3; this.apply(g === 'software' ? 'mini' : g); }
  private apply(t: Tier) { const c = SETTINGS[t]; this.tier = t; this.post.aoOn = c.ao; this.post.reflOn = c.refl; this.post.dofMax = c.dof; this.city.quality = c.city; this.city.budget = c.budget; treeUniforms.uA2C.value = c.samples ? 1 : 0; if (this.sRT?.width !== c.shadow) this.setShadow(c.shadow); this.scale = 1; this.slow = this.fast = 0; this.settle = performance.now() + 2500; this.sDirty = true; this.resize(); }
  /** overrides the tier's pixel budget, for stills */ pxBudget: number | null = null;
  /** The canvas always matches the display. The scene renders inside a pixel budget and is sharpened up to it. */
  resize() {
    const p = this.canvas.parentElement!, w = Math.max(1, p.clientWidth), h = Math.max(1, p.clientHeight), c = SETTINGS[this.tier], dpr = Math.min(devicePixelRatio, c.dpr);
    const ow = Math.round(w * dpr), oh = Math.round(h * dpr), s = Math.min(1, Math.sqrt((this.pxBudget ?? c.maxPx) / (ow * oh))) * this.scale, iw = Math.max(2, Math.round(ow * s)), ih = Math.max(2, Math.round(oh * s));
    this.post.samples = c.samples > 2 && iw * ih > 3.3e6 ? 2 : c.samples; /* dense displays need less multisampling */ this.r.setPixelRatio(dpr); this.r.setSize(w, h, false); this.post.sharp = s < 0.99 ? 0.75 : 0.4; this.post.size(iw, ih, ow, oh); this.rig.resize(w, h);
    U.uPx.value = (2 * Math.tan((this.rig.cam.fov * Math.PI) / 360)) / ih; U.uRes.value.set(iw, ih); U.uReflTex.value = this.post.refl.texture;
    this.reflTracker.invalidate();
  }
  /** One line for the settings panel and bug reports. */
  diag() { return `${this.gpu.replace(/^ANGLE \((.*)\)$/, '$1').replace(/ \(0x[0-9A-Fa-f]+\)/g, '').replace(/Direct3D11 vs_\S+ ps_\S+,?\s*/, 'D3D11 ').slice(0, 90)} · ${this.tier}${this.auto ? ' (auto)' : ''} · ${this.post.w}×${this.post.h} → ${this.post.ow}×${this.post.oh} · ${Math.round(this.fps)} fps`; }
  /** metres per CSS pixel at the focus */
  get mpp() { return (this.rig.pose.dist * 2 * Math.tan((this.rig.cam.fov * Math.PI) / 360)) / this.canvas.clientHeight; }
  sDirty = true; private sAge = 0;
  private sqx = NaN; private sqz = NaN; private sqd = NaN; private sqaz = NaN; private sqtilt = NaN;
  private slx = NaN; private sly = NaN; private scasters = -1; private sbuilt = -1;
  private hasActiveDynamicCasters(): boolean {
    const cs = this.casters;
    for (let i = 0; i < cs.length; i++) {
      const o = cs[i] as any;
      if (!o.visible) continue;
      if (o.isInstancedMesh && o.count > 0) return true;
    }
    return false;
  }
  private shadow() {
    const on = (U.uSunCol.value.x + U.uSunCol.value.y) * 0.5 > 0.06; U.uShadowOn.value = on ? 1 : 0; if (!on) return;
    // The map is fixed in the world, so it is redrawn only when the view, the sun or the loaded city changes, and now and then for moving vehicles.
    const p = this.rig.pose, L = U.uSunDir.value;
    const qx = Math.round(p.x / (p.dist * 0.02)), qz = Math.round(p.z / (p.dist * 0.02));
    const qd = Math.round(Math.log(p.dist) * 30), qaz = Math.round(p.az / 3), qtilt = Math.round(p.tilt / 3);
    const lx = Math.round(L.x * 1000), ly = Math.round(L.y * 1000), cc = this.city.casters.length, cb = this.city.built;
    const same = !this.sDirty && qx === this.sqx && qz === this.sqz && qd === this.sqd && qaz === this.sqaz && qtilt === this.sqtilt && lx === this.slx && ly === this.sly && cc === this.scasters && cb === this.sbuilt;
    if (same) {
      if (!this.hasActiveDynamicCasters() || ++this.sAge < 24) return;
    }
    this.sqx = qx; this.sqz = qz; this.sqd = qd; this.sqaz = qaz; this.sqtilt = qtilt; this.slx = lx; this.sly = ly; this.scasters = cc; this.sbuilt = cb;
    this.sDirty = false; this.sAge = 0;
    const R = Math.min(Math.max(420, p.dist * 0.44), 14000) * Math.max(1, this.rig.cam.aspect * 0.62), c = this.sCam, f = this.rig.focus;
    // bias coverage away from the camera, where a tilted view sees more ground
    const a = (p.az * Math.PI) / 180, k = Math.cos((p.tilt * Math.PI) / 180) * R * 0.3, cx = f.x + Math.sin(a) * k, cz = f.z - Math.cos(a) * k; c.left = c.bottom = -R; c.right = c.top = R; c.near = 10; c.far = R * 6 + 4000; c.position.set(cx + L.x * (R * 3 + 1000), L.y * (R * 3 + 1000), cz + L.z * (R * 3 + 1000)); c.up.set(0, 1, 0); c.lookAt(cx, 0, cz); c.updateMatrixWorld(true); c.updateProjectionMatrix();
    const tx = (2 * R) / this.sRT.width, o = this.sOrigin.set(0, 0, 0).applyMatrix4(c.matrixWorldInverse), dx = o.x - Math.round(o.x / tx) * tx, dy = o.y - Math.round(o.y / tx) * tx, right = this.sRight.setFromMatrixColumn(c.matrixWorld, 0), up = this.sUp.setFromMatrixColumn(c.matrixWorld, 1); c.position.addScaledVector(right, dx).addScaledVector(up, dy); c.updateMatrixWorld(true); U.uShadowMat.value.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse); U.uShadowWorld.value = tx;
    const list = this.drawBuf; list.length = 0;
    const cCasters = this.city.casters; for (let i = 0; i < cCasters.length; i++) list.push(cCasters[i]);
    const eCasters = this.casters; for (let i = 0; i < eCasters.length; i++) { const obj = eCasters[i]; if (obj.visible) list.push(obj); }
    this.drawList(list, c, this.sRT, true);
    list.length = 0;
  }
  /** Render a hand-picked list of objects, whatever their current visibility. */
  private drawList(list: THREE.Object3D[], cam: THREE.Camera, rt: THREE.WebGLRenderTarget, depthOnly: boolean) {
    const n = list.length, mats = this.savedMats, vis = this.savedVis;
    for (let i = 0; i < n; i++) {
      const o = list[i] as any;
      mats[i] = o.material;
      vis[i] = o.visible;
      if (depthOnly) o.material = o.userData.depth ?? depthMaterial;
      o.visible = true;
    }
    this.sScene.children = list as any; this.sScene.matrixWorldAutoUpdate = false; this.r.setRenderTarget(rt); this.r.clear(); this.r.render(this.sScene, cam); this.sScene.children = this.emptyChildren;
    for (let i = 0; i < n; i++) {
      const o = list[i] as any;
      o.material = mats[i];
      o.visible = vis[i];
      mats[i] = null;
    }
  }
  /** The city mirrored about the waterline, for the water to reflect. Vertical flip in clip space keeps triangle winding. */
  private reflect() {
    const on = this.post.reflOn && this.rig.pose.dist < 30000 && this.city.waterInView; U.uReflOn.value = on ? 1 : 0;
    if (!on) return;
    const L = U.uSunDir.value;
    if (!this.reflTracker.shouldRender(
      this.rig.pose, U.uWaterY.value, L.x, L.y, U.uLamps.value, U.uCloud.value,
      this.city.built, this.city.casters.length, this.city.lights.length, this.hasActiveDynamicCasters(),
    )) return;
    const cam = this.rig.cam, rc = this.rCam, h = U.uWaterY.value; rc.matrixAutoUpdate = false; rc.matrixWorldAutoUpdate = false;
    rc.matrixWorld.set(1, 0, 0, 0, 0, -1, 0, 2 * h, 0, 0, 1, 0, 0, 0, 0, 1).multiply(cam.matrixWorld); rc.matrixWorldInverse.copy(rc.matrixWorld).invert();
    rc.projectionMatrix.set(1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1).multiply(cam.projectionMatrix); rc.projectionMatrixInverse.copy(rc.projectionMatrix).invert();
    const stamp = (this.reflStamp = (this.reflStamp + 1) | 0 || 1);
    const list = this.drawBuf; list.length = 0;
    const pushUniq = (o: THREE.Object3D) => {
      if (o.userData.n || (o as any).__rs === stamp) return;
      (o as any).__rs = stamp;
      list.push(o);
    };
    const cCasters = this.city.casters; for (let i = 0; i < cCasters.length; i++) pushUniq(cCasters[i]);
    const cLights = this.city.lights; for (let i = 0; i < cLights.length; i++) pushUniq(cLights[i]);
    const eCasters = this.casters; for (let i = 0; i < eCasters.length; i++) { const o = eCasters[i]; if (o.visible) pushUniq(o); }
    const col = this.r.getClearColor(this.clearCol), al = this.r.getClearAlpha();
    this.r.setClearColor(0x000000, 0); U.uRefl.value = 1; this.drawList(list, rc, this.post.refl, false); U.uRefl.value = 0; this.r.setClearColor(col, al);
    list.length = 0;
  }
  /** Advance and draw one frame. `manual` is used by the media recorder for deterministic capture. */
  frame(dt: number, now: number) { this.time += dt; U.uTime.value = this.time % 3600; this.r.info.reset(); this.rig.update(dt); const cam = this.rig.cam; this.frustum.setFromProjectionMatrix(this.projScreenMat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)); U.uFocusDist.value = this.rig.pose.dist; this.city.update(cam, this.frustum, this.rig.focus); for (const f of this.onFrame) f(dt, now); this.shadow(); this.reflect(); this.post.render(this.scene, cam, { night: this.night, soft: this.soft, dist: this.rig.pose.dist, time: now / 1000, expo: this.exposure, flash: this.flash }); }
  dispose() {
    removeEventListener('resize', this.onWinResize);
    this.resizeObs.disconnect();
    this.sRT?.depthTexture?.dispose();
    this.sRT?.dispose();
    this.post.dispose();
    this.bg?.geometry.dispose();
    (this.bg?.material as THREE.Material | undefined)?.dispose();
    U.uNoise.value?.dispose();
    this.r.dispose();
  }
  manual = false;
  start() {
    let last = performance.now(), acc = 0, n = 0; const loop = () => {
      requestAnimationFrame(loop); if (document.hidden || this.manual) { last = performance.now(); acc = n = 0; return; } const now = performance.now(), raw = now - last; last = now; const dt = Math.min(0.1, raw / 1000); acc += raw; n++; if (acc > 500) { this.fps = (n * 1000) / acc; this.frameMs = acc / n; acc = 0; n = 0; this.adapt(now); } this.frame(dt, now);
    }; loop();
  }
  /**
   * Every half second. The target is the display's own rhythm: below ~50 fps a frame straddles two refreshes and motion judders,
   * so resolution gives way first, in small steps, and the sharpening pass hides most of it. A whole tier goes only when that is
   * not enough. After a calm spell it tries one step back up, and remembers for a while if that did not hold.
   */
  private cap = 1; private capUntil = 0; private raisedAt = 0; private dire = 0;
  private adapt(now: number) {
    if (!this.auto || now < this.settle || this.city.pending > 6) return; const c = SETTINGS[this.tier], i = TIERS.indexOf(this.tier);
    if (this.frameMs > 20) { this.slow += this.frameMs > 45 ? 2 : 1; this.fast = 0; } else if (this.frameMs < 17.6) { this.fast++; this.slow = Math.max(0, this.slow - 1); } else { this.slow = Math.max(0, this.slow - 1); this.fast = 0; }
    if (now > this.capUntil) this.cap = 1;
    if (this.slow >= 5) {
      this.slow = 0; if (now - this.raisedAt < 9000) { this.cap = this.scale - 0.1; this.capUntil = now + 180e3; }
      if (this.scale > c.minScale + 0.01) { this.scale = Math.max(c.minScale, this.scale - 0.1); this.settle = now + 1500; this.resize(); }
      else if (i > 0 && this.frameMs > 36 && ++this.dire >= 3) { this.dire = 0; this.ceiling = i - 1; this.apply(TIERS[i - 1]); }
    } else if (this.fast >= 24) {
      this.fast = 0; this.dire = 0; if (this.scale < Math.min(1, this.cap) - 0.01) { this.scale = Math.min(1, this.scale + 0.1); this.raisedAt = now; this.settle = now + 1500; this.resize(); } else if (this.scale >= 0.99 && i < this.ceiling) this.apply(TIERS[i + 1]);
    }
  }
}
