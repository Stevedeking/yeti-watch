"""Generate optimised Yeti Watch assets from src/assets/yeti.png.

F-13: the source mascot is 1536x1024 / 2.1 MB, displayed at 38 px and 88 px.
That is ~1.5% of the pixels being used. Everything here is generated at the
size it is actually rendered at.

Run:  python3 tools/make-assets.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src" / "assets" / "yeti.png"
OUT_ASSETS = ROOT / "src" / "assets"
OUT_PUBLIC = ROOT / "public"

BG = (232, 240, 244)      # --bg
INK = (23, 45, 64)        # --ink
MUTED = (84, 103, 117)    # --muted (post-fix)
ACCENT = (244, 123, 53)   # --accent


def content_box(im):
    """Bounding box of the non-transparent pixels (crop away empty margin)."""
    if im.mode != "RGBA":
        im = im.convert("RGBA")
    bbox = im.split()[-1].getbbox()
    return im.crop(bbox) if bbox else im


def square(im, size, bg=None):
    """Fit the subject into a square canvas, centred."""
    im = content_box(im)
    w, h = im.size
    scale = min(size / w, size / h)
    resized = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)

    if bg is None:
        canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        canvas.paste(resized, ((size - resized.width) // 2, (size - resized.height) // 2), resized)
        return canvas

    canvas = Image.new("RGBA", (size, size), bg + (255,))
    canvas.paste(resized, ((size - resized.width) // 2, (size - resized.height) // 2), resized)
    return canvas.convert("RGB")


def main():
    if not SRC.exists():
        raise SystemExit(f"missing source: {SRC}")

    src = Image.open(SRC)
    print(f"source      {src.size[0]}x{src.size[1]}  {SRC.stat().st_size / 1024 / 1024:.2f} MB")

    OUT_ASSETS.mkdir(parents=True, exist_ok=True)
    OUT_PUBLIC.mkdir(parents=True, exist_ok=True)

    # in-page mascot: 88 CSS px, so 192 wide covers 2x displays
    subject = content_box(src)
    w, h = subject.size
    target_w = 192
    target_h = max(1, round(h * (target_w / w)))
    webp = subject.resize((target_w, target_h), Image.LANCZOS)
    webp_path = OUT_ASSETS / "yeti-192.webp"
    webp.save(webp_path, "WEBP", quality=82, method=6, alpha_quality=90)
    print(f"mascot      {target_w}x{target_h}  {webp_path.stat().st_size / 1024:.1f} kB  -> {webp_path.relative_to(ROOT)}")

    # favicon
    fav = square(src, 32)
    fav_path = OUT_PUBLIC / "favicon.png"
    fav.save(fav_path, "PNG", optimize=True)
    print(f"favicon     32x32    {fav_path.stat().st_size / 1024:.1f} kB  -> {fav_path.relative_to(ROOT)}")

    # apple touch icon (no alpha; iOS puts it on a black square otherwise)
    touch = square(src, 180, bg=BG)
    touch_path = OUT_PUBLIC / "apple-touch-icon.png"
    touch.save(touch_path, "PNG", optimize=True)
    print(f"touch icon  180x180  {touch_path.stat().st_size / 1024:.1f} kB  -> {touch_path.relative_to(ROOT)}")

    # OG card 1200x630
    card = Image.new("RGB", (1200, 630), BG)
    d = ImageDraw.Draw(card)

    def font(size, bold=True):
        for name in (
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold
            else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        ):
            try:
                return ImageFont.truetype(name, size)
            except OSError:
                continue
        return ImageFont.load_default()

    mascot = content_box(src)
    mw, mh = mascot.size
    scale = min(340 / mw, 340 / mh)
    mascot = mascot.resize((int(mw * scale), int(mh * scale)), Image.LANCZOS)
    card.paste(mascot, (1200 - mascot.width - 90, (630 - mascot.height) // 2), mascot)

    d.text((90, 150), "SUI / USDC", font=font(78), fill=INK)
    d.text((90, 250), "See the walls. Track the bluffs.", font=font(34, False), fill=MUTED)
    d.text((90, 330), "Wall-sized orders and what happens to them", font=font(26, False), fill=ACCENT)
    d.text((90, 400), "Yeti Watch", font=font(30), fill=INK)

    og_path = OUT_PUBLIC / "og-card.png"
    card.save(og_path, "PNG", optimize=True)
    print(f"og card     1200x630 {og_path.stat().st_size / 1024:.1f} kB  -> {og_path.relative_to(ROOT)}")

    # robots.txt
    robots = OUT_PUBLIC / "robots.txt"
    robots.write_text(
        "User-agent: *\n"
        "Allow: /\n"
        "\n"
        "Sitemap: https://yeti-watch.inkk.workers.dev/sitemap.xml\n"
    )
    print(f"robots.txt           -> {robots.relative_to(ROOT)}")

    total_before = SRC.stat().st_size
    total_after = webp_path.stat().st_size
    saved = (1 - total_after / total_before) * 100
    print(f"\npage weight: {total_before/1024/1024:.2f} MB -> {total_after/1024:.1f} kB  ({saved:.1f}% smaller)")


if __name__ == "__main__":
    main()
