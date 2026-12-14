"""Application-level orchestration for four-color printable reliefs."""

from __future__ import annotations

import logging
import math
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from PIL import Image, ImageDraw
from pydantic import ValidationError

from outdoor_maps_plot.elevation import (
    ElevationCancelled,
    ElevationError,
    ElevationProvider,
    ElevationRequest,
    TerrariumElevationProvider,
)
from outdoor_maps_plot.export_3mf import write_3mf
from outdoor_maps_plot.gpx import Route
from outdoor_maps_plot.mesh_validation import MeshValidationError
from outdoor_maps_plot.poster import simplify_line
from outdoor_maps_plot.projection import ModelRoute, prepare_model_route
from outdoor_maps_plot.relief import _water_mask, build_relief_model
from outdoor_maps_plot.relief_options import ReliefConfig
from outdoor_maps_plot.service import (
    CancellationToken,
    ProgressEvent,
    ProgressReporter,
    RenderCancelled,
    RenderResult,
)
from outdoor_maps_plot.water import (
    OpenStreetMapLakeTileProvider,
    WaterCancelled,
    WaterError,
    WaterFeatures,
    WaterProvider,
)

LOGGER = logging.getLogger(__name__)


class ReliefError(ValueError):
    """Raised when a requested relief cannot be generated safely."""


def _simplify_routes(
    segments: tuple[tuple[tuple[float, float], ...], ...],
    config: ReliefConfig,
    token: CancellationToken,
) -> list[list[tuple[float, float]]]:
    """Bound track mesh complexity at a tolerance below the printed line width."""

    tolerance = min(config.track_width_mm / 4, config.mesh_pitch_mm / 2)
    simplified: list[list[tuple[float, float]]] = []
    for segment in segments:
        token.raise_if_cancelled()
        radial: list[tuple[float, float]] = []
        for point in segment:
            if not radial or len(radial) == 1 or math.dist(radial[-1], point) >= tolerance / 2:
                radial.append(point)
        if radial and radial[-1] != segment[-1]:
            radial.append(segment[-1])
        if len(radial) >= 2:
            simplified.append(simplify_line(radial, tolerance, token.raise_if_cancelled))
    return simplified


def _report(
    reporter: ProgressReporter | None,
    phase: str,
    percent: int,
    message: str,
) -> None:
    if reporter is not None:
        reporter(
            ProgressEvent(
                phase=phase,
                percent=percent,
                message=message,
                updated_at=datetime.now(UTC),
            )
        )


@dataclass
class _ReliefInputs:
    """Terrain, water, and route geometry shared by the model and its preview."""

    model_route: ModelRoute
    elevations: Sequence[Sequence[float]]
    water: WaterFeatures
    attribution: str
    warnings: list[str] = field(default_factory=list)


def _load_relief_inputs(
    routes: list[Route],
    cache: Path,
    config: ReliefConfig,
    progress: ProgressReporter | None,
    token: CancellationToken,
    elevation_provider: ElevationProvider | None,
    water_provider: WaterProvider | None,
) -> _ReliefInputs:
    if not routes:
        raise ReliefError("At least one usable route is required")

    segments = [segment for route in routes for segment in route.segments]
    model_route = prepare_model_route(
        segments,
        width_mm=config.width_mm,
        depth_mm=config.depth_mm,
        padding_fraction=config.padding_percent / 100,
    )
    token.raise_if_cancelled()
    _report(progress, "parsing", 10, "Preparing routes")

    request = ElevationRequest.for_model(
        model_route.projection,
        model_route.terrain_bounds_m,
        width_mm=config.width_mm,
        depth_mm=config.depth_mm,
        mesh_pitch_mm=config.mesh_pitch_mm,
    )
    provider = elevation_provider or TerrariumElevationProvider(cache_dir=cache / "elevation")
    _report(progress, "fetching_elevation", 15, "Preparing elevation data")
    elevation = provider.load(request, cancelled=lambda: token.cancelled)
    token.raise_if_cancelled()
    _report(progress, "fetching_elevation", 50, "Elevation data ready")

    mapped_water_provider = water_provider or OpenStreetMapLakeTileProvider(
        cache_dir=cache / "water"
    )
    _report(progress, "fetching_water", 52, "Loading large lakes")
    warnings: list[str] = []
    try:
        water = mapped_water_provider.load(
            model_route.projection,
            model_route.terrain_bounds_m,
            width_mm=config.width_mm,
            depth_mm=config.depth_mm,
            minimum_area_mm2=config.minimum_lake_area_mm2,
            cancelled=lambda: token.cancelled,
            progress=lambda completed, total: _report(
                progress,
                "fetching_water",
                52 + round(5 * completed / total),
                f"Loading large lakes ({completed}/{total})",
            ),
        )
        water_attribution = getattr(
            mapped_water_provider,
            "attribution",
            mapped_water_provider.cache_identity,
        )
        if not water.complete:
            warnings.append(
                "Some OpenStreetMap water tiles were unavailable; water geometry may be incomplete."
            )
    except WaterCancelled:
        raise
    except WaterError as exc:
        LOGGER.warning(
            "Water geometry unavailable; continuing without water: %s",
            exc,
            exc_info=True,
        )
        water = WaterFeatures()
        water_attribution = "Water geometry unavailable during generation"
        warnings.append(
            "OpenStreetMap water was unavailable; the relief was generated without water."
        )
    token.raise_if_cancelled()
    _report(
        progress,
        "fetching_water",
        58,
        "Water geometry ready" if not warnings else warnings[-1],
    )
    attribution = "; ".join(
        (getattr(provider, "attribution", provider.cache_identity), water_attribution)
    )
    return _ReliefInputs(model_route, elevation.values_m, water, attribution, warnings)


@contextmanager
def _relief_errors(destination: Path) -> Iterator[None]:
    """Translate pipeline failures to cancellation or user-safe relief errors."""
    try:
        yield
    except (ElevationCancelled, WaterCancelled) as exc:
        destination.unlink(missing_ok=True)
        raise RenderCancelled("Render cancelled") from exc
    except (RenderCancelled, ReliefError):
        destination.unlink(missing_ok=True)
        raise
    except (
        ElevationError,
        WaterError,
        MeshValidationError,
        ValidationError,
        OSError,
        ValueError,
    ) as exc:
        destination.unlink(missing_ok=True)
        raise ReliefError(str(exc)) from exc


def render_relief(
    routes: list[Route],
    destination: Path,
    cache: Path,
    config: ReliefConfig,
    progress: ProgressReporter | None = None,
    cancellation: CancellationToken | None = None,
    *,
    elevation_provider: ElevationProvider | None = None,
    water_provider: WaterProvider | None = None,
) -> RenderResult:
    """Fetch elevation data and create one validated, four-part 3MF model."""

    token = cancellation or CancellationToken()
    with _relief_errors(destination):
        token.raise_if_cancelled()
        _report(progress, "validating", 2, "Validating 3D relief configuration")
        config = ReliefConfig.model_validate(config)
        inputs = _load_relief_inputs(
            routes, cache, config, progress, token, elevation_provider, water_provider
        )

        _report(progress, "building_mesh", 60, "Building printable terrain")
        route_lines = _simplify_routes(inputs.model_route.segments_mm, config, token)
        model = build_relief_model(inputs.elevations, route_lines, config, inputs.water)
        token.raise_if_cancelled()
        _report(progress, "validating_mesh", 88, "Checking printable geometry")

        _report(progress, "packaging", 92, "Packaging 3MF model")
        write_3mf(model, destination, config, elevation_attribution=inputs.attribution)
        token.raise_if_cancelled()
        result = RenderResult(
            path=destination,
            output_format="3mf",
            media_type="model/3mf",
            size_bytes=destination.stat().st_size,
            warnings=tuple(inputs.warnings),
        )
        _report(progress, "finalizing", 100, "3D relief ready")
        return result


def render_relief_preview(
    routes: list[Route],
    destination: Path,
    cache: Path,
    config: ReliefConfig,
    progress: ProgressReporter | None = None,
    cancellation: CancellationToken | None = None,
    *,
    elevation_provider: ElevationProvider | None = None,
    water_provider: WaterProvider | None = None,
) -> RenderResult:
    """Render a shaded, top-down PNG of the relief in its four print colors."""

    token = cancellation or CancellationToken()
    with _relief_errors(destination):
        token.raise_if_cancelled()
        _report(progress, "validating", 2, "Validating 3D relief configuration")
        config = ReliefConfig.model_validate(config)
        inputs = _load_relief_inputs(
            routes, cache, config, progress, token, elevation_provider, water_provider
        )
        _report(progress, "drawing", 70, "Drawing relief preview")
        route_lines = _simplify_routes(inputs.model_route.segments_mm, config, token)
        image = draw_relief_preview(
            inputs.elevations,
            route_lines,
            inputs.water,
            config,
            cancelled=token.raise_if_cancelled,
        )
        token.raise_if_cancelled()
        image.save(destination, format="PNG", optimize=True)
        result = RenderResult(
            path=destination,
            output_format="png",
            media_type="image/png",
            size_bytes=destination.stat().st_size,
            warnings=tuple(inputs.warnings),
        )
        _report(progress, "finalizing", 100, "Relief preview ready")
        return result


def _rgb(color: str) -> tuple[int, int, int]:
    return int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)


# Shading only: a light from the north-west and a vertical exaggeration that keeps
# a few-centimetre print readable on screen. The model itself is never altered.
_LIGHT = (-1 / math.sqrt(3), 1 / math.sqrt(3), 1 / math.sqrt(3))
_PREVIEW_EXAGGERATION = 4.0


def draw_relief_preview(
    elevations: Sequence[Sequence[float]],
    route_lines_mm: Sequence[Sequence[tuple[float, float]]],
    water: WaterFeatures,
    config: ReliefConfig,
    *,
    long_edge_px: int = 900,
    cancelled: Callable[[], None] | None = None,
) -> Image.Image:
    """Draw terrain bands, water, and track as they will appear from above.

    Elevation rows run south to north, like the relief grid, so the image is
    flipped vertically to put north at the top.
    """

    grid = [[float(value) for value in row] for row in elevations]
    rows, columns = len(grid), len(grid[0]) if grid else 0
    if rows < 2 or columns < 2:
        raise ReliefError("The elevation grid is too small to preview")
    minimum = min(map(min, grid))
    span = max(map(max, grid)) - minimum
    height_scale = config.relief_height_mm / span if span > 0 else 0.0
    cell_width = config.width_mm / (columns - 1)
    cell_depth = config.depth_mm / (rows - 1)
    split = config.terrain_split_percent / 100
    low, high = _rgb(config.low_color), _rgb(config.high_color)

    terrain = Image.new("RGB", (columns, rows))
    pixels = terrain.load()
    for row in range(rows):
        if cancelled is not None and row % 32 == 0:
            cancelled()
        north, south = min(row + 1, rows - 1), max(row - 1, 0)
        for column in range(columns):
            east, west = min(column + 1, columns - 1), max(column - 1, 0)
            scale = height_scale * _PREVIEW_EXAGGERATION
            slope_x = (grid[row][east] - grid[row][west]) * scale / ((east - west) * cell_width)
            slope_y = (
                (grid[north][column] - grid[south][column]) * scale / ((north - south) * cell_depth)
            )
            length = math.sqrt(slope_x * slope_x + slope_y * slope_y + 1)
            shade = max(
                0.0,
                (-slope_x * _LIGHT[0] - slope_y * _LIGHT[1] + _LIGHT[2]) / length,
            )
            level = (grid[row][column] - minimum) / span if span > 0 else 1.0
            base = high if level >= split else low
            factor = 0.5 + 0.65 * shade
            pixels[column, rows - 1 - row] = tuple(
                min(255, round(channel * factor)) for channel in base
            )

    aspect = config.width_mm / config.depth_mm
    if aspect >= 1:
        size = (long_edge_px, max(1, round(long_edge_px / aspect)))
    else:
        size = (max(1, round(long_edge_px * aspect)), long_edge_px)
    image = terrain.resize(size, Image.Resampling.BICUBIC)

    if not water.empty:
        mask_rows = _water_mask(water, rows, columns, config.width_mm, config.depth_mm)
        mask = Image.new("L", (columns - 1, rows - 1))
        mask.putdata([255 if cell else 0 for mask_row in reversed(mask_rows) for cell in mask_row])
        mask = mask.resize(size, Image.Resampling.BILINEAR).point(
            lambda value: 255 if value >= 128 else 0
        )
        image.paste(Image.new("RGB", size, _rgb(config.water_color)), mask=mask)

    oversample = 2
    overlay_size = (size[0] * oversample, size[1] * oversample)
    track = Image.new("RGBA", overlay_size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(track)
    pixels_per_mm = overlay_size[0] / config.width_mm
    line_width = max(3 * oversample, round(config.track_width_mm * pixels_per_mm))
    outline = tuple(round(channel * 0.55) for channel in _rgb(config.track_color))
    for line in route_lines_mm:
        points = [(x * pixels_per_mm, overlay_size[1] - y * pixels_per_mm) for x, y in line]
        if len(points) < 2:
            continue
        draw.line(points, fill=(*outline, 255), width=line_width + 2 * oversample, joint="curve")
    for line in route_lines_mm:
        points = [(x * pixels_per_mm, overlay_size[1] - y * pixels_per_mm) for x, y in line]
        if len(points) >= 2:
            draw.line(
                points, fill=(*_rgb(config.track_color), 255), width=line_width, joint="curve"
            )
    track = track.resize(size, Image.Resampling.LANCZOS)
    image.paste(track, mask=track)
    return image
