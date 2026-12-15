// パラスの世界：街・雨の街・雲の上（実写の写真）
// 景色は本物の写真（360° の HDR 写真を映画調に整えたもの）を、カメラの向きに合わせて映す。
//   ・街／雨の街：Poly Haven の CC0 の 360° 写真（場所ごと・時間帯ごと）
//   ・雲の上：Wikimedia Commons の CC0 の雲海の写真（平らな写真を、見る方向に貼る）
// 写真は「見る方向の左右 140°・上 55°〜下 40°」だけを細かく（8k 相当）切り出したものと、360° 全体の粗い版の 2 枚。
// 描く面は画面いっぱいの三角形 1 枚だけ（建物などの立体は持たない）なので、3D の街より桁違いに軽い。
// 使うメモリ：写真 1 枚 約 28MB（切り替えの 2 秒ほどだけ 2 枚）。使い終わった写真はすぐ捨てる。
// 写真の出どころは world/photo/CREDITS.md。下ごしらえは tools/photo-prep.py。
//
// 返すもの：scene / update(t, dt, camera, env) / pois / setWeather / setTod / setTarget / setFade / setQuality
//          / heightAt / light・lightVer（パラスの照らし方）/ env・envVer（パラスへの映り込み）/ preloadFor / restore
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";

const BASE = new URL("./photo/", import.meta.url).href;
const CLOUD_ALT = 1250;   // これより高いと雲の上の写真に切り替わる（切り替えは雲の中＝真っ白な所で）
const DEG = Math.PI / 180;

// 立ち寄り先（写真 1 枚が 1 か所）
const SPOTS = {
  city: {
    day: [["d-wharf", "ガラスの高層ビルの水辺"], ["d-plaza", "摩天楼の交差点"], ["d-roof", "山を望むビルの屋上"]],
    dawn: [["a-hill", "湾を見下ろす丘"], ["a-peak", "街を見下ろす岩山"]],
    sunset: [["s-roof", "夕焼けのビルの屋上"], ["s-shore", "夕焼けの海辺"]],
    night: [["n-bund", "摩天楼の夜景を望む川辺"], ["n-harbor", "港の夜景"]],
  },
  rain: { all: [["r-castle", "雨の古城の屋上"], ["d-plaza", "雨の摩天楼の交差点"]] },
  clouds: {
    day: [["c-day", "雲海の上"]],
    dawn: [["c-dawn", "朝焼けの雲海の上"]],
    sunset: [["c-sunset", "夕焼けの雲海の上"]],
    night: [["c-night", "月夜の雲海の上"]],
  },
};
const RAIN_SHOTS = new Set(SPOTS.rain.all.map(([id]) => id));
// 写真ごとに、どれだけ見上げるか（ラジアン）。地面の高さから撮った写真は、手前の地面より建物や空を多く入れる
const LOOK_UP = { "c-dawn": 0.06, "c-sunset": 0.06, "d-wharf": 0.22, "d-plaza": 0.3, "d-roof": 0.1, "a-hill": 0.02, "a-peak": 0.04, "s-roof": 0.14, "s-shore": 0.1, "n-bund": 0.1, "n-harbor": 0.17, "r-castle": 0.24 };

const VERT = `varying vec2 vNdc;
  void main() { vNdc = position.xy; gl_Position = vec4(position.xy, 1.0, 1.0); }`;

const FRAG = `precision highp float;
  varying vec2 vNdc;
  uniform mat4 uProjInv; uniform mat3 uCamRot;
  uniform sampler2D uSecA, uFullA, uSecB, uFullB;
  uniform vec4 uGeoA, uGeoB;      // x: 0=360°写真 1=平らな写真, y: 中心の u（360°）/ tan(横の画角/2)（平ら）, z: 地平線の高さ（平ら）, w: 縦横比（平ら）
  uniform vec2 uZoom;             // 各写真の寄り（飛んでいるときに前へ進む感じを出す）
  uniform vec2 uSecW;             // 細かい版の写真の濃さ（届いたら 0→1）
  uniform vec3 uTintA, uTintB;    // 時間帯に合わせた色（雨の写真を夜や夕方に使うとき）
  uniform vec2 uTwinkle;          // 夜の明かりのまたたき
  uniform vec2 uLift;             // 見上げる角度（写真ごと＋昇っている高さの分）
  uniform float uMix, uWhite, uSpace, uRain, uTime, uFade, uAspect;
  uniform vec3 uWhiteCol;
  const float SPAN = ${(110 * DEG).toFixed(6)}, TOP = ${(55 * DEG).toFixed(6)}, BOT = ${(-40 * DEG).toFixed(6)};
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }
  vec3 rayDir(float zoom) {
    vec4 v = uProjInv * vec4(vNdc, 1.0, 1.0);
    vec3 c = v.xyz / v.w;
    c.xy /= zoom;
    return normalize(uCamRot * c);
  }
  vec3 shot(sampler2D S, sampler2D F, vec4 g, float secW, float tw, float lift, vec3 d) {
    float psi = atan(d.x, -d.z);
    float el = asin(clamp(d.y, -1.0, 1.0)) + lift;
    if (g.x < 0.5) {
      // 360° 写真：見る方向は細かい版、その外は粗い版
      vec3 low = texture2D(F, vec2(g.y + psi / 6.2831853, clamp(0.5 - el / 3.1415927, 0.001, 0.999))).rgb;
      vec2 uv = vec2(0.5 + psi / SPAN, (TOP - el) / (TOP - BOT));
      float w = secW * smoothstep(0.0, 0.03, uv.x) * smoothstep(1.0, 0.97, uv.x) * smoothstep(0.0, 0.03, uv.y) * smoothstep(1.0, 0.97, uv.y);
      vec3 c = low;
      if (w > 0.0) c = mix(low, texture2D(S, clamp(uv, 0.0, 1.0)).rgb, w);
      if (tw > 0.0) {
        // 夜の街の明かりが、ほんの少しまたたく
        float l = dot(c, vec3(0.3, 0.59, 0.11));
        float h = hash(floor(uv * vec2(1600.0, 1080.0)));
        c *= 1.0 + tw * smoothstep(0.7, 0.95, l) * 0.1 * sin(uTime * (1.5 + h * 4.0) + h * 40.0);
      }
      return c;
    }
    // 平らな写真：カメラで撮ったときと同じ写り方で、見る方向に貼る
    vec3 l = vec3(sin(psi) * cos(el), sin(el), cos(psi) * cos(el));
    float z = max(l.z, 0.05), k = 0.5 / g.y;
    vec2 uv = vec2(0.5 + l.x / z * k, g.z - l.y / z * k * g.w);
    // 地平線より下（雲海）は、ゆっくりうねりながら流れる
    float below = smoothstep(g.z, g.z + 0.12, uv.y);
    if (below > 0.0) {
      vec2 q = uv * vec2(9.0, 22.0);
      uv += below * 0.0035 * vec2(vnoise(q + vec2(uTime * 0.05, 0.0)) - 0.5, (vnoise(q * 1.3 + vec2(0.0, uTime * 0.04)) - 0.5) * 0.4);
    }
    // 写真の外は、縁で折り返して続ける（端の色が縞になって伸びないように）
    uv = clamp(1.0 - abs(1.0 - mod(uv, 2.0)), 0.001, 0.999);
    vec3 c = texture2D(F, uv).rgb;
    if (secW > 0.0) c = mix(c, texture2D(S, uv).rgb, secW);
    return c;
  }
  void main() {
    vec3 col = shot(uSecA, uFullA, uGeoA, uSecW.x, uTwinkle.x, uLift.x, rayDir(uZoom.x)) * uTintA;
    if (uMix > 0.0) col = mix(col, shot(uSecB, uFullB, uGeoB, uSecW.y, uTwinkle.y, uLift.y, rayDir(uZoom.y)) * uTintB, uMix);
    // 高く昇ると、空が濃い藍色から黒へ（宇宙が近い）
    if (uSpace > 0.0) col = mix(col, col * vec3(0.1, 0.14, 0.28), uSpace * smoothstep(-0.03, 0.2, rayDir(1.0).y));
    // 雲の中を抜けるとき：白い霧が流れる
    if (uWhite > 0.0) {
      vec2 p = vNdc * vec2(1.6, 2.2) + vec2(0.0, uTime * 0.9);
      float n = vnoise(p) * 0.6 + vnoise(p * 2.3 + 4.1) * 0.4;
      col = mix(col, uWhiteCol * (0.88 + 0.18 * n), clamp(uWhite * (0.75 + 0.5 * n), 0.0, 1.0));
    }
    // 雨：画面を斜めに走る細い雨すじ（2 層）と、少し冷たく暗い空気
    if (uRain > 0.0) {
      vec2 p = vNdc * vec2(uAspect, 1.0) * 0.5;
      float r = 0.0;
      for (int i = 0; i < 2; i++) {
        float sc = i == 0 ? 70.0 : 120.0;
        vec2 q = vec2(p.x * sc + p.y * sc * 0.12, p.y * sc * 0.11 + uTime * (i == 0 ? 7.0 : 5.0));
        vec2 cell = floor(q), f = fract(q);
        float h = hash(cell);
        r += smoothstep(0.07, 0.0, abs(f.x - h)) * smoothstep(0.0, 0.35, f.y) * smoothstep(1.0, 0.55, f.y) * step(0.8, hash(cell + 7.1)) * (i == 0 ? 0.6 : 0.35);
      }
      float l = dot(col, vec3(0.3, 0.59, 0.11));
      col = mix(col, vec3(l) * vec3(0.86, 0.92, 1.0), uRain * 0.25) * (1.0 - 0.12 * uRain);
      col += r * uRain * (0.06 + 0.22 * l);
    }
    // フィルムの粒子（ごく弱く。写真の色の段差も目立たなくなる）
    col += (hash(gl_FragCoord.xy + fract(uTime * 7.3) * 91.0) - 0.5) * 0.018;
    gl_FragColor = vec4(col, 1.0 - uFade);
  }`;

export function createCity(THREE, opts = {}) {
  // GPU がそのまま読める圧縮（ASTC）が使えるなら、細かい版はそれで持つ（GPU のメモリが約 1/9）
  const SEC = opts.astc ? "sector.astc" : "sector.jpg";
  const scene = new THREE.Scene();
  const U = {
    uProjInv: { value: new THREE.Matrix4() }, uCamRot: { value: new THREE.Matrix3() },
    uSecA: { value: null }, uFullA: { value: null }, uSecB: { value: null }, uFullB: { value: null },
    uGeoA: { value: new THREE.Vector4() }, uGeoB: { value: new THREE.Vector4() },
    uZoom: { value: new THREE.Vector2(1, 1) }, uSecW: { value: new THREE.Vector2() },
    uTintA: { value: new THREE.Vector3(1, 1, 1) }, uTintB: { value: new THREE.Vector3(1, 1, 1) },
    uTwinkle: { value: new THREE.Vector2() },
    uMix: { value: 0 }, uLift: { value: new THREE.Vector2() }, uWhite: { value: 1 }, uSpace: { value: 0 }, uRain: { value: 0 },
    uTime: { value: 0 }, uFade: { value: 0 }, uAspect: { value: 0.5 },
    uWhiteCol: { value: new THREE.Color(0.9, 0.92, 0.95) },
  };
  const blank = new THREE.DataTexture(new Uint8Array([20, 22, 28, 255]), 1, 1);
  blank.needsUpdate = true;
  for (const k of ["uSecA", "uFullA", "uSecB", "uFullB"]) U[k].value = blank;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const mat = new THREE.ShaderMaterial({ uniforms: U, vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false, transparent: true });
  const quad = new THREE.Mesh(geo, mat);
  quad.frustumCulled = false;
  scene.add(quad);

  // ---------- 写真の目録（切り出したときの情報） ----------
  let metas = null;
  const ready = fetch(BASE + "shots.json").then((r) => r.json()).then((m) => { metas = m; }).catch((e) => { console.warn("写真の目録を読めませんでした", e); metas = {}; });

  // ---------- 立ち寄り先 ----------
  // 位置は、移動の道すじを作るためだけのもの（写真には奥行きがないので、どこにいても同じ写真）。
  // 街は高さ 60m、雲の上は 1600m。昇る途中、雲の中（白い所）で写真を切り替える
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const all = { city: {}, rain: {}, clouds: {} };
  for (const area of Object.keys(SPOTS)) {
    const keys = Object.keys(SPOTS[area]);
    keys.forEach((k, i) => {
      const list = SPOTS[area][k];
      all[area][k] = list.map(([shot, name], j) => {
        const a = ((i + j / list.length) / keys.length) * Math.PI * 2 + (area === "rain" ? 0.4 : 0);
        const r = area === "clouds" ? 3000 : 700;
        return { name, shot, area, pos: V(Math.cos(a) * r, area === "clouds" ? 1600 : 60, Math.sin(a) * r), yaw: 0, orbit: area === "clouds" ? 0.12 : 0.3 };
      });
    });
  }
  let tod = "day", weather = "clear";
  const listFor = (area) => (area === "clouds" ? all.clouds[tod] : weather === "rain" ? all.rain.all : all.city[tod]) || [];
  const pois = { get city() { return listFor("city"); }, get clouds() { return listFor("clouds"); }, space: [] };

  // ---------- 写真の読み込みと切り替え ----------
  // 層 A（今の写真）と 層 B（次の写真）。B が届いたら 1.4 秒かけて重ね、終わったら A を捨てる
  const loadTex = async (url, repeat) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url + " " + res.status);
    const blob = await res.blob();
    let img;
    if (typeof createImageBitmap === "function") { try { img = await createImageBitmap(blob); } catch {} }
    if (!img) {
      img = new Image(); img.decoding = "async";
      const u = URL.createObjectURL(blob); img.src = u;
      await img.decode(); URL.revokeObjectURL(u);
    }
    const t = new THREE.Texture(img);
    t.flipY = false; t.generateMipmaps = false;
    t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
    t.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    // GPU へ送ったら、手元の画像は捨てる（同じ大きさのメモリを二重に持たない）
    t.onUpdate = () => { try { img.close?.(); } catch {} t.onUpdate = null; };
    t.needsUpdate = true;
    return t;
  };
  // ASTC 6×6 の圧縮画像（16 バイトの見出し＋圧縮のかたまり）。GPU へ送ったら手元の分は捨てる
  const loadAstc = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(url + " " + res.status);
    const buf = await res.arrayBuffer();
    const h = new Uint8Array(buf, 0, 16);
    if (h[0] !== 0x13 || h[1] !== 0xab || h[2] !== 0xa1 || h[3] !== 0x5c || h[4] !== 6 || h[5] !== 6) throw new Error(url + " ASTC 6x6 ではない");
    const w = h[7] | (h[8] << 8) | (h[9] << 16), hh = h[10] | (h[11] << 8) | (h[12] << 16);
    const t = new THREE.CompressedTexture([{ data: new Uint8Array(buf, 16), width: w, height: hh }], w, hh, THREE.RGBA_ASTC_6x6_Format);
    t.flipY = false; t.generateMipmaps = false;
    t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.onUpdate = () => { t.mipmaps = []; t.onUpdate = null; };
    t.needsUpdate = true;
    return t;
  };
  let A = null, B = null, mix = 0;
  function layer(id) {
    const L = { id, meta: metas?.[id], full: null, sec: null, secW: 0, env: null, dead: false };
    const base = BASE + id + "/";
    loadTex(base + "full.jpg", true).then((t) => { if (L.dead) t.dispose(); else L.full = t; }).catch((e) => console.warn(e));
    (opts.astc ? loadAstc(base + SEC) : loadTex(base + SEC, false)).then((t) => { if (L.dead) t.dispose(); else L.sec = t; }).catch((e) => console.warn(e));
    new RGBELoader().loadAsync(base + "env.hdr").then((t) => {
      if (L.dead) { t.dispose(); return; }
      t.mapping = THREE.EquirectangularReflectionMapping;
      L.env = t;
    }).catch((e) => console.warn(e));
    return L;
  }
  function drop(L) {
    if (!L) return;
    L.dead = true;
    L.full?.dispose(); L.sec?.dispose(); L.env?.dispose();
  }

  // ---------- 行き先 ----------
  let from = null, target = null;
  function setTarget(p) {
    if (!p) return;
    from = target && target !== p ? target : null;
    target = p;
  }
  const flatDist = (p, c) => Math.hypot(p.pos.x - c.x, p.pos.z - c.z);

  // ---------- パラスの照らし方（写真の太陽の向き・空の色から） ----------
  const world = { scene, pois, ready, fixedYaw: true, light: null, lightVer: 0, env: null, envVer: 0 };
  const isRainShot = (L) => weather === "rain" && L && RAIN_SHOTS.has(L.id);
  function lightFrom(L) {
    const m = L.meta;
    if (!m) return null;
    const night = L.id.startsWith("n-") || L.id === "c-night" || (isRainShot(L) && tod === "night");
    let keyI = Math.min(2.2, Math.max(0.7, 0.55 + Math.log10((m.sunPeak || 1) + 1) * 0.45));
    if (night) keyI = Math.min(keyI, 1.0);
    if (isRainShot(L)) keyI *= 0.7;
    const [sunU, sunV] = m.sun;
    // 写真の中の太陽（いちばん明るい所）が、正面から見てどの向きか
    let psi, el;
    if (m.type === "plate") {
      const k = 0.5 / m.tanH;
      psi = Math.atan((sunU - 0.5) / k);
      el = Math.atan((m.horizon - sunV) / (k * m.aspect));
    } else {
      psi = (sunU - m.u0) * Math.PI * 2;
      el = (0.5 - sunV) * Math.PI;
    }
    const key = new THREE.Color(m.sunCol);
    const rim = key.clone().lerp(new THREE.Color(0xffffff), 0.3);
    const sky = new THREE.Color(m.sky), ground = new THREE.Color(m.ground);
    if (isRainShot(L) && tod !== "day") { const k = tod === "night" ? 0.35 : 0.7; sky.multiplyScalar(k); ground.multiplyScalar(k); key.multiplyScalar(k); }
    return { fog: sky.getHex(), key: key.getHex(), keyI, rim: rim.getHex(), sky: sky.getHex(), ground: ground.getHex(), sunPsi: psi, sunEl: Math.max(0.12, el) };
  }
  const tints = { night: [0.32, 0.36, 0.5], dawn: [0.85, 0.72, 0.7], sunset: [0.85, 0.66, 0.58], day: [1, 1, 1] };
  const tintFor = (L) => (isRainShot(L) ? tints[tod] || tints.day : tints.day);
  const geoFor = (L, v) => {
    const m = L?.meta;
    if (!m) return v.set(0, 0.5, 0, 1);
    return m.type === "plate" ? v.set(1, m.tanH, m.horizon, m.aspect) : v.set(0, m.u0, 0, 1);
  };
  let shownLight = "", shownEnv = "";
  function publish(L) {
    if (!L?.meta) return;
    const key = L.id + weather + tod;
    if (shownLight !== key) {
      const l = lightFrom(L);
      if (l) { world.light = l; world.lightVer++; shownLight = key; }
    }
    if (L.env && shownEnv !== L.id) { world.env = L.env; world.envVer++; shownEnv = L.id; }
  }

  // ---------- 毎コマ ----------
  let rainK = 0, whiteK = 1;
  const camPos = new THREE.Vector3();
  function update(t, dt, cam) {
    U.uTime.value = t;
    U.uProjInv.value.copy(cam.projectionMatrixInverse);
    U.uCamRot.value.setFromMatrix4(cam.matrixWorld);
    U.uAspect.value = cam.aspect || 0.5;
    camPos.setFromMatrixPosition(cam.matrixWorld);
    if (!metas) return;
    const alt = camPos.y;
    // どの写真を見せるか：雲より上は雲海、下は街（行き先と出発地の近いほう）
    const cityList = listFor("city");
    const near = [from, target].filter((p) => p && cityList.includes(p));
    const cityPoi = near.length === 2 ? (flatDist(near[0], camPos) <= flatDist(near[1], camPos) ? near[0] : near[1]) : near[0] || cityList[0];
    const cloudList = listFor("clouds");
    const cloudPoi = cloudList.includes(target) ? target : cloudList[0];
    const wantId = (alt > CLOUD_ALT ? cloudPoi : cityPoi)?.shot;
    if (wantId) {
      if (!A) A = layer(wantId);
      else if (A.id !== wantId) {
        if (!B || B.id !== wantId) { drop(B); B = layer(wantId); mix = 0; }
      } else if (B) { mix -= dt / 1.4; if (mix <= 0) { drop(B); B = null; mix = 0; } }
    }
    if (B && B.id === wantId && B.full) {
      mix = Math.min(1, mix + dt / 1.4);
      if (mix > 0.5) publish(B);
      if (mix >= 1) { drop(A); A = B; B = null; mix = 0; }
    } else if (A) publish(A);
    // 細かい版の写真は、届いたらふわっと出す（ぼやけた絵から急に切り替わらないように）
    for (const L of [A, B]) if (L) L.secW = L.sec ? Math.min(1, L.secW + dt / 0.6) : 0;
    // 飛んでいる途中：出発地の写真へ前に進みながら寄っていき、行き先の写真は少し引いた所から寄ってくる
    let zA = 1, zB = 1;
    if (from && target && from !== target) {
      const a = flatDist(from, camPos), b = flatDist(target, camPos);
      const p = a / Math.max(1, a + b), s = p * p * (3 - 2 * p);
      const zoomOf = (L) => (!L ? 1 : L.id === from.shot ? 1 + 0.35 * s : L.id === target.shot ? 0.8 + 0.2 * s : 1);
      zA = zoomOf(A); zB = zoomOf(B);
      if (p > 0.995) from = null;
    }
    U.uZoom.value.set(zA, zB);
    U.uSecA.value = A?.sec || blank; U.uFullA.value = A?.full || blank;
    U.uSecB.value = B?.sec || blank; U.uFullB.value = B?.full || blank;
    geoFor(A, U.uGeoA.value); geoFor(B, U.uGeoB.value);
    U.uSecW.value.set(A?.secW || 0, B?.secW || 0);
    U.uMix.value = A?.full && B ? mix : 0;
    U.uTintA.value.fromArray(tintFor(A)); U.uTintB.value.fromArray(tintFor(B));
    U.uTwinkle.value.set(A?.id?.startsWith("n-") ? 1 : 0, B?.id?.startsWith("n-") ? 1 : 0);
    // 昇っていくと地平線が下がる（街の写真で、雲に入るまで）
    const rise = alt < CLOUD_ALT ? Math.min(0.35, Math.max(0, (alt - 100) / 3200)) : 0;
    U.uLift.value.set((LOOK_UP[A?.id] || 0) + rise, (LOOK_UP[B?.id] || 0) + rise);
    // 雲の中：800〜1550m は白い霧。次の写真がまだ届いていなければ、届くまで霧の中にいる
    const band = THREE.MathUtils.smoothstep(alt, 800, 1150) * (1 - THREE.MathUtils.smoothstep(alt, 1350, 1560));
    const hold = (B && !B.full && alt > 700 && alt < 2400) || !A?.full ? 1 : 0;
    whiteK += (Math.max(band, hold) - whiteK) * Math.min(1, dt * 3);
    U.uWhite.value = whiteK;
    U.uWhiteCol.value.setRGB(...(tod === "night" ? [0.16, 0.18, 0.24] : tod === "day" ? [0.9, 0.92, 0.95] : [0.85, 0.74, 0.72]));
    U.uSpace.value = THREE.MathUtils.smoothstep(alt, 5000, 40000);
    rainK += ((weather === "rain" && alt < CLOUD_ALT ? 1 : 0) - rainK) * Math.min(1, dt * 1.5);
    U.uRain.value = rainK;
  }

  // ---------- 外から呼ぶもの ----------
  Object.assign(world, {
    update,
    setTod(v) { if (v) tod = v; },
    setWeather(w) { weather = w === "rain" ? "rain" : "clear"; },
    setTarget,
    setFade(f) { U.uFade.value = f; },
    setQuality() {},
    heightAt() { return 0; },
    // 行き先の写真を先に取ってきておく（飛び立つ前。届いた写真はブラウザが覚えておくので、切り替えが速い）
    preloadFor(p) {
      if (!p) return Promise.resolve();
      const b = BASE + p.shot + "/";
      return Promise.all(["full.jpg", SEC, "env.hdr"].map((f) => fetch(b + f).then((r) => r.blob()).catch(() => {}))).then(() => {});
    },
    // 描画面が作り直されたとき：写真を読み直す（GPU に送ったあと手元の画像は捨てているため）
    restore() {
      const id = A?.id;
      drop(A); drop(B); A = B = null; mix = 0;
      shownLight = shownEnv = "";
      if (id) A = layer(id);
    },
  });
  return world;
}
