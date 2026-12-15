// パラスの世界：街（第1段階）
// 画像ファイルを使わず、起動時にプログラムで街を組み立てる。単位はメートル。
// x が東、z が南、y が上。街の中心（0, 0）にパラスの家のタワーが立ち、南側（z > 640）は湾。
//
// 返すもの：
//   scene       … 描く対象（three.js の Scene）
//   update(t, dt, camera, env)  … 毎フレームの更新（時間・雨・状態の色）
//   setWeather("clear" | "rain")
//   pois        … パラスが立ち寄る場所 [{ name, pos: Vector3, yaw }]
//   heightAt(x, z) … その地点のいちばん高い建物の高さ（飛ぶ高さを決めるため）

export function createCity(THREE, opts = {}) {
  const scene = new THREE.Scene();
  const R = rng(opts.seed ?? 20261126);

  const PITCH = 80, ROAD = 16;         // 区画の間隔と道路の幅
  const CITY = 1360;                   // 建物を建てる範囲（中心から）
  const SHORE = 640;                   // これより南は湾
  const FAR_SHORE = 2600;              // 湾の向こう岸
  const TOWER = { x: 0, z: 0 };        // パラスの家のタワー
  // 影の地図：建物の高さを 5m 刻みの格子に記録した小さな画像（約 0.5MB）。
  // 地面や壁の各点から太陽の方へたどり、途中に高い建物があれば影にする。夜は使わない
  const SH_CELL = 5, SH_EXT = CITY + 120, SH_N = Math.round((SH_EXT * 2) / SH_CELL), SH_MAX = 420;
  const shData = new Uint8Array(SH_N * SH_N);

  const uniforms = {
    uTime: { value: 0 },
    uNight: { value: 1 },
    uWet: { value: 0 },
    uFogColor: { value: new THREE.Color(0x1a1428) },
    uFogDensity: { value: 1 / 3800 },
    uAccent: { value: new THREE.Color(0x7cc4ff) },
    uFlash: { value: 0 },
    uCam: { value: new THREE.Vector3() },
    // 時間帯（太陽の向き・空の色）と高さ
    uDay: { value: 0 }, uWarm: { value: 0 },
    uSunDir: { value: new THREE.Vector3(0, -1, 0) }, uSunCol: { value: new THREE.Color(0) },
    uHor: { value: new THREE.Color(0x1a1428) }, uZen: { value: new THREE.Color(0x050a18) },
    uAlt: { value: 0 },
    uFade: { value: 0 }, // 宇宙へ昇るとき、平らな地面と雲を透明にしていく（下に丸い地球が見えてくる）
    uCover: { value: 0.33 }, uCoverFar: { value: 0.68 },
    uNoise: { value: makeNoiseTexture(THREE, 256, 9, opts.anisotropy || 1) },
    uHM: { value: null },          // 影の地図（建物を並べたあとで作る）
    uShadowSteps: { value: 11 },   // 影をたどる回数（画質が低いときは減らす）
  };

  // ---------- どの素材にも共通の光の計算 ----------
  // 空の色（skyRad）を 1 か所で決め、空・ガラスや水面の映り込み・遠くのかすみを全部そこから取る。
  // こうすると、時間帯や天気が変わっても、街全体の色がそろって変わる
  const HASH = `
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float hash1(float n) { return fract(sin(n) * 43758.5453); }`;
  const COMMON = `
    uniform float uTime; uniform float uNight; uniform float uWet; uniform vec3 uCam; uniform vec3 uAccent; uniform float uFade;
    uniform float uDay; uniform float uWarm; uniform float uAlt; uniform vec3 uSunDir; uniform vec3 uSunCol; uniform vec3 uHor; uniform vec3 uZen;
    uniform vec3 uFogColor; uniform float uFogDensity; uniform float uFlash;
    uniform sampler2D uHM; uniform float uShadowSteps; uniform sampler2D uNoise;
    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float hash1(float n) { return fract(sin(n) * 43758.5453); }
    // 空の明るさ（向き d に見える空の色。太陽・星は含まない）
    vec3 skyRad(vec3 d) {
      float y = d.y + uAlt * 0.07;
      vec2 hd = normalize(d.xz + 1e-4), sd = normalize(uSunDir.xz + 1e-4);
      float tw = 0.5 + 0.5 * dot(hd, sd);
      // 朝夕は、太陽の側の地平だけが赤く染まり、反対側は青みがかった灰色になる
      vec3 cool = vec3(dot(uHor, vec3(0.3, 0.45, 0.25))) * vec3(0.8, 0.86, 1.08);
      vec3 hor = mix(uHor, mix(cool, uHor, 0.3), uWarm * (1.0 - tw * tw) * 0.85);
      vec3 col = mix(hor, uZen, 1.0 - exp(-max(y, 0.0) * 4.2));
      col = mix(col, hor * 0.55, smoothstep(0.0, -0.3, y) * (1.0 - uAlt)); // 地平線より下（映り込み用）
      col += hor * 0.14 * exp(-abs(y) * 16.0) * uDay;                      // 地平線ぎわの白いかすみ
      col += vec3(1.0, 0.42, 0.18) * uWarm * pow(tw, 5.0) * exp(-max(y, 0.0) * 5.0) * 0.6 * (1.0 - 0.7 * uWet);
      float sdt = max(dot(d, uSunDir), 0.0);
      col += uSunCol * (pow(sdt, 220.0) * 0.6 + pow(sdt, 14.0) * 0.07 + pow(sdt, 3.0) * 0.05 * uDay) * (1.0 - 0.85 * uWet);
      col += vec3(0.22, 0.11, 0.14) * exp(-max(y, 0.0) * 14.0) * (1.0 - 0.4 * uWet) * (1.0 - uDay) * (1.0 - uAlt); // 夜：街明かりで地平がぼんやり
      return col;
    }
    // 面の向きで決まる、まわりからの光（上は空の色、下は地面からの照り返し）
    vec3 skyAmb(vec3 n) {
      vec3 sky = mix(uHor, vec3(dot(uHor, vec3(0.33))), 0.3) * 0.75 + uZen * 0.4;
      vec3 gnd = uHor * 0.2 + uSunCol * max(uSunDir.y, 0.0) * 0.22;
      return mix(gnd, sky, 0.5 + 0.5 * n.y);
    }
    // 影の地図：その地点の建物の高さ（m）。lod を上げると、まわりの平均になる
    float hmAt(vec2 xz, float lod) {
      vec2 uv = (xz + ${SH_EXT}.0) / ${SH_EXT * 2}.0;
      if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
      return textureLod(uHM, uv, lod).r * ${SH_MAX}.0;
    }
    // 太陽の影：p から太陽の方へたどり、途中の建物の高さと比べる。遠くの建物ほど影のふちがやわらかい
    float sunShadow(vec3 p, vec3 n, float start) {
      if (uShadowSteps < 0.5 || uSunDir.y < 0.015 || uDay < 0.01) return 1.0;
      float hl = max(length(uSunDir.xz), 1e-3);
      vec2 dir = uSunDir.xz / hl;
      float slope = uSunDir.y / hl;
      vec3 o = p + n * 1.2;
      float sh = 1.0, t = start;
      float steps = uShadowSteps * (1.0 - 0.55 * smoothstep(400.0, 2000.0, length(p - uCam)));   // 遠くは粗く
      for (int i = 0; i < 16; i++) {
        if (float(i) >= steps || sh < 0.01) break;
        float rh = o.y + t * slope;
        if (rh > ${SH_MAX}.0) break;
        float h = hmAt(o.xz + dir * t, 0.0);
        sh = min(sh, clamp((rh - h) / (1.0 + t * 0.06), 0.0, 1.0));
        t = t * 1.45 + 2.5;
      }
      return sh;
    }
    // 空気遠近：遠いものほど空の色に溶ける。霧は低い所ほど濃く、太陽の方角は明るくかすむ
    vec3 applyFog(vec3 col, vec3 wp) {
      vec3 rd = wp - uCam; float dist = length(rd);
      vec3 v = rd / max(dist, 1e-3);
      const float k = 1.0 / 700.0;
      float a = max(uCam.y, 0.0) * k, b = rd.y * k;
      float hf = abs(b) > 1e-3 ? (exp(-a) - exp(-max(wp.y, 0.0) * k)) / b : exp(-a);
      float f = 1.0 - exp(-pow(dist * uFogDensity, 2.0) * clamp(hf, 0.05, 1.0) * 1.15);
      // かすみの色：太陽の方角ほど明るく、朝夕は太陽の側が赤みを帯びる（空の計算を軽くしたもの）
      float sdt = max(dot(v, uSunDir), 0.0);
      float tw = 0.5 + 0.5 * dot(normalize(v.xz + 1e-4), normalize(uSunDir.xz + 1e-4));
      vec3 inS = uFogColor + (uSunCol * (sdt * sdt * sdt * 0.06 * uDay + pow(sdt, 12.0) * 0.09)
               + vec3(1.0, 0.42, 0.18) * uWarm * tw * tw * tw * tw * tw * 0.45 * (1.0 - 0.7 * uWet)) * (1.0 - uAlt);
      return mix(col, inS + uFlash * 0.25, f);
    }
    // 仕上げ：明るすぎる所をなだらかに抑え（白飛びさせない）、ごく小さなざらつきで色の段差（縞）を消す
    vec3 finish(vec3 c) {
      vec3 x = max(c - 0.7, 0.0);
      c = min(c, 0.7) + x / (1.0 + x * 1.6);
      return c + (hash(gl_FragCoord.xy) - 0.5) / 255.0;
    }`;

  // ---------- 高さの地図（飛ぶ高さを決める） ----------
  const HM_CELL = 20, HM_N = Math.ceil((CITY * 2 + 200) / HM_CELL);
  const hmap = new Float32Array(HM_N * HM_N);
  const hmIndex = (x, z) => {
    const i = Math.floor((x + CITY + 100) / HM_CELL), j = Math.floor((z + CITY + 100) / HM_CELL);
    return i < 0 || j < 0 || i >= HM_N || j >= HM_N ? -1 : j * HM_N + i;
  };
  function markHeight(x0, z0, x1, z1, h) {
    for (let x = x0; x <= x1 + HM_CELL; x += HM_CELL) for (let z = z0; z <= z1 + HM_CELL; z += HM_CELL) {
      const k = hmIndex(Math.min(x, x1), Math.min(z, z1));
      if (k >= 0) hmap[k] = Math.max(hmap[k], h);
    }
  }
  function heightAt(x, z) {
    let m = 0;
    for (const dx of [-HM_CELL, 0, HM_CELL]) for (const dz of [-HM_CELL, 0, HM_CELL]) {
      const k = hmIndex(x + dx, z + dz);
      if (k >= 0) m = Math.max(m, hmap[k]);
    }
    return m;
  }

  // ---------- 建物 ----------
  // 中心ほど高く、外へ行くほど低い。湾に近い南側は少し低め。ところどころに公園（空き地）
  function baseHeight(x, z) {
    const r = Math.hypot(x * 0.9, z + 80);
    const downtown = 230 * Math.exp(-Math.pow(r / 430, 2));
    const midtown = 70 * Math.exp(-Math.pow(r / 900, 2));
    return 14 + downtown + midtown;
  }
  const blds = []; // [x, z, w, d, y0, h, seed, lit, tintR, tintG, tintB]
  // 屋上の設備：空調の室外機・塔屋・給水タンク（形のシルエットに細かさを出す）。並びを変えないよう別の乱数で
  const R2 = rng(77031);
  const gear = []; // [x, y, z, sx, sy, sz, kind(0 = 箱, 1 = 筒)]
  const isCham = (b) => b[5] > 40 && (b[6] * 7.77) % 1 < 0.35;   // 角を切り落としたビル
  function addGear(x, z, w, d, top, b) {
    const inner = isCham(b) ? 0.55 : 0.8;
    if (top > 60 && R2() < 0.75) {   // 塔屋（エレベーターの機械室）
      const pw = w * (0.22 + R2() * 0.18), pd = d * (0.22 + R2() * 0.18);
      gear.push([x + (R2() - 0.5) * w * 0.2, top, z + (R2() - 0.5) * d * 0.2, pw, 3.5 + R2() * 3.5, pd, 0]);
    }
    // 小さな屋根は設備を省く（遠目には見えず、数が多いと重くなる）
    const nUnits = w * d < 400 ? (R2() < 0.3 ? 1 : 0) : Math.floor(1 + R2() * (w * d > 900 ? 3 : 1.6));
    for (let i = 0; i < nUnits; i++) {
      const sx = 2 + R2() * 4, sz = 2 + R2() * 4;
      gear.push([x + (R2() - 0.5) * (w * inner - sx), top, z + (R2() - 0.5) * (d * inner - sz), sx, 1.2 + R2() * 2.2, sz, 0]);
    }
    if (top < 70 && R2() < 0.3) {   // 給水タンク
      const r = 1.6 + R2() * 1.4;
      gear.push([x + (R2() - 0.5) * w * 0.4, top, z + (R2() - 0.5) * d * 0.4, r * 2, 3 + R2() * 3, r * 2, 1]);
    }
  }
  const roofs = []; // 屋上の赤い航空灯 [x, y, z]
  const antennas = [];
  const half = Math.floor(CITY / PITCH);
  for (let bi = -half; bi <= half; bi++) for (let bj = -half; bj <= half; bj++) {
    const cx = bi * PITCH + PITCH / 2, cz = bj * PITCH + PITCH / 2;
    if (cz + PITCH / 2 > SHORE - 20) continue;                  // 湾
    if (Math.hypot(cx - TOWER.x, cz - TOWER.z) < 90) continue;  // タワーの広場
    const r = Math.hypot(cx, cz);
    if (r > CITY) continue;
    if (R() < (r > 700 ? 0.12 : 0.05)) continue;                // 公園
    const hb = baseHeight(cx, cz);
    const lot = PITCH - ROAD;
    const split = hb > 150 ? (R() < 0.7 ? 1 : 2) : (R() < 0.4 ? 2 : 4);
    const lots = split === 1 ? [[0, 0, lot, lot]] : split === 2
      ? (R() < 0.5 ? [[-lot / 4, 0, lot / 2, lot], [lot / 4, 0, lot / 2, lot]] : [[0, -lot / 4, lot, lot / 2], [0, lot / 4, lot, lot / 2]])
      : [[-lot / 4, -lot / 4, lot / 2, lot / 2], [lot / 4, -lot / 4, lot / 2, lot / 2], [-lot / 4, lot / 4, lot / 2, lot / 2], [lot / 4, lot / 4, lot / 2, lot / 2]];
    for (const [ox, oz, lw, ld] of lots) {
      const w = lw * (0.72 + R() * 0.24), d = ld * (0.72 + R() * 0.24);
      const x = cx + ox + (R() - 0.5) * (lw - w), z = cz + oz + (R() - 0.5) * (ld - d);
      const h = Math.max(8, hb * (0.45 + R() * 0.85));
      const tone = 0.10 + R() * 0.08;
      const tint = R() < 0.25 ? [tone * 0.9, tone, tone * 1.25] : R() < 0.5 ? [tone * 1.1, tone, tone * 0.95] : [tone, tone, tone * 1.08];
      const lit = R() < 0.15 ? 0.04 + R() * 0.06 : 0.1 + R() * 0.32; // 明かりの点いている窓の割合（ほとんど消えているビルもある）
      blds.push([x, z, w, d, 0, h, R() * 100, lit, ...tint]);
      markHeight(x - w / 2, z - d / 2, x + w / 2, z + d / 2, h);
      let top = h, tw = w, td = d;
      // 高い建物は段々に細くなる
      if (h > 90 && R() < 0.6) {
        const k = 0.55 + R() * 0.25, h2 = h * (0.12 + R() * 0.25);
        blds.push([x, z, w * k, d * k, h, h2, R() * 100, lit, ...tint]);
        top = h + h2; tw = w * k; td = d * k;
        markHeight(x - w / 2, z - d / 2, x + w / 2, z + d / 2, top);
        if (R() < 0.5) {
          const k2 = k * (0.5 + R() * 0.2), h3 = h * (0.06 + R() * 0.1);
          blds.push([x, z, w * k2, d * k2, top, h3, R() * 100, lit * 0.7, ...tint]);
          top += h3; tw = w * k2; td = d * k2;
        }
      }
      if (top > 95) {
        roofs.push([x + tw * 0.3, top + 1, z + td * 0.3], [x - tw * 0.3, top + 1, z - td * 0.3]);   // 最上段の角に航空灯
        if (R() < 0.45) {
          const ah = 10 + R() * 25;
          antennas.push([x, top, z, ah]);
          roofs.push([x, top + ah, z]);
          markHeight(x - 5, z - 5, x + 5, z + 5, top + ah);
        }
      }
      addGear(x, z, tw, td, top, blds[blds.length - 1]);
    }
  }

  let mountains = null, aMeshRef = null;
  const boxGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const CHAMFER = 0.15;
  // 角を切り落とした八角柱（1×1×1 の箱の中に収まる形）
  function chamferGeo(c) {
    const P = [[0.5, -0.5 + c], [0.5, 0.5 - c], [0.5 - c, 0.5], [-0.5 + c, 0.5], [-0.5, 0.5 - c], [-0.5, -0.5 + c], [-0.5 + c, -0.5], [0.5 - c, -0.5]];
    const pos = [], nor = [];
    const tri = (a, b, c2, nx, ny, nz) => { pos.push(...a, ...b, ...c2); nor.push(nx, ny, nz, nx, ny, nz, nx, ny, nz); };
    for (let i = 0; i < 8; i++) {
      const [x0, z0] = P[i], [x1, z1] = P[(i + 1) % 8];
      let nx = z1 - z0, nz = -(x1 - x0); const l = Math.hypot(nx, nz); nx /= l; nz /= l;
      if (nx * (x0 + x1) + nz * (z0 + z1) < 0) { nx = -nx; nz = -nz; }
      const a = [x0, 0, z0], b = [x1, 0, z1], c1 = [x1, 1, z1], d = [x0, 1, z0];
      tri(a, c1, b, nx, 0, nz); tri(a, d, c1, nx, 0, nz);
      tri([0, 1, 0], [x1, 1, z1], [x0, 1, z0], 0, 1, 0);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
    // 表裏を合わせる（反時計回りを表に）
    const pa = g.attributes.position.array;
    const v = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), nn = new THREE.Vector3();
    for (let i = 0; i < pa.length; i += 9) {
      e1.set(pa[i + 3] - pa[i], pa[i + 4] - pa[i + 1], pa[i + 5] - pa[i + 2]);
      e2.set(pa[i + 6] - pa[i], pa[i + 7] - pa[i + 1], pa[i + 8] - pa[i + 2]);
      nn.crossVectors(e1, e2);
      v.fromArray(g.attributes.normal.array, i);
      if (nn.dot(v) < 0) for (let k = 0; k < 3; k++) { const t = pa[i + 3 + k]; pa[i + 3 + k] = pa[i + 6 + k]; pa[i + 6 + k] = t; }
    }
    return g;
  }
  function bldGeo(list, base) {
    const g = base.clone();
    const n = list.length;
    const aSeed = new Float32Array(n), aLit = new Float32Array(n), aTint = new Float32Array(n * 3);
    list.forEach((b, i) => { aSeed[i] = b[6]; aLit[i] = b[7]; aTint.set([b[8], b[9], b[10]], i * 3); });
    g.setAttribute("aSeed", new THREE.InstancedBufferAttribute(aSeed, 1));
    g.setAttribute("aLit", new THREE.InstancedBufferAttribute(aLit, 1));
    g.setAttribute("aTint", new THREE.InstancedBufferAttribute(aTint, 3));
    return g;
  }
  // 影の地図に、建物の形（真上から見た四角）と高さを書きこむ
  function shMark(x0, z0, x1, z1, h) {
    const v = Math.min(255, Math.ceil((h / SH_MAX) * 255));
    const i0 = Math.max(0, Math.ceil((x0 + SH_EXT) / SH_CELL - 0.5)), i1 = Math.min(SH_N - 1, Math.floor((x1 + SH_EXT) / SH_CELL - 0.5));
    const j0 = Math.max(0, Math.ceil((z0 + SH_EXT) / SH_CELL - 0.5)), j1 = Math.min(SH_N - 1, Math.floor((z1 + SH_EXT) / SH_CELL - 0.5));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const k = j * SH_N + i; if (shData[k] < v) shData[k] = v; }
  }
  for (const b of blds) shMark(b[0] - b[2] / 2, b[1] - b[3] / 2, b[0] + b[2] / 2, b[1] + b[3] / 2, b[4] + b[5]);

  // CH：角を切り落とす幅（0 ならふつうの箱）。同じ描き方で、形だけ違う 2 種類を作る
  const makeBMat = (CH) => new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `
      attribute float aSeed; attribute float aLit; attribute vec3 aTint;
      varying vec3 vW; varying vec3 vN; varying float vSeed; varying float vLit; varying vec3 vTint;
      varying vec3 vL; varying vec3 vS; varying float vY0;
      void main() {
        vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vW = w.xyz; vSeed = aSeed; vLit = aLit; vTint = aTint;
        vL = position;                                    // 建物の中での位置（-0.5〜0.5、高さ 0〜1）
        vS = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz)); // 幅・高さ・奥行き（m）
        vN = normalize(normal / vS);                      // 縦横の比が違っても、斜めの面の向きが正しくなるように
        vY0 = instanceMatrix[3].y;                        // この段の下端の高さ
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      varying vec3 vW; varying vec3 vN; varying float vSeed; varying float vLit; varying vec3 vTint;
      varying vec3 vL; varying vec3 vS; varying float vY0;
      ${COMMON}
      void main() {
        vec3 n = normalize(vN);
        vec3 v = normalize(vW - uCam);
        // 建物ごとの外壁の作り：0 = 窓の並ぶコンクリート、1 = 全面ガラス、2 = 横長の連続窓、3 = 縦の柱が並ぶ
        const float CH = ${CH.toFixed(3)};
        float st = floor(hash1(vSeed * 7.13) * 4.0);
        vec3 alb = vTint * 3.4;
        // まわりの建物にさえぎられる光（谷間の底ほど暗い）と、地面に近いほどの暗さ
        float occBig = clamp((hmAt(vW.xz + n.xz * 30.0, 3.0) - vW.y) / 140.0, 0.0, 1.0);
        float ao = mix(0.5, 1.0, smoothstep(0.0, 28.0, vW.y)) * (1.0 - 0.5 * occBig);
        float ndl = max(dot(n, uSunDir), 0.0);
        vec3 col;
        if (abs(n.y) < 0.5) {
          bool diag = abs(n.x) > 0.2 && abs(n.z) > 0.2;   // 角を切り落とした斜めの面
          bool xf = abs(n.x) > abs(n.z);
          vec3 tan1 = normalize(cross(vec3(0.0, 1.0, 0.0), n));
          float full = xf ? vS.z : vS.x;
          float wdt = full * (1.0 - 2.0 * CH);
          float um = ((xf ? vL.z : vL.x) + 0.5 - CH) * full;   // 壁の角からの距離（m）
          if (diag) { wdt = CH * length(vS.xz); um = clamp((abs(vL.x) - (0.5 - CH)) / CH, 0.0, 1.0) * wdt; }
          float edge = min(um, wdt - um);
          float ly = vW.y - vY0, top = vS.y - ly;
          float face = n.x * 3.0 + n.z * 7.0;
          float bay = 2.6 + hash1(vSeed * 3.3) * 1.3, flo = 3.5 + hash1(vSeed * 5.9) * 0.7;
          float mg = diag ? 0.25 : 1.0;                    // 角に柱を残して窓をきっちり並べる（斜めの面は一面のガラス）
          float nb = diag ? 1.0 : max(1.0, floor((wdt - 2.0 * mg) / bay)); bay = (wdt - 2.0 * mg) / nb;
          bool lobby = vY0 < 0.5 && ly < 5.0;
          float y0 = vY0 < 0.5 ? 5.0 : 0.4;
          vec2 cell = vec2((um - mg) / bay, (ly - y0) / flo);
          vec2 id = floor(cell), f = fract(cell);
          vec2 fw = fwidth(cell);
          vec4 ap = st < 0.5 ? vec4(0.17, 0.24, 0.83, 0.82) : st < 1.5 ? vec4(0.035, 0.1, 0.965, 0.97)
                  : st < 2.5 ? vec4(0.012, 0.4, 0.988, 0.9) : vec4(0.3, 0.12, 0.97, 0.92);
          if (diag) { ap = vec4(0.0, 0.08, 1.0, 0.97); st = 1.0; }
          vec2 wa = smoothstep(ap.xy - fw, ap.xy + fw, f) * (1.0 - smoothstep(ap.zw - fw, ap.zw + fw, f));
          float inGrid = step(0.0, cell.x) * step(cell.x, nb) * step(0.0, cell.y) * step(1.3, top);
          // 高いビルの最上階は機械室（窓がなく、横に細いすき間が並ぶ）
          float mech = step(70.0, vS.y + vY0) * step(1.3, top) * step(top, flo * 1.6);
          float win = wa.x * wa.y * inGrid * (1.0 - mech);
          // 1 階は背の高いガラスの店先（6m ごとに柱）
          float shop = 0.0;
          if (lobby) {
            float pil = fract(um / 6.0);
            shop = smoothstep(0.35, 0.6, ly) * (1.0 - smoothstep(3.9, 4.2, ly)) * step(0.1, pil) * step(1.2, edge);
            win = shop;
          }
          // ガラスの一枚一枚はほんの少し傾いている（映り込みが窓ごとに少しずつ違って見える）
          vec2 pj = vec2(hash(id + vSeed), hash(id.yx + vSeed * 1.7)) - 0.5;
          float aaW = clamp(max(fw.x, fw.y) * (6.0 + 5.0 * uNight) - 0.4, 0.0, 1.0);   // 夜は明かりの粒がザラつくので早めに平均へ
          vec3 gn = normalize(n + (tan1 * pj.x + vec3(0.0, 1.0, 0.0) * pj.y) * 0.04 * (1.0 - aaW));
          vec3 rv = reflect(v, gn);
          float F = 0.04 + 0.96 * pow(1.0 - max(dot(-v, gn), 0.0), 5.0);
          float sh = ndl > 0.0 && uDay > 0.01 ? sunShadow(vW, n, 6.0) : 0.0;
          // 映り込み：上は空、水平より下は向かいのビルや地面（暗い）。谷間では空が見えにくい
          // 夜は空の計算を省いて、地平と天頂の色だけで映り込みを作る（軽くするため）
          vec3 refl = uDay > 0.01 ? skyRad(rv) : mix(uHor, uZen, clamp(rv.y * 2.0, 0.0, 1.0)) + vec3(0.22, 0.11, 0.14) * exp(-max(rv.y, 0.0) * 14.0);
          refl = mix(refl, (uHor * 0.22 + uZen * 0.2) * (0.5 + 0.5 * uDay), smoothstep(-0.02, -0.2, rv.y));
          refl *= 1.0 - 0.55 * occBig * (1.0 - smoothstep(0.0, 0.4, rv.y));
          float coat = st > 0.5 && st < 1.5 ? 0.35 : 0.1;                 // 全面ガラスは反射の強いガラス
          vec3 inside = vec3(0.025, 0.03, 0.036) + alb * 0.05;
          vec3 tint = st > 0.5 && st < 1.5 ? mix(vec3(0.75, 0.9, 1.0), vec3(0.8, 1.0, 0.92), step(0.5, hash1(vSeed))) : vec3(1.0);
          vec3 glassD = mix(inside, refl * tint, clamp(F + coat, 0.0, 1.0));
          glassD += uSunCol * pow(max(dot(rv, uSunDir), 0.0), 500.0) * 7.0 * sh;   // 太陽のきらめき
          // 壁：階ごとの色むら、上から流れた雨だれの汚れ、足もとの汚れ
          float streak = texture2D(uNoise, vec2(um / 29.0 + vSeed, vW.y / 420.0)).r;
          vec3 wa2 = alb * (0.92 + 0.16 * hash(vec2(floor(ly / flo), vSeed))) * (0.8 + 0.34 * streak) * mix(0.78, 1.0, smoothstep(0.0, 7.0, vW.y));
          if (st > 2.5) wa2 *= 1.0 - 0.3 * (1.0 - smoothstep(0.0, 0.08, abs(f.x - 0.15))) * inGrid; // 縦の柱の陰
          if (mech > 0.5) wa2 *= 0.75 + 0.25 * step(0.5, fract(ly * 3.0));                     // 機械室のガラリ
          wa2 *= 1.0 - 0.14 * (1.0 - smoothstep(0.0, 0.05, f.y)) * inGrid;                      // 床の継ぎ目
          vec3 wallD = wa2 * (skyAmb(n) * ao + uSunCol * ndl * sh * 1.6);
          wallD += uSunCol * sh * ndl * (1.0 - smoothstep(0.0, 0.5, edge)) * 0.18;               // 角のふちが光る
          wallD += uSunCol * (1.0 - smoothstep(0.0, 1.2, top)) * max(uSunDir.y, 0.0) * 0.12 * sh; // 屋上のへり
          // 夜：壁は暗く、足もとだけ街灯に照らされる。窓は部屋ごとに明かり
          vec3 wallN = vTint * (0.62 + 0.10 * n.x - 0.05 * n.z) * (0.7 + 0.3 * ao);
          wallN += vec3(1.0, 0.62, 0.3) * exp(-vW.y / 9.0) * 0.16;
          float r = hash(id + vec2(vSeed * 13.1, face));
          float on = step(1.0 - vLit, r);
          float slot = floor(uTime / 240.0 + vSeed);   // ビルごとに数分おき（窓ごとにバラバラだと街全体がチカチカする）
          on = mix(on, 1.0 - on, step(0.992, hash(id * 0.71 + slot)));
          vec3 warm = mix(vec3(1.0, 0.74, 0.44), vec3(0.72, 0.86, 1.0), step(0.72, hash(id * 1.37 + vSeed)));
          float lvl = (0.3 + 0.45 * hash(id * 2.1 + face)) * (hash(id * 3.7 + vSeed) < 0.25 ? 0.35 : 1.0);
          float room = 0.62 + 0.55 * smoothstep(0.15, 0.95, f.y);                               // 天井の照明で上ほど明るい
          room *= hash(id * 1.9 + vSeed) > 0.7 ? 0.7 + 0.3 * step(0.45, fract(f.y * 10.0)) : 1.0; // ブラインド
          vec3 lit = warm * lvl * on * room;
          if (lobby) lit = vec3(1.0, 0.76, 0.48) * 0.55 * step(0.3, hash(vec2(floor(um / 6.0), vSeed)));
          vec3 glassN = inside * 0.4 + refl * F * 0.6;
          vec3 wall = mix(wallN, wallD, uDay);
          vec3 glass = mix(glassN, glassD, uDay) + lit * uNight;
          vec3 near = mix(wall, glass, win);
          // 遠くでは窓の模様がちらつくので、壁とガラスの平均の色に置きかえる
          float frac = lobby ? 0.4 : (ap.z - ap.x) * (ap.w - ap.y) * inGrid * (1.0 - mech);
          vec3 reflAvg = refl;   // 遠くでは窓ごとの傾きが消えているので、そのまま平均の映り込みに使える
          vec3 glassAvg = mix(inside * 0.4 + reflAvg * 0.2, mix(inside, reflAvg * tint, clamp(F + coat, 0.0, 1.0)), uDay);
          vec3 far = mix(wall, glassAvg, frac) + warm * vLit * uNight * 0.3 * frac;
          col = mix(near, far, aaW);
          col *= 1.0 - 0.18 * uWet * (1.0 - win);
        } else if (n.y > 0.5) {
          // 屋上：砂利のまだら、ふちの立ち上がり（パラペット）、空調などの機械
          vec2 lq = vL.xz * vS.xz;
          float ed = min(vS.x * 0.5 - abs(lq.x), vS.z * 0.5 - abs(lq.y));
          if (CH > 0.0) ed = min(ed, (1.0 - CH - abs(vL.x) - abs(vL.z)) * min(vS.x, vS.z) * 0.7071);
          float g = texture2D(uNoise, vW.xz / 31.0).r * 0.6 + texture2D(uNoise, vW.xz / 6.0).r * 0.4;
          vec3 ra = vTint * 2.7 * (0.75 + 0.45 * g);
          vec2 ec = floor((vW.xz + vSeed * 3.0) / 7.0);
          vec2 ef = fract((vW.xz + vSeed * 3.0) / 7.0);
          float eq = step(0.8, hash(ec + vSeed)) * step(5.0, ed) * step(0.15, min(ef.x, ef.y)) * step(max(ef.x, ef.y), 0.85);
          ra = mix(ra, vec3(0.42, 0.43, 0.45) * (0.8 + 0.2 * hash(ec)), eq * 0.8);
          float par = 1.0 - smoothstep(0.5, 0.9, ed);
          ra = mix(ra, alb * 1.05, par);
          float sh = sunShadow(vW, n, 2.0);
          float inner = 1.0 - 0.35 * (1.0 - smoothstep(0.9, 3.0, ed)) * (1.0 - par);         // パラペットの内側の陰
          vec3 dayR = ra * (skyAmb(n) * ao * inner + uSunCol * max(uSunDir.y, 0.0) * sh * 1.5);
          vec3 nightR = vTint * (0.5 + 0.2 * g) * (0.75 + 0.25 * par);
          col = mix(nightR, dayR, uDay);
          col *= 1.0 - 0.25 * uWet;
        } else {
          col = vTint * 0.3;
        }
        gl_FragColor = vec4(finish(applyFog(col, vW)), 1.0);
      }`,
  });
  const m4 = new THREE.Matrix4(), q0 = new THREE.Quaternion();
  const bldMesh = (list, geo, ch) => {
    const mesh = new THREE.InstancedMesh(bldGeo(list, geo), makeBMat(ch), list.length);
    list.forEach((b, i) => {
      m4.compose(new THREE.Vector3(b[0], b[4], b[1]), q0, new THREE.Vector3(b[2], b[5], b[3]));
      mesh.setMatrixAt(i, m4);
    });
    mesh.frustumCulled = false;
    scene.add(mesh);
    return mesh;
  };
  const bMesh = bldMesh(blds.filter((b) => !isCham(b)), boxGeo, 0);
  const bMesh2 = bldMesh(blds.filter(isCham), chamferGeo(CHAMFER), CHAMFER);

  // 屋上の設備（箱と筒）。金属の灰色で、日差しと影を受ける
  const gearMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `uniform vec3 uCam; varying vec3 vW; varying vec3 vN; varying float vY;
      void main() { vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0); vW = w.xyz; vY = position.y;
        vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w;
        // 遠くの小物は 1 画素にも満たないので描かない（大きさに応じて 600〜2400m で打ち切り）
        vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        float sz = length((instanceMatrix * vec4(1.0, 1.0, 1.0, 0.0)).xyz);
        if (distance(c, uCam) > clamp(sz * 220.0, 600.0, 2400.0)) gl_Position = vec4(0.0, 0.0, -2.0, 1.0); }`,
    fragmentShader: `varying vec3 vW; varying vec3 vN; varying float vY;
      ${COMMON}
      void main() {
        vec3 n = normalize(vN);
        float ndl = max(dot(n, uSunDir), 0.0);
        // 屋上の小物なので、影は太陽の方向を 2 点だけ見る軽い近似で（数が多いので本格的な影探索はしない）
        vec2 dh = normalize(uSunDir.xz + 1e-4);
        float sl = uSunDir.y / max(length(uSunDir.xz), 1e-3);   // 太陽へ 1m 進むと何 m 上がるか
        float sh = 1.0 - max(smoothstep(0.0, 3.0, hmAt(vW.xz + dh * 10.0, 0.0) - (vW.y + 10.0 * sl)),
                             smoothstep(0.0, 6.0, hmAt(vW.xz + dh * 40.0, 1.0) - (vW.y + 40.0 * sl)));
        float var = hash(floor(vW.xz * 0.5));
        vec3 alb = mix(vec3(0.42, 0.43, 0.45), vec3(0.55, 0.53, 0.5), var) * (0.9 + 0.2 * texture2D(uNoise, vW.xz / 3.0 + vW.y / 5.0).r);
        float ao = mix(0.55, 1.0, smoothstep(0.0, 0.7, vY));        // 屋上の床に近いほど暗い
        vec3 dayC = alb * (skyAmb(n) * ao + uSunCol * ndl * sh * 1.5);
        dayC += uSunCol * pow(max(dot(reflect(normalize(vW - uCam), n), uSunDir), 0.0), 40.0) * 0.4 * sh;
        vec3 nightC = vec3(0.05, 0.052, 0.06) * (0.6 + 0.4 * ao);
        gl_FragColor = vec4(finish(applyFog(mix(nightC, dayC, uDay), vW)), 1.0);
      }`,
  });
  const gearMeshes = [];
  for (const [kind, geo] of [[0, boxGeo], [1, new THREE.CylinderGeometry(0.5, 0.5, 1, 12, 1).translate(0, 0.5, 0)]]) {
    const list = gear.filter((g) => g[6] === kind);
    if (!list.length) continue;
    const gm = new THREE.InstancedMesh(geo, gearMat, list.length);
    list.forEach((g, i) => { m4.compose(new THREE.Vector3(g[0], g[1], g[2]), q0, new THREE.Vector3(g[3], g[4], g[5])); gm.setMatrixAt(i, m4); });
    gm.frustumCulled = false;
    scene.add(gm);
    gearMeshes.push(gm);
  }

  // ---------- パラスの家のタワー ----------
  // 断面の形を回して作る、なめらかな一本の塔。根もとは広がり、中ほどに展望デッキ、上は細く尖る
  const tower = new THREE.Group();
  const towerMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `varying vec3 vW; varying vec3 vN;
      void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `varying vec3 vW; varying vec3 vN;
      ${COMMON}
      void main() {
        vec3 n = normalize(vN);
        vec3 v = normalize(vW - uCam);
        float ang = atan(vW.z, vW.x);
        // 外装のパネル：縦の継ぎ目（48 枚）と 4m ごとの横の継ぎ目
        float pu = ang / 6.2831853 * 48.0, pv = vW.y / 4.0;
        vec2 fw = vec2(fwidth(pu), fwidth(pv)) + 1e-4;
        float seam = max(1.0 - smoothstep(0.0, fw.x * 1.5, abs(fract(pu) - 0.5) - 0.47), 1.0 - smoothstep(0.0, fw.y * 1.5, abs(fract(pv) - 0.5) - 0.47));
        seam *= 1.0 - smoothstep(0.2, 0.6, max(fw.x, fw.y));
        float pid = hash(vec2(floor(pu), floor(pv)));
        // 金属：空を映す。パネルごとにほんの少し向きがずれ、映り込みがまだらになる
        vec3 gn = normalize(n + vec3(pid - 0.5, 0.0, hash(vec2(floor(pv), floor(pu))) - 0.5) * 0.05);
        vec3 rv = reflect(v, gn);
        float F = 0.55 + 0.45 * pow(1.0 - max(dot(-v, gn), 0.0), 5.0);
        float ndl = max(dot(n, uSunDir), 0.0);
        float sh = ndl > 0.0 && uDay > 0.01 ? sunShadow(vW, n, 6.0) : 0.0;
        vec3 metal = vec3(0.55, 0.6, 0.68) * (0.92 + 0.12 * pid);
        vec3 refl = mix(skyRad(rv), skyAmb(rv), 0.45) * mix(1.0, 0.45, smoothstep(0.05, -0.2, rv.y));
        vec3 dayC = metal * (refl * F * 0.9 + skyAmb(n) * 0.18 + uSunCol * ndl * sh * 0.35);
        dayC += uSunCol * pow(max(dot(rv, uSunDir), 0.0), 90.0) * 2.2 * sh;          // 太陽のハイライト
        vec3 nightC = vec3(0.09, 0.1, 0.13) * (0.7 + 0.3 * n.y) + skyRad(rv) * 0.25;
        nightC += vec3(1.0, 0.62, 0.3) * exp(-vW.y / 14.0) * 0.25;                    // 足もとの照明
        nightC += uAccent * exp(-vW.y / 140.0) * 0.1;                                  // 下から照らす投光
        // 夜：パネルの継ぎ目に小さな明かりが点々と並ぶ（塔の形が夜空に浮かぶ）
        float dotsL = (1.0 - smoothstep(0.0, 0.12, length(vec2(fract(pu) - 0.5, (fract(pv * 0.5) - 0.5) * 2.0)))) * step(0.6, hash(vec2(floor(pu), floor(pv * 0.5))));
        nightC += vec3(0.9, 0.95, 1.0) * dotsL * 0.5 * (1.0 - smoothstep(0.15, 0.5, max(fw.x, fw.y)));
        vec3 col = mix(nightC, dayC, uDay) * (1.0 - 0.3 * seam);
        // 縦に走る光の筋（パラスの色）。上へ向かって流れる
        float stripe = smoothstep(0.93, 1.0, abs(sin(ang * 4.0)));
        float flow = 0.5 + 0.5 * sin(vW.y * 0.06 - uTime * 1.6);
        col += uAccent * stripe * (0.22 + 0.6 * flow) * (0.35 + 0.65 * uNight) * step(vW.y, 330.0);
        // 展望デッキの窓（夜は中の明かり）
        float deckWin = smoothstep(255.0, 256.0, vW.y) * (1.0 - smoothstep(263.5, 264.5, vW.y)) * step(0.12, fract(pu * 0.5));
        col = mix(col, mix(vec3(0.85, 0.9, 1.0) * 0.55, refl * 0.8, uDay), deckWin * 0.85);
        // 1 階のロビー
        col += vec3(1.0, 0.78, 0.5) * (1.0 - smoothstep(6.0, 7.0, vW.y)) * smoothstep(0.5, 1.0, vW.y) * 0.5 * uNight * step(0.15, fract(pu));
        gl_FragColor = vec4(finish(applyFog(col, vW)), 1.0);
      }`,
  });
  const prof = [[23, 0], [22.4, 2], [20.5, 6], [17.5, 14], [15.2, 34], [14, 110], [12.9, 232], [13.4, 242], [17, 247], [23.5, 252], [26.2, 256], [26.4, 264], [24.5, 268], [18, 272], [11.5, 277],
    [9.6, 292], [7.2, 318], [4.6, 344], [2.2, 356], [0.6, 360]];
  const towerGeo = new THREE.LatheGeometry(prof.map(([r, y]) => new THREE.Vector2(r, y)), 64);
  tower.add(new THREE.Mesh(towerGeo, towerMat));
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 1.4, 46, 12, 1), towerMat);
  mast.position.y = 380; tower.add(mast);
  // 展望リングの光の帯（パラスの色）
  const ringMat = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: `varying vec2 vUv; varying float vDist;
      void main() { vUv = uv; vec4 mv = modelViewMatrix * vec4(position, 1.0); vDist = length(mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uTime; uniform vec3 uAccent; uniform float uNight; varying vec2 vUv; varying float vDist;
      void main() {
        float band = smoothstep(0.0, 0.35, vUv.y) * (1.0 - smoothstep(0.65, 1.0, vUv.y));
        float dash = 0.65 + 0.35 * sin(vUv.x * 160.0 - uTime * 3.0);
        gl_FragColor = vec4(uAccent * band * dash * (0.6 + 0.7 * uNight), 1.0);
      }`,
  });
  const ring = new THREE.Mesh(new THREE.CylinderGeometry(26.9, 26.9, 3, 96, 1, true), ringMat);
  ring.position.y = 260; tower.add(ring);
  tower.position.set(TOWER.x, 0, TOWER.z);
  scene.add(tower);
  markHeight(-30, -30, 30, 30, 403);
  roofs.push([0, 403, 0], [0, 272, 0]);
  // 塔の形も影の地図へ（段ごとの太さで）
  for (const [rr, hh] of [[21, 14], [15, 232], [26, 268], [10, 300], [5, 344]]) shMark(-rr * 0.88, -rr * 0.88, rr * 0.88, rr * 0.88, hh);

  // アンテナ（細い棒）
  if (antennas.length) {
    const aGeo = new THREE.CylinderGeometry(0.35, 0.6, 1, 5, 1).translate(0, 0.5, 0);
    const aMesh = new THREE.InstancedMesh(aGeo, towerMat, antennas.length);
    antennas.forEach(([x, y, z, h], i) => { m4.compose(new THREE.Vector3(x, y, z), q0, new THREE.Vector3(1, h, 1)); aMesh.setMatrixAt(i, m4); });
    aMesh.frustumCulled = false;
    scene.add(aMesh);
    aMeshRef = aMesh;
  }

  // ---------- 地面（道路・歩道・公園・郊外・湾） ----------
  // 湾の水面も地面と同じ板の中で描く（板を重ねると、遠くで前後が乱れてチラつくため）
  const WATER = `
    vec3 waterCol(vec3 p, vec3 v, float sh) {
      // 波：大きなうねりと細かいさざ波を重ね、面の向きを揺らす
      vec2 q = p.xz;
      float t = uTime;
      // 風下へ長くのびた波（横長に引き伸ばした模様を 2 段重ねる）
      vec2 w1 = vec2(texture2D(uNoise, q / vec2(420.0, 160.0) + vec2(t * 0.004, t * 0.002)).r, texture2D(uNoise, q / vec2(420.0, 160.0) + vec2(0.37, 0.11) - vec2(t * 0.003, 0.0)).r);
      vec2 w2 = vec2(texture2D(uNoise, q / vec2(48.0, 17.0) + vec2(-t * 0.012, t * 0.02)).r, texture2D(uNoise, q / vec2(48.0, 17.0) + vec2(0.71, 0.29) + vec2(t * 0.01, t * 0.015)).r);
      vec2 w3 = vec2(sin(q.x * 0.21 + q.y * 0.57 + t * 1.6), cos(q.y * 0.47 - q.x * 0.13 + t * 1.3));
      float dist = length(p - uCam);
      float calm = 1.0 - smoothstep(500.0, 3500.0, dist) * 0.7;                // 遠くは細かい波が見えない
      vec2 slope = (w1 - 0.5) * 0.18 + (w2 - 0.5) * 0.3 * calm + w3 * 0.03 * calm;
      vec3 wn = normalize(vec3(slope.x, 1.0, slope.y));
      vec3 r = reflect(v, wn);
      r.y = abs(r.y);
      float F = 0.02 + 0.98 * pow(1.0 - max(dot(-v, wn), 0.0), 5.0);
      vec3 deep = vec3(0.025, 0.065, 0.075) * (skyAmb(vec3(0.0, 1.0, 0.0)) * 1.6 + uSunCol * max(uSunDir.y, 0.0) * 0.5);
      vec3 refl = skyRad(r);
      vec3 dayW = mix(deep, refl, clamp(F * 0.9, 0.0, 1.0));
      dayW += uSunCol * pow(max(dot(r, uSunDir), 0.0), 600.0) * 9.0 * sh * (1.0 - 0.8 * uWet);   // 日差しのきらめき
      vec3 nightW = vec3(0.012, 0.018, 0.03) + refl * F * 0.5;
      vec3 col = mix(nightW, dayW, uDay);
      // 夜：岸の明かりが、岸から離れるほど弱まる縦の帯になって揺れる
      float wave = slope.x * 3.0 + slope.y * 2.0;
      float fromShore = p.z - ${SHORE}.0;
      float band = pow(hash(vec2(floor(p.x / 7.0), 0.0)), 6.0);
      float shimmer = 0.5 + 0.5 * sin(p.z * 0.9 + wave * 3.0 + t * 2.0);
      col += vec3(1.0, 0.72, 0.45) * band * shimmer * exp(-fromShore / 380.0) * 0.55 * uNight;
      float fromFar = ${FAR_SHORE}.0 - p.z;
      col += vec3(0.9, 0.75, 0.6) * band * shimmer * exp(-fromFar / 200.0) * 0.25 * uNight;
      float bx = abs(p.x - 300.0);
      col += vec3(1.0, 0.85, 0.6) * (1.0 - smoothstep(0.0, 14.0, bx + wave * 3.0)) * 0.18 * uNight;       // 橋の明かり
      col += uAccent * (1.0 - smoothstep(0.0, 30.0, abs(p.x) + wave * 6.0)) * exp(-fromShore / 900.0) * 0.12 * uNight; // タワー
      // 岸ぎわの白い波
      col += vec3(0.5, 0.55, 0.6) * (1.0 - smoothstep(0.0, 3.0, fromShore)) * (0.5 + 0.5 * w2.x) * (0.25 + 0.5 * uDay);
      return col;
    }`;

  const groundMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `varying vec3 vW;
      void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `varying vec3 vW;
      ${COMMON}
      ${WATER}
      void main() {
        vec2 p = vW.xz;
        float r = length(p);
        vec3 v = normalize(vW - uCam);
        vec2 fp = fwidth(p); float px = max(fp.x, fp.y);   // 1 画素が何 m か（遠いほど大きい）
        float inCity = 1.0 - smoothstep(${CITY + 60}.0, ${CITY + 160}.0, r);
        float n1 = texture2D(uNoise, p / 37.0).r, n2 = texture2D(uNoise, p / 5.3).r, n3 = texture2D(uNoise, p / 330.0).r;
        float sh = 1.0;
        if (uDay > 0.01 && r < ${SH_EXT}.0) sh = sunShadow(vec3(p.x, 0.0, p.y), vec3(0.0, 1.0, 0.0), 2.0);
        if (vW.z > ${SHORE}.0 && vW.z < ${FAR_SHORE}.0 && abs(vW.x) < 7000.0) {
          gl_FragColor = vec4(finish(applyFog(waterCol(vW, v, sh), vW)), 1.0 - uFade);
          return;
        }
        // ---- 街の中：道路・横断歩道・歩道・公園 ----
        vec2 g = mod(p, ${PITCH}.0); vec2 gd = min(g, ${PITCH}.0 - g);   // 道路の中心線からの距離
        const float HR = ${ROAD / 2}.0;
        float roadX = step(gd.x, HR), roadZ = step(gd.y, HR);
        float road = max(roadX, roadZ), inter = roadX * roadZ;
        float fine = 1.0 - smoothstep(0.25, 0.9, px);                  // 白線などの細かい模様は、画素より細くなったら消す
        float lineM = 0.0;
        // 中央の破線・車線の端の線
        lineM += roadX * (1.0 - roadZ) * (1.0 - smoothstep(0.12, 0.12 + px, gd.x)) * step(0.45, fract(p.y / 9.0));
        lineM += roadZ * (1.0 - roadX) * (1.0 - smoothstep(0.12, 0.12 + px, gd.y)) * step(0.45, fract(p.x / 9.0));
        lineM += roadX * (1.0 - roadZ) * (1.0 - smoothstep(0.08, 0.08 + px, abs(gd.x - HR + 0.7)));
        lineM += roadZ * (1.0 - roadX) * (1.0 - smoothstep(0.08, 0.08 + px, abs(gd.y - HR + 0.7)));
        // 交差点の手前の横断歩道
        float cwX = roadX * step(HR + 0.6, gd.y) * step(gd.y, HR + 4.6) * step(gd.x, HR - 1.0) * step(0.5, fract(gd.x / 1.1));
        float cwZ = roadZ * step(HR + 0.6, gd.x) * step(gd.x, HR + 4.6) * step(gd.y, HR - 1.0) * step(0.5, fract(gd.y / 1.1));
        lineM = clamp(lineM + cwX + cwZ, 0.0, 1.0) * fine * (1.0 - inter * (1.0 - cwX - cwZ));
        float walkW = step(min(gd.x, gd.y), HR + 5.0) * (1.0 - road);  // 歩道（車道の外 5m）
        float curb = (1.0 - smoothstep(0.15, 0.15 + px, abs(min(gd.x, gd.y) - HR))) * fine;
        float joint = max(1.0 - smoothstep(0.03, 0.03 + px, abs(fract(p.x / 1.6) - 0.5) - 0.46), 1.0 - smoothstep(0.03, 0.03 + px, abs(fract(p.y / 1.6) - 0.5) - 0.46)) * fine;
        // 区画に建物がひとつもなければ公園
        vec2 blockC = (floor(p / ${PITCH}.0) + 0.5) * ${PITCH}.0;
        float park = step(hmAt(blockC, 3.6), 0.5) * (1.0 - road) * (1.0 - walkW) * inCity * step(110.0, length(blockC));
        float plaza = 1.0 - smoothstep(86.0, 90.0, r);                 // タワーのふもとの広場
        vec3 asphalt = vec3(0.12, 0.125, 0.135) * (0.8 + 0.25 * n2 + 0.15 * n1);
        vec3 paving = vec3(0.34, 0.33, 0.315) * (0.88 + 0.16 * n2) * (1.0 - 0.25 * joint);
        vec3 lot = vec3(0.26, 0.255, 0.25) * (0.85 + 0.2 * n1);
        vec3 cityD = mix(mix(lot, paving, walkW), asphalt, road);
        cityD = mix(cityD, vec3(0.62, 0.6, 0.55), lineM * 0.85);
        cityD *= 1.0 - 0.45 * curb;
        // 公園：芝生と木立（木の影は太陽と反対側に落ちる）
        if (park > 0.0) {
          float canopy = smoothstep(0.5, 0.56, texture2D(uNoise, p / 15.0).r);
          float canS = smoothstep(0.5, 0.56, texture2D(uNoise, (p - normalize(uSunDir.xz + 1e-4) * 5.0) / 15.0).r);
          vec3 grass = vec3(0.15, 0.22, 0.09) * (0.8 + 0.4 * n2) * (1.0 - 0.45 * canS * (1.0 - canopy));
          vec3 trees = vec3(0.07, 0.12, 0.05) * (0.7 + 0.6 * texture2D(uNoise, p / 3.0).r);
          cityD = mix(cityD, mix(grass, trees, canopy), park);
        }
        // 広場：同心円の石畳
        float ringL = 1.0 - smoothstep(0.05, 0.05 + px, abs(fract(r / 6.0) - 0.5) - 0.44);
        cityD = mix(cityD, vec3(0.4, 0.39, 0.37) * (0.9 + 0.12 * n2) * (1.0 - 0.3 * ringL * fine), plaza);
        // ---- 街の外：畑・林・郊外の家並み ----
        float fpatch = hash(floor(p / 140.0 + n3 * 0.6));
        float detail = 1.0 - smoothstep(8.0, 40.0, px);                // 遠くの畑の模様は平均の色に
        vec3 fields = mix(vec3(0.17, 0.21, 0.12), vec3(0.26, 0.24, 0.16), fpatch);
        fields = mix(vec3(0.19, 0.215, 0.135), fields * (0.85 + 0.3 * hash(floor(p / 23.0))), detail);
        fields = mix(fields, vec3(0.08, 0.12, 0.06), smoothstep(0.58, 0.66, n3) * 0.85);   // 林
        vec2 cell = floor(p / 18.0); float h = hash(cell); vec2 f = fract(p / 18.0) - 0.5;
        float suburb = smoothstep(${CITY}.0, ${CITY + 400}.0, r) * (1.0 - smoothstep(9000.0, 16000.0, r) * 0.7);
        float house = step(0.55, h) * (1.0 - smoothstep(0.24, 0.27, max(abs(f.x), abs(f.y)))) * detail;
        fields = mix(fields, mix(vec3(0.36, 0.22, 0.18), vec3(0.4, 0.4, 0.42), step(0.8, h)), house * suburb * 0.9);
        float hw = min(abs(mod(p.x + 400.0, 1200.0) - 600.0), abs(mod(p.y + 400.0, 1500.0) - 750.0));
        fields = mix(fields, vec3(0.2, 0.2, 0.21), (1.0 - smoothstep(5.0, 7.0, hw)) * suburb);
        vec3 alb = mix(fields, cityD, inCity);
        // まわりの建物に囲まれた所ほど暗い（壁ぎわ・谷間）
        float hN = hmAt(p, 1.0), hF = hmAt(p, 3.5);
        float ao = (1.0 - 0.4 * clamp(hN / 25.0, 0.0, 1.0)) * (1.0 - 0.45 * clamp(hF / 160.0, 0.0, 1.0));
        vec3 dayCol = alb * (skyAmb(vec3(0.0, 1.0, 0.0)) * ao * 1.1 + uSunCol * max(uSunDir.y, 0.0) * sh * 1.6);
        // 雨：濡れた路面は空を映して暗く光る
        vec3 rr = reflect(v, vec3(0.0, 1.0, 0.0));
        float Fw = 0.02 + 0.98 * pow(1.0 - max(-v.y, 0.0), 5.0);
        if (uWet > 0.01) dayCol = mix(dayCol * (1.0 - 0.35 * uWet), skyRad(rr) * 0.8, Fw * uWet * 0.7 * (1.0 - park));
        // ---- 夜 ----
        vec3 col = vec3(0.045, 0.05, 0.06);
        col = mix(col, mix(vec3(0.075, 0.075, 0.08) * (0.9 + 0.2 * n2), vec3(0.032, 0.035, 0.042), road), inCity);
        col = mix(col, vec3(0.02, 0.03, 0.02), park);
        col *= 0.7 + 0.3 * ao;
        vec3 base0 = col;
        // 街灯：道路の両側に 25m おき。光だまりを描く
        vec2 lp = vec2(mod(p.x, 25.0) - 12.5, mod(p.y, 25.0) - 12.5);
        float sx = abs(gd.x - HR), sz = abs(gd.y - HR);
        float lamp = exp(-(sx * sx + lp.y * lp.y) / 60.0) + exp(-(sz * sz + lp.x * lp.x) / 60.0);
        vec3 lampCol = vec3(1.0, 0.62, 0.3);
        col += lampCol * lamp * 0.32 * inCity * (1.0 - park * 0.7);
        col += lampCol * lamp * lineM * 0.25 * inCity;                  // 白線が光だまりの中でだけ浮かぶ
        col += lampCol * exp(-(sx * sx) / 20.0) * 0.14 * uWet * inCity; // 濡れた路面に街灯が縦に長く映る
        col += vec3(0.5, 0.6, 0.8) * 0.02 * uWet;
        col += uAccent * (1.0 - smoothstep(0.0, 1.2, abs(r - 84.0))) * 0.35 * plaza;   // 広場の光の輪
        // 郊外：家の明かりがぽつぽつ。幹線道路は光の線
        float dotL = (1.0 - smoothstep(0.0, 0.12, length(f))) * step(0.72, h) * (1.0 - inCity);
        col += mix(vec3(1.0, 0.75, 0.45), vec3(0.8, 0.9, 1.0), step(0.9, h)) * dotL * suburb * 0.9;
        col += vec3(1.0, 0.6, 0.3) * (1.0 - smoothstep(0.0, 5.0, hw)) * 0.35 * suburb;
        col = mix(base0 + (col - base0) * uNight, dayCol, uDay);   // 明かりは夜だけ
        gl_FragColor = vec4(finish(applyFog(col, vW)), 1.0 - uFade);
      }`,
  });
  groundMat.polygonOffset = true; groundMat.polygonOffsetFactor = 4; groundMat.polygonOffsetUnits = 8;
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400000, 400000, 1, 1).rotateX(-Math.PI / 2), groundMat);
  groundMat.transparent = true; // ふだんは不透明（uFade = 0）。宇宙へ昇るときだけ透けていく
  ground.renderOrder = -1;
  scene.add(ground);

  // ---------- 湾にかかる橋 ----------
  const concreteMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: `varying vec3 vN; varying vec3 vW;
      void main() { vN = normalize(mat3(modelMatrix) * normal); vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `varying vec3 vN; varying vec3 vW;
      ${COMMON}
      void main() {
        vec3 n = normalize(vN);
        float nz = texture2D(uNoise, vec2(vW.x + vW.z, vW.y) / 23.0).r;
        vec3 alb = vec3(0.36, 0.36, 0.37) * (0.85 + 0.25 * nz);
        float ndl = max(dot(n, uSunDir), 0.0);
        vec3 dayC = alb * (skyAmb(n) * mix(0.55, 1.0, smoothstep(0.0, 30.0, vW.y)) + uSunCol * ndl * 1.2);
        vec3 nightC = vec3(0.07, 0.075, 0.09) * (0.7 + 0.3 * n.y) + vec3(1.0, 0.75, 0.45) * 0.08 * step(n.y, -0.5);
        gl_FragColor = vec4(finish(applyFog(mix(nightC, dayC, uDay), vW)), 1.0);
      }`,
  });
  const bridge = new THREE.Group();
  const deckMesh = new THREE.Mesh(new THREE.BoxGeometry(26, 3, FAR_SHORE - SHORE + 80), concreteMat);
  deckMesh.position.set(300, 42, (SHORE + FAR_SHORE) / 2);
  bridge.add(deckMesh);
  const pylonZ = [SHORE + 650, FAR_SHORE - 650];
  for (const pz of pylonZ) for (const px of [287, 313]) {
    const p = new THREE.Mesh(new THREE.BoxGeometry(5, 170, 6).translate(0, 85, 0), concreteMat);
    p.position.set(px, 0, pz); bridge.add(p);
    shMark(px - 2.5, pz - 3, px + 2.5, pz + 3, 170);
  }
  // 主塔をつなぐ横の梁
  for (const pz of pylonZ) for (const y of [120, 160]) {
    const beam = new THREE.Mesh(new THREE.BoxGeometry(26, 4, 4), concreteMat);
    beam.position.set(300, y, pz); bridge.add(beam);
  }
  shMark(287, SHORE - 40, 313, FAR_SHORE + 40, 43.5);
  // ケーブル
  const cable = [];
  for (const pz of pylonZ) for (const side of [287, 313]) for (let k = 1; k <= 14; k++) {
    for (const dir of [-1, 1]) {
      cable.push(side, 168 - k * 2, pz, side, 44, pz + dir * k * 22);
    }
  }
  const cableGeo = new THREE.BufferGeometry();
  cableGeo.setAttribute("position", new THREE.Float32BufferAttribute(cable, 3));
  bridge.add(new THREE.LineSegments(cableGeo, new THREE.LineBasicMaterial({ color: 0x3a4250, transparent: true, opacity: 0.6 })));
  scene.add(bridge);
  markHeight(280, SHORE, 320, Math.min(FAR_SHORE, CITY), 45);

  // 影の地図を画像にする（細かいまま使う所と、ぼかして「まわりの高さ」として使う所がある）
  const hmTex = new THREE.DataTexture(shData, SH_N, SH_N, THREE.RedFormat, THREE.UnsignedByteType);
  hmTex.magFilter = THREE.LinearFilter;
  hmTex.minFilter = THREE.LinearMipmapLinearFilter;
  hmTex.generateMipmaps = true;
  hmTex.unpackAlignment = 1;
  hmTex.needsUpdate = true;
  uniforms.uHM.value = hmTex;

  // ---------- 光の粒（街灯の先・車・航空灯・橋の明かり） ----------
  const glowPts = [];   // [x, y, z, r, g, b, size, blink]
  for (const [x, y, z] of roofs) glowPts.push([x, y, z, 1.0, 0.12, 0.1, 5, 1]);
  for (let z = SHORE; z <= FAR_SHORE; z += 30) for (const x of [288, 312]) glowPts.push([x, 45, z, 1.0, 0.86, 0.6, 3.2, 0]);
  for (const pz of pylonZ) for (const px of [287, 313]) glowPts.push([px, 172, pz, 1.0, 0.15, 0.1, 6, 1]);
  const gp = new THREE.BufferGeometry();
  gp.setAttribute("position", new THREE.Float32BufferAttribute(glowPts.flatMap((p) => p.slice(0, 3)), 3));
  gp.setAttribute("aColor", new THREE.Float32BufferAttribute(glowPts.flatMap((p) => p.slice(3, 6)), 3));
  gp.setAttribute("aSize", new THREE.Float32BufferAttribute(glowPts.map((p) => p[6]), 1));
  gp.setAttribute("aBlink", new THREE.Float32BufferAttribute(glowPts.map((p) => p[7]), 1));
  const pointMat = (vertexBody) => new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `uniform float uTime; uniform float uNight; uniform float uPx;
      attribute vec3 aColor; attribute float aSize;
      varying vec3 vColor; varying float vA;
      ${HASH}
      ${vertexBody}`,
    fragmentShader: `varying vec3 vColor; varying float vA;
      void main() {
        vec2 c = gl_PointCoord - 0.5; float d = length(c);
        float a = exp(-d * d * 18.0) + 0.35 * exp(-d * d * 4.0);
        gl_FragColor = vec4(vColor * a * vA, 1.0);
      }`,
  });
  uniforms.uPx = { value: 800 };
  const glowMat = pointMat(`
    attribute float aBlink;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      mv.xyz *= 0.996; // 屋上や橋の面と前後を争わないよう、ほんの少し手前に描く
      float blink = aBlink > 0.5 ? step(0.55, fract(uTime * 0.6 + hash1(position.x * 0.13 + position.z))) : 1.0;
      vColor = aColor; vA = blink * (0.12 + 0.88 * uNight) * smoothstep(6.0, 40.0, -mv.z);
      gl_PointSize = clamp(aSize * uPx / -mv.z, 1.5, 16.0);
      gl_Position = projectionMatrix * mv;
    }`);
  const glowPoints = new THREE.Points(gp, glowMat);
  glowPoints.frustumCulled = false;
  scene.add(glowPoints);

  // 車：道路に沿って流れるヘッドライト（白）とテールライト（赤）
  const cars = [];
  const roadLines = [];
  for (let k = -half; k <= half; k++) {
    const c = k * PITCH;
    if (Math.abs(c) > CITY - 40) continue;
    roadLines.push({ axis: 0, at: c, from: -CITY, to: Math.min(CITY, SHORE - 10), y: 0.9 });   // 南北の道
    if (c < SHORE - 10) roadLines.push({ axis: 1, at: c, from: -CITY, to: CITY, y: 0.9 });       // 東西の道
  }
  roadLines.push({ axis: 0, at: 300, from: SHORE - 10, to: FAR_SHORE + 600, y: 44 });              // 橋
  for (const L of roadLines) {
    const busy = Math.exp(-Math.pow(L.at / 700, 2)) * 0.7 + 0.3;
    const count = Math.round(((L.to - L.from) / 90) * busy * (L.y > 10 ? 2.2 : 1));
    for (let i = 0; i < count; i++) {
      const dir = R() < 0.5 ? 1 : -1;
      const lane = dir * (2.2 + (R() < 0.5 ? 0 : 3.2));
      const speed = (9 + R() * 9) * dir;
      const phase = R();
      // 進む向きの先頭は白、後ろは赤（こちらから見たときの見え方は気にしない）
      cars.push([L.axis, L.at + lane, L.from, L.to, speed, phase, L.y, 1]);
      cars.push([L.axis, L.at + lane, L.from, L.to, speed, phase, L.y, 0]);
    }
  }
  const cg = new THREE.BufferGeometry();
  cg.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(cars.length * 3), 3));
  cg.setAttribute("aCar", new THREE.Float32BufferAttribute(cars.flatMap((c) => [c[0], c[1], c[2], c[3]]), 4));
  cg.setAttribute("aMove", new THREE.Float32BufferAttribute(cars.flatMap((c) => [c[4], c[5], c[6], c[7]]), 4));
  cg.setAttribute("aColor", new THREE.Float32BufferAttribute(cars.flatMap(() => [1, 1, 1]), 3));
  cg.setAttribute("aSize", new THREE.Float32BufferAttribute(cars.map(() => 2.2), 1));
  const carMat = pointMat(`
    attribute vec4 aCar; attribute vec4 aMove;
    void main() {
      float len = aCar.w - aCar.z;
      float s = fract(aMove.y + uTime * aMove.x / len);
      float along = aCar.z + s * len;
      float lead = aMove.w > 0.5 ? 0.0 : -sign(aMove.x) * 4.0;
      vec3 p = aCar.x < 0.5 ? vec3(aCar.y, aMove.z, along + lead) : vec3(along + lead, aMove.z, aCar.y);
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      mv.xyz *= 0.996; // 地面と前後を争わないよう、ほんの少し手前に描く
      vColor = aMove.w > 0.5 ? vec3(1.0, 0.95, 0.85) : vec3(1.0, 0.12, 0.08);
      float edge = smoothstep(0.0, 0.03, s) * smoothstep(1.0, 0.97, s);
      vA = edge * (aMove.w > 0.5 ? 0.9 : 0.75) * (0.06 + 0.94 * uNight);
      vA *= smoothstep(4.0, 25.0, -mv.z);
      gl_PointSize = clamp(aSize * uPx / -mv.z, 1.0, 12.0);
      gl_Position = projectionMatrix * mv;
    }`);
  const carPoints = new THREE.Points(cg, carMat);
  carPoints.frustumCulled = false;
  scene.add(carPoints);

  // ---------- 遠くの山並み ----------
  // 手前と奥の 2 列。稜線はいくつもの波を重ねた不規則な形で、奥の列ほど空気でかすむ
  {
    const ridge = (a, seed, amp) => {
      let h = 0, f = 1, w = 1;
      for (let o = 0; o < 6; o++) {
        h += w * (Math.sin(a * 3 * f + seed * (o + 1)) * 0.6 + Math.sin(a * 7.3 * f + seed * 2.1 * (o + 1)) * 0.4);
        f *= 2.03; w *= 0.48;
      }
      const big = 0.5 + 0.5 * Math.sin(a * 2 + seed);
      return Math.max(30, amp * (0.35 + 0.65 * big) * (0.75 + 0.45 * h) + 40 * Math.abs(Math.sin(a * 23 + seed)));
    };
    const pos = [], idx = [], far = [];
    let base = 0;
    for (const [RR, seed, amp, isFar] of [[9800, 4.1, 900, 1], [5600, 1.3, 420, 0]]) {
      const seg = 720;
      for (let i = 0; i <= seg; i++) {
        const a = (i / seg) * Math.PI * 2;
        const hh = ridge(a, seed, amp);
        pos.push(Math.cos(a) * RR, -30, Math.sin(a) * RR, Math.cos(a) * RR, hh, Math.sin(a) * RR);
        far.push(isFar, isFar);
        if (i < seg) { const b = base + i * 2; idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2); }
      }
      base += (seg + 1) * 2;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("aFar", new THREE.Float32BufferAttribute(far, 1));
    geo.setIndex(idx);
    const mMat = new THREE.ShaderMaterial({
      uniforms, side: THREE.DoubleSide,
      vertexShader: `attribute float aFar; varying vec3 vW; varying float vFar;
        void main() { vFar = aFar; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`,
      fragmentShader: `varying vec3 vW; varying float vFar;
        ${COMMON}
        void main() {
          float ang = atan(vW.z, vW.x);
          // 斜面のひだ（谷と尾根）を縦の縞で。太陽の向きで明るい面と暗い面ができる
          float fold = texture2D(uNoise, vec2(ang * 9.0, vW.y / 900.0)).r - 0.5;
          vec3 toC = normalize(vec3(-vW.x, 0.0, -vW.z));
          vec3 n = normalize(toC + vec3(fold * 1.4, 0.35, 0.0));
          float ndl = max(dot(n, uSunDir), 0.0);
          vec3 alb = mix(vec3(0.1, 0.13, 0.09), vec3(0.16, 0.16, 0.15), smoothstep(150.0, 700.0, vW.y));
          vec3 dayC = alb * (skyAmb(n) * 0.9 + uSunCol * ndl * 0.9);
          vec3 nightC = vec3(0.025, 0.03, 0.045) * (1.0 - vFar * 0.3);
          vec3 col = mix(nightC, dayC, uDay);
          vec3 wp = uCam + (vW - uCam) * mix(0.62, 0.72, vFar);
          col = applyFog(col, wp);
          // ふもとほど空気が厚くかすむ（山の上半分がくっきり浮かぶ）
          vec3 hz = skyRad(normalize(vec3(vW.x - uCam.x, 0.02, vW.z - uCam.z)));
          col = mix(col, mix(hz, uFogColor, 0.4), (1.0 - smoothstep(-30.0, 350.0 + vFar * 400.0, vW.y)) * (0.45 + 0.2 * vFar));
          gl_FragColor = vec4(finish(col), 1.0);
        }`,
    });
    mountains = new THREE.Mesh(geo, mMat);
    mountains.frustumCulled = false;
    scene.add(mountains);
  }

  // ---------- 空（昼の青空・夕焼け・夜空・星・月） ----------
  const skyMat = new THREE.ShaderMaterial({
    uniforms, side: THREE.BackSide, depthWrite: false, depthTest: false,
    vertexShader: `varying vec3 vDir;
      void main() { vDir = normalize(position); vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }`,
    fragmentShader: `varying vec3 vDir;
      ${COMMON}
      void main() {
        vec3 d = normalize(vDir);
        float y = d.y + uAlt * 0.07;           // 高く昇るほど地平線が下がる
        vec3 col = skyRad(d);
        // 太陽の円盤（ふちは少し暗い）
        float sdt = dot(d, uSunDir);
        float disc = smoothstep(0.99905, 0.99935, sdt);
        col += uSunCol * disc * 6.0 * (0.75 + 0.25 * smoothstep(0.99935, 0.99995, sdt)) * (1.0 - 0.9 * uWet);
        // 高空：空が黒くなり、地平線に青い大気の帯が残る
        float limb = exp(-abs(y) * 22.0);
        vec3 space = vec3(0.004, 0.007, 0.018) + vec3(0.08, 0.2, 0.55) * limb * 0.6 + uHor * limb * 0.5;
        col = mix(col, space + uSunCol * disc * 6.0, uAlt);
        // 星（夜か、高い空で見える。雨の日は見えない）。明るさと色に個性がある
        float starVis = max(1.0 - uDay, uAlt * 0.85) * (1.0 - uWet);
        vec3 sp = d * 300.0;
        vec3 sc = floor(sp);
        float s = hash(sc.xy + sc.z * 17.31);
        float dotS = 1.0 - smoothstep(0.0, 0.42, length(fract(sp) - 0.5));
        float mag = pow(hash(sc.zy + 3.1), 3.0);
        float star = step(0.985 - uAlt * 0.01, s) * dotS * smoothstep(0.02 - uAlt * 0.1, 0.3, y) * (0.35 + 1.1 * mag) * (0.75 + 0.25 * sin(uTime * (1.5 + s * 3.0) + s * 40.0));
        vec3 sCol = mix(vec3(1.0, 0.82, 0.65), vec3(0.75, 0.85, 1.0), hash(sc.xz));
        col += sCol * star * starVis;
        // 天の川（高空でいちばんよく見える）：明るい帯の中に暗い筋
        float bd = dot(d, normalize(vec3(0.35, 0.55, -0.76)));
        float band = exp(-bd * bd * 30.0);
        if (starVis * band > 0.01) {
          float dust = texture2D(uNoise, vec2(atan(d.z, d.x) * 2.0, bd * 3.0)).r;
          col += vec3(0.16, 0.15, 0.22) * band * (0.45 + 0.55 * hash(floor(sp.xz * 0.6))) * smoothstep(0.25, 0.7, dust + 0.2) * starVis * (0.3 + 0.7 * uAlt);
        }
        // 月（暗い海の模様と、ぼんやりした光の輪）
        vec3 moonDir = normalize(vec3(-0.45, 0.42, -0.78));
        float md = dot(d, moonDir);
        float moonVis = (1.0 - uDay * 0.85) * (1.0 - uWet);
        if (md > 0.999 && moonVis > 0.0) {
          vec3 mu = normalize(cross(moonDir, vec3(0.0, 1.0, 0.0)));
          vec2 mp = vec2(dot(d, mu), dot(d, normalize(cross(mu, moonDir)))) * 900.0;
          float maria = texture2D(uNoise, mp / 60.0 + 0.3).r;   // 月の海（暗い模様）
          col += vec3(0.95, 0.93, 0.86) * smoothstep(0.9993, 0.9996, md) * (0.75 + 0.3 * smoothstep(0.45, 0.6, maria)) * moonVis * (1.0 - uDay * 0.6);
        }
        col += vec3(0.25, 0.28, 0.35) * pow(max(md, 0.0), 300.0) * moonVis * (1.0 - uDay);
        // 流れ星（ときどき）
        float slot = floor(uTime / 7.0), ph = fract(uTime / 7.0) * 7.0;
        if (hash1(slot * 1.7) > 0.5 && ph < 0.9) {
          vec3 a0 = normalize(vec3(hash1(slot) * 2.0 - 1.0, 0.35 + 0.4 * hash1(slot * 3.1), hash1(slot * 5.3) * 2.0 - 1.0));
          vec3 dm = normalize(cross(a0, vec3(0.0, 1.0, 0.0)) + vec3(0.0, -0.5, 0.0));
          vec3 p0 = normalize(a0 + dm * ph * 0.25), p1 = normalize(a0 + dm * max(ph - 0.2, 0.0) * 0.25);
          vec3 ab = p0 - p1; float tt = clamp(dot(d - p1, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
          col += vec3(0.9, 0.95, 1.0) * (1.0 - smoothstep(0.0, 0.0025, length(d - (p1 + ab * tt)))) * tt * (1.0 - ph / 0.9) * starVis;
        }
        col += vec3(0.6, 0.65, 0.8) * uFlash * (0.4 + 0.6 * smoothstep(-0.1, 0.5, y));
        gl_FragColor = vec4(finish(col), 1.0);
      }`,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMat); // カメラについて動く
  sky.frustumCulled = false;
  sky.renderOrder = -1;
  scene.add(sky);

  // ---------- 雨（カメラのまわりだけに降らせる） ----------
  const RAIN_N = 2600, BOX = new THREE.Vector3(60, 40, 60);
  const rp = new Float32Array(RAIN_N * 2 * 3), re = new Float32Array(RAIN_N * 2);
  for (let i = 0; i < RAIN_N; i++) {
    const x = R() * BOX.x, y = R() * BOX.y, z = R() * BOX.z;
    rp.set([x, y, z, x, y, z], i * 6);
    re[i * 2] = 0; re[i * 2 + 1] = 1;
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute("position", new THREE.Float32BufferAttribute(rp, 3));
  rg.setAttribute("aEnd", new THREE.Float32BufferAttribute(re, 1));
  const rainMat = new THREE.ShaderMaterial({
    uniforms: { ...uniforms, uBox: { value: BOX } }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `uniform float uTime; uniform vec3 uCam; uniform vec3 uBox; attribute float aEnd; varying float vA;
      void main() {
        vec3 p = position;
        p.y -= uTime * 22.0; p.x -= uTime * 3.0;
        p = mod(p - uCam, uBox) + uCam - uBox * 0.5;
        p += aEnd * vec3(0.4, 2.2, 0.0);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        vA = (1.0 - smoothstep(10.0, 30.0, length(mv.xyz))) * (0.35 + 0.65 * aEnd);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `uniform float uWet; varying float vA; void main() { gl_FragColor = vec4(vec3(0.55, 0.62, 0.75) * vA * 0.5 * uWet, 1.0); }`,
  });
  const rain = new THREE.LineSegments(rg, rainMat);
  rain.frustumCulled = false;
  rain.visible = false;
  scene.add(rain);

  // ---------- 雲の層（高さ 1100〜1340m） ----------
  // 薄い板を何枚も重ねて、厚みのある雲に見せる。街の上はまばらで、遠くへ行くほど雲海になる
  const CLOUD_BASE = 1100, CLOUD_TOP = 1340, CLOUD_N = 7;
  const clouds = [];
  const cloudGeo = new THREE.PlaneGeometry(90000, 90000, 1, 1).rotateX(-Math.PI / 2);
  for (let k = 0; k < CLOUD_N; k++) {
    const f = k / (CLOUD_N - 1);
    const mat = new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uSlice: { value: f } },
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      vertexShader: `varying vec3 vW; varying float vDist;
        void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vec4 mv = viewMatrix * w; vDist = length(mv.xyz); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `uniform float uSlice; uniform float uCover; uniform float uCoverFar;
        varying vec3 vW; varying float vDist;
        ${COMMON}
        void main() {
          vec2 uv = vW.xz / 7000.0 + vec2(uTime * 0.0008, uTime * 0.0003);
          float nm = texture2D(uNoise, uv * 2.7 + 0.37).r;
          float n = texture2D(uNoise, uv).r * 0.5 + nm * 0.32 + texture2D(uNoise, uv * 8.3 + 0.71).r * 0.18;
          n = (n - 0.5) * 1.7 + 0.5; // 濃淡をはっきりさせる
          // 太陽の側が明るく、反対側が陰になる（少しずらした所の濃さと比べる）
          float n2 = texture2D(uNoise, uv * 2.7 + 0.37 + normalize(uSunDir.xz + 1e-4) * 0.006).r;
          float lightSide = clamp(0.5 + (nm - n2) * 9.0, 0.0, 1.0);
          float r = length(vW.xz);
          float cov = mix(uCover, uCoverFar, smoothstep(2500.0, 8000.0, r));
          float dens = n - (1.0 - cov) - abs(uSlice - 0.35) * 0.24;
          float a = smoothstep(0.0, 0.07, dens);
          if (a < 0.01) discard;
          vec3 top = mix(vec3(0.15, 0.17, 0.25), mix(vec3(1.0), vec3(1.0, 0.7, 0.52), uWarm) * (0.55 + 0.45 * uSunCol.g + 0.2), uDay);
          vec3 low = mix(vec3(0.045, 0.045, 0.08), mix(vec3(0.5, 0.56, 0.68), vec3(0.42, 0.3, 0.42), uWarm), uDay);
          low = mix(low, (uHor * 0.2 + uSunCol * max(uSunDir.y, 0.0) * 0.22) * 1.6, 0.35 * uDay); // 雲の底は地面の照り返しの色
          vec3 col = mix(low, top, clamp(uSlice * 0.45 + (dens - 0.05) * 2.6 + (lightSide - 0.5) * 0.6 * uDay, 0.0, 1.0));
          // 太陽を背にした雲の薄いふちは、光が透けて明るく輝く
          vec3 v = normalize(vW - uCam);
          float fwd = pow(max(dot(v, uSunDir), 0.0), 6.0);
          col += uSunCol * fwd * (1.0 - smoothstep(0.0, 0.18, dens)) * 1.4;
          col = mix(col, col * vec3(0.7, 0.72, 0.78), uWet);
          // 夜は、街の明かりが雲の底を橙色に照らす
          col += vec3(0.3, 0.14, 0.09) * (1.0 - uSlice) * uNight * exp(-r / 2600.0);
          float edge = 1.0 - smoothstep(16000.0, 26000.0, length(vW.xz - uCam.xz));
          float f = 1.0 - exp(-pow(vDist * uFogDensity * 0.15, 2.0));
          col = mix(col, uFogColor, f);   // 雲は何枚も重なるので、かすみは軽い計算で
          gl_FragColor = vec4(finish(col), a * 0.5 * edge * (1.0 - uFade));
        }`,
    });
    const m = new THREE.Mesh(cloudGeo, mat);
    m.position.y = CLOUD_BASE + f * (CLOUD_TOP - CLOUD_BASE);
    m.frustumCulled = false;
    scene.add(m);
    clouds.push(m);
  }

  // ---------- パラスの立ち寄り先 ----------
  // 道路の交差点の上か、建物より十分高い場所。yaw はカメラが向く方角（0 = 北向き）
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const yawTo = (from, x, z) => Math.atan2(-(x - from.x), -(z - from.z));
  // orbit … 待機中にカメラが回り込む幅（狭い場所では小さく）
  const pois = [
    { name: "タワーの展望リングのそば", pos: V(52, 262, 52), look: [300, 900], orbit: 0.7 },
    { name: "大通りの上", pos: V(0, 72, -620), look: [0, 0], orbit: 0.16 },
    { name: "ビルの谷間", pos: V(-160, 48, -160), look: [400, -160], orbit: 0.2, canyon: true },
    { name: "湾にかかる橋のそば", pos: V(390, 64, 960), look: [-100, -200], orbit: 0.55 },
    { name: "港の岸辺", pos: V(-480, 24, 600), look: [300, 1300], orbit: 0.5 },
    { name: "街を見下ろす高い空", pos: V(-700, 460, 560), look: [0, -150], orbit: 0.45 },
    { name: "東の街外れ", pos: V(1040, 80, -320), look: [0, -80], orbit: 0.4 },
    { name: "タワーのふもとの広場", pos: V(-30, 26, 70), look: [0, 0], orbit: 0.35, up: 0.5 },
  ];
  // 雲の上：街から少し離れた雲海の上
  const cloudPois = [
    { name: "雲海の上", pos: V(9500, 1560, -7000), look: [0, 0], orbit: 0.6 },
    { name: "雲の切れ間の上", pos: V(-3600, 1480, -2600), look: [0, 0], orbit: 0.5 },
    { name: "雲の峰のそば", pos: V(11000, 1450, 6000), look: [20000, 9000], orbit: 0.55 },
    { name: "高い雲の上", pos: V(-12000, 2600, 4000), look: [0, 0], orbit: 0.45 },
  ];
  // 星空：雲よりずっと上の成層圏
  const spacePois = [
    { name: "成層圏", pos: V(0, 12000, 7000), look: [0, -4000], orbit: 0.5 },
    { name: "星に近い空", pos: V(-9000, 15500, -4000), look: [0, 0], orbit: 0.6 },
    { name: "大気のふち", pos: V(7000, 13500, -8000), look: [-3000, 4000], orbit: 0.5 },
  ];
  for (const p of [...pois, ...cloudPois, ...spacePois]) {
    const ground = heightAt(p.pos.x, p.pos.z);
    if (!p.canyon && p.pos.y < ground + 12) p.pos.y = ground + 12; // 谷間は交差点の上なので、そのままの高さ
    p.yaw = yawTo(p.pos, p.look[0], p.look[1]);
  }

  // ---------- 宇宙との重ね描き ----------
  // f = 0：ふつうの街。f = 1：地面も雲も透明（下に描いた丸い地球がそのまま見える）
  function setFade(f) {
    uniforms.uFade.value = f;
    sky.visible = f <= 0.001;          // 空は宇宙側の星空に任せる
    const tiny = f > 0.02;             // この高さでは建物などは点にもならないので描かない
    for (const o of [bMesh, bMesh2, ...gearMeshes, tower, bridge, glowPoints, carPoints, mountains, aMeshRef]) if (o) o.visible = !tiny;
  }

  // ---------- 天気と時間 ----------
  let weather = "clear", wet = 0, flash = 0, nextFlash = 8;
  function setWeather(wth) { weather = wth === "rain" ? "rain" : "clear"; }
  let cloudStep = 1;
  function setQuality(level) {
    // 画質が低いときは雲の板を間引く
    cloudStep = level <= 1 ? 2 : 1;
    uniforms.uShadowSteps.value = level <= 0 ? 7 : level <= 1 ? 9 : 11;
    clouds.forEach((c, i) => { c.visible = i % cloudStep === 0 || i === clouds.length - 1; });
  }

  const C = (h) => new THREE.Color(h);
  const NIGHT_HOR = C(0x1a1428), NIGHT_ZEN = C(0x050a18), RAIN_NIGHT = C(0x141a24);
  const DAY_HOR = new THREE.Color(0.62, 0.76, 0.9), DAY_ZEN = new THREE.Color(0.16, 0.36, 0.72);
  const WARM_HOR = new THREE.Color(1.0, 0.5, 0.32), WARM_ZEN = new THREE.Color(0.24, 0.24, 0.5);
  const RAIN_DAY = new THREE.Color(0.42, 0.45, 0.5);
  const sunWhite = new THREE.Color(1, 0.97, 0.9), sunWarm = new THREE.Color(1.0, 0.55, 0.28);
  const sm = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const _c = new THREE.Color(), _c2 = new THREE.Color();

  function update(t, dt, camera, env = {}) {
    uniforms.uTime.value = t;
    wet += ((weather === "rain" ? 1 : 0) - wet) * Math.min(1, dt * 0.5);
    uniforms.uWet.value = wet;
    rain.visible = wet > 0.02;

    // 太陽（env.sunDir：外から渡す。ない時は夜）
    const sun = env.sunDir || uniforms.uSunDir.value.set(0.3, -0.5, 0.2).normalize();
    uniforms.uSunDir.value.copy(sun).normalize();
    const sy = uniforms.uSunDir.value.y;
    const day = sm(-0.12, 0.18, sy);
    const warm = sm(0.4, 0.03, sy) * sm(-0.24, -0.03, sy);
    uniforms.uDay.value = day;
    uniforms.uWarm.value = warm;
    uniforms.uNight.value = 1 - sm(-0.14, 0.1, sy);
    const k = Math.min(1, day + warm * 0.6);
    const hor = uniforms.uHor.value, zen = uniforms.uZen.value;
    hor.copy(NIGHT_HOR).lerp(_c.copy(DAY_HOR).lerp(WARM_HOR, warm), k);
    zen.copy(NIGHT_ZEN).lerp(_c.copy(DAY_ZEN).lerp(WARM_ZEN, warm * 0.7), Math.min(1, day * 0.9 + warm * 0.3));
    // 雨：空も地平も灰色に
    hor.lerp(_c2.copy(RAIN_NIGHT).lerp(RAIN_DAY, day), wet * 0.8);
    zen.lerp(_c2.copy(RAIN_NIGHT).multiplyScalar(0.7).lerp(_c.copy(RAIN_DAY).multiplyScalar(0.85), day), wet * 0.8);
    uniforms.uSunCol.value.copy(sunWhite).lerp(sunWarm, warm).multiplyScalar(day * (1 - 0.6 * wet));
    uniforms.uFogColor.value.copy(hor);

    // 高さ：高いほど霧が薄くなり、空が宇宙の色になる
    uniforms.uCam.value.setFromMatrixPosition(camera.matrixWorld);
    const camY = uniforms.uCam.value.y;
    uniforms.uAlt.value = sm(2500, 13000, camY);
    // 高く昇るほど、霧（遠くの色）も宇宙の暗い色へ。白くかすんだまま宇宙へ出ないように
    uniforms.uFogColor.value.lerp(_c.setRGB(0.012, 0.025, 0.06), sm(3000, 22000, camY) * 0.9);
    uniforms.uFogDensity.value = 1 / ((3800 - 2300 * wet) * (1 + Math.max(0, camY - 300) / 650));
    sky.position.copy(uniforms.uCam.value);
    // 雲：雨の日は空一面。カメラが雲より上なら下の板から、下なら上の板から描く
    uniforms.uCover.value = 0.33 + 0.62 * wet;
    uniforms.uCoverFar.value = 0.68 + 0.27 * wet;
    const above = camY > (CLOUD_BASE + CLOUD_TOP) / 2;
    clouds.forEach((c, i) => { c.renderOrder = above ? i : CLOUD_N - i; });

    // 雨の夜は、ときどき遠くで稲光
    if (weather === "rain" && !env.reduceMotion) {
      nextFlash -= dt;
      if (nextFlash < 0) { flash = 1; nextFlash = 14 + Math.random() * 30; }
    }
    flash = Math.max(0, flash - dt * (flash > 0.5 ? 2.5 : 1.2));
    uniforms.uFlash.value = flash > 0 ? flash * (0.6 + 0.4 * Math.sin(t * 60)) * (1 - day * 0.7) : 0;
    if (env.accent) uniforms.uAccent.value.copy(env.accent);
    uniforms.uPx.value = env.px ?? 800;
  }

  return {
    scene, update, setWeather, setQuality, setFade, heightAt, tower: TOWER, uniforms, clouds,
    pois: { city: pois, clouds: cloudPois, space: spacePois },
  };

}

function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 横にも縦にもくり返す値ノイズ（雲の形に使う）
function makeNoiseTexture(THREE, N, seed, anisotropy = 1) {
  const R = rng(seed);
  const grid = (g) => { const v = new Float32Array(g * g); for (let i = 0; i < v.length; i++) v[i] = R(); return v; };
  const data = new Uint8Array(N * N * 4);
  const octs = [[8, 0.5], [16, 0.25], [32, 0.15], [64, 0.1]].map(([g, w]) => ({ g, w, v: grid(g) }));
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    let sum = 0;
    for (const o of octs) {
      const fx = (x / N) * o.g, fy = (y / N) * o.g;
      const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
      const u = tx * tx * (3 - 2 * tx), w = ty * ty * (3 - 2 * ty);
      const at = (i, j) => o.v[((j % o.g) * o.g) + (i % o.g)];
      const a = at(x0, y0), b = at(x0 + 1, y0), c = at(x0, y0 + 1), d = at(x0 + 1, y0 + 1);
      sum += (a + (b - a) * u + (c - a) * w + (a - b - c + d) * u * w) * o.w;
    }
    const v = Math.round(Math.min(1, Math.max(0, sum)) * 255);
    data.set([v, v, v, 255], (y * N + x) * 4);
  }
  const tex = new THREE.DataTexture(data, N, N);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}
