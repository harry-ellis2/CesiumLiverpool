"""Builds the photographic tree textures in assets/models/trees/ from CC0 ambientCG sets.

    python tools/build-tree-textures.py <folder with the unpacked ambientCG sets>

Needs Pillow and numpy (pip install pillow numpy). The folder must hold the
unpacked downloads listed in SETS / BARKS below (e.g. LeafSet029_2K-JPG/ with
LeafSet029_2K-JPG_Color.jpg and _Opacity.jpg), from https://ambientcg.com (CC0).

Leaves: every leaf is cut out of its atlas (connected components of the opacity
mask), turned stalk-down along its long axis, then leafy twig clusters are
painted: leaves fanned along a drawn twig at random sizes, angles and shades,
leaves further back darker (self-shadowing). Four cluster variants per species
go into one 1024 x 1024 RGBA atlas (2 x 2). Colour is bled into the transparent
area so mip levels don't get dark fringes.

Output: leaves_<species>.png, bark_<species>.jpg in assets/models/trees/.
tools/build-tree-models.mjs then builds the meshes that use them.
"""

import math
import os
import random
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "assets", "models", "trees")

# species -> (leaf set, leaf length in px on a 512 px cluster (a card is ~1.5 m), leaves per cluster, twig colour, style)
SETS = {
    "plane": ("LeafSet029_2K-JPG", 76, 66, (78, 64, 48), "broad"),
    "lime": ("LeafSet024_2K-JPG", 60, 92, (70, 58, 44), "broad"),
    "sycamore": ("LeafSet022_2K-JPG", 62, 86, (72, 60, 46), "broad"),
    "oak": ("LeafSet016_2K-JPG", 58, 94, (74, 62, 48), "broad"),
    "birch": ("LeafSet004_2K-JPG", 42, 120, (60, 48, 40), "fine"),
    "cherry": ("LeafSet005_2K-JPG", 54, 96, (86, 52, 44), "broad"),
    "pine": ("LeafSet019_2K-JPG", 230, 16, (92, 66, 46), "needle"),
}
# Mean colour (sRGB) each species' foliage is graded to, so the sets (shot under
# different light) sit together: soft summer greens, birch light, pine blue-dark.
GRADE = {
    "plane": (86, 108, 42),
    "lime": (88, 110, 46),
    "sycamore": (82, 104, 42),
    "oak": (88, 106, 40),
    "birch": (98, 118, 46),
    "cherry": (80, 98, 46),
    "pine": (62, 80, 52),
}
BARKS = {
    "plane": "Bark009_1K-JPG",
    "lime": "Bark004_1K-JPG",
    "oak": "Bark001_1K-JPG",
    "cherry": "Bark014_1K-JPG",
    "birch": "Bark007_1K-JPG",
    "pine": "Bark012_1K-JPG",
}


def components(mask, min_px):
    """Bounding boxes of the 4-connected True regions of a small bool mask."""
    h, w = mask.shape
    lab = np.zeros((h, w), np.int32)
    boxes = []
    n = 0
    for y0 in range(h):
        row = mask[y0]
        for x0 in np.nonzero(row & (lab[y0] == 0))[0]:
            if lab[y0, x0]:
                continue
            n += 1
            stack = [(y0, x0)]
            lab[y0, x0] = n
            xs0 = xs1 = x0
            ys0 = ys1 = y0
            cnt = 0
            while stack:
                y, x = stack.pop()
                cnt += 1
                xs0, xs1, ys0, ys1 = min(xs0, x), max(xs1, x), min(ys0, y), max(ys1, y)
                for yy, xx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                    if 0 <= yy < h and 0 <= xx < w and mask[yy, xx] and not lab[yy, xx]:
                        lab[yy, xx] = n
                        stack.append((yy, xx))
            if cnt >= min_px:
                boxes.append((xs0, ys0, xs1 + 1, ys1 + 1))
    return boxes


def cut_leaves(folder):
    color = Image.open(os.path.join(folder, f"{os.path.basename(folder)}_Color.jpg")).convert("RGB")
    alpha = Image.open(os.path.join(folder, f"{os.path.basename(folder)}_Opacity.jpg")).convert("L")
    W, H = color.size
    s = 4
    small = np.asarray(alpha.resize((W // s, H // s))) > 110
    leaves = []
    for x0, y0, x1, y1 in components(small, 60):
        box = (max(0, x0 * s - 6), max(0, y0 * s - 6), min(W, x1 * s + 6), min(H, y1 * s + 6))
        rgba = color.crop(box).convert("RGBA")
        rgba.putalpha(alpha.crop(box))
        a = np.asarray(rgba)[:, :, 3].astype(np.float32) / 255
        ys, xs = np.nonzero(a > 0.5)
        if len(xs) < 50:
            continue
        # long axis -> vertical
        cx, cy = xs.mean(), ys.mean()
        cov = np.cov(np.stack([xs - cx, ys - cy]))
        ev, evec = np.linalg.eigh(cov)
        vx, vy = evec[:, 1]
        ang = math.degrees(math.atan2(vy, vx)) - 90  # rotate long axis to vertical
        rgba = rgba.rotate(ang, resample=Image.BICUBIC, expand=True)
        rgba = rgba.crop(rgba.getbbox())
        a = np.asarray(rgba)[:, :, 3] > 128
        h = a.shape[0]
        # the stalk end is the narrower one: put it at the bottom
        top = a[: max(1, h // 7)].sum()
        bot = a[-max(1, h // 7):].sum()
        if top < bot:
            rgba = rgba.rotate(180)
        px = np.asarray(rgba).astype(np.float32)
        m = px[:, :, 3] > 128
        r, g, b = (px[:, :, i][m].mean() for i in range(3))
        leaves.append((g / max(r, 1), rgba))
    # summer leaves only: drop the yellow / brown ones (keep at least the three greenest)
    leaves.sort(key=lambda t: -t[0])
    green = [lf for q, lf in leaves if q > 1.12]
    return green if len(green) >= 3 else [lf for q, lf in leaves[:3]]


def shade(img, k, hue):
    """Scale brightness by k and nudge towards warmer / cooler green by hue (-1..1)."""
    arr = np.asarray(img).astype(np.float32)
    rgb = arr[:, :, :3] * k
    rgb[:, :, 0] *= 1 + 0.10 * hue
    rgb[:, :, 2] *= 1 - 0.12 * hue
    arr[:, :, :3] = np.clip(rgb, 0, 255)
    return Image.fromarray(arr.astype(np.uint8), "RGBA")


def paste_rot(canvas, leaf, x, y, length, angle_deg, k, hue):
    """Paste a stalk-down leaf with its stalk at (x, y), pointing angle_deg (0 = up)."""
    sc = length / leaf.size[1]
    lf = leaf.resize((max(2, int(leaf.size[0] * sc)), max(2, int(leaf.size[1] * sc))), Image.LANCZOS)
    lf = shade(lf, k, hue)
    # pivot = bottom centre
    w, h = lf.size
    pad = Image.new("RGBA", (w, h * 2), (0, 0, 0, 0))
    pad.paste(lf, (0, 0))
    r = pad.rotate(-angle_deg, resample=Image.BICUBIC, expand=True)
    ox, oy = int(x - r.size[0] / 2), int(y - r.size[1] / 2)
    bb = r.getbbox()
    if not bb or ox + bb[0] < 3 or oy + bb[1] < 3 or ox + bb[2] > canvas.size[0] - 3 or oy + bb[3] > canvas.size[1] - 3:
        return False  # would be cut off at the card edge
    canvas.alpha_composite(r, (ox, oy))
    return True


def cluster(leaves, size, length, count, twig_rgb, style, rng):
    c = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(c)
    # main twig from bottom centre, curving
    pts = []
    x, y = size * 0.5 + rng.uniform(-20, 20), size * 0.98
    ang = rng.uniform(-12, 12)
    steps = 14
    for i in range(steps + 1):
        pts.append((x, y))
        ang += rng.uniform(-9, 9)
        x += math.sin(math.radians(ang)) * size * 0.85 / steps
        y -= math.cos(math.radians(ang)) * size * 0.85 / steps
    tw = max(2, int(size / 110))
    d.line(pts, fill=twig_rgb + (255,), width=tw + 1, joint="curve")
    # side twigs
    sides = []
    for i in range(2, steps, 1 if style != "needle" else 2):
        px, py = pts[i]
        side = rng.choice((-1, 1))
        a = math.radians(rng.uniform(30, 60) * side)
        L = size * rng.uniform(0.24, 0.40) * (1 - i / steps * 0.45)
        ex, ey = px + math.sin(a) * L, py - math.cos(a) * L
        d.line([(px, py), (ex, ey)], fill=twig_rgb + (255,), width=max(1, tw - 1))
        sides.append(((px, py), (ex, ey), math.degrees(a)))
    # leaf attachment points: along the twigs; back leaves first (darker)
    spots = []
    for i in range(2, steps + 1):
        spots.append((pts[i], rng.choice((-1, 1)) * rng.uniform(25, 70)))
    for (p0, p1, a) in sides:
        for j in range(8):
            t = 0.25 + 0.75 * j / 7
            jx, jy = rng.uniform(-0.2, 0.2) * length, rng.uniform(-0.2, 0.2) * length
            spots.append(((p0[0] + (p1[0] - p0[0]) * t + jx, p0[1] + (p1[1] - p0[1]) * t + jy), a + rng.uniform(-35, 35)))
    rng.shuffle(spots)
    spots = (spots * 3)[:count]
    for n, ((sx, sy), a) in enumerate(spots):
        depth = n / max(1, count - 1)  # 0 = back, 1 = front
        k = 0.58 + 0.42 * depth + rng.uniform(-0.08, 0.08)
        leaf = rng.choice(leaves)
        L = length * rng.uniform(0.75, 1.15)
        if style == "needle":
            a = rng.uniform(-50, 50)
            L = length * rng.uniform(0.7, 1.0)
        hue = rng.uniform(-1, 1)
        for shrink in (1.0, 0.8, 0.62):
            if paste_rot(c, leaf, sx, sy, L * shrink, a, k, hue):
                break
    return c


def grade(img, target):
    """Scale each channel (in linear light) so the opaque pixels average `target`."""
    a = np.asarray(img).astype(np.float32)
    m = a[:, :, 3] > 100
    lin = (a[:, :, :3] / 255) ** 2.2
    mean = lin[m].mean(0)
    gain = ((np.array(target, np.float32) / 255) ** 2.2) / np.maximum(mean, 1e-4)
    a[:, :, :3] = np.clip((lin * gain) ** (1 / 2.2) * 255, 0, 255)
    return Image.fromarray(a.astype(np.uint8), "RGBA")


def bleed(img):
    """Fill transparent pixels with the colour of nearby opaque ones (keeps alpha)."""
    a = img.getchannel("A")
    rgb = img.convert("RGB")
    base = Image.new("RGB", img.size, (0, 0, 0))
    acc = np.zeros((img.size[1], img.size[0], 3), np.float32)
    wsum = np.zeros((img.size[1], img.size[0], 1), np.float32)
    m = (np.asarray(a) > 100).astype(np.float32)[:, :, None]
    col = np.asarray(rgb).astype(np.float32) * m
    for r in (2, 6, 16, 40):
        bc = np.asarray(Image.fromarray(col.astype(np.uint8)).filter(ImageFilter.GaussianBlur(r))).astype(np.float32)
        bm = np.asarray(Image.fromarray((m[:, :, 0] * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(r))).astype(np.float32)[:, :, None] / 255
        fill = wsum == 0
        good = (bm > 0.02) & fill
        acc = np.where(good, bc / np.maximum(bm, 1e-3), acc)
        wsum = np.where(good, 1, wsum)
    out = np.where(m > 0, np.asarray(rgb).astype(np.float32), np.where(wsum > 0, acc, np.asarray(rgb).astype(np.float32).mean((0, 1))))
    res = Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGB").convert("RGBA")
    res.putalpha(a)
    return res


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src = sys.argv[1]
    os.makedirs(OUT, exist_ok=True)
    for sp, (folder, length, count, twig, style) in SETS.items():
        leaves = cut_leaves(os.path.join(src, folder))
        print(f"{sp}: {len(leaves)} leaves from {folder}")
        rng = random.Random(sum(map(ord, sp)) * 7919)  # stable across runs
        atlas = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
        for k in range(4):
            cl = cluster(leaves, 512, length, count, twig, style, rng)
            atlas.alpha_composite(cl, ((k % 2) * 512, (k // 2) * 512))
        bleed(grade(atlas, GRADE[sp])).save(os.path.join(OUT, f"leaves_{sp}.png"), optimize=True)
    for sp, folder in BARKS.items():
        im = Image.open(os.path.join(src, folder, f"{folder}_Color.jpg")).convert("RGB").resize((512, 512), Image.LANCZOS)
        im.save(os.path.join(OUT, f"bark_{sp}.jpg"), quality=86)
        print(f"bark_{sp}.jpg from {folder}")


if __name__ == "__main__":
    main()
