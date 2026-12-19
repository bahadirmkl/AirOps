import * as THREE from "three";
import { AIRCRAFT, STANDS, type AcType } from "../data";

/** 1 dünya birimi = 10 metre */
export const U = 0.1;

const materialCache = new Map<string, THREE.Material>();

function std(color: string, roughness = 0.55, metalness = 0.15): THREE.MeshStandardMaterial {
  const key = `std|${color}|${roughness}|${metalness}`;
  let m = materialCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, roughness, metalness });
    materialCache.set(key, m);
  }
  return m as THREE.MeshStandardMaterial;
}

function basic(color: string): THREE.MeshBasicMaterial {
  const key = `basic|${color}`;
  let m = materialCache.get(key);
  if (!m) {
    m = new THREE.MeshBasicMaterial({ color });
    materialCache.set(key, m);
  }
  return m as THREE.MeshBasicMaterial;
}

/* ------------------------------------------------------------------ */
/* kanat / stabilizatör geometrisi                                     */
/* ------------------------------------------------------------------ */

function airfoil(
  span: number,
  rootChord: number,
  tipChord: number,
  sweep: number,
  thickness = 0.08,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(span, -sweep);
  shape.lineTo(span, -sweep - tipChord);
  shape.lineTo(0, -rootChord);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false });
  // şeklin y ekseni gövde boyunca (negatif = kuyruk), extrude kalınlığı y'ye döner
  geo.rotateX(Math.PI / 2);
  geo.translate(0, thickness, 0);
  return geo;
}

function finGeometry(
  height: number,
  rootChord: number,
  tipChord: number,
  sweep: number,
): THREE.BufferGeometry {
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.lineTo(rootChord, 0);
  s.lineTo(sweep + tipChord, height);
  s.lineTo(sweep, height);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: 0.09, bevelEnabled: false });
  // şeklin x'i kuyruğa, y'si yukarı, extrude kalınlığı yana döner
  geo.rotateY(Math.PI / 2);
  geo.translate(0.045, 0, 0);
  return geo;
}

/* ------------------------------------------------------------------ */
/* uçak                                                                */
/* ------------------------------------------------------------------ */

export interface AircraftColors {
  livery: string;
  accent: string;
}

export function createAircraft(type: AcType, colors: AircraftColors): THREE.Group {
  const spec = AIRCRAFT[type];
  const L = spec.length * U;
  const R = spec.radius * U;
  const S = spec.span * U;

  const g = new THREE.Group();
  const body = std(colors.livery, 0.42, 0.25);
  const accent = std(colors.accent, 0.45, 0.2);
  const dark = std("#131b24", 0.7, 0.1);
  const glass = std("#0b1a26", 0.15, 0.85);
  const winMat = basic("#12222e");

  const bodyLen = Math.max(0.4, L - 2 * R * 0.9);

  // gövde
  const fuselageGeo = new THREE.CapsuleGeometry(R, bodyLen, 6, 20);
  fuselageGeo.rotateX(Math.PI / 2);
  const fuselage = new THREE.Mesh(fuselageGeo, body);
  fuselage.position.y = 0;
  g.add(fuselage);

  // burun
  const nose = new THREE.Mesh(new THREE.ConeGeometry(R * 0.96, L * 0.16, 18), body);
  nose.rotation.x = Math.PI / 2;
  nose.position.set(0, 0, L / 2 - L * 0.09);
  g.add(nose);

  // kuyruk konisi
  const tailCone = new THREE.Mesh(new THREE.ConeGeometry(R * 0.9, L * 0.1, 16), body);
  tailCone.rotation.x = -Math.PI / 2;
  tailCone.position.set(0, 0, -L / 2 + L * 0.05);
  g.add(tailCone);

  // pencere bandı
  [-1, 1].forEach((side) => {
    const win = new THREE.Mesh(new THREE.BoxGeometry(0.012, R * 0.24, L * 0.6), winMat);
    win.position.set(side * R * 0.965, R * 0.12, L * 0.02);
    g.add(win);
  });

  // kokpit camı
  const cockpit = new THREE.Mesh(new THREE.BoxGeometry(R * 0.72, R * 0.2, L * 0.035), glass);
  cockpit.position.set(0, R * 0.52, L * 0.36);
  cockpit.rotation.x = -0.35;
  g.add(cockpit);

  // kanatlar
  const spanHalf = S / 2;
  [-1, 1].forEach((dir) => {
    const wing = new THREE.Mesh(airfoil(spanHalf * dir, L * 0.17, L * 0.062, L * 0.1, 0.075), body);
    wing.position.set(0, -R * 0.52, L * 0.04);
    wing.rotation.z = dir * -0.05;
    g.add(wing);

    // winglet
    const winglet = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.18, L * 0.07), accent);
    winglet.position.set(dir * (spanHalf + 0.02), -R * 0.42, L * 0.04 - L * 0.035);
    winglet.rotation.z = dir * 0.35;
    g.add(winglet);

    // motor
    const nacelle = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.18, L * 0.2, 16), accent);
    nacelle.rotation.x = Math.PI / 2;
    nacelle.position.set(dir * spanHalf * 0.36, -R * 1.05, L * 0.11);
    g.add(nacelle);
    const intake = new THREE.Mesh(new THREE.CircleGeometry(0.185, 16), dark);
    intake.position.set(dir * spanHalf * 0.36, -R * 1.05, L * 0.11 + L * 0.1 + 0.002);
    g.add(intake);

    // nav ışığı
    const light = new THREE.Mesh(
      new THREE.SphereGeometry(0.05, 6, 6),
      basic(dir > 0 ? "#5ef0a8" : "#ff5a5a"),
    );
    light.position.set(dir * (spanHalf + 0.01), -R * 0.45, L * 0.06 - L * 0.05);
    g.add(light);
  });

  // dikey stabilizatör
  const fin = new THREE.Mesh(finGeometry(L * 0.19, L * 0.22, L * 0.085, L * 0.12), accent);
  fin.position.set(0, R * 0.42, -L * 0.36);
  g.add(fin);

  // yatay stabilizatör
  [-1, 1].forEach((dir) => {
    const stab = new THREE.Mesh(
      airfoil((S / 2) * 0.32 * dir, L * 0.11, L * 0.05, L * 0.05, 0.04),
      body,
    );
    stab.position.set(0, -R * 0.05, -L * 0.42);
    g.add(stab);
  });

  // alt takım
  const gear = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.12, 0.4), dark);
  gear.position.set(0, -R * 1.0, L * 0.28);
  g.add(gear);
  [-1, 1].forEach((dir) => {
    const main = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.14, 0.34), dark);
    main.position.set(dir * spanHalf * 0.3, -R * 1.0, L * 0.02);
    g.add(main);
  });

  g.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = false;
      o.receiveShadow = false;
    }
  });

  return g;
}

/* ------------------------------------------------------------------ */
/* yer ekipmanı                                                        */
/* ------------------------------------------------------------------ */

export function createTug(color = "#e8b53a"): THREE.Group {
  const g = new THREE.Group();
  const bodyMat = std(color, 0.5, 0.3);
  const dark = std("#1b242e");
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.2, 0.62), bodyMat);
  body.position.y = 0.16;
  g.add(body);
  const cabin = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.22, 0.28), std("#2b3946"));
  cabin.position.set(0, 0.34, -0.05);
  g.add(cabin);
  [-1, 1].forEach((sx) =>
    [-1, 1].forEach((sz) => {
      const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.07, 10), dark);
      wheel.rotation.z = Math.PI / 2;
      wheel.position.set(sx * 0.22, 0.09, sz * 0.2);
      g.add(wheel);
    }),
  );
  return g;
}

export function createBaggageCart(): THREE.Group {
  const g = new THREE.Group();
  const frame = std("#455360");
  const bed = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.06, 0.74), frame);
  bed.position.y = 0.14;
  g.add(bed);
  const container = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.3, 0.62), std("#6b7a54"));
  container.position.y = 0.32;
  g.add(container);
  const dark = std("#182028");
  [-1, 1].forEach((sx) =>
    [-1, 1].forEach((sz) => {
      const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.05, 8), dark);
      wheel.rotation.z = Math.PI / 2;
      wheel.position.set(sx * 0.22, 0.06, sz * 0.24);
      g.add(wheel);
    }),
  );
  return g;
}

export function createTrainSet(accent = "#e8b53a"): THREE.Group {
  const g = new THREE.Group();
  const tug = createTug(accent);
  g.add(tug);
  for (let i = 0; i < 2; i++) {
    const cart = createBaggageCart();
    cart.position.set(0, 0, -0.85 - i * 0.95);
    g.add(cart);
  }
  return g;
}

export function createFuelTruck(): THREE.Group {
  const g = new THREE.Group();
  const cab = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.3, 0.32), std("#d9dde2"));
  cab.position.set(0, 0.25, 0.32);
  g.add(cab);
  const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.72, 14), std("#c9ced6"));
  tank.rotation.x = Math.PI / 2;
  tank.position.set(0, 0.3, -0.1);
  g.add(tank);
  const dark = std("#182028");
  [-0.28, 0.05, 0.26].forEach((z) => {
    [-1, 1].forEach((sx) => {
      const wheel = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.06, 8), dark);
      wheel.rotation.z = Math.PI / 2;
      wheel.position.set(sx * 0.19, 0.08, z);
      g.add(wheel);
    });
  });
  return g;
}

export function createLoader(): THREE.Group {
  const g = new THREE.Group();
  const base = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.18, 0.5), std("#4a5765"));
  base.position.y = 0.12;
  g.add(base);
  const belt = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.05, 0.95), std("#8b96a3"));
  belt.position.set(0, 0.42, -0.18);
  belt.rotation.x = -0.28;
  g.add(belt);
  return g;
}

export function createStairs(): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.16, 0.62), std("#c9ced6"));
  body.position.y = 0.1;
  g.add(body);
  const steps = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.5, 0.16), std("#aeb6c0"));
  steps.position.set(0, 0.36, -0.2);
  steps.rotation.x = -0.5;
  g.add(steps);
  return g;
}

/* ------------------------------------------------------------------ */
/* etiket ve gölge                                                     */
/* ------------------------------------------------------------------ */

export interface LabelContent {
  title: string;
  sub: string;
  color: string;
  dim?: boolean;
}

function labelCanvas(w: number, h: number) {
  const dpr = 2;
  const canvas = document.createElement("canvas");
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  ctx.fillStyle = "rgba(8,14,22,0.82)";
  ctx.strokeStyle = "rgba(140,180,220,0.32)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, w - 1, h - 1, Math.min(h / 2, 9));
  ctx.fill();
  ctx.stroke();
  return { ctx, w, h, canvas };
}

function finishTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Büyük etiket: seçili stand için uçuş bilgisi */
export function createLabelTexture(content: LabelContent): THREE.CanvasTexture {
  const { ctx, h, canvas } = labelCanvas(220, 58);
  const c = canvas as HTMLCanvasElement;

  ctx.fillStyle = content.color;
  ctx.beginPath();
  ctx.arc(16, h / 2, 4, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = content.dim ? "rgba(200,215,230,0.55)" : "#e9f1fa";
  ctx.font = "700 20px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(content.title, 28, h / 2 - 9);

  ctx.fillStyle = content.dim ? "rgba(160,180,200,0.45)" : "rgba(158,180,202,0.95)";
  ctx.font = "500 14px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.fillText(content.sub, 28, h / 2 + 12);

  return finishTexture(c);
}

/** Küçük tag: stand kimliği */
export function createTagTexture(title: string, color: string, dim: boolean): THREE.CanvasTexture {
  const { ctx, h, canvas } = labelCanvas(84, 32);
  const c = canvas as HTMLCanvasElement;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(13, h / 2, 3.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = dim ? "rgba(190,208,225,0.45)" : "#e9f1fa";
  ctx.font = "700 17px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(title, 24, h / 2 + 0.5);
  return finishTexture(c);
}

/** Canlı trafik etiketi: callsign + irtifa/hız */
export function createTrafficLabel(title: string, sub: string, color: string): THREE.CanvasTexture {
  const { ctx, h, canvas } = labelCanvas(236, 52);
  const c = canvas as HTMLCanvasElement;

  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, 3, h - 1, 2);
  ctx.fill();

  ctx.fillStyle = "#eaf4ff";
  ctx.font = "700 19px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "middle";
  ctx.fillText(title, 13, h / 2 - 8);

  ctx.fillStyle = "rgba(158,180,202,0.95)";
  ctx.font = "500 13px ui-sans-serif, system-ui, -apple-system, sans-serif";
  ctx.fillText(sub, 13, h / 2 + 10);

  return finishTexture(c);
}

/** ADS-B uçağı için küçük işaretçi (burun +Z, track ile döndürülür) */
export function createTrafficMarker(color: string): THREE.Group {
  const g = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({
    color,
    transparent: true,
    opacity: 0.95,
    toneMapped: false,
    side: THREE.DoubleSide,
  });

  const fuselage = new THREE.Mesh(new THREE.ConeGeometry(0.085, 1.2, 6), mat);
  fuselage.rotation.x = Math.PI / 2;
  g.add(fuselage);

  const wing = new THREE.Shape();
  wing.moveTo(0, 0.28);
  wing.lineTo(0.82, -0.16);
  wing.lineTo(0, -0.46);
  wing.lineTo(-0.82, -0.16);
  wing.closePath();
  const wingGeo = new THREE.ShapeGeometry(wing);
  wingGeo.rotateX(Math.PI / 2);
  g.add(new THREE.Mesh(wingGeo, mat));

  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.26, 0.22), mat);
  fin.position.set(0, 0.13, -0.44);
  g.add(fin);

  return g;
}

export function createShadowBlob(width: number, depth: number): THREE.Mesh {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const grd = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
  grd.addColorStop(0, "rgba(0,0,0,0.55)");
  grd.addColorStop(0.55, "rgba(0,0,0,0.28)");
  grd.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grd;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width, depth),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.02;
  return mesh;
}

function roundedRect(path: THREE.Path | THREE.Shape, hw: number, hd: number, r: number) {
  path.moveTo(-hw + r, -hd);
  path.lineTo(hw - r, -hd);
  path.quadraticCurveTo(hw, -hd, hw, -hd + r);
  path.lineTo(hw, hd - r);
  path.quadraticCurveTo(hw, hd, hw - r, hd);
  path.lineTo(-hw + r, hd);
  path.quadraticCurveTo(-hw, hd, -hw, hd - r);
  path.lineTo(-hw, -hd + r);
  path.quadraticCurveTo(-hw, -hd, -hw + r, -hd);
}

/** stand çevresine oturan yuvarlak köşeli çerçeve */
export function createStandOutline(
  w: number,
  d: number,
  thickness: number,
  radius: number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  roundedRect(shape, w / 2, d / 2, radius);
  const hole = new THREE.Path();
  roundedRect(hole, w / 2 - thickness, d / 2 - thickness, Math.max(0.04, radius - thickness));
  shape.holes.push(hole);
  const geo = new THREE.ShapeGeometry(shape, 14);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

/** canvas üzerinde apron yer işaretlerini çizer */
export function createApronTexture(): THREE.CanvasTexture {
  const W = 420; // dünya birimi (x)
  const D = 260; // dünya birimi (z)
  const Z0 = -120; // üst kenarın z'si
  const X0 = -210;
  const px = 4096;
  const py = Math.round((px / W) * D);
  const s = px / W;

  const canvas = document.createElement("canvas");
  canvas.width = px;
  canvas.height = py;
  const ctx = canvas.getContext("2d")!;
  const X = (x: number) => (x - X0) * s;
  const Y = (z: number) => (z - Z0) * s;

  ctx.fillStyle = "#242c36";
  ctx.fillRect(0, 0, px, py);

  // beton doku
  for (let i = 0; i < 900; i++) {
    const v = 0.012 + Math.random() * 0.03;
    ctx.fillStyle = `rgba(255,255,255,${v})`;
    ctx.fillRect(
      Math.random() * px,
      Math.random() * py,
      30 + Math.random() * 120,
      20 + Math.random() * 90,
    );
  }

  // genleşme derzleri
  ctx.strokeStyle = "rgba(255,255,255,0.035)";
  ctx.lineWidth = 1.2;
  for (let x = X0; x <= X0 + W; x += 6) {
    ctx.beginPath();
    ctx.moveTo(X(x), 0);
    ctx.lineTo(X(x), py);
    ctx.stroke();
  }
  for (let z = Z0; z <= Z0 + D; z += 6) {
    ctx.beginPath();
    ctx.moveTo(0, Y(z));
    ctx.lineTo(px, Y(z));
    ctx.stroke();
  }

  const yellow = "rgba(224,196,74,0.85)";

  // taksi yolu (z = 46)
  ctx.fillStyle = "rgba(28,36,44,0.85)";
  ctx.fillRect(X(-150), Y(46) - 5 * s, X(150) - X(-150), 10 * s);
  ctx.strokeStyle = yellow;
  ctx.lineWidth = 2.4;
  [-5, 5].forEach((d) => {
    ctx.beginPath();
    ctx.moveTo(X(-150), Y(46 + d));
    ctx.lineTo(X(150), Y(46 + d));
    ctx.stroke();
  });
  ctx.strokeStyle = "rgba(255,255,255,0.8)";
  ctx.lineWidth = 2.2;
  ctx.setLineDash([6 * s, 6 * s]);
  ctx.beginPath();
  ctx.moveTo(X(-150), Y(46));
  ctx.lineTo(X(150), Y(46));
  ctx.stroke();
  ctx.setLineDash([]);

  // servis yolu (z = 13.5)
  ctx.fillStyle = "rgba(46,56,66,0.85)";
  ctx.fillRect(X(-140), Y(13.5) - 1.6 * s, X(140) - X(-140), 3.2 * s);
  ctx.strokeStyle = "rgba(240,240,240,0.35)";
  ctx.lineWidth = 1.4;
  ctx.setLineDash([3 * s, 4 * s]);
  ctx.beginPath();
  ctx.moveTo(X(-140), Y(13.5));
  ctx.lineTo(X(140), Y(13.5));
  ctx.stroke();
  ctx.setLineDash([]);

  // pist (z = 92)
  ctx.fillStyle = "#121820";
  ctx.fillRect(X(-170), Y(92) - 8 * s, X(170) - X(-170), 16 * s);
  ctx.strokeStyle = "rgba(240,245,250,0.55)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(X(-165), Y(92));
  ctx.lineTo(X(165), Y(92));
  ctx.stroke();
  // pist eşik çizgileri
  for (let i = 0; i < 10; i++) {
    ctx.fillStyle = "rgba(240,245,250,0.5)";
    ctx.fillRect(X(-166 + i * 2), Y(86) - 0.4 * s, 0.9 * s, 12 * s);
    ctx.fillRect(X(166 - i * 2), Y(86) - 0.4 * s, 0.9 * s, 12 * s);
  }
  // pist kenar ışıkları
  for (let x = -168; x <= 168; x += 4) {
    [-8, 8].forEach((d) => {
      ctx.fillStyle = "rgba(255,214,150,0.85)";
      ctx.beginPath();
      ctx.arc(X(x), Y(92 + d), 1.6, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // stand yer işaretleri
  for (const stand of STANDS) {
    const halfW = 3.2 * s;
    const halfD = 3.8 * s;
    const cx = X(stand.x);
    const cz = Y(stand.z);

    // stand kutusu
    ctx.strokeStyle = stand.wide ? "rgba(232,206,96,0.85)" : yellow;
    ctx.lineWidth = 2.4;
    ctx.strokeRect(cx - halfW, cz - halfD, halfW * 2, halfD * 2);

    // emniyet bölgesi (kesikli)
    ctx.strokeStyle = "rgba(220,230,240,0.16)";
    ctx.lineWidth = 1.4;
    ctx.setLineDash([2.4 * s, 2 * s]);
    ctx.strokeRect(
      cx - halfW - 0.9 * s,
      cz - halfD - 0.9 * s,
      (halfW + 0.9 * s) * 2,
      (halfD + 0.9 * s) * 2,
    );
    ctx.setLineDash([]);

    // giriş hattı ve durma çubuğu
    ctx.strokeStyle = yellow;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cz + halfD);
    ctx.lineTo(cx, cz - halfD + 1.1 * s);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 1.1 * s, cz - halfD + 1.1 * s);
    ctx.lineTo(cx + 1.1 * s, cz - halfD + 1.1 * s);
    ctx.stroke();

    // tekerlek durma noktası
    ctx.fillStyle = "rgba(232,206,96,0.7)";
    ctx.beginPath();
    ctx.arc(cx, cz - halfD + 1.9 * s, 0.45 * s, 0, Math.PI * 2);
    ctx.fill();
  }

  // pier önü sınır çizgisi
  ctx.strokeStyle = "rgba(224,196,74,0.35)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(X(-92), Y(2.6));
  ctx.lineTo(X(92), Y(2.6));
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** sahne elemanlarını kaldırırken yalnızca geometriyi serbest bırakır (materyaller paylaşımlı) */
export function disposeObject(obj: THREE.Object3D) {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.isMesh) mesh.geometry?.dispose?.();
  });
}
