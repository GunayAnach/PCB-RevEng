/* ===== hc-3d-view.js — interactive viewer for the KiCad 3D board model =====
   KiCad exports the board (body, copper, mask, silk, part bodies) as GLB; this shows it
   with three.js so it can be orbited live from any angle. Left-drag orbits, right-drag
   or middle-drag pans (Shift+left too), wheel / pinch zooms, double-click recentres. */
import * as THREE from "./vendor/three/three.module.min.js";
import { OrbitControls } from "./vendor/three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "./vendor/three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "./vendor/three/addons/environments/RoomEnvironment.js";
import { mergeGeometries } from "./vendor/three/addons/utils/BufferGeometryUtils.js";

/* KiCad's GLB holds thousands of tiny meshes (every track segment, pad, silk stroke):
   one draw call each made orbiting stutter. Bake them into one mesh per material. */
function flatten(root){
  root.updateMatrixWorld(true);
  const groups = new Map();
  root.traverse(o => {
    if (!o.isMesh || Array.isArray(o.material)) return;
    const g = o.geometry, key = o.material.uuid + "|" + Object.keys(g.attributes).sort().join(",") + "|" + !!g.index + "|" + (o.name || "").replace(/_\d+$/, "");
    if (!groups.has(key)) groups.set(key, { mat: o.material, name: o.name.replace(/_\d+$/, ""), geos: [] });
    const c = g.clone(); c.applyMatrix4(o.matrixWorld); c.morphAttributes = {};
    groups.get(key).geos.push(c);
  });
  const out = new THREE.Group();
  for (const { mat, name, geos } of groups.values()){
    const merged = geos.length > 1 ? mergeGeometries(geos, false) : geos[0];
    if (merged){ const m = new THREE.Mesh(merged, mat); m.name = name; out.add(m); }
    else for (const g of geos){ const m = new THREE.Mesh(g, mat); m.name = name; out.add(m); }
    if (merged && geos.length > 1) geos.forEach(g => g.dispose());
  }
  return out;
}

const MASK = { Green:0x0e5a2a, Black:0x101010, Blue:0x0b2f74, Red:0x8a1010, Purple:0x4b1a6e, White:0xe8e8e8, Yellow:0xc9a400 };
const SILK = { White:0xf2f2f2, Black:0x111111, Yellow:0xe8d24a };

const V = {
  el: null, renderer: null, scene: null, camera: null, controls: null, model: null,
  size: 1, normal: new THREE.Vector3(0, 0, 1), center: new THREE.Vector3(), raf: 0, dirty: true,

  init(el){
    if (this.el) return;
    this.el = el;
    const r = this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    r.toneMapping = THREE.ACESFilmicToneMapping; r.outputColorSpace = THREE.SRGBColorSpace;
    r.domElement.id = "pcb3d-canvas";
    el.appendChild(r.domElement);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1b1f26);
    this.scene.environment = new THREE.PMREMGenerator(r).fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.55;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 0.45));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2); sun.position.set(1, 2, 3); this.scene.add(sun);
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.0001, 100);
    const c = this.controls = new OrbitControls(this.camera, r.domElement);
    c.enableDamping = true; c.dampingFactor = 0.12; c.screenSpacePanning = true; c.zoomToCursor = true;
    c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    c.addEventListener("change", () => { this.dirty = true; });
    r.domElement.addEventListener("dblclick", () => this.preset(this.last || "iso"));
    r.domElement.addEventListener("contextmenu", e => e.preventDefault());
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    const loop = () => { this.raf = requestAnimationFrame(loop); if (this.controls.update() || this.dirty){ this.dirty = false; r.render(this.scene, this.camera); } };
    loop();
  },
  visible(){ return this.el && this.el.offsetParent !== null; },
  resize(){
    if (!this.el) return;
    const w = Math.max(50, this.el.clientWidth), h = Math.max(50, this.el.clientHeight);
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + "px"; this.renderer.domElement.style.height = h + "px";
    this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); this.dirty = true;
  },

  load(buf, opts){
    return new Promise((res, rej) => new GLTFLoader().parse(buf, "", gltf => {
      if (this.model){ this.scene.remove(this.model); this.model.traverse(o => { o.geometry?.dispose(); }); }
      const keepView = !!this.model;
      this.model = flatten(gltf.scene);
      this.scene.add(this.model);
      const box = new THREE.Box3().setFromObject(this.model), s = box.getSize(new THREE.Vector3());
      box.getCenter(this.center);
      this.size = Math.max(s.x, s.y, s.z) || 1;
      // the board's normal is its thinnest axis; KiCad's top side is the + direction
      const ax = s.x <= s.y && s.x <= s.z ? "x" : (s.y <= s.z ? "y" : "z");
      this.normal.set(ax === "x" ? 1 : 0, ax === "y" ? 1 : 0, ax === "z" ? 1 : 0);
      this.camera.near = this.size / 1000; this.camera.far = this.size * 100; this.camera.updateProjectionMatrix();
      this.colours(opts || {});
      if (!keepView) this.preset("iso"); else if (this.flipped) this.setFlipped(true);
      this.dirty = true;
      res(this.model);
    }, rej));
  },
  /* recolour mask / silk by material name so the colour menu needs no new export */
  colours(o){
    if (!this.model) return;
    const mask = MASK[o.mask] ?? null, silk = SILK[o.silk] ?? null;
    this.model.traverse(m => {
      if (!m.isMesh) return;
      for (const mat of [].concat(m.material)){
        // KiCad's GLB: meshes "board_PCB", "board_copper", "board_pad", "board_silkscreen";
        // the solder mask is the unnamed, semi-transparent board-level mesh
        const n = (m.name + " " + mat.name).toLowerCase();
        const isMask = mat.userData.mask || /mask/.test(n) || (!/^board_/.test(m.name || "") && mat.transparent && mat.opacity < 1);
        if (isMask) mat.userData.mask = true;
        if (mask != null && isMask){
          // KiCad-like: the mask is see-through enough that copper under it reads as raised, lighter lines
          mat.color.setHex(mask); mat.transparent = true; mat.opacity = 0.88; mat.roughness = 0.55; mat.metalness = 0;
          mat.envMapIntensity = 0.35; mat.depthWrite = false; mat.needsUpdate = true; m.renderOrder = 1;
        }
        else if (silk != null && /silkscreen/.test(n)){ mat.color.setHex(silk); mat.transparent = true; mat.opacity = 1; m.renderOrder = 3; }
        else if (mask != null && /^board_(copper|via)/.test(m.name || "")){
          // copper under the mask, drawn after it (the mask writes no depth) so every trace
          // reads as a raised, lighter line in the mask colour, as in KiCad's 3D viewer
          mat.color.setHex(mask).lerp(new THREE.Color(0xd8f0c0), 0.36); mat.metalness = 0.1; mat.roughness = 0.45;
          mat.envMapIntensity = 0.5; mat.transparent = true; mat.opacity = 1; mat.needsUpdate = true; m.renderOrder = 2;
        }
        else if (/^board_pad/.test(m.name || "")){ mat.color.setHex(0xd9d9d6); mat.metalness = 0.9; mat.roughness = 0.3; mat.transparent = true; mat.opacity = 1; m.renderOrder = 2; }   // HASL pads
      }
    });
    this.dirty = true;
  },
  /* turn the board itself over (about its own vertical axis, as you would pick it up and
     turn it) instead of moving the camera underneath it: the back side then faces up, with
     back-side parts (e.g. SW3) standing up towards you */
  setFlipped(on){
    if (!this.model) return;
    on = !!on; this.flipped = on;
    const n = this.normal, axis = n.y || n.x ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    this.model.quaternion.setFromAxisAngle(axis, on ? Math.PI : 0);
    // keep the board centre where it was
    const c = this.center.clone(), rc = c.clone().applyQuaternion(this.model.quaternion);
    this.model.position.copy(c).sub(rc);
    this.model.updateMatrixWorld(true); this.dirty = true;
  },
  preset(name){
    this.last = name;
    const back = name === "isoBack" || name === "bottom";
    this.setFlipped(back);
    if (name === "isoBack") name = "iso"; else if (name === "bottom") name = "top";
    // KiCad's GLB: X = board x, Y = up out of the top side, Z = board y (screen-down in the
    // Board view), so "screen up" is -Z. With the wrong sign the board came out turned 180°.
    const n = this.normal.clone(), up = n.y ? new THREE.Vector3(0, 0, -1) : n.x ? new THREE.Vector3(0, 0, -1) : new THREE.Vector3(0, -1, 0);
    const side = new THREE.Vector3().crossVectors(up, n).normalize();
    const d = this.size * 2.1;
    let dir;
    switch (name){
      case "top":     dir = n.clone(); break;
      case "bottom":  dir = n.clone().negate(); break;
      case "isoBack": dir = n.clone().multiplyScalar(-0.75).addScaledVector(up, -0.55).addScaledVector(side, -0.35); break;
      default:        dir = n.clone().multiplyScalar(0.75).addScaledVector(up, -0.55).addScaledVector(side, 0.35);
    }
    this.camera.up.copy(name === "top" || name === "bottom" ? up : n);
    this.camera.position.copy(this.center).addScaledVector(dir.normalize(), d);
    this.controls.target.copy(this.center);
    this.controls.update(); this.dirty = true;
  },
  snapshot(){ this.renderer.render(this.scene, this.camera); return this.renderer.domElement.toDataURL("image/png"); },
};
window.HC3DView = V;
window.dispatchEvent(new Event("hc3dview-ready"));
