"""Offline geospatial pipeline for Europe Hex Finder (EU/EEA/Switzerland).

Generates an H3 Resolution 4 hexagonal grid over the 31 countries where EU/EEA/
Swiss citizenship grants free movement without a visa (including Atlantic and
Mediterranean islands such as the Azores, Canary Islands, Madeira, Malta,
Balearics, Cyprus, Ireland, and Iceland), enriches each hexagon with EU/EEA/
Swiss large airport proximity, sea coastline distance, WorldClim v2.1 12-month
average temperatures, sunshine, rail, broadband, tax, and English metrics,
normalizes scores onto [0.0, 1.0], and exports:
  - ``web-app/public/europe_hexes.json``
  - ``web-app/public/europe_borders.geojson``
  - ``web-app/public/europe_cities.json``
"""

from __future__ import annotations

from collections import defaultdict
import json
import math
import re
import time
import warnings
import zipfile
from pathlib import Path
from typing import Any, Protocol

import geopandas as gpd
import h3
import numpy as np
import pandas as pd
import rasterio
from rasterio.transform import rowcol
import requests
from shapely.geometry import (
    GeometryCollection,
    LineString,
    MultiLineString,
    MultiPolygon,
    Point,
    Polygon,
    box,
    mapping,
)
from shapely.geometry.base import BaseGeometry
from shapely.ops import linemerge

EUROPE_BBOX = (-32.0, 27.0, 35.5, 72.0)  # Covers Azores, Canaries, Madeira, Iceland, Ireland & Cyprus
H3_RESOLUTION = 4

# Strict 31-country EU + EEA + Switzerland allowlist (ISO 3166-1 alpha-3)
ELIGIBLE_ISO3_CODES = frozenset({
    # 27 EU Member States
    "AUT", "BEL", "BGR", "HRV", "CYP", "CZE", "DNK", "EST", "FIN",
    "FRA", "DEU", "GRC", "HUN", "IRL", "ITA", "LVA", "LTU", "LUX",
    "MLT", "NLD", "POL", "PRT", "ROU", "SVK", "SVN", "ESP", "SWE",
    # 3 Non-EU EEA Countries
    "ISL", "LIE", "NOR",
    # Switzerland
    "CHE",
})

ISO2_TO_ISO3: dict[str, str] = {
    "AT": "AUT",
    "BE": "BEL",
    "BG": "BGR",
    "HR": "HRV",
    "CY": "CYP",
    "CZ": "CZE",
    "DK": "DNK",
    "EE": "EST",
    "FI": "FIN",
    "FR": "FRA",
    "DE": "DEU",
    "GR": "GRC",
    "HU": "HUN",
    "IE": "IRL",
    "IT": "ITA",
    "LV": "LVA",
    "LT": "LTU",
    "LU": "LUX",
    "MT": "MLT",
    "NL": "NLD",
    "PL": "POL",
    "PT": "PRT",
    "RO": "ROU",
    "SK": "SVK",
    "SI": "SVN",
    "ES": "ESP",
    "SE": "SWE",
    "IS": "ISL",
    "LI": "LIE",
    "NO": "NOR",
    "CH": "CHE",
}

ELIGIBLE_ISO2_CODES = frozenset(ISO2_TO_ISO3.keys())

NATURAL_EARTH_URL = (
    "https://naciscdn.org/naturalearth/50m/cultural/ne_50m_admin_0_countries.zip"
)
OURAIRPORTS_URL = "https://davidmegginson.github.io/ourairports-data/airports.csv"
WORLDCLIM_TAVG_URL = (
    "https://geodata.ucdavis.edu/climate/worldclim/2_1/base/wc2.1_10m_tavg.zip"
)
WORLDCLIM_SRAD_URL = (
    "https://geodata.ucdavis.edu/climate/worldclim/2_1/base/wc2.1_10m_srad.zip"
)
OPEN_METEO_CLIMATE_URL = "https://climate-api.open-meteo.com/v1/climate"
GEONAMES_CITIES_URL = "https://download.geonames.org/export/dump/cities15000.zip"
NE_10M_RIVERS_URL = (
    "https://naciscdn.org/naturalearth/10m/physical/ne_10m_rivers_lake_centerlines.zip"
)
NE_10M_LAKES_URL = "https://naciscdn.org/naturalearth/10m/physical/ne_10m_lakes.zip"
EUROSTAT_HOUSING_PLI_URL = (
    "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/"
    "prc_ppp_ind?format=JSON&lang=en&na_item=PLI_EU27_2020&ppp_cat=A0104&sinceTimePeriod=2022"
)
OVERPASS_ENDPOINTS: tuple[str, ...] = (
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)
OVERPASS_TILE_BBOXES: tuple[tuple[str, float, float, float, float], ...] = (
    ("sw", 27.0, -32.0, 48.0, 5.0),
    ("se", 27.0, 5.0, 48.0, 35.5),
    ("nw", 48.0, -32.0, 72.0, 5.0),
    ("ne", 48.0, 5.0, 72.0, 35.5),
)
HSR_TILE_BBOXES: tuple[tuple[str, float, float, float, float], ...] = (
    ("west_sw", 34.0, -25.0, 55.0, 6.0),        # Iberia, France, Benelux, Ireland
    ("central_alpine", 43.5, 6.0, 55.0, 26.0),  # Germany, Switzerland, Austria, N Italy, Czechia, Slovakia, Poland
    ("north_east", 55.0, -25.0, 72.0, 35.0),    # Denmark, Sweden, Norway, Finland, Baltics, Iceland
    ("south_east", 34.0, 6.0, 48.5, 35.0),      # Central/S Italy, Hungary, Croatia, Romania, Bulgaria, Greece, Cyprus, Malta
)
HSR_TRACK_TILE_BBOXES: tuple[tuple[str, float, float, float, float], ...] = (
    ("iberia", 34.0, -12.0, 44.0, 4.0),
    ("france_benelux", 43.0, -6.0, 55.0, 6.0),
    ("italy_alpine", 36.0, 6.0, 48.5, 19.0),
    ("germany_central", 48.5, 6.0, 55.0, 26.0),
    ("north_east", 55.0, -25.0, 72.0, 35.0),
    ("balkans_east", 34.0, 19.0, 48.5, 35.0),
)

PIPELINE_DIR = Path(__file__).resolve().parent
CACHE_DIR = PIPELINE_DIR / "cache"
OVERLAYS_CACHE_DIR = PIPELINE_DIR / "overlays_cache"
WORLDCLIM_DIR = CACHE_DIR / "worldclim_10m_tavg"
WORLDCLIM_SRAD_DIR = CACHE_DIR / "worldclim_10m_srad"
CLIMATE_CACHE_PATH = PIPELINE_DIR / "climate_cache.json"
OUTPUT_PATH = PIPELINE_DIR.parent / "web-app" / "public" / "europe_hexes.json"
BORDERS_OUTPUT_PATH = PIPELINE_DIR.parent / "web-app" / "public" / "europe_borders.geojson"
CITIES_OUTPUT_PATH = PIPELINE_DIR.parent / "web-app" / "public" / "europe_cities.json"
CITY_SEARCH_OUTPUT_PATH = PIPELINE_DIR.parent / "web-app" / "public" / "europe_city_search.json"
OVERLAYS_OUTPUT_DIR = PIPELINE_DIR.parent / "web-app" / "public" / "overlays"

MONTH_FIELD_NAMES: tuple[str, ...] = (
    "temp_jan",
    "temp_feb",
    "temp_mar",
    "temp_apr",
    "temp_may",
    "temp_jun",
    "temp_jul",
    "temp_aug",
    "temp_sep",
    "temp_oct",
    "temp_nov",
    "temp_dec",
)
TMAX_MONTH_FIELD_NAMES: tuple[str, ...] = (
    "tmax_jan",
    "tmax_feb",
    "tmax_mar",
    "tmax_apr",
    "tmax_may",
    "tmax_jun",
    "tmax_jul",
    "tmax_aug",
    "tmax_sep",
    "tmax_oct",
    "tmax_nov",
    "tmax_dec",
)
TMIN_MONTH_FIELD_NAMES: tuple[str, ...] = (
    "tmin_jan",
    "tmin_feb",
    "tmin_mar",
    "tmin_apr",
    "tmin_may",
    "tmin_jun",
    "tmin_jul",
    "tmin_aug",
    "tmin_sep",
    "tmin_oct",
    "tmin_nov",
    "tmin_dec",
)
CLIMATE_CACHE_VERSION = 2

# 7 spanning Schengen climate anchors for 1991-2020 EC_Earth3P_HR calibration
OPEN_METEO_ANCHORS: tuple[tuple[str, float, float], ...] = (
    ("Tenerife", 28.29, -16.62),
    ("Seville", 37.39, -5.98),
    ("Paris", 48.85, 2.35),
    ("Rome", 41.90, 12.50),
    ("Berlin", 52.52, 13.41),
    ("Bucharest", 44.43, 26.11),
    ("Helsinki", 60.17, 24.94),
)

# 20 spanning climate anchors (starting with OPEN_METEO_ANCHORS) for diurnal high/low spreads
OPEN_METEO_DIURNAL_ANCHORS: tuple[tuple[str, float, float], ...] = (
    *OPEN_METEO_ANCHORS,
    ("Reykjavik", 64.15, -21.94),
    ("Dublin", 53.35, -6.26),
    ("Lisbon", 38.72, -9.14),
    ("Madrid", 40.42, -3.70),
    ("Bourges", 47.08, 2.40),
    ("Lyon", 45.76, 4.84),
    ("Munich", 48.14, 11.58),
    ("Vienna", 48.21, 16.37),
    ("Athens", 37.98, 23.73),
    ("Nicosia", 35.19, 33.38),
    ("Warsaw", 52.23, 21.01),
    ("Stockholm", 59.33, 18.07),
    ("Oslo", 59.91, 10.75),
)

CITY_MIN_POPULATION = 200_000
CITY_POP_OVERRIDES: dict[str, int] = {
    "2747373": 566_000,  # The Hague municipal city-limits population (>550k)
}
CITY_DISPLAY_NAMES: dict[str, str] = {
    "Århus": "Aarhus",
    "Köln": "Cologne",
    "Sevilla": "Seville",
    "Frankfurt am Main": "Frankfurt",
    "Hannover": "Hanover",
    "Thessaloníki": "Thessaloniki",
    "Las Palmas de Gran Canaria": "Las Palmas",
}

CITY_SEARCH_ALIASES: dict[str, str] = {
    "Aarhus": "Århus,Arhus",
    "Antwerp": "Antwerpen,Anvers",
    "Athens": "Athina",
    "Bruges": "Brugge",
    "Brussels": "Bruxelles,Brussel",
    "Bucharest": "București",
    "Cologne": "Köln,Koeln",
    "Copenhagen": "København",
    "Florence": "Firenze",
    "Frankfurt": "Frankfurt am Main",
    "Geneva": "Genève",
    "Genoa": "Genova",
    "Ghent": "Gent",
    "Gothenburg": "Göteborg",
    "Gdańsk": "Danzig",
    "Hanover": "Hannover",
    "Kraków": "Cracow",
    "Las Palmas": "Las Palmas de Gran Canaria",
    "Lisbon": "Lisboa",
    "Milan": "Milano",
    "Munich": "München,Muenchen",
    "Naples": "Napoli",
    "Nicosia": "Lefkosia",
    "Nuremberg": "Nürnberg,Nuernberg",
    "Prague": "Praha",
    "Rome": "Roma",
    "Seville": "Sevilla",
    "The Hague": "Den Haag,'s-Gravenhage",
    "Thessaloniki": "Thessaloníki",
    "Turin": "Torino",
    "Venice": "Venezia",
    "Vienna": "Wien",
    "Warsaw": "Warszawa",
    "Wrocław": "Breslau",
    "Zürich": "Zuerich",
}

EARTH_RADIUS_KM = 6371.0088


class MonthlyClimateProvider(Protocol):
    """Protocol for 12-month climate providers (WorldClim GeoTIFF or fallback proxy)."""

    def estimate_monthly_temps_c(self, df: pd.DataFrame) -> np.ndarray:
        """Return an (N, 12) array of monthly mean temperatures (°C, Jan..Dec)."""
        ...


class CostProvider(Protocol):
    """Protocol for cost-of-living providers (proxy or Eurostat NUTS dataset)."""

    def estimate_cost_index(self, df: pd.DataFrame) -> np.ndarray:
        """Return cost-of-living index on a [1.0, 100.0] scale for each hex row."""
        ...


class ClimateModelProvider:
    """Latitude, continentality, and synthetic topography climate proxy (fallback)."""

    MOUNTAIN_PEAKS: tuple[tuple[float, float, float, float, float], ...] = (
        (46.5, 9.5, 1900.0, 1.3, 3.2),
        (42.6, 0.8, 1300.0, 0.7, 2.2),
        (63.5, 11.5, 900.0, 4.0, 2.0),
        (46.2, 24.8, 850.0, 1.8, 2.2),
        (43.8, 17.5, 850.0, 1.5, 1.8),
        (42.5, 13.5, 750.0, 2.2, 1.0),
        (40.3, -3.5, 650.0, 2.0, 2.5),
        (57.0, -4.5, 450.0, 1.1, 1.2),
    )

    def estimate_avg_temp_c(self, df: pd.DataFrame) -> np.ndarray:
        lat = df["lat"].to_numpy(dtype=np.float64)
        lng = df["lng"].to_numpy(dtype=np.float64)
        coast_km = df["coast_km"].to_numpy(dtype=np.float64)

        base_temp = 39.2 - 0.56 * lat
        west_factor = np.clip((15.0 - lng) / 25.0, -0.6, 1.0)
        maritime_bonus = (
            2.4 * west_factor * np.exp(-coast_km / 350.0)
            - 1.6
            * np.clip((lng - 18.0) / 22.0, 0.0, 1.0)
            * (1.0 - np.exp(-coast_km / 250.0))
        )

        elev_m = np.zeros_like(lat)
        for lat0, lng0, peak_m, sigma_lat, sigma_lng in self.MOUNTAIN_PEAKS:
            elev_m += peak_m * np.exp(
                -0.5 * (((lat - lat0) / sigma_lat) ** 2 + ((lng - lng0) / sigma_lng) ** 2)
            )

        temp_c = base_temp + maritime_bonus - 0.0065 * elev_m
        return np.round(np.clip(temp_c, -4.0, 23.0), 1)

    def estimate_monthly_temps_c(self, df: pd.DataFrame) -> np.ndarray:
        annual = self.estimate_avg_temp_c(df)[:, None]
        coast_km = df["coast_km"].to_numpy(dtype=np.float64)
        lng = df["lng"].to_numpy(dtype=np.float64)

        amp = (
            5.0
            + 4.0 * (1.0 - np.exp(-coast_km / 220.0))
            + 2.0 * np.clip((lng - 10.0) / 30.0, 0.0, 1.0)
        )[:, None]
        months = np.arange(1, 13, dtype=np.float64)[None, :]
        seasonal = np.cos(2.0 * math.pi * (months - 7.0) / 12.0)
        return np.round(np.clip(annual + amp * seasonal, -20.0, 35.0), 1)


def _build_hex_sample_points(df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    """Return (N_hex, 7) arrays of sample (lat, lng) points inside each H3 hex."""
    n = len(df)
    sample_lats = np.empty((n, 7), dtype=np.float64)
    sample_lngs = np.empty((n, 7), dtype=np.float64)

    for i, (cell, c_lat, c_lng) in enumerate(zip(df["hex"], df["lat"], df["lng"])):
        sample_lats[i, 0] = c_lat
        sample_lngs[i, 0] = c_lng
        boundary = h3.cell_to_boundary(cell)
        for j in range(6):
            v_lat, v_lng = boundary[j]
            sample_lats[i, j + 1] = 0.4 * c_lat + 0.6 * v_lat
            sample_lngs[i, j + 1] = 0.4 * c_lng + 0.6 * v_lng

    return sample_lats, sample_lngs


def _ensure_worldclim_tifs(
    zip_url: str, zip_path: Path, extract_dir: Path, file_prefix: str
) -> list[Path]:
    """Download and extract 12 monthly WorldClim 10m GeoTIFFs if not already cached."""
    expected = [extract_dir / f"{file_prefix}_{m:02d}.tif" for m in range(1, 13)]
    if all(p.exists() and p.stat().st_size > 0 for p in expected):
        return expected

    download_if_missing(zip_url, zip_path)
    extract_dir.mkdir(parents=True, exist_ok=True)
    print(f"Extracting WorldClim 10m rasters ({file_prefix}) to {extract_dir} ...")
    with zipfile.ZipFile(zip_path) as zf:
        for member in zf.infolist():
            if member.filename.lower().endswith(".tif"):
                target = extract_dir / Path(member.filename).name
                if not target.exists():
                    with zf.open(member) as src, target.open("wb") as dst:
                        dst.write(src.read())

    if all(p.exists() for p in expected):
        return expected

    tifs = sorted(extract_dir.rglob("*.tif"))
    if len(tifs) < 12:
        raise RuntimeError(f"Expected 12 WorldClim GeoTIFFs in {extract_dir}, found {len(tifs)}.")
    return tifs[:12]


def _sample_worldclim_monthly(
    df: pd.DataFrame,
    tif_paths: list[Path],
    valid_min: float,
    valid_max: float,
    fallback_monthly: np.ndarray,
    label: str,
) -> np.ndarray:
    """Sample 7 points per H3 hex across 12 monthly GeoTIFFs with island-pixel expansion."""
    n_hex = len(df)
    sample_lats, sample_lngs = _build_hex_sample_points(df)
    flat_lats = sample_lats.ravel()
    flat_lngs = sample_lngs.ravel()

    monthly = np.empty((n_hex, 12), dtype=np.float64)
    island_fallback_count = 0
    model_fallback_count = 0

    for m_idx, tif_path in enumerate(tif_paths):
        with rasterio.open(tif_path) as src:
            band = src.read(1).astype(np.float32)
            nodata = src.nodata
            invalid = ~np.isfinite(band) | (band < valid_min) | (band > valid_max)
            if nodata is not None and not np.isnan(nodata):
                invalid |= np.isclose(band, nodata)
            band[invalid] = np.nan

            rows, cols = rowcol(src.transform, flat_lngs, flat_lats)
            rows = np.clip(np.asarray(rows, dtype=np.int64), 0, src.height - 1)
            cols = np.clip(np.asarray(cols, dtype=np.int64), 0, src.width - 1)

            sampled = band[rows, cols].reshape(n_hex, 7)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", category=RuntimeWarning)
                means = np.nanmean(sampled, axis=1)

            nan_indices = np.flatnonzero(np.isnan(means))
            if len(nan_indices) > 0:
                c_rows = rows.reshape(n_hex, 7)[:, 0]
                c_cols = cols.reshape(n_hex, 7)[:, 0]
                for idx in nan_indices:
                    r0, c0 = int(c_rows[idx]), int(c_cols[idx])
                    resolved = np.nan
                    for radius in range(1, 7):
                        r_lo = max(0, r0 - radius)
                        r_hi = min(src.height, r0 + radius + 1)
                        c_lo = max(0, c0 - radius)
                        c_hi = min(src.width, c0 + radius + 1)
                        patch = band[r_lo:r_hi, c_lo:c_hi]
                        valid = patch[~np.isnan(patch)]
                        if valid.size > 0:
                            resolved = float(np.mean(valid))
                            if m_idx == 0:
                                island_fallback_count += 1
                            break
                    if np.isnan(resolved):
                        resolved = float(fallback_monthly[idx, m_idx])
                        if m_idx == 0:
                            model_fallback_count += 1
                    means[idx] = resolved

            monthly[:, m_idx] = means

    print(
        f"WorldClim 10m {label} extraction complete "
        f"(nearby-pixel island lookups in Jan: {island_fallback_count}, "
        f"model fallback: {model_fallback_count})."
    )
    return monthly


class WorldClimMonthlyProvider:
    """Real 12-month mean temperatures sampled from WorldClim v2.1 (10 arc-min)."""

    def __init__(
        self,
        zip_url: str = WORLDCLIM_TAVG_URL,
        zip_path: Path = CACHE_DIR / "wc2.1_10m_tavg.zip",
        extract_dir: Path = WORLDCLIM_DIR,
    ) -> None:
        self.zip_url = zip_url
        self.zip_path = zip_path
        self.extract_dir = extract_dir
        self.fallback_provider = ClimateModelProvider()

    def estimate_monthly_temps_c(self, df: pd.DataFrame) -> np.ndarray:
        tif_paths = _ensure_worldclim_tifs(
            self.zip_url, self.zip_path, self.extract_dir, "wc2.1_10m_tavg"
        )
        fallback_monthly = self.fallback_provider.estimate_monthly_temps_c(df)
        sampled = _sample_worldclim_monthly(
            df, tif_paths, -90.0, 60.0, fallback_monthly, "tavg"
        )
        return np.round(sampled, 1)


def _haversine_matrix_km(
    df: pd.DataFrame, target_lats: np.ndarray, target_lngs: np.ndarray
) -> np.ndarray:
    """Compute (N_hex, N_targets) Haversine distance matrix in kilometers."""
    hex_lat = np.radians(df["lat"].to_numpy(dtype=np.float64))[:, None]
    hex_lng = np.radians(df["lng"].to_numpy(dtype=np.float64))[:, None]
    tgt_lat = np.radians(target_lats)[None, :]
    tgt_lng = np.radians(target_lngs)[None, :]

    dlat = tgt_lat - hex_lat
    dlng = tgt_lng - hex_lng
    a = np.sin(dlat / 2.0) ** 2 + np.cos(hex_lat) * np.cos(tgt_lat) * np.sin(dlng / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_KM * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))


def _nearest_point_haversine(
    df: pd.DataFrame,
    target_lats: np.ndarray,
    target_lngs: np.ndarray,
    chunk_size: int = 256,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute vectorized nearest target index and distance (km) for each hex."""
    n_hex = len(df)
    if n_hex == 0 or len(target_lats) == 0:
        return np.zeros(n_hex, dtype=np.int64), np.zeros(n_hex, dtype=np.float64)

    if n_hex * len(target_lats) <= 500_000:
        dist_km = _haversine_matrix_km(df, target_lats, target_lngs)
        min_idx = np.argmin(dist_km, axis=1)
        min_dist = dist_km[np.arange(n_hex), min_idx]
        return min_idx, min_dist

    min_idx = np.empty(n_hex, dtype=np.int64)
    min_dist = np.empty(n_hex, dtype=np.float64)
    for start in range(0, n_hex, chunk_size):
        end = min(n_hex, start + chunk_size)
        chunk_dist = _haversine_matrix_km(df.iloc[start:end], target_lats, target_lngs)
        chunk_min_idx = np.argmin(chunk_dist, axis=1)
        min_idx[start:end] = chunk_min_idx
        min_dist[start:end] = chunk_dist[np.arange(end - start), chunk_min_idx]
    return min_idx, min_dist


class OpenMeteoCalibratedClimateProvider:
    """1991-2020 monthly climate normals calibrated via Open-Meteo EC_Earth3P_HR.

    Fetches 1991-2020 daily ``temperature_2m_mean,temperature_2m_max,temperature_2m_min``
    for 20 spanning European climate anchors in two batches from Open-Meteo Climate API
    (respecting the 600/min and 10k/day free-tier quotas), calibrates WorldClim v2.1 10m
    monthly rasters via smooth IDW delta interpolation, derives monthly daytime highs and
    overnight lows, and caches all hexagon normals incrementally to
    ``data-pipeline/climate_cache.json``.
    """

    def __init__(
        self,
        cache_path: Path = CLIMATE_CACHE_PATH,
        anchors: tuple[tuple[str, float, float], ...] = OPEN_METEO_ANCHORS,
        diurnal_anchors: tuple[tuple[str, float, float], ...] = OPEN_METEO_DIURNAL_ANCHORS,
    ) -> None:
        self.cache_path = cache_path
        self.anchors = anchors
        self.diurnal_anchors = diurnal_anchors
        self.worldclim = WorldClimMonthlyProvider()

    def _load_cache_payload(self) -> dict[str, Any] | None:
        if not self.cache_path.exists() or self.cache_path.stat().st_size == 0:
            return None
        try:
            payload = json.loads(self.cache_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if payload.get("version") != CLIMATE_CACHE_VERSION:
            return None
        return payload

    def _cached_anchors_match(
        self, cached_anchors: Any, cached_diurnal: Any
    ) -> bool:
        if not isinstance(cached_anchors, list) or len(cached_anchors) != len(self.anchors):
            return False
        for item, (name, lat, lng) in zip(cached_anchors, self.anchors):
            if (
                not isinstance(item, dict)
                or item.get("name") != name
                or abs(float(item.get("lat", 999)) - lat) > 1e-3
                or abs(float(item.get("lng", 999)) - lng) > 1e-3
                or len(item.get("delta_monthly", [])) != 12
                or len(item.get("open_meteo_monthly", [])) != 12
                or len(item.get("worldclim_monthly", [])) != 12
            ):
                return False
        if not isinstance(cached_diurnal, list) or len(cached_diurnal) != len(self.diurnal_anchors):
            return False
        for item, (name, lat, lng) in zip(cached_diurnal, self.diurnal_anchors):
            if (
                not isinstance(item, dict)
                or item.get("name") != name
                or abs(float(item.get("lat", 999)) - lat) > 1e-3
                or abs(float(item.get("lng", 999)) - lng) > 1e-3
                or len(item.get("open_meteo_monthly", [])) != 12
                or len(item.get("open_meteo_tmax", [])) != 12
                or len(item.get("open_meteo_tmin", [])) != 12
            ):
                return False
        return True

    def _fetch_open_meteo_batch(
        self, batch_anchors: tuple[tuple[str, float, float], ...]
    ) -> tuple[list[list[float]], list[list[float]], list[list[float]]]:
        params = {
            "latitude": ",".join(f"{lat:.4f}" for _, lat, _ in batch_anchors),
            "longitude": ",".join(f"{lng:.4f}" for _, _, lng in batch_anchors),
            "start_date": "1991-01-01",
            "end_date": "2020-12-31",
            "models": "EC_Earth3P_HR",
            "daily": "temperature_2m_mean,temperature_2m_max,temperature_2m_min",
        }
        payload: Any = None
        for attempt in range(3):
            resp = requests.get(
                OPEN_METEO_CLIMATE_URL,
                params=params,
                headers={"User-Agent": "EuropeHexFinder/1.0"},
                timeout=60,
            )
            if resp.status_code == 429 and attempt < 2:
                retry_after = int(resp.headers.get("Retry-After", 62))
                wait_s = max(5, min(70, retry_after))
                print(f"Open-Meteo rate limit reached (HTTP 429); waiting {wait_s}s before retry ...")
                time.sleep(wait_s)
                continue
            resp.raise_for_status()
            payload = resp.json()
            break

        items = payload if isinstance(payload, list) else [payload]
        if len(items) != len(batch_anchors):
            raise RuntimeError(
                f"Expected {len(batch_anchors)} Open-Meteo anchor responses, got {len(items)}."
            )

        batch_means: list[list[float]] = []
        batch_maxes: list[list[float]] = []
        batch_mins: list[list[float]] = []
        for item in items:
            daily = item["daily"]
            times = daily["time"]
            for target_list, daily_key in (
                (batch_means, "temperature_2m_mean"),
                (batch_maxes, "temperature_2m_max"),
                (batch_mins, "temperature_2m_min"),
            ):
                sums = defaultdict(float)
                counts = defaultdict(int)
                for dt_str, val in zip(times, daily[daily_key]):
                    if val is not None:
                        month_num = int(dt_str[5:7])
                        sums[month_num] += float(val)
                        counts[month_num] += 1
                target_list.append([round(sums[m] / counts[m], 2) for m in range(1, 13)])

        return batch_means, batch_maxes, batch_mins

    def _fetch_open_meteo_anchors(
        self,
    ) -> tuple[list[list[float]], list[list[float]], list[list[float]]]:
        print(
            f"Fetching 1991-2020 EC_Earth3P_HR daily mean/max/min normals for "
            f"{len(self.diurnal_anchors)} European anchors from Open-Meteo ..."
        )
        all_means: list[list[float]] = []
        all_maxes: list[list[float]] = []
        all_mins: list[list[float]] = []
        batch_size = 10
        for start in range(0, len(self.diurnal_anchors), batch_size):
            batch = self.diurnal_anchors[start : start + batch_size]
            means, maxes, mins = self._fetch_open_meteo_batch(batch)
            all_means.extend(means)
            all_maxes.extend(maxes)
            all_mins.extend(mins)
            if start + batch_size < len(self.diurnal_anchors):
                time.sleep(1.0)
        return all_means, all_maxes, all_mins

    @staticmethod
    def _has_complete_cached_entry(entry: Any) -> bool:
        if not isinstance(entry, dict):
            return False
        required = (
            *MONTH_FIELD_NAMES,
            *TMAX_MONTH_FIELD_NAMES,
            *TMIN_MONTH_FIELD_NAMES,
            "coldest_month_low_c",
            "warmest_month_high_c",
        )
        return all(key in entry for key in required)

    def estimate_monthly_climate_c(
        self, df: pd.DataFrame
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        payload = self._load_cache_payload()
        hex_map: dict[str, dict[str, float]] = (
            dict(payload.get("hexes", {})) if payload is not None else {}
        )

        hex_ids = df["hex"].astype(str).tolist()
        missing_mask = np.array(
            [not self._has_complete_cached_entry(hex_map.get(h)) for h in hex_ids],
            dtype=bool,
        )
        if not np.any(missing_mask):
            means = [[float(hex_map[h][field]) for field in MONTH_FIELD_NAMES] for h in hex_ids]
            maxes = [[float(hex_map[h][field]) for field in TMAX_MONTH_FIELD_NAMES] for h in hex_ids]
            mins = [[float(hex_map[h][field]) for field in TMIN_MONTH_FIELD_NAMES] for h in hex_ids]
            print(
                f"Using cached 1991-2020 monthly climate normals (mean/high/low) from "
                f"{self.cache_path.name} ({len(means):,} hexes)."
            )
            return (
                np.array(means, dtype=np.float64),
                np.array(maxes, dtype=np.float64),
                np.array(mins, dtype=np.float64),
            )

        reused_count = int(np.sum(~missing_mask))
        missing_df = df.loc[missing_mask].reset_index(drop=True)

        if payload is not None and self._cached_anchors_match(
            payload.get("anchors"), payload.get("diurnal_anchors")
        ):
            cached_anchors = payload["anchors"]
            cached_diurnal = payload["diurnal_anchors"]
            om_anchor_monthly = np.array(
                [a["open_meteo_monthly"] for a in cached_anchors], dtype=np.float64
            )
            wc_anchor_monthly = np.array(
                [a["worldclim_monthly"] for a in cached_anchors], dtype=np.float64
            )
            anchor_deltas = np.array(
                [a["delta_monthly"] for a in cached_anchors], dtype=np.float64
            )
            om_diurnal_mean = np.array(
                [a["open_meteo_monthly"] for a in cached_diurnal], dtype=np.float64
            )
            om_diurnal_max = np.array(
                [a["open_meteo_tmax"] for a in cached_diurnal], dtype=np.float64
            )
            om_diurnal_min = np.array(
                [a["open_meteo_tmin"] for a in cached_diurnal], dtype=np.float64
            )
            print(
                f"Reusing {reused_count:,} cached hex normals and {len(cached_diurnal)} "
                f"Open-Meteo anchors; calibrating {len(missing_df):,} new hexes ..."
            )
        else:
            raw_means, raw_maxes, raw_mins = self._fetch_open_meteo_anchors()
            om_diurnal_mean = np.array(raw_means, dtype=np.float64)
            om_diurnal_max = np.array(raw_maxes, dtype=np.float64)
            om_diurnal_min = np.array(raw_mins, dtype=np.float64)
            om_anchor_monthly = om_diurnal_mean[: len(self.anchors)]
            anchor_df = pd.DataFrame(
                [
                    {
                        "hex": h3.latlng_to_cell(lat, lng, H3_RESOLUTION),
                        "lat": lat,
                        "lng": lng,
                        "coast_km": 1.0,
                    }
                    for _, lat, lng in self.anchors
                ]
            )
            wc_anchor_monthly = self.worldclim.estimate_monthly_temps_c(anchor_df)
            anchor_deltas = np.clip(om_anchor_monthly - wc_anchor_monthly, -2.5, 3.0)

        wc_missing_monthly = self.worldclim.estimate_monthly_temps_c(missing_df)
        anchor_lats = np.array([lat for _, lat, _ in self.anchors], dtype=np.float64)
        anchor_lngs = np.array([lng for _, _, lng in self.anchors], dtype=np.float64)

        dist_km = _haversine_matrix_km(missing_df, anchor_lats, anchor_lngs)
        weights = 1.0 / (dist_km + 150.0) ** 2
        weights = weights / np.sum(weights, axis=1, keepdims=True)
        hex_deltas = weights @ anchor_deltas

        diurnal_lats = np.array([lat for _, lat, _ in self.diurnal_anchors], dtype=np.float64)
        diurnal_lngs = np.array([lng for _, _, lng in self.diurnal_anchors], dtype=np.float64)
        d_diurnal = _haversine_matrix_km(missing_df, diurnal_lats, diurnal_lngs)
        w_diurnal = 1.0 / (d_diurnal + 90.0) ** 2
        w_diurnal = w_diurnal / np.sum(w_diurnal, axis=1, keepdims=True)

        anchor_high_rise = np.maximum(om_diurnal_max - om_diurnal_mean, 1.0)
        anchor_low_drop = np.maximum(om_diurnal_mean - om_diurnal_min, 1.0)
        coast_km = missing_df["coast_km"].to_numpy(dtype=np.float64)[:, None]
        station_scale = 1.06 + 0.14 * np.clip(coast_km / 120.0, 0.0, 1.0)
        hex_high_rise = (w_diurnal @ anchor_high_rise) * station_scale
        hex_low_drop = (w_diurnal @ anchor_low_drop) * (0.97 * station_scale)

        calibrated_missing = np.round(wc_missing_monthly + hex_deltas, 1)
        calibrated_tmax = np.round(
            np.maximum(calibrated_missing + hex_high_rise, calibrated_missing + 0.8), 1
        )
        calibrated_tmin = np.round(
            np.minimum(calibrated_missing - hex_low_drop, calibrated_missing - 0.8), 1
        )

        for hex_id, row_mean, row_tmax, row_tmin in zip(
            missing_df["hex"].astype(str),
            calibrated_missing,
            calibrated_tmax,
            calibrated_tmin,
        ):
            vals = [round(float(v), 1) for v in row_mean]
            tmax_vals = [round(float(v), 1) for v in row_tmax]
            tmin_vals = [round(float(v), 1) for v in row_tmin]
            coldest_idx = min(range(12), key=lambda i: vals[i])
            warmest_idx = max(range(12), key=lambda i: vals[i])
            t_min = vals[coldest_idx]
            t_max = vals[warmest_idx]
            entry: dict[str, float] = {}
            for field, val in zip(MONTH_FIELD_NAMES, vals):
                entry[field] = val
            for field, val in zip(TMAX_MONTH_FIELD_NAMES, tmax_vals):
                entry[field] = val
            for field, val in zip(TMIN_MONTH_FIELD_NAMES, tmin_vals):
                entry[field] = val
            entry["temp_min_month"] = t_min
            entry["temp_max_month"] = t_max
            entry["temp_swing"] = round(t_max - t_min, 1)
            entry["avg_temp_c"] = round(float(np.mean(vals)), 1)
            entry["coldest_month_low_c"] = tmin_vals[coldest_idx]
            entry["warmest_month_high_c"] = tmax_vals[warmest_idx]
            hex_map[hex_id] = entry

        cache_payload = {
            "version": CLIMATE_CACHE_VERSION,
            "source": "Open-Meteo EC_Earth3P_HR (1991-2020) mean/max/min calibrated WorldClim 2.1 10m",
            "anchors": [
                {
                    "name": name,
                    "lat": lat,
                    "lng": lng,
                    "open_meteo_monthly": [round(float(x), 2) for x in om_row],
                    "worldclim_monthly": [round(float(x), 2) for x in wc_row],
                    "delta_monthly": [round(float(x), 2) for x in delta_row],
                }
                for (name, lat, lng), om_row, wc_row, delta_row in zip(
                    self.anchors, om_anchor_monthly, wc_anchor_monthly, anchor_deltas
                )
            ],
            "diurnal_anchors": [
                {
                    "name": name,
                    "lat": lat,
                    "lng": lng,
                    "open_meteo_monthly": [round(float(x), 2) for x in om_mean_row],
                    "open_meteo_tmax": [round(float(x), 2) for x in om_max_row],
                    "open_meteo_tmin": [round(float(x), 2) for x in om_min_row],
                }
                for (name, lat, lng), om_mean_row, om_max_row, om_min_row in zip(
                    self.diurnal_anchors,
                    om_diurnal_mean,
                    om_diurnal_max,
                    om_diurnal_min,
                )
            ],
            "hexes": hex_map,
        }
        self.cache_path.parent.mkdir(parents=True, exist_ok=True)
        self.cache_path.write_text(
            json.dumps(cache_payload, separators=(",", ":"), ensure_ascii=False),
            encoding="utf-8",
        )
        print(
            f"Saved 1991-2020 calibrated climate normals (mean/high/low) to {self.cache_path} "
            f"({len(hex_map):,} total cached hexes, {self.cache_path.stat().st_size:,} bytes)."
        )

        means = [[float(hex_map[h][field]) for field in MONTH_FIELD_NAMES] for h in hex_ids]
        maxes = [[float(hex_map[h][field]) for field in TMAX_MONTH_FIELD_NAMES] for h in hex_ids]
        mins = [[float(hex_map[h][field]) for field in TMIN_MONTH_FIELD_NAMES] for h in hex_ids]
        return (
            np.array(means, dtype=np.float64),
            np.array(maxes, dtype=np.float64),
            np.array(mins, dtype=np.float64),
        )

    def estimate_monthly_temps_c(self, df: pd.DataFrame) -> np.ndarray:
        return self.estimate_monthly_climate_c(df)[0]


class WorldClimSunshineProvider:
    """Annual sunshine hours computed from WorldClim v2.1 monthly solar radiation."""

    MID_MONTH_DOY = np.array(
        [17, 47, 75, 105, 135, 162, 198, 228, 258, 288, 318, 344], dtype=np.float64
    )[None, :]
    MONTH_DAYS = np.array(
        [31.0, 28.25, 31.0, 30.0, 31.0, 30.0, 31.0, 31.0, 30.0, 31.0, 30.0, 31.0],
        dtype=np.float64,
    )[None, :]

    def __init__(
        self,
        zip_url: str = WORLDCLIM_SRAD_URL,
        zip_path: Path = CACHE_DIR / "wc2.1_10m_srad.zip",
        extract_dir: Path = WORLDCLIM_SRAD_DIR,
    ) -> None:
        self.zip_url = zip_url
        self.zip_path = zip_path
        self.extract_dir = extract_dir

    def _solar_geometry(self, lats: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        phi = np.radians(lats)[:, None]
        delta = 0.409 * np.sin(2.0 * math.pi * self.MID_MONTH_DOY / 365.0 - 1.39)
        dr = 1.0 + 0.033 * np.cos(2.0 * math.pi * self.MID_MONTH_DOY / 365.0)
        ws = np.arccos(np.clip(-np.tan(phi) * np.tan(delta), -1.0, 1.0))
        n_hours = (24.0 / math.pi) * ws
        ra = (
            (24.0 * 60.0 / math.pi)
            * 0.0820
            * dr
            * (ws * np.sin(phi) * np.sin(delta) + np.cos(phi) * np.cos(delta) * np.sin(ws))
        )
        return n_hours, ra

    def estimate_sunshine_hours(self, df: pd.DataFrame) -> np.ndarray:
        tif_paths = _ensure_worldclim_tifs(
            self.zip_url, self.zip_path, self.extract_dir, "wc2.1_10m_srad"
        )
        lats = df["lat"].to_numpy(dtype=np.float64)
        n_hours, ra = self._solar_geometry(lats)
        fallback_srad_kj = np.clip(ra * 0.48 * 1000.0, 0.0, 45000.0)

        monthly_srad_kj = _sample_worldclim_monthly(
            df, tif_paths, 0.0, 45000.0, fallback_srad_kj, "srad"
        )
        rs_mj = monthly_srad_kj / 1000.0
        sun_frac = np.where(
            ra > 0.5,
            np.clip(((rs_mj / np.maximum(ra, 1e-6)) - 0.25) / 0.50, 0.0, 1.0),
            0.0,
        )
        annual_hours = np.sum(sun_frac * n_hours * self.MONTH_DAYS, axis=1)
        return np.rint(np.clip(annual_hours, 400.0, 3800.0)).astype(np.int64)


class CostOfLivingProvider:
    """Eurostat-anchored national price level + urban hub + coastal resort proxy."""

    COUNTRY_BASE_INDEX: dict[str, float] = {
        "Switzerland": 92.0,
        "Norway": 84.0,
        "Iceland": 83.0,
        "Faroe Islands": 82.0,
        "Denmark": 81.0,
        "Jersey": 79.0,
        "Guernsey": 79.0,
        "Ireland": 78.0,
        "Luxembourg": 76.0,
        "Monaco": 95.0,
        "Liechtenstein": 90.0,
        "Sweden": 72.0,
        "Isle of Man": 72.0,
        "Finland": 71.0,
        "Aland": 71.0,
        "Netherlands": 70.0,
        "United Kingdom": 69.0,
        "France": 68.0,
        "Austria": 68.0,
        "Belgium": 67.0,
        "Germany": 66.0,
        "Andorra": 64.0,
        "Italy": 60.0,
        "San Marino": 60.0,
        "Vatican": 62.0,
        "Malta": 58.0,
        "Cyprus": 57.0,
        "Spain": 56.0,
        "Slovenia": 53.0,
        "Estonia": 52.0,
        "Czechia": 51.0,
        "Czech Republic": 51.0,
        "Portugal": 50.0,
        "Greece": 48.0,
        "Slovakia": 47.0,
        "Croatia": 47.0,
        "Northern Cyprus": 46.0,
        "Latvia": 46.0,
        "Lithuania": 45.0,
        "Poland": 42.0,
        "Hungary": 41.0,
        "Montenegro": 39.0,
        "Serbia": 37.0,
        "Republic of Serbia": 37.0,
        "Kosovo": 34.0,
        "Romania": 36.0,
        "Bosnia and Herz.": 35.0,
        "Bosnia and Herzegovina": 35.0,
        "Albania": 35.0,
        "Bulgaria": 34.0,
        "Russia": 34.0,
        "North Macedonia": 33.0,
        "Macedonia": 33.0,
        "Belarus": 32.0,
        "Moldova": 31.0,
        "Ukraine": 28.0,
    }

    def estimate_cost_index(self, df: pd.DataFrame) -> np.ndarray:
        lat = df["lat"].to_numpy(dtype=np.float64)
        lng = df["lng"].to_numpy(dtype=np.float64)
        airport_km = df["airport_km"].to_numpy(dtype=np.float64)
        coast_km = df["coast_km"].to_numpy(dtype=np.float64)

        fallback = np.clip(58.0 - 0.65 * (lng - 5.0) + 0.2 * (lat - 45.0), 28.0, 82.0)
        base = np.array(
            [
                self.COUNTRY_BASE_INDEX.get(str(country), float(fb))
                for country, fb in zip(df["country"], fallback)
            ],
            dtype=np.float64,
        )

        metro_premium = 8.0 * np.exp(-airport_km / 55.0)
        med_resort_premium = (
            3.5 * np.exp(-coast_km / 30.0) * np.clip((45.5 - lat) / 6.0, 0.0, 1.0)
        )
        cost = base + metro_premium + med_resort_premium
        return np.round(np.clip(cost, 1.0, 100.0), 1)


class HousingCostProvider:
    """Regional 1-bedroom monthly rent and ~50 m2 purchase price (EUR).

    Combines Eurostat Housing Price Level Indices (``prc_ppp_ind``, category
    ``A0104``, with full 31-country offline fallback) and market-calibrated base
    levels with H3-aware GeoNames city urbanization, major metro pressure zones,
    airport access, and warm Mediterranean resort multipliers.
    """

    FALLBACK_EUROSTAT_PLI: dict[str, float] = {
        "AT": 113.3, "BE": 130.8, "BG": 38.1, "CH": 214.4, "CY": 92.1, "CZ": 103.3,
        "DE": 113.1, "DK": 185.5, "EE": 97.4, "ES": 96.5, "FI": 129.0, "FR": 122.5,
        "GR": 70.5, "HR": 44.0, "HU": 61.1, "IE": 187.3, "IS": 164.0, "IT": 93.4,
        "LI": 205.0, "LT": 59.7, "LU": 178.4, "LV": 55.0, "MT": 80.1, "NL": 129.8,
        "NO": 99.9, "PL": 49.2, "PT": 80.1, "RO": 52.0, "SE": 112.0, "SI": 77.8,
        "SK": 81.4,
    }

    MARKET_BASE_RENT_EUR: dict[str, float] = {
        # High-cost tier (towns ~€1,350-€1,800/mo | metros ~€2,100-€2,900/mo)
        "CH": 1820.0, "LI": 1760.0, "LU": 1720.0, "IE": 1650.0, "IS": 1600.0,
        "DK": 1520.0, "NO": 1500.0, "NL": 1540.0,
        # Upper-mid Western/Nordic tier (towns ~€850-€1,150/mo | metros ~€1,450-€2,100/mo)
        "AT": 1180.0, "DE": 1180.0, "SE": 1180.0, "FI": 1120.0, "BE": 1140.0,
        "FR": 1120.0,
        # Mediterranean & Central/Southern tier (towns ~€750-€1,000/mo | metros ~€1,250-€1,750/mo)
        "MT": 980.0, "CY": 920.0, "SI": 900.0, "ES": 870.0, "IT": 870.0,
        "PT": 850.0, "CZ": 880.0, "EE": 840.0,
        # Lower-cost Eastern/Balkan tier (towns ~€500-€750/mo | metros ~€850-€1,200/mo)
        "SK": 740.0, "PL": 740.0, "HR": 720.0, "GR": 690.0, "LT": 690.0,
        "HU": 670.0, "LV": 650.0, "RO": 600.0, "BG": 550.0,
    }

    BUY_RENT_YEARS: dict[str, float] = {
        "CH": 21.0, "LI": 20.5, "LU": 20.5, "IE": 18.0, "IS": 18.5, "DK": 18.5,
        "NO": 18.5, "NL": 19.0, "AT": 19.0, "DE": 18.5, "SE": 18.0, "FI": 17.5,
        "BE": 18.0, "FR": 18.5, "MT": 18.0, "CY": 17.5, "SI": 18.5, "ES": 17.0,
        "IT": 17.5, "PT": 17.5, "CZ": 19.5, "EE": 17.5, "SK": 18.5, "PL": 17.5,
        "HR": 18.0, "GR": 16.5, "LT": 16.5, "HU": 17.0, "LV": 16.0, "RO": 15.5,
        "BG": 15.0,
    }

    # (lat, lng, extra_rent_boost, extra_buy_boost, decay_km)
    METRO_PREMIUMS: tuple[tuple[float, float, float, float, float], ...] = (
        (48.8566, 2.3522, 0.48, 0.62, 36.0),    # Paris
        (47.3769, 8.5417, 0.34, 0.40, 28.0),    # Zurich
        (46.2044, 6.1432, 0.34, 0.40, 26.0),    # Geneva
        (52.3676, 4.9041, 0.40, 0.48, 30.0),    # Amsterdam
        (53.3498, -6.2603, 0.36, 0.40, 28.0),   # Dublin
        (49.6116, 6.1319, 0.28, 0.35, 24.0),    # Luxembourg
        (48.1351, 11.5820, 0.38, 0.50, 30.0),   # Munich
        (52.5200, 13.4050, 0.26, 0.32, 30.0),   # Berlin
        (50.1109, 8.6821, 0.24, 0.30, 26.0),    # Frankfurt
        (50.8503, 4.3517, 0.20, 0.25, 26.0),    # Brussels
        (45.4642, 9.1900, 0.38, 0.44, 28.0),    # Milan
        (41.9028, 12.4964, 0.28, 0.34, 28.0),   # Rome
        (41.3874, 2.1686, 0.44, 0.48, 28.0),    # Barcelona
        (40.4168, -3.7038, 0.42, 0.46, 30.0),   # Madrid
        (38.7223, -9.1393, 0.42, 0.48, 26.0),   # Lisbon
        (55.6761, 12.5683, 0.24, 0.30, 26.0),   # Copenhagen
        (59.3293, 18.0686, 0.28, 0.36, 28.0),   # Stockholm
        (59.9139, 10.7522, 0.26, 0.34, 26.0),   # Oslo
        (60.1699, 24.9384, 0.18, 0.24, 26.0),   # Helsinki
        (48.2082, 16.3738, 0.20, 0.26, 26.0),   # Vienna
        (50.0755, 14.4378, 0.28, 0.36, 26.0),   # Prague
        (52.2297, 21.0122, 0.28, 0.34, 28.0),   # Warsaw
        (47.4979, 19.0402, 0.24, 0.28, 26.0),   # Budapest
        (37.9838, 23.7275, 0.22, 0.26, 26.0),   # Athens
        (45.8150, 15.9819, 0.20, 0.24, 24.0),   # Zagreb
        (44.4268, 26.1025, 0.24, 0.28, 26.0),   # Bucharest
        (42.6977, 23.3219, 0.22, 0.26, 24.0),   # Sofia
        (43.7102, 7.2620, 0.26, 0.34, 24.0),    # Nice / Cote d'Azur
        (39.5696, 2.6502, 0.30, 0.40, 28.0),    # Palma de Mallorca
    )

    def __init__(
        self,
        eurostat_url: str = EUROSTAT_HOUSING_PLI_URL,
        cache_path: Path = CACHE_DIR / "eurostat_housing_pli.json",
    ) -> None:
        self.eurostat_url = eurostat_url
        self.cache_path = cache_path

    def _load_eurostat_pli(self) -> dict[str, float]:
        """Fetch or reuse cached Eurostat housing PLI (with 31-country fallback)."""
        merged = dict(self.FALLBACK_EUROSTAT_PLI)
        if self.cache_path.exists() and self.cache_path.stat().st_size > 0:
            try:
                cached = json.loads(self.cache_path.read_text(encoding="utf-8"))
                if isinstance(cached, dict) and cached:
                    for iso2, val in cached.items():
                        if iso2 in ELIGIBLE_ISO2_CODES and isinstance(val, (int, float)):
                            merged[iso2] = float(val)
                    print(
                        f"Using cached Eurostat housing PLI from {self.cache_path.name} "
                        f"({len(cached)} countries)."
                    )
                    return merged
            except (OSError, json.JSONDecodeError):
                pass

        try:
            print("Fetching Eurostat housing price level indices (prc_ppp_ind A0104) ...")
            resp = requests.get(
                self.eurostat_url,
                headers={"User-Agent": "EuropeHexFinder/1.0"},
                timeout=20,
            )
            resp.raise_for_status()
            payload = resp.json()
            geo_idx = payload["dimension"]["geo"]["category"]["index"]
            time_idx = payload["dimension"]["time"]["category"]["index"]
            vals = payload["value"]
            n_time = len(time_idx)
            sorted_times = sorted(time_idx.items(), key=lambda item: item[0], reverse=True)

            fetched: dict[str, float] = {}
            for geo_code, g_i in geo_idx.items():
                iso2 = "GR" if geo_code == "EL" else geo_code
                if iso2 not in ELIGIBLE_ISO2_CODES:
                    continue
                for _, t_i in sorted_times:
                    flat = str(g_i * n_time + t_i)
                    if flat in vals and vals[flat] is not None:
                        fetched[iso2] = float(vals[flat])
                        break

            if fetched:
                merged.update(fetched)
                self.cache_path.parent.mkdir(parents=True, exist_ok=True)
                self.cache_path.write_text(
                    json.dumps(fetched, separators=(",", ":"), sort_keys=True),
                    encoding="utf-8",
                )
                print(
                    f"Cached Eurostat housing PLI for {len(fetched)} countries to "
                    f"{self.cache_path.name}."
                )
                return merged
        except (requests.RequestException, KeyError, TypeError, ValueError) as exc:
            print(f"Eurostat PLI fetch unavailable ({exc}); using built-in 31-country fallback.")

        return merged

    @staticmethod
    def _load_urban_cities(cities_zip: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Extract >=50k cities and capitals inside eligible countries from GeoNames."""
        lats: list[float] = []
        lngs: list[float] = []
        pops: list[float] = []
        is_caps: list[float] = []

        with zipfile.ZipFile(cities_zip) as zf:
            txt_names = [n for n in zf.namelist() if n.lower().endswith(".txt")]
            if not txt_names:
                raise RuntimeError(f"No .txt file found inside {cities_zip}")
            with zf.open(txt_names[0]) as fh:
                for raw_line in fh:
                    cols = raw_line.decode("utf-8").rstrip("\n").split("\t")
                    if len(cols) < 15:
                        continue
                    fcode = cols[7]
                    iso2 = cols[8]
                    if iso2 not in ELIGIBLE_ISO2_CODES or fcode == "PPLX":
                        continue
                    pop = int(cols[14]) if cols[14] else 0
                    if pop >= 50_000 or fcode == "PPLC":
                        lats.append(float(cols[4]))
                        lngs.append(float(cols[5]))
                        pops.append(float(max(pop, 20_000)))
                        is_caps.append(1.0 if fcode == "PPLC" else 0.0)

        return (
            np.asarray(lats, dtype=np.float64),
            np.asarray(lngs, dtype=np.float64),
            np.asarray(pops, dtype=np.float64),
            np.asarray(is_caps, dtype=np.float64),
        )

    def estimate_housing_costs(
        self, df: pd.DataFrame, cities_zip: Path
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Return integer ``(rent_1br_eur, buy_1br_eur, rent_2br_eur, buy_2br_eur)`` arrays for every hexagon."""
        pli_by_iso2 = self._load_eurostat_pli()
        c_lats, c_lngs, c_pops, c_caps = self._load_urban_cities(cities_zip)

        n_hex = len(df)
        urban_boost = np.zeros(n_hex, dtype=np.float64)
        if c_lats.size > 0 and n_hex > 0:
            log_pop = np.log10(c_pops)
            c_strength = (
                np.clip((log_pop - 4.4) / 1.9, 0.05, 1.0) * 0.34 + c_caps * 0.08
            )[None, :]
            c_radius = np.clip(
                18.0 + 18.0 * np.clip((log_pop - 4.5) / 1.7, 0.0, 1.0),
                18.0,
                38.0,
            )[None, :]
            for start in range(0, n_hex, 256):
                end = min(n_hex, start + 256)
                dist_km = _haversine_matrix_km(df.iloc[start:end], c_lats, c_lngs)
                eff_km = np.maximum(dist_km - 15.0, 0.0)
                infl = c_strength * np.exp(-((eff_km / c_radius) ** 1.5))
                urban_boost[start:end] = infl.max(axis=1)

        metro_lats = np.array([m[0] for m in self.METRO_PREMIUMS], dtype=np.float64)
        metro_lngs = np.array([m[1] for m in self.METRO_PREMIUMS], dtype=np.float64)
        metro_r_boost = np.array([m[2] for m in self.METRO_PREMIUMS], dtype=np.float64)[None, :]
        metro_b_boost = np.array([m[3] for m in self.METRO_PREMIUMS], dtype=np.float64)[None, :]
        metro_rad = np.array([m[4] for m in self.METRO_PREMIUMS], dtype=np.float64)[None, :]
        metro_dist = _haversine_matrix_km(df, metro_lats, metro_lngs)
        metro_k = np.exp(-((np.maximum(metro_dist - 15.0, 0.0) / metro_rad) ** 1.6))
        metro_rent_boost = (metro_r_boost * metro_k).max(axis=1)
        metro_buy_boost = (metro_b_boost * metro_k).max(axis=1)

        iso2_series = df["iso_a2"].astype(str)
        base_rent = np.array(
            [
                0.15 * (pli_by_iso2.get(iso, 100.0) * 10.4)
                + 0.85 * self.MARKET_BASE_RENT_EUR.get(iso, 950.0)
                for iso in iso2_series
            ],
            dtype=np.float64,
        )
        buy_years = np.array(
            [self.BUY_RENT_YEARS.get(iso, 18.0) for iso in iso2_series],
            dtype=np.float64,
        )

        lat = df["lat"].to_numpy(dtype=np.float64)
        airport_km = df["airport_km"].to_numpy(dtype=np.float64)
        coast_km = df["coast_km"].to_numpy(dtype=np.float64)
        avg_temp_c = df["avg_temp_c"].to_numpy(dtype=np.float64)

        ap_factor = 0.05 * np.exp(-airport_km / 65.0)
        resort_factor = (
            0.12
            * np.exp(-coast_km / 22.0)
            * np.clip((45.0 - lat) / 6.0, 0.0, 1.0)
            * np.clip((avg_temp_c - 12.0) / 5.0, 0.0, 1.0)
        )
        it_ns = np.array(
            [
                float(np.clip((la - 42.5) / 3.0, -1.0, 1.0)) * 0.12
                if iso == "IT"
                else 0.0
                for iso, la in zip(iso2_series, lat)
            ],
            dtype=np.float64,
        )

        rent_mult = (
            0.90 + urban_boost + metro_rent_boost + ap_factor + resort_factor + it_ns
        )
        buy_mult = (
            0.88
            + urban_boost * 1.06
            + metro_buy_boost
            + ap_factor * 1.05
            + resort_factor * 1.15
            + it_ns
        )

        rent_1br_eur = (
            np.rint(np.clip(base_rent * rent_mult, 450.0, 3200.0) / 10.0) * 10.0
        ).astype(np.int64)
        buy_1br_eur = (
            np.rint(
                np.clip(base_rent * 12.0 * buy_years * buy_mult / 1000.0, 75.0, 740.0)
            )
            * 1000
        ).astype(np.int64)

        urban_rent_intensity = np.clip((urban_boost + metro_rent_boost) / 0.85, 0.0, 1.0)
        urban_buy_intensity = np.clip((urban_boost + metro_buy_boost) / 0.90, 0.0, 1.0)
        mult_2br_rent = 1.35 + 0.13 * urban_rent_intensity
        mult_2br_buy = 1.36 + 0.12 * urban_buy_intensity
        rent_2br_eur = (
            np.rint(np.clip(rent_1br_eur * mult_2br_rent, 600.0, 4800.0) / 10.0) * 10.0
        ).astype(np.int64)
        buy_2br_eur = (
            np.rint(np.clip(buy_1br_eur * mult_2br_buy / 1000.0, 100.0, 1100.0)) * 1000
        ).astype(np.int64)

        return rent_1br_eur, buy_1br_eur, rent_2br_eur, buy_2br_eur


def _map_country_values(
    countries: pd.Series, table: dict[str, float], default: float
) -> np.ndarray:
    """Map country names to baseline float values using ``table``."""
    return np.array(
        [table.get(str(country), default) for country in countries],
        dtype=np.float64,
    )


class HighSpeedRailProvider:
    """Vectorized Haversine distance to major European High-Speed Rail hubs."""

    # Curated European HSR / fast intercity rail stations: (name, iso_a2, lat, lng)
    STATIONS: tuple[tuple[str, str, float, float], ...] = (
        # France (TGV)
        ("Paris Gare de Lyon / Nord", "FR", 48.8443, 2.3744),
        ("Lille-Europe", "FR", 50.6394, 3.0757),
        ("Lyon Part-Dieu", "FR", 45.7606, 4.8594),
        ("Marseille Saint-Charles", "FR", 43.3028, 5.3806),
        ("Aix-en-Provence TGV", "FR", 43.4552, 5.3173),
        ("Avignon TGV", "FR", 43.9219, 4.7861),
        ("Montpellier Saint-Roch", "FR", 43.6047, 3.8806),
        ("Nîmes Pont du Gard", "FR", 43.8008, 4.4922),
        ("Perpignan", "FR", 42.6961, 2.8794),
        ("Bordeaux Saint-Jean", "FR", 44.8258, -0.5567),
        ("Toulouse Matabiau", "FR", 43.6111, 1.4539),
        ("Nantes", "FR", 47.2172, -1.5419),
        ("Rennes", "FR", 48.1036, -1.6725),
        ("Tours Saint-Pierre-des-Corps", "FR", 47.3861, 0.7236),
        ("Le Mans", "FR", 47.9956, 0.1925),
        ("Poitiers", "FR", 46.5822, 0.3331),
        ("Angoulême", "FR", 45.6536, 0.1647),
        ("Strasbourg", "FR", 48.5850, 7.7347),
        ("Reims / Champagne-Ardenne TGV", "FR", 49.2147, 3.9947),
        ("Lorraine TGV / Metz", "FR", 48.9478, 6.1694),
        ("Dijon-Ville", "FR", 47.3233, 5.0272),
        ("Valence TGV", "FR", 44.9919, 4.9786),
        ("Nice-Ville", "FR", 43.7044, 7.2619),
        # Spain (AVE / Iryo / Ouigo)
        ("Madrid Atocha / Chamartín", "ES", 40.4065, -3.6908),
        ("Barcelona Sants", "ES", 41.3792, 2.1403),
        ("Zaragoza Delicias", "ES", 41.6586, -0.9114),
        ("Camp de Tarragona", "ES", 41.1967, 1.2739),
        ("Girona", "ES", 41.9794, 2.8169),
        ("Figueres Vilafant", "ES", 42.2647, 2.9436),
        ("Lleida Pirineus", "ES", 41.6206, 0.6328),
        ("Valencia Joaquín Sorolla", "ES", 39.4614, -0.3814),
        ("Alicante Terminal", "ES", 38.3442, -0.4953),
        ("Murcia del Carmen", "ES", 37.9744, -1.1300),
        ("Cuenca Fernando Zóbel", "ES", 40.0442, -2.1444),
        ("Albacete Los Llanos", "ES", 38.9994, -1.8489),
        ("Córdoba", "ES", 37.8883, -4.7897),
        ("Sevilla Santa Justa", "ES", 37.3919, -5.9756),
        ("Málaga María Zambrano", "ES", 36.7117, -4.4319),
        ("Granada", "ES", 37.1842, -3.6089),
        ("Antequera Santa Ana", "ES", 37.0711, -4.6400),
        ("Valladolid Campo Grande", "ES", 41.6417, -4.7281),
        ("Segovia Guiomar", "ES", 40.9108, -4.0942),
        ("León", "ES", 42.5961, -5.5819),
        ("Burgos Rosa Manzano", "ES", 42.3694, -3.6669),
        ("Zamora", "ES", 41.5122, -5.7361),
        ("Ourense", "ES", 42.3497, -7.8719),
        ("Santiago de Compostela", "ES", 42.8706, -8.5444),
        ("A Coruña", "ES", 43.3522, -8.4097),
        ("Vigo Urzáiz", "ES", 42.2347, -8.7114),
        ("Toledo", "ES", 39.8622, -4.0111),
        # Italy (Frecciarossa / Italo)
        ("Milano Centrale", "IT", 45.4859, 9.2043),
        ("Torino Porta Susa", "IT", 45.0725, 7.6661),
        ("Bologna Centrale", "IT", 44.5058, 11.3417),
        ("Firenze Santa Maria Novella", "IT", 43.7764, 11.2478),
        ("Roma Termini", "IT", 41.9010, 12.5020),
        ("Napoli Centrale", "IT", 40.8528, 14.2725),
        ("Salerno", "IT", 40.6750, 14.7725),
        ("Reggio Emilia AV Mediopadana", "IT", 44.7239, 10.6544),
        ("Brescia", "IT", 45.5328, 10.2131),
        ("Verona Porta Nuova", "IT", 45.4289, 10.9825),
        ("Padova", "IT", 45.4172, 11.8803),
        ("Venezia Mestre", "IT", 45.4822, 12.2317),
        ("Trieste Centrale", "IT", 45.6575, 13.7725),
        ("Genova Piazza Principe", "IT", 44.4169, 8.9219),
        ("Bari Centrale", "IT", 41.1181, 16.8694),
        ("Lecce", "IT", 40.3458, 18.1667),
        ("Foggia", "IT", 41.4644, 15.5553),
        ("Ancona", "IT", 43.6083, 13.4978),
        ("Rimini", "IT", 44.0639, 12.5739),
        # Germany (ICE)
        ("Berlin Hbf", "DE", 52.5251, 13.3694),
        ("Hamburg Hbf", "DE", 53.5530, 10.0067),
        ("München Hbf", "DE", 48.1402, 11.5583),
        ("Frankfurt (Main) Hbf", "DE", 50.1072, 8.6638),
        ("Köln Hbf", "DE", 50.9432, 6.9589),
        ("Düsseldorf Hbf", "DE", 51.2199, 6.7943),
        ("Duisburg Hbf", "DE", 51.4297, 6.7758),
        ("Essen Hbf", "DE", 51.4514, 7.0139),
        ("Dortmund Hbf", "DE", 51.5178, 7.4592),
        ("Hannover Hbf", "DE", 52.3767, 9.7417),
        ("Göttingen", "DE", 51.5367, 9.9261),
        ("Kassel-Wilhelmshöhe", "DE", 51.3125, 9.4464),
        ("Würzburg Hbf", "DE", 49.8017, 9.9358),
        ("Nürnberg Hbf", "DE", 49.4456, 11.0828),
        ("Ingolstadt Hbf", "DE", 48.7444, 11.4375),
        ("Stuttgart Hbf", "DE", 48.7840, 9.1816),
        ("Mannheim Hbf", "DE", 49.4797, 8.4694),
        ("Karlsruhe Hbf", "DE", 48.9936, 8.4008),
        ("Freiburg (Breisgau) Hbf", "DE", 47.9978, 7.8414),
        ("Ulm Hbf", "DE", 48.3994, 9.9825),
        ("Augsburg Hbf", "DE", 48.3653, 10.8858),
        ("Erfurt Hbf", "DE", 50.9725, 11.0383),
        ("Leipzig Hbf", "DE", 51.3455, 12.3821),
        ("Halle (Saale) Hbf", "DE", 51.4775, 11.9872),
        ("Dresden Hbf", "DE", 51.0406, 13.7322),
        ("Bremen Hbf", "DE", 53.0831, 8.8136),
        ("Münster (Westf) Hbf", "DE", 51.9567, 7.6358),
        ("Aachen Hbf", "DE", 50.7678, 6.0914),
        # Belgium & Netherlands
        ("Bruxelles-Midi", "BE", 50.8357, 4.3365),
        ("Antwerpen-Centraal", "BE", 51.2172, 4.4211),
        ("Liège-Guillemins", "BE", 50.6244, 5.5667),
        ("Amsterdam Centraal", "NL", 52.3791, 4.9003),
        ("Schiphol Airport", "NL", 52.3094, 4.7619),
        ("Rotterdam Centraal", "NL", 51.9244, 4.4692),
        ("Breda", "NL", 51.5956, 4.7800),
        # Switzerland
        ("Zürich HB", "CH", 47.3779, 8.5402),
        ("Basel SBB", "CH", 47.5474, 7.5896),
        ("Bern", "CH", 46.9489, 7.4391),
        ("Genève-Cornavin", "CH", 46.2102, 6.1424),
        ("Lausanne", "CH", 46.5168, 6.6291),
        ("Lugano", "CH", 46.0056, 8.9467),
        ("Brig", "CH", 46.3194, 7.9881),
        # Austria
        ("Wien Hbf", "AT", 48.1852, 16.3761),
        ("St. Pölten Hbf", "AT", 48.2083, 15.6253),
        ("Linz Hbf", "AT", 48.2903, 14.2922),
        ("Salzburg Hbf", "AT", 47.8131, 13.0458),
        ("Innsbruck Hbf", "AT", 47.2633, 11.4008),
        ("Graz Hbf", "AT", 47.0722, 15.4172),
        ("Klagenfurt Hbf", "AT", 46.6156, 14.3136),
        # Nordics
        ("Stockholm Central", "SE", 59.3300, 18.0581),
        ("Göteborg Central", "SE", 57.7089, 11.9733),
        ("Malmö Central", "SE", 55.6092, 13.0003),
        ("Linköping Central", "SE", 58.4167, 15.6258),
        ("Norrköping Central", "SE", 58.5964, 16.1833),
        ("Uppsala Central", "SE", 59.8583, 17.6461),
        ("København H", "DK", 55.6728, 12.5644),
        ("Odense", "DK", 55.4017, 10.3867),
        ("Aarhus H", "DK", 56.1500, 10.2044),
        ("Oslo S", "NO", 59.9108, 10.7525),
        ("Oslo Airport Gardermoen", "NO", 60.1939, 11.0972),
        ("Drammen", "NO", 59.7400, 10.2044),
        ("Helsinki Central", "FI", 60.1719, 24.9414),
        ("Tampere", "FI", 61.4986, 23.7739),
        ("Turku", "FI", 60.4539, 22.2533),
        ("Lahti", "FI", 60.9767, 25.6572),
        ("Seinäjoki", "FI", 62.7917, 22.8453),
        ("Oulu", "FI", 65.0114, 25.4839),
        # Poland, Czechia, Slovakia, Hungary
        ("Warszawa Centralna", "PL", 52.2289, 21.0033),
        ("Kraków Główny", "PL", 50.0683, 19.9475),
        ("Gdańsk Główny", "PL", 54.3561, 18.6442),
        ("Katowice", "PL", 50.2578, 19.0175),
        ("Wrocław Główny", "PL", 51.0989, 17.0367),
        ("Poznań Główny", "PL", 52.4022, 16.9122),
        ("Praha hl.n.", "CZ", 50.0831, 14.4353),
        ("Brno hl.n.", "CZ", 49.1908, 16.6128),
        ("Ostrava hl.n.", "CZ", 49.8511, 18.2675),
        ("Bratislava hl.st.", "SK", 48.1589, 17.1067),
        ("Budapest Keleti", "HU", 47.5003, 19.0839),
        ("Győr", "HU", 47.6822, 17.6344),
        # Portugal & Greece
        ("Lisboa Oriente", "PT", 38.7678, -9.0992),
        ("Porto Campanhã", "PT", 41.1489, -8.5856),
        ("Coimbra-B", "PT", 40.2239, -8.4408),
        ("Braga", "PT", 41.5489, -8.4344),
        ("Faro", "PT", 37.0189, -7.9397),
        ("Athens Larissa Station", "GR", 37.9922, 23.7206),
        ("Larissa", "GR", 39.6292, 22.4219),
        ("Thessaloniki", "GR", 40.6444, 22.9289),
    )

    @staticmethod
    def _densify_geojson_vertices(
        hsr_geojson_path: Path, max_step_km: float = 10.0
    ) -> tuple[np.ndarray, np.ndarray, list[str]]:
        """Extract and densify (lat, lng, corridor_name) vertices from HSR GeoJSON."""
        payload = json.loads(hsr_geojson_path.read_text(encoding="utf-8"))
        lats: list[float] = []
        lngs: list[float] = []
        names: list[str] = []

        for feat in payload.get("features") or []:
            geom = feat.get("geometry") or {}
            geom_type = geom.get("type")
            raw_coords = geom.get("coordinates") or []
            if geom_type == "LineString":
                coord_seqs = [raw_coords]
            elif geom_type == "MultiLineString":
                coord_seqs = list(raw_coords)
            else:
                continue

            corridor_name = str((feat.get("properties") or {}).get("name") or "").strip()
            for seq in coord_seqs:
                if len(seq) < 2:
                    continue
                for idx, pt in enumerate(seq):
                    lng1, lat1 = float(pt[0]), float(pt[1])
                    if idx == 0:
                        lats.append(lat1)
                        lngs.append(lng1)
                        names.append(corridor_name)
                        continue
                    lng0, lat0 = float(seq[idx - 1][0]), float(seq[idx - 1][1])
                    seg_km = _scalar_haversine_km(lat0, lng0, lat1, lng1)
                    if seg_km > max_step_km:
                        steps = max(2, math.ceil(seg_km / max_step_km))
                        for k in range(1, steps):
                            t = k / steps
                            lats.append(lat0 + (lat1 - lat0) * t)
                            lngs.append(lng0 + (lng1 - lng0) * t)
                            names.append(corridor_name)
                    lats.append(lat1)
                    lngs.append(lng1)
                    names.append(corridor_name)

        return (
            np.asarray(lats, dtype=np.float64),
            np.asarray(lngs, dtype=np.float64),
            names,
        )

    def estimate_hsr(
        self, df: pd.DataFrame, hsr_geojson_path: Path | None = None
    ) -> tuple[np.ndarray, list[str]]:
        """Compute Haversine distance (km) to nearest HSR station or corridor vertex."""
        st_lats = np.array([s[2] for s in self.STATIONS], dtype=np.float64)
        st_lngs = np.array([s[3] for s in self.STATIONS], dtype=np.float64)
        st_idx, st_dist_km = _nearest_point_haversine(df, st_lats, st_lngs)

        if hsr_geojson_path is not None and hsr_geojson_path.exists():
            vert_lats, vert_lngs, vert_names = self._densify_geojson_vertices(
                hsr_geojson_path
            )
            if vert_lats.size > 0:
                corr_idx, corr_dist_km = _nearest_point_haversine(
                    df, vert_lats, vert_lngs
                )
                best_dist_km = np.minimum(st_dist_km, corr_dist_km)
                nearest_names: list[str] = []
                for i in range(len(df)):
                    if float(st_dist_km[i]) <= float(corr_dist_km[i]) + 15.0:
                        nearest_names.append(self.STATIONS[int(st_idx[i])][0])
                    else:
                        corr_name = vert_names[int(corr_idx[i])]
                        if corr_name and corr_name != "High-Speed / Fast Mainline":
                            nearest_names.append(corr_name)
                        else:
                            nearest_names.append("High-Speed Rail Corridor")
                return np.round(best_dist_km, 1), nearest_names

        nearest_names = [self.STATIONS[int(i)][0] for i in st_idx]
        return np.round(st_dist_km, 1), nearest_names


class InternetSpeedProvider:
    """Fixed broadband download speed (Mbps), anchored to Ookla Speedtest Global Index."""

    COUNTRY_BASE_MBPS: dict[str, float] = {
        "Monaco": 320.0,
        "France": 315.0,
        "Iceland": 290.0,
        "Spain": 265.0,
        "Romania": 260.0,
        "Denmark": 245.0,
        "Switzerland": 240.0,
        "Netherlands": 230.0,
        "Liechtenstein": 220.0,
        "Portugal": 215.0,
        "Hungary": 210.0,
        "Poland": 190.0,
        "Sweden": 185.0,
        "Norway": 175.0,
        "Luxembourg": 175.0,
        "Finland": 160.0,
        "Ireland": 155.0,
        "Aland": 150.0,
        "Belgium": 145.0,
        "Malta": 140.0,
        "Lithuania": 140.0,
        "Germany": 125.0,
        "Austria": 120.0,
        "Vatican": 120.0,
        "Italy": 115.0,
        "Slovenia": 115.0,
        "Latvia": 115.0,
        "Cyprus": 110.0,
        "Czechia": 110.0,
        "Estonia": 110.0,
        "Bulgaria": 105.0,
        "San Marino": 105.0,
        "Slovakia": 100.0,
        "Croatia": 95.0,
        "Greece": 90.0,
    }

    def estimate_internet_mbps(self, df: pd.DataFrame) -> np.ndarray:
        base = _map_country_values(df["country"], self.COUNTRY_BASE_MBPS, 120.0)
        airport_km = df["airport_km"].to_numpy(dtype=np.float64)
        urban_factor = 0.72 + 0.48 * np.exp(-airport_km / 85.0)
        return np.rint(np.clip(base * urban_factor, 25.0, 450.0)).astype(np.int64)


class TaxFriendlinessProvider:
    """Tax friendliness index (1-100, higher = more tax friendly)."""

    COUNTRY_TAX_INDEX: dict[str, float] = {
        "Monaco": 98.0,
        "Liechtenstein": 88.0,
        "Bulgaria": 88.0,
        "Estonia": 85.0,
        "Cyprus": 82.0,
        "Romania": 82.0,
        "Hungary": 82.0,
        "Switzerland": 80.0,
        "Vatican": 80.0,
        "Malta": 74.0,
        "Czechia": 73.0,
        "Latvia": 72.0,
        "San Marino": 72.0,
        "Lithuania": 71.0,
        "Slovakia": 65.0,
        "Poland": 65.0,
        "Croatia": 64.0,
        "Luxembourg": 63.0,
        "Greece": 60.0,
        "Portugal": 58.0,
        "Ireland": 54.0,
        "Spain": 54.0,
        "Italy": 53.0,
        "Norway": 50.0,
        "Iceland": 47.0,
        "Germany": 46.0,
        "Netherlands": 46.0,
        "Slovenia": 46.0,
        "Aland": 44.0,
        "Sweden": 42.0,
        "Finland": 42.0,
        "Austria": 40.0,
        "Denmark": 38.0,
        "France": 36.0,
        "Belgium": 32.0,
    }

    def estimate_tax_index(self, df: pd.DataFrame) -> np.ndarray:
        vals = _map_country_values(df["country"], self.COUNTRY_TAX_INDEX, 55.0)
        return np.round(np.clip(vals, 1.0, 100.0), 1)


class EnglishProficiencyProvider:
    """English proficiency index (0-100, anchored to EF EPI 2025 + official status)."""

    COUNTRY_ENGLISH_INDEX: dict[str, float] = {
        "Ireland": 99.0,
        "Malta": 95.0,
        "Netherlands": 94.0,
        "Iceland": 93.0,
        "Croatia": 90.0,
        "Norway": 89.0,
        "Sweden": 88.0,
        "Denmark": 87.0,
        "Cyprus": 86.0,
        "Austria": 86.0,
        "Portugal": 85.0,
        "Greece": 84.0,
        "Germany": 84.0,
        "Belgium": 83.0,
        "Finland": 83.0,
        "Aland": 82.0,
        "Luxembourg": 81.0,
        "Romania": 81.0,
        "Poland": 80.0,
        "Bulgaria": 79.0,
        "Slovenia": 79.0,
        "Hungary": 78.0,
        "Slovakia": 78.0,
        "Lithuania": 77.0,
        "Estonia": 76.0,
        "Czechia": 75.0,
        "Switzerland": 75.0,
        "Liechtenstein": 75.0,
        "Latvia": 73.0,
        "Monaco": 72.0,
        "Spain": 65.0,
        "France": 64.0,
        "Italy": 62.0,
        "Vatican": 62.0,
        "San Marino": 60.0,
    }

    def estimate_english_index(self, df: pd.DataFrame) -> np.ndarray:
        base = _map_country_values(df["country"], self.COUNTRY_ENGLISH_INDEX, 75.0)
        airport_km = df["airport_km"].to_numpy(dtype=np.float64)
        hub_boost = 5.0 * np.exp(-airport_km / 50.0)
        return np.rint(np.clip(base + hub_boost, 1.0, 100.0)).astype(np.int64)


def download_if_missing(url: str, dest: Path) -> Path:
    """Download ``url`` to ``dest`` if not already cached locally."""
    if dest.exists() and dest.stat().st_size > 0:
        print(f"Using cached {dest.name} ({dest.stat().st_size:,} bytes)")
        return dest

    dest.parent.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {url} ...")
    resp = requests.get(
        url,
        headers={"User-Agent": "EuropeHexFinder/1.0"},
        timeout=120,
    )
    resp.raise_for_status()
    tmp_path = dest.with_suffix(dest.suffix + ".tmp")
    tmp_path.write_bytes(resp.content)
    tmp_path.replace(dest)
    print(f"Saved {dest.name} ({dest.stat().st_size:,} bytes)")
    return dest


def _extract_polygonal_geometry(geom: BaseGeometry) -> Polygon | MultiPolygon:
    """Filter a Shapely geometry down to Polygon / MultiPolygon parts for H3."""
    if isinstance(geom, (Polygon, MultiPolygon)):
        return geom
    if hasattr(geom, "geoms"):
        polys: list[Polygon] = []
        for part in geom.geoms:
            if isinstance(part, Polygon) and not part.is_empty:
                polys.append(part)
            elif isinstance(part, MultiPolygon) and not part.is_empty:
                polys.extend(p for p in part.geoms if not p.is_empty)
        if polys:
            return MultiPolygon(polys) if len(polys) > 1 else polys[0]
    raise ValueError(f"Expected polygonal geometry, got {geom.geom_type}")


def _extract_linear_geometry(geom: BaseGeometry) -> LineString | MultiLineString | None:
    """Filter a Shapely geometry down to LineString / MultiLineString parts."""
    if geom.is_empty:
        return None
    if isinstance(geom, (LineString, MultiLineString)):
        return geom
    if isinstance(geom, GeometryCollection) or hasattr(geom, "geoms"):
        lines: list[LineString] = []
        for part in geom.geoms:
            if isinstance(part, LineString) and not part.is_empty:
                lines.append(part)
            elif isinstance(part, MultiLineString) and not part.is_empty:
                lines.extend(line for line in part.geoms if not line.is_empty)
        if not lines:
            return None
        return MultiLineString(lines) if len(lines) > 1 else lines[0]
    return None


def _round_coords(obj: Any, decimals: int = 4) -> Any:
    """Recursively round GeoJSON coordinate arrays to keep file size compact."""
    if isinstance(obj, list):
        return [_round_coords(item, decimals) for item in obj]
    if isinstance(obj, tuple):
        return [_round_coords(item, decimals) for item in obj]
    if isinstance(obj, float):
        return round(obj, decimals)
    return obj


def _resolve_iso_a2(row: pd.Series) -> str:
    for col in ("ISO_A2", "ISO_A2_EH"):
        if col in row and pd.notna(row[col]):
            val = str(row[col]).strip()
            if val and val != "-99":
                return val
    return ""


def load_europe_geometries(
    ne_zip: Path,
) -> tuple[gpd.GeoDataFrame, BaseGeometry, BaseGeometry, BaseGeometry, BaseGeometry]:
    """Load Natural Earth 50m 31-country EU/EEA/Swiss set, land, non-EU land, and coastline."""
    world = gpd.read_file(ne_zip)
    if world.crs is None:
        world = world.set_crs("EPSG:4326")
    else:
        world = world.to_crs("EPSG:4326")

    europe_raw = world[world["ADM0_A3"].isin(ELIGIBLE_ISO3_CODES)].copy()
    if europe_raw.empty:
        raise RuntimeError("No EU/EEA/Switzerland records found in Natural Earth 50m data.")

    # Merge autonomous Finnish Aland islands (ALD) into Finland (FIN) while keeping 31 countries.
    aland_rows = world[world["ADM0_A3"] == "ALD"]
    if not aland_rows.empty and "FIN" in europe_raw["ADM0_A3"].values:
        fin_idx = europe_raw.index[europe_raw["ADM0_A3"] == "FIN"][0]
        europe_raw.loc[fin_idx, "geometry"] = gpd.GeoSeries(
            [europe_raw.loc[fin_idx, "geometry"], *aland_rows.geometry],
            crs="EPSG:4326",
        ).union_all()

    europe_countries = gpd.clip(europe_raw, box(*EUROPE_BBOX))
    europe_countries = europe_countries[~europe_countries.geometry.is_empty].copy()
    europe_land = _extract_polygonal_geometry(europe_countries.geometry.union_all())

    # Expanded padded bbox so Azores, Canaries, Madeira, Iceland, and Cyprus keep true coastlines.
    context_box = box(-35.0, 25.0, 40.0, 75.0)
    world_land = world.geometry.union_all()
    world_land_4326 = world_land.intersection(context_box)
    coastline_4326 = world_land.boundary.intersection(context_box)

    non_eligible_raw = world[~world["ADM0_A3"].isin(ELIGIBLE_ISO3_CODES | {"ALD"})]
    non_eligible_clipped = gpd.clip(non_eligible_raw, context_box)
    non_eligible_land_4326 = non_eligible_clipped.geometry.union_all()

    return (
        europe_countries,
        europe_land,
        coastline_4326,
        world_land_4326,
        non_eligible_land_4326,
    )


def _cell_polygons_4326(hex_ids: list[str] | pd.Series) -> list[Polygon]:
    """Convert H3 cell IDs into Shapely EPSG:4326 Polygons (lng, lat order)."""
    return [
        Polygon([(lng, lat) for lat, lng in h3.cell_to_boundary(cell)])
        for cell in hex_ids
    ]


def generate_h3_grid(
    europe_countries: gpd.GeoDataFrame,
    non_eligible_land_4326: BaseGeometry,
    resolution: int = H3_RESOLUTION,
) -> pd.DataFrame:
    """Fill all eligible land and coastal edges using H3 overlap containment.

    Includes any hexagon overlapping >=1% of eligible EU/EEA/Swiss land (provided
    eligible land >= non-eligible land in border hexes so UK, Russia, Ukraine,
    etc. are excluded), plus representative-point cells for tiny islands and
    microstates.
    """
    candidate_cells: set[str] = set()
    rep_cells: set[str] = set()
    small_island_fallbacks = 0

    for geom in europe_countries.geometry:
        if geom is None or geom.is_empty:
            continue
        poly_geom = _extract_polygonal_geometry(geom)
        polys = list(poly_geom.geoms) if isinstance(poly_geom, MultiPolygon) else [poly_geom]
        for poly in polys:
            if poly.is_empty:
                continue
            poly_cells = h3.polygon_to_cells_experimental(
                h3.geo_to_h3shape(poly), resolution, contain="overlap"
            )
            candidate_cells.update(poly_cells)
            if not poly_cells or poly.area < 0.05:
                pt = poly.representative_point()
                rep_cell = h3.latlng_to_cell(pt.y, pt.x, resolution)
                candidate_cells.add(rep_cell)
                rep_cells.add(rep_cell)
                if not poly_cells:
                    small_island_fallbacks += 1

    if not candidate_cells:
        raise RuntimeError(f"Generated 0 H3 cells at resolution {resolution}.")

    sorted_candidates = sorted(candidate_cells)
    hex_polys_3035 = gpd.GeoDataFrame(
        {"hex": sorted_candidates},
        geometry=_cell_polygons_4326(sorted_candidates),
        crs="EPSG:4326",
    ).to_crs("EPSG:3035")

    eu_union_3035 = europe_countries.to_crs("EPSG:3035").geometry.union_all()
    non_eu_union_3035 = (
        gpd.GeoSeries([non_eligible_land_4326], crs="EPSG:4326")
        .to_crs("EPSG:3035")
        .iloc[0]
    )

    hex_area = np.maximum(hex_polys_3035.geometry.area.to_numpy(dtype=np.float64), 1.0)
    eu_frac = (
        hex_polys_3035.geometry.intersection(eu_union_3035).area.to_numpy(dtype=np.float64)
        / hex_area
    )
    non_eu_frac = (
        hex_polys_3035.geometry.intersection(non_eu_union_3035).area.to_numpy(dtype=np.float64)
        / hex_area
    )
    is_rep = np.array([c in rep_cells for c in sorted_candidates], dtype=bool)

    keep_mask = is_rep | ((eu_frac >= 0.01) & (eu_frac >= non_eu_frac))
    cells = [c for c, keep in zip(sorted_candidates, keep_mask) if keep]

    print(
        f"Generated {len(cells):,} H3 Resolution {resolution} overlap cells "
        f"(filtered from {len(sorted_candidates):,} candidates; "
        f"{small_island_fallbacks} zero-overlap island fallbacks)."
    )

    records = []
    for cell in cells:
        lat, lng = h3.cell_to_latlng(cell)
        records.append({"hex": cell, "lat": round(lat, 5), "lng": round(lng, 5)})
    return pd.DataFrame(records)


def export_country_borders(
    europe_countries: gpd.GeoDataFrame,
    output_path: Path = BORDERS_OUTPUT_PATH,
) -> Path:
    """Export simplified EU/EEA/Swiss country borders GeoJSON."""
    eastern_clip_strip = LineString([(EUROPE_BBOX[2], 26.0), (EUROPE_BBOX[2], 73.0)]).buffer(
        0.015
    )

    features: list[dict[str, Any]] = []
    for _, row in europe_countries.iterrows():
        boundary = row.geometry.boundary.difference(eastern_clip_strip)
        simplified = boundary.simplify(0.02, preserve_topology=True)
        linear = _extract_linear_geometry(simplified)
        if linear is None:
            continue

        geom_dict = mapping(linear)
        geom_dict["coordinates"] = _round_coords(geom_dict["coordinates"], 4)
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "name": str(row.get("ADMIN", "")),
                    "iso3": str(row.get("ADM0_A3", "")),
                    "iso_a2": _resolve_iso_a2(row),
                },
                "geometry": geom_dict,
            }
        )

    geojson = {"type": "FeatureCollection", "features": features}
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as f:
        json.dump(geojson, f, separators=(",", ":"), ensure_ascii=False)

    print(
        f"Exported {len(features)} country border features to {output_path} "
        f"({output_path.stat().st_size:,} bytes)"
    )
    return output_path


def export_major_cities(
    cities_zip: Path,
    output_path: Path = CITIES_OUTPUT_PATH,
    min_population: int = CITY_MIN_POPULATION,
) -> list[dict[str, Any]]:
    """Export EU/EEA/Swiss cities with city-limits population >= ``min_population``."""
    min_lng, min_lat, max_lng, max_lat = EUROPE_BBOX
    cities: list[dict[str, Any]] = []

    with zipfile.ZipFile(cities_zip) as zf:
        txt_names = [n for n in zf.namelist() if n.lower().endswith(".txt")]
        if not txt_names:
            raise RuntimeError(f"No .txt file found inside {cities_zip}")
        with zf.open(txt_names[0]) as fh:
            for raw_line in fh:
                cols = raw_line.decode("utf-8").rstrip("\n").split("\t")
                if len(cols) < 15:
                    continue
                geoname_id = cols[0]
                raw_name = cols[1]
                lat = float(cols[4])
                lng = float(cols[5])
                fcode = cols[7]
                iso = cols[8]
                pop = int(cols[14]) if cols[14] else 0
                effective_pop = CITY_POP_OVERRIDES.get(geoname_id, pop)

                if iso not in ELIGIBLE_ISO2_CODES:
                    continue
                if fcode == "PPLX":
                    continue
                if not (min_lng <= lng <= max_lng and min_lat <= lat <= max_lat):
                    continue
                if effective_pop < min_population:
                    continue

                cities.append(
                    {
                        "name": CITY_DISPLAY_NAMES.get(raw_name, raw_name),
                        "country_iso": iso,
                        "country_iso3": ISO2_TO_ISO3[iso],
                        "lat": round(lat, 4),
                        "lng": round(lng, 4),
                        "population": effective_pop,
                        "is_capital": fcode == "PPLC",
                    }
                )

    cities.sort(key=lambda c: c["population"], reverse=True)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as f:
        json.dump(cities, f, separators=(",", ":"), ensure_ascii=False)

    print(
        f"Exported {len(cities)} EU/EEA/Switzerland cities (>= {min_population:,} pop) "
        f"to {output_path} ({output_path.stat().st_size:,} bytes)"
    )
    return cities


def _scalar_haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Compute scalar Haversine great-circle distance in kilometers."""
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = (
        math.sin(dlat / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlng / 2.0) ** 2
    )
    return 2.0 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def fetch_overpass_json(
    query: str,
    cache_path: Path,
    timeout_s: int = 120,
) -> dict[str, Any]:
    """Fetch Overpass API JSON with multi-endpoint retry, validation, and disk cache."""
    if cache_path.exists() and cache_path.stat().st_size > 0:
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(cached, dict) and isinstance(cached.get("elements"), list):
                print(f"Using cached Overpass response {cache_path.name} ({len(cached['elements']):,} elements)")
                return cached
        except (OSError, json.JSONDecodeError):
            pass

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    backoffs = (8, 18, 35, 60)
    last_error: Exception | None = None

    for round_idx, wait_s in enumerate(backoffs):
        for endpoint in OVERPASS_ENDPOINTS:
            try:
                print(f"Querying {endpoint} -> {cache_path.name} (attempt {round_idx + 1}/{len(backoffs)}) ...")
                resp = requests.post(
                    endpoint,
                    data={"data": query},
                    headers={"User-Agent": "EuropeHexFinder/1.0"},
                    timeout=timeout_s,
                )
                if resp.status_code != 200:
                    last_error = RuntimeError(f"{endpoint} HTTP {resp.status_code}")
                    print(f"  Overpass {endpoint} returned HTTP {resp.status_code}; trying fallback/backoff ...")
                    continue

                text = resp.text.lstrip()
                if not text.startswith("{"):
                    last_error = RuntimeError(f"{endpoint} returned non-JSON payload")
                    print(f"  Overpass {endpoint} returned HTML/XML error; trying fallback/backoff ...")
                    continue

                payload = resp.json()
                remark = str(payload.get("remark", "")).lower()
                if "error" in remark or "timed out" in remark or not isinstance(payload.get("elements"), list):
                    last_error = RuntimeError(f"{endpoint} Overpass remark: {payload.get('remark')}")
                    print(f"  Overpass remark error ({payload.get('remark')}); retrying ...")
                    continue

                tmp_path = cache_path.with_suffix(".tmp")
                tmp_path.write_text(
                    json.dumps(payload, separators=(",", ":"), ensure_ascii=False),
                    encoding="utf-8",
                )
                tmp_path.replace(cache_path)
                print(f"  Cached {cache_path.name} ({len(payload['elements']):,} elements, {cache_path.stat().st_size:,} bytes)")
                time.sleep(5)
                return payload
            except (requests.RequestException, ValueError) as exc:
                last_error = exc
                print(f"  Overpass error on {endpoint}: {exc}")

        if round_idx < len(backoffs) - 1:
            print(f"  Waiting {wait_s}s before next Overpass retry round ...")
            time.sleep(wait_s)

    raise RuntimeError(f"Failed Overpass query for {cache_path.name}: {last_error}")


def fetch_overpass_tiled(
    query_template: str,
    cache_prefix: str,
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    tile_bboxes: tuple[tuple[str, float, float, float, float], ...] = OVERPASS_TILE_BBOXES,
) -> list[dict[str, Any]]:
    """Fetch regional Overpass tiles and deduplicate elements by (type, id)."""
    seen: dict[tuple[str, int], dict[str, Any]] = {}
    for tile_name, south, west, north, east in tile_bboxes:
        query = query_template.format(s=south, w=west, n=north, e=east)
        cache_path = overlays_cache_dir / f"{cache_prefix}_{tile_name}.json"
        payload = fetch_overpass_json(query, cache_path)
        elements = payload.get("elements", [])
        n_ways = sum(1 for el in elements if el.get("type") == "way")
        n_rels = sum(1 for el in elements if el.get("type") == "relation")
        print(
            f"  Region {tile_name} ({south},{west},{north},{east}): "
            f"{n_ways:,} ways, {n_rels:,} relations ({len(elements):,} elements)"
        )
        for el in elements:
            el_type = str(el.get("type", ""))
            el_id = int(el.get("id", 0))
            if el_type and el_id:
                seen[(el_type, el_id)] = el
    return list(seen.values())


def _iter_merged_linestrings(geoms: list[LineString]) -> list[LineString]:
    """Merge connected LineStrings and emit individual non-empty LineString parts."""
    if not geoms:
        return []
    merged = linemerge(geoms) if len(geoms) > 1 else geoms[0]
    if isinstance(merged, LineString):
        return [merged] if not merged.is_empty and len(merged.coords) >= 2 else []
    if isinstance(merged, MultiLineString) or hasattr(merged, "geoms"):
        return [
            g for g in merged.geoms
            if isinstance(g, LineString) and not g.is_empty and len(g.coords) >= 2
        ]
    return []


def _write_compact_json(data: Any, output_path: Path, label: str) -> Path:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = output_path.with_suffix(output_path.suffix + ".tmp")
    tmp_path.write_text(
        json.dumps(data, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    tmp_path.replace(output_path)
    count = len(data["features"]) if isinstance(data, dict) and "features" in data else len(data)
    print(f"Exported {count:,} {label} to {output_path} ({output_path.stat().st_size:,} bytes)")
    return output_path


def export_airports_overlay(
    airports_csv: Path,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> Path:
    """Export major EU/EEA/Swiss large_airport points for the map overlay."""
    airports = pd.read_csv(airports_csv)
    eu_large = (
        airports[
            (airports["type"] == "large_airport")
            & (airports["iso_country"].isin(ELIGIBLE_ISO2_CODES))
            & (airports["iata_code"].fillna("") != "ECN")
            & (airports["longitude_deg"].between(EUROPE_BBOX[0], EUROPE_BBOX[2]))
            & (airports["latitude_deg"].between(EUROPE_BBOX[1], EUROPE_BBOX[3]))
        ]
        .dropna(subset=["latitude_deg", "longitude_deg", "name"])
        .sort_values("name")
    )
    records = [
        {
            "name": str(row["name"]).strip(),
            "iata": str(row["iata_code"]).strip() if pd.notna(row["iata_code"]) else "",
            "city": str(row["municipality"]).strip() if pd.notna(row["municipality"]) else "",
            "lat": round(float(row["latitude_deg"]), 5),
            "lng": round(float(row["longitude_deg"]), 5),
        }
        for _, row in eu_large.iterrows()
    ]
    return _write_compact_json(records, output_dir / "airports.json", "major airports overlay")


def export_ikea_overlay(
    europe_land: BaseGeometry,
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> Path:
    """Export deduplicated IKEA store locations inside the 31 eligible countries."""
    cache_path = overlays_cache_dir / "ikea_stores_raw.json"
    query = '[out:json][timeout:120]; nwr["brand"="IKEA"](27,-32,72,35.5); out center;'
    try:
        elements = fetch_overpass_json(query, cache_path).get("elements", [])
    except RuntimeError:
        elements = fetch_overpass_tiled(
            '[out:json][timeout:120]; nwr["brand"="IKEA"]({s},{w},{n},{e}); out center;',
            "ikea",
            overlays_cache_dir,
        )

    excluded_amenities = frozenset({
        "restaurant", "cafe", "fast_food", "parking", "charging_station", "toilets", "bistro"
    })
    eligible_mask = europe_land.buffer(0.02)

    candidates: list[dict[str, Any]] = []
    for el in elements:
        tags = el.get("tags") or {}
        if str(tags.get("amenity", "")).lower() in excluded_amenities:
            continue
        if tags.get("highway") or tags.get("public_transport"):
            continue
        center = el.get("center") or {}
        lat = el.get("lat", center.get("lat"))
        lng = el.get("lon", center.get("lon"))
        if lat is None or lng is None:
            continue
        lat_f, lng_f = float(lat), float(lng)
        if not eligible_mask.contains(Point(lng_f, lat_f)):
            continue

        name = str(tags.get("name") or tags.get("brand") or "IKEA").strip()
        city = str(
            tags.get("addr:city")
            or tags.get("addr:town")
            or tags.get("addr:suburb")
            or tags.get("addr:municipality")
            or ""
        ).strip()
        priority = (
            (3 if tags.get("shop") == "furniture" else 1)
            + (2 if city else 0)
            + (1 if el.get("type") in ("way", "relation") else 0)
        )
        candidates.append({
            "name": name,
            "city": city,
            "lat": round(lat_f, 5),
            "lng": round(lng_f, 5),
            "_priority": priority,
        })

    # Deduplicate co-located nodes/ways representing the same store (< 1.5 km apart)
    candidates.sort(key=lambda r: r["_priority"], reverse=True)
    deduped: list[dict[str, Any]] = []
    for cand in candidates:
        too_close = any(
            _scalar_haversine_km(cand["lat"], cand["lng"], kept["lat"], kept["lng"]) < 1.5
            for kept in deduped
        )
        if not too_close:
            deduped.append({
                "name": cand["name"],
                "city": cand["city"],
                "lat": cand["lat"],
                "lng": cand["lng"],
            })

    deduped.sort(key=lambda r: (r["city"] or r["name"], r["name"]))
    return _write_compact_json(deduped, output_dir / "ikea_stores.json", "IKEA stores overlay")


def _parse_speed_kmh(maxspeed: str) -> float:
    """Parse numeric speed from OSM maxspeed strings (km/h or mph) for ranking."""
    s = maxspeed.strip().lower()
    if not s:
        return 0.0
    m = re.search(r"(\d+(?:\.\d+)?)", s)
    if not m:
        return 0.0
    val = float(m.group(1))
    if "mph" in s:
        val *= 1.60934
    return val


def export_hsr_overlay(
    europe_land: BaseGeometry,
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> Path:
    """Export simplified HSR train-route corridors & dedicated HSR tracks in the 31 countries."""
    # Remove stale legacy HSR caches before fetching updated relation+track dataset
    for legacy_tile in ("sw", "se", "nw", "ne"):
        legacy_path = overlays_cache_dir / f"hsr_{legacy_tile}.json"
        if legacy_path.exists():
            legacy_path.unlink()
    for stale_path in overlays_cache_dir.glob("hsr_v2_*.json"):
        stale_path.unlink()

    hsr_rels_query = (
        '[out:json][timeout:120];\n'
        'relation["route"="train"]({s},{w},{n},{e})->.trains;\n'
        '(\n'
        '  relation.trains["highspeed"="yes"];\n'
        '  relation.trains["service"~"high_speed|highspeed",i];\n'
        '  relation.trains["name"~"Frecciarossa|Frecciargento|Italo|Railjet|RJX|Westbahn|TGV|Lyria|Eurostar|Thalys|OUIGO|Iryo|Avlo|Alvia|Avant|Pendolino|Alfa Pendular|X 2000|X2000|Snabbtåg|Intercity Direct|(^|[^A-Za-z])(AVE|ICE|RJ|EIP)([^A-Za-z]|$)",i]["service"!~"^(regional|commuter|suburban|light_rail|industrial|tourism)$",i];\n'
        '  relation.trains["brand"~"Frecciarossa|Frecciargento|Italo|Railjet|Westbahn|TGV|Eurostar|ICE|AVE|OUIGO|Iryo|Pendolino",i]["service"!~"^(regional|commuter|suburban|light_rail|industrial|tourism)$",i];\n'
        '  relation.trains["ref"~"^(Frecciarossa|Frecciargento|Italo|RJ|RJX|TGV|ICE|AVE|OUIGO|Iryo|EIP)([^A-Za-z]|$)",i]["service"!~"^(regional|commuter|suburban|light_rail|industrial|tourism)$",i];\n'
        ')->.hsr_rels;\n'
        'way(r.hsr_rels)["railway"="rail"]({s},{w},{n},{e});\n'
        'out tags geom;'
    )
    rel_ways = fetch_overpass_tiled(
        hsr_rels_query,
        "hsr_v3_rels",
        overlays_cache_dir,
        tile_bboxes=HSR_TILE_BBOXES,
    )

    hsr_tracks_query = (
        '[out:json][timeout:120];\n'
        'way["highspeed"="yes"]["railway"="rail"]({s},{w},{n},{e});\n'
        'out tags geom;'
    )
    track_ways = fetch_overpass_tiled(
        hsr_tracks_query,
        "hsr_v3_tracks",
        overlays_cache_dir,
        tile_bboxes=HSR_TRACK_TILE_BBOXES,
    )

    unique_ways: dict[int, dict[str, Any]] = {}
    for el in (*rel_ways, *track_ways):
        if el.get("type") != "way":
            continue
        way_id = int(el.get("id", 0))
        if way_id:
            unique_ways[way_id] = el

    print(
        f"  Pass 1 relation ways: {len(rel_ways):,}, "
        f"Pass 2 dedicated highspeed=yes ways: {len(track_ways):,}, "
        f"Combined unique rail ways: {len(unique_ways):,}"
    )

    clip_mask = europe_land.buffer(0.03)
    grouped_lines: dict[tuple[str, str], list[LineString]] = defaultdict(list)
    grouped_speed: dict[tuple[str, str], tuple[float, str]] = {}

    for el in unique_ways.values():
        tags = el.get("tags") or {}
        if tags.get("railway") != "rail":
            continue
        if str(tags.get("service") or "").strip().lower() in {
            "siding",
            "yard",
            "spur",
            "crossover",
        }:
            continue
        geom_pts = el.get("geometry") or []
        coords = [
            (float(pt["lon"]), float(pt["lat"]))
            for pt in geom_pts
            if "lon" in pt and "lat" in pt
        ]
        if len(coords) < 2:
            continue

        raw_name = str(tags.get("name") or "").strip()
        raw_ref = str(tags.get("ref") or "").strip()
        name = raw_name or (raw_ref if raw_ref and not raw_ref.isdigit() else "")
        operator = str(tags.get("operator") or "").strip()
        maxspeed = str(tags.get("maxspeed") or "").strip()
        key = (name, operator)

        grouped_lines[key].append(LineString(coords))
        speed_kmh = _parse_speed_kmh(maxspeed)
        prev_kmh, _ = grouped_speed.get(key, (-1.0, ""))
        if speed_kmh > prev_kmh:
            grouped_speed[key] = (speed_kmh, maxspeed)

    features: list[dict[str, Any]] = []
    for key, raw_lines in grouped_lines.items():
        name, operator = key
        _, rep_maxspeed = grouped_speed.get(key, (0.0, ""))
        display_name = name or "High-Speed / Fast Mainline"

        for merged_line in _iter_merged_linestrings(raw_lines):
            simplified = merged_line.simplify(0.01, preserve_topology=True)
            if simplified.is_empty or len(simplified.coords) < 2:
                continue
            clipped = simplified.intersection(clip_mask)
            if clipped.is_empty:
                continue
            linear = _extract_linear_geometry(clipped)
            if linear is None:
                continue

            parts = [linear] if isinstance(linear, LineString) else list(linear.geoms)
            for part in parts:
                if part.is_empty or len(part.coords) < 2:
                    continue
                geom_dict = mapping(part)
                geom_dict["coordinates"] = _round_coords(geom_dict["coordinates"], 4)
                features.append({
                    "type": "Feature",
                    "properties": {
                        "name": display_name,
                        "maxspeed": rep_maxspeed,
                        "operator": operator,
                    },
                    "geometry": geom_dict,
                    "_geom": part,
                })

    if features:
        lengths_km = (
            gpd.GeoSeries([f["_geom"] for f in features], crs="EPSG:4326")
            .to_crs("EPSG:3035")
            .length.to_numpy(dtype=np.float64)
            / 1000.0
        )
        features = [
            {k: v for k, v in feat.items() if k != "_geom"}
            for feat, length_km in zip(features, lengths_km)
            if length_km >= 1.0
        ]

    geojson = {"type": "FeatureCollection", "features": features}
    return _write_compact_json(geojson, output_dir / "hsr_lines.geojson", "HSR LineStrings")


def export_ferry_overlay(
    europe_land: BaseGeometry,
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> Path:
    """Export simplified major passenger/vehicle ferry routes (>= 15 km) near Europe."""
    elements = fetch_overpass_tiled(
        '[out:json][timeout:180]; way["route"="ferry"]({s},{w},{n},{e}); out geom;',
        "ferry",
        overlays_cache_dir,
    )
    coastal_vicinity = europe_land.buffer(0.25)
    grouped: dict[tuple[str, str], list[LineString]] = defaultdict(list)

    for el in elements:
        tags = el.get("tags") or {}
        if tags.get("foot") == "only" and tags.get("motor_vehicle") == "no":
            continue
        geom_pts = el.get("geometry") or []
        coords = [
            (float(pt["lon"]), float(pt["lat"]))
            for pt in geom_pts
            if "lon" in pt and "lat" in pt
        ]
        if len(coords) < 2:
            continue
        line = LineString(coords)
        if not line.intersects(coastal_vicinity):
            continue
        name = str(tags.get("name") or "").strip()
        operator = str(tags.get("operator") or "").strip()
        grouped[(name, operator)].append(line)

    candidates: list[dict[str, Any]] = []
    for (name, operator), raw_lines in grouped.items():
        for merged_line in _iter_merged_linestrings(raw_lines):
            if not merged_line.intersects(coastal_vicinity):
                continue
            simplified = merged_line.simplify(0.01, preserve_topology=True)
            if simplified.is_empty or len(simplified.coords) < 2:
                continue
            candidates.append({"name": name, "operator": operator, "geom": simplified})

    features: list[dict[str, Any]] = []
    if candidates:
        lengths_km = (
            gpd.GeoSeries([c["geom"] for c in candidates], crs="EPSG:4326")
            .to_crs("EPSG:3035")
            .length.to_numpy(dtype=np.float64)
            / 1000.0
        )
        for cand, length_km in zip(candidates, lengths_km):
            if length_km < 15.0:
                continue
            geom_dict = mapping(cand["geom"])
            geom_dict["coordinates"] = _round_coords(geom_dict["coordinates"], 4)
            features.append({
                "type": "Feature",
                "properties": {
                    "name": cand["name"],
                    "operator": cand["operator"],
                },
                "geometry": geom_dict,
            })

    geojson = {"type": "FeatureCollection", "features": features}
    return _write_compact_json(geojson, output_dir / "ferry_routes.geojson", "ferry LineStrings")


def export_waterways_overlay(
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> Path:
    """Export major European rivers and lakes (Natural Earth 10m scalerank <= 5)."""
    rivers_zip = download_if_missing(
        NE_10M_RIVERS_URL, overlays_cache_dir / "ne_10m_rivers_lake_centerlines.zip"
    )
    lakes_zip = download_if_missing(
        NE_10M_LAKES_URL, overlays_cache_dir / "ne_10m_lakes.zip"
    )
    waterways_box = box(-25.0, 34.0, 35.0, 72.0)

    features: list[dict[str, Any]] = []
    for zip_path, default_class in (
        (rivers_zip, "River"),
        (lakes_zip, "Lake"),
    ):
        gdf = gpd.read_file(zip_path)
        gdf = gdf.set_crs("EPSG:4326") if gdf.crs is None else gdf.to_crs("EPSG:4326")
        col_map = {col.lower(): col for col in gdf.columns}
        rank_col = col_map.get("scalerank")
        if rank_col is not None:
            gdf = gdf[pd.to_numeric(gdf[rank_col], errors="coerce").fillna(99) <= 5]

        clipped = gpd.clip(gdf, waterways_box)
        clipped = clipped[~clipped.geometry.is_empty]
        name_col = col_map.get("name")
        class_col = col_map.get("featurecla")

        for _, row in clipped.iterrows():
            simplified = row.geometry.simplify(0.01, preserve_topology=True)
            if simplified.is_empty:
                continue
            geom_dict = mapping(simplified)
            if geom_dict.get("type") == "GeometryCollection":
                continue
            geom_dict["coordinates"] = _round_coords(geom_dict["coordinates"], 4)
            name_val = str(row[name_col]).strip() if name_col and pd.notna(row[name_col]) else ""
            class_val = (
                str(row[class_col]).strip()
                if class_col and pd.notna(row[class_col])
                else default_class
            )
            features.append({
                "type": "Feature",
                "properties": {
                    "name": name_val,
                    "featurecla": class_val,
                },
                "geometry": geom_dict,
            })

    geojson = {"type": "FeatureCollection", "features": features}
    return _write_compact_json(geojson, output_dir / "waterways.geojson", "waterways features")


def export_overlays(
    europe_land: BaseGeometry,
    airports_csv: Path,
    overlays_cache_dir: Path = OVERLAYS_CACHE_DIR,
    output_dir: Path = OVERLAYS_OUTPUT_DIR,
) -> None:
    """Export all 5 static map overlay files into ``web-app/public/overlays/``."""
    print("\nGenerating map overlay datasets ...")
    export_airports_overlay(airports_csv, output_dir)
    export_ikea_overlay(europe_land, overlays_cache_dir, output_dir)
    export_hsr_overlay(europe_land, overlays_cache_dir, output_dir)
    export_ferry_overlay(europe_land, overlays_cache_dir, output_dir)
    export_waterways_overlay(overlays_cache_dir, output_dir)


def export_city_search_index(
    cities_zip: Path,
    df: pd.DataFrame,
    europe_countries: gpd.GeoDataFrame,
    output_path: Path = CITY_SEARCH_OUTPUT_PATH,
) -> list[dict[str, Any]]:
    """Export compact GeoNames >=15k city search index mapped to covered H3 hexes."""
    min_lng, min_lat, max_lng, max_lat = EUROPE_BBOX
    hex_to_meta: dict[str, tuple[str, str]] = {
        str(h): (str(c), str(i))
        for h, c, i in zip(df["hex"], df["country"], df["iso3"])
    }

    # Pre-index covered hex coordinates per country for border/coastline snapping
    country_hex_arrays: dict[str, tuple[list[str], np.ndarray, np.ndarray, str]] = {}
    for iso3, group in df.groupby("iso3"):
        iso3_str = str(iso3)
        country_hex_arrays[iso3_str] = (
            group["hex"].astype(str).tolist(),
            group["lat"].to_numpy(dtype=np.float64),
            group["lng"].to_numpy(dtype=np.float64),
            str(group["country"].iloc[0]),
        )

    country_buffers: dict[str, BaseGeometry] = {
        str(row.get("ADM0_A3", "")): row.geometry.buffer(0.03)
        for _, row in europe_countries.iterrows()
        if row.geometry is not None and not row.geometry.is_empty
    }

    best_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    with zipfile.ZipFile(cities_zip) as zf:
        txt_names = [n for n in zf.namelist() if n.lower().endswith(".txt")]
        if not txt_names:
            raise RuntimeError(f"No .txt file found inside {cities_zip}")
        with zf.open(txt_names[0]) as fh:
            for raw_line in fh:
                cols = raw_line.decode("utf-8").rstrip("\n").split("\t")
                if len(cols) < 15:
                    continue
                geoname_id = cols[0]
                raw_name = cols[1]
                ascii_name = cols[2].strip()
                lat = float(cols[4])
                lng = float(cols[5])
                fcode = cols[7]
                iso2 = cols[8]
                pop = int(cols[14]) if cols[14] else 0
                effective_pop = CITY_POP_OVERRIDES.get(geoname_id, pop)

                if iso2 not in ELIGIBLE_ISO2_CODES or fcode == "PPLX":
                    continue
                if not (min_lng <= lng <= max_lng and min_lat <= lat <= max_lat):
                    continue

                iso3 = ISO2_TO_ISO3[iso2]
                cell = h3.latlng_to_cell(lat, lng, H3_RESOLUTION)
                if cell in hex_to_meta:
                    country_name, _ = hex_to_meta[cell]
                else:
                    buf = country_buffers.get(iso3)
                    c_data = country_hex_arrays.get(iso3)
                    if buf is None or c_data is None or not buf.contains(Point(lng, lat)):
                        continue
                    c_hexes, c_lats, c_lngs, country_name = c_data
                    lat_r = math.radians(lat)
                    lng_r = math.radians(lng)
                    dlat = np.radians(c_lats) - lat_r
                    dlng = np.radians(c_lngs) - lng_r
                    a = (
                        np.sin(dlat / 2.0) ** 2
                        + math.cos(lat_r) * np.cos(np.radians(c_lats)) * np.sin(dlng / 2.0) ** 2
                    )
                    dists_km = 2.0 * EARTH_RADIUS_KM * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))
                    nearest_pos = int(np.argmin(dists_km))
                    if float(dists_km[nearest_pos]) > 50.0:
                        continue
                    cell = c_hexes[nearest_pos]

                display_name = CITY_DISPLAY_NAMES.get(raw_name, raw_name)
                alias_parts: list[str] = []
                if ascii_name and ascii_name != display_name:
                    alias_parts.append(ascii_name)
                if raw_name != display_name and raw_name != ascii_name:
                    alias_parts.append(raw_name)
                curated_aliases = CITY_SEARCH_ALIASES.get(display_name, "")
                if curated_aliases:
                    for tok in curated_aliases.split(","):
                        t = tok.strip()
                        if t and t != display_name and t not in alias_parts:
                            alias_parts.append(t)

                entry: dict[str, Any] = {
                    "n": display_name,
                    "c": country_name,
                    "i": iso3,
                    "h": cell,
                    "p": effective_pop,
                }
                if alias_parts:
                    entry["a"] = ",".join(alias_parts)

                dedup_key = (display_name.lower(), iso3)
                prev = best_by_key.get(dedup_key)
                if prev is None or effective_pop > prev["p"]:
                    best_by_key[dedup_key] = entry

    records = sorted(best_by_key.values(), key=lambda r: r["p"], reverse=True)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as f:
        json.dump(records, f, separators=(",", ":"), ensure_ascii=False)

    print(
        f"Exported {len(records):,} searchable EU/EEA/Swiss cities "
        f"to {output_path} ({output_path.stat().st_size:,} bytes)"
    )
    return records


def assign_countries(df: pd.DataFrame, europe_countries: gpd.GeoDataFrame) -> pd.DataFrame:
    """Assign each hex to the country with the largest polygon intersection area."""
    hex_polys_3035 = gpd.GeoDataFrame(
        {"hex": df["hex"].tolist()},
        geometry=_cell_polygons_4326(df["hex"].tolist()),
        crs="EPSG:4326",
    ).to_crs("EPSG:3035")

    keep_cols = [
        c
        for c in ("ADMIN", "ADM0_A3", "ISO_A2", "ISO_A2_EH", "SUBREGION")
        if c in europe_countries.columns
    ]
    countries_3035 = europe_countries[keep_cols + ["geometry"]].to_crs("EPSG:3035")

    joined = gpd.sjoin(hex_polys_3035, countries_3035, how="left", predicate="intersects")
    best_country_idx: list[Any | None] = [None] * len(df)
    hex_geoms = hex_polys_3035.geometry
    country_geoms = countries_3035.geometry

    for hex_idx, group in joined.dropna(subset=["index_right"]).groupby(level=0):
        pos = int(hex_idx)
        if len(group) == 1:
            best_country_idx[pos] = group["index_right"].iloc[0]
            continue
        h_geom = hex_geoms.iloc[pos]
        best_idx = None
        best_area = -1.0
        for c_idx in group["index_right"]:
            area = h_geom.intersection(country_geoms.loc[c_idx]).area
            if area > best_area:
                best_area = area
                best_idx = c_idx
        best_country_idx[pos] = best_idx

    missing_positions = [i for i, idx in enumerate(best_country_idx) if idx is None]
    if missing_positions:
        pts_gdf = gpd.GeoDataFrame(
            {"_pos": missing_positions},
            geometry=gpd.points_from_xy(
                df.iloc[missing_positions]["lng"], df.iloc[missing_positions]["lat"]
            ),
            crs="EPSG:4326",
        ).to_crs("EPSG:3035")
        nearest = gpd.sjoin_nearest(pts_gdf, countries_3035, how="left")
        nearest = nearest[~nearest.index.duplicated(keep="first")]
        for pos, c_idx in zip(nearest["_pos"], nearest["index_right"]):
            best_country_idx[int(pos)] = c_idx

    matched = countries_3035.loc[best_country_idx].reset_index(drop=True)
    iso_clean = [_resolve_iso_a2(row) for _, row in matched.iterrows()]

    out = df.copy()
    out["country"] = matched["ADMIN"].fillna("Europe").astype(str).to_numpy()
    out["iso3"] = matched["ADM0_A3"].fillna("").astype(str).to_numpy()
    out["iso_a2"] = iso_clean
    out["subregion"] = (
        matched["SUBREGION"].fillna("Europe").astype(str).to_numpy()
        if "SUBREGION" in matched
        else "Europe"
    )

    # Guarantee every eligible country (e.g., Liechtenstein) receives at least 1 cell
    present_iso3 = set(out["iso3"])
    for _, row in europe_countries.iterrows():
        iso3 = str(row.get("ADM0_A3", "")).strip()
        if not iso3 or iso3 in present_iso3:
            continue
        pt = row.geometry.representative_point()
        rep_hex = h3.latlng_to_cell(pt.y, pt.x, H3_RESOLUTION)
        mask = out["hex"] == rep_hex
        if mask.any():
            target_idx = int(out.index[mask][0])
        else:
            dists = (out["lat"] - pt.y) ** 2 + (out["lng"] - pt.x) ** 2
            target_idx = int(dists.idxmin())
        out.loc[target_idx, "country"] = str(row.get("ADMIN", iso3))
        out.loc[target_idx, "iso3"] = iso3
        out.loc[target_idx, "iso_a2"] = _resolve_iso_a2(row)
        if "SUBREGION" in row and pd.notna(row["SUBREGION"]):
            out.loc[target_idx, "subregion"] = str(row["SUBREGION"])
        present_iso3.add(iso3)

    return out


def compute_airport_metrics(df: pd.DataFrame, airports_csv: Path) -> pd.DataFrame:
    """Compute vectorized Haversine distance to nearest EU/EEA/Swiss large_airport."""
    airports = pd.read_csv(airports_csv)
    eu_large = (
        airports[
            (airports["type"] == "large_airport")
            & (airports["iso_country"].isin(ELIGIBLE_ISO2_CODES))
            & (airports["iata_code"].fillna("") != "ECN")
            & (airports["longitude_deg"].between(-33.0, 36.0))
            & (airports["latitude_deg"].between(26.5, 73.0))
        ]
        .dropna(subset=["latitude_deg", "longitude_deg", "name"])
        .reset_index(drop=True)
    )

    if eu_large.empty:
        raise RuntimeError("No EU/EEA/Swiss large_airport rows found in OurAirports dataset.")

    ap_lat = eu_large["latitude_deg"].to_numpy(dtype=np.float64)
    ap_lng = eu_large["longitude_deg"].to_numpy(dtype=np.float64)
    min_idx, min_dist = _nearest_point_haversine(df, ap_lat, ap_lng)

    out = df.copy()
    out["airport_km"] = np.round(min_dist, 1)
    out["nearest_airport"] = eu_large["name"].iloc[min_idx].astype(str).to_numpy()
    out["nearest_airport_iata"] = (
        eu_large["iata_code"].fillna("").astype(str).iloc[min_idx].to_numpy()
    )
    out["nearest_municipality"] = (
        eu_large["municipality"].fillna("").astype(str).iloc[min_idx].to_numpy()
    )
    out["nearest_airport_iso"] = (
        eu_large["iso_country"].fillna("").astype(str).iloc[min_idx].to_numpy()
    )
    return out


def compute_coast_distance(
    df: pd.DataFrame, coastline_4326: BaseGeometry, world_land_4326: BaseGeometry
) -> np.ndarray:
    """Compute distance (km) from each hex to the sea coastline (0 km if straddling coast)."""
    hex_pts_3035 = gpd.GeoSeries(
        gpd.points_from_xy(df["lng"], df["lat"]),
        crs="EPSG:4326",
    ).to_crs("EPSG:3035")
    coastline_3035 = gpd.GeoSeries([coastline_4326], crs="EPSG:4326").to_crs("EPSG:3035").iloc[0]
    world_land_3035 = (
        gpd.GeoSeries([world_land_4326], crs="EPSG:4326").to_crs("EPSG:3035").iloc[0]
    )

    dist_km = hex_pts_3035.distance(coastline_3035).to_numpy(dtype=np.float64) / 1000.0
    on_land = hex_pts_3035.within(world_land_3035).to_numpy(dtype=bool)
    dist_km = np.where(on_land, dist_km, 0.0)
    return np.round(np.maximum(dist_km, 0.0), 1)


def build_region_labels(df: pd.DataFrame, europe_countries: gpd.GeoDataFrame) -> list[str]:
    """Build clean human-readable region labels including iconic island archipelagos."""
    bounds_df = europe_countries.copy()
    bounds = bounds_df.geometry.bounds
    bounds_df["_minx"] = bounds["minx"]
    bounds_df["_maxx"] = bounds["maxx"]
    bounds_df["_miny"] = bounds["miny"]
    bounds_df["_maxy"] = bounds["maxy"]
    country_extents = (
        bounds_df.groupby("ADMIN")[["_minx", "_maxx", "_miny", "_maxy"]]
        .agg({"_minx": "min", "_maxx": "max", "_miny": "min", "_maxy": "max"})
        .to_dict("index")
    )

    canary_muni_map = {
        "El Matorral": "Fuerteventura",
        "San Bartolomé": "Lanzarote",
        "Gran Canaria Island": "Gran Canaria",
        "Tenerife": "Tenerife",
    }

    labels: list[str] = []
    for country, iso_a2, muni_raw, ap_iso_raw, iata_raw, airport_km, lat, lng in zip(
        df["country"],
        df["iso_a2"],
        df["nearest_municipality"],
        df["nearest_airport_iso"],
        df["nearest_airport_iata"],
        df["airport_km"],
        df["lat"],
        df["lng"],
    ):
        muni = str(muni_raw).strip()
        ap_iso = str(ap_iso_raw).strip()
        iata = str(iata_raw).strip()
        same_country = bool(iso_a2) and bool(ap_iso) and (iso_a2 == ap_iso)

        # Iconic Atlantic & Mediterranean islands
        if country == "Portugal" and lng < -20.0:
            if airport_km <= 55.0 and muni:
                labels.append(f"{muni} (Azores), Portugal")
            elif lng < -29.5:
                labels.append("Western Azores, Portugal")
            elif lng < -26.5:
                labels.append("Central Azores, Portugal")
            else:
                labels.append("Eastern Azores, Portugal")
            continue

        if country == "Portugal" and lat < 35.0 and lng >= -20.0:
            labels.append("Funchal (Madeira), Portugal")
            continue

        if country == "Spain" and lat < 30.0:
            island_name = canary_muni_map.get(muni, muni)
            if island_name and airport_km <= 85.0:
                labels.append(f"{island_name} (Canary Islands), Spain")
            elif lng < -17.0:
                labels.append("Western Canary Islands, Spain")
            else:
                labels.append("Canary Islands, Spain")
            continue

        if country == "Spain" and lng > 1.0 and lat < 40.3:
            if iata == "PMI" or "Mallorca" in muni:
                labels.append("Mallorca (Balearics), Spain")
            elif iata == "IBZ" or "Ibiza" in muni:
                labels.append("Ibiza (Balearics), Spain")
            elif iata == "MAH" or "Menorca" in muni or "Mahón" in muni:
                labels.append("Menorca (Balearics), Spain")
            else:
                labels.append("Balearic Islands, Spain")
            continue

        if country == "Malta":
            labels.append("Valletta, Malta" if muni == "Valletta" else "Malta")
            continue

        if country == "Liechtenstein":
            labels.append("Vaduz, Liechtenstein")
            continue

        if country == "Cyprus":
            if muni and same_country and airport_km <= 85.0:
                labels.append(f"{muni}, Cyprus")
            else:
                labels.append("Cyprus")
            continue

        if muni and same_country and airport_km <= 85.0:
            if muni.lower() == country.lower():
                labels.append(country)
            else:
                labels.append(f"{muni}, {country}")
            continue

        ext = country_extents.get(country)
        if ext:
            mid_lat = 0.5 * (ext["_miny"] + ext["_maxy"])
            mid_lng = 0.5 * (ext["_minx"] + ext["_maxx"])
            span_lat = max(ext["_maxy"] - ext["_miny"], 0.5)
            span_lng = max(ext["_maxx"] - ext["_minx"], 0.5)

            dlat = (lat - mid_lat) / span_lat
            dlng = (lng - mid_lng) / span_lng

            ns = "Northern" if dlat > 0.16 else ("Southern" if dlat < -0.16 else "")
            ew = "Eastern" if dlng > 0.16 else ("Western" if dlng < -0.16 else "")
            if ns and ew:
                compass = {
                    ("Northern", "Western"): "Northwestern",
                    ("Northern", "Eastern"): "Northeastern",
                    ("Southern", "Western"): "Southwestern",
                    ("Southern", "Eastern"): "Southeastern",
                }
                direction = compass.get((ns, ew), f"{ns} {ew}")
            else:
                direction = ns or ew or "Central"
            labels.append(f"{direction} {country}")
        else:
            labels.append(country)

    return labels


def _minmax_normalize(series: pd.Series, invert: bool = False) -> np.ndarray:
    """Normalize numeric Series onto [0.0, 1.0] (1.0 = best)."""
    vals = series.to_numpy(dtype=np.float64)
    v_min, v_max = float(np.min(vals)), float(np.max(vals))
    if math.isclose(v_max, v_min):
        return np.ones_like(vals)
    norm = (v_max - vals) / (v_max - v_min) if invert else (vals - v_min) / (v_max - v_min)
    return np.round(np.clip(norm, 0.0, 1.0), 4)


def _distance_decay_score(
    dist_km: pd.Series | np.ndarray,
    flat_km: float,
    scale_km: float,
    power: float = 1.5,
) -> np.ndarray:
    """Compute exponential proximity score: 1.0 within flat_km, decaying smoothly beyond."""
    d = np.asarray(dist_km, dtype=np.float64)
    excess = np.maximum(d - flat_km, 0.0)
    score = np.where(d <= flat_km, 1.0, np.exp(-((excess / scale_km) ** power)))
    return np.round(np.clip(score, 0.0, 1.0), 4)


def normalize_scores(df: pd.DataFrame) -> pd.DataFrame:
    """Normalize raw metrics onto [0.0, 1.0] where 1.0 is always best."""
    out = df.copy()
    out["score_airport"] = _distance_decay_score(
        out["airport_km"], flat_km=35.0, scale_km=85.0, power=1.5
    )
    out["score_coast"] = _distance_decay_score(
        out["coast_km"], flat_km=15.0, scale_km=76.0, power=1.5
    )
    out["score_hsr"] = _distance_decay_score(
        out["hsr_km"], flat_km=20.0, scale_km=60.0, power=1.5
    )

    out["score_temp"] = _minmax_normalize(out["avg_temp_c"])
    out["score_cost"] = _minmax_normalize(out["cost_index"], invert=True)
    out["score_internet"] = _minmax_normalize(out["internet_mbps"])
    out["score_sunshine"] = _minmax_normalize(out["sunshine_hours"])
    out["score_tax"] = _minmax_normalize(out["tax_index"])
    out["score_english"] = _minmax_normalize(out["english_index"])

    return out


def run_pipeline(
    climate_provider: MonthlyClimateProvider | None = None,
    sunshine_provider: WorldClimSunshineProvider | None = None,
    cost_provider: CostProvider | None = None,
    housing_provider: HousingCostProvider | None = None,
    hsr_provider: HighSpeedRailProvider | None = None,
    internet_provider: InternetSpeedProvider | None = None,
    tax_provider: TaxFriendlinessProvider | None = None,
    english_provider: EnglishProficiencyProvider | None = None,
    output_path: Path = OUTPUT_PATH,
    borders_output_path: Path = BORDERS_OUTPUT_PATH,
    cities_output_path: Path = CITIES_OUTPUT_PATH,
    city_search_output_path: Path = CITY_SEARCH_OUTPUT_PATH,
) -> list[dict]:
    """Execute the full Europe Hex Finder geospatial pipeline."""
    climate = climate_provider or OpenMeteoCalibratedClimateProvider()
    sunshine = sunshine_provider or WorldClimSunshineProvider()
    cost = cost_provider or CostOfLivingProvider()
    housing = housing_provider or HousingCostProvider()
    hsr = hsr_provider or HighSpeedRailProvider()
    internet = internet_provider or InternetSpeedProvider()
    tax = tax_provider or TaxFriendlinessProvider()
    english = english_provider or EnglishProficiencyProvider()

    ne_zip = download_if_missing(
        NATURAL_EARTH_URL, CACHE_DIR / "ne_50m_admin_0_countries.zip"
    )
    airports_csv = download_if_missing(OURAIRPORTS_URL, CACHE_DIR / "airports.csv")
    cities_zip = download_if_missing(GEONAMES_CITIES_URL, CACHE_DIR / "cities15000.zip")

    (
        europe_countries,
        europe_land,
        coastline_4326,
        world_land_4326,
        non_eligible_land_4326,
    ) = load_europe_geometries(ne_zip)
    print(f"Loaded {len(europe_countries)} clipped EU/EEA/Switzerland country polygons (Natural Earth 50m).")

    export_overlays(europe_land, airports_csv)
    export_country_borders(europe_countries, borders_output_path)
    export_major_cities(cities_zip, cities_output_path)

    df = generate_h3_grid(europe_countries, non_eligible_land_4326, H3_RESOLUTION)
    df = assign_countries(df, europe_countries)
    export_city_search_index(cities_zip, df, europe_countries, city_search_output_path)
    df = compute_airport_metrics(df, airports_csv)
    df["coast_km"] = compute_coast_distance(df, coastline_4326, world_land_4326)
    df["hsr_km"], df["nearest_hsr"] = hsr.estimate_hsr(
        df, hsr_geojson_path=OVERLAYS_OUTPUT_DIR / "hsr_lines.geojson"
    )

    if hasattr(climate, "estimate_monthly_climate_c"):
        monthly_temps, monthly_tmax, monthly_tmin = climate.estimate_monthly_climate_c(df)
    else:
        monthly_temps = climate.estimate_monthly_temps_c(df)
        monthly_tmax = np.round(monthly_temps + 4.5, 1)
        monthly_tmin = np.round(monthly_temps - 4.0, 1)

    df["monthly_temps"] = [
        [round(float(val), 1) for val in row] for row in monthly_temps
    ]
    df["monthly_tmax_c"] = [
        [round(float(val), 1) for val in row] for row in monthly_tmax
    ]
    df["monthly_tmin_c"] = [
        [round(float(val), 1) for val in row] for row in monthly_tmin
    ]
    for m_idx, field_name in enumerate(MONTH_FIELD_NAMES):
        df[field_name] = np.round(monthly_temps[:, m_idx], 1)
    for m_idx, field_name in enumerate(TMAX_MONTH_FIELD_NAMES):
        df[field_name] = np.round(monthly_tmax[:, m_idx], 1)
    for m_idx, field_name in enumerate(TMIN_MONTH_FIELD_NAMES):
        df[field_name] = np.round(monthly_tmin[:, m_idx], 1)

    coldest_idx = np.argmin(monthly_temps, axis=1)
    warmest_idx = np.argmax(monthly_temps, axis=1)
    row_indices = np.arange(len(df))
    df["avg_temp_c"] = np.round(np.mean(monthly_temps, axis=1), 1)
    df["temp_min_month"] = np.round(np.min(monthly_temps, axis=1), 1)
    df["temp_max_month"] = np.round(np.max(monthly_temps, axis=1), 1)
    df["coldest_month_low_c"] = np.round(monthly_tmin[row_indices, coldest_idx], 1)
    df["warmest_month_high_c"] = np.round(monthly_tmax[row_indices, warmest_idx], 1)
    df["temp_swing"] = np.round(df["temp_max_month"] - df["temp_min_month"], 1)
    df["sunshine_hours"] = sunshine.estimate_sunshine_hours(df)

    df["cost_index"] = cost.estimate_cost_index(df)
    (
        df["rent_1br_eur"],
        df["buy_1br_eur"],
        df["rent_2br_eur"],
        df["buy_2br_eur"],
    ) = housing.estimate_housing_costs(df, cities_zip)
    df["internet_mbps"] = internet.estimate_internet_mbps(df)
    df["tax_index"] = tax.estimate_tax_index(df)
    df["english_index"] = english.estimate_english_index(df)

    df["region_label"] = build_region_labels(df, europe_countries)
    df = normalize_scores(df)

    export_cols = [
        "hex",
        "lat",
        "lng",
        "country",
        "iso3",
        "iso_a2",
        "region_label",
        "airport_km",
        "nearest_airport",
        "nearest_airport_iata",
        "coast_km",
        "hsr_km",
        "nearest_hsr",
        "avg_temp_c",
        *MONTH_FIELD_NAMES,
        *TMAX_MONTH_FIELD_NAMES,
        *TMIN_MONTH_FIELD_NAMES,
        "temp_min_month",
        "temp_max_month",
        "coldest_month_low_c",
        "warmest_month_high_c",
        "temp_swing",
        "monthly_temps",
        "monthly_tmax_c",
        "monthly_tmin_c",
        "sunshine_hours",
        "cost_index",
        "rent_1br_eur",
        "buy_1br_eur",
        "rent_2br_eur",
        "buy_2br_eur",
        "internet_mbps",
        "tax_index",
        "english_index",
        "score_airport",
        "score_coast",
        "score_hsr",
        "score_temp",
        "score_sunshine",
        "score_cost",
        "score_internet",
        "score_tax",
        "score_english",
    ]
    records = df[export_cols].to_dict(orient="records")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as f:
        json.dump(records, f, separators=(",", ":"), ensure_ascii=False)

    print(
        f"\nExported {len(records):,} records to {output_path} "
        f"({output_path.stat().st_size:,} bytes)"
    )
    print("Metric summary (min / median / max):")
    for col in (
        "airport_km",
        "coast_km",
        "hsr_km",
        "avg_temp_c",
        "temp_min_month",
        "temp_max_month",
        "coldest_month_low_c",
        "warmest_month_high_c",
        "temp_swing",
        "sunshine_hours",
        "cost_index",
        "rent_1br_eur",
        "buy_1br_eur",
        "rent_2br_eur",
        "buy_2br_eur",
        "internet_mbps",
        "tax_index",
        "english_index",
        "score_airport",
        "score_coast",
        "score_hsr",
        "score_temp",
        "score_sunshine",
        "score_cost",
        "score_internet",
        "score_tax",
        "score_english",
    ):
        vals = df[col].to_numpy(dtype=np.float64)
        print(f"  {col:16s}: {vals.min():.3f} / {np.median(vals):.3f} / {vals.max():.3f}")

    return records


if __name__ == "__main__":
    run_pipeline()
