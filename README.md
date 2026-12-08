# Europe Hex Finder

Interactive H3 hexagonal livability explorer restricted strictly to the **31 EU/EEA/Switzerland countries** with free movement to live and work without a visa (27 EU member states including Ireland and Cyprus, plus Iceland, Liechtenstein, Norway, and Switzerland—including Atlantic and Mediterranean islands such as the Azores, Canary Islands, Madeira, Malta, and Mallorca/Balearics). Built as a static monorepo combining an offline Python geospatial pipeline with a Vite + React + MapLibre GL JS + deck.gl frontend.

## Monorepo Architecture

- `data-pipeline/`: Offline Python geospatial pipeline (`build_grid.py`, `requirements.txt`) that:
  - Generates an H3 Resolution 4 hexagonal grid clipped to the 31 EU/EEA/Switzerland Natural Earth 50m country polygons (`country` and `iso3` attributes).
  - Computes real Haversine proximity metrics (`airport_km`, `hsr_km`, `coast_km`) using steep exponential distance-decay curves toward EU/EEA/Swiss large airports, high-speed rail corridors/stations, and sea coastlines.
  - Extracts 1991–2020 seasonal climate normals (`temp_jan`–`temp_dec`, `temp_min_month`, `temp_max_month`, `temp_swing`) calibrated via Open-Meteo `EC_Earth3P_HR` + WorldClim v2.1 (`10m`), plus `sunshine_hours` derived from WorldClim solar radiation.
  - Models Eurostat `prc_ppp_ind` and urban/metro-calibrated 1-bedroom monthly rent and purchase estimates (`rent_1br_eur`, `buy_1br_eur`), internet speed, tax friendliness, and English proficiency across normalized `[0.0, 1.0]` preference scores.
  - Exports pre-computed static JSON/GeoJSON datasets directly into `web-app/public/` (`europe_hexes.json`, `europe_borders.geojson`, `europe_cities.json`, `europe_city_search.json`) plus vector map overlays into `web-app/public/overlays/` (`airports.json`, `ikea_stores.json`, `hsr_lines.geojson`, `ferry_routes.geojson`, `waterways.geojson`), caching raw downloads and intermediates locally under `data-pipeline/cache/`, `data-pipeline/overlays_cache/`, and `data-pipeline/climate_cache.json`.
- `web-app/`: Static Vite + React + Tailwind CSS client powered by MapLibre GL JS (`tiles.openfreemap.org/styles/dark`) and deck.gl (`H3HexagonLayer`, `GeoJsonLayer`, `ScatterplotLayer`, and `TextLayer`) with `vercel.json` configured for SPA routing. Features:
  - Continuous **`Match Score`** (neutral Slate → Teal → Emerald gradient) vs. **`Actual Temp`** (Blue → Green → Amber → Red) map modes.
  - Collapsible sidebar filter sections, country filter dropdown (`All Eligible Countries (31)` or single country), and Top 5 Matching Regions panel.
  - **Mild Climate** comfort-zone & seasonal-stability controls with `°F | °C` unit toggle.
  - **Preferred Avg 1-Bedroom Housing Cost** Rent/Buy toggle using a monotonic sigmoid affordability curve with live `EUR (€)` / `USD ($)` conversion and dual-currency tooltips.
  - **Jump to City** autocomplete search bar (`europe_city_search.json` + Open-Meteo fallback) and `flyTo` camera navigation.
  - Top-right collapsible **Map Overlays** panel (`Top 10% Matches Outline`, `High-Speed Rail Lines`, `Major Airports`, `Ferry Routes`, `IKEA Locations`, `Major Rivers & Lakes`).

## Regenerating the Static Dataset (`data-pipeline/`)

```powershell
python -m venv data-pipeline\.venv
data-pipeline\.venv\Scripts\pip.exe install -r data-pipeline\requirements.txt
data-pipeline\.venv\Scripts\python.exe data-pipeline\build_grid.py
```

Running `build_grid.py` updates `web-app/public/europe_*.json`, `web-app/public/europe_borders.geojson`, and `web-app/public/overlays/*`, reusing cached intermediates in `data-pipeline/cache/`, `data-pipeline/climate_cache.json`, and `data-pipeline/overlays_cache/` (all gitignored).

## Local Development & Production Build (`web-app/`)

```powershell
cd web-app
npm.cmd install
npm.cmd run dev
```

For linting and a production build:

```powershell
cd web-app
npm.cmd run lint
npm.cmd run build
```

## Deploying to Vercel

No Python runtime is required in production because pre-computed static JSON/GeoJSON assets are committed inside `web-app/public/`:

1. Import the GitHub repository in Vercel (`https://vercel.com/new`).
2. Set **Root Directory** to `web-app` and confirm **Framework Preset** is **Vite**.
3. Deploy — `web-app/vercel.json` handles SPA route rewrites while serving `/europe_hexes.json` and `/overlays/*` statically from `dist/`.
