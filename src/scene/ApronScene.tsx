import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  AIRCRAFT,
  PHASE_COLOR,
  STANDS,
  fmtTime,
  minutesUntil,
  viewFlight,
  type Flight,
  type Stand,
} from "../data";
import {
  createAircraft,
  createApronTexture,
  createFuelTruck,
  createLabelTexture,
  createLoader,
  createShadowBlob,
  createStandOutline,
  createTagTexture,
  createTrafficLabel,
  createTrafficMarker,
  createTrainSet,
  disposeObject,
  type LabelContent,
} from "./models";
import { fmtAlt, type LiveAircraft } from "../live";

export interface FocusRequest {
  standId: string | null;
  nonce: number;
}

interface Props {
  flights: Flight[];
  stands: Stand[];
  now: number;
  selectedStandId: string | null;
  focusRequest: FocusRequest;
  onSelect: (standId: string | null) => void;
  /** canlı ADS-B uçakları (IST referansına göre mesafe/ bearing ile) */
  live: LiveAircraft[];
  /** hex → AODB uçuş id (eşleşen uçaklar) */
  liveFlightByHex: Map<string, string>;
  liveVisible: boolean;
}

interface StandVisual {
  ring: THREE.Mesh;
  glow: THREE.Mesh;
  hit: THREE.Mesh;
  tag: THREE.Sprite;
  tagKey: string;
  detail: THREE.Sprite;
  detailKey: string;
}

interface Anim {
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  start: number;
  duration: number;
}

interface TrafficEntity {
  group: THREE.Group;
  label: THREE.Sprite;
  target: THREE.Vector3;
  labelKey: string;
  color: string;
  hex: string;
}

function disposeTrafficEntity(entity: TrafficEntity) {
  const labelMat = entity.label.material as THREE.SpriteMaterial;
  labelMat.map?.dispose();
  labelMat.dispose();
  entity.group.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose?.();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(material)) material.forEach((item) => item.dispose());
    else material?.dispose();
  });
}

interface Env {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  visuals: Map<string, StandVisual>;
  aircraft: Map<string, THREE.Group>;
  hitMeshes: THREE.Mesh[];
  hoverRing: THREE.Mesh;
  trains: { group: THREE.Group; phase: number; dir: number; speed: number }[];
  anim: Anim | null;
  selected: string | null;
  hovered: string | null;
  traffic: Map<string, TrafficEntity>;
  trafficGroup: THREE.Group;
  moveCameraTo?: (standId: string | null) => void;
}

const OVERVIEW_POS = new THREE.Vector3(-17, 96, 130);
const OVERVIEW_TARGET = new THREE.Vector3(-17, 0, 6);

function windowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#0b1118";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let x = 5; x < canvas.width; x += 10) {
    for (let y = 6; y < canvas.height - 8; y += 11) {
      const on = Math.random() > 0.3;
      ctx.fillStyle = on
        ? `rgba(150, 220, 255, ${0.25 + Math.random() * 0.45})`
        : "rgba(30, 52, 70, 0.55)";
      ctx.fillRect(x, y, 4, 4);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.repeat.set(8, 1);
  return tex;
}

export default function ApronScene(props: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const envRef = useRef<Env | null>(null);
  const stateRef = useRef(props);
  stateRef.current = props;

  /* ---------------- sahne kurulumu ---------------- */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(host.clientWidth, host.clientHeight);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.3;
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#05080e");
    scene.fog = new THREE.Fog("#05080e", 170, 460);

    const camera = new THREE.PerspectiveCamera(40, host.clientWidth / host.clientHeight, 0.5, 900);
    camera.position.copy(OVERVIEW_POS);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(OVERVIEW_TARGET);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = 1.36;
    controls.minPolarAngle = 0.18;
    controls.minDistance = 14;
    controls.maxDistance = 280;
    controls.panSpeed = 0.7;
    controls.rotateSpeed = 0.55;
    controls.zoomSpeed = 0.85;

    scene.add(new THREE.HemisphereLight("#9cc9ff", "#05080d", 0.85));
    scene.add(new THREE.AmbientLight("#263a52", 0.6));
    const sun = new THREE.DirectionalLight("#dcecff", 1.7);
    sun.position.set(70, 130, 90);
    scene.add(sun);
    const rim = new THREE.DirectionalLight("#3f7ea8", 0.9);
    rim.position.set(-90, 60, -120);
    scene.add(rim);
    const fill = new THREE.DirectionalLight("#a8c8e8", 0.85);
    fill.position.set(-30, 45, 130);
    scene.add(fill);

    // zemin
    const earth = new THREE.Mesh(
      new THREE.PlaneGeometry(1000, 800),
      new THREE.MeshStandardMaterial({ color: "#070c12", roughness: 1 }),
    );
    earth.rotation.x = -Math.PI / 2;
    earth.position.set(0, -0.06, 20);
    scene.add(earth);

    const apronTex = createApronTexture();
    const apron = new THREE.Mesh(
      new THREE.PlaneGeometry(420, 260),
      new THREE.MeshStandardMaterial({ map: apronTex, roughness: 0.9, metalness: 0.06 }),
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(0, 0, 10);
    scene.add(apron);

    // terminal
    const terminalMat = new THREE.MeshStandardMaterial({
      color: "#202a35",
      roughness: 0.7,
      metalness: 0.25,
    });
    const terminal = new THREE.Mesh(new THREE.BoxGeometry(178, 9.5, 13), terminalMat);
    terminal.position.set(0, 4.75, -32.5);
    scene.add(terminal);

    const roof = new THREE.Mesh(
      new THREE.BoxGeometry(184, 0.9, 16),
      new THREE.MeshStandardMaterial({ color: "#2c3846", roughness: 0.6, metalness: 0.4 }),
    );
    roof.position.set(0, 9.9, -32.5);
    scene.add(roof);
    const roofLine = new THREE.Mesh(
      new THREE.BoxGeometry(180, 0.12, 0.22),
      new THREE.MeshBasicMaterial({ color: "#8fdfff", transparent: true, opacity: 0.35 }),
    );
    roofLine.position.set(0, 9.75, -24.4);
    scene.add(roofLine);

    const winTex = windowTexture();
    const facade = new THREE.Mesh(
      new THREE.PlaneGeometry(176, 7.5),
      new THREE.MeshBasicMaterial({ map: winTex, transparent: true, opacity: 0.8 }),
    );
    facade.position.set(0, 5.2, -25.95);
    scene.add(facade);

    // pierler
    const pierMat = new THREE.MeshStandardMaterial({
      color: "#2a3542",
      roughness: 0.65,
      metalness: 0.3,
    });
    const glassMat = new THREE.MeshBasicMaterial({
      color: "#8fdfff",
      transparent: true,
      opacity: 0.3,
    });
    [-58, -20, 20, 58].forEach((x) => {
      const pier = new THREE.Mesh(new THREE.BoxGeometry(5.5, 6.2, 27), pierMat);
      pier.position.set(x, 3.1, -12.5);
      scene.add(pier);
      [-2.9, 2.9].forEach((dx) => {
        const band = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.2, 24), glassMat);
        band.position.set(x + dx, 3.6, -12.5);
        scene.add(band);
      });
      const endGlass = new THREE.Mesh(new THREE.BoxGeometry(5.2, 2.4, 0.12), glassMat);
      endGlass.position.set(x, 3.7, 1.0);
      scene.add(endGlass);
      const cap = new THREE.Mesh(new THREE.BoxGeometry(6.5, 0.6, 27.6), roof.material);
      cap.position.set(x, 6.4, -12.5);
      scene.add(cap);
      const strip = new THREE.Mesh(
        new THREE.BoxGeometry(6.6, 0.1, 27.7),
        new THREE.MeshBasicMaterial({ color: "#7fd8ff", transparent: true, opacity: 0.28 }),
      );
      strip.position.set(x, 6.7, -12.5);
      scene.add(strip);
    });

    // kule
    const towerMat = new THREE.MeshStandardMaterial({
      color: "#2a3440",
      roughness: 0.55,
      metalness: 0.35,
    });
    const towerBase = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 3.0, 20, 16), towerMat);
    towerBase.position.set(-104, 10, -44);
    scene.add(towerBase);
    const towerCabin = new THREE.Mesh(
      new THREE.CylinderGeometry(3.6, 3.0, 2.8, 16),
      new THREE.MeshBasicMaterial({ color: "#8fe6ff", transparent: true, opacity: 0.35 }),
    );
    towerCabin.position.set(-104, 21.2, -44);
    scene.add(towerCabin);
    const towerTop = new THREE.Mesh(new THREE.CylinderGeometry(3.9, 3.9, 0.6, 16), towerMat);
    towerTop.position.set(-104, 22.9, -44);
    scene.add(towerTop);

    // hangarlar
    [
      [104, -44],
      [136, -44],
    ].forEach(([x, z]) => {
      const hangar = new THREE.Mesh(new THREE.BoxGeometry(28, 9, 22), pierMat);
      hangar.position.set(x, 4.5, z);
      scene.add(hangar);
      const hRoof = new THREE.Mesh(new THREE.BoxGeometry(29, 0.7, 23), roof.material);
      hRoof.position.set(x, 9.4, z);
      scene.add(hRoof);
    });

    // aydınlatma direkleri
    const poleMat = new THREE.MeshStandardMaterial({ color: "#3a4653", roughness: 0.6 });
    const lampMat = new THREE.MeshBasicMaterial({ color: "#ffe9b8" });
    [
      [-92, 20],
      [-40, 20],
      [12, 20],
      [64, 20],
      [92, 56],
      [-64, 56],
      [16, 56],
    ].forEach(([x, z]) => {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 15, 6), poleMat);
      pole.position.set(x, 7.5, z);
      scene.add(pole);
      const head = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.3, 0.9), lampMat);
      head.position.set(x, 15, z);
      scene.add(head);
    });

    // stand görselleri
    const visuals = new Map<string, StandVisual>();
    const hitMeshes: THREE.Mesh[] = [];
    for (const stand of STANDS) {
      const ring = new THREE.Mesh(
        createStandOutline(6.5, 7.7, 0.16, 0.55),
        new THREE.MeshBasicMaterial({
          color: "#34d399",
          transparent: true,
          opacity: 0.7,
          depthWrite: false,
        }),
      );
      ring.position.set(stand.x, 0.04, stand.z);
      scene.add(ring);

      const glow = new THREE.Mesh(
        createStandOutline(7.4, 8.6, 0.3, 0.7),
        new THREE.MeshBasicMaterial({
          color: "#5eead4",
          transparent: true,
          opacity: 0,
          depthWrite: false,
        }),
      );
      glow.position.set(stand.x, 0.05, stand.z);
      scene.add(glow);

      const hit = new THREE.Mesh(
        new THREE.PlaneGeometry(6.6, 7.8),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }),
      );
      hit.rotation.x = -Math.PI / 2;
      hit.position.set(stand.x, 0.06, stand.z);
      hit.userData.standId = stand.id;
      scene.add(hit);
      hitMeshes.push(hit);

      const makeSprite = (scaleH: number, aspect: number) => {
        const sprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            transparent: true,
            depthTest: true,
            depthWrite: false,
            sizeAttenuation: false,
            opacity: 0,
          }),
        );
        sprite.scale.set(scaleH * aspect, scaleH, 1);
        sprite.renderOrder = 20;
        scene.add(sprite);
        return sprite;
      };

      // 84x32 tag · 220x58 detay etiketi (piksel yüksekliği ~32 / ~44)
      const tag = makeSprite(0.021, 84 / 32);
      tag.position.set(stand.x, 3.4, stand.z + 0.6);
      const detail = makeSprite(0.033, 220 / 58);
      detail.position.set(stand.x, 4.4, stand.z + 0.6);
      detail.visible = false;

      visuals.set(stand.id, {
        ring,
        glow,
        hit,
        tag,
        tagKey: "",
        detail,
        detailKey: "",
      });
    }

    // pier harfleri
    [-58, -20, 20, 58].forEach((x, i) => {
      const pierSprite = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: createTagTexture(`PIER ${["A", "B", "C", "D"][i]}`, "#7f9ab3", true),
          transparent: true,
          depthTest: true,
          depthWrite: false,
          sizeAttenuation: false,
        }),
      );
      pierSprite.position.set(x, 3.6, 4.2);
      pierSprite.scale.set(0.024 * (84 / 32), 0.024, 1);
      pierSprite.renderOrder = 18;
      scene.add(pierSprite);
    });

    const hoverRing = new THREE.Mesh(
      createStandOutline(6.9, 8.1, 0.14, 0.6),
      new THREE.MeshBasicMaterial({
        color: "#e8f4ff",
        transparent: true,
        opacity: 0.0,
        depthWrite: false,
      }),
    );
    hoverRing.position.y = 0.07;
    scene.add(hoverRing);

    // servis yolu traktörleri
    const trains = [0, 1, 2, 3].map((i) => {
      const group = createTrainSet(i % 2 === 0 ? "#e8b53a" : "#d8dfe7");
      group.position.set(-110 + i * 60, 0, 13.5);
      group.rotation.y = Math.PI / 2;
      scene.add(group);
      return { group, phase: i * 0.27, dir: i % 2 === 0 ? 1 : -1, speed: 1.1 + i * 0.12 };
    });

    const env: Env = {
      renderer,
      scene,
      camera,
      controls,
      visuals,
      aircraft: new Map(),
      hitMeshes,
      hoverRing,
      trains,
      anim: null,
      selected: null,
      hovered: null,
      traffic: new Map(),
      trafficGroup: new THREE.Group(),
    };
    env.trafficGroup.name = "live-adsb";
    scene.add(env.trafficGroup);
    envRef.current = env;

    /* ---------- etkileşim ---------- */
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let down: { x: number; y: number; t: number } | null = null;

    const setPointer = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    };

    const pick = (): string | null => {
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(hitMeshes, false);
      return hits.length > 0 ? (hits[0].object.userData.standId as string) : null;
    };

    const onPointerDown = (e: PointerEvent) => {
      down = { x: e.clientX, y: e.clientY, t: performance.now() };
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const quick = performance.now() - down.t < 700;
      down = null;
      if (moved > 6 || !quick) return;
      setPointer(e);
      stateRef.current.onSelect(pick());
    };

    const onPointerMove = (e: PointerEvent) => {
      setPointer(e);
      const id = pick();
      (hoverRing.material as THREE.MeshBasicMaterial).opacity = id ? 0.45 : 0;
      if (id) {
        const stand = STANDS.find((s) => s.id === id)!;
        hoverRing.position.set(stand.x, 0.07, stand.z);
        renderer.domElement.style.cursor = "pointer";
      } else {
        renderer.domElement.style.cursor = "grab";
      }

      if (id !== env.hovered) {
        const prev = env.hovered ? visuals.get(env.hovered) : null;
        if (prev) prev.tag.visible = false;
        env.hovered = id;
        const next = id ? visuals.get(id) : null;
        if (next) next.tag.visible = true;
      }
    };

    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointerup", onPointerUp);
    renderer.domElement.addEventListener("pointermove", onPointerMove);

    /* ---------- kamera animasyonu ---------- */
    const moveCameraTo = (standId: string | null) => {
      const now = performance.now();
      if (!standId) {
        env.anim = {
          fromPos: camera.position.clone(),
          toPos: OVERVIEW_POS.clone(),
          fromTarget: controls.target.clone(),
          toTarget: OVERVIEW_TARGET.clone(),
          start: now,
          duration: 900,
        };
        controls.enabled = false;
        return;
      }
      const stand = STANDS.find((s) => s.id === standId);
      if (!stand) return;
      const dist = stand.wide ? 29 : 24;
      // pier tarafından değil, açık apron tarafından yaklaş
      const pierX = [-58, -20, 20, 58].reduce(
        (best, x) => (Math.abs(x - stand.x) < Math.abs(best - stand.x) ? x : best),
        -58,
      );
      const side = stand.remote ? 0.3 : Math.sign(stand.x - pierX) || 1;
      const dir = new THREE.Vector3(0.52 * side, 0.78, 0.82).normalize();
      const toPos = new THREE.Vector3(stand.x, 0.4, stand.z).addScaledVector(dir, dist);
      const toTarget = new THREE.Vector3(stand.x, 0.8, stand.z);

      const fwd = toTarget.clone().sub(toPos).normalize();
      const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
      const visibleWidth =
        2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect;

      // panellerin kapladığı alanı hesaba kat: stand, boş görünen alanın ortasına gelsin
      const vw = window.innerWidth;
      const leftInset = vw > 980 ? 296 : 16;
      const rightInset = vw > 1120 ? 414 : vw > 860 ? 378 : 16;
      const desired = (leftInset + Math.max(120, vw - leftInset - rightInset) / 2) / vw;
      const shift = (0.5 - desired) * visibleWidth;
      toPos.addScaledVector(right, shift);
      toTarget.addScaledVector(right, shift);

      env.anim = {
        fromPos: camera.position.clone(),
        toPos,
        fromTarget: controls.target.clone(),
        toTarget,
        start: now,
        duration: 850,
      };
      controls.enabled = false;
    };
    env.moveCameraTo = moveCameraTo;

    /* ---------- render döngüsü ---------- */
    const startedAt = performance.now();
    let lastFrame = startedAt;
    const tmpTarget = new THREE.Vector3();
    const ease = (t: number) => t * t * (3 - 2 * t);

    renderer.setAnimationLoop(() => {
      const frame = performance.now();
      const dt = Math.min((frame - lastFrame) / 1000, 0.05);
      lastFrame = frame;
      const t = (frame - startedAt) / 1000;

      if (env.anim) {
        const k = Math.min(1, (performance.now() - env.anim.start) / env.anim.duration);
        const e = ease(k);
        camera.position.lerpVectors(env.anim.fromPos, env.anim.toPos, e);
        tmpTarget.lerpVectors(env.anim.fromTarget, env.anim.toTarget, e);
        controls.target.copy(tmpTarget);
        camera.lookAt(tmpTarget);
        if (k >= 1) {
          env.anim = null;
          controls.enabled = true;
          controls.update();
        }
      } else {
        controls.update();
      }

      // traktörler
      for (const tr of env.trains) {
        tr.phase += dt * tr.speed * 0.02;
        if (tr.phase > 1) {
          tr.phase = 1;
          tr.dir = -1;
        }
        if (tr.phase < 0) {
          tr.phase = 0;
          tr.dir = 1;
        }
        const x = -118 + tr.phase * 236;
        tr.group.position.set(x, 0, 13.5);
        tr.group.rotation.y = tr.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
      }

      // seçili stand vurgusu
      for (const [id, v] of env.visuals) {
        const isSel = id === env.selected;
        (v.glow.material as THREE.MeshBasicMaterial).opacity = isSel
          ? 0.22 + 0.18 * (0.5 + 0.5 * Math.sin(t * 2.6))
          : 0;
      }

      // canlı ADS-B uçakları: 60 sn'de bir gelen hedefe yumuşak yaklaş
      for (const traffic of env.traffic.values()) {
        traffic.group.position.lerp(traffic.target, 1 - Math.pow(0.0025, dt));
      }

      renderer.render(scene, camera);
    });

    // yeniden boyutlandırma
    const resize = () => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);

    // dev yardımcıları (tarayıcıdan doğrulama için)
    if (import.meta.env.DEV) {
      const api = {
        pickAt: (clientX: number, clientY: number) => {
          const rect = renderer.domElement.getBoundingClientRect();
          pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1;
          pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1;
          return pick();
        },
        screenPoint: (standId: string) => {
          const stand = STANDS.find((s) => s.id === standId);
          if (!stand) return null;
          const v = new THREE.Vector3(stand.x, 0.1, stand.z).project(camera);
          const rect = renderer.domElement.getBoundingClientRect();
          return {
            x: rect.left + ((v.x + 1) / 2) * rect.width,
            y: rect.top + ((1 - v.y) / 2) * rect.height,
          };
        },
        select: (standId: string | null) => stateRef.current.onSelect(standId),
        stats: () => ({
          aircraft: env.aircraft.size,
          live: env.traffic.size,
          camera: camera.position.toArray().map((n) => Math.round(n)),
          target: controls.target.toArray().map((n) => Math.round(n)),
          distance: Math.round(camera.position.distanceTo(controls.target)),
        }),
        traffic: () =>
          Array.from(env.traffic.values()).map((entity) => ({
            hex: entity.hex,
            color: entity.color,
            position: entity.group.position.toArray().map((n) => Math.round(n * 10) / 10),
            target: entity.target.toArray().map((n) => Math.round(n * 10) / 10),
          })),
        look: (from: number[], to: number[]) => {
          env.anim = null;
          camera.position.set(from[0], from[1], from[2]);
          controls.target.set(to[0], to[1], to[2]);
          controls.update();
          renderer.render(scene, camera);
        },
      };
      (window as unknown as { __aeroops?: typeof api }).__aeroops = api;
    }

    return () => {
      renderer.setAnimationLoop(null);
      ro.disconnect();
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      controls.dispose();
      for (const group of env.aircraft.values()) disposeObject(group);
      for (const entity of env.traffic.values()) disposeTrafficEntity(entity);
      env.traffic.clear();
      for (const visual of env.visuals.values()) {
        [visual.tag, visual.detail].forEach((sprite) => {
          const mat = sprite.material as THREE.SpriteMaterial;
          mat.map?.dispose();
          mat.dispose();
        });
      }
      apronTex.dispose();
      winTex.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === host) host.removeChild(renderer.domElement);
      envRef.current = null;
    };
  }, []);

  /* ---------------- veri senkronizasyonu ---------------- */
  useEffect(() => {
    const env = envRef.current;
    if (!env) return;

    env.selected = props.selectedStandId;
    const flightById = new Map(props.flights.map((f) => [f.id, f]));

    for (const stand of props.stands) {
      const visual = env.visuals.get(stand.id);
      if (!visual) continue;
      const flight = stand.flightId ? (flightById.get(stand.flightId) ?? null) : null;
      const view = flight ? viewFlight(flight, props.now) : null;

      let color = "#2b3947";
      let content: LabelContent = {
        title: stand.id,
        sub: stand.remote ? "Uzak stand · boş" : "Boş",
        color: "#41535f",
        dim: true,
      };

      if (flight && view) {
        color = PHASE_COLOR[view.phase];
        const sub =
          view.phase === "expected"
            ? `Yaklaşıyor · ${minutesUntil(flight.milestones[0].planned, props.now)}`
            : `${flight.flightNo} · ${flight.destination} · ${
                view.active ? fmtTime(view.active.planned) : "hazır"
              }${view.delayMin >= 5 ? ` +${view.delayMin}` : ""}`;
        content = {
          title: stand.id,
          sub,
          color,
        };
      }

      const ringMat = visual.ring.material as THREE.MeshBasicMaterial;
      ringMat.color.set(color);
      ringMat.opacity = flight ? 0.8 : 0.2;
      (visual.glow.material as THREE.MeshBasicMaterial).color.set(color);

      const isSelected = props.selectedStandId === stand.id;

      // küçük stand tag'i
      const tagKey = `${stand.id}|${color}|${content.dim ? "1" : "0"}`;
      if (tagKey !== visual.tagKey) {
        visual.tagKey = tagKey;
        const tex = createTagTexture(stand.id, color, !!content.dim);
        const mat = visual.tag.material as THREE.SpriteMaterial;
        mat.map?.dispose();
        mat.map = tex;
        mat.opacity = 1;
        mat.needsUpdate = true;
      }
      visual.tag.visible = env.hovered === stand.id;

      // seçili stand için ayrıntılı etiket
      visual.detail.visible = isSelected;
      if (isSelected) {
        const detailKey = `${content.title}|${content.sub}|${content.color}`;
        if (detailKey !== visual.detailKey) {
          visual.detailKey = detailKey;
          const tex = createLabelTexture(content);
          const mat = visual.detail.material as THREE.SpriteMaterial;
          mat.map?.dispose();
          mat.map = tex;
          mat.opacity = 1;
          mat.needsUpdate = true;
        }
      }

      // uçak varlığı
      const existing = env.aircraft.get(stand.id);
      const wanted = flight && view && view.phase !== "expected" ? flight : null;
      if (existing && (!wanted || existing.userData.flightId !== wanted.id)) {
        env.scene.remove(existing);
        disposeObject(existing);
        env.aircraft.delete(stand.id);
      }
      if (wanted && !env.aircraft.has(stand.id)) {
        const spec = AIRCRAFT[wanted.acType];
        const entity = new THREE.Group();
        entity.position.set(stand.x, 0, stand.z);
        entity.rotation.y = stand.heading;
        entity.userData.flightId = wanted.id;

        const plane = createAircraft(wanted.acType, {
          livery: wanted.airline.livery,
          accent: wanted.airline.accent,
        });
        plane.position.y = spec.radius * 0.1 * 0.85;
        plane.scale.setScalar(1.18);
        entity.add(plane);

        const blob = createShadowBlob(spec.span * 0.085, spec.length * 0.085);
        entity.add(blob);

        const spread = (spec.span / 2) * 0.1;
        const tug = createTrainSet("#d8a63c");
        tug.position.set(-spread - 1.6, 0, spec.length * 0.02);
        tug.rotation.y = Math.PI / 2;
        entity.add(tug);

        const loader = createLoader();
        loader.position.set(spread * 0.75, 0, -0.4);
        loader.rotation.y = -Math.PI / 2;
        entity.add(loader);

        const fuel = createFuelTruck();
        fuel.position.set(-spread * 1.35, 0, -1.9);
        entity.add(fuel);

        env.scene.add(entity);
        env.aircraft.set(stand.id, entity);
      }
    }
  }, [props.flights, props.stands, props.now, props.selectedStandId]);

  /* ---------------- canlı ADS-B katmanı ---------------- */
  useEffect(() => {
    const env = envRef.current;
    if (!env) return;
    const group = env.trafficGroup;

    const visible = props.liveVisible
      ? props.live.filter((a) => !a.onGround && a.distKm <= 90).slice(0, 45)
      : [];
    const wanted = new Set(visible.map((a) => a.hex));

    for (const [hex, entity] of env.traffic) {
      if (wanted.has(hex)) continue;
      group.remove(entity.group);
      disposeTrafficEntity(entity);
      env.traffic.delete(hex);
    }

    const flightById = new Map(props.flights.map((f) => [f.id, f]));

    for (const plane of visible) {
      const flightId = props.liveFlightByHex.get(plane.hex) ?? null;
      const flight = flightId ? (flightById.get(flightId) ?? null) : null;
      const color = flight ? PHASE_COLOR.expected : "#7dd3fc";

      // konum: mesafe karekök ölçekli, irtifa 1:500 — apron çevresinde okunabilir kalsın
      const bearing = THREE.MathUtils.degToRad(plane.bearingDeg);
      const radius = 18 + Math.sqrt(Math.max(0, plane.distKm)) * 11;
      const altitude = (plane.altFt ?? 0) * 0.3048;
      const target = new THREE.Vector3(
        Math.sin(bearing) * radius,
        3 + altitude * 0.0018,
        -Math.cos(bearing) * radius,
      );

      const callsign = plane.callsign || plane.hex.toUpperCase();
      const sub = `${fmtAlt(plane.altFt)}${
        plane.gsKt !== null ? ` · ${Math.round(plane.gsKt)} kt` : ""
      }${flight ? ` · ${flight.flightNo}` : ""}`;
      const labelKey = `${callsign}|${sub}|${color}`;
      const heading = Math.PI - THREE.MathUtils.degToRad(plane.track ?? 0);

      const entity = env.traffic.get(plane.hex);
      if (!entity) {
        const marker = createTrafficMarker(color);
        marker.scale.setScalar(1.9);

        const sprite = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: createTrafficLabel(callsign, sub, color),
            transparent: true,
            depthTest: false,
            depthWrite: false,
            sizeAttenuation: false,
          }),
        );
        sprite.scale.set(0.023 * (236 / 52), 0.023, 1);
        sprite.position.set(0, 2.3, 0);
        sprite.renderOrder = 30;

        const container = new THREE.Group();
        container.add(marker, sprite);
        container.position.copy(target);
        container.rotation.y = heading;
        group.add(container);

        env.traffic.set(plane.hex, {
          group: container,
          label: sprite,
          target,
          labelKey,
          color,
          hex: plane.hex,
        });
        continue;
      }

      entity.target.copy(target);
      entity.group.rotation.y = heading;

      if (labelKey !== entity.labelKey) {
        entity.labelKey = labelKey;
        const material = entity.label.material as THREE.SpriteMaterial;
        material.map?.dispose();
        material.map = createTrafficLabel(callsign, sub, color);
        material.needsUpdate = true;
      }

      if (entity.color !== color) {
        entity.color = color;
        entity.group.traverse((child) => {
          const mesh = child as THREE.Mesh;
          if (!mesh.isMesh) return;
          (mesh.material as THREE.MeshBasicMaterial).color.set(color);
        });
      }
    }
  }, [props.live, props.liveVisible, props.liveFlightByHex, props.flights]);

  /* ---------------- kamera isteği ---------------- */
  useEffect(() => {
    const env = envRef.current as (Env & { moveCameraTo?: (id: string | null) => void }) | null;
    if (!env?.moveCameraTo) return;
    env.moveCameraTo(props.focusRequest.standId);
  }, [props.focusRequest.nonce, props.focusRequest.standId]);

  return <div className="scene-host" ref={hostRef} />;
}
