#!/usr/bin/env python3
"""雲の上の景色（平らな写真）を、パラスで使える形に下ごしらえする。

使い方: python3 tools/photo-plate.py <写真.jpg> <出力名> <横の画角(度)> <地平線の高さ(0〜1, 上から)> [--night] [--sunset] [--wires]

  --wires   空に写った電線を消す（上のほうの細く暗い線を周りの色で埋める）
  --sunset  左右を反転し、夕焼けの色に整える（朝焼けの写真から夕焼けを作る）
  --night   デイ・フォー・ナイト（映画で昼に撮って夜に見せる手法）：暗く青くし、星と月を足す

出力（world/photo/<出力名>/）: sector.jpg（本体）/ full.jpg（小さい版）/ env.hdr（パラスの映り込み用）/ meta.json
上 35° まで空が写っていない写真は、写真の空の色からつながるグラデーションで空を描き足す。
"""
import sys, os, json
import numpy as np
import cv2

PX_PER_DEG = 32.0   # 画面の細かさ（景色の解像度の上限 × 1.4 くらい）
NEED_UP = 36.0      # 地平線から上に、何度まで写っていてほしいか


def s2l(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def l2s(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * x ** (1 / 2.4) - 0.055)


def remove_wires(img, frac):
    """上のほう（frac まで）の、細く周りより暗い線を消す（細い暗い線だけを拾う処理で見つけ、周りの色で埋める）"""
    h = int(img.shape[0] * frac)
    g = cv2.cvtColor(img[:h], cv2.COLOR_BGR2GRAY)
    bh = cv2.morphologyEx(g, cv2.MORPH_BLACKHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
    mask = (bh > 9).astype(np.uint8) * 255
    mask = cv2.dilate(mask, np.ones((5, 5), np.uint8))
    full = np.zeros(img.shape[:2], np.uint8)
    full[:h] = mask
    return cv2.inpaint(img, full, 7, cv2.INPAINT_TELEA)


def main():
    src, name, hfov, horizon = sys.argv[1], sys.argv[2], float(sys.argv[3]), float(sys.argv[4])
    night, sunset, wires = "--night" in sys.argv, "--sunset" in sys.argv, "--wires" in sys.argv
    out = os.path.join(os.path.dirname(__file__), "..", "world", "photo", name)
    os.makedirs(out, exist_ok=True)
    img = cv2.imread(src)
    if wires:
        img = remove_wires(img, horizon + 0.035)
    if sunset:
        img = img[:, ::-1].copy()
    H, W = img.shape[:2]
    focal = (W / 2) / np.tan(np.radians(hfov / 2))
    # 空が足りなければ上に描き足す
    have_up = horizon * H
    need_up = focal * np.tan(np.radians(NEED_UP))
    pad = int(max(0, need_up - have_up))
    lin = s2l(img.astype(np.float32) / 255)
    if pad > 0:
        top = lin[: max(4, H // 40)].mean(axis=0)               # いちばん上の空の色（列ごと）
        top = cv2.GaussianBlur(top[None], (0, 0), 60)[0]
        lum = (top * [0.0722, 0.7152, 0.2126]).sum(axis=1, keepdims=True)
        zen = top * 0.0 + np.array([0.75, 0.32, 0.18]) * lum.mean() * 0.9   # 天頂は深い青（BGR）
        if sunset or "--warm" in sys.argv:
            zen = top * 0.0 + np.array([0.6, 0.3, 0.32]) * lum.mean() * 0.8
        t = np.linspace(1, 0, pad)[:, None, None]               # 1=天頂側、0=写真の上端
        k = t ** 0.7
        sky = top[None] * (1 - k) + zen[None] * k
        sky += (np.random.RandomState(1).rand(*sky.shape) - 0.5) * 0.004  # 色の段差を目立たなくする
        lin = np.concatenate([sky.astype(np.float32), lin], axis=0)
        # つなぎ目をなじませる
        f = min(H // 20, pad)
        for i in range(f):
            a = i / f
            lin[pad + i] = lin[pad + i] * a + sky[-1] * (1 - a)
    H2 = lin.shape[0]
    hz = (horizon * H + pad) / H2
    # 色の仕上げ
    lum = (lin * [0.0722, 0.7152, 0.2126]).sum(axis=2, keepdims=True)
    if sunset:
        lin = lin * np.array([0.72, 0.86, 1.18]) * 0.92
    if night:
        # 月明かりの夜：彩度を落とし、青く、ぐっと暗く
        lin = lum + (lin - lum) * 0.35
        lin = lin * np.array([1.35, 1.0, 0.68]) * 0.13
        # 星（空の所だけ。地平線に近いほど少なく）
        rs = np.random.RandomState(7)
        rows = int(hz * H2 * 0.97)
        n = int(W * rows / 900)
        ys, xs = rs.randint(0, rows, n), rs.randint(0, W, n)
        mag = rs.rand(n) ** 6
        skym = np.zeros(lin.shape[:2], np.float32)
        for y, x, m in zip(ys, xs, mag):
            fade = min(1, (rows - y) / (rows * 0.25))
            skym[y, x] += (0.02 + 0.6 * m) * fade
        skym = cv2.GaussianBlur(skym, (0, 0), 0.7) * 2.2
        bright = (lum[..., 0] * 0.13 < 0.02).astype(np.float32)   # 雲や山の明るい所には星を出さない
        lin += (skym * bright)[..., None] * np.array([1.0, 0.97, 0.92])
        # 月（左上）と、そのまわりのにじみ
        my, mx = int(hz * H2 - focal * np.tan(np.radians(24))), int(W * 0.24)
        yy, xx = np.mgrid[0:H2, 0:W]
        r = np.hypot(yy - my, xx - mx)
        rad = focal * np.tan(np.radians(0.55))
        moon = np.clip((rad - r) / 1.5, 0, 1)[..., None] * np.array([0.92, 0.96, 1.0]) * 1.2
        glow = (np.exp(-r / (rad * 6)) * 0.05 + np.exp(-r / (rad * 30)) * 0.02)[..., None] * np.array([1.0, 0.95, 0.85])
        lin = lin * (1 - np.clip((rad - r) / 1.5, 0, 1)[..., None]) + moon + glow
    # 書き出し（細かさを PX_PER_DEG に合わせる）
    s = PX_PER_DEG / (W / hfov)
    s = min(1.0, s)
    srgb = (l2s(lin) * 255 + 0.5).astype(np.uint8)
    sec = cv2.resize(srgb, (int(W * s), int(H2 * s)), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(out, "sector.jpg"), sec, [cv2.IMWRITE_JPEG_QUALITY, 88, cv2.IMWRITE_JPEG_PROGRESSIVE, 1])
    cv2.imwrite(os.path.join(out, "full.jpg"), cv2.resize(srgb, (512, int(512 * H2 / W)), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 84])
    # 映り込み用の HDR：写真を正面に貼った 360° 画像（写真の外は、上は空の色・下は雲の色）
    EW, EH = 256, 128
    small = cv2.resize(lin, (W // 8, H2 // 8), interpolation=cv2.INTER_AREA)
    sh, sw = small.shape[:2]
    f8 = focal / 8
    ju, jv = np.meshgrid((np.arange(EW) + 0.5) / EW, (np.arange(EH) + 0.5) / EH)
    psi = (ju - 0.5) * 2 * np.pi
    el = (0.5 - jv) * np.pi
    lx, ly, lz = np.sin(psi) * np.cos(el), np.sin(el), np.cos(psi) * np.cos(el)
    z = np.maximum(lz, 1e-3)
    mx = (sw / 2 + lx / z * f8).astype(np.float32)
    my = (hz * sh - ly / z * f8).astype(np.float32)
    inside = (lz > 0.05) & (mx >= 0) & (mx < sw) & (my >= 0) & (my < sh)
    env = cv2.remap(small, np.clip(mx, 0, sw - 1), np.clip(my, 0, sh - 1), cv2.INTER_LINEAR)
    up = small[: max(1, sh // 10)].reshape(-1, 3).mean(axis=0)
    dn = small[-max(1, sh // 10):].reshape(-1, 3).mean(axis=0)
    out_env = np.where(inside[..., None], env, np.where((el > 0)[..., None], up, dn))
    # 明るい所（太陽・月・光る雲のふち）を HDR らしく持ち上げる
    l = (out_env * [0.0722, 0.7152, 0.2126]).sum(axis=2, keepdims=True)
    out_env = out_env * (1 + 6 * np.clip(l - 0.6, 0, 1) ** 2 / 0.16)
    cv2.imwrite(os.path.join(out, "env.hdr"), out_env.astype(np.float32))
    # 太陽（または月）＝いちばん明るい所
    g = cv2.GaussianBlur((small * [0.0722, 0.7152, 0.2126]).sum(axis=2), (0, 0), 3)
    if night:
        sy, sx = int((hz * H2 - focal * np.tan(np.radians(24))) / 8), int(W * 0.24 / 8)
    else:
        sy, sx = np.unravel_index(np.argmax(g[: int(hz * sh) + 2]), g[: int(hz * sh) + 2].shape)
    sc = small[max(0, sy - 2): sy + 3, max(0, sx - 2): sx + 3].reshape(-1, 3).mean(axis=0)
    sc = sc / max(sc.max(), 1e-6)
    hexc = lambda c: "#%02x%02x%02x" % tuple(int(np.clip(v, 0, 1) ** (1 / 2.2) * 255) for v in (c[2], c[1], c[0]))
    upn, dnn = up / max(up.max(), 1e-6) * min(1, up.max() * 2), dn / max(dn.max(), 1e-6) * min(1, dn.max() * 2)
    meta = {
        "type": "plate", "u0": 0.5, "tanH": round(float(np.tan(np.radians(hfov / 2))), 5), "horizon": round(float(hz), 5),
        "aspect": round(W / H2, 5), "sun": [round((sx + 0.5) / sw, 4), round((sy + 0.5) / sh, 4)],
        "sunPeak": round(float(g.max()) * (8 if not night else 1), 2),
        "sky": hexc(upn), "ground": hexc(dnn), "sunCol": hexc(sc), "size": [int(sec.shape[1]), int(sec.shape[0])],
    }
    json.dump(meta, open(os.path.join(out, "meta.json"), "w"))
    print(name, json.dumps(meta))


if __name__ == "__main__":
    main()
