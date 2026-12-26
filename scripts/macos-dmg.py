import argparse
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from dmgbuild import build_dmg
from ds_store import DSStore
from mac_alias import Alias


VOLUME = "Rockfox Camp"
APP = f"{VOLUME}.app"
APPLICATIONS = "Applications"
LOCATIONS = {APP: (140, 110), APPLICATIONS: (360, 110)}
WINDOW_BOUNDS = ((160, 160), (500, 240))
BACKGROUND = Path(__file__).resolve().parents[1] / "apps/desktop/dmg-background.svg"


def build(app, image):
    if app.name != APP or not app.is_dir():
        raise ValueError(f"Expected Tauri's {APP} bundle: {app}")
    with TemporaryDirectory(prefix="camp-dmg-background-") as work:
        png = Path(work) / "background.png"
        subprocess.run(["/usr/bin/sips", "-s", "format", "png", BACKGROUND, "--out", png], check=True)
        build_dmg(str(image), VOLUME, settings={
            "format": "UDZO",
            "files": [str(app)],
            "symlinks": {APPLICATIONS: "/Applications"},
            "hide_extensions": [APP],
            "window_rect": WINDOW_BOUNDS,
            "icon_size": 96,
            "icon_locations": LOCATIONS,
            "background": str(png),
        })


def verify(mount):
    visible = {item.name for item in mount.iterdir() if not item.name.startswith(".")}
    if (visible != LOCATIONS.keys() or not (mount / APP).is_dir()
            or os.readlink(mount / APPLICATIONS) != "/Applications"
            or (mount / ".VolumeIcon.icns").exists()):
        raise ValueError("DMG must show only Rockfox Camp and the Applications shortcut")
    with DSStore.open(str(mount / ".DS_Store"), "r") as store:
        (x, y), (width, height) = WINDOW_BOUNDS
        window_bounds = f"{{{{{x}, {y}}}, {{{width}, {height}}}}}"
        positions = {name: store[name]["Iloc"] for name in LOCATIONS}
        if (store["."]["bwsp"]["WindowBounds"] != window_bounds
                or store["."]["icvl"] != (b"type", b"icnv") or positions != LOCATIONS):
            raise ValueError("Incorrect DMG icon view or installation icon positions")
        options = store["."]["icvp"]
        if options["backgroundType"] != 2 or options["arrangeBy"] != "none":
            raise ValueError("DMG must use the drag arrow background and manual icon placement")
        name = Alias.from_bytes(options["backgroundImageAlias"]).target.filename
        if name != ".background.png" or not (mount / name).is_file():
            raise ValueError("DMG drag arrow background is missing or not linked")


parser = argparse.ArgumentParser()
commands = parser.add_subparsers(dest="command", required=True)
builder = commands.add_parser("build")
builder.add_argument("app", type=Path)
builder.add_argument("image", type=Path)
verifier = commands.add_parser("verify")
verifier.add_argument("mount", type=Path)
args = parser.parse_args()
if args.command == "build":
    build(args.app, args.image)
else:
    verify(args.mount)
