"""Validated configuration for printable 3D relief models."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from outdoor_maps_plot.options import Preset

HEX_COLOR_PATTERN = re.compile(r"#[0-9A-Fa-f]{6}")


class ReliefConfig(BaseModel):
    """Configuration shared by relief geometry and export adapters.

    The X/Y limits deliberately match the requested 256 mm build plate.  A
    printer-specific margin is left to the caller; the safer defaults are
    240 mm in both directions.
    """

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    width_mm: float = Field(default=240.0, gt=0, le=256)
    depth_mm: float = Field(default=240.0, gt=0, le=256)
    base_thickness_mm: float = Field(default=2.4, gt=0, le=50)
    relief_height_mm: float = Field(default=18.0, gt=0, le=200)
    track_width_mm: float = Field(default=1.6, gt=0, le=25)
    track_height_mm: float = Field(default=0.8, gt=0, le=25)
    water_height_mm: float = Field(default=0.4, gt=0, le=5)
    minimum_lake_area_mm2: float = Field(default=9.0, gt=0, le=10_000)
    mesh_pitch_mm: float = Field(default=0.8, gt=0, le=10)
    padding_percent: float = Field(default=6.0, ge=0, le=50)
    terrain_split_percent: float = Field(default=50.0, gt=0, lt=100)

    low_color: str = "#4D6B50"
    high_color: str = "#8B5A2B"
    water_color: str = "#2F75B5"
    track_color: str = "#E4431B"
    output_format: Literal["3mf"] = "3mf"

    @field_validator("low_color", "high_color", "water_color", "track_color")
    @classmethod
    def validate_color(cls, value: str) -> str:
        if not HEX_COLOR_PATTERN.fullmatch(value):
            raise ValueError("use a six-digit hexadecimal color such as #E4431B")
        return value.upper()

    @model_validator(mode="after")
    def validate_distinct_colors(self) -> ReliefConfig:
        if len(set(self.colors)) != 4:
            raise ValueError("low terrain, high terrain, water, and track colors must be distinct")
        return self

    @property
    def colors(self) -> tuple[str, str, str, str]:
        """Return the four materials in terrain-low, terrain-high, water, track order."""

        return self.low_color, self.high_color, self.water_color, self.track_color


RELIEF_PRESETS: dict[str, Preset] = {
    "desk": Preset(
        "Desk piece",
        "Balanced height, quick to slice.",
        {
            "relief_height_mm": 18.0,
            "track_height_mm": 0.8,
            "track_width_mm": 1.6,
            "mesh_pitch_mm": 0.8,
        },
    ),
    "dramatic": Preset(
        "Dramatic",
        "Taller terrain that suits gentle landscapes.",
        {
            "relief_height_mm": 30.0,
            "track_height_mm": 1.0,
            "track_width_mm": 1.8,
            "mesh_pitch_mm": 0.8,
        },
    ),
    "fine": Preset(
        "Fine detail",
        "Denser mesh and a slimmer track. Slower to generate.",
        {
            "relief_height_mm": 18.0,
            "track_height_mm": 0.6,
            "track_width_mm": 1.2,
            "mesh_pitch_mm": 0.6,
        },
    ),
}
