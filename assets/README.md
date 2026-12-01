# Silvector Brand & Media Assets

Centralized brand kit for presentations, ads, web surfaces, marketplace listings, and product UI.

## Directory Layout

| Path | Contents |
| :--- | :--- |
| `assets/brand/lockups/` | Logo + wordmark lockups (`silvector-lockup-*` horizontal, stacked, dark/light, transparent & plated) and pure vector wordmark SVGs |
| `assets/brand/icons/` | Square emblem icons (`16`–`1024px`, `master`, `.ico` favicons) in `dark/` and `light/` |
| `assets/brand/ads/` | Ready-to-use ad tiles (`1080×1080`), Open Graph preview (`1200×630`), wide banners (`1200×300`), rounded app/ad icon badges (`512×512`), and social avatars (`400×400`) |
| `assets/brand/stills/` | Hero renders and brushed aluminum / carbon / olive material plates |
| `assets/brand/video/` | Spinning 3D emblem loops (`.mp4`, `.webm`, `.mov` with alpha) and logo mask assembly |

## Brand Tokens

- **Primary Mark:** Woven chartreuse-gold aperture compass (`assets/brand/icons/dark/silvector-logo-512.png`).
- **Wordmark:** `SILVECTOR` in uppercase geometric sans bold (`+12–14` tracking).
- **Core Palette:** Carbon Ground `#0C0D0F` · Raised Surface `#141618` · Hairline `#2C2E33` · Warm Ink `#ECEAE4` · Muted `#A8A69E` · Signal Accent `#C6D02A`.

Regenerate lockups and ad assets after any master mark update:

```sh
python3 scripts/generate_brand_lockups.py
```
