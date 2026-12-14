"""Render the style-gallery thumbnails served by the web interface.

Each thumbnail is a real basemap crop produced by the same tile download and
recoloring code as a poster, with a short sample route drawn in the style's
route color. Run it after adding or changing a style:

    uv run python scripts/generate_style_thumbnails.py

Styles whose provider needs an API key (Stadia, Thunderforest) are skipped
unless the matching environment variable is set; the web interface then draws
a color swatch for them instead.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from PIL import Image, ImageDraw

from outdoor_maps_plot.poster import PosterError, make_basemap, world_pixel
from outdoor_maps_plot.styles import STYLES

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "src" / "outdoor_maps_plot" / "web" / "static" / "styles"
SIZE = (320, 240)
ZOOM = 11
# Lindau, Bregenz, and up the Rhine valley: lake, valley floor, and mountains in
# one small frame, so every style shows water, terrain, and linework.
SAMPLE_ROUTE = [
    (47.5460, 9.6830),
    (47.5205, 9.7180),
    (47.5030, 9.7470),
    (47.4700, 9.7520),
    (47.4380, 9.7480),
    (47.4140, 9.7420),
    (47.3900, 9.7120),
    (47.3660, 9.6870),
]


def _hex(color: str) -> tuple[int, int, int]:
    return int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)


def render_thumbnail(style_id: str, cache: Path) -> Image.Image:
    style = STYLES[style_id]
    basemap_path, bounds = make_basemap(
        SAMPLE_ROUTE,
        SIZE[0] / SIZE[1],
        cache,
        style_id,
        style.provider,
        ZOOM,
        0.12,
        SIZE[0] * 2,
        24,
    )
    left, top, right, bottom = bounds
    scale = 2
    with Image.open(basemap_path) as source:
        image = source.convert("RGB").resize((SIZE[0] * scale, SIZE[1] * scale), Image.LANCZOS)

    def project(point: tuple[float, float]) -> tuple[float, float]:
        x, y = world_pixel(point, ZOOM)
        return (
            (x - left) / (right - left) * image.width,
            (y - top) / (bottom - top) * image.height,
        )

    points = [project(point) for point in SAMPLE_ROUTE]
    draw = ImageDraw.Draw(image)
    draw.line(points, fill=_hex(style.halo), width=9 * scale // 2, joint="curve")
    draw.line(points, fill=_hex(style.route), width=5 * scale // 2, joint="curve")
    for x, y in (points[0], points[-1]):
        radius = 4 * scale
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=_hex(style.route))
    return image.resize(SIZE, Image.LANCZOS)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cache", type=Path, default=ROOT / ".cache" / "outdoor-maps-plot")
    parser.add_argument("styles", nargs="*", help="Style ids to render (default: all)")
    args = parser.parse_args()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for style_id in args.styles or list(STYLES):
        try:
            thumbnail = render_thumbnail(style_id, args.cache)
        except PosterError as exc:
            print(f"skipped {style_id}: {exc}", file=sys.stderr)
            continue
        destination = OUTPUT / f"{style_id}.jpg"
        thumbnail.save(destination, "JPEG", quality=84, optimize=True, progressive=True)
        print(f"wrote {destination.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
