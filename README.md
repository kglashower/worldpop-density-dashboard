# WorldPop Population Density Dashboard

Interactive map of world population density (WorldPop, 2026), filterable by
**gender** and **age group** with full zoom & pan. Built as fully static files so it
can be hosted on **GitHub Pages** with no backend.

**Live demo:** https://kglashower.github.io/worldpop-density-dashboard/

![ages 5–24 only](https://img.shields.io/badge/coverage-ages%205%E2%80%9324%20only-orange)

## Data scope & caveats

- **Ages 5–24 only.** The `datasets/` folder holds 8 WorldPop rasters — 2 sexes
  (`f`, `m`) × 4 age bands (`05`=5–9, `10`=10–14, `15`=15–19, `20`=20–24). There is
  **no 0–4 or 25+**, so totals are *not* full population (~2.65 B people, ages 5–24).
  Add more ages/years by downloading the matching TIFFs and re-running preprocessing.
- Source: WorldPop `R2025A`, **constrained & unadjusted**, 1 km, year 2026,
  EPSG:4326, lat −60…84. Pixel value = people per 1 km cell.
- The dashboard grid is aggregated to **0.1° (~11 km)**; each cell is the *sum* of its
  144 native pixels. Values shown are people per ~11 km cell (log color scale).

## How it works

1. `preprocess.py` sum-aggregates the 8 GeoTIFFs (~2.1 GB) to a 1440×3600 0.1° grid,
   keeps only populated cells (~803 k), and writes a compact `docs/data/density.bin`
   (~29 MB) + `docs/data/meta.json`.
2. The browser (`docs/`) loads that grid once and, on every filter change, **sums the
   selected gender×age layers per cell** and repaints a canvas that a deck.gl
   `BitmapLayer` draws over a MapLibre dark basemap. Filtering is instant; no raw
   raster is ever sent to the client.

## Regenerate the data (one-time)

Requires the 8 rasters in `datasets/` (see filenames above).

```bash
pip install -r requirements.txt
python3 preprocess.py          # writes docs/data/density.bin + meta.json
```

## Run locally

Browsers block `fetch()` over `file://`, so serve the `docs/` folder:

```bash
cd docs
python3 -m http.server 8137
# open http://localhost:8137
```

## Deploy to GitHub Pages

`docs/` is fully static (libraries load from CDN; basemap tiles from CARTO/OSM).

1. Commit the repo. `datasets/` is git-ignored — only the small `docs/data/*` is
   committed (well under the 100 MB/file GitHub limit).
2. In the repo's **Settings → Pages**: set Source = "Deploy from a branch",
   Branch = `main`, Folder = `/docs`.
3. The dashboard is served at `https://<user>.github.io/<repo>/`.

## Files

| Path | Purpose |
|------|---------|
| `preprocess.py` | Aggregate rasters → compact grid |
| `requirements.txt` | Python deps (rasterio, numpy) |
| `docs/index.html` | Dashboard markup |
| `docs/style.css` | Styling |
| `docs/app.js` | Data decode, filtering, rendering |
| `docs/data/*` | Generated grid (`density.bin`, `meta.json`) |
