"""Build map-data.json using Shapely 2.1+ and a map-build.json configuration.

The Three Kingdoms snapshots and Natural Earth ZIPs are available in the
workspace for an offline build. For other configurations, supply missing
snapshots with --exported-snapshots or let Node.js run the pinned Jiangshan
exporter from a temporary public GitHub checkout.
"""

import argparse
import json
import struct
import subprocess
import tempfile
import urllib.request
from pathlib import Path
from zipfile import ZipFile

from shapely import make_valid
from shapely.geometry import LineString, Polygon, box, shape

SOURCE = Path(__file__).resolve().parent
DEFAULT_CONFIG = SOURCE / "data" / "three-kingdoms" / "map" / "map-build.json"


def zipped_shape_parts(path, bounds):
    with ZipFile(path) as archive:
        filename = next(name for name in archive.namelist() if name.endswith(".shp"))
        data = archive.read(filename)
    west, south, east, north = bounds
    offset = 100
    while offset < len(data):
        _, words = struct.unpack_from(">2i", data, offset)
        record = offset + 8
        offset = record + words * 2
        if words * 2 < 44:
            continue
        x_min, y_min, x_max, y_max, part_count, point_count = struct.unpack_from(
            "<4d2i", data, record + 4
        )
        if x_max < west or x_min > east or y_max < south or y_min > north:
            continue
        starts = struct.unpack_from(f"<{part_count}i", data, record + 44) + (point_count,)
        point_start = record + 44 + 4 * part_count
        points = list(struct.iter_unpack("<2d", data[point_start:point_start + point_count * 16]))
        yield [points[start:end] for start, end in zip(starts, starts[1:])]


def geometry_parts(geometry, wanted):
    if geometry.is_empty:
        return
    if geometry.geom_type == wanted:
        yield geometry
    elif hasattr(geometry, "geoms"):
        for part in geometry.geoms:
            yield from geometry_parts(part, wanted)


def flat_coordinates(points):
    return [round(value, 4) for point in points for value in point[:2]]


def rings(geometry):
    for poly in geometry_parts(geometry, "Polygon"):
        yield flat_coordinates(poly.exterior.coords)
        for hole in poly.interiors:
            yield flat_coordinates(hole.coords)


def clipped_land(path, view):
    for parts in zipped_shape_parts(path, view.bounds):
        # ESRI rings are clockwise for exteriors and counterclockwise for holes.
        shells, holes = [], []
        for coords in parts:
            if len(coords) < 4:
                continue
            signed_area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(coords, coords[1:]))
            if signed_area < 0:
                shells.append((coords, Polygon(coords)))
            else:
                holes.append(coords)

        for coords, shell in shells:
            contained = [hole for hole in holes if shell.covers(Polygon(hole))]
            land = Polygon(coords, contained)
            if not land.is_valid:
                land = make_valid(land)
            yield from rings(land.intersection(view))


def clipped_lines(path, view):
    for parts in zipped_shape_parts(path, view.bounds):
        for coords in parts:
            if len(coords) >= 2:
                result = LineString(coords).intersection(view)
                for line in geometry_parts(result, "LineString"):
                    yield flat_coordinates(line.coords)


def read_stage(path, stage, view, polities, atlas_base):
    start, end, snapshot = stage["from"], stage["to"], stage["snapshot"]
    document = json.loads(path.read_text(encoding="utf-8-sig"))
    if document["from"] != start or document["to"] < end:
        raise ValueError(f"Snapshot {snapshot} does not cover years {start}–{end}")

    regions = []
    territories = {}
    for feature in document["features"]:
        properties = feature["properties"]
        if properties.get("layer") != "polity" or properties.get("role") not in {
            "main", "rival", "protectorate"
        }:
            continue
        geometry = shape(feature["geometry"])
        if not geometry.is_valid:
            geometry = make_valid(geometry, method="structure", keep_collapsed=False)
        clipped = geometry.intersection(view)
        coordinates = list(rings(clipped))
        if not coordinates:
            continue
        title = properties["title"]
        polity = polities[title.split("（", 1)[0]]
        regions.append({
            "name": title,
            "polity": polity,
            "rings": coordinates,
            "anchor": properties.get("anchor"),
        })
        territories[polity] = clipped

    return {
        "id": snapshot,
        "from": start,
        "to": end,
        "label": stage["label"],
        "source": f"{atlas_base}/data/atlas/{stage['period']}/{snapshot}.geojson",
        "regions": regions,
    }, territories


def calculate_changes(previous, current, minimum_area):
    transfers = []
    for origin, former_area in previous.items():
        still_owned = current.get(origin)
        relinquished = former_area.difference(still_owned) if still_owned is not None else former_area
        for recipient, present_area in current.items():
            if recipient == origin:
                continue
            previously_owned = previous.get(recipient)
            acquired = present_area.difference(previously_owned) if previously_owned is not None else present_area
            overlap = relinquished.intersection(acquired)
            transfer_rings = []
            for poly in geometry_parts(overlap, "Polygon"):
                if poly.area >= minimum_area:
                    transfer_rings.extend(rings(poly))
            if transfer_rings:
                transfers.append({"fromPolity": origin, "toPolity": recipient, "rings": transfer_rings})
    return transfers


def fetch_exported_snapshots(temp, territory_credit):
    prefix = "https://github.com/"
    repository_url = territory_credit["url"].rstrip("/")
    repository = repository_url.removeprefix(prefix)
    if not repository_url.startswith(prefix) or len(repository.split("/")) != 2:
        raise ValueError("Provide --exported-snapshots when the source is not a GitHub repository")
    revision = territory_credit["revision"]
    archive = temp / "jiangshan.zip"
    url = f"https://codeload.github.com/{repository}/zip/{revision}"
    request = urllib.request.Request(url, headers={"User-Agent": "World History Atlas"})
    with urllib.request.urlopen(request, timeout=45) as response:
        archive.write_bytes(response.read())
    with ZipFile(archive) as source:
        source.extractall(temp)
    upstream = temp / f"{repository.split('/')[-1]}-{revision}"
    subprocess.run(["node", "scripts/export_geojson.js"], cwd=upstream, check=True)
    return upstream / "geojson" / "snapshots"


def build(workspace, output, config, exported):
    inputs = config["inputs"]
    local = workspace / inputs["snapshots"]
    natural = workspace / inputs["naturalEarth"]
    bounds = config["bounds"]
    view = box(*bounds)
    credit = config["credits"]["territories"]
    atlas_base = f"{credit['url'].rstrip('/')}/blob/{credit['revision']}"
    stages, previous_territories = [], {}
    for stage in config["stages"]:
        path = local / f"{stage['snapshot']}.geojson"
        if not path.is_file() and exported is not None:
            path = exported / path.name
        state, territories = read_stage(path, stage, view, config["polities"], atlas_base)
        state["changes"] = calculate_changes(previous_territories, territories, config["minimumTransferArea"])
        stages.append(state)
        previous_territories = territories

    model = {
        "bounds": bounds,
        "land": list(clipped_land(natural / inputs["land"], view)),
        "rivers": list(clipped_lines(natural / inputs["rivers"], view)),
        "coastlines": list(clipped_lines(natural / inputs["coastlines"], view)),
        "stages": stages,
        "credits": config["credits"],
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(model, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    print(f"{output} ({len(model['stages'])} stages; {output.stat().st_size:,} bytes)")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=SOURCE.parent, help="base directory for input paths")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="path to map-build.json")
    parser.add_argument("--output", type=Path, help="output path (default: map-data.json beside the configuration)")
    parser.add_argument("--exported-snapshots", type=Path, help="fallback directory for snapshots missing from the workspace")
    args = parser.parse_args()
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    output = args.output or args.config.with_name("map-data.json")
    local = args.workspace / config["inputs"]["snapshots"]
    has_local_snapshots = all((local / f"{stage['snapshot']}.geojson").is_file() for stage in config["stages"])
    if has_local_snapshots or args.exported_snapshots is not None:
        build(args.workspace, output, config, args.exported_snapshots)
        return
    with tempfile.TemporaryDirectory(prefix="history-atlas-") as folder:
        exported = fetch_exported_snapshots(Path(folder), config["credits"]["territories"])
        build(args.workspace, output, config, exported)


if __name__ == "__main__":
    main()
