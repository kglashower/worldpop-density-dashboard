#!/usr/bin/env python3
"""
Aggregate WorldPop 1km global GeoTIFFs into a compact 0.1-degree grid for the
static browser dashboard.

Input : datasets/global_{sex}_{age}_2026_CN_1km_R2025A_UA_v1.tif  (8 files)
Output: docs/data/density.bin  (columnar packed grid)
        docs/data/meta.json    (grid geometry, layer order, color-scale stats)

Each source raster is people-per-1km-cell (float32, nodata = -99999). The source
grid is exactly 43200 x 17280 at 1/120 deg, covering lon [-180,180], lat [-60,84].
0.1 deg is an exact 12x12 block downsample, so each coarse cell is the SUM of its
144 fine population counts (summing counts is the correct aggregation for people).

density.bin layout (little-endian), N = number of populated cells:
    [0]      uint32   N
    lonIdx   uint16 x N   (column, 0..COLS-1, 0 = westmost)
    latIdx   uint16 x N   (row,    0..ROWS-1, 0 = northmost)
    layer0   uint32 x N   people count, rounded
    ...
    layer7   uint32 x N
Layer order is LAYERS below; the browser sums the selected layers per cell.
"""

import json
import os
import struct
import sys

import numpy as np
import rasterio

HERE = os.path.dirname(os.path.abspath(__file__))
DATASETS = os.path.join(HERE, "datasets")
OUT_DIR = os.path.join(HERE, "docs", "data")

# Coarse grid: 0.1 deg == 12 native pixels. Bounds match the source rasters.
FACTOR = 12
LON_MIN, LON_MAX = -180.0, 180.0
LAT_MIN, LAT_MAX = -60.0, 84.0
RES = 0.1
COLS = round((LON_MAX - LON_MIN) / RES)  # 3600
ROWS = round((LAT_MAX - LAT_MIN) / RES)  # 1440

SEXES = ["f", "m"]
AGES = ["05", "10", "15", "20"]
# Fixed layer order shared with the frontend.
LAYERS = [f"{s}_{a}" for s in SEXES for a in AGES]

NODATA = -99999.0


def path_for(sex: str, age: str) -> str:
    return os.path.join(
        DATASETS, f"global_{sex}_{age}_2026_CN_1km_R2025A_UA_v1.tif"
    )


def aggregate_one(path: str) -> np.ndarray:
    """Sum-aggregate a single 43200x17280 raster to a ROWS x COLS float64 grid."""
    with rasterio.open(path) as ds:
        assert ds.width == COLS * FACTOR, (ds.width, COLS * FACTOR)
        assert ds.height == ROWS * FACTOR, (ds.height, ROWS * FACTOR)
        out = np.zeros((ROWS, COLS), dtype=np.float64)
        # Process one coarse row (12 native rows, full width) per iteration to
        # keep memory bounded (~2M floats per read).
        for r in range(ROWS):
            win = rasterio.windows.Window(0, r * FACTOR, ds.width, FACTOR)
            block = ds.read(1, window=win)  # (12, 43200) float32
            # nodata -> 0 so it contributes nothing to the sum.
            np.putmask(block, block == NODATA, 0.0)
            # Some rasters may also carry tiny negatives / NaNs; clamp.
            block = np.nan_to_num(block, nan=0.0)
            np.putmask(block, block < 0.0, 0.0)
            # (12, COLS, 12) -> sum over the two 12-length axes.
            out[r, :] = block.reshape(FACTOR, COLS, FACTOR).sum(axis=(0, 2))
    return out


def main() -> int:
    missing = [path_for(s, a) for s in SEXES for a in AGES
               if not os.path.exists(path_for(s, a))]
    if missing:
        print("ERROR: missing input rasters:", *missing, sep="\n  ")
        return 1

    os.makedirs(OUT_DIR, exist_ok=True)

    # grids[layer] -> ROWS x COLS float64
    grids = {}
    for layer in LAYERS:
        sex, age = layer.split("_")
        print(f"Aggregating {layer} ...", flush=True)
        grids[layer] = aggregate_one(path_for(sex, age))

    stacked = np.stack([grids[l] for l in LAYERS], axis=0)  # (8, ROWS, COLS)
    total = stacked.sum(axis=0)  # (ROWS, COLS)

    # Keep only populated cells (rounded total >= 1 person).
    rows_idx, cols_idx = np.nonzero(np.round(total) >= 1.0)
    n = int(rows_idx.size)
    print(f"Populated cells: {n:,} of {ROWS * COLS:,}")

    lon_idx = cols_idx.astype(np.uint16)
    lat_idx = rows_idx.astype(np.uint16)
    layer_counts = [
        np.round(grids[l][rows_idx, cols_idx]).astype(np.uint32) for l in LAYERS
    ]

    # --- write density.bin ---
    bin_path = os.path.join(OUT_DIR, "density.bin")
    with open(bin_path, "wb") as f:
        f.write(struct.pack("<I", n))
        f.write(lon_idx.tobytes())
        f.write(lat_idx.tobytes())
        for arr in layer_counts:
            f.write(arr.tobytes())
    size_mb = os.path.getsize(bin_path) / 1e6
    print(f"Wrote {bin_path} ({size_mb:.1f} MB)")

    # --- color-scale stats (per-layer + summed-over-all-layers) ---
    def stats(a: np.ndarray) -> dict:
        a = a[a > 0]
        if a.size == 0:
            return {"max": 0, "p99": 0, "p999": 0}
        return {
            "max": float(a.max()),
            "p99": float(np.percentile(a, 99)),
            "p999": float(np.percentile(a, 99.9)),
        }

    meta = {
        "resolution": RES,
        "cols": COLS,
        "rows": ROWS,
        "bounds": {"west": LON_MIN, "east": LON_MAX,
                   "south": LAT_MIN, "north": LAT_MAX},
        "year": 2026,
        "note": "WorldPop R2025A constrained, unadjusted. Ages 5-24 only.",
        "layers": LAYERS,
        "sexes": SEXES,
        "ages": AGES,
        "count": n,
        # Full-selection scale = distribution of summed counts across all layers.
        "allSum": stats(np.round(total[rows_idx, cols_idx])),
        "perLayer": {l: stats(np.round(grids[l])) for l in LAYERS},
    }
    meta_path = os.path.join(OUT_DIR, "meta.json")
    with open(meta_path, "w") as f:
        json.dump(meta, f, indent=2)
    print(f"Wrote {meta_path}")

    # --- sanity spot-checks: total people per layer + a dense-region probe ---
    print("\nTotals (millions of people):")
    for l in LAYERS:
        print(f"  {l}: {grids[l].sum() / 1e6:8.2f}M")
    print(f"  ALL (ages 5-24): {total.sum() / 1e6:8.2f}M")

    def probe(name, lat, lon):
        c = int((lon - LON_MIN) / RES)
        r = int((LAT_MAX - lat) / RES)
        if 0 <= r < ROWS and 0 <= c < COLS:
            print(f"  {name} (~{lat},{lon}) 0.1deg cell all-ages: "
                  f"{total[r, c]:,.0f}")

    print("\nDense-region probes (people 5-24 in one ~0.1deg cell):")
    probe("Delhi", 28.6, 77.2)
    probe("Shanghai", 31.2, 121.5)
    probe("Lagos", 6.5, 3.4)
    probe("Sahara", 23.0, 13.0)
    return 0


if __name__ == "__main__":
    sys.exit(main())
