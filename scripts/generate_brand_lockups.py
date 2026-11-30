#!/usr/bin/env python3
"""Generate Outrider logo + wordmark lockups and ad/social icon kits from master brand marks."""
from __future__ import annotations

import pathlib
from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parents[1]
ICONS_DIR = ROOT / "assets" / "brand" / "icons"
LOCKUPS_DIR = ROOT / "assets" / "brand" / "lockups"
ADS_DIR = ROOT / "assets" / "brand" / "ads"

FONT_BOLD = "/Library/Fonts/SF-Compact-Display-Bold.otf"
FONT_SEMIBOLD = "/Library/Fonts/SF-Compact-Display-Semibold.otf"
FONT_MEDIUM = "/Library/Fonts/SF-Compact-Text-Medium.otf"
FONT_REGULAR = "/Library/Fonts/SF-Compact-Text-Regular.otf"

DARK_BG = (12, 13, 15, 255)        # #0C0D0F
DARK_CARD = (20, 22, 24, 255)      # #141618
DARK_LINE = (44, 46, 51, 255)      # #2C2E33
LIGHT_BG = (246, 245, 240, 255)    # #F6F5F0
LIGHT_CARD = (255, 255, 255, 255)
LIGHT_LINE = (218, 216, 208, 255)
FG_LIGHT = (236, 234, 228, 255)    # #ECEAE4
FG_MUTED = (168, 166, 158, 255)    # #A8A69E
FG_DARK = (12, 13, 15, 255)        # #0C0D0F
FG_DARK_MUTED = (90, 93, 100, 255)
ACCENT = (198, 208, 42, 255)       # Outrider chartreuse-gold


def load_trimmed_mark(theme: str, size: int) -> Image.Image:
    src = ICONS_DIR / theme / "outrider-logo-1024.png"
    im = Image.open(src).convert("RGBA")
    bbox = im.getbbox()
    if bbox:
        im = im.crop(bbox)
    im.thumbnail((size, size), Image.Resampling.LANCZOS)
    return im


def draw_tracked_text(
    draw: ImageDraw.ImageDraw,
    xy: tuple[int, int],
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int, int],
    tracking: int = 0,
    anchor_center_x: int | None = None,
) -> tuple[int, int]:
    widths = [draw.textbbox((0, 0), ch, font=font)[2] for ch in text]
    total_w = sum(widths) + tracking * max(0, len(text) - 1)
    bbox = draw.textbbox((0, 0), text, font=font)
    text_h = bbox[3] - bbox[1]
    x = (anchor_center_x - total_w // 2) if anchor_center_x is not None else xy[0]
    y = xy[1] - bbox[1]
    for ch, w in zip(text, widths):
        draw.text((x, y), ch, font=font, fill=fill)
        x += w + tracking
    return total_w, text_h


def make_horizontal_lockup(theme: str, with_bg: bool) -> None:
    w, h = 1600, 420
    bg = (DARK_BG if theme == "dark" else LIGHT_BG) if with_bg else (0, 0, 0, 0)
    fg = FG_LIGHT if theme == "dark" else FG_DARK
    sub = FG_MUTED if theme == "dark" else FG_DARK_MUTED

    canvas = Image.new("RGBA", (w, h), bg)
    draw = ImageDraw.Draw(canvas)
    mark = load_trimmed_mark(theme, 236)

    font_word = ImageFont.truetype(FONT_BOLD, 146)
    font_sub = ImageFont.truetype(FONT_MEDIUM, 28)

    word = "OUTRIDER"
    tracking_word = 14
    widths = [draw.textbbox((0, 0), ch, font=font_word)[2] for ch in word]
    word_w = sum(widths) + tracking_word * (len(word) - 1)
    gap = 64
    group_w = mark.width + gap + word_w
    start_x = (w - group_w) // 2

    mark_y = (h - mark.height) // 2
    canvas.alpha_composite(mark, (start_x, mark_y))

    text_x = start_x + mark.width + gap
    draw_tracked_text(draw, (text_x, 120), word, font_word, fg, tracking=tracking_word)
    draw_tracked_text(
        draw,
        (text_x + 4, 268),
        "AGENTIC COMMERCE CONTROL PLANE",
        font_sub,
        sub,
        tracking=6,
    )

    suffix = f"{theme}-bg" if with_bg else theme
    canvas.save(LOCKUPS_DIR / f"outrider-lockup-horizontal-{suffix}.png")


def make_stacked_lockup(theme: str) -> None:
    w, h = 1000, 1000
    fg = FG_LIGHT if theme == "dark" else FG_DARK
    sub = FG_MUTED if theme == "dark" else FG_DARK_MUTED

    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    mark = load_trimmed_mark(theme, 460)
    canvas.alpha_composite(mark, ((w - mark.width) // 2, 130))

    font_word = ImageFont.truetype(FONT_BOLD, 118)
    font_sub = ImageFont.truetype(FONT_MEDIUM, 24)
    draw_tracked_text(draw, (0, 650), "OUTRIDER", font_word, fg, tracking=14, anchor_center_x=w // 2)
    draw_tracked_text(
        draw,
        (0, 782),
        "AGENTIC COMMERCE CONTROL PLANE",
        font_sub,
        sub,
        tracking=6,
        anchor_center_x=w // 2,
    )
    canvas.save(LOCKUPS_DIR / f"outrider-lockup-stacked-{theme}.png")


def write_wordmark_svgs() -> None:
    for theme, fg, sub in [
        ("dark", "#ECEAE4", "#A8A69E"),
        ("light", "#0C0D0F", "#5A5D64"),
    ]:
        svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 920 180" fill="none">
  <text x="12" y="108" fill="{fg}" font-family="SF Pro Display, SF Compact Display, Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="108" font-weight="700" letter-spacing="14">OUTRIDER</text>
  <text x="18" y="152" fill="{sub}" font-family="SF Pro Text, Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="22" font-weight="500" letter-spacing="6">AGENTIC COMMERCE CONTROL PLANE</text>
</svg>
"""
        (LOCKUPS_DIR / f"outrider-wordmark-{theme}.svg").write_text(svg, encoding="utf-8")


def make_ad_icon_badge(theme: str, size: int = 512) -> None:
    bg = DARK_BG if theme == "dark" else LIGHT_BG
    line = DARK_LINE if theme == "dark" else LIGHT_LINE
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    radius = int(size * 0.22)
    pad = 10
    draw.rounded_rectangle(
        [pad, pad, size - pad, size - pad],
        radius=radius,
        fill=bg,
        outline=line,
        width=4,
    )
    mark = load_trimmed_mark(theme, int(size * 0.66))
    canvas.alpha_composite(mark, ((size - mark.width) // 2, (size - mark.height) // 2))
    canvas.save(ADS_DIR / f"outrider-ad-icon-badge-{size}-{theme}.png")


def make_avatar(theme: str = "dark", size: int = 400) -> None:
    bg = DARK_BG if theme == "dark" else LIGHT_BG
    canvas = Image.new("RGBA", (size, size), bg)
    mark = load_trimmed_mark(theme, int(size * 0.68))
    canvas.alpha_composite(mark, ((size - mark.width) // 2, (size - mark.height) // 2))
    canvas.save(ADS_DIR / f"outrider-avatar-{size}-{theme}.png")


def make_square_ad(theme: str) -> None:
    w, h = 1080, 1080
    bg = DARK_BG if theme == "dark" else LIGHT_BG
    card = DARK_CARD if theme == "dark" else LIGHT_CARD
    line = DARK_LINE if theme == "dark" else LIGHT_LINE
    fg = FG_LIGHT if theme == "dark" else FG_DARK
    muted = FG_MUTED if theme == "dark" else FG_DARK_MUTED

    canvas = Image.new("RGBA", (w, h), bg)
    draw = ImageDraw.Draw(canvas)

    # Outer architectural frame
    draw.rounded_rectangle([44, 44, w - 44, h - 44], radius=36, fill=card, outline=line, width=2)
    draw.rectangle([96, 96, 224, 100], fill=ACCENT)

    mark = load_trimmed_mark(theme, 260)
    canvas.alpha_composite(mark, (96, 148))

    font_word = ImageFont.truetype(FONT_BOLD, 88)
    font_kicker = ImageFont.truetype(FONT_MEDIUM, 24)
    font_head = ImageFont.truetype(FONT_SEMIBOLD, 66)
    font_sub = ImageFont.truetype(FONT_REGULAR, 29)

    draw_tracked_text(draw, (396, 206), "OUTRIDER", font_word, fg, tracking=10)
    draw_tracked_text(draw, (400, 304), "MARKETPLACE SELLER CONTROL PLANE", font_kicker, muted, tracking=4)

    draw.line([(96, 476), (w - 96, 476)], fill=line, width=2)

    draw.text((96, 536), "See every AI shopping agent.", font=font_head, fill=fg)
    draw.text((96, 624), "Protect every margin floor.", font=font_head, fill=fg)

    draw.text(
        (96, 760),
        "VPC Network Proxy IPS  ·  Drop-in Marketplace Seller SDK",
        font=font_sub,
        fill=muted,
    )
    draw.text(
        (96, 822),
        "Real wire inspection  ·  Agent fingerprinting  ·  Signed passes",
        font=font_sub,
        fill=muted,
    )

    draw.line([(96, 932), (w - 96, 932)], fill=line, width=2)
    draw_tracked_text(draw, (96, 962), "LOCAL-FIRST  ·  ZERO-CODE VPC OR 3-LINE SDK", font_kicker, ACCENT if theme == "dark" else fg, tracking=5)
    canvas.save(ADS_DIR / f"outrider-ad-square-1080-{theme}.png")


def make_og_card(theme: str = "dark") -> None:
    w, h = 1200, 630
    bg = DARK_BG if theme == "dark" else LIGHT_BG
    card = DARK_CARD if theme == "dark" else LIGHT_CARD
    line = DARK_LINE if theme == "dark" else LIGHT_LINE
    fg = FG_LIGHT if theme == "dark" else FG_DARK
    muted = FG_MUTED if theme == "dark" else FG_DARK_MUTED

    canvas = Image.new("RGBA", (w, h), bg)
    draw = ImageDraw.Draw(canvas)
    draw.rounded_rectangle([32, 32, w - 32, h - 32], radius=28, fill=card, outline=line, width=2)
    draw.rectangle([80, 80, 196, 84], fill=ACCENT)

    mark = load_trimmed_mark(theme, 250)
    canvas.alpha_composite(mark, (w - 340, (h - mark.height) // 2))

    font_word = ImageFont.truetype(FONT_BOLD, 74)
    font_kicker = ImageFont.truetype(FONT_MEDIUM, 22)
    font_head = ImageFont.truetype(FONT_SEMIBOLD, 46)
    font_sub = ImageFont.truetype(FONT_REGULAR, 28)

    draw_tracked_text(draw, (80, 118), "OUTRIDER", font_word, fg, tracking=10)
    draw_tracked_text(draw, (84, 206), "FOR MARKETPLACE SELLERS", font_kicker, ACCENT, tracking=5)

    draw.text((80, 276), "IPS + SDK for Agentic Commerce", font=font_head, fill=fg)
    draw.text((80, 356), "Fingerprint AI shopping agents across live wire traffic", font=font_sub, fill=muted)
    draw.text((80, 398), "or a 3-line seller SDK. Enforce floors & signed passes.", font=font_sub, fill=muted)

    draw.line([(80, 496), (780, 496)], fill=line, width=2)
    draw_tracked_text(draw, (80, 524), "SHAPE 1: VPC PROXY IPS   ·   SHAPE 2: SELLER SDK", font_kicker, muted, tracking=4)
    canvas.save(ADS_DIR / f"outrider-social-og-1200x630-{theme}.png")


def make_banner(theme: str = "dark") -> None:
    w, h = 1200, 300
    bg = DARK_BG if theme == "dark" else LIGHT_BG
    line = DARK_LINE if theme == "dark" else LIGHT_LINE
    fg = FG_LIGHT if theme == "dark" else FG_DARK
    muted = FG_MUTED if theme == "dark" else FG_DARK_MUTED

    canvas = Image.new("RGBA", (w, h), bg)
    draw = ImageDraw.Draw(canvas)
    draw.rectangle([0, 0, w, 4], fill=ACCENT)
    draw.rectangle([0, h - 2, w, h], fill=line)

    mark = load_trimmed_mark(theme, 168)
    canvas.alpha_composite(mark, (72, (h - mark.height) // 2))

    font_word = ImageFont.truetype(FONT_BOLD, 92)
    font_sub = ImageFont.truetype(FONT_MEDIUM, 24)
    draw_tracked_text(draw, (286, 78), "OUTRIDER", font_word, fg, tracking=12)
    draw_tracked_text(
        draw,
        (290, 186),
        "NETWORK IPS + SELLER SDK FOR AGENTIC COMMERCE",
        font_sub,
        muted,
        tracking=5,
    )
    canvas.save(ADS_DIR / f"outrider-ad-banner-1200x300-{theme}.png")


def main() -> None:
    LOCKUPS_DIR.mkdir(parents=True, exist_ok=True)
    ADS_DIR.mkdir(parents=True, exist_ok=True)

    for theme in ("dark", "light"):
        make_horizontal_lockup(theme, with_bg=False)
        make_horizontal_lockup(theme, with_bg=True)
        make_stacked_lockup(theme)
        make_ad_icon_badge(theme, 512)
        make_square_ad(theme)

    write_wordmark_svgs()
    make_avatar("dark", 400)
    make_avatar("light", 400)
    make_og_card("dark")
    make_banner("dark")
    print("[brand] Generated lockups and ad assets:")
    for d in (LOCKUPS_DIR, ADS_DIR):
        for p in sorted(d.iterdir()):
            print(" ", p.relative_to(ROOT))


if __name__ == "__main__":
    main()
