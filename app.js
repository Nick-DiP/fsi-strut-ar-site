// SPOD AR viewer
// Loads a .glb written by matlab/Export_AR_Scene.m and animates one phase cycle:
//   value(phi) = Re(Q e^{i phi}) = Re(Q) cos(phi) - Im(Q) sin(phi)
// - Strut / StrutSection: morph weights = gain * [cos(phi), sin(phi)]  (exact)
// - PressureSlice: colours recomputed from _PRE/_PIM each frame        (exact)
// - Velocity arrows: built from _UR/_UI/_VR/_VI each frame              (exact)
// - Vorticity isosurfaces: precomputed flipbook, nearest phase step
// Android Chrome: WebXR immersive-ar with hit-test placement + DOM overlay.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

const $ = (id) => document.getElementById(id);
const TAU = Math.PI * 2;
const fmt = (v) => (Math.abs(v) >= 1e4 || (Math.abs(v) < 1e-2 && v !== 0)) ? v.toExponential(2) : String(+(+v).toPrecision(3));

// ------------------------------------------------------------------ renderer / scene
const canvas = $('view');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.xr.enabled = true;

const scene = new THREE.Scene();
const bgColor = new THREE.Color(0xeef1f5);
scene.background = bgColor;
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 0.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.2);
sun.position.set(1, 2, 1.5);
scene.add(sun);

const camera = new THREE.PerspectiveCamera(40, 1, 0.005, 50);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;

const grid = new THREE.GridHelper(2, 40, 0xb9c1cc, 0xd6dbe2);
scene.add(grid);

// content = AR placement transform; model = recentred glTF scene
const content = new THREE.Group();
scene.add(content);

const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.06, 0.075, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff }));
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

function resize() {
  if (!innerWidth || !innerHeight) return;   // hidden / not yet laid out
  renderer.setSize(innerWidth, innerHeight, false);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// ------------------------------------------------------------------ state
const state = {
  phi: 0, playing: true, speed: 1, gain: 1, arrowMul: 1,
  dirty: true,            // phase-dependent geometry needs an update
  arScale: 1, arYaw: 0,   // 1 = true size (flume ~1.9 m long)
};
let S = null;             // current loaded scene handles

const LAYERS = [
  { key: 'strut',    label: 'Strut',          color: '#22c55e', on: true },
  { key: 'section',  label: 'Cross-section',  color: '#111111', on: true },
  { key: 'pressure', label: 'Pressure slice', color: 'linear-gradient(90deg,#00f,#fff,#f00)', on: true },
  { key: 'vneg',     label: 'ω_z −',          color: '#2b4bff', on: true },
  { key: 'vpos',     label: 'ω_z +',          color: '#ff3030', on: true },
  { key: 'arrows',   label: 'Velocity',       color: '#cfd6df', on: true },
  { key: 'box',      label: 'Domain box',     color: '#777',    on: true },
  { key: 'flume',    label: 'Flume',          color: '#9cc3ea', on: true },
];
const layerOn = Object.fromEntries(LAYERS.map((l) => [l.key, l.on]));

// ------------------------------------------------------------------ scene loading
const loader = new GLTFLoader();
const ARROW_GEOM = (() => {
  const shaft = new THREE.CylinderGeometry(0.035, 0.035, 0.72, 8).translate(0, 0.36, 0);
  const head = new THREE.ConeGeometry(0.11, 0.28, 12).translate(0, 0.86, 0);
  return mergeGeometries([shaft, head]);
})();

let loadSeq = 0;
let framedOnce = false;
// status line inside the overlay (the full-screen #loading is hidden in WebXR)
function setStatus(text, isErr = false) {
  const s = $('status');
  s.textContent = text || '';
  s.classList.toggle('show', !!text);
  s.classList.toggle('err', !!isErr);
}

// resolves true when this file is now displayed, false if superseded; throws on failure
async function loadScene(file, version) {
  // ?v=<content hash>: a re-exported .glb is never served from the browser cache
  const url = `scenes/${file}` + (version ? `?v=${encodeURIComponent(version)}` : '');
  const token = ++loadSeq;
  const first = !S;
  $('loading').hidden = !first;            // full-screen only for the very first load
  $('loading').classList.remove('err');
  $('loading').querySelector('b').textContent = 'Loading scene…';
  $('loadPct').textContent = '';
  setStatus('Loading…');

  let gltf;
  try {
    gltf = await loader.loadAsync(url, (e) => {
      if (token !== loadSeq || !e.total) return;
      const msg = `${Math.round(100 * e.loaded / e.total)}% of ${(e.total / 1e6).toFixed(1)} MB`;
      $('loadPct').textContent = msg;
      setStatus(`Loading… ${msg}`);
    });
  } catch (err) {
    if (token !== loadSeq) return false;
    const msg = `Could not load ${file}: ${err?.message || err}`;
    setStatus(msg, true);
    if (first) {
      $('loading').classList.add('err');
      $('loading').querySelector('b').textContent = `Could not load scenes/${file}`;
      $('loadPct').textContent = String(err?.message || err);
    }
    throw err;
  }
  if (token !== loadSeq) { disposeTree(gltf.scene); return false; }   // a newer scene was requested meanwhile
  if (S) { content.remove(S.model); disposeTree(S.model); S = null; }
  $('loading').hidden = true;
  setStatus('');

  const root = gltf.scene.getObjectByName('SPOD_AR_Root');
  const meta = (root && root.userData) || gltf.scene.userData || {};
  const get = (n) => gltf.scene.getObjectByName(n);

  const model = new THREE.Group();
  model.add(gltf.scene);
  // recentre: domain centre on x/z; flume floor (or domain floor) at y = 0
  if (meta.domainMinG && meta.domainMaxG) {
    const mn = meta.domainMinG, mx = meta.domainMaxG;
    const floor = meta.flumeMinG ? meta.flumeMinG[1] : mn[1];
    gltf.scene.position.set(-(mn[0] + mx[0]) / 2, -floor, -(mn[2] + mx[2]) / 2);
  } else {
    const b = new THREE.Box3().setFromObject(gltf.scene), c = b.getCenter(new THREE.Vector3());
    gltf.scene.position.set(-c.x, -b.min.y, -c.z);
  }
  content.add(model);

  // --- strut + section (morph targets)
  const strut = get('Strut'), section = get('StrutSection');
  for (const m of [strut, section]) {
    if (!m) continue;
    m.frustumCulled = false;   // bounding sphere ignores the deflection gain
    m.geometry.computeVertexNormals();
    m.material.flatShading = false;
    m.material.needsUpdate = true;
  }

  // --- pressure slice
  const press = get('PressureSlice');
  let pressData = null;
  if (press) {
    const g = press.geometry;
    const re = g.getAttribute('_pre'), im = g.getAttribute('_pim');
    let col = g.getAttribute('color');
    if (!col || col.itemSize !== 4) {
      col = new THREE.Float32BufferAttribute(new Float32Array(g.getAttribute('position').count * 4).fill(1), 4);
      g.setAttribute('color', col);
    }
    press.material = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: +$('pOpacity').value,
      side: THREE.DoubleSide, depthWrite: false,
    });
    press.renderOrder = 2;
    const cm = (meta.colormap || defaultColormap()).map((c) => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace));
    pressData = { mesh: press, re: re.array, im: im.array, col, lut: cm, clim: meta.pressureCLim || [-1, 1] };
  }

  // --- vorticity flipbook
  const vort = get('Vorticity');
  const neg = [], pos = [];
  if (vort) {
    for (const ch of vort.children) {
      const m = /^Vort(Neg|Pos)_(\d+)$/.exec(ch.name);
      if (!m) continue;
      ch.scale.set(1, 1, 1);
      ch.geometry.computeVertexNormals();
      ch.material = ch.material.clone();
      ch.material.flatShading = false;
      ch.material.transparent = true;
      ch.material.depthWrite = false;
      ch.material.side = THREE.DoubleSide;
      ch.material.opacity = +$('vOpacity').value;
      ch.renderOrder = 3;
      (m[1] === 'Neg' ? neg : pos)[+m[2]] = ch;
    }
  }
  // share one material per sign so opacity edits are cheap
  for (const list of [neg, pos]) {
    const mat = list[0]?.material;
    list.forEach((ch) => { if (ch) ch.material = mat; });
  }

  // --- velocity arrows (instanced)
  const qpts = get('QuiverData');
  let arrows = null;
  if (qpts) {
    qpts.visible = false;
    const g = qpts.geometry;
    const p = g.getAttribute('position').array;
    const n = g.getAttribute('position').count;
    const UR = g.getAttribute('_ur').array, UI = g.getAttribute('_ui').array;
    const VR = g.getAttribute('_vr').array, VI = g.getAttribute('_vi').array;
    // reference length: grid spacing of the downsampled points
    let spacing = Infinity;
    for (let i = 1; i < Math.min(n, 400); i++) {
      const d = Math.hypot(p[3 * i] - p[0], p[3 * i + 1] - p[1], p[3 * i + 2] - p[2]);
      if (d > 1e-9 && d < spacing) spacing = d;
    }
    let vmax = 0;
    for (let i = 0; i < n; i++) vmax = Math.max(vmax, Math.hypot(UR[i], UI[i], VR[i], VI[i]));
    const mesh = new THREE.InstancedMesh(ARROW_GEOM, new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.6 }), n);
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    qpts.parent.add(mesh);
    arrows = { mesh, p, n, UR, UI, VR, VI, base: (spacing === Infinity ? 0.003 : spacing) * 1.6 / (vmax || 1) };
  }

  const box = get('DomainBox');

  // --- flume (static CAD): translucent walls + outline, skimmer plate, cylinder
  const flume = get('Flume');
  if (flume) {
    for (const ch of [...flume.children]) {
      if (!ch.isMesh) continue;
      const mat = ch.material;
      if (ch.name === 'FlumeWalls') {
        ch.material = new THREE.MeshBasicMaterial({ color: 0x9cc3ea, transparent: true, opacity: 0.12,
          side: THREE.DoubleSide, depthWrite: false });
        ch.renderOrder = 0;
        const edges = new THREE.LineSegments(new THREE.EdgesGeometry(ch.geometry, 25),
          new THREE.LineBasicMaterial({ color: 0x5b7a99, transparent: true, opacity: 0.8 }));
        edges.name = 'FlumeEdges';
        ch.add(edges);
      } else {
        // CAD tessellation: sharp edges stay sharp, curved faces smooth.
        // toCreasedNormals merges vertices on a 1e-2 grid; work in mm so that is 0.01 mm.
        const g = ch.geometry.scale(1e3, 1e3, 1e3);
        ch.geometry = toCreasedNormals(g, Math.PI / 6).scale(1e-3, 1e-3, 1e-3);
        g.dispose();
        mat.flatShading = false;
        if (ch.name === 'Skimmer') mat.color.setHex(0x6b7480);
        // translucent plate after the flow layers (renderOrder 1-3), so the
        // slice and isosurfaces seen through it are dimmed, not painted on top
        if (mat.transparent) { mat.depthWrite = false; ch.renderOrder = 4; }
        mat.needsUpdate = true;
      }
    }
  }

  S = { model, meta, strut, section, pressData, neg, pos, nFrames: Math.max(neg.length, pos.length, 1), arrows, box, flume };

  // titles + legend
  $('tTitle').textContent = meta.title || file;
  $('tDesc').textContent = meta.subtitle || (meta.modes ? `SPOD f = ${fmt(meta.spodFreqHz)} Hz` : '');
  document.title = meta.title ? `SPOD AR · ${meta.title}` : 'SPOD AR Viewer';
  drawLegend();
  $('info').textContent = [
    meta.vorticityLabel, meta.pressureLabel,
    meta.nPhaseSteps ? `${meta.nPhaseSteps} isosurface steps per cycle` : '',
    meta.coordinateNote,
  ].filter(Boolean).join(' · ');

  applyLayers();
  if (!framedOnce) { frameCamera(); framedOnce = true; }   // keep the user's view when switching cases
  state.dirty = true;
  return true;
}

function defaultColormap() {
  const a = [[0, 0, .5], [0, .5, 1], [1, 1, 1], [1, 0, 0], [.5, 0, 0]];
  return Array.from({ length: 256 }, (_, i) => {
    const t = i / 255 * 4, k = Math.min(3, Math.floor(t)), f = t - k;
    return a[k].map((v, j) => v + (a[k + 1][j] - v) * f);
  });
}

function disposeTree(o) {
  o.traverse((c) => {
    if (c.isInstancedMesh) c.dispose();
    if (c.geometry && c.geometry !== ARROW_GEOM) c.geometry.dispose();
    if (c.material) [].concat(c.material).forEach((m) => m.dispose());
  });
}

function drawLegend() {
  const c = $('cbar'), ctx = c.getContext('2d');
  const cm = S?.meta.colormap || defaultColormap();
  for (let x = 0; x < c.width; x++) {
    const v = cm[Math.floor(x / c.width * cm.length)];
    ctx.fillStyle = `rgb(${v.map((u) => Math.round(u * 255)).join(',')})`;
    ctx.fillRect(x, 0, 1, c.height);
  }
  const cl = S?.meta.pressureCLim || [-1, 1];
  $('cLo').textContent = fmt(cl[0]);
  $('cHi').textContent = fmt(cl[1]);
  $('vortLabel').textContent = S?.meta.vortIsoLevel ? `ω_z = ±${fmt(S.meta.vortIsoLevel)} 1/s` : 'ω_z isosurfaces';
}

function frameCamera() {
  // frame on the exported domain box (instanced arrows would distort a computed box)
  // target the domain; with a flume/full strut, back off far enough to see the whole strut
  scene.updateMatrixWorld(true);   // the recentring offset isn't in matrixWorld until the first render
  const b = S.box ? new THREE.Box3().setFromObject(S.box) : new THREE.Box3().setFromObject(S.model);
  const c = b.getCenter(new THREE.Vector3());
  if (S.strut) b.union(new THREE.Box3().setFromObject(S.strut));
  if (S.flume) b.expandByPoint(new THREE.Vector3(c.x, 0, c.z));   // down to the flume floor
  const s = b.getSize(new THREE.Vector3()).length();
  controls.target.copy(c);
  const asp = camera.aspect > 0 && Number.isFinite(camera.aspect) ? camera.aspect : 1;   // 0x0 canvas at load
  camera.position.copy(c).add(new THREE.Vector3(0.55, 0.5, 0.75).multiplyScalar(s * Math.max(1, 1.1 / asp) * (S.flume ? 1.6 : 1)));
  camera.near = s / 200; camera.far = s * 50; camera.updateProjectionMatrix();
  const fs = S.flume ? new THREE.Box3().setFromObject(S.flume).getSize(new THREE.Vector3()) : null;
  grid.scale.setScalar(Math.max(0.25, s, fs ? 1.3 * Math.max(fs.x, fs.z) / 2 : 0));
}

// ------------------------------------------------------------------ phase update
function updatePhase() {
  if (!S) return;
  const c = Math.cos(state.phi), s = Math.sin(state.phi);

  for (const m of [S.strut, S.section]) {
    if (m?.morphTargetInfluences) { m.morphTargetInfluences[0] = state.gain * c; m.morphTargetInfluences[1] = state.gain * s; }
  }

  const P = S.pressData;
  if (P && layerOn.pressure) {
    const { re, im, col, lut, clim } = P, a = col.array, n = lut.length, lo = clim[0], span = clim[1] - clim[0];
    for (let i = 0, N = re.length; i < N; i++) {
      const v = re[i] * c - im[i] * s;
      let k = Math.floor((v - lo) / span * n);
      k = k < 0 ? 0 : k >= n ? n - 1 : k;
      const L = lut[k];
      a[4 * i] = L.r; a[4 * i + 1] = L.g; a[4 * i + 2] = L.b;
    }
    col.needsUpdate = true;
  }

  const nf = S.nFrames;
  const fi = Math.round(((state.phi / TAU) % 1 + 1) % 1 * nf) % nf;   // nearest precomputed step
  S.neg.forEach((m, i) => { if (m) m.visible = layerOn.vneg && i === fi; });
  S.pos.forEach((m, i) => { if (m) m.visible = layerOn.vpos && i === fi; });

  const A = S.arrows;
  if (A && layerOn.arrows) {
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
    const d = new THREE.Vector3(), pos = new THREE.Vector3(), sc = new THREE.Vector3();
    const k = A.base * state.arrowMul;
    for (let i = 0; i < A.n; i++) {
      const u = A.UR[i] * c - A.UI[i] * s;        // MATLAB U  -> glTF +x
      const v = A.VR[i] * c - A.VI[i] * s;        // MATLAB V  -> glTF -z
      d.set(u, 0, -v);
      const len = d.length() * k;
      if (len > 1e-7) q.setFromUnitVectors(up, d.normalize()); else q.identity();
      pos.set(A.p[3 * i], A.p[3 * i + 1], A.p[3 * i + 2]);
      sc.setScalar(Math.max(len, 1e-7));
      A.mesh.setMatrixAt(i, m4.compose(pos, q, sc));
    }
    A.mesh.instanceMatrix.needsUpdate = true;
  }

  const deg = Math.round(((state.phi / TAU) % 1 + 1) % 1 * 360) % 360;
  $('phase').value = deg;
  $('phaseLabel').textContent = `${deg}°`;
}

function applyLayers() {
  if (!S) return;
  if (S.strut) S.strut.visible = layerOn.strut;
  if (S.section) S.section.visible = layerOn.section;
  if (S.pressData) S.pressData.mesh.visible = layerOn.pressure;
  if (S.arrows) S.arrows.mesh.visible = layerOn.arrows;
  if (S.box) S.box.visible = layerOn.box;
  if (S.flume) S.flume.visible = layerOn.flume;
  state.dirty = true;
}

// ------------------------------------------------------------------ UI
const setPlay = (on) => { state.playing = on; $('pPlay').textContent = on ? '⏸' : '▶'; };
$('pPlay').onclick = () => setPlay(!state.playing);
$('phase').oninput = (e) => { setPlay(false); state.phi = +e.target.value / 360 * TAU; state.dirty = true; };
$('moreBtn').onclick = () => { $('more').hidden = !$('more').hidden; };
$('speed').oninput = (e) => { state.speed = 2 ** +e.target.value; $('speedLabel').textContent = `${fmt(state.speed)}×`; };
$('gain').oninput = (e) => { state.gain = +e.target.value; $('gainLabel').textContent = `${fmt(state.gain)}×`; state.dirty = true; };
$('arrowScale').oninput = (e) => { state.arrowMul = 2 ** +e.target.value; $('arrowLabel').textContent = `${fmt(state.arrowMul)}×`; state.dirty = true; };
$('pOpacity').oninput = (e) => { const v = +e.target.value; $('pOpLabel').textContent = v.toFixed(2); if (S?.pressData) S.pressData.mesh.material.opacity = v; };
$('vOpacity').oninput = (e) => {
  const v = +e.target.value; $('vOpLabel').textContent = v.toFixed(2);
  for (const l of [S?.neg, S?.pos]) if (l?.[0]) l[0].material.opacity = v;
};
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); setPlay(!state.playing); }
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    setPlay(false);
    const step = TAU / (S?.nFrames || 36);
    state.phi += e.code === 'ArrowLeft' ? -step : step; state.dirty = true;
  }
});

for (const l of LAYERS) {
  const c = document.createElement('span');
  c.className = 'chip' + (l.on ? '' : ' off');
  c.innerHTML = `<i style="background:${l.color}"></i>${l.label}`;
  c.onclick = () => { layerOn[l.key] = !layerOn[l.key]; c.classList.toggle('off', !layerOn[l.key]); applyLayers(); };
  $('layers').appendChild(c);
}

// ------------------------------------------------------------------ AR (WebXR, Android Chrome)
let hitSource = null, placed = false;
const overlay = $('overlay');
// taps on UI panels must not also place/move the model
overlay.addEventListener('beforexrselect', (e) => { if (e.target !== overlay) e.preventDefault(); });

function applyPlacement() { content.rotation.y = state.arYaw; content.scale.setScalar(state.arScale); }

async function startAR() {
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test'],
    optionalFeatures: ['dom-overlay', 'local-floor'],
    domOverlay: { root: overlay },
  });
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(session);
  document.body.classList.add('in-ar');
  document.documentElement.classList.add('in-ar');   // transparent page (see style.css)
  $('hint').classList.add('show');
  scene.background = null; grid.visible = false; content.visible = false; placed = false;
  renderer.setClearColor(0x000000, 0);                // transparent canvas over the camera
  const viewerSpace = await session.requestReferenceSpace('viewer');
  hitSource = await session.requestHitTestSource({ space: viewerSpace });

  session.addEventListener('select', () => {
    if (!reticle.visible || placed) return;
    content.position.setFromMatrixPosition(reticle.matrix);
    const cam = renderer.xr.getCamera();
    const d = new THREE.Vector3().setFromMatrixPosition(cam.matrixWorld).sub(content.position);
    state.arYaw = Math.atan2(d.x, d.z);
    applyPlacement();
    content.visible = true; placed = true; reticle.visible = false;
    $('hint').classList.remove('show');
  });
  session.addEventListener('end', () => {
    hitSource = null; placed = false; reticle.visible = false;
    camera.fov = 40; camera.zoom = 1;   // WebXR overwrote the projection
    document.body.classList.remove('in-ar'); document.documentElement.classList.remove('in-ar');
    $('hint').classList.remove('show');
    scene.background = bgColor; grid.visible = true; content.visible = true;
    content.position.set(0, 0, 0); content.rotation.set(0, 0, 0); content.scale.setScalar(1);
    resize(); if (S) frameCamera();
  });
}
$('exitAR').onclick = () => renderer.xr.getSession()?.end();
$('replace').onclick = () => { placed = false; content.visible = false; $('hint').classList.add('show'); };
$('rotL').onclick = () => { state.arYaw += Math.PI / 12; applyPlacement(); };
$('rotR').onclick = () => { state.arYaw -= Math.PI / 12; applyPlacement(); };
$('arScale').oninput = (e) => { state.arScale = 2 ** +e.target.value; $('arScaleLabel').textContent = `${fmt(state.arScale)}×`; applyPlacement(); };

// AR entry: WebXR (Android Chrome) > AR Quick Look (iPhone/iPad .usdz) > message
let arMode = 'none';
async function setupAREntry() {
  const xrOK = navigator.xr && await navigator.xr.isSessionSupported('immersive-ar').catch(() => false);
  // ?ql=1 forces the iPhone Quick Look UI (for testing on a desktop browser)
  const quickLookOK = document.createElement('a').relList.supports('ar')
    || new URLSearchParams(location.search).get('ql') === '1';
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  if (xrOK && new URLSearchParams(location.search).get('ql') !== '1') {
    arMode = 'webxr';
    const b = document.createElement('button');
    b.className = 'primary'; b.textContent = 'View in your space (AR)';
    b.onclick = () => startAR().catch((err) => alert(`Could not start AR: ${err.message || err}`));
    $('arEntry').appendChild(b);
  } else if (quickLookOK) {
    arMode = 'quicklook';
    updateQuickLook(currentEntry);
  } else {
    const msg = !window.isSecureContext
      ? 'AR needs HTTPS (or localhost). Open this page through a secure address on the phone.'
      : isMobile ? 'This browser can’t start AR. On Android use Chrome (Google Play Services for AR); on iPhone/iPad use Safari.'
        : 'Open this page on an Android phone (Chrome) or iPhone/iPad (Safari) to place the model in your room.';
    $('arEntry').innerHTML = `<span class="mute small">${msg}</span>`;
  }
}

// iPhone/iPad: Quick Look needs <a rel="ar"> wrapping an <img>, pointing at the case's .usdz
const QL_LABEL = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="44"><rect width="250" height="44" rx="9" fill="#4ea1ff"/>' +
  '<text x="125" y="28" font-family="-apple-system,system-ui" font-size="16" font-weight="650" text-anchor="middle" fill="#04111f">View in your space (AR)</text></svg>');
// iPhone/iPad full-control AR: Safari has no WebXR, but Needle's shared App Clip
// (no install) runs this same page with WebXR bridged to ARKit, so the Android
// code path, controls included, works there. Third-party service: Quick Look stays
// as the fallback. https://engine.needle.tools/docs/how-to-guides/xr/ios-webxr-app-clip
function appClipLink(entry) {
  const page = `${location.origin}${location.pathname}?scene=${encodeURIComponent(entry.file)}`;
  return `https://appclip.needle.tools/ar?url=${encodeURIComponent(page)}`;
}

function updateQuickLook(entry) {
  if (arMode !== 'quicklook') return;
  const clip = entry && window.isSecureContext && location.protocol === 'https:'
    ? `<a class="btnlink primary" href="${appClipLink(entry)}">AR with live controls</a>` : '';
  if (entry?.usdz) {
    // ?v=<content hash> so an updated .usdz is never served from Safari's / Quick Look's cache
    const ver = entry.usdzVersion ? `?v=${encodeURIComponent(entry.usdzVersion)}` : '';
    $('arEntry').innerHTML = `${clip}<a rel="ar" href="scenes/${encodeURIComponent(entry.usdz)}${ver}#allowsContentScaling=1"><img src="${QL_LABEL}" alt="View in AR"></a>
      <span class="mute small">${clip ? 'Live controls open through Needle’s App Clip (no install). ' : ''}The Quick Look button loops the case picked here; pinch to resize.</span>`;
  } else {
    $('arEntry').innerHTML = `${clip}<span class="mute small">No iPhone Quick Look (.usdz) version exported for this case yet.</span>`;
  }
}

// ------------------------------------------------------------------ loop
const clock = new THREE.Clock();
renderer.setAnimationLoop((t, frame) => {
  const dt = Math.min(clock.getDelta(), 0.1);
  if (S && state.playing) {
    const cyc = S.meta.cycleSeconds || 2;
    state.phi = (state.phi + dt * TAU / cyc * state.speed) % TAU;
    state.dirty = true;
  }
  if (state.dirty) { updatePhase(); state.dirty = false; }

  if (frame && hitSource && !placed) {
    const hits = frame.getHitTestResults(hitSource);
    const ref = renderer.xr.getReferenceSpace();
    const pose = hits.length ? hits[0].getPose(ref) : null;
    if (pose) { reticle.visible = true; reticle.matrix.fromArray(pose.transform.matrix); }
    else reticle.visible = false;
  }
  if (!renderer.xr.isPresenting) controls.update();
  renderer.render(scene, camera);
});

// ------------------------------------------------------------------ case picker
// Buttons (not a <select>: native pickers don't show inside the WebXR DOM
// overlay), so cases can be switched while the model stays placed in AR.
let cases = [];
let currentEntry = null;   // selected in the picker
let loadedEntry = null;    // actually displayed
const cylLabel = (c) => (c ? 'With' : 'Without');

function showEntry(entry) {
  currentEntry = entry;
  renderPicker();
  updateQuickLook(entry);
  if (!entry) return;
  const u = new URL(location.href);
  u.searchParams.set('scene', entry.file);
  history.replaceState(null, '', u);
  updateQR(entry);
}

// Desktop only: QR code with a clean link to the current case, for opening on a phone
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
function updateQR(entry) {
  const box = $('qrBox');
  // window.qrcode comes from qrcode-generator; skip quietly if the CDN is unreachable
  if (IS_MOBILE || typeof window.qrcode !== 'function') { box.hidden = true; return; }
  const link = `${location.origin}${location.pathname}?scene=${encodeURIComponent(entry.file)}`;
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    $('qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    $('qr').title = link;
    box.hidden = false;
  } catch { box.hidden = true; }
}

function selectCase(entry) {
  // re-selecting the displayed case is a no-op; re-selecting a failed one retries
  if (!entry || (entry === currentEntry && entry === loadedEntry)) return;
  showEntry(entry);
  loadScene(entry.file, entry.glbVersion).then((ok) => {
    if (ok) loadedEntry = entry;
  }).catch(() => {
    // keep showing (and selecting) whatever is actually loaded
    if (currentEntry === entry && loadedEntry) showEntry(loadedEntry);
  });
}

function pickBy(pump, cyl, mode) {
  const same = cases.filter((e) => e.pumpSpeed === pump && e.cylinder === cyl)
    .sort((a, b) => a.spodFreqHz - b.spodFreqHz);
  return same.find((e) => e.beamMode === mode)
    || same.sort((a, b) => Math.abs(a.beamMode - mode) - Math.abs(b.beamMode - mode))[0]
    || cases.find((e) => e.pumpSpeed === pump) || cases[0];
}

function renderPicker() {
  const box = $('casePick');
  const hasMeta = cases.every((e) => Number.isFinite(e.beamMode) && typeof e.cylinder === 'boolean'
    && Number.isFinite(e.pumpSpeed));
  if (cases.length < 2) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = '';
  const cur = currentEntry;
  const row = (label, items) => {
    const r = document.createElement('div');
    r.className = 'seg';
    r.innerHTML = `<span class="lbl">${label}</span>`;
    items.forEach(({ text, on, enabled, go }) => {
      const b = document.createElement('button');
      b.textContent = text; b.className = on ? 'on' : ''; b.disabled = !enabled;
      b.onclick = go;
      r.appendChild(b);
    });
    box.appendChild(r);
  };
  if (!hasMeta) {   // older manifests: one button per file
    row('Case', cases.map((e, i) => ({ text: String(i + 1), on: e === cur, enabled: true, go: () => selectCase(e) })));
    return;
  }
  const pumps = [...new Set(cases.map((e) => e.pumpSpeed))].sort((a, b) => a - b);
  const cyls = [true, false].filter((c) => cases.some((e) => e.cylinder === c));
  const modes = [...new Set(cases.map((e) => e.beamMode))].sort((a, b) => a - b);
  if (pumps.length > 1) {
    row('Pump speed', pumps.map((p) => ({ text: `${p}%`, on: cur.pumpSpeed === p, enabled: true,
      go: () => selectCase(pickBy(p, cur.cylinder, cur.beamMode)) })));
  }
  row('Cylinder', cyls.map((c) => ({ text: cylLabel(c), on: cur.cylinder === c,
    enabled: cases.some((e) => e.pumpSpeed === cur.pumpSpeed && e.cylinder === c),
    go: () => selectCase(pickBy(cur.pumpSpeed, c, cur.beamMode)) })));
  // one button per beam mode; if a mode has several cases here (e.g. 50% without
  // cylinder has two "mode 2" frequencies), one button each, labelled with f
  const modeItems = [];
  for (const m of modes) {
    const hits = cases.filter((e) => e.pumpSpeed === cur.pumpSpeed && e.cylinder === cur.cylinder && e.beamMode === m)
      .sort((a, b) => a.spodFreqHz - b.spodFreqHz);
    if (hits.length <= 1) {
      modeItems.push({ text: String(m), on: cur.beamMode === m, enabled: hits.length === 1,
        go: () => selectCase(hits[0]) });
    } else {
      hits.forEach((e) => modeItems.push({ text: `${m} · ${fmt(e.spodFreqHz)} Hz`, on: e === cur, enabled: true,
        go: () => selectCase(e) }));
    }
  }
  row('Beam mode', modeItems);
}

// ------------------------------------------------------------------ boot
const manifest = await fetch('scenes/manifest.json', { cache: 'no-cache' }).then((r) => r.json()).catch(() => []);
cases = [].concat(manifest || []);
const wanted = new URLSearchParams(location.search).get('scene');
await setupAREntry();
if (!cases.length) {
  $('loading').classList.add('err');
  $('loading').querySelector('b').textContent = 'No scenes found in scenes/manifest.json — run matlab/Export_AR_Batch.m first.';
} else {
  selectCase(cases.find((e) => e.file === wanted) || cases[0]);
}
