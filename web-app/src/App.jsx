import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { latLngToCell } from 'h3-js';
import { Map as MapLibreMap } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import DeckGL from '@deck.gl/react';
import { FlyToInterpolator } from '@deck.gl/core';
import { H3HexagonLayer } from '@deck.gl/geo-layers';
import { GeoJsonLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import {
  Building2,
  Calendar,
  ChevronDown,
  Compass,
  Globe,
  Hexagon,
  Home,
  Landmark,
  Languages,
  Layers,
  MapPin,
  Plane,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  SunMedium,
  Thermometer,
  TrainFront,
  Wallet,
  Waves,
  Wifi,
  X,
} from 'lucide-react';
import {
  DEFAULT_ACTUAL_TEMP_MONTH,
  DEFAULT_BEDROOMS,
  DEFAULT_COMFORT_MAX_C,
  DEFAULT_COMFORT_MIN_C,
  DEFAULT_CURRENCY,
  DEFAULT_HOUSING_MODE,
  DEFAULT_HOUSING_WEIGHT,
  DEFAULT_STABILITY_WEIGHT,
  DEFAULT_WEIGHTS,
  HOUSING_TARGET_CONFIG,
  MONTH_FULL_NAMES,
  MONTH_LABELS,
  ZERO_WEIGHTS,
  computeMatchScore,
  convertTargetBedrooms,
  convertTargetCurrency,
  formatCurrencyAmount,
  formatHexHousingDualPrice,
  formatHexHousingPrice,
  formatScoreBadgeClasses,
  formatTemp,
  formatTempDelta,
  getHexHousingEur,
  getSeasonalExtremes,
  getTopFiveRegions,
  getVisibleCityLabels,
  kmToMiles,
  matchScoreToRgba,
  prepareCitySearchIndex,
  searchCities,
  tempToRgba,
} from './scoring';

const MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

const DECK_DEVICE_PROPS = {
  type: 'webgl',
  powerPreference: 'default',
  failIfMajorPerformanceCaveat: false,
  webgl: {
    alpha: true,
    antialias: true,
    powerPreference: 'default',
    failIfMajorPerformanceCaveat: false,
    preserveDrawingBuffer: true,
  },
};

const DECK_CONTAINER_STYLE = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  background: 'transparent',
  touchAction: 'none',
};

const DECK_CONTROLLER_DESKTOP = { doubleClickZoom: true, touchRotate: true };
const DECK_CONTROLLER_MOBILE = {
  doubleClickZoom: true,
  touchRotate: false,
  dragRotate: false,
};

const DESKTOP_INITIAL_VIEW_STATE = {
  longitude: 5.5,
  latitude: 48.5,
  zoom: 3.8,
  pitch: 25,
  bearing: 0,
  minZoom: 2.2,
  maxZoom: 11,
};

const MOBILE_INITIAL_VIEW_STATE = {
  longitude: 10.0,
  latitude: 50.0,
  zoom: 3.1,
  pitch: 0,
  bearing: 0,
  minZoom: 2.0,
  maxZoom: 11,
};

function getInitialViewState(isMobile) {
  return isMobile ? MOBILE_INITIAL_VIEW_STATE : DESKTOP_INITIAL_VIEW_STATE;
}

function useIsMobile(breakpoint = 768) {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < breakpoint
  );

  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth < breakpoint);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [breakpoint]);

  return isMobile;
}

const WEIGHT_CONTROLS = [
  {
    key: 'temp',
    label: 'Mild Climate (Weather)',
    sublabel: 'Comfort zone + low swing',
    icon: Sun,
    accent: '#14b8a6',
    iconClass: 'text-teal-400',
  },
  {
    key: 'sunshine',
    label: 'Annual Sunshine',
    sublabel: 'Total bright hours / yr',
    icon: SunMedium,
    accent: '#facc15',
    iconClass: 'text-yellow-400',
  },
  {
    key: 'cost',
    label: 'Low Cost of Living',
    sublabel: 'Affordability index',
    icon: Wallet,
    accent: '#10b981',
    iconClass: 'text-emerald-400',
  },
  {
    key: 'airport',
    label: 'Close to Major Airport',
    sublabel: 'EU/EEA/Swiss large airports',
    icon: Plane,
    accent: '#38bdf8',
    iconClass: 'text-sky-400',
  },
  {
    key: 'hsr',
    label: 'Close to High-Speed Rail',
    sublabel: 'Distance to HSR hub / corridor',
    icon: TrainFront,
    accent: '#ec4899',
    iconClass: 'text-pink-400',
  },
  {
    key: 'coast',
    label: 'Coastal Access',
    sublabel: 'Distance to sea coastline',
    icon: Waves,
    accent: '#6366f1',
    iconClass: 'text-indigo-400',
  },
  {
    key: 'internet',
    label: 'Internet Speed',
    sublabel: 'Fixed broadband Mbps',
    icon: Wifi,
    accent: '#22d3ee',
    iconClass: 'text-cyan-400',
  },
  {
    key: 'tax',
    label: 'Tax Friendliness',
    sublabel: 'Effective tax score',
    icon: Landmark,
    accent: '#a855f7',
    iconClass: 'text-purple-400',
  },
  {
    key: 'english',
    label: 'English Proficiency',
    sublabel: 'EF EPI & urban fluency',
    icon: Languages,
    accent: '#34d399',
    iconClass: 'text-emerald-400',
  },
];

const OVERLAY_CONFIGS = [
  {
    key: 'top10',
    label: 'Top 10% Matches Outline',
    url: null,
    swatchStyle: {
      border: '2px solid rgba(255, 255, 255, 0.92)',
      backgroundColor: 'transparent',
    },
  },
  {
    key: 'hsr',
    label: 'High-Speed Rail Lines',
    url: '/overlays/hsr_lines.geojson',
    swatchStyle: { backgroundColor: '#e879f9' },
  },
  {
    key: 'airports',
    label: 'Major Airports',
    url: '/overlays/airports.json',
    swatchStyle: {
      backgroundColor: '#38bdf8',
      border: '1.5px solid #0f172a',
    },
  },
  {
    key: 'ferries',
    label: 'Ferry Routes',
    url: '/overlays/ferry_routes.geojson',
    swatchStyle: { backgroundColor: 'rgba(34, 211, 238, 0.8)' },
  },
  {
    key: 'ikea',
    label: 'IKEA Locations',
    url: '/overlays/ikea_stores.json',
    swatchStyle: {
      backgroundColor: '#facc15',
      border: '1.5px solid #1d4ed8',
    },
  },
  {
    key: 'waterways',
    label: 'Major Rivers & Lakes',
    url: '/overlays/waterways.geojson',
    swatchStyle: { backgroundColor: 'rgba(56, 189, 248, 0.6)' },
  },
];

const INITIAL_OVERLAYS = {
  top10: false,
  hsr: false,
  airports: false,
  ferries: false,
  ikea: false,
  waterways: false,
};

function sliderBackground(value, min, max, color) {
  const pct = ((value - min) / (max - min)) * 100;
  return {
    background: `linear-gradient(to right, ${color} 0%, ${color} ${pct}%, rgba(51, 65, 85, 0.75) ${pct}%, rgba(51, 65, 85, 0.75) 100%)`,
  };
}

export default function App() {
  const isMobile = useIsMobile(768);
  const [rawHexes, setRawHexes] = useState([]);
  const [bordersGeoJson, setBordersGeoJson] = useState(null);
  const [majorCities, setMajorCities] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [mapRenderError, setMapRenderError] = useState(null);

  const [mapMode, setMapMode] = useState('match'); // 'match' | 'temp'
  const [actualTempMonth, setActualTempMonth] = useState(
    DEFAULT_ACTUAL_TEMP_MONTH
  );
  const [tempUnit, setTempUnit] = useState('F'); // 'F' | 'C'

  const [comfortMinC, setComfortMinC] = useState(DEFAULT_COMFORT_MIN_C);
  const [comfortMaxC, setComfortMaxC] = useState(DEFAULT_COMFORT_MAX_C);
  const [stabilityWeight, setStabilityWeight] = useState(
    DEFAULT_STABILITY_WEIGHT
  );
  const [housingEnabled, setHousingEnabled] = useState(true);
  const [bedrooms, setBedrooms] = useState(DEFAULT_BEDROOMS);
  const [housingMode, setHousingMode] = useState(DEFAULT_HOUSING_MODE);
  const [currency, setCurrency] = useState(DEFAULT_CURRENCY);
  const [targetPrice, setTargetPrice] = useState(
    HOUSING_TARGET_CONFIG[DEFAULT_BEDROOMS][DEFAULT_HOUSING_MODE][
      DEFAULT_CURRENCY
    ].defaultPrice
  );
  const [housingWeight, setHousingWeight] = useState(DEFAULT_HOUSING_WEIGHT);
  const [weights, setWeights] = useState(DEFAULT_WEIGHTS);

  const [showBorders, setShowBorders] = useState(true);
  const [showCities, setShowCities] = useState(true);
  const [selectedCountryIso3, setSelectedCountryIso3] = useState('ALL');

  const [citySearchIndex, setCitySearchIndex] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [focusedCity, setFocusedCity] = useState(null);
  const [remoteResults, setRemoteResults] = useState([]);
  const [remoteSearching, setRemoteSearching] = useState(false);

  const [viewState, setViewState] = useState(() =>
    getInitialViewState(
      typeof window !== 'undefined' && window.innerWidth < 768
    )
  );
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const [selectedHexId, setSelectedHexId] = useState(null);
  const [hoverInfo, setHoverInfo] = useState(null);
  const [overlayHoverInfo, setOverlayHoverInfo] = useState(null);
  const [overlaysMenuOpen, setOverlaysMenuOpen] = useState(false);
  const [mobileLegendOpen, setMobileLegendOpen] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [activeOverlays, setActiveOverlays] = useState(INITIAL_OVERLAYS);
  const [overlayData, setOverlayData] = useState({
    hsr: null,
    airports: null,
    ferries: null,
    ikea: null,
    waterways: null,
  });
  const [overlayLoading, setOverlayLoading] = useState({
    hsr: false,
    airports: false,
    ferries: false,
    ikea: false,
    waterways: false,
  });
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [openSections, setOpenSections] = useState({
    location: true,
    climate: true,
    housing: true,
    weights: true,
    topRegions: true,
  });

  const toggleSection = useCallback((sectionKey) => {
    setOpenSections((prev) => ({ ...prev, [sectionKey]: !prev[sectionKey] }));
  }, []);

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const searchContainerRef = useRef(null);
  const searchInputRef = useRef(null);
  const overlaysMenuRef = useRef(null);

  // Fetch static H3 dataset, country borders GeoJSON & 500k+ cities in parallel
  useEffect(() => {
    let active = true;
    Promise.all([
      fetch(`/europe_hexes.json?v=${Date.now()}`).then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load grid data (HTTP ${res.status})`);
        }
        return res.json();
      }),
      fetch('/europe_borders.geojson').then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load borders data (HTTP ${res.status})`);
        }
        return res.json();
      }),
      fetch('/europe_cities.json').then((res) => {
        if (!res.ok) {
          throw new Error(`Failed to load cities data (HTTP ${res.status})`);
        }
        return res.json();
      }),
    ])
      .then(([hexData, borderData, citiesData]) => {
        if (active) {
          setRawHexes(hexData);
          setBordersGeoJson(borderData);
          setMajorCities(citiesData);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setLoadError(err.message || 'Unable to load Europe map dataset');
          setLoading(false);
        }
      });

    fetch('/europe_city_search.json')
      .then((res) => (res.ok ? res.json() : []))
      .then((searchRows) => {
        if (active && Array.isArray(searchRows)) {
          setCitySearchIndex(prepareCitySearchIndex(searchRows));
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  // Dismiss city autocomplete dropdown & top-right popovers on outside click
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target)
      ) {
        setSearchFocused(false);
      }
      if (
        overlaysMenuRef.current &&
        !overlaysMenuRef.current.contains(event.target)
      ) {
        setOverlaysMenuOpen(false);
        setMobileLegendOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Initialize passive MapLibre GL JS basemap controlled by DeckGL camera
  useEffect(() => {
    const container = mapContainerRef.current;
    if (!container || mapRef.current) return undefined;

    const probeCanvas = document.createElement('canvas');
    const probeGl = probeCanvas.getContext('webgl2', {
      powerPreference: 'default',
      failIfMajorPerformanceCaveat: false,
    });
    if (!probeGl) {
      const msg =
        'WebGL2 is disabled or unavailable in this browser. In Firefox, enable Hardware Acceleration in Settings or verify webgl.disabled is false in about:config.';
      console.error('WebGL2 preflight check failed:', msg);
      queueMicrotask(() => {
        setMapRenderError(msg);
      });
      return undefined;
    }
    probeGl.getExtension('WEBGL_lose_context')?.loseContext();

    const initialView = getInitialViewState(
      typeof window !== 'undefined' && window.innerWidth < 768
    );

    let map;
    try {
      map = new MapLibreMap({
        container,
        style: MAP_STYLE_URL,
        center: [initialView.longitude, initialView.latitude],
        zoom: initialView.zoom,
        pitch: initialView.pitch,
        bearing: initialView.bearing,
        interactive: false,
        attributionControl: false,
        canvasContextAttributes: {
          antialias: false,
          alpha: true,
          powerPreference: 'default',
          failIfMajorPerformanceCaveat: false,
          preserveDrawingBuffer: true,
        },
      });
    } catch (err) {
      console.error('MapLibre initialization error:', err);
      queueMicrotask(() => {
        setMapRenderError(
          err?.message || 'Unable to initialize MapLibre WebGL2 basemap.'
        );
      });
      return undefined;
    }

    mapRef.current = map;

    const handleLoad = () => {
      requestAnimationFrame(() => {
        map.resize();
        map.triggerRepaint();
      });
    };

    const handleMapError = (event) => {
      const msg = event?.error?.message || '';
      const isGpuError = event?.error?.name === 'GPUInitializationError';
      const isFatalInit =
        !map.isStyleLoaded() &&
        /webgl|gpu|worker|style|context|failed to initialize/i.test(msg);
      if (isGpuError || isFatalInit) {
        console.error('MapLibre fatal error:', event?.error || event);
        setMapRenderError(
          msg || 'MapLibre WebGL2 context failed to initialize.'
        );
      }
    };

    const canvas = map.getCanvas();
    const handleContextLost = (event) => {
      event.preventDefault();
      setMapRenderError(
        'WebGL graphics context was lost. Waiting for recovery or reload the page.'
      );
    };
    const handleContextRestored = () => {
      setMapRenderError(null);
      map.resize();
    };

    map.on('load', handleLoad);
    map.on('error', handleMapError);
    if (canvas) {
      canvas.addEventListener('webglcontextlost', handleContextLost);
      canvas.addEventListener('webglcontextrestored', handleContextRestored);
    }

    const handleResize = () => {
      map.resize();
      setViewportSize({
        width: window.innerWidth,
        height: window.innerHeight,
      });
    };
    window.addEventListener('resize', handleResize);

    let resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        map.resize();
      });
      resizeObserver.observe(container);
    }

    return () => {
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
      if (canvas) {
        canvas.removeEventListener('webglcontextlost', handleContextLost);
        canvas.removeEventListener(
          'webglcontextrestored',
          handleContextRestored
        );
      }
      map.off('load', handleLoad);
      map.off('error', handleMapError);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  const handleViewStateChange = useCallback(({ viewState: nextViewState }) => {
    setViewState(nextViewState);
    if (mapRef.current) {
      mapRef.current.jumpTo({
        center: [nextViewState.longitude, nextViewState.latitude],
        zoom: nextViewState.zoom,
        bearing: nextViewState.bearing || 0,
        pitch: nextViewState.pitch || 0,
      });
    }
  }, []);

  const countryOptions = useMemo(() => {
    const byIso3 = new Map();
    for (const hex of rawHexes) {
      if (!hex.iso3) continue;
      const existing = byIso3.get(hex.iso3);
      if (!existing) {
        byIso3.set(hex.iso3, {
          iso3: hex.iso3,
          iso_a2: hex.iso_a2,
          country: hex.country,
          count: 1,
          minLat: hex.lat,
          maxLat: hex.lat,
          minLng: hex.lng,
          maxLng: hex.lng,
        });
      } else {
        existing.count += 1;
        if (hex.lat < existing.minLat) existing.minLat = hex.lat;
        if (hex.lat > existing.maxLat) existing.maxLat = hex.lat;
        if (hex.lng < existing.minLng) existing.minLng = hex.lng;
        if (hex.lng > existing.maxLng) existing.maxLng = hex.lng;
      }
    }
    return Array.from(byIso3.values()).sort((a, b) =>
      a.country.localeCompare(b.country)
    );
  }, [rawHexes]);

  const selectedCountryOption = useMemo(
    () =>
      countryOptions.find((option) => option.iso3 === selectedCountryIso3) ||
      null,
    [countryOptions, selectedCountryIso3]
  );

  // Recalculate live year-round Mild Climate + Housing Cost + overall match scores
  const scoredHexes = useMemo(() => {
    if (!rawHexes.length) return [];
    const housingOptions = {
      enabled: housingEnabled,
      bedrooms,
      mode: housingMode,
      currency,
      targetPrice,
      weight: housingWeight,
    };
    return rawHexes.map((hex) => {
      const { matchScore, climateScore, housingScore } = computeMatchScore(
        hex,
        weights,
        comfortMinC,
        comfortMaxC,
        stabilityWeight,
        housingOptions
      );
      return {
        ...hex,
        airportMi: kmToMiles(hex.airport_km),
        coastMi: kmToMiles(hex.coast_km),
        hsrMi: kmToMiles(hex.hsr_km),
        extremes: getSeasonalExtremes(hex),
        matchScore,
        climateScore,
        housingScore,
      };
    });
  }, [
    rawHexes,
    weights,
    comfortMinC,
    comfortMaxC,
    stabilityWeight,
    housingEnabled,
    bedrooms,
    housingMode,
    currency,
    targetPrice,
    housingWeight,
  ]);

  const scoredHexesById = useMemo(() => {
    const byId = new Map();
    for (const hex of scoredHexes) {
      byId.set(hex.hex, hex);
    }
    return byId;
  }, [scoredHexes]);

  const trimmedQuery = searchQuery.trim();
  const localSearchResults = useMemo(() => {
    if (!trimmedQuery) return [];
    return searchCities(citySearchIndex, trimmedQuery, 7);
  }, [citySearchIndex, trimmedQuery]);

  // Debounced Open-Meteo Geocoding fallback only when local index has 0 hits for >= 3 chars
  useEffect(() => {
    if (
      focusedCity ||
      trimmedQuery.length < 3 ||
      localSearchResults.length > 0 ||
      citySearchIndex.length === 0 ||
      scoredHexesById.size === 0
    ) {
      return undefined;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      setRemoteSearching(true);
      const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(trimmedQuery)}&count=8&language=en&format=json`;
      fetch(url, { signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((payload) => {
          const hits = Array.isArray(payload?.results) ? payload.results : [];
          const mapped = [];
          const seen = new Set();
          for (const item of hits) {
            if (
              typeof item.latitude !== 'number' ||
              typeof item.longitude !== 'number'
            ) {
              continue;
            }
            const h = latLngToCell(item.latitude, item.longitude, 4);
            const hexRecord = scoredHexesById.get(h);
            if (!hexRecord) continue;
            const key = `${item.name.toLowerCase()}|${h}`;
            if (seen.has(key)) continue;
            seen.add(key);
            mapped.push({
              n: item.name,
              c: hexRecord.country,
              i: hexRecord.iso3,
              h,
              p: item.population || 0,
            });
            if (mapped.length >= 7) break;
          }
          setRemoteResults(mapped);
          setRemoteSearching(false);
        })
        .catch((err) => {
          if (err?.name !== 'AbortError') {
            setRemoteResults([]);
            setRemoteSearching(false);
          }
        });
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
      setRemoteSearching(false);
    };
  }, [
    trimmedQuery,
    focusedCity,
    localSearchResults.length,
    citySearchIndex.length,
    scoredHexesById,
  ]);

  const displayedSearchResults = useMemo(() => {
    const raw = localSearchResults.length > 0 ? localSearchResults : remoteResults;
    return raw.filter((city) => scoredHexesById.has(city.h));
  }, [localSearchResults, remoteResults, scoredHexesById]);

  const focusedHex = focusedCity
    ? scoredHexesById.get(focusedCity.hex) || null
    : null;

  const filteredHexes = useMemo(() => {
    if (selectedCountryIso3 === 'ALL') return scoredHexes;
    return scoredHexes.filter((hex) => hex.iso3 === selectedCountryIso3);
  }, [scoredHexes, selectedCountryIso3]);

  const filteredBordersGeoJson = useMemo(() => {
    if (!bordersGeoJson) return null;
    if (selectedCountryIso3 === 'ALL') return bordersGeoJson;
    return {
      ...bordersGeoJson,
      features: bordersGeoJson.features.filter(
        (feature) => feature.properties?.iso3 === selectedCountryIso3
      ),
    };
  }, [bordersGeoJson, selectedCountryIso3]);

  const filteredCities = useMemo(() => {
    if (selectedCountryIso3 === 'ALL') return majorCities;
    return majorCities.filter(
      (city) => city.country_iso3 === selectedCountryIso3
    );
  }, [majorCities, selectedCountryIso3]);

  const topFiveRegions = useMemo(
    () =>
      getTopFiveRegions(
        filteredHexes,
        selectedCountryIso3 === 'ALL' ? 75 : 35
      ),
    [filteredHexes, selectedCountryIso3]
  );

  const visibleCityLabels = useMemo(
    () =>
      showCities
        ? getVisibleCityLabels(filteredCities, viewState, viewportSize)
        : [],
    [showCities, filteredCities, viewState, viewportSize]
  );

  const handleCountryFilterChange = useCallback(
    (nextIso3) => {
      setSelectedCountryIso3(nextIso3);
      setSelectedHexId(null);
      setFocusedCity(null);
      setHoverInfo(null);

      if (nextIso3 === 'ALL') {
        setViewState({
          ...getInitialViewState(isMobile),
          transitionDuration: 1000,
          transitionInterpolator: new FlyToInterpolator(),
        });
        return;
      }

      const target = countryOptions.find((option) => option.iso3 === nextIso3);
      if (target) {
        const centerLat = 0.5 * (target.minLat + target.maxLat);
        const centerLng = 0.5 * (target.minLng + target.maxLng);
        const span = Math.max(
          target.maxLat - target.minLat,
          target.maxLng - target.minLng
        );
        const zoom =
          span <= 0.5
            ? 7.2
            : Math.max(3.5, Math.min(7.2, Math.log2(240 / Math.max(span, 1.2))));

        setViewState((prev) => ({
          ...prev,
          longitude: centerLng,
          latitude: centerLat,
          zoom,
          pitch: 0,
          bearing: 0,
          transitionDuration: 1000,
          transitionInterpolator: new FlyToInterpolator(),
        }));
      }
    },
    [countryOptions, isMobile]
  );

  const flyToHex = useCallback(
    (hexRecord, { preserveFocusedCity = false } = {}) => {
      setSelectedHexId(hexRecord.hex);
      if (!preserveFocusedCity) {
        setFocusedCity((prev) => (prev?.hex === hexRecord.hex ? prev : null));
      }
      setViewState((prev) => ({
        ...prev,
        longitude: hexRecord.lng,
        latitude: hexRecord.lat,
        zoom: Math.max(prev.zoom, isMobile ? 6.2 : 6.8),
        pitch: isMobile ? 0 : 32,
        bearing: 0,
        transitionDuration: 1200,
        transitionInterpolator: new FlyToInterpolator(),
      }));
    },
    [isMobile]
  );

  const handleSelectCity = useCallback(
    (city) => {
      const hexRecord = scoredHexesById.get(city.h);
      if (!hexRecord) return;
      if (
        selectedCountryIso3 !== 'ALL' &&
        selectedCountryIso3 !== hexRecord.iso3
      ) {
        setSelectedCountryIso3('ALL');
      }
      setFocusedCity({
        name: city.n,
        country: hexRecord.country,
        iso3: hexRecord.iso3,
        hex: hexRecord.hex,
      });
      setSearchQuery(`${city.n}, ${hexRecord.country}`);
      setSearchFocused(false);
      setActiveResultIdx(0);
      setRemoteResults([]);
      if (isMobile) {
        setMobileSheetOpen(false);
      }
      flyToHex(hexRecord, { preserveFocusedCity: true });
    },
    [scoredHexesById, selectedCountryIso3, flyToHex, isMobile]
  );

  const handleSelectTopRegion = useCallback(
    (hexRecord) => {
      flyToHex(hexRecord);
      if (isMobile) {
        setMobileSheetOpen(false);
      }
    },
    [flyToHex, isMobile]
  );

  const handleSearchInputChange = useCallback((val) => {
    setSearchQuery(val);
    setFocusedCity(null);
    setRemoteResults([]);
    setActiveResultIdx(0);
    setSearchFocused(true);
  }, []);

  const handleClearSearch = useCallback(() => {
    setSearchQuery('');
    setFocusedCity(null);
    setRemoteResults([]);
    setActiveResultIdx(0);
    setSearchFocused(true);
    searchInputRef.current?.focus();
  }, []);

  const handleSearchKeyDown = useCallback(
    (e) => {
      if (e.key === 'ArrowDown') {
        if (!displayedSearchResults.length) return;
        e.preventDefault();
        setSearchFocused(true);
        setActiveResultIdx((prev) =>
          prev + 1 >= displayedSearchResults.length ? 0 : prev + 1
        );
      } else if (e.key === 'ArrowUp') {
        if (!displayedSearchResults.length) return;
        e.preventDefault();
        setSearchFocused(true);
        setActiveResultIdx((prev) =>
          prev - 1 < 0 ? displayedSearchResults.length - 1 : prev - 1
        );
      } else if (e.key === 'Enter') {
        const picked =
          displayedSearchResults[activeResultIdx] || displayedSearchResults[0];
        if (picked) {
          e.preventDefault();
          handleSelectCity(picked);
        }
      } else if (e.key === 'Escape') {
        setSearchFocused(false);
      }
    },
    [displayedSearchResults, activeResultIdx, handleSelectCity]
  );

  const resetView = useCallback(() => {
    setSelectedHexId(null);
    setFocusedCity(null);
    setViewState({
      ...getInitialViewState(isMobile),
      transitionDuration: 1000,
      transitionInterpolator: new FlyToInterpolator(),
    });
  }, [isMobile]);

  const zeroAllFilters = useCallback(() => {
    setWeights(ZERO_WEIGHTS);
    setHousingWeight(0);
  }, []);

  const resetPreferences = useCallback(() => {
    setWeights(DEFAULT_WEIGHTS);
    setComfortMinC(DEFAULT_COMFORT_MIN_C);
    setComfortMaxC(DEFAULT_COMFORT_MAX_C);
    setStabilityWeight(DEFAULT_STABILITY_WEIGHT);
    setHousingEnabled(true);
    setBedrooms(DEFAULT_BEDROOMS);
    setHousingMode(DEFAULT_HOUSING_MODE);
    setCurrency(DEFAULT_CURRENCY);
    setTargetPrice(
      HOUSING_TARGET_CONFIG[DEFAULT_BEDROOMS][DEFAULT_HOUSING_MODE][
        DEFAULT_CURRENCY
      ].defaultPrice
    );
    setHousingWeight(DEFAULT_HOUSING_WEIGHT);
  }, []);

  const handleBedroomsChange = useCallback(
    (nextBedrooms) => {
      if (nextBedrooms === bedrooms) return;
      setBedrooms(nextBedrooms);
      setTargetPrice((prev) =>
        convertTargetBedrooms(
          prev,
          bedrooms,
          nextBedrooms,
          housingMode,
          currency
        )
      );
    },
    [bedrooms, housingMode, currency]
  );

  const handleHousingModeChange = useCallback(
    (nextMode) => {
      if (nextMode === housingMode) return;
      setHousingMode(nextMode);
      setTargetPrice(
        HOUSING_TARGET_CONFIG[bedrooms][nextMode][currency].defaultPrice
      );
    },
    [bedrooms, housingMode, currency]
  );

  const handleCurrencyChange = useCallback(
    (nextCurrency) => {
      if (nextCurrency === currency) return;
      setCurrency(nextCurrency);
      setTargetPrice((prev) =>
        convertTargetCurrency(
          prev,
          currency,
          nextCurrency,
          housingMode,
          bedrooms
        )
      );
    },
    [currency, housingMode, bedrooms]
  );

  const updateWeight = useCallback((key, val) => {
    setWeights((prev) => ({ ...prev, [key]: Number(val) }));
  }, []);

  const handleComfortMinChange = useCallback(
    (val) => {
      const next = Number(val);
      setComfortMinC(Math.min(next, comfortMaxC - 2));
    },
    [comfortMaxC]
  );

  const handleComfortMaxChange = useCallback(
    (val) => {
      const next = Number(val);
      setComfortMaxC(Math.max(next, comfortMinC + 2));
    },
    [comfortMinC]
  );

  const totalWeight =
    weights.temp +
    weights.cost +
    weights.airport +
    weights.coast +
    weights.hsr +
    weights.internet +
    weights.sunshine +
    weights.tax +
    weights.english +
    (housingEnabled ? housingWeight : 0);

  const activeTargetConfig =
    HOUSING_TARGET_CONFIG[bedrooms][housingMode][currency];
  const bedroomLabel = bedrooms === '2br' ? '2BR' : '1BR';
  const bedroomTitle = bedrooms === '2br' ? '2-Bedroom' : '1-Bedroom';
  const midTargetTick =
    Math.round(
      (activeTargetConfig.min + activeTargetConfig.max) /
        2 /
        activeTargetConfig.step
    ) * activeTargetConfig.step;

  const topTenPercentHexes = useMemo(() => {
    if (!activeOverlays.top10 || !filteredHexes.length || totalWeight <= 0) {
      return [];
    }
    const count = Math.max(1, Math.ceil(filteredHexes.length * 0.1));
    return [...filteredHexes]
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, count);
  }, [activeOverlays.top10, filteredHexes, totalWeight]);

  const toggleOverlay = useCallback(
    (key) => {
      const cfg = OVERLAY_CONFIGS.find((item) => item.key === key);
      const enabling = !activeOverlays[key];
      setActiveOverlays((prev) => ({ ...prev, [key]: enabling }));

      if (enabling && cfg?.url && !overlayData[key] && !overlayLoading[key]) {
        setOverlayLoading((prev) => ({ ...prev, [key]: true }));
        fetch(`${cfg.url}?v=${Date.now()}`)
          .then((res) => {
            if (!res.ok) {
              throw new Error(`HTTP ${res.status}`);
            }
            return res.json();
          })
          .then((json) => {
            setOverlayData((prev) => ({ ...prev, [key]: json }));
          })
          .catch(() => {})
          .finally(() => {
            setOverlayLoading((prev) => ({ ...prev, [key]: false }));
          });
      }

      if (!enabling) {
        setOverlayHoverInfo((prev) =>
          prev && prev.layerId === `overlay-${key}` ? null : prev
        );
      }
    },
    [activeOverlays, overlayData, overlayLoading]
  );

  const clearAllOverlays = useCallback(() => {
    setActiveOverlays(INITIAL_OVERLAYS);
    setOverlayHoverInfo(null);
  }, []);

  const handleDeckError = useCallback((error) => {
    console.error('deck.gl WebGL error:', error);
    setMapRenderError(
      error?.message || 'deck.gl WebGL2 layer failed to initialize.'
    );
  }, []);

  const handleDeckHover = useCallback(
    (info) => {
      if (isMobile) return;
      if (!info?.object) {
        setHoverInfo(null);
        setOverlayHoverInfo(null);
        return;
      }
      const layerId = info.layer?.id || '';
      if (layerId === 'europe-h3-layer') {
        setHoverInfo({ object: info.object, x: info.x, y: info.y });
        setOverlayHoverInfo(null);
      } else if (
        layerId === 'overlay-airports' ||
        layerId === 'overlay-ikea' ||
        layerId === 'overlay-hsr' ||
        layerId === 'overlay-ferries'
      ) {
        setOverlayHoverInfo({
          layerId,
          object: info.object,
          x: info.x,
          y: info.y,
        });
        setHoverInfo(null);
      } else {
        setHoverInfo(null);
        setOverlayHoverInfo(null);
      }
    },
    [isMobile]
  );

  const handleDeckClick = useCallback(
    (info) => {
      if (info?.object && info.layer?.id === 'europe-h3-layer') {
        setOverlaysMenuOpen(false);
        setMobileLegendOpen(false);
        setHoverInfo(null);
        flyToHex(info.object);
      } else if (!info?.object) {
        setSelectedHexId(null);
        setFocusedCity(null);
      }
    },
    [flyToHex]
  );

  const layers = useMemo(() => {
    if (!filteredHexes.length) return [];
    const activeLayers = [
      new H3HexagonLayer({
        id: 'europe-h3-layer',
        data: filteredHexes,
        highPrecision: true,
        pickable: true,
        filled: true,
        stroked: true,
        extruded: false,
        coverage: 0.94,
        getHexagon: (d) => d.hex,
        getFillColor: (d) =>
          mapMode === 'temp'
            ? tempToRgba(d.monthly_temps?.[actualTempMonth] ?? d.avg_temp_c)
            : totalWeight <= 0
              ? [71, 85, 105, 64]
              : matchScoreToRgba(d.matchScore),
        getLineColor: (d) =>
          d.hex === selectedHexId
            ? [255, 255, 255, 255]
            : mapMode === 'match'
              ? [15, 23, 42, Math.round(30 + d.matchScore * 85)]
              : [15, 23, 42, 110],
        lineWidthUnits: 'pixels',
        getLineWidth: (d) => (d.hex === selectedHexId ? 3.0 : 0.75),
        autoHighlight: !isMobile,
        highlightColor: [255, 255, 255, 75],
        updateTriggers: {
          getFillColor: [
            mapMode,
            actualTempMonth,
            weights,
            comfortMinC,
            comfortMaxC,
            stabilityWeight,
            housingEnabled,
            bedrooms,
            housingMode,
            currency,
            targetPrice,
            housingWeight,
            totalWeight,
            selectedCountryIso3,
          ],
          getLineColor: [
            selectedHexId,
            mapMode,
            weights,
            comfortMinC,
            comfortMaxC,
            stabilityWeight,
            housingEnabled,
            bedrooms,
            housingMode,
            currency,
            targetPrice,
            housingWeight,
            totalWeight,
            selectedCountryIso3,
          ],
          getLineWidth: [selectedHexId],
        },
      }),
    ];

    if (activeOverlays.waterways && overlayData.waterways) {
      activeLayers.push(
        new GeoJsonLayer({
          id: 'overlay-waterways',
          data: overlayData.waterways,
          pickable: false,
          filled: true,
          stroked: true,
          getFillColor: [56, 189, 248, 89],
          getLineColor: [56, 189, 248, 89],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 1.5,
          getLineWidth: 1.5,
          lineJointRounded: true,
          lineCapRounded: true,
          parameters: { depthTest: false },
        })
      );
    }

    if (activeOverlays.top10 && topTenPercentHexes.length > 0) {
      activeLayers.push(
        new H3HexagonLayer({
          id: 'top-matches-outline',
          data: topTenPercentHexes,
          highPrecision: true,
          pickable: false,
          filled: false,
          stroked: true,
          extruded: false,
          coverage: 0.94,
          getHexagon: (d) => d.hex,
          getLineColor: [255, 255, 255, 230],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 2,
          getLineWidth: 2,
          parameters: { depthTest: false },
        })
      );
    }

    if (showBorders && filteredBordersGeoJson) {
      activeLayers.push(
        new GeoJsonLayer({
          id: 'europe-country-borders',
          data: filteredBordersGeoJson,
          pickable: false,
          filled: false,
          stroked: true,
          getLineColor: [226, 232, 240, 175],
          lineWidthUnits: 'pixels',
          getLineWidth: 1.25,
          lineJointRounded: true,
          lineCapRounded: true,
        })
      );
    }

    if (activeOverlays.ferries && overlayData.ferries) {
      activeLayers.push(
        new GeoJsonLayer({
          id: 'overlay-ferries',
          data: overlayData.ferries,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          filled: false,
          stroked: true,
          getLineColor: [34, 211, 238, 179],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 1.5,
          getLineWidth: 1.5,
          lineJointRounded: true,
          lineCapRounded: true,
          parameters: { depthTest: false },
        })
      );
    }

    if (activeOverlays.hsr && overlayData.hsr) {
      activeLayers.push(
        new GeoJsonLayer({
          id: 'overlay-hsr',
          data: overlayData.hsr,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          filled: false,
          stroked: true,
          getLineColor: [232, 121, 249, 230],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 2,
          getLineWidth: 2,
          lineJointRounded: true,
          lineCapRounded: true,
          parameters: { depthTest: false },
        })
      );
    }

    if (activeOverlays.airports && overlayData.airports?.length > 0) {
      activeLayers.push(
        new ScatterplotLayer({
          id: 'overlay-airports',
          data: overlayData.airports,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          parameters: { depthTest: false },
          getPosition: (d) => [d.lng, d.lat],
          radiusUnits: 'pixels',
          getRadius: 5,
          radiusMinPixels: 4,
          radiusMaxPixels: 7,
          filled: true,
          stroked: true,
          getFillColor: [56, 189, 248, 240],
          getLineColor: [15, 23, 42, 255],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 1.5,
          getLineWidth: 1.5,
        })
      );
    }

    if (activeOverlays.ikea && overlayData.ikea?.length > 0) {
      activeLayers.push(
        new ScatterplotLayer({
          id: 'overlay-ikea',
          data: overlayData.ikea,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 220],
          parameters: { depthTest: false },
          getPosition: (d) => [d.lng, d.lat],
          radiusUnits: 'pixels',
          getRadius: 5,
          radiusMinPixels: 4,
          radiusMaxPixels: 7,
          filled: true,
          stroked: true,
          getFillColor: [250, 204, 21, 245],
          getLineColor: [29, 78, 216, 255],
          lineWidthUnits: 'pixels',
          lineWidthMinPixels: 1.5,
          getLineWidth: 1.5,
        })
      );
    }

    if (showCities && visibleCityLabels.length > 0) {
      activeLayers.push(
        new ScatterplotLayer({
          id: 'europe-city-dots',
          data: visibleCityLabels,
          pickable: false,
          parameters: { depthTest: false },
          getPosition: (d) => [d.lng, d.lat],
          radiusUnits: 'pixels',
          getRadius: (d) =>
            d.population >= 1_500_000
              ? 4.0
              : d.population >= 500_000
                ? 3.2
                : 2.5,
          filled: true,
          stroked: true,
          getFillColor: [248, 250, 252, 235],
          getLineColor: [2, 6, 23, 245],
          lineWidthUnits: 'pixels',
          getLineWidth: 1.5,
        }),
        new TextLayer({
          id: 'europe-city-labels',
          data: visibleCityLabels,
          pickable: false,
          billboard: true,
          parameters: { depthTest: false },
          characterSet: 'auto',
          fontFamily: 'Inter, system-ui, -apple-system, Segoe UI, sans-serif',
          fontWeight: 600,
          fontSettings: { sdf: true, fontSize: 64, buffer: 8, radius: 12 },
          outlineWidth: 5,
          outlineColor: [2, 6, 23, 245],
          getPosition: (d) => [d.lng, d.lat],
          getText: (d) => d.name,
          getColor: (d) =>
            d.population >= 1_000_000
              ? [255, 255, 255, 255]
              : d.population >= 500_000
                ? [241, 245, 249, 245]
                : [226, 232, 240, 230],
          sizeUnits: 'pixels',
          getSize: (d) =>
            d.population >= 1_500_000
              ? 13
              : d.population >= 500_000
                ? 12
                : 10.5,
          getTextAnchor: 'middle',
          getAlignmentBaseline: 'bottom',
          getPixelOffset: [0, -7],
        })
      );
    }

    return activeLayers;
  }, [
    filteredHexes,
    mapMode,
    actualTempMonth,
    filteredBordersGeoJson,
    showBorders,
    visibleCityLabels,
    showCities,
    activeOverlays,
    overlayData,
    topTenPercentHexes,
    weights,
    comfortMinC,
    comfortMaxC,
    stabilityWeight,
    housingEnabled,
    bedrooms,
    housingMode,
    currency,
    targetPrice,
    housingWeight,
    totalWeight,
    selectedCountryIso3,
    selectedHexId,
    isMobile,
  ]);

  const activeOverlaysCount = Object.values(activeOverlays).filter(Boolean).length;

  const activeWeightsCount = WEIGHT_CONTROLS.reduce(
    (acc, item) => acc + (weights[item.key] > 0 ? 1 : 0),
    0
  );
  const locationSummary = selectedCountryOption
    ? selectedCountryOption.country
    : focusedCity
      ? focusedCity.name
      : `All (${countryOptions.length || 31})`;
  const topMatchSummary =
    topFiveRegions.length > 0
      ? `${Math.round(topFiveRegions[0].matchScore * 100)}% top`
      : '—';

  // Tooltip safe positioning inside viewport
  const tooltipStyle = useMemo(() => {
    if (!hoverInfo) return undefined;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const width = 364;
    const height = 564;
    const left = Math.min(Math.max(12, hoverInfo.x + 16), vw - width - 12);
    const top = Math.min(Math.max(12, hoverInfo.y + 16), vh - height - 12);
    return { left: `${left}px`, top: `${top}px` };
  }, [hoverInfo]);

  const overlayTooltipStyle = useMemo(() => {
    if (!overlayHoverInfo) return undefined;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const width = 260;
    const height = 96;
    const left = Math.min(
      Math.max(12, overlayHoverInfo.x + 14),
      vw - width - 12
    );
    const top = Math.min(
      Math.max(12, overlayHoverInfo.y + 14),
      vh - height - 12
    );
    return { left: `${left}px`, top: `${top}px` };
  }, [overlayHoverInfo]);

  const selectedHex = useMemo(
    () => (selectedHexId ? scoredHexesById.get(selectedHexId) || null : null),
    [selectedHexId, scoredHexesById]
  );

  const inspectedMonthTempC = hoverInfo?.object
    ? (hoverInfo.object.monthly_temps?.[actualTempMonth] ??
      hoverInfo.object.avg_temp_c)
    : null;
  const inspectedMonthLowC = hoverInfo?.object
    ? (hoverInfo.object.monthly_tmin_c?.[actualTempMonth] ?? null)
    : null;
  const inspectedMonthHighC = hoverInfo?.object
    ? (hoverInfo.object.monthly_tmax_c?.[actualTempMonth] ?? null)
    : null;

  const selectedMonthTempC = selectedHex
    ? (selectedHex.monthly_temps?.[actualTempMonth] ?? selectedHex.avg_temp_c)
    : null;
  const selectedMonthLowC = selectedHex
    ? (selectedHex.monthly_tmin_c?.[actualTempMonth] ?? null)
    : null;
  const selectedMonthHighC = selectedHex
    ? (selectedHex.monthly_tmax_c?.[actualTempMonth] ?? null)
    : null;

  const overlaysPopover = (
    <div
      id="map-overlays-panel"
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      className="w-[min(272px,calc(100vw-1.5rem))] rounded-xl border border-slate-800/90 bg-slate-950/96 p-3 shadow-2xl backdrop-blur-xl"
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Vector Layers
        </span>
        {activeOverlaysCount > 0 && (
          <button
            type="button"
            onClick={clearAllOverlays}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
          >
            Clear all
          </button>
        )}
      </div>

      <div className="space-y-1.5">
        {OVERLAY_CONFIGS.map(({ key, label, swatchStyle }) => {
          const enabled = activeOverlays[key];
          const isLoading = Boolean(overlayLoading[key]);
          return (
            <label
              key={key}
              className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                enabled
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-slate-100'
                  : 'border-slate-800/70 bg-slate-900/60 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={() => toggleOverlay(key)}
                  className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-emerald-500"
                />
                <span
                  aria-hidden="true"
                  style={swatchStyle}
                  className="inline-block h-3 w-3 shrink-0 rounded-full"
                />
                <span className="truncate font-medium">{label}</span>
              </span>
              {isLoading && (
                <span className="shrink-0 text-[10px] text-slate-400">…</span>
              )}
            </label>
          );
        })}
      </div>
    </div>
  );

  const legendCardContent = (
    <>
      {/* Segmented Mode Toggle */}
      <div
        role="tablist"
        aria-label="Map coloring mode"
        className="grid grid-cols-2 gap-1 rounded-lg border border-slate-800 bg-slate-900/90 p-0.5 text-[11px] font-semibold"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mapMode === 'match'}
          onClick={() => setMapMode('match')}
          className={`rounded-md py-1 transition ${
            mapMode === 'match'
              ? 'bg-emerald-500/20 text-emerald-200 shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Match Score
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mapMode === 'temp'}
          onClick={() => setMapMode('temp')}
          className={`rounded-md py-1 transition ${
            mapMode === 'temp'
              ? 'bg-amber-500/20 text-amber-200 shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Actual Temp (°{tempUnit})
        </button>
      </div>

      {mapMode === 'match' ? (
        <div className="mt-2.5">
          <div className="mb-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            <span>0% Low</span>
            <span>50% Moderate</span>
            <span>100% Ideal</span>
          </div>
          <div
            className="h-2 w-full rounded-full"
            style={{
              background:
                'linear-gradient(to right, rgba(71,85,105,0.22) 0%, rgba(45,212,191,0.72) 50%, rgba(16,185,129,0.95) 100%)',
            }}
          />
        </div>
      ) : (
        <div className="mt-2.5">
          <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            <span className="flex items-center gap-1">
              <Calendar className="h-3 w-3 text-amber-400" />
              <span>{MONTH_FULL_NAMES[actualTempMonth]} Mean</span>
            </span>
            <span className="text-slate-500">Thermal Scale</span>
          </div>

          <div className="mb-2 grid grid-cols-6 gap-1">
            {MONTH_LABELS.map((label, idx) => {
              const active = actualTempMonth === idx;
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => setActualTempMonth(idx)}
                  aria-pressed={active}
                  className={`rounded border py-0.5 text-[10px] font-medium transition ${
                    active
                      ? 'border-amber-400/70 bg-amber-500/20 font-semibold text-amber-200'
                      : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          <div className="mb-1 flex items-center justify-between text-[10px] font-medium tabular-nums text-slate-400">
            <span>≤{formatTemp(5, tempUnit, 0)}</span>
            <span>{formatTemp(18, tempUnit, 0)}</span>
            <span>{formatTemp(26, tempUnit, 0)}</span>
            <span>≥{formatTemp(33, tempUnit, 0)}</span>
          </div>
          <div
            className="h-2 w-full rounded-full"
            style={{
              background:
                'linear-gradient(to right, rgb(59,130,246) 0%, rgb(34,197,94) 46%, rgb(245,158,11) 75%, rgb(239,68,68) 100%)',
            }}
          />
        </div>
      )}
    </>
  );

  return (
    <div
      className="overflow-hidden bg-slate-950 text-slate-100 select-none"
      style={{ position: 'fixed', inset: 0, width: '100vw', height: '100dvh' }}
    >
      {/* MapLibre GL JS Basemap */}
      <div
        ref={mapContainerRef}
        className="map-canvas-host absolute inset-0 h-full w-full"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          zIndex: 0,
        }}
      />

      {/* deck.gl H3, Borders & City Labels Overlay */}
      <div
        className="absolute inset-0 h-full w-full"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          zIndex: 1,
          background: 'transparent',
          touchAction: 'none',
        }}
      >
        <DeckGL
          width="100%"
          height="100%"
          touchAction="none"
          viewState={viewState}
          onViewStateChange={handleViewStateChange}
          onHover={handleDeckHover}
          onClick={handleDeckClick}
          onError={handleDeckError}
          deviceProps={DECK_DEVICE_PROPS}
          controller={isMobile ? DECK_CONTROLLER_MOBILE : DECK_CONTROLLER_DESKTOP}
          layers={layers}
          getCursor={({ isHovering, isDragging }) =>
            isDragging ? 'grabbing' : isHovering ? 'pointer' : 'grab'
          }
          style={DECK_CONTAINER_STYLE}
        />
      </div>

      {/* WebGL / Map Render Diagnostic Banner (shown only on initialization/context error) */}
      {mapRenderError && (
        <div
          role="alert"
          className="pointer-events-auto absolute top-4 left-1/2 z-40 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 items-start gap-3 rounded-xl border border-rose-500/40 bg-slate-950/95 px-4 py-3 text-xs text-rose-100 shadow-2xl backdrop-blur-xl"
        >
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-rose-300">
              Map WebGL / Renderer Warning
            </p>
            <p className="mt-1 break-words text-slate-300">{mapRenderError}</p>
            <p className="mt-1.5 text-[11px] text-slate-400">
              In Firefox, check Settings → General → Performance (use hardware
              acceleration) and verify{' '}
              <code className="text-slate-200">webgl.disabled</code> is{' '}
              <code className="text-slate-200">false</code> in{' '}
              <code className="text-slate-200">about:config</code>, then reload.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-200 transition hover:bg-rose-500/25"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Reload page</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => setMapRenderError(null)}
            aria-label="Dismiss map error"
            className="rounded p-1 text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Top-Right Controls: Desktop Overlays Pill OR Mobile Compact Layers + Legend Pills */}
      <div
        ref={overlaysMenuRef}
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        className={
          isMobile
            ? 'pointer-events-auto fixed top-[max(0.75rem,env(safe-area-inset-top))] right-3 z-30 flex flex-col items-end gap-2'
            : 'pointer-events-auto absolute top-4 right-4 z-30 flex flex-col items-end gap-2'
        }
      >
        {isMobile ? (
          <div className="flex items-center gap-1.5">
            <button
              id="mobile-overlays-toggle"
              type="button"
              onClick={() => {
                setOverlaysMenuOpen((prev) => !prev);
                setMobileLegendOpen(false);
              }}
              aria-expanded={overlaysMenuOpen}
              aria-controls="map-overlays-panel"
              className={`flex items-center gap-1.5 rounded-full border px-3 py-2 text-xs font-semibold shadow-xl backdrop-blur-xl transition ${
                overlaysMenuOpen
                  ? 'border-emerald-500/60 bg-slate-900 text-emerald-200'
                  : 'border-slate-700/80 bg-slate-950/90 text-slate-100'
              }`}
            >
              <Layers className="h-3.5 w-3.5 text-emerald-400" />
              <span>Layers</span>
              {activeOverlaysCount > 0 && (
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/20 px-1.5 py-0.2 text-[10px] font-bold tabular-nums text-emerald-200">
                  {activeOverlaysCount}
                </span>
              )}
            </button>
            <button
              id="mobile-legend-toggle"
              type="button"
              onClick={() => {
                setMobileLegendOpen((prev) => !prev);
                setOverlaysMenuOpen(false);
              }}
              aria-expanded={mobileLegendOpen}
              aria-controls="mobile-legend-panel"
              className={`flex items-center gap-1.5 rounded-full border px-3 py-2 text-xs font-semibold shadow-xl backdrop-blur-xl transition ${
                mobileLegendOpen
                  ? 'border-emerald-500/60 bg-slate-900 text-emerald-200'
                  : 'border-slate-700/80 bg-slate-950/90 text-slate-100'
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-2.5 w-2.5 rounded-full ${
                  mapMode === 'temp' ? 'bg-amber-400' : 'bg-emerald-400'
                }`}
              />
              <span>Legend</span>
            </button>
          </div>
        ) : (
          <button
            id="map-overlays-toggle"
            type="button"
            onClick={() => setOverlaysMenuOpen((prev) => !prev)}
            aria-expanded={overlaysMenuOpen}
            aria-controls="map-overlays-panel"
            className="flex items-center gap-2 rounded-xl border border-slate-700/80 bg-slate-950/90 px-3.5 py-2 text-xs font-semibold text-slate-100 shadow-2xl backdrop-blur-xl transition hover:border-emerald-500/50 hover:bg-slate-900"
          >
            <Layers className="h-4 w-4 text-emerald-400" />
            <span>Map Overlays</span>
            {activeOverlaysCount > 0 && (
              <span className="rounded-md border border-emerald-500/40 bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-emerald-200">
                {activeOverlaysCount}
              </span>
            )}
            <ChevronDown
              className={`h-3.5 w-3.5 text-slate-400 transition-transform ${
                overlaysMenuOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
        )}

        {overlaysMenuOpen && overlaysPopover}

        {isMobile && mobileLegendOpen && (
          <div
            id="mobile-legend-panel"
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            className="w-[min(284px,calc(100vw-1.5rem))] rounded-xl border border-slate-800/90 bg-slate-950/96 p-3 shadow-2xl backdrop-blur-xl"
          >
            {legendCardContent}
            <p className="mt-2 border-t border-slate-800/70 pt-1.5 text-[10px] text-slate-400">
              © OpenFreeMap · OSM · Open-Meteo · WorldClim · GeoNames
            </p>
          </div>
        )}
      </div>

      {/* Collapsed Sidebar Toggle Button (Desktop Only) */}
      {!isMobile && !sidebarOpen && (
        <button
          type="button"
          onClick={() => setSidebarOpen(true)}
          className="absolute top-4 left-4 z-20 flex items-center gap-2 rounded-xl border border-slate-700/80 bg-slate-950/90 px-3.5 py-2.5 text-sm font-medium text-slate-100 shadow-2xl backdrop-blur-xl transition hover:border-emerald-500/50 hover:bg-slate-900"
        >
          <SlidersHorizontal className="h-4 w-4 text-emerald-400" />
          <span>Controls &amp; Top 5</span>
        </button>
      )}

      {/* Mobile Collapsed Bottom Sheet Grab Bar */}
      {isMobile && !mobileSheetOpen && (
        <div
          id="mobile-collapsed-bar"
          onPointerDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          className="pointer-events-auto fixed inset-x-0 bottom-0 z-20 rounded-t-2xl border-t border-slate-700/80 bg-slate-950/95 px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-2xl backdrop-blur-xl"
        >
          <button
            type="button"
            onClick={() => {
              setMobileSheetOpen(true);
              setOverlaysMenuOpen(false);
              setMobileLegendOpen(false);
            }}
            aria-label="Expand filters drawer"
            className="mx-auto mb-2 flex w-24 justify-center py-0.5"
          >
            <span className="h-1 w-10 rounded-full bg-slate-600/80" />
          </button>
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
                <Hexagon className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <h1 className="truncate text-sm font-semibold tracking-tight text-white">
                  Europe Hex Finder
                </h1>
                <p className="truncate text-[11px] text-slate-400">
                  {loading
                    ? 'Loading H3 grid…'
                    : `${filteredHexes.length.toLocaleString()} regions · ${topMatchSummary}`}
                </p>
              </div>
            </div>
            <button
              id="mobile-open-filters"
              type="button"
              onClick={() => {
                setMobileSheetOpen(true);
                setOverlaysMenuOpen(false);
                setMobileLegendOpen(false);
              }}
              className="flex shrink-0 items-center gap-1.5 rounded-xl border border-emerald-500/50 bg-emerald-500/20 px-3.5 py-2 text-xs font-semibold text-emerald-200 shadow-lg transition active:scale-95 hover:bg-emerald-500/30"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Adjust Filters</span>
            </button>
          </div>
        </div>
      )}

      {/* Floating Desktop Sidebar OR Expanded Mobile Bottom Sheet Drawer */}
      {((!isMobile && sidebarOpen) || (isMobile && mobileSheetOpen)) && (
        <aside
          id={isMobile ? 'mobile-filter-sheet' : 'desktop-filter-sidebar'}
          onPointerDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          className={
            isMobile
              ? 'pointer-events-auto fixed inset-x-0 bottom-0 z-30 flex h-[72dvh] max-h-[72dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-slate-700/80 bg-slate-950/96 shadow-2xl backdrop-blur-xl'
              : 'sidebar-scroll absolute top-4 left-4 bottom-4 z-20 flex w-[382px] max-w-[calc(100vw-2rem)] flex-col overflow-y-auto rounded-2xl border border-slate-800/80 bg-slate-950/85 p-4 shadow-2xl backdrop-blur-xl'
          }
        >
          {/* Header (Sticky top on mobile sheet) */}
          <div
            className={
              isMobile
                ? 'shrink-0 border-b border-slate-800/80 bg-slate-950/96 px-4 pt-2 pb-3'
                : 'border-b border-slate-800/80 pb-3'
            }
          >
            {isMobile && (
              <button
                type="button"
                onClick={() => setMobileSheetOpen(false)}
                aria-label="Collapse filters drawer"
                className="mx-auto mb-2 flex w-24 justify-center py-0.5"
              >
                <span className="h-1 w-10 rounded-full bg-slate-600/80" />
              </button>
            )}
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
                  <Hexagon className="h-5 w-5" />
                </div>
                <div>
                  <h1 className="text-base font-semibold tracking-tight text-white">
                    Europe Hex Finder
                  </h1>
                  <p className="text-xs text-slate-400">
                    {loading
                      ? 'Loading H3 grid…'
                      : selectedCountryOption
                        ? `${filteredHexes.length.toLocaleString()} regions in ${selectedCountryOption.country}`
                        : `${rawHexes.length.toLocaleString()} EU/EEA/Swiss H3 Res-4 regions`}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1">
                <div
                  role="group"
                  aria-label="Temperature unit"
                  className="flex items-center rounded-lg border border-slate-800 bg-slate-900/90 p-0.5 text-[11px] font-semibold"
                >
                  <button
                    type="button"
                    onClick={() => setTempUnit('F')}
                    aria-pressed={tempUnit === 'F'}
                    className={`rounded-md px-1.5 py-1 transition ${
                      tempUnit === 'F'
                        ? 'bg-teal-500/20 text-teal-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    °F
                  </button>
                  <button
                    type="button"
                    onClick={() => setTempUnit('C')}
                    aria-pressed={tempUnit === 'C'}
                    className={`rounded-md px-1.5 py-1 transition ${
                      tempUnit === 'C'
                        ? 'bg-teal-500/20 text-teal-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    °C
                  </button>
                </div>
                <button
                  type="button"
                  onClick={resetView}
                  title="Reset map camera"
                  className="rounded-lg border border-slate-800 bg-slate-900/80 p-1.5 text-slate-300 transition hover:border-slate-700 hover:bg-slate-800 hover:text-white"
                >
                  <Compass className="h-4 w-4" />
                </button>
                {isMobile && (
                  <button
                    id="mobile-sheet-done"
                    type="button"
                    onClick={() => setMobileSheetOpen(false)}
                    className="rounded-lg border border-emerald-500/50 bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/30"
                  >
                    Done / View Map
                  </button>
                )}
              </div>
            </div>

            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowCities((prev) => !prev)}
                title="Toggle 200k+ city labels"
                aria-pressed={showCities}
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  showCities
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                    : 'border-slate-800 bg-slate-900/80 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
              >
                <Building2 className="h-3.5 w-3.5" />
                <span>Cities</span>
              </button>
              <button
                type="button"
                onClick={() => setShowBorders((prev) => !prev)}
                title="Toggle country borders"
                aria-pressed={showBorders}
                className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                  showBorders
                    ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                    : 'border-slate-800 bg-slate-900/80 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                }`}
              >
                <Globe className="h-3.5 w-3.5" />
                <span>Borders</span>
              </button>
            </div>

            <div className="mt-2 grid grid-cols-2 gap-1.5">
              <button
                id="zero-all-filters-btn"
                type="button"
                onClick={zeroAllFilters}
                aria-pressed={totalWeight === 0}
                className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  totalWeight === 0
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                    : 'border-slate-800 bg-slate-900/90 text-slate-300 hover:border-slate-700 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Zero All Filters</span>
              </button>
              <button
                id="reset-defaults-btn"
                type="button"
                onClick={resetPreferences}
                className="flex items-center justify-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 transition hover:border-slate-700 hover:bg-slate-800 hover:text-white"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Reset Defaults</span>
              </button>
            </div>
          </div>

          <div
            className={
              isMobile
                ? 'mobile-sheet-scroll flex-1 overflow-y-auto px-4 pt-1 pb-[max(1.25rem,env(safe-area-inset-bottom))]'
                : 'contents'
            }
          >

          {totalWeight === 0 && (
            <p
              id="zero-filters-banner"
              className="mt-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-200"
            >
              All filters zeroed — raise any slider below to isolate that factor.
            </p>
          )}

          {/* Section 1: Search & Country Filter (Collapsible) */}
          <section className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/65 p-3">
            <button
              type="button"
              onClick={() => toggleSection('location')}
              aria-expanded={openSections.location}
              aria-controls="section-location"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Search className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span className="truncate">Search &amp; Country</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="max-w-[125px] truncate rounded-md border border-slate-700/80 bg-slate-800/80 px-1.5 py-0.5 text-[10px] font-semibold text-slate-200">
                  {locationSummary}
                </span>
                <ChevronDown
                  className={`h-4 w-4 text-slate-400 transition-transform ${
                    openSections.location ? 'rotate-180' : ''
                  }`}
                />
              </span>
            </button>

            {openSections.location && (
              <div id="section-location" className="mt-3 space-y-2.5 border-t border-slate-800/70 pt-2.5">
                {/* City Search Bar */}
                <div ref={searchContainerRef}>
                  <label
                    htmlFor="city-search-input"
                    className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400"
                  >
                    Jump to City
                  </label>
                  <div className="relative flex items-center">
                    <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
                    <input
                      ref={searchInputRef}
                      id="city-search-input"
                      type="text"
                      role="combobox"
                      aria-expanded={
                        searchFocused && !focusedCity && trimmedQuery.length > 0
                      }
                      aria-controls="city-search-listbox"
                      aria-autocomplete="list"
                      value={searchQuery}
                      onChange={(e) => handleSearchInputChange(e.target.value)}
                      onFocus={() => setSearchFocused(true)}
                      onKeyDown={handleSearchKeyDown}
                      disabled={loading}
                      placeholder="Search city (e.g., Lisbon, Aarhus, Nice)..."
                      className="w-full rounded-lg border border-slate-800 bg-slate-900/90 py-1.5 pr-8 pl-8 text-xs font-medium text-slate-100 placeholder-slate-500 transition outline-none select-text hover:border-slate-700 focus:border-emerald-500/60"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={handleClearSearch}
                        title="Clear city search"
                        aria-label="Clear city search"
                        className="absolute right-1.5 rounded-md p-1 text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Autocomplete Suggestions (rendered in-flow so sidebar scroll never clips it) */}
                  {searchFocused && !focusedCity && trimmedQuery.length > 0 && (
                    <div
                      id="city-search-listbox"
                      role="listbox"
                      className="mt-1.5 max-h-56 overflow-y-auto rounded-xl border border-slate-700/80 bg-slate-900/95 p-1 shadow-2xl"
                    >
                      {displayedSearchResults.length > 0 ? (
                        displayedSearchResults.map((city, idx) => {
                          const targetHex = scoredHexesById.get(city.h);
                          const pct = targetHex
                            ? Math.round(targetHex.matchScore * 100)
                            : 0;
                          const isActive = idx === activeResultIdx;
                          return (
                            <button
                              key={`${city.n}-${city.i}-${city.h}`}
                              type="button"
                              role="option"
                              aria-selected={isActive}
                              onMouseDown={(e) => e.preventDefault()}
                              onMouseEnter={() => setActiveResultIdx(idx)}
                              onClick={() => handleSelectCity(city)}
                              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition ${
                                isActive
                                  ? 'bg-emerald-500/15 text-white'
                                  : 'text-slate-200 hover:bg-slate-800/80'
                              }`}
                            >
                              <div className="min-w-0">
                                <p className="truncate text-xs font-semibold">
                                  {city.n}
                                </p>
                                <p className="truncate text-[10px] text-slate-400">
                                  {city.c} · {city.i}
                                </p>
                              </div>
                              {targetHex && (
                                <span
                                  className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${formatScoreBadgeClasses(
                                    targetHex.matchScore
                                  )}`}
                                >
                                  {pct}%
                                </span>
                              )}
                            </button>
                          );
                        })
                      ) : remoteSearching ? (
                        <p className="px-2.5 py-2 text-[11px] text-slate-400">
                          Searching Europe…
                        </p>
                      ) : (
                        <p className="px-2.5 py-2 text-[11px] text-slate-400">
                          No matching city found inside the 31 EU/EEA/Swiss countries.
                        </p>
                      )}
                    </div>
                  )}

                  {/* Focused Searched City Banner */}
                  {focusedHex && focusedCity && (
                    <div className="mt-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-white">
                            {focusedCity.name}
                          </p>
                          <p className="truncate text-[10px] text-emerald-200/80">
                            {focusedCity.country} ({focusedCity.iso3}) · H3{' '}
                            {focusedCity.hex}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${formatScoreBadgeClasses(
                              focusedHex.matchScore
                            )}`}
                          >
                            {Math.round(focusedHex.matchScore * 100)}% Match
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setFocusedCity(null);
                              setSelectedHexId(null);
                            }}
                            title="Dismiss focused city"
                            aria-label="Dismiss focused city"
                            className="rounded p-0.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] tabular-nums text-slate-300">
                        <span>
                          {formatTemp(
                            focusedHex.extremes.minTempC,
                            tempUnit,
                            0
                          )}
                          –
                          {formatTemp(
                            focusedHex.extremes.maxTempC,
                            tempUnit,
                            0
                          )}
                        </span>
                        <span>·</span>
                        <span>{Math.round(focusedHex.coastMi)} mi coast</span>
                        <span>·</span>
                        <span>{Math.round(focusedHex.airportMi)} mi air</span>
                        <span>·</span>
                        <span className="font-semibold text-emerald-300">
                          {bedroomLabel}{' '}
                          {housingMode === 'buy' ? 'Buy' : 'Rent'}{' '}
                          {formatHexHousingPrice(
                            getHexHousingEur(focusedHex, bedrooms, housingMode),
                            currency,
                            housingMode,
                            { compact: housingMode === 'buy' }
                          )}
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Eligible Country Filter Dropdown (31 EU/EEA/Swiss countries) */}
                <div>
                  <label
                    htmlFor="country-filter-select"
                    className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-slate-400"
                  >
                    Country Filter (EU / EEA / Switzerland)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <select
                      id="country-filter-select"
                      value={selectedCountryIso3}
                      onChange={(e) => handleCountryFilterChange(e.target.value)}
                      disabled={loading}
                      className="w-full rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1.5 text-xs font-medium text-slate-100 transition outline-none hover:border-slate-700 focus:border-emerald-500/60"
                    >
                      <option value="ALL">
                        All Eligible Countries ({countryOptions.length || 31})
                      </option>
                      {countryOptions.map((opt) => (
                        <option key={opt.iso3} value={opt.iso3}>
                          {opt.country} ({opt.count})
                        </option>
                      ))}
                    </select>
                    {selectedCountryIso3 !== 'ALL' && (
                      <button
                        type="button"
                        onClick={() => handleCountryFilterChange('ALL')}
                        title="Clear country filter"
                        aria-label="Clear country filter"
                        className="shrink-0 rounded-lg border border-slate-800 bg-slate-900/90 p-1.5 text-slate-300 transition hover:border-slate-700 hover:bg-slate-800 hover:text-white"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Section 2: Year-Round Mild Climate Controls (Collapsible) */}
          <section className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/65 p-3">
            <button
              type="button"
              onClick={() => toggleSection('climate')}
              aria-expanded={openSections.climate}
              aria-controls="section-climate"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <Thermometer className="h-4 w-4 shrink-0 text-teal-400" />
                <span className="truncate">Mild Climate Comfort Zone</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="rounded-md border border-teal-500/30 bg-teal-500/15 px-2 py-0.5 text-[11px] font-bold tabular-nums text-teal-200">
                  {formatTemp(comfortMinC, tempUnit, 0)} –{' '}
                  {formatTemp(comfortMaxC, tempUnit, 0)}
                </span>
                <ChevronDown
                  className={`h-4 w-4 text-slate-400 transition-transform ${
                    openSections.climate ? 'rotate-180' : ''
                  }`}
                />
              </span>
            </button>

            {openSections.climate && (
              <div id="section-climate" className="mt-3 border-t border-slate-800/70 pt-2.5">
                {/* Min Winter Comfort */}
                <div>
                  <div className="flex items-center justify-between text-[11px]">
                    <label
                      htmlFor="comfort-min-slider"
                      className="font-medium text-slate-300"
                    >
                      Min Winter Comfort
                    </label>
                    <span className="font-semibold tabular-nums text-sky-300">
                      {formatTemp(comfortMinC, tempUnit, 0)}
                    </span>
                  </div>
                  <input
                    id="comfort-min-slider"
                    type="range"
                    min={-5}
                    max={22}
                    step={1}
                    value={comfortMinC}
                    onChange={(e) => handleComfortMinChange(e.target.value)}
                    style={sliderBackground(comfortMinC, -5, 22, '#38bdf8')}
                    className="hex-slider mt-1.5"
                  />
                  <div className="mt-0.5 flex justify-between text-[10px] tabular-nums text-slate-500">
                    <span>{formatTemp(-5, tempUnit, 0)}</span>
                    <span>{formatTemp(8, tempUnit, 0)}</span>
                    <span>{formatTemp(22, tempUnit, 0)}</span>
                  </div>
                </div>

                {/* Max Summer Comfort */}
                <div className="mt-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <label
                      htmlFor="comfort-max-slider"
                      className="font-medium text-slate-300"
                    >
                      Max Summer Comfort
                    </label>
                    <span className="font-semibold tabular-nums text-emerald-300">
                      {formatTemp(comfortMaxC, tempUnit, 0)}
                    </span>
                  </div>
                  <input
                    id="comfort-max-slider"
                    type="range"
                    min={15}
                    max={36}
                    step={1}
                    value={comfortMaxC}
                    onChange={(e) => handleComfortMaxChange(e.target.value)}
                    style={sliderBackground(comfortMaxC, 15, 36, '#10b981')}
                    className="hex-slider mt-1.5"
                  />
                  <div className="mt-0.5 flex justify-between text-[10px] tabular-nums text-slate-500">
                    <span>{formatTemp(15, tempUnit, 0)}</span>
                    <span>{formatTemp(26, tempUnit, 0)}</span>
                    <span>{formatTemp(36, tempUnit, 0)}</span>
                  </div>
                </div>

                {/* Avoid Seasonal Extremes / Mildness */}
                <div className="mt-3 border-t border-slate-800/80 pt-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <label
                      htmlFor="stability-weight-slider"
                      className="flex items-center gap-1.5 font-medium text-slate-200"
                    >
                      <ShieldCheck className="h-3.5 w-3.5 text-teal-400" />
                      <span>Avoid Seasonal Extremes</span>
                    </label>
                    <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-teal-200">
                      {stabilityWeight}%
                    </span>
                  </div>
                  <input
                    id="stability-weight-slider"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={stabilityWeight}
                    onChange={(e) => setStabilityWeight(Number(e.target.value))}
                    style={sliderBackground(stabilityWeight, 0, 100, '#2dd4bf')}
                    className="hex-slider mt-1.5"
                  />
                  <p className="mt-1 text-[10px] leading-snug text-slate-400">
                    Penalizes freezing winters &amp; scorching summers across all
                    12 months, and rewards mild low-swing climates (≤
                    {formatTempDelta(11, tempUnit, 0)} swing vs ≥
                    {formatTempDelta(24, tempUnit, 0)}).
                  </p>
                </div>
              </div>
            )}
          </section>

          {/* Section 3: 1-Bedroom / 2-Bedroom Housing Cost (Collapsible + On/Off Switch) */}
          <section className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/65 p-3">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleSection('housing')}
                aria-expanded={openSections.housing}
                aria-controls="section-housing"
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
              >
                <Home
                  className={`h-4 w-4 shrink-0 ${
                    housingEnabled ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                />
                <span className="truncate text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {bedroomTitle} Housing Cost
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  id="housing-enabled-toggle"
                  type="button"
                  role="switch"
                  aria-checked={housingEnabled}
                  aria-label="Toggle Housing Cost filter"
                  onClick={() => setHousingEnabled((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-bold tracking-wide transition ${
                    housingEnabled
                      ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-700 bg-slate-800/90 text-slate-400 hover:border-slate-600 hover:text-slate-200'
                  }`}
                >
                  <span
                    className={`inline-block h-2 w-2 rounded-full transition ${
                      housingEnabled ? 'bg-emerald-400' : 'bg-slate-500'
                    }`}
                  />
                  <span>{housingEnabled ? 'ON' : 'OFF'}</span>
                </button>

                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${
                    housingEnabled
                      ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-200'
                      : 'border-slate-700/80 bg-slate-800/70 text-slate-400'
                  }`}
                >
                  {housingEnabled ? (
                    <>
                      ≤{' '}
                      {formatCurrencyAmount(targetPrice, currency, {
                        compact: housingMode === 'buy',
                        suffix: housingMode === 'rent' ? '/mo' : '',
                      })}
                    </>
                  ) : (
                    'Off'
                  )}
                </span>

                <button
                  type="button"
                  onClick={() => toggleSection('housing')}
                  aria-label="Toggle Housing Cost section"
                  aria-expanded={openSections.housing}
                  aria-controls="section-housing"
                  className="rounded p-0.5 text-slate-400 transition hover:bg-slate-800/80 hover:text-slate-200"
                >
                  <ChevronDown
                    className={`h-4 w-4 transition-transform ${
                      openSections.housing ? 'rotate-180' : ''
                    }`}
                  />
                </button>
              </div>
            </div>

            {openSections.housing && (
              <div
                id="section-housing"
                aria-disabled={!housingEnabled}
                className={`mt-3 border-t border-slate-800/70 pt-2.5 transition-opacity ${
                  housingEnabled ? '' : 'pointer-events-none select-none opacity-40'
                }`}
              >
                {/* Segmented Bedroom, Mode & Currency Toggle Pills */}
                <div className="grid grid-cols-3 gap-1.5">
                  <div
                    role="group"
                    aria-label="Bedroom size"
                    className="grid grid-cols-2 gap-0.5 rounded-lg border border-slate-800 bg-slate-950/80 p-0.5 text-[10px] font-semibold"
                  >
                    <button
                      id="housing-bedrooms-1br"
                      type="button"
                      aria-pressed={bedrooms === '1br'}
                      onClick={() => handleBedroomsChange('1br')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        bedrooms === '1br'
                          ? 'bg-teal-500/20 text-teal-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      1 BR
                    </button>
                    <button
                      id="housing-bedrooms-2br"
                      type="button"
                      aria-pressed={bedrooms === '2br'}
                      onClick={() => handleBedroomsChange('2br')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        bedrooms === '2br'
                          ? 'bg-teal-500/20 text-teal-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      2 BR
                    </button>
                  </div>

                  <div
                    role="group"
                    aria-label="Housing mode"
                    className="grid grid-cols-2 gap-0.5 rounded-lg border border-slate-800 bg-slate-950/80 p-0.5 text-[10px] font-semibold"
                  >
                    <button
                      id="housing-mode-rent"
                      type="button"
                      aria-pressed={housingMode === 'rent'}
                      onClick={() => handleHousingModeChange('rent')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        housingMode === 'rent'
                          ? 'bg-emerald-500/20 text-emerald-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Rent
                    </button>
                    <button
                      id="housing-mode-buy"
                      type="button"
                      aria-pressed={housingMode === 'buy'}
                      onClick={() => handleHousingModeChange('buy')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        housingMode === 'buy'
                          ? 'bg-emerald-500/20 text-emerald-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Buy
                    </button>
                  </div>

                  <div
                    role="group"
                    aria-label="Currency"
                    className="grid grid-cols-2 gap-0.5 rounded-lg border border-slate-800 bg-slate-950/80 p-0.5 text-[10px] font-semibold"
                  >
                    <button
                      id="currency-eur"
                      type="button"
                      aria-pressed={currency === 'EUR'}
                      onClick={() => handleCurrencyChange('EUR')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        currency === 'EUR'
                          ? 'bg-sky-500/20 text-sky-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      € EUR
                    </button>
                    <button
                      id="currency-usd"
                      type="button"
                      aria-pressed={currency === 'USD'}
                      onClick={() => handleCurrencyChange('USD')}
                      className={`whitespace-nowrap rounded-md px-1 py-1 transition ${
                        currency === 'USD'
                          ? 'bg-sky-500/20 text-sky-200 shadow-sm'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      $ USD
                    </button>
                  </div>
                </div>

                {/* Dynamic Preferred Average Price Slider */}
                <div className="mt-3">
                  <div className="flex items-center justify-between text-[11px]">
                    <label
                      htmlFor="housing-budget-slider"
                      className="font-medium text-slate-300"
                    >
                      {housingMode === 'buy'
                        ? `Preferred Avg ${bedroomLabel} Price`
                        : `Preferred Avg ${bedroomLabel} Rent`}
                    </label>
                    <span
                      id="housing-budget-value"
                      className="font-semibold tabular-nums text-emerald-300"
                    >
                      {formatCurrencyAmount(targetPrice, currency, {
                        suffix: housingMode === 'rent' ? ' / mo' : '',
                      })}
                    </span>
                  </div>
                  <input
                    id="housing-budget-slider"
                    type="range"
                    min={activeTargetConfig.min}
                    max={activeTargetConfig.max}
                    step={activeTargetConfig.domStep}
                    value={targetPrice}
                    onChange={(e) => setTargetPrice(Number(e.target.value))}
                    style={sliderBackground(
                      targetPrice,
                      activeTargetConfig.min,
                      activeTargetConfig.max,
                      '#10b981'
                    )}
                    className="hex-slider mt-1.5"
                  />
                  <div className="mt-0.5 flex justify-between text-[10px] tabular-nums text-slate-500">
                    <span>
                      {formatCurrencyAmount(activeTargetConfig.min, currency, {
                        compact: housingMode === 'buy',
                      })}
                    </span>
                    <span>
                      {formatCurrencyAmount(midTargetTick, currency, {
                        compact: housingMode === 'buy',
                      })}
                    </span>
                    <span>
                      {formatCurrencyAmount(activeTargetConfig.max, currency, {
                        compact: housingMode === 'buy',
                      })}
                    </span>
                  </div>
                  <p className="mt-1 text-[10px] leading-snug text-slate-400">
                    Highlights areas at or below this typical {bedroomLabel}{' '}
                    average
                  </p>
                </div>

                {/* Housing Cost Weight Slider */}
                <div className="mt-3 border-t border-slate-800/80 pt-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <label
                      htmlFor="housing-weight-slider"
                      className="flex items-center gap-1.5 font-medium text-slate-200"
                    >
                      <Wallet className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Housing Cost Weight</span>
                    </label>
                    <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-emerald-200">
                      {housingWeight}%
                    </span>
                  </div>
                  <input
                    id="housing-weight-slider"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={housingWeight}
                    onChange={(e) => setHousingWeight(Number(e.target.value))}
                    style={sliderBackground(housingWeight, 0, 100, '#10b981')}
                    className="hex-slider mt-1.5"
                  />
                  <p className="mt-1 text-[10px] leading-snug text-slate-400">
                    Cheaper areas stay brightly matched while costlier regions
                    fade out smoothly.
                  </p>
                </div>
              </div>
            )}
          </section>

          {/* Section 4: Preference Weights (9 Variables, Collapsible) */}
          <section className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/65 p-3">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => toggleSection('weights')}
                aria-expanded={openSections.weights}
                aria-controls="section-weights"
                className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
              >
                <span className="flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                  <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span className="truncate">Preference Weights</span>
                </span>
                <span className="rounded-md border border-slate-700/80 bg-slate-800/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-slate-200">
                  {activeWeightsCount}/9
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={resetPreferences}
                  title="Reset climate and preference weights"
                  className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-slate-400 transition hover:bg-slate-800/80 hover:text-slate-200"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Reset</span>
                </button>
                <button
                  type="button"
                  onClick={() => toggleSection('weights')}
                  aria-label="Toggle Preference Weights section"
                  aria-expanded={openSections.weights}
                  aria-controls="section-weights"
                  className="rounded p-0.5 text-slate-400 transition hover:bg-slate-800/80 hover:text-slate-200"
                >
                  <ChevronDown
                    className={`h-4 w-4 transition-transform ${
                      openSections.weights ? 'rotate-180' : ''
                    }`}
                  />
                </button>
              </div>
            </div>

            {openSections.weights && (
              <div id="section-weights" className="mt-3 border-t border-slate-800/70 pt-2.5">
                <div className="space-y-2">
                  {WEIGHT_CONTROLS.map(
                    ({
                      key,
                      label,
                      sublabel,
                      icon: Icon,
                      accent,
                      iconClass,
                    }) => (
                      <div
                        key={key}
                        className="rounded-xl border border-slate-800/70 bg-slate-950/55 px-3 py-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor={`weight-${key}`}
                            className="flex items-center gap-2 text-xs font-medium text-slate-200"
                          >
                            <Icon
                              className={`h-3.5 w-3.5 shrink-0 ${iconClass}`}
                            />
                            <span>{label}</span>
                          </label>
                          <span className="min-w-[2.6rem] rounded bg-slate-800/90 px-1.5 py-0.5 text-center text-[11px] font-semibold tabular-nums text-slate-200">
                            {weights[key]}%
                          </span>
                        </div>
                        <input
                          id={`weight-${key}`}
                          type="range"
                          min={0}
                          max={100}
                          step={1}
                          value={weights[key]}
                          onChange={(e) => updateWeight(key, e.target.value)}
                          style={sliderBackground(weights[key], 0, 100, accent)}
                          className="hex-slider mt-1.5"
                        />
                        <p className="mt-0.5 text-[10px] text-slate-500">
                          {sublabel}
                        </p>
                      </div>
                    )
                  )}
                </div>

                {totalWeight === 0 && (
                  <p className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                    All filters zeroed — raise any slider above to isolate that factor.
                  </p>
                )}
              </div>
            )}
          </section>

          {/* Section 4: Top 5 Matching Regions (Collapsible) */}
          <section className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/65 p-3">
            <button
              type="button"
              onClick={() => toggleSection('topRegions')}
              aria-expanded={openSections.topRegions}
              aria-controls="section-top-regions"
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <span className="flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
                <MapPin className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span className="truncate">
                  {selectedCountryOption
                    ? `Top Regions · ${selectedCountryOption.country}`
                    : 'Top 5 Matching Regions'}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <span className="rounded-md border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-bold tabular-nums text-emerald-200">
                  {topMatchSummary}
                </span>
                <ChevronDown
                  className={`h-4 w-4 text-slate-400 transition-transform ${
                    openSections.topRegions ? 'rotate-180' : ''
                  }`}
                />
              </span>
            </button>

            {openSections.topRegions && (
              <div id="section-top-regions" className="mt-3 border-t border-slate-800/70 pt-2.5">
                {loadError ? (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                    {loadError}
                  </div>
                ) : loading ? (
                  <div className="space-y-2">
                    {[1, 2, 3, 4, 5].map((i) => (
                      <div
                        key={i}
                        className="h-16 animate-pulse rounded-xl border border-slate-800/60 bg-slate-900/50"
                      />
                    ))}
                  </div>
                ) : (
                  <ul className="space-y-2 pb-1">
                    {topFiveRegions.map((hex, index) => {
                      const pct = Math.round(hex.matchScore * 100);
                      const isSelected = hex.hex === selectedHexId;
                      return (
                        <li key={hex.hex}>
                          <button
                            type="button"
                            onClick={() => handleSelectTopRegion(hex)}
                            className={`w-full rounded-xl border p-2.5 text-left transition ${
                              isSelected
                                ? 'border-emerald-400/70 bg-emerald-500/10 shadow-lg shadow-emerald-950/30'
                                : 'border-slate-800/80 bg-slate-950/55 hover:border-slate-700 hover:bg-slate-800/70'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-slate-800 text-[11px] font-bold text-slate-300">
                                  #{index + 1}
                                </span>
                                <span className="truncate text-xs font-semibold text-slate-100">
                                  {hex.region_label}
                                </span>
                              </div>
                              <span
                                className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${formatScoreBadgeClasses(
                                  hex.matchScore
                                )}`}
                              >
                                {pct}%
                              </span>
                            </div>

                            <div className="mt-1 flex items-center gap-1.5 pl-7">
                              <span className="rounded border border-slate-700/80 bg-slate-800/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-200">
                                {hex.country}
                              </span>
                              <span className="font-mono text-[10px] text-slate-500">
                                {hex.iso3}
                              </span>
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-7 text-[11px] tabular-nums text-slate-400">
                              <span>
                                {formatTemp(
                                  hex.extremes.minTempC,
                                  tempUnit,
                                  0
                                )}
                                –
                                {formatTemp(
                                  hex.extremes.maxTempC,
                                  tempUnit,
                                  0
                                )}
                              </span>
                              <span>·</span>
                              <span>{Math.round(hex.airportMi)} mi air</span>
                              <span>·</span>
                              <span>{Math.round(hex.coastMi)} mi coast</span>
                              <span>·</span>
                              <span>{Math.round(hex.hsrMi)} mi rail</span>
                              <span>·</span>
                              <span className="font-medium text-emerald-300">
                                Avg {bedroomLabel}{' '}
                                {formatHexHousingPrice(
                                  getHexHousingEur(hex, bedrooms, housingMode),
                                  currency,
                                  housingMode,
                                  { compact: housingMode === 'buy' }
                                )}
                              </span>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </section>
          </div>
        </aside>
      )}

      {/* Selected Region Card (Tap on mobile or Click on desktop) */}
      {selectedHex &&
        (!isMobile || !mobileSheetOpen) &&
        (isMobile || !overlaysMenuOpen) && (
          <div
            id="selected-hex-card"
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            className={
              isMobile
                ? 'pointer-events-auto fixed inset-x-3 bottom-[calc(86px+env(safe-area-inset-bottom))] z-20 rounded-2xl border border-emerald-500/45 bg-slate-950/95 p-3 text-xs shadow-2xl backdrop-blur-xl'
                : 'pointer-events-auto absolute top-16 right-4 z-20 w-[348px] rounded-2xl border border-emerald-500/45 bg-slate-950/94 p-3.5 text-xs shadow-2xl backdrop-blur-xl'
            }
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <MapPin className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <p className="truncate text-sm font-semibold text-white">
                    {selectedHex.country}
                  </p>
                  <span
                    className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${formatScoreBadgeClasses(
                      selectedHex.matchScore
                    )}`}
                  >
                    {Math.round(selectedHex.matchScore * 100)}%
                  </span>
                </div>
                <p className="mt-0.5 truncate pl-5 text-[11px] font-medium text-slate-300">
                  {selectedHex.region_label}
                </p>
              </div>
              <button
                id="close-selected-hex"
                type="button"
                onClick={() => {
                  setSelectedHexId(null);
                  setFocusedCity(null);
                }}
                aria-label="Close selected region"
                className="shrink-0 rounded-lg border border-slate-800 bg-slate-900/80 p-1 text-slate-400 transition hover:border-slate-700 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-2 rounded-xl border border-slate-800/80 bg-slate-900/65 p-2.5 text-[11px]">
              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Coldest Month
                </dt>
                <dd className="mt-0.5 truncate font-semibold tabular-nums text-sky-300">
                  {MONTH_LABELS[selectedHex.extremes.minMonthIdx]}:{' '}
                  {formatTemp(selectedHex.extremes.minTempC, tempUnit)}
                  {selectedHex.extremes.coldestLowC !== null && (
                    <span className="font-normal text-sky-200/80">
                      {' '}
                      (low ~
                      {formatTemp(selectedHex.extremes.coldestLowC, tempUnit)})
                    </span>
                  )}
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Warmest Month
                </dt>
                <dd className="mt-0.5 truncate font-semibold tabular-nums text-amber-300">
                  {MONTH_LABELS[selectedHex.extremes.maxMonthIdx]}:{' '}
                  {formatTemp(selectedHex.extremes.maxTempC, tempUnit)}
                  {selectedHex.extremes.warmestHighC !== null && (
                    <span className="font-normal text-amber-200/80">
                      {' '}
                      (high ~
                      {formatTemp(selectedHex.extremes.warmestHighC, tempUnit)})
                    </span>
                  )}
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Avg {bedroomLabel} {housingMode === 'buy' ? 'Buy' : 'Rent'}
                </dt>
                <dd className="mt-0.5 truncate font-semibold tabular-nums text-emerald-300">
                  {formatHexHousingPrice(
                    getHexHousingEur(selectedHex, bedrooms, housingMode),
                    currency,
                    housingMode
                  )}
                  <span className="ml-1.5 font-normal text-slate-400">
                    ·{' '}
                    {housingMode === 'buy' ? 'Rent ' : 'Buy '}
                    {formatHexHousingPrice(
                      getHexHousingEur(
                        selectedHex,
                        bedrooms,
                        housingMode === 'buy' ? 'rent' : 'buy'
                      ),
                      currency,
                      housingMode === 'buy' ? 'rent' : 'buy',
                      { compact: housingMode === 'rent' }
                    )}
                  </span>
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  {mapMode === 'temp'
                    ? `${MONTH_LABELS[actualTempMonth]} Temp`
                    : 'Annual Mean'}
                </dt>
                <dd className="mt-0.5 truncate font-medium tabular-nums text-slate-100">
                  {mapMode === 'temp' && selectedMonthTempC !== null ? (
                    <>
                      {formatTemp(selectedMonthTempC, tempUnit)}
                      {selectedMonthLowC !== null &&
                        selectedMonthHighC !== null && (
                          <span className="text-slate-400">
                            {' '}
                            ({formatTemp(selectedMonthLowC, tempUnit, 0)}/
                            {formatTemp(selectedMonthHighC, tempUnit, 0)})
                          </span>
                        )}
                    </>
                  ) : (
                    <>
                      {formatTemp(selectedHex.avg_temp_c, tempUnit)}{' '}
                      <span className="text-slate-400">
                        · {selectedHex.sunshine_hours.toLocaleString()}h
                      </span>
                    </>
                  )}
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Nearest Airport
                </dt>
                <dd className="mt-0.5 flex items-center gap-1 font-medium tabular-nums text-slate-200">
                  <span className="truncate">
                    {selectedHex.nearest_airport_iata ||
                      selectedHex.nearest_airport}
                  </span>
                  <span className="shrink-0 text-slate-400">
                    · {selectedHex.airportMi.toFixed(0)} mi
                  </span>
                </dd>
              </div>

              <div className="min-w-0">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Nearest HSR
                </dt>
                <dd className="mt-0.5 flex items-center gap-1 font-medium tabular-nums text-slate-200">
                  <span className="truncate">{selectedHex.nearest_hsr}</span>
                  <span className="shrink-0 text-slate-400">
                    · {selectedHex.hsrMi.toFixed(0)} mi
                  </span>
                </dd>
              </div>
            </dl>
          </div>
        )}

      {/* Interactive Map Legend with [ Match Score ] | [ Actual Temp ] Toggle (Desktop) */}
      {!isMobile && (
        <div className="pointer-events-auto absolute right-4 bottom-4 z-10 flex flex-col items-end gap-1.5">
          <div className="w-[268px] rounded-xl border border-slate-800/80 bg-slate-950/90 p-2.5 shadow-xl backdrop-blur-xl">
            {legendCardContent}
          </div>

          <div className="max-w-[calc(100vw-424px)] rounded-lg border border-slate-800/60 bg-slate-950/75 px-2.5 py-1 text-right text-[10px] text-slate-400 backdrop-blur-md">
            ©{' '}
            <a
              href="https://openfreemap.org/"
              target="_blank"
              rel="noreferrer"
              className="underline decoration-slate-600 hover:text-slate-200"
            >
              OpenFreeMap
            </a>{' '}
            · OpenStreetMap · Open-Meteo · WorldClim · Natural Earth ·
            OurAirports · GeoNames
          </div>
        </div>
      )}

      {/* Hover Tooltip (Desktop Only) */}
      {!isMobile && hoverInfo?.object && (
        <div
          style={tooltipStyle}
          className="pointer-events-none absolute z-30 w-[364px] rounded-xl border border-slate-700/80 bg-slate-950/94 p-3.5 text-xs shadow-2xl backdrop-blur-xl"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <p className="truncate text-sm font-semibold text-white">
                  {hoverInfo.object.country} • Match:{' '}
                  {Math.round(hoverInfo.object.matchScore * 100)}%
                </p>
              </div>
              <p className="mt-0.5 truncate pl-5 text-xs font-medium text-slate-300">
                {hoverInfo.object.region_label}
              </p>
              <p className="mt-0.5 pl-5 font-mono text-[10px] text-slate-500">
                H3 {hoverInfo.object.hex}
              </p>
            </div>
            <span
              className={`shrink-0 rounded-md border px-2 py-0.5 text-xs font-bold tabular-nums ${formatScoreBadgeClasses(
                hoverInfo.object.matchScore
              )}`}
            >
              {hoverInfo.object.iso3}
            </span>
          </div>

          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${Math.round(hoverInfo.object.matchScore * 100)}%`,
                backgroundColor: `rgb(${matchScoreToRgba(
                  hoverInfo.object.matchScore
                )
                  .slice(0, 3)
                  .join(',')})`,
              }}
            />
          </div>

          {/* Per-Factor Match Breakdown & Optional Inspected Month Temperature */}
          <div className="mt-2 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1">
                <span className="inline-flex items-center gap-1 rounded-md border border-teal-500/30 bg-teal-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-teal-200">
                  <span>Climate:</span>
                  <span className="tabular-nums">
                    {Math.round(hoverInfo.object.climateScore * 100)}%
                  </span>
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${
                    housingEnabled
                      ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-200'
                      : 'border-slate-700/80 bg-slate-800/70 text-slate-400'
                  }`}
                >
                  <span>Housing:</span>
                  <span className="tabular-nums">
                    {housingEnabled
                      ? `${Math.round((hoverInfo.object.housingScore ?? 0) * 100)}%`
                      : 'Off'}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200">
                  <span>Airport:</span>
                  <span className="tabular-nums">
                    {Math.round((hoverInfo.object.score_airport ?? 0) * 100)}%
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-fuchsia-500/30 bg-fuchsia-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-fuchsia-200">
                  <span>HSR:</span>
                  <span className="tabular-nums">
                    {Math.round((hoverInfo.object.score_hsr ?? 0) * 100)}%
                  </span>
                </span>
              </div>

              <span className="text-[11px] tabular-nums text-slate-400">
                Mean:{' '}
                <span className="font-semibold text-slate-200">
                  {formatTemp(hoverInfo.object.avg_temp_c, tempUnit)}
                </span>
              </span>
            </div>

            {mapMode === 'temp' && inspectedMonthTempC !== null && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/15 px-2 py-1 text-[11px] font-semibold tabular-nums text-amber-200">
                <span>
                  {MONTH_LABELS[actualTempMonth]}:{' '}
                  {formatTemp(inspectedMonthTempC, tempUnit)} avg
                </span>
                {inspectedMonthLowC !== null &&
                  inspectedMonthHighC !== null && (
                    <span className="font-medium text-amber-100/90">
                      (Low {formatTemp(inspectedMonthLowC, tempUnit)} / High{' '}
                      {formatTemp(inspectedMonthHighC, tempUnit)})
                    </span>
                  )}
              </div>
            )}
          </div>

          {/* Avg 1-Bedroom / 2-Bedroom Housing Cost Summary (Dual Currency) */}
          {(() => {
            const rentDual = formatHexHousingDualPrice(
              getHexHousingEur(hoverInfo.object, bedrooms, 'rent'),
              currency,
              'rent'
            );
            const buyDual = formatHexHousingDualPrice(
              getHexHousingEur(hoverInfo.object, bedrooms, 'buy'),
              currency,
              'buy'
            );
            const housingPct = Math.round(
              (hoverInfo.object.housingScore ?? 0) * 100
            );
            return (
              <dl className="mt-2.5 space-y-1.5 rounded-lg border border-slate-800/80 bg-slate-900/60 p-2.5 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <dt
                    className={`shrink-0 ${
                      housingMode === 'rent'
                        ? 'font-semibold text-emerald-300'
                        : 'text-slate-400'
                    }`}
                  >
                    Avg {bedroomLabel} Rent
                  </dt>
                  <dd className="text-right tabular-nums">
                    <span
                      className={
                        housingMode === 'rent'
                          ? 'font-bold text-emerald-200'
                          : 'font-semibold text-slate-100'
                      }
                    >
                      {rentDual.primary}
                    </span>{' '}
                    <span className="text-slate-400">{rentDual.secondary}</span>
                    {housingMode === 'rent' && (
                      <span
                        className={`ml-1 font-semibold ${
                          housingEnabled ? 'text-emerald-300' : 'text-slate-400'
                        }`}
                      >
                        • {housingEnabled ? `Match: ${housingPct}%` : 'Off'}
                      </span>
                    )}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-slate-800/70 pt-1">
                  <dt
                    className={`shrink-0 ${
                      housingMode === 'buy'
                        ? 'font-semibold text-emerald-300'
                        : 'text-slate-400'
                    }`}
                  >
                    Avg {bedroomLabel} Buy
                  </dt>
                  <dd className="text-right tabular-nums">
                    <span
                      className={
                        housingMode === 'buy'
                          ? 'font-bold text-emerald-200'
                          : 'font-semibold text-slate-100'
                      }
                    >
                      {buyDual.primary}
                    </span>{' '}
                    <span className="text-slate-400">{buyDual.secondary}</span>
                    {housingMode === 'buy' && (
                      <span
                        className={`ml-1 font-semibold ${
                          housingEnabled ? 'text-emerald-300' : 'text-slate-400'
                        }`}
                      >
                        • {housingEnabled ? `Match: ${housingPct}%` : 'Off'}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
            );
          })()}

          {/* Seasonal Climate Facts */}
          <dl className="mt-2.5 space-y-1 rounded-lg border border-slate-800/80 bg-slate-900/60 p-2.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <dt className="shrink-0 text-slate-400">Coldest Month</dt>
              <dd className="text-right font-semibold tabular-nums text-sky-300">
                {MONTH_LABELS[hoverInfo.object.extremes.minMonthIdx]}:{' '}
                {formatTemp(hoverInfo.object.extremes.minTempC, tempUnit)} avg
                {hoverInfo.object.extremes.coldestLowC !== null && (
                  <span className="font-normal text-sky-200/80">
                    {' '}
                    (lows ~
                    {formatTemp(
                      hoverInfo.object.extremes.coldestLowC,
                      tempUnit
                    )}
                    )
                  </span>
                )}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="shrink-0 text-slate-400">Warmest Month</dt>
              <dd className="text-right font-semibold tabular-nums text-amber-300">
                {MONTH_LABELS[hoverInfo.object.extremes.maxMonthIdx]}:{' '}
                {formatTemp(hoverInfo.object.extremes.maxTempC, tempUnit)} avg
                {hoverInfo.object.extremes.warmestHighC !== null && (
                  <span className="font-normal text-amber-200/80">
                    {' '}
                    (highs ~
                    {formatTemp(
                      hoverInfo.object.extremes.warmestHighC,
                      tempUnit
                    )}
                    )
                  </span>
                )}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-slate-800/70 pt-1">
              <dt className="shrink-0 text-slate-400">Annual Mean</dt>
              <dd className="text-right font-medium tabular-nums text-slate-100">
                Mean: {formatTemp(hoverInfo.object.avg_temp_c, tempUnit)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="shrink-0 text-slate-400">Seasonal Swing</dt>
              <dd className="text-right font-medium tabular-nums text-slate-100">
                {formatTempDelta(hoverInfo.object.extremes.swingC, tempUnit)}{' '}
                swing —{' '}
                <span
                  className={
                    hoverInfo.object.extremes.swingC < 14
                      ? 'text-emerald-300'
                      : hoverInfo.object.extremes.swingC <= 20
                        ? 'text-teal-300'
                        : 'text-slate-300'
                  }
                >
                  {hoverInfo.object.extremes.swingLabel}
                </span>
              </dd>
            </div>
          </dl>

          {/* Airport & HSR */}
          <dl className="mt-2.5 space-y-1.5 border-t border-slate-800/80 pt-2 text-[11px]">
            <div className="flex items-start justify-between gap-3">
              <dt className="shrink-0 text-slate-400">Nearest Major Airport</dt>
              <dd className="text-right font-medium text-slate-100">
                <span>{hoverInfo.object.nearest_airport}</span>
                {hoverInfo.object.nearest_airport_iata && (
                  <span className="ml-1 text-sky-400">
                    ({hoverInfo.object.nearest_airport_iata})
                  </span>
                )}
                <div className="tabular-nums text-slate-400">
                  {hoverInfo.object.airport_km.toFixed(1)} km (
                  {hoverInfo.object.airportMi.toFixed(1)} mi)
                </div>
              </dd>
            </div>

            <div className="flex items-start justify-between gap-3">
              <dt className="shrink-0 text-slate-400">Nearest HSR</dt>
              <dd className="text-right font-medium text-slate-100">
                <span>{hoverInfo.object.nearest_hsr}</span>
                <div className="tabular-nums text-slate-400">
                  {hoverInfo.object.hsr_km.toFixed(1)} km (
                  {hoverInfo.object.hsrMi.toFixed(1)} mi)
                </div>
              </dd>
            </div>
          </dl>

          {/* 2x3 Livability Metrics Grid */}
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 border-t border-slate-800/80 pt-2 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">Coast</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {hoverInfo.object.coastMi.toFixed(1)} mi
              </dd>
            </div>

            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">Sunshine</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {hoverInfo.object.sunshine_hours.toLocaleString()} hrs/yr
              </dd>
            </div>

            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">Internet</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {hoverInfo.object.internet_mbps} Mbps
              </dd>
            </div>

            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">Cost Index</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {hoverInfo.object.cost_index.toFixed(1)} / 100
              </dd>
            </div>

            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">Tax Friendly</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {Math.round(hoverInfo.object.tax_index)} / 100
              </dd>
            </div>

            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-400">English</dt>
              <dd className="font-semibold tabular-nums text-slate-100">
                {hoverInfo.object.english_index} / 100
              </dd>
            </div>
          </dl>

          {/* 12-Month Temperature Sparkline */}
          {hoverInfo.object.monthly_temps?.length === 12 && (
            <div className="mt-2.5 border-t border-slate-800/80 pt-2">
              <div className="mb-1 flex items-center justify-between text-[10px] text-slate-400">
                <span>12-Month Climate Profile</span>
                <span className="tabular-nums text-slate-300">
                  {formatTemp(hoverInfo.object.extremes.minTempC, tempUnit, 0)}{' '}
                  –{' '}
                  {formatTemp(hoverInfo.object.extremes.maxTempC, tempUnit, 0)}
                </span>
              </div>
              <div className="flex h-8 items-end gap-1">
                {hoverInfo.object.monthly_temps.map((tC, idx) => {
                  const heightPct = Math.max(
                    12,
                    Math.min(100, ((tC + 8) / 40) * 100)
                  );
                  const isInspectedMonth =
                    mapMode === 'temp' && actualTempMonth === idx;
                  const inComfort = tC >= comfortMinC && tC <= comfortMaxC;
                  const barClass = isInspectedMonth
                    ? 'bg-amber-400 ring-1 ring-white/80'
                    : inComfort
                      ? 'bg-emerald-400/85'
                      : tC < comfortMinC
                        ? 'bg-sky-400/70'
                        : 'bg-rose-400/80';

                  return (
                    <div
                      key={MONTH_LABELS[idx]}
                      className="flex flex-1 flex-col items-center justify-end gap-0.5"
                    >
                      <div className="flex h-5 w-full items-end">
                        <div
                          style={{ height: `${heightPct}%` }}
                          className={`w-full rounded-t-[2px] ${barClass}`}
                        />
                      </div>
                      <span
                        className={`text-[8px] leading-none ${
                          isInspectedMonth
                            ? 'font-bold text-amber-300'
                            : 'text-slate-500'
                        }`}
                      >
                        {MONTH_LABELS[idx][0]}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Overlay Hover Tooltip (Desktop Only) */}
      {!isMobile && overlayHoverInfo?.object && (
        <div
          style={overlayTooltipStyle}
          className="pointer-events-none absolute z-30 max-w-[260px] rounded-xl border border-slate-700/80 bg-slate-950/94 px-3 py-2 text-xs shadow-2xl backdrop-blur-xl"
        >
          {overlayHoverInfo.layerId === 'overlay-airports' && (
            <>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-sky-400">
                Major Airport
              </p>
              <p className="mt-0.5 font-semibold text-white">
                {overlayHoverInfo.object.name}
                {overlayHoverInfo.object.iata
                  ? ` (${overlayHoverInfo.object.iata})`
                  : ''}
              </p>
              {overlayHoverInfo.object.city && (
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {overlayHoverInfo.object.city}
                </p>
              )}
            </>
          )}

          {overlayHoverInfo.layerId === 'overlay-ikea' && (
            <>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-yellow-400">
                IKEA Store
              </p>
              <p className="mt-0.5 font-semibold text-white">
                {overlayHoverInfo.object.name}
              </p>
              {overlayHoverInfo.object.city && (
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {overlayHoverInfo.object.city}
                </p>
              )}
            </>
          )}

          {overlayHoverInfo.layerId === 'overlay-hsr' && (
            <>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-fuchsia-400">
                High-Speed Rail
              </p>
              <p className="mt-0.5 font-semibold text-white">
                {overlayHoverInfo.object.properties?.name ||
                  'High-Speed / Fast Mainline'}
              </p>
              {(overlayHoverInfo.object.properties?.maxspeed ||
                overlayHoverInfo.object.properties?.operator) && (
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {[
                    overlayHoverInfo.object.properties?.maxspeed
                      ? /mph|km\/h/i.test(
                          overlayHoverInfo.object.properties.maxspeed
                        )
                        ? overlayHoverInfo.object.properties.maxspeed
                        : `${overlayHoverInfo.object.properties.maxspeed} km/h`
                      : null,
                    overlayHoverInfo.object.properties?.operator || null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
            </>
          )}

          {overlayHoverInfo.layerId === 'overlay-ferries' && (
            <>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-cyan-400">
                Ferry Route
              </p>
              <p className="mt-0.5 font-semibold text-white">
                {overlayHoverInfo.object.properties?.name || 'Ferry Route'}
              </p>
              {overlayHoverInfo.object.properties?.operator && (
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {overlayHoverInfo.object.properties.operator}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
