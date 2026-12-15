#!/usr/bin/env python3
"""実写の景色（Poly Haven の CC0 の 360° HDR 写真）を、パラスで使える形に下ごしらえする。

使い方: python3 tools/photo-prep.py <HDR ファイル(8k)> <出力名> <中心 u(0〜1)> [明るさ EV] [--sea]

出力（world/photo/<出力名>/）:
  sector.jpg … 見る方向（中心から左右 55°、上 55°〜下 40°）だけを 8k 相当の細かさで切り出したもの
  full.jpg   … 360° 全体の粗い版（見る方向の外を向いたとき用）
  env.hdr    … パラスの映り込み・照らし方に使う小さな HDR
  meta.json  … 太陽（いちばん明るい所）の向き・明るさ・色など
--sea を付けると、地平線より下を「雲海」に描き替える（試したが不自然なので今は使っていない）。
このあと sector.jpg を ASTC 6×6 に圧縮する（tools/photo-shots.tsv の末尾を参照）。
"""
import sys, json, os
import numpy as np
import cv2

SPAN = 110.0          # 切り出す左右の幅（度）
TOP, BOT = 55.0, -40.0  # 切り出す上下の範囲（度）


def aces(x):
    a, b, c, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
    return np.clip((x * (a * x + b)) / (x * (c * x + d) + e), 0, 1)


def srgb(x):
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 0), 1 / 2.4) - 0.055)


def tonemap(lin, exp):
    x = lin * exp
    # ACES は彩度が強く出すぎるので、明るい所の色を少し白へ寄せる（映画のフィルムの肩）
    y = aces(x)
    lum = (y * [0.0722, 0.7152, 0.2126]).sum(axis=2, keepdims=True)  # BGR
    y = lum + (y - lum) * 0.92
    return np.clip(srgb(np.clip(y, 0, 1)), 0, 1)


def make_sea(img):
    """空だけの写真の、地平線より下を雲海にする。空の雲の模様を上下に折り返して形を借り、色は雲のてっぺんの明るさにする"""
    H, W = img.shape[:2]
    out = img.copy()
    hz = H // 2
    sky = img[:hz]
    lum = (sky * [0.0722, 0.7152, 0.2126]).sum(axis=2)
    # 地平線のすぐ上の空の色（雲海の遠くのかすみの色）
    band = img[hz - H // 60: hz - H // 200].reshape(-1, 3)
    haze = np.median(band, axis=0)
    # 太陽の方向（雲のてっぺんが明るく照らされる向き）
    sun_y, sun_x = np.unravel_index(np.argmax(cv2.GaussianBlur(lum, (0, 0), 5)), lum.shape)
    sun_col = img[max(0, sun_y - 3): sun_y + 4, max(0, sun_x - 3): sun_x + 4].reshape(-1, 3).mean(axis=0)
    sun_col = sun_col / max(sun_col.max(), 1e-6)
    ys = np.arange(hz, H)
    elev = (ys - hz + 0.5) / H * 180.0  # 地平線から下へ何度
    # 折り返し元の高さ（地平線近くは雲が密に見えるように、少し上の空から）
    src = np.clip(hz - 1 - (elev * 1.15 + 0.6) / 180.0 * H, 0, hz - 1).astype(int)
    pattern = lum[src]                     # 雲の形（明るい所が雲）
    pat = cv2.GaussianBlur(pattern.astype(np.float32), (0, 0), 1.2)
    sat = sky.max(axis=2) - sky.min(axis=2)
    cloudy = 1.0 - np.clip(sat[src] / (sky.max(axis=2)[src] + 1e-4) * 2.2, 0, 1)
    ref = np.percentile(lum[hz // 3: hz], 95) + 1e-6
    tops = np.clip(pat / ref, 0, 1.6)
    # 雲のてっぺん：太陽の色で明るく、谷は少し青い影
    base = np.array(haze) * 1.05
    lit = sun_col * ref * 0.9
    shade = base * np.array([1.08, 0.98, 0.9]) * 0.62  # BGR：影は少し青く
    k = (0.35 + 0.65 * cloudy)[..., None] * tops[..., None]
    deck = shade + (lit - shade) * np.clip(k, 0, 1.4)
    # 遠く（地平線近く）ほどかすみに溶ける
    far = np.exp(-elev / 9.0)[:, None, None]
    deck = deck * (1 - far) + haze * far
    out[hz:] = deck
    return out


def main():
    path, name, u0 = sys.argv[1], sys.argv[2], float(sys.argv[3])
    ev = float(sys.argv[4]) if len(sys.argv) > 4 and not sys.argv[4].startswith("--") else 0.0
    sea = "--sea" in sys.argv
    out = os.path.join(os.path.dirname(__file__), "..", "world", "photo", name)
    os.makedirs(out, exist_ok=True)
    img = cv2.imread(path, cv2.IMREAD_ANYDEPTH | cv2.IMREAD_COLOR).astype(np.float32)
    H, W = img.shape[:2]
    if sea:
        img = make_sea(img)
    lum = (img * [0.0722, 0.7152, 0.2126]).sum(axis=2)
    # 太陽（いちばん明るい所）
    small = cv2.resize(lum, (W // 8, H // 8), interpolation=cv2.INTER_AREA)
    sy, sx = np.unravel_index(np.argmax(small), small.shape)
    sun_u, sun_v = (sx + 0.5) / small.shape[1], (sy + 0.5) / small.shape[0]
    sun_peak = float(small.max())
    # 明るさ：見る方向の真ん中あたりの平均（対数）を基準に
    cx = int(u0 * W)
    cols = [(cx + i) % W for i in range(-W // 8, W // 8)]
    r0, r1 = int((90 - 30) / 180 * H), int((90 + 15) / 180 * H)
    region = lum[r0:r1][:, cols]
    key = float(np.exp(np.mean(np.log(region + 1e-4))))
    exp = 0.18 / key * (2.0 ** ev)

    # 見る方向の切り出し（8k 相当のまま）
    sw = int(round(SPAN / 360 * W))
    ra, rb = int(round((90 - TOP) / 180 * H)), int(round((90 - BOT) / 180 * H))
    xs = (np.arange(sw) + int(round(u0 * W)) - sw // 2) % W
    sec = img[ra:rb][:, xs]
    cv2.imwrite(os.path.join(out, "sector.jpg"), (tonemap(sec, exp) * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 86, cv2.IMWRITE_JPEG_PROGRESSIVE, 1])
    # 全体の粗い版
    full = cv2.resize(img, (1024, 512), interpolation=cv2.INTER_AREA)
    cv2.imwrite(os.path.join(out, "full.jpg"), (tonemap(full, exp) * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 84])
    # 映り込み用の HDR（明るさを合わせ、強すぎる太陽は抑える）
    env = cv2.resize(img, (256, 128), interpolation=cv2.INTER_AREA) * exp
    env = np.minimum(env, 60.0)
    cv2.imwrite(os.path.join(out, "env.hdr"), env.astype(np.float32))
    # 照らし方：上半分の平均色（空の光）・下半分（地面からの照り返し）・太陽の色
    up = (cv2.resize(img[: H // 2], (64, 16), interpolation=cv2.INTER_AREA) * exp).reshape(-1, 3).mean(axis=0)
    dn = (cv2.resize(img[H // 2:], (64, 16), interpolation=cv2.INTER_AREA) * exp).reshape(-1, 3).mean(axis=0)
    sy8, sx8 = int(sun_v * H), int(sun_u * W)
    sc = img[max(0, sy8 - 8): sy8 + 8, max(0, sx8 - 8): sx8 + 8].reshape(-1, 3).mean(axis=0)
    sc = sc / max(sc.max(), 1e-6)
    bgr2hex = lambda c: "#%02x%02x%02x" % tuple(int(np.clip(v, 0, 1) ** (1 / 2.2) * 255) for v in (c[2], c[1], c[0]))
    meta = {
        "u0": u0, "span": SPAN, "top": TOP, "bot": BOT,
        "sun": [round(sun_u, 4), round(sun_v, 4)], "sunPeak": round(sun_peak * exp, 2),
        "sky": bgr2hex(up / max(up.max(), 1e-6) * min(1, up.max())), "ground": bgr2hex(dn / max(dn.max(), 1e-6) * min(1, dn.max())),
        "skyLum": round(float(up.mean()), 3), "sunCol": bgr2hex(sc),
        "size": [int(sw), int(rb - ra)],
    }
    json.dump(meta, open(os.path.join(out, "meta.json"), "w"))
    print(name, json.dumps(meta))


if __name__ == "__main__":
    main()
