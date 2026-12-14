"""Structural checks for the server-rendered, dependency-free web interface."""

from __future__ import annotations

import re
from html.parser import HTMLParser
from pathlib import Path

from outdoor_maps_plot.options import PosterConfig
from outdoor_maps_plot.relief_options import ReliefConfig
from outdoor_maps_plot.styles import STYLES

WEB_ROOT = Path(__file__).parents[2] / "src" / "outdoor_maps_plot" / "web"
TEMPLATES = WEB_ROOT / "templates"
STATIC = WEB_ROOT / "static"
SCRIPTS = STATIC / "js"


class MarkupInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: list[str] = []
        self.labels: list[str] = []
        self.controls: dict[str, str] = {}
        self.modules: list[str] = []
        self.scripts: list[str] = []
        self.stylesheets: list[str] = []
        self.images: list[str] = []
        self.form_controls: dict[str, set[str]] = {}
        self._form_stack: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        if element_id := attributes.get("id"):
            self.ids.append(element_id)
        if tag == "form" and element_id:
            self._form_stack.append(element_id)
        if tag == "label" and (target := attributes.get("for")):
            self.labels.append(target)
        if tag in {"input", "select", "textarea"}:
            if control_id := attributes.get("id"):
                self.controls[control_id] = tag
            owner = attributes.get("form") or (self._form_stack[-1] if self._form_stack else None)
            if owner and (name := attributes.get("name")):
                self.form_controls.setdefault(owner, set()).add(name)
        if tag == "script" and (source := attributes.get("src")):
            (self.modules if attributes.get("type") == "module" else self.scripts).append(source)
        if (
            tag == "link"
            and attributes.get("rel") == "stylesheet"
            and (href := attributes.get("href"))
        ):
            self.stylesheets.append(href)
        if tag == "img" and (source := attributes.get("src")):
            self.images.append(source)

    def handle_endtag(self, tag: str) -> None:
        if tag == "form" and self._form_stack:
            self._form_stack.pop()


def render_index() -> str:
    include_pattern = re.compile(r'{%\s*include\s+"([^"]+)"\s*%}')

    def expand(text: str) -> str:
        return include_pattern.sub(
            lambda match: expand((TEMPLATES / match.group(1)).read_text(encoding="utf-8")),
            text,
        )

    return expand((TEMPLATES / "index.html").read_text(encoding="utf-8"))


def inspect() -> MarkupInspector:
    inspector = MarkupInspector()
    inspector.feed(render_index())
    return inspector


def javascript() -> str:
    return "\n".join(path.read_text(encoding="utf-8") for path in sorted(SCRIPTS.glob("*.js")))


def test_index_has_unique_ids_and_programmatic_labels() -> None:
    inspector = inspect()

    assert len(inspector.ids) == len(set(inspector.ids))
    assert set(inspector.labels) <= set(inspector.controls)
    assert any(source.startswith("/static/theme.js?v=") for source in inspector.scripts)
    assert any(source.startswith("/static/js/main.js?v=") for source in inspector.modules)
    assert any(source.startswith("/static/app.css?v=") for source in inspector.stylesheets)


def test_every_poster_config_field_has_a_control_or_derivation() -> None:
    poster_controls = inspect().form_controls["poster-form"]
    settings_script = (SCRIPTS / "settings.js").read_text(encoding="utf-8")
    # Fields shown as friendlier interface controls and translated in collectConfig.
    derived = {"paper_size", "route_color", "route_color_mode", "route_order"}

    for name in PosterConfig.model_fields:
        if name in derived:
            assert f"values.{name} =" in settings_script, name
        elif name == "style_name":
            assert 'name: "style_name"' in settings_script
        else:
            assert name in poster_controls, name


def test_every_relief_config_field_has_a_control() -> None:
    relief_controls = inspect().form_controls["relief-form"]
    html = render_index()

    for name in ReliefConfig.model_fields:
        if name == "output_format":
            assert 'output_format: "3mf"' in (SCRIPTS / "settings.js").read_text(encoding="utf-8")
        else:
            assert name in relief_controls, name
    relief_form = html[html.index('id="relief-form"') :]
    assert relief_form.count('type="color"') == 4
    assert 'name="width_mm" type="number" min="1" max="256"' in html


def test_ui_has_no_runtime_cdn_and_supports_documented_workflow() -> None:
    html = render_index()
    scripts = javascript()

    assert "https://" not in html
    assert "http://" not in html
    assert re.search(r"https?://", scripts.replace("http://www.w3.org/2000/svg", "")) is None
    assert 'api("/api/config")' in scripts
    assert 'api("/api/uploads"' in scripts
    assert 'api("/api/renders"' in scripts
    assert "EventSource" in scripts
    assert "setInterval" in scripts
    assert 'mode: "preview"' in scripts
    assert 'mode: "final"' in scripts
    assert "route_sequence:" in scripts
    assert 'accept=".gpx,.fit,application/gpx+xml,application/vnd.ant.fit"' in html
    assert 'name="product_kind" value="poster"' in html
    assert 'name="product_kind" value="relief"' in html


def test_settings_persist_in_the_browser() -> None:
    settings_script = (SCRIPTS / "settings.js").read_text(encoding="utf-8")

    assert "localStorage.setItem(" in settings_script
    assert "localStorage.getItem(" in settings_script


def test_static_images_exist_for_styles_and_examples() -> None:
    for source in inspect().images:
        path = STATIC / source.removeprefix("/static/").split("?")[0]
        assert path.is_file(), source
    keyless = [name for name, style in STYLES.items() if style.provider in {"opentopo", "esri"}]
    for name in keyless:
        assert (STATIC / "styles" / f"{name}.jpg").is_file(), name


def test_ui_supports_persistent_light_and_dark_themes() -> None:
    html = render_index()
    stylesheet = (STATIC / "app.css").read_text(encoding="utf-8")
    theme_javascript = (STATIC / "theme.js").read_text(encoding="utf-8")

    assert 'id="theme-toggle"' in html
    assert 'content="light dark"' in html
    assert ':root[data-theme="dark"]' in stylesheet
    assert "prefers-color-scheme: dark" in theme_javascript


def test_interface_text_is_at_least_twelve_pixels() -> None:
    stylesheet = (STATIC / "app.css").read_text(encoding="utf-8")
    sizes = [int(size) for size in re.findall(r"font-size:\s*(\d+)px", stylesheet)]

    assert sizes
    assert min(sizes) >= 12
