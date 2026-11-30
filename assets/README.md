# Silvector Brand & Media Assets

Centralized asset kit for presentations, ads, web surfaces, marketplace listings, and product UI.

## Directory Layout

| Path | Contents |
| :--- | :--- |
| `assets/brand/lockups/` | Logo + wordmark lockups (`silvector-lockup-*` horizontal, stacked, dark/light, transparent & plated) and pure vector wordmark SVGs |
| `assets/brand/icons/` | Square emblem icons (`16`–`1024px`, `master`, `.ico` favicons) in `dark/` and `light/` |
| `assets/brand/ads/` | Ready-to-use ad tiles (`1080x1080`), Open Graph preview (`1200x630`), wide banners (`1200x300`), rounded app/ad icon badges (`512x512`), and social avatars (`400x400`) |
| `assets/brand/stills/` | Hero renders, brushed aluminum / carbon / olive material plates, and concept direction sheets |
| `assets/brand/video/` | Spinning 3D emblem loops (`.mp4`, `.webm`, `.mov` with alpha) and logo mask assembly |
| `assets/brand/silvector-reference/` | Silvector brand book, CSS tokens, typography, and perspective films |
| `assets/brand/archives/` | Original zip bundles (`*.zip`, gitignored) |
| `assets/3d/remote-future/` | 3D source files (`.glb`, `.stl`, build script, textures) |

## Lockup Placement & Brand Tokens

- **Primary Mark:** Woven chartreuse-gold aperture compass (`assets/brand/icons/dark/outrider-logo-512.png`).
- **Wordmark:** `SILVECTOR` in uppercase geometric sans bold (`+12–14` tracking), paired with `AGENTIC COMMERCE CONTROL PLANE` or `FOR MARKETPLACE SELLERS`.
- **Clearspace:** Keep at least `0.5x` emblem diameter clear on all sides; never stretch or recolor the aperture mark.
- **Core Palette:** Carbon Ground `#0C0D0F` · Raised Surface `#141618` · Hairline `#2C2E33` · Warm Ink `#ECEAE4` · Muted `#A8A69E` · Signal Accent `#C6D02A`.

Regenerate lockups and ad assets after any master mark update:

```sh
python3 scripts/generate_brand_lockups.py
```
