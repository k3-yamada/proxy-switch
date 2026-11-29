#!/usr/bin/env python3
"""ProxySwitch のアイコン (16/32/48/128) を再生成する。

デザイン: 濃紺の角丸正方形に、上下で逆向きの白い矢印2本 (切替のイメージ)。
4倍解像度で描いてから縮小し、アンチエイリアスを効かせる。
使い方: python3 icons/generate_icons.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

NAVY = (30, 58, 138, 255)
WHITE = (255, 255, 255, 255)
SS = 4  # supersampling


def arrow(d: ImageDraw.ImageDraw, s: int, y_ratio: float, direction: int) -> None:
    """横向きの矢印を描く。direction: 1=右向き, -1=左向き。"""
    cy = int(s * y_ratio)
    half_h = int(s * 0.075)
    x_lo, x_hi = int(s * 0.20), int(s * 0.80)
    head = int(s * 0.16)
    if direction > 0:
        tip_x, base_x = x_hi, x_hi - head
        tail_x = x_lo
    else:
        tip_x, base_x = x_lo, x_lo + head
        tail_x = x_hi
    # 軸
    d.rectangle([min(tail_x, base_x), cy - half_h // 2,
                 max(tail_x, base_x), cy + half_h // 2], fill=WHITE)
    # 矢頭
    d.polygon([(tip_x, cy),
               (base_x, cy - half_h),
               (base_x, cy + half_h)], fill=WHITE)


def draw(size: int) -> Image.Image:
    s = size * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.18), fill=NAVY)
    arrow(d, s, 0.36, 1)
    arrow(d, s, 0.64, -1)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    out = Path(__file__).resolve().parent
    for size in (16, 32, 48, 128):
        path = out / f"icon{size}.png"
        draw(size).save(path)
        print("wrote", path)


if __name__ == "__main__":
    main()
