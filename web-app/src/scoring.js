/**
 * Mild Climate year-round scoring, dual color scales (Match Score vs. Actual Temp),
 * unit conversions (miles + °F/°C), city-label collision filtering, and Top-5 selection.
 */

import { WebMercatorViewport } from '@deck.gl/core';

export const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

export const MONTH_FULL_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export const KM_TO_MILES = 0.621371;

export function kmToMiles(km) {
  return km * KM_TO_MILES;
}

export function celsiusToFahrenheit(c) {
  return (c * 9) / 5 + 32;
}

export function formatTemp(tempC, tempUnit = 'F', decimals = 1) {
  const val = tempUnit === 'F' ? celsiusToFahrenheit(tempC) : tempC;
  return `${val.toFixed(decimals)}°${tempUnit}`;
}

export function formatTempDelta(deltaC, tempUnit = 'F', decimals = 1) {
  const val = tempUnit === 'F' ? (deltaC * 9) / 5 : deltaC;
  return `${val.toFixed(decimals)}°${tempUnit}`;
}

export const DEFAULT_COMFORT_MIN_C = 10; // 50°F
export const DEFAULT_COMFORT_MAX_C = 26; // 79°F
export const DEFAULT_STABILITY_WEIGHT = 60;
export const DEFAULT_ACTUAL_TEMP_MONTH = 6; // July

export const DEFAULT_WEIGHTS = {
  temp: 75,
  cost: 70,
  airport: 65,
  coast: 60,
  hsr: 50,
  internet: 50,
  sunshine: 55,
  tax: 45,
  english: 50,
};

export const ZERO_WEIGHTS = {
  temp: 0,
  cost: 0,
  airport: 0,
  coast: 0,
  hsr: 0,
  internet: 0,
  sunshine: 0,
  tax: 0,
  english: 0,
};

export const EUR_TO_USD = 1.09;
export const DEFAULT_BEDROOMS = '1br';
export const BEDROOM_PRICE_SCALE = 1.4;
export const DEFAULT_HOUSING_MODE = 'rent';
export const DEFAULT_CURRENCY = 'EUR';
export const DEFAULT_HOUSING_WEIGHT = 50;

export const HOUSING_TARGET_CONFIG = {
  '1br': {
    rent: {
      EUR: { min: 500, max: 3000, step: 50, domStep: 50, defaultPrice: 1100 },
      USD: { min: 550, max: 3300, step: 50, domStep: 50, defaultPrice: 1200 },
    },
    buy: {
      EUR: {
        min: 80000,
        max: 650000,
        step: 10000,
        domStep: 10000,
        defaultPrice: 220000,
      },
      USD: {
        min: 85000,
        max: 710000,
        step: 10000,
        domStep: 5000,
        defaultPrice: 240000,
      },
    },
  },
  '2br': {
    rent: {
      EUR: { min: 650, max: 4500, step: 50, domStep: 50, defaultPrice: 1550 },
      USD: { min: 700, max: 4900, step: 50, domStep: 50, defaultPrice: 1700 },
    },
    buy: {
      EUR: {
        min: 110000,
        max: 950000,
        step: 10000,
        domStep: 10000,
        defaultPrice: 310000,
      },
      USD: {
        min: 120000,
        max: 1040000,
        step: 10000,
        domStep: 10000,
        defaultPrice: 340000,
      },
    },
  },
};

export function getHexHousingEur(
  hex,
  bedrooms = DEFAULT_BEDROOMS,
  housingMode = DEFAULT_HOUSING_MODE
) {
  if (!hex) return null;
  if (bedrooms === '2br') {
    return housingMode === 'buy' ? hex.buy_2br_eur : hex.rent_2br_eur;
  }
  return housingMode === 'buy' ? hex.buy_1br_eur : hex.rent_1br_eur;
}

export function convertTargetCurrency(
  amount,
  fromCurrency,
  toCurrency,
  housingMode,
  bedrooms = DEFAULT_BEDROOMS
) {
  if (fromCurrency === toCurrency) return amount;
  const nextCfg = HOUSING_TARGET_CONFIG[bedrooms][housingMode][toCurrency];
  const raw =
    toCurrency === 'USD' ? amount * EUR_TO_USD : amount / EUR_TO_USD;
  const stepped = Math.round(raw / nextCfg.step) * nextCfg.step;
  return Math.min(nextCfg.max, Math.max(nextCfg.min, stepped));
}

export function convertTargetBedrooms(
  amount,
  fromBedrooms,
  toBedrooms,
  housingMode,
  currency
) {
  if (fromBedrooms === toBedrooms) return amount;
  const nextCfg = HOUSING_TARGET_CONFIG[toBedrooms][housingMode][currency];
  const raw =
    toBedrooms === '2br'
      ? amount * BEDROOM_PRICE_SCALE
      : amount / BEDROOM_PRICE_SCALE;
  const stepped = Math.round(raw / nextCfg.step) * nextCfg.step;
  return Math.min(nextCfg.max, Math.max(nextCfg.min, stepped));
}

export function formatCurrencyAmount(
  amount,
  currency,
  { compact = false, suffix = '' } = {}
) {
  const sym = currency === 'USD' ? '$' : '€';
  if (compact && amount >= 10000) {
    return `${sym}${Math.round(amount / 1000)}k${suffix}`;
  }
  return `${sym}${Math.round(amount).toLocaleString('en-US')}${suffix}`;
}

export function formatHexHousingPrice(
  eurValue,
  currency,
  housingMode,
  { compact = false } = {}
) {
  if (typeof eurValue !== 'number' || !Number.isFinite(eurValue)) {
    return '—';
  }
  const converted = currency === 'USD' ? eurValue * EUR_TO_USD : eurValue;
  const suffix = housingMode === 'rent' ? '/mo' : '';
  return formatCurrencyAmount(Math.round(converted), currency, {
    compact,
    suffix,
  });
}

export function formatHexHousingDualPrice(
  eurValue,
  activeCurrency,
  housingMode
) {
  if (typeof eurValue !== 'number' || !Number.isFinite(eurValue)) {
    return { primary: '—', secondary: '' };
  }
  const suffix = housingMode === 'rent' ? '/mo' : '';
  const eurText = formatCurrencyAmount(Math.round(eurValue), 'EUR', {
    suffix: activeCurrency === 'EUR' ? suffix : '',
  });
  const usdText = formatCurrencyAmount(
    Math.round(eurValue * EUR_TO_USD),
    'USD',
    {
      suffix: activeCurrency === 'USD' ? suffix : '',
    }
  );
  if (activeCurrency === 'USD') {
    return { primary: usdText, secondary: `(${eurText})` };
  }
  return { primary: eurText, secondary: `(${usdText})` };
}

/**
 * Gentle monotonic sigmoid affordability curve relative to targetPrice:
 * - ratio <= -0.30 (30% cheaper than target): ~0.87
 * - ratio === 0 (right at target average): ~0.64
 * - ratio === +0.25 (25% above target): ~0.37
 * - ratio >= +0.50 (50%+ above target): <= 0.16 (blends proportionally with other filters)
 */
export function computeHousingScore(
  hex,
  housingMode,
  currency,
  targetPrice,
  bedrooms = DEFAULT_BEDROOMS
) {
  const targetEur = currency === 'USD' ? targetPrice / EUR_TO_USD : targetPrice;
  const cost = getHexHousingEur(hex, bedrooms, housingMode);
  if (
    !Number.isFinite(cost) ||
    !Number.isFinite(targetEur) ||
    targetEur <= 0
  ) {
    return 0;
  }
  const ratio = (cost - targetEur) / targetEur;
  return 1 / (1 + Math.exp(4.5 * (ratio - 0.13)));
}

const EARTH_RADIUS_KM = 6371.0088;

/**
 * Score all 12 monthly temperatures against [comfortMinC, comfortMaxC] and
 * reward low annual temperature swing (temp_swing).
 */
export function computeMildClimateScore(
  hex,
  comfortMinC,
  comfortMaxC,
  stabilityWeight
) {
  const temps = hex.monthly_temps;
  if (!temps?.length) {
    return { climateScore: 0, comfortScore: 0, stabilityScore: 0 };
  }

  let sum = 0;
  let worst = 1;
  for (const t of temps) {
    const excess =
      t < comfortMinC ? comfortMinC - t : t > comfortMaxC ? t - comfortMaxC : 0;
    const monthScore = Math.max(0, 1 - excess / 12);
    sum += monthScore;
    if (monthScore < worst) {
      worst = monthScore;
    }
  }

  const avgMonthScore = sum / temps.length;
  const comfortScore = 0.75 * avgMonthScore + 0.25 * worst;
  const stabilityScore = Math.min(
    1,
    Math.max(0, (24 - hex.temp_swing) / (24 - 11))
  );
  const stabRatio = stabilityWeight / 100;
  const climateScore =
    (comfortScore + stabRatio * stabilityScore) / (1 + stabRatio);

  return { climateScore, comfortScore, stabilityScore };
}

/**
 * Compute overall weighted match score, climate sub-score, and housing sub-score in [0, 1].
 */
export function computeMatchScore(
  hex,
  weights,
  comfortMinC,
  comfortMaxC,
  stabilityWeight,
  housingOptions = {}
) {
  const { climateScore } = computeMildClimateScore(
    hex,
    comfortMinC,
    comfortMaxC,
    stabilityWeight
  );

  const bedrooms = housingOptions.bedrooms || DEFAULT_BEDROOMS;
  const housingMode = housingOptions.mode || DEFAULT_HOUSING_MODE;
  const currency = housingOptions.currency || DEFAULT_CURRENCY;
  const targetPrice =
    housingOptions.targetPrice ??
    HOUSING_TARGET_CONFIG[bedrooms][housingMode][currency].defaultPrice;
  const housingEnabled = housingOptions.enabled ?? true;
  const housingWeight = housingEnabled ? (housingOptions.weight ?? 0) : 0;
  const housingScore = computeHousingScore(
    hex,
    housingMode,
    currency,
    targetPrice,
    bedrooms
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
    housingWeight;

  if (totalWeight <= 0) {
    return { matchScore: 0, climateScore, housingScore };
  }

  const weightedSum =
    weights.temp * climateScore +
    weights.cost * hex.score_cost +
    weights.airport * hex.score_airport +
    weights.coast * hex.score_coast +
    weights.hsr * hex.score_hsr +
    weights.internet * hex.score_internet +
    weights.sunshine * hex.score_sunshine +
    weights.tax * hex.score_tax +
    weights.english * hex.score_english +
    housingWeight * housingScore;

  return {
    matchScore: Math.min(1, Math.max(0, weightedSum / totalWeight)),
    climateScore,
    housingScore,
  };
}

/**
 * Extract coldest month, warmest month, and seasonal swing classification.
 */
export function getSeasonalExtremes(hex) {
  const temps = hex.monthly_temps || [];
  let minMonthIdx = 0;
  let maxMonthIdx = 0;
  for (let i = 1; i < temps.length; i++) {
    if (temps[i] < temps[minMonthIdx]) minMonthIdx = i;
    if (temps[i] > temps[maxMonthIdx]) maxMonthIdx = i;
  }

  const minTempC = hex.temp_min_month ?? temps[minMonthIdx] ?? hex.avg_temp_c;
  const maxTempC = hex.temp_max_month ?? temps[maxMonthIdx] ?? hex.avg_temp_c;
  const coldestLowC =
    hex.coldest_month_low_c ?? hex.monthly_tmin_c?.[minMonthIdx] ?? null;
  const warmestHighC =
    hex.warmest_month_high_c ?? hex.monthly_tmax_c?.[maxMonthIdx] ?? null;
  const swingC = hex.temp_swing ?? Math.max(0, maxTempC - minTempC);

  let swingLabel = 'High seasonal contrast';
  if (swingC < 14) {
    swingLabel = 'Mild year-round';
  } else if (swingC <= 20) {
    swingLabel = 'Moderate seasonality';
  }

  return {
    minTempC,
    maxTempC,
    coldestLowC,
    warmestHighC,
    minMonthIdx,
    maxMonthIdx,
    swingC,
    swingLabel,
  };
}

function lerpColor(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
    Math.round(a[3] + (b[3] - a[3]) * t),
  ];
}

/**
 * Continuous neutral-to-highlight Match Score ramp (no hard buckets):
 * 0.0 -> faded translucent slate [71, 85, 105, 35]
 * 0.5 -> soft teal [45, 212, 191, 145]
 * 1.0 -> vivid emerald [16, 185, 129, 230]
 */
export function matchScoreToRgba(score) {
  const s = Math.min(1, Math.max(0, score));
  const slate = [71, 85, 105, 35];
  const teal = [45, 212, 191, 145];
  const emerald = [16, 185, 129, 230];

  if (s <= 0.5) {
    return lerpColor(slate, teal, s / 0.5);
  }
  return lerpColor(teal, emerald, (s - 0.5) / 0.5);
}

/**
 * True thermal scale for Actual Temp mode:
 * <= 5°C Cool Blue -> 18°C Mild Green -> 26°C Warm Amber -> >= 33°C Hot Red.
 */
export function tempToRgba(tempC) {
  const blue = [59, 130, 246, 200];
  const green = [34, 197, 94, 205];
  const amber = [245, 158, 11, 215];
  const red = [239, 68, 68, 225];

  if (tempC <= 5) return blue;
  if (tempC <= 18) return lerpColor(blue, green, (tempC - 5) / 13);
  if (tempC <= 26) return lerpColor(green, amber, (tempC - 18) / 8);
  if (tempC < 33) return lerpColor(amber, red, (tempC - 26) / 7);
  return red;
}

export function formatScoreBadgeClasses(score) {
  const pct = score * 100;
  if (pct >= 75) {
    return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  }
  if (pct >= 45) {
    return 'bg-teal-500/15 text-teal-300 border-teal-500/30';
  }
  return 'bg-slate-700/40 text-slate-300 border-slate-600/50';
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, a)));
}

/**
 * Return the Top 5 highest-scoring regions with >= minDistanceKm spatial
 * diversity and distinct region labels so adjacent cells around the same
 * metro area don't monopolize the list.
 */
export function getTopFiveRegions(scoredHexes, minDistanceKm = 75) {
  if (!scoredHexes.length) return [];

  const sorted = [...scoredHexes].sort((a, b) => {
    if (b.matchScore !== a.matchScore) {
      return b.matchScore - a.matchScore;
    }
    return b.climateScore - a.climateScore;
  });

  const picked = [];
  const pickedIds = new Set();
  const usedLabels = new Set();

  for (const candidate of sorted) {
    if (usedLabels.has(candidate.region_label)) continue;
    const tooClose = picked.some(
      (existing) =>
        haversineKm(candidate.lat, candidate.lng, existing.lat, existing.lng) <
        minDistanceKm
    );
    if (!tooClose) {
      picked.push(candidate);
      pickedIds.add(candidate.hex);
      usedLabels.add(candidate.region_label);
      if (picked.length === 5) break;
    }
  }

  if (picked.length < 5) {
    for (const candidate of sorted) {
      if (!pickedIds.has(candidate.hex)) {
        picked.push(candidate);
        pickedIds.add(candidate.hex);
        if (picked.length === 5) break;
      }
    }
  }

  return picked;
}

/**
 * Filter sorted city points greedily in screen space using WebMercatorViewport
 * so higher-population city labels render without overlapping text.
 */
export function getVisibleCityLabels(cities, viewState, viewportSize) {
  if (!cities?.length || !viewportSize?.width || !viewportSize?.height) {
    return [];
  }

  const vp = new WebMercatorViewport({
    longitude: viewState.longitude,
    latitude: viewState.latitude,
    zoom: viewState.zoom,
    pitch: viewState.pitch || 0,
    bearing: viewState.bearing || 0,
    width: viewportSize.width,
    height: viewportSize.height,
  });

  const ordered = [...cities].sort((a, b) => b.population - a.population);
  const visible = [];
  const acceptedBoxes = [];

  for (const city of ordered) {
    const projected = vp.project([city.lng, city.lat]);
    const x = projected[0];
    const y = projected[1];
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < -80 ||
      x > viewportSize.width + 80 ||
      y < -40 ||
      y > viewportSize.height + 40
    ) {
      continue;
    }

    const fontSize =
      city.population >= 1_500_000
        ? 13
        : city.population >= 500_000
          ? 12
          : 10.5;
    const halfW = (city.name.length * fontSize * 0.62 + 14) / 2;
    const box = {
      x0: x - halfW,
      x1: x + halfW,
      y0: y - 7 - fontSize - 6,
      y1: y + 5,
    };

    const overlaps = acceptedBoxes.some(
      (other) =>
        !(
          box.x1 < other.x0 ||
          box.x0 > other.x1 ||
          box.y1 < other.y0 ||
          box.y0 > other.y1
        )
    );
    if (!overlaps) {
      visible.push(city);
      acceptedBoxes.push(box);
    }
  }

  return visible;
}

/**
 * Normalize strings by stripping diacritics, lowercasing, and collapsing whitespace.
 */
export function normalizeSearchText(value) {
  if (!value) return '';
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Pre-normalize GeoNames city search records once after load for fast filtering.
 */
export function prepareCitySearchIndex(rawCities) {
  if (!Array.isArray(rawCities)) return [];
  return rawCities.map((city) => {
    const _normName = normalizeSearchText(city.n);
    const _normCountry = normalizeSearchText(city.c);
    const _normAliases = city.a
      ? city.a
          .split(',')
          .map((alias) => normalizeSearchText(alias))
          .filter(Boolean)
      : [];
    return {
      ...city,
      _normName,
      _normCountry,
      _normAliases,
      _normFull: `${_normName}, ${_normCountry}`,
    };
  });
}

function matchesWordBoundary(haystack, needle) {
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    if (idx === 0) return true;
    const prev = haystack[idx - 1];
    if (prev === ' ' || prev === '-' || prev === "'" || prev === ',') {
      return true;
    }
    idx = haystack.indexOf(needle, idx + 1);
  }
  return false;
}

/**
 * Search prepared cities with tiered exact -> prefix -> word/substring ranking,
 * tie-breaking by city population descending.
 */
export function searchCities(cityIndex, query, limit = 7) {
  const q = normalizeSearchText(query);
  if (!q || !cityIndex?.length) return [];

  const matches = [];
  for (const city of cityIndex) {
    let tier = -1;
    if (
      city._normName === q ||
      city._normFull === q ||
      city._normAliases.some((a) => a === q)
    ) {
      tier = 0;
    } else if (
      city._normName.startsWith(q) ||
      city._normAliases.some((a) => a.startsWith(q))
    ) {
      tier = 1;
    } else if (
      city._normFull.startsWith(q) ||
      matchesWordBoundary(city._normName, q) ||
      city._normAliases.some((a) => matchesWordBoundary(a, q))
    ) {
      tier = 2;
    } else if (
      city._normName.includes(q) ||
      city._normFull.includes(q) ||
      city._normAliases.some((a) => a.includes(q))
    ) {
      tier = 3;
    }

    if (tier !== -1) {
      matches.push({ city, tier });
    }
  }

  matches.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    return (b.city.p || 0) - (a.city.p || 0);
  });

  return matches.slice(0, limit).map((item) => item.city);
}
