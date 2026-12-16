// Treat speeds below EPS_SPEED as stationary for general calculations.
// MIN_VALID_SPEED_MPS switches instant consumption to an hourly-rate based
// estimate (hourly fuel rate divided by four) instead of dividing by
// extremely small speeds, keeping idle or creeping readings realistic.
var EPS_SPEED = 0.005; // [m/s]
var MIN_VALID_SPEED_MPS = 1; // ~3.6 km/h
var MIN_RPM_RUNNING = 100; // below this rpm the engine is considered off
var DEFAULT_IDLE_FLOW_LPS = 0.0002; // ~0.72 L/h fallback when idle flow unknown
var DEFAULT_IDLE_RPM = 800; // assume typical idle speed when unknown
// Limit extreme instantaneous consumption figures to keep the display
// within a realistic range even when flooring the throttle from a stop.
var MAX_CONSUMPTION = 100; // [L/100km] ignore unrealistic spikes for liquid fuels
var MAX_ELECTRIC_CONSUMPTION = 4000; // [kWh/100km] allow higher spikes for EVs
var MAX_EFFICIENCY = 100; // [km/L] cap unrealistic efficiency
var RADPS_TO_RPM = 60 / (2 * Math.PI); // convert rad/s telemetry to rpm
var FOOD_CAPACITY_KCAL = 2000;
var FOOD_REST_KCAL_PER_H = 80;
var FOOD_WALK_KCAL_PER_H = 300;
var FOOD_RUN_KCAL_PER_H = 600;
var foodBaseRate;
var EU_SPEED_WINDOW_MS = 10000; // retain EU speed samples for 10 s
var EMISSIONS_BASE_TEMP_C = 90; // baseline engine temp for emissions calculations

var DEFAULT_CO2_FACTORS_G_PER_L = {
  Gasoline: 2392,
  Diesel: 2640,
  'LPG/CNG': 1660,
  Electricity: 0,
  Air: 0,
  Ethanol: 1510,
  Hydrogen: 0,
  Nitromethane: 820,
  Nitromethan: 820,
  Food: 0.001, // approx. CO2 from human flatulence per kcal
  Kerosene: 2500,
  'Jet Fuel': 2500,
  Methanol: 1100,
  Biodiesel: 2500,
  Synthetic: 2392,
  'Coal Gas': 2000,
  Steam: 0,
  Ammonia: 0,
  Hybrid: 2392,
  'Plug-in Hybrid': 2392,
  'Fuel Oil': 3100,
  'Heavy Oil': 3100,
  Hydrazine: 0,
  Hypergolic: 0,
  'Solid Rocket': 1900,
  'Black Powder': 1900,
  ACPC: 1900
};

var DEFAULT_NOX_FACTORS_G_PER_L = {
  Gasoline: 10,
  Diesel: 20,
  'LPG/CNG': 7,
  Electricity: 0,
  Air: 0,
  Ethanol: 3,
  Hydrogen: 1,
  Nitromethane: 12,
  Nitromethan: 12,
  Food: 0,
  Kerosene: 15,
  'Jet Fuel': 15,
  Methanol: 4,
  Biodiesel: 18,
  Synthetic: 10,
  'Coal Gas': 15,
  Steam: 0,
  Ammonia: 6,
  Hybrid: 10,
  'Plug-in Hybrid': 10,
  'Fuel Oil': 25,
  'Heavy Oil': 25,
  Hydrazine: 30,
  Hypergolic: 30,
  'Solid Rocket': 20,
  'Black Powder': 20,
  ACPC: 20
};

var DEFAULT_FUEL_EMISSIONS = Object.keys(DEFAULT_CO2_FACTORS_G_PER_L).reduce(
  function (acc, key) {
    acc[key] = {
      CO2: DEFAULT_CO2_FACTORS_G_PER_L[key],
      NOx:
        DEFAULT_NOX_FACTORS_G_PER_L[key] != null
          ? DEFAULT_NOX_FACTORS_G_PER_L[key]
          : 0
    };
    return acc;
  },
  {}
);

function resolveUserConfigPaths(fs, pathModule, fileName) {
  if (!fs || !pathModule) return null;
  if (typeof process === 'undefined') return null;

  function isLikelyVersionDir(dirPath) {
    var base = pathModule.basename(dirPath || '');
    if (base === 'current') return true;
    if (/^\d/.test(base)) return true;
    try {
      var stat = fs.statSync(pathModule.join(dirPath, 'settings'));
      if (stat && stat.isDirectory && stat.isDirectory()) return true;
    } catch (e) {
      // ignore missing settings directories
    }
    return false;
  }

  function gatherVersionDirs(baseDir) {
    var result = [];
    if (!baseDir) return result;
    try {
      var stat = fs.statSync(baseDir);
      if (!stat || !stat.isDirectory || !stat.isDirectory()) return result;
    } catch (e) {
      return result;
    }

    if (isLikelyVersionDir(baseDir)) {
      result.push(baseDir);
      return result;
    }

    var entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch (e) {
      return result;
    }

    var names = [];
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (entry && entry.isDirectory && entry.isDirectory()) {
        names.push(entry.name);
      }
    }
    if (!names.length) return result;

    names.sort(function (a, b) {
      return a.localeCompare(b, undefined, { numeric: true });
    });

    var added = {};
    function add(dir) {
      if (!dir) return;
      if (added[dir]) return;
      added[dir] = true;
      result.push(dir);
    }

    if (names.indexOf('current') !== -1) {
      add(pathModule.join(baseDir, 'current'));
    }

    var versionNames = names.filter(function (name) {
      return name !== 'current' && /^\d/.test(name);
    });
    versionNames.sort(function (a, b) {
      return a.localeCompare(b, undefined, { numeric: true });
    });
    for (var j = versionNames.length - 1; j >= 0; j--) {
      add(pathModule.join(baseDir, versionNames[j]));
    }

    var otherNames = names.filter(function (name) {
      return name === 'current' ? false : !/^\d/.test(name);
    });
    otherNames.sort(function (a, b) {
      return a.localeCompare(b, undefined, { numeric: true });
    });
    for (var k = otherNames.length - 1; k >= 0; k--) {
      add(pathModule.join(baseDir, otherNames[k]));
    }

    return result;
  }

  var candidates = [];
  var seen = {};
  function enqueueCandidates(baseDir) {
    var dirs = gatherVersionDirs(baseDir);
    for (var i = 0; i < dirs.length; i++) {
      var dir = dirs[i];
      if (seen[dir]) continue;
      seen[dir] = true;
      candidates.push(dir);
    }
  }

  var envDir = process.env && process.env.KRTEKTM_BNG_USER_DIR;
  if (envDir) enqueueCandidates(envDir);

  var userRoot;
  if (process.platform === 'win32') {
    userRoot = (process.env && process.env.LOCALAPPDATA) || '';
  } else {
    userRoot = pathModule.join(
      (process.env && process.env.HOME) || '',
      '.local',
      'share',
    );
  }

  enqueueCandidates(pathModule.join(userRoot, 'BeamNG.drive'));
  enqueueCandidates(pathModule.join(userRoot, 'BeamNG', 'BeamNG.drive'));
  enqueueCandidates(pathModule.join(userRoot, 'BeamNG', 'BeamNG.drive', 'current'));

  if (!candidates.length) return null;

  var versionDir = candidates[0];
  var settingsDir = pathModule.join(
    versionDir,
    'settings',
    'krtektm_fuelEconomy',
  );
  return {
    versionDir: versionDir,
    settingsDir: settingsDir,
    filePath: pathModule.join(settingsDir, fileName),
  };
}

var CO2_FACTORS_G_PER_L = Object.assign({}, DEFAULT_CO2_FACTORS_G_PER_L);
var NOX_FACTORS_G_PER_L = Object.assign({}, DEFAULT_NOX_FACTORS_G_PER_L);

function resetFoodSimulation() {
  foodBaseRate = undefined;
}

function calculateFuelFlow(currentFuel, previousFuel, dtSeconds) {
  if (dtSeconds <= 0 || previousFuel === null) return 0;
  return (previousFuel - currentFuel) / dtSeconds; // L/s
}

function normalizeRpm(rpm, engineRunning) {
  if (rpm <= 0) return 0;
  if (engineRunning === false) return rpm * RADPS_TO_RPM;
  return rpm < 300 ? rpm * RADPS_TO_RPM : rpm;
}

function calculateInstantConsumption(fuelFlow_lps, speed_mps, isElectric) {
  var speed = Math.abs(speed_mps);
  var l_per_100km;
  if (speed <= MIN_VALID_SPEED_MPS) {
    // For very low speeds use a quarter of the hourly fuel rate as a
    // per-distance estimate to avoid extreme L/100km values.
    l_per_100km = (fuelFlow_lps * 3600) / 4;
  } else {
    l_per_100km = (fuelFlow_lps / speed) * 100000;
  }
  var max = isElectric ? MAX_ELECTRIC_CONSUMPTION : MAX_CONSUMPTION;
  if (l_per_100km > max) l_per_100km = max;
  return l_per_100km;
}

// Resolve the fuel flow when sensor readings are static.
// - While accelerating (throttle > 0) keep the last measured flow.
// - While coasting or idling with zero throttle and no fresh reading,
//   gradually approach the stored idle flow so the value continues
//   updating instead of snapping to zero.
// - Still allow true zero flow for engine-off or fuel-cut situations
//   when the idle flow is unknown.
function smoothFuelFlow(
  fuelFlow_lps,
  speed_mps,
  throttle,
  lastFuelFlow_lps,
  idleFuelFlow_lps,
  idleRpm,
  rpm,
  EPS_SPEED,
  isElectric
) {
  if (isElectric && speed_mps <= EPS_SPEED && throttle <= 0.05) {
    // Electric drivetrains consume no power when stationary.
    return 0;
  }
  if (fuelFlow_lps < 0) {
    // Negative flow means energy is being returned (regen) – use directly.
    return fuelFlow_lps;
  }
  if (fuelFlow_lps > 0) {
    // Always use fresh positive readings, even with zero throttle.
    return fuelFlow_lps;
  }
  var baseIdle = idleFuelFlow_lps > 0 ? idleFuelFlow_lps : DEFAULT_IDLE_FLOW_LPS;
  var baseRpm = idleRpm > 0 ? idleRpm : DEFAULT_IDLE_RPM;
  var currentRpm = rpm;

  if (throttle <= 0.05) {
    // Coasting or idling with a stale sensor reading – scale idle by RPM.
    currentRpm = currentRpm > 0 ? currentRpm : baseRpm;
    return (baseIdle * currentRpm) / baseRpm;
  }

  if (speed_mps > EPS_SPEED) {
    // Throttle applied but sensor static – keep the last flow.
    return lastFuelFlow_lps;
  }

  // Vehicle stopped with throttle: smoothly approach idle or fallback flow.
  return lastFuelFlow_lps + (baseIdle - lastFuelFlow_lps) * 0.1;
}

function trimQueue(queue, maxEntries) {
  while (queue.length > maxEntries) {
    queue.shift();
  }
}

// Calculate a median that collapses near-idle minimum values to a single
// entry so long idling periods do not skew trip averages for an extended
// time. This assumes the smallest values in the queue correspond to the
// vehicle's idle consumption and treats any reading within ~5% of that
// minimum as the same baseline sample.
function calculateMedian(queue) {
  if (!Array.isArray(queue) || queue.length === 0) return 0;

  var sorted = queue.slice().sort(function (a, b) { return a - b; });
  var min = sorted[0];
  var threshold = min * 1.05 + 1e-4; // consider values within 5% as idle

  var deduped = [min];
  for (var i = 1; i < sorted.length; i++) {
    if (sorted[i] > threshold) deduped.push(sorted[i]);
  }

  var mid = Math.floor(deduped.length / 2);
  if (deduped.length % 2) return deduped[mid];
  return (deduped[mid - 1] + deduped[mid]) / 2;
}

function calculateAverage(queue) {
  if (!Array.isArray(queue) || queue.length === 0) return 0;
  var sum = 0;
  for (var i = 0; i < queue.length; i++) {
    sum += queue[i];
  }
  return sum / queue.length;
}

function calculateAverageConsumption(fuelUsed_l, distance_m) {
  if (distance_m <= 0) return 0;
  return (fuelUsed_l / distance_m) * 100000;
}

function calculateRange(currentFuel_l, avg_l_per_100km_ok, speed_mps, EPS_SPEED) {
  if (avg_l_per_100km_ok > 0) {
    return (currentFuel_l / avg_l_per_100km_ok) * 100000;
  }
  return speed_mps > EPS_SPEED ? Infinity : 0;
}

function resolveAverageConsumption(
  engineRunning,
  inst_l_per_100km,
  avgRecent,
  maxEntries,
  allowNegative
) {
  if (engineRunning && (inst_l_per_100km >= 0 || allowNegative)) {
    avgRecent.queue.push(inst_l_per_100km);
    trimQueue(avgRecent.queue, maxEntries);
  } else {
    // Reset recent averages when the engine is not running or when an
    // invalid sample is encountered so stale or refuel events do not
    // introduce bogus values.
    avgRecent.queue = [];
  }
  return calculateAverage(avgRecent.queue);
}

// Decide which speed value should be used for distance accumulation.
// Prefer the airspeed when available as it represents the vehicle's
// movement relative to the environment. If the airspeed is below the
// epsilon threshold, treat the vehicle as stationary even if the wheels
// are spinning. When no airspeed reading is provided fall back to the
// wheel speed.
function resolveSpeed(wheelSpeed_mps, airSpeed_mps, EPS_SPEED) {
  if (Number.isFinite(airSpeed_mps)) {
    return Math.abs(airSpeed_mps) > EPS_SPEED ? airSpeed_mps : 0;
  }
  return Math.abs(wheelSpeed_mps || 0) > EPS_SPEED ? wheelSpeed_mps : 0;
}

function isEngineRunning(electrics, engineInfo) {
  if (electrics) {
    if (typeof electrics.ignitionLevel === 'number') {
      return electrics.ignitionLevel > 1;
    }
    if (typeof electrics.engineRunning === 'boolean') {
      return electrics.engineRunning;
    }
  }
  if (
    Array.isArray(engineInfo) &&
    typeof engineInfo[14] === 'number' &&
    engineInfo[14] !== 0
  ) {
    return engineInfo[14] > 0;
  }
  var rpm = normalizeRpm(
    (electrics && electrics.rpmTacho) || 0,
    electrics && electrics.engineRunning
  );
  return rpm >= MIN_RPM_RUNNING;
}

function simulateFood(speed_mps, dtSeconds, energy_kcal, timeSeconds) {
  var state = 'rest';
  if (speed_mps >= 2.5) state = 'run';
  else if (speed_mps >= 0.5) state = 'walk';
  var target =
    state === 'run'
      ? FOOD_RUN_KCAL_PER_H
      : state === 'walk'
      ? FOOD_WALK_KCAL_PER_H
      : FOOD_REST_KCAL_PER_H;
  if (foodBaseRate == null) foodBaseRate = target;
  var blend = Math.min(dtSeconds / 5, 1);
  foodBaseRate += (target - foodBaseRate) * blend;
  var t = timeSeconds || 0;
  function noise(seed) {
    var x = Math.sin((t + seed) * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  }
  var freqBase = state === 'run' ? 2.4 : state === 'walk' ? 1.8 : 1.2;
  var freq = freqBase * (1 + (noise(0) - 0.5) * 0.1);
  var beat = Math.pow(0.5 + 0.5 * Math.sin(t * freq * 2 * Math.PI), 8);
  var amp = 0.25 + (noise(1) - 0.5) * 0.05;
  var jitter = 1 + (noise(2) - 0.5) * 0.02;
  var rate = foodBaseRate * jitter * (1 + beat * amp); // kcal/h
  var used = (rate / 3600) * dtSeconds;
  var remaining = Math.max(0, energy_kcal - used);
  var speed = Math.abs(speed_mps);
  var instPer100km;
  var efficiency = 0;
  if (speed <= MIN_VALID_SPEED_MPS) {
    instPer100km = rate / 4;
  } else {
    var speed_kmph = speed * 3.6;
    instPer100km = (rate / speed_kmph) * 10;
    efficiency = instPer100km > 0 ? 100 / instPer100km : 0; // km per kcal
  }
  return {
    remaining: remaining,
    rate: rate,
    instPer100km: instPer100km,
    efficiency: efficiency
  };
}

function buildQueueGraphPoints(queue, width, height) {
  if (!Array.isArray(queue) || queue.length < 2) return '';
  var max = Math.max.apply(null, queue);
  if (max <= 0) return '';
  return queue
    .map(function (val, i) {
      var x = (i / (queue.length - 1)) * width;
      var y = height - (val / max) * height;
      return x.toFixed(1) + ',' + y.toFixed(1);
    })
    .join(' ');
}

function updateFoodHistories(
  $scope,
  res,
  now_ms,
  instantHistory,
  instantEffHistory,
  avgHistory,
  saveInstantHistory,
  saveInstantEffHistory,
  saveAvgHistory,
  INSTANT_MAX_ENTRIES,
  AVG_MAX_ENTRIES,
  MAX_EFFICIENCY
) {
  instantHistory.queue.push(res.rate);
  trimQueue(instantHistory.queue, INSTANT_MAX_ENTRIES);
  $scope.instantHistory = buildQueueGraphPoints(instantHistory.queue, 100, 40);
  instantEffHistory.queue.push(
    Number.isFinite(res.efficiency) ? Math.min(res.efficiency, MAX_EFFICIENCY) : MAX_EFFICIENCY
  );
  trimQueue(instantEffHistory.queue, INSTANT_MAX_ENTRIES);
  var effMax = Math.max.apply(null, instantEffHistory.queue);
  $scope.instantKmLHistory = buildQueueGraphPoints(
    instantEffHistory.queue.map(function (v) {
      return effMax - v;
    }),
    100,
    40
  );
  if (!instantHistory.lastSaveTime) instantHistory.lastSaveTime = 0;
  if (now_ms - instantHistory.lastSaveTime >= 100) {
    saveInstantHistory();
    instantHistory.lastSaveTime = now_ms;
  }
  if (!instantEffHistory.lastSaveTime) instantEffHistory.lastSaveTime = 0;
  if (now_ms - instantEffHistory.lastSaveTime >= 100) {
    saveInstantEffHistory();
    instantEffHistory.lastSaveTime = now_ms;
  }

  avgHistory.queue.push(res.instPer100km);
  trimQueue(avgHistory.queue, AVG_MAX_ENTRIES);
  $scope.avgHistory = buildQueueGraphPoints(avgHistory.queue, 100, 40);
  $scope.avgKmLHistory = buildQueueGraphPoints(
    avgHistory.queue.map(function (v) {
      return v > 0 ? Math.min(100 / v, MAX_EFFICIENCY) : MAX_EFFICIENCY;
    }),
    100,
    40
  );
  if (!avgHistory.lastSaveTime) avgHistory.lastSaveTime = 0;
  if (now_ms - avgHistory.lastSaveTime >= 100) {
    saveAvgHistory();
    avgHistory.lastSaveTime = now_ms;
  }
}


const KM_PER_MILE = 1.60934;
const LITERS_PER_GALLON = 3.78541;

function getUnitLabels(mode) {
  switch (mode) {
    case 'imperial':
      return {
        distance: 'mi',
        volume: 'gal',
        consumption: 'gal/100mi',
        efficiency: 'mi/gal',
        flow: 'gal/h'
      };
    case 'electric':
      return {
        distance: 'km',
        volume: 'kWh',
        consumption: 'kWh/100km',
        efficiency: 'km/kWh',
        flow: 'kW'
      };
    case 'food':
      return {
        distance: 'km',
        volume: 'kcal',
        consumption: 'kcal/100km',
        efficiency: 'km/kcal',
        flow: 'kcal/h'
      };
    default:
      return {
        distance: 'km',
        volume: 'L',
        consumption: 'L/100km',
        efficiency: 'km/L',
        flow: 'L/h'
      };
  }
}

function formatDistance(meters, mode, decimals) {
  if (!Number.isFinite(meters)) return 'Infinity';
  const unit = getUnitLabels(mode).distance;
  let value = meters / 1000;
  if (mode === 'imperial') value = meters / (KM_PER_MILE * 1000) ;
  return value.toFixed(decimals) + ' ' + unit;
}

function formatVolume(liters, mode, decimals) {
  if (!Number.isFinite(liters)) return 'Infinity';
  const unit = getUnitLabels(mode).volume;
  let value = liters;
  if (mode === 'imperial') value = liters / LITERS_PER_GALLON;
  return value.toFixed(decimals) + ' ' + unit;
}

function formatConsumptionRate(lPer100km, mode, decimals) {
  if (!Number.isFinite(lPer100km)) return 'Infinity';
  const unit = getUnitLabels(mode).consumption;
  let value = lPer100km;
  if (mode === 'imperial') value = lPer100km / LITERS_PER_GALLON * KM_PER_MILE;
  return value.toFixed(decimals) + ' ' + unit;
}

function formatEfficiency(kmPerL, mode, decimals) {
  if (!Number.isFinite(kmPerL)) return 'Infinity';
  const unit = getUnitLabels(mode).efficiency;
  let value = kmPerL;
  if (mode === 'imperial') value = kmPerL / KM_PER_MILE * LITERS_PER_GALLON;
  return value.toFixed(decimals) + ' ' + unit;
}

function formatFlow(lPerHour, mode, decimals) {
  if (!Number.isFinite(lPerHour)) return 'Infinity';
  const unit = getUnitLabels(mode).flow;
  let value = lPerHour;
  if (mode === 'imperial') value = lPerHour / LITERS_PER_GALLON;
  return value.toFixed(decimals) + ' ' + unit;
}

function convertVolumeToUnit(liters, mode) {
  return mode === 'imperial' ? liters / LITERS_PER_GALLON : liters;
}

function convertDistanceToUnit(meters, mode) {
  return mode === 'imperial' ? meters / (KM_PER_MILE * 1000) : meters / 1000;
}

function convertVolumePerDistance(lPerKm, mode) {
  return mode === 'imperial'
    ? (lPerKm * KM_PER_MILE) / LITERS_PER_GALLON
    : lPerKm;
}

function extractValueUnit(str) {
  if (typeof str !== 'string') return { value: null, unit: '' };
  var trimmed = str.trim();
  if (trimmed === '') return { value: null, unit: '' };
  var parts = trimmed.split(/\s+/);
  var num = parseFloat(parts.shift());
  return { value: Number.isFinite(num) ? num : null, unit: parts.join(' ') };
}

function calculateCO2Factor(fuelType, engineTempC, n2oActive, isElectric) {
  var base = CO2_FACTORS_G_PER_L[fuelType] != null
    ? CO2_FACTORS_G_PER_L[fuelType]
    : CO2_FACTORS_G_PER_L.Gasoline;
  if (base === 0) {
    return base;
  }
  if (!isElectric) {
    var temp =
      typeof engineTempC === 'number' ? engineTempC : EMISSIONS_BASE_TEMP_C;
    var delta = Math.abs(temp - EMISSIONS_BASE_TEMP_C);
    base = base * (1 + delta / 100);
    if (n2oActive) base *= 1.2;
  }
  return base;
}

function calculateCO2gPerKm(lPer100km, fuelType, engineTempC, n2oActive, isElectric) {
  var factor = calculateCO2Factor(fuelType, engineTempC, n2oActive, isElectric);
  if (!Number.isFinite(lPer100km)) return Infinity;
  var max = isElectric ? MAX_ELECTRIC_CONSUMPTION : MAX_CONSUMPTION;
  var capped = Math.min(lPer100km, max);
  return (capped / 100) * factor;
}

function calculateNOxFactor(fuelType, engineTempC, n2oActive, isElectric) {
  if (isElectric) return 0;
  var base = NOX_FACTORS_G_PER_L[fuelType] != null
    ? NOX_FACTORS_G_PER_L[fuelType]
    : NOX_FACTORS_G_PER_L.Gasoline;
  var temp = typeof engineTempC === 'number' ? engineTempC : 0;
  var tempExcess = Math.max(0, temp - EMISSIONS_BASE_TEMP_C);
  base = base * (1 + tempExcess / 100);
  if (n2oActive) base *= 1.2;
  return base;
}

function formatCO2(gPerKm, decimals, mode) {
  if (!Number.isFinite(gPerKm)) return 'Infinity';
  var unit = 'g/km';
  var value = gPerKm;
  if (mode === 'imperial') {
    unit = 'g/mi';
    value = gPerKm * KM_PER_MILE;
  }
  return value.toFixed(decimals) + ' ' + unit;
}

function formatMass(total_g) {
  if (!Number.isFinite(total_g) || total_g <= 0) return '';
  if (total_g >= 1000) {
    return (total_g / 1000).toFixed(2) + ' kg';
  }
  return total_g.toFixed(0) + ' g';
}

function classifyCO2(gPerKm) {
  if (!Number.isFinite(gPerKm)) return 'G';
  if (gPerKm <= 120) return 'A';
  if (gPerKm <= 140) return 'B';
  if (gPerKm <= 155) return 'C';
  if (gPerKm <= 170) return 'D';
  if (gPerKm <= 190) return 'E';
  if (gPerKm <= 225) return 'F';
  return 'G';
}

function meetsEuCo2Limit(gPerKm) {
  return Number.isFinite(gPerKm) && gPerKm <= 120;
}

function calculateFuelGaugeState(current, capacity, acceleration, timeMs) {
  var available =
    Number.isFinite(current) && Number.isFinite(capacity) && capacity > 0;
  var ratio = available
    ? Math.max(0, Math.min(1, current / capacity))
    : 0;
  var percent = Math.round(ratio * 100);
  var safeAcceleration = Number.isFinite(acceleration)
    ? Math.max(-8, Math.min(8, acceleration))
    : 0;
  var tilt = Math.max(-3.2, Math.min(3.2, safeAcceleration * 0.55));
  var waveAmplitude = Math.min(1.2, Math.abs(safeAcceleration) * 0.12);
  var phase = Number.isFinite(timeMs) ? timeMs / 430 : 0;

  function clampY(value) {
    return Math.max(9, Math.min(30, value));
  }

  function yAt(x) {
    var wave =
      Math.sin(phase + x * 0.13) * waveAmplitude +
      Math.sin(phase * 0.66 + x * 0.07) * waveAmplitude * 0.35;
    return clampY(30 - ratio * 18 + tilt * ((x - 50) / 37) + wave);
  }

  function formatPoint(value) {
    return value.toFixed(2);
  }

  var y13 = yAt(13);
  var y31 = yAt(31.5);
  var y50 = yAt(50);
  var y68 = yAt(68.5);
  var y87 = yAt(87);
  var surfacePath =
    'M 13 ' + formatPoint(y13) +
    ' Q 31.5 ' + formatPoint(y31) + ' 50 ' + formatPoint(y50) +
    ' Q 68.5 ' + formatPoint(y68) + ' 87 ' + formatPoint(y87);

  return {
    available: available,
    ratio: ratio,
    percent: percent,
    percentText: available ? percent + '%' : '--',
    batteryWidth: Math.round(ratio * 68 * 100) / 100,
    levelClass: !available
      ? 'unknown'
      : percent <= 12
      ? 'critical'
      : percent <= 30
      ? 'low'
      : 'normal',
    liquidPath:
      'M 13 31 L 13 ' + formatPoint(y13) +
      ' Q 31.5 ' + formatPoint(y31) + ' 50 ' + formatPoint(y50) +
      ' Q 68.5 ' + formatPoint(y68) + ' 87 ' + formatPoint(y87) +
      ' L 87 31 Z',
    surfacePath: surfacePath
  };
}

function formatFuelTypeLabel(fuelType) {
  if (typeof fuelType === 'string') {
    var lower = fuelType.toLowerCase();
    if (!lower) {
      return 'None';
    }
    if (lower.indexOf('electric') !== -1) {
      return 'Electricity';
    }
    if (lower === 'compressedgas') {
      return 'LPG/CNG';
    }
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  }
  return fuelType || 'None';
}

function resolveUnitModeForFuelType(fuelType, liquidMode) {
  if (typeof fuelType === 'string') {
    var lower = fuelType.toLowerCase();
    if (lower.indexOf('electric') !== -1) {
      return 'electric';
    }
    if (lower === 'food') {
      return 'food';
    }
  }
  return liquidMode;
}

function resolveFuelType(prevType, rawType) {
  if (!rawType) return prevType || '';
  return rawType;
}

function shouldResetOnFoot(prevType, currentType) {
  if (!currentType) return false;
  var lower = currentType.toLowerCase();
  return lower === 'food' && prevType !== currentType;
}

if (typeof module !== 'undefined') {
  module.exports = {
    EPS_SPEED,
    MIN_VALID_SPEED_MPS,
    MIN_RPM_RUNNING,
    MAX_CONSUMPTION,
    MAX_ELECTRIC_CONSUMPTION,
    MAX_EFFICIENCY,
    calculateFuelFlow,
    calculateInstantConsumption,
    normalizeRpm,
    smoothFuelFlow,
    trimQueue,
    calculateMedian,
    calculateAverage,
    calculateAverageConsumption,
    calculateRange,
    resolveAverageConsumption,
    buildQueueGraphPoints,
    resolveSpeed,
    isEngineRunning,
    getUnitLabels,
    formatDistance,
    formatVolume,
    formatConsumptionRate,
    formatEfficiency,
    formatFlow,
    convertVolumeToUnit,
    convertDistanceToUnit,
    convertVolumePerDistance,
    calculateCO2Factor,
    calculateCO2gPerKm,
    calculateNOxFactor,
    formatCO2,
    classifyCO2,
    meetsEuCo2Limit,
    calculateFuelGaugeState,
    resolveUnitModeForFuelType,
    resolveFuelType,
    formatFuelTypeLabel,
    simulateFood,
    resetFoodSimulation,
    FOOD_CAPACITY_KCAL,
    FOOD_REST_KCAL_PER_H,
    shouldResetOnFoot,
    updateFoodHistories,
    loadFuelEmissionsConfig,
    ensureFuelEmissionType,
    loadFuelPriceConfig,
    CO2_FACTORS_G_PER_L
  };
}

function loadFuelEmissionsConfig(callback) {
  var defaults = JSON.parse(JSON.stringify(DEFAULT_FUEL_EMISSIONS));

  function applyCfg(cfg) {
    CO2_FACTORS_G_PER_L = {};
    NOX_FACTORS_G_PER_L = {};
    Object.keys(cfg).forEach(function (k) {
      var vals = cfg[k] || {};
      CO2_FACTORS_G_PER_L[k] = typeof vals.CO2 === 'number' ? vals.CO2 : 0;
      NOX_FACTORS_G_PER_L[k] = typeof vals.NOx === 'number' ? vals.NOx : 0;
    });
  }

  if (typeof require === 'function' && typeof process !== 'undefined') {
    try {
      const fs = require('fs');
      const path = require('path');
      const paths = resolveUserConfigPaths(fs, path, 'fuelEmissions.json');
      if (!paths) {
        applyCfg(defaults);
        if (typeof callback === 'function') callback(defaults);
        return defaults;
      }
      const settingsDir = paths.settingsDir;
      fs.mkdirSync(settingsDir, { recursive: true });
      const userFile = paths.filePath;
      loadFuelEmissionsConfig.userFile = userFile;
      let data = {};
      if (fs.existsSync(userFile)) {
        try { data = JSON.parse(fs.readFileSync(userFile, 'utf8')); } catch (e) {}
      }
      const merged = JSON.parse(JSON.stringify(defaults));
      Object.keys(data).forEach(function (k) {
        if (!merged[k]) merged[k] = { CO2: 0, NOx: 0 };
        if (typeof data[k].CO2 === 'number') merged[k].CO2 = data[k].CO2;
        if (typeof data[k].NOx === 'number') merged[k].NOx = data[k].NOx;
      });
      const changed = JSON.stringify(merged) !== JSON.stringify(data);
      if (changed)
        fs.writeFileSync(userFile, JSON.stringify(merged, null, 2));
      applyCfg(merged);
      if (typeof callback === 'function') callback(merged);
      return merged;
    } catch (e) {
      applyCfg(defaults);
      if (typeof callback === 'function') callback(defaults);
      return defaults;
    }
  }

  if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
    try {
      var defaultsJson = JSON.stringify(DEFAULT_FUEL_EMISSIONS);
      var lua = [
        '(function()',
        "local user=(core_paths and core_paths.getUserPath and core_paths.getUserPath()) or ''",
        "local dir=user..'settings/krtektm_fuelEconomy/'",
        'FS:directoryCreate(dir)',
        "local p=dir..'fuelEmissions.json'",
        'local cfg=jsonReadFile(p) or {}',
        'local defaults=jsonDecode(' + JSON.stringify(defaultsJson) + ')',
        'local changed=false',
        'for fuel,vals in pairs(defaults) do',
        "  if type(cfg[fuel])~='table' then cfg[fuel]={CO2=vals.CO2,NOx=vals.NOx}; changed=true",
        '  else',
        '    if cfg[fuel].CO2==nil then cfg[fuel].CO2=vals.CO2; changed=true end',
        '    if cfg[fuel].NOx==nil then cfg[fuel].NOx=vals.NOx; changed=true end',
        '  end',
        'end',
        'if changed then jsonWriteFile(p,cfg) end',
        'return jsonEncode(cfg)',
        'end)()'
      ].join('\n');
      bngApi.engineLua(lua, function (res) {
        var cfg = defaults;
        try { cfg = JSON.parse(res); } catch (e) {}
        applyCfg(cfg);
        if (typeof callback === 'function') callback(cfg);
      });
    } catch (e) {
      applyCfg(defaults);
      if (typeof callback === 'function') callback(defaults);
    }
    return defaults;
  }

  applyCfg(defaults);
  if (typeof callback === 'function') callback(defaults);
  return defaults;
}

function ensureFuelEmissionType(name) {
  if (!name || name === 'None') return;
  if (CO2_FACTORS_G_PER_L[name] != null && NOX_FACTORS_G_PER_L[name] != null) return;
  if (CO2_FACTORS_G_PER_L[name] == null) CO2_FACTORS_G_PER_L[name] = 0;
  if (NOX_FACTORS_G_PER_L[name] == null) NOX_FACTORS_G_PER_L[name] = 0;
  if (typeof require === 'function' && loadFuelEmissionsConfig.userFile) {
    try {
      const fs = require('fs');
      const data = {};
      Object.keys(CO2_FACTORS_G_PER_L).forEach(function (k) {
        data[k] = {
          CO2: CO2_FACTORS_G_PER_L[k],
          NOx: NOX_FACTORS_G_PER_L[k]
        };
      });
      fs.writeFileSync(
        loadFuelEmissionsConfig.userFile,
        JSON.stringify(data, null, 2)
      );
    } catch (e) {}
  } else if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
    var lua = [
      "local user=(core_paths and core_paths.getUserPath and core_paths.getUserPath()) or ''",
      "local dir=user..'settings/krtektm_fuelEconomy/'",
      'FS:directoryCreate(dir)',
      "local p=dir..'fuelEmissions.json'",
      'local cfg=jsonReadFile(p)',
      'if not cfg then cfg={} end',
      'if cfg[' + JSON.stringify(name) + ']==nil then cfg[' + JSON.stringify(name) + ']={CO2=0,NOx=0} jsonWriteFile(p,cfg) end'
    ].join('\n');
    try { bngApi.engineLua(lua); } catch (e) {}
  }
}

function loadFuelPriceConfig(callback) {
  var defaults = {
    prices: { Gasoline: 0, Electricity: 0 },
    currency: 'money'
  };

  if (typeof require === 'function' && typeof process !== 'undefined') {
    try {
      const fs = require('fs');
      const path = require('path');
      const cfg = JSON.parse(
        fs.readFileSync(path.join(__dirname, 'fuelPrice.json'), 'utf8')
      );
      defaults = cfg;

      const paths = resolveUserConfigPaths(fs, path, 'fuelPrice.json');
      if (!paths) {
        if (typeof callback === 'function') callback(defaults);
        return defaults;
      }
      const settingsDir = paths.settingsDir;
      fs.mkdirSync(settingsDir, { recursive: true });
      const userFile = paths.filePath;
      loadFuelPriceConfig.userFile = userFile;
      if (!fs.existsSync(userFile)) {
        fs.copyFileSync(path.join(__dirname, 'fuelPrice.json'), userFile);
        if (typeof callback === 'function') callback(defaults);
        return defaults;
      }
      let data = {};
      try { data = JSON.parse(fs.readFileSync(userFile, 'utf8')); } catch (e) {}
      var prices = {};
      if (data.prices && typeof data.prices === 'object') {
        Object.keys(data.prices).forEach(k => {
          prices[k] = parseFloat(data.prices[k]) || 0;
        });
      } else {
        if (typeof data.liquidFuelPrice !== 'undefined') prices.Gasoline = parseFloat(data.liquidFuelPrice) || 0;
        if (typeof data.electricityPrice !== 'undefined') prices.Electricity = parseFloat(data.electricityPrice) || 0;
      }
      if (prices.Gasoline === undefined) prices.Gasoline = 0;
      if (prices.Electricity === undefined) prices.Electricity = 0;
      const cfgObj = {
        prices,
        currency: data.currency || 'money'
      };
      const changed = JSON.stringify(cfgObj) !== JSON.stringify(data);
      if (changed) fs.writeFileSync(userFile, JSON.stringify(cfgObj, null, 2));
      if (typeof callback === 'function') callback(cfgObj);
      return cfgObj;
    } catch (e) {
      if (typeof callback === 'function') callback(defaults);
      return defaults;
    }
  }

  if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
    try {
      const lua = [
        '(function()',
        "local user=(core_paths and core_paths.getUserPath and core_paths.getUserPath()) or ''",
        "local dir=user..'settings/krtektm_fuelEconomy/'",
        'FS:directoryCreate(dir)',
        "local p=dir..'fuelPrice.json'",
        'local cfg=jsonReadFile(p) or {}',
        'local changed=false',
        "if cfg.prices==nil then cfg.prices={Gasoline=0,Electricity=0}; changed=true end",
        "if cfg.liquidFuelPrice~=nil then cfg.prices.Gasoline=cfg.liquidFuelPrice; cfg.liquidFuelPrice=nil; changed=true end",
        "if cfg.electricityPrice~=nil then cfg.prices.Electricity=cfg.electricityPrice; cfg.electricityPrice=nil; changed=true end",
        "if cfg.prices.Gasoline==nil then cfg.prices.Gasoline=0; changed=true end",
        "if cfg.prices.Electricity==nil then cfg.prices.Electricity=0; changed=true end",
        "if cfg.currency==nil then cfg.currency='money'; changed=true end",
        'if changed then jsonWriteFile(p,cfg) end',
        "return jsonEncode({prices=cfg.prices,currency=cfg.currency})",
        'end)()'
      ].join('\n');
      bngApi.engineLua(lua, function (res) {
        var cfg = defaults;
        try { cfg = JSON.parse(res); } catch (e) { /* ignore */ }
        if (typeof callback === 'function') callback(cfg);
      });
    } catch (e) {
      if (typeof callback === 'function') callback(defaults);
    }
    return defaults;
  }

  if (typeof callback === 'function') callback(defaults);
  return defaults;
}

function loadAvgConsumptionAlgorithm(callback) {
  var algo = 'optimized';
  if (typeof require === 'function' && typeof process !== 'undefined') {
    try {
      const fs = require('fs');
      const path = require('path');
      const paths = resolveUserConfigPaths(fs, path, 'settings.json');
      if (paths) {
        fs.mkdirSync(paths.settingsDir, { recursive: true });
        const userFile = paths.filePath;
        let data = {};
        if (fs.existsSync(userFile)) {
          try { data = JSON.parse(fs.readFileSync(userFile, 'utf8')); } catch (e) {}
        }
        if (data.AvgConsumptionAlgorithm !== 'direct' && data.AvgConsumptionAlgorithm !== 'optimized') {
          data.AvgConsumptionAlgorithm = 'optimized';
          fs.writeFileSync(userFile, JSON.stringify(data, null, 2));
        }
        algo = data.AvgConsumptionAlgorithm;
      }
    } catch (e) { /* ignore */ }
    if (typeof callback === 'function') callback(algo);
    return algo;
  }
  if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
    try {
      var lua = [
        '(function()',
        "local user=(core_paths and core_paths.getUserPath and core_paths.getUserPath()) or ''",
        "local dir=user..'settings/krtektm_fuelEconomy/'",
        'FS:directoryCreate(dir)',
        "local p=dir..'settings.json'",
        'local cfg=jsonReadFile(p) or {}',
        "if cfg.AvgConsumptionAlgorithm==nil then cfg.AvgConsumptionAlgorithm='optimized'; jsonWriteFile(p,cfg,true) end",
        "return cfg.AvgConsumptionAlgorithm or 'optimized'",
        'end)()'
      ].join('\n');
      bngApi.engineLua(lua, function (res) {
        var val = res === 'direct' ? 'direct' : 'optimized';
        if (typeof callback === 'function') callback(val);
      });
    } catch (e) {
      if (typeof callback === 'function') callback(algo);
    }
    return algo;
  }
  if (typeof callback === 'function') callback(algo);
  return algo;
}

function saveAvgConsumptionAlgorithm(algo) {
  algo = algo === 'direct' ? 'direct' : 'optimized';
  if (typeof require === 'function' && typeof process !== 'undefined') {
    try {
      const fs = require('fs');
      const path = require('path');
      const paths = resolveUserConfigPaths(fs, path, 'settings.json');
      if (paths) {
        fs.mkdirSync(paths.settingsDir, { recursive: true });
        const userFile = paths.filePath;
        let data = {};
        if (fs.existsSync(userFile)) {
          try { data = JSON.parse(fs.readFileSync(userFile, 'utf8')); } catch (e) {}
        }
        if (data.AvgConsumptionAlgorithm !== algo) {
          data.AvgConsumptionAlgorithm = algo;
          fs.writeFileSync(userFile, JSON.stringify(data, null, 2));
        }
      }
    } catch (e) { /* ignore */ }
    return algo;
  }
  if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
    try {
      var lua = [
        '(function()',
        "local user=(core_paths and core_paths.getUserPath and core_paths.getUserPath()) or ''",
        "local dir=user..'settings/krtektm_fuelEconomy/'",
        'FS:directoryCreate(dir)',
        "local p=dir..'settings.json'",
        'local cfg=jsonReadFile(p) or {}',
        "cfg.AvgConsumptionAlgorithm='" + (algo === 'direct' ? "direct" : "optimized") + "'",
        'jsonWriteFile(p,cfg,true)',
        'end)()'
      ].join('\n');
      bngApi.engineLua(lua);
    } catch (e) { /* ignore */ }
  }
  return algo;
}

if (typeof module !== 'undefined') {
  module.exports.loadAvgConsumptionAlgorithm = loadAvgConsumptionAlgorithm;
  module.exports.saveAvgConsumptionAlgorithm = saveAvgConsumptionAlgorithm;
}

angular.module('beamng.apps')
.directive('okFuelEconomy', [function () {
  return {
    templateUrl: '/ui/modules/apps/okFuelEconomy/app.html',
    replace: true,
    restrict: 'EA',
    scope: true,
    controller: ['$log', '$scope', '$timeout', function ($log, $scope, $timeout) {
      if (typeof $timeout !== 'function') $timeout = function (fn) { fn(); };
      var streamsList = ['electrics', 'engineInfo', 'okGameState'];
      StreamsManager.add(streamsList);
      if (bngApi && typeof bngApi.engineLua === 'function') {
        bngApi.engineLua('extensions.load("okGameState")');
      }

      $scope.gamePaused = false;

      function updateGamePausedState(paused) {
        var normalized =
          paused === true ||
          paused === 1 ||
          paused === '1' ||
          paused === 'true';
        var changed = $scope.gamePaused !== normalized;
        $scope.gamePaused = normalized;
        if (normalized) {
          lastTime_ms = performance.now();
        }
        if (changed) {
          sendWebData();
        }
        return changed;
      }

      function pollGamePaused() {
        if (!bngApi || typeof bngApi.engineLua !== 'function') return;
        bngApi.engineLua(
          'extensions.okGameState and extensions.okGameState.getState and extensions.okGameState.getState().paused',
          function (res) {
            if (typeof $scope.$evalAsync === 'function') {
              $scope.$evalAsync(function () {
                updateGamePausedState(res);
              });
            } else {
              updateGamePausedState(res);
            }
          }
        );
      }
      var pauseTimer = setInterval(pollGamePaused, 250);
      if (pauseTimer.unref) pauseTimer.unref();
      $scope.$on('$destroy', function () {
        clearInterval(pauseTimer);
      });

        $scope.fuelPrices = { Gasoline: 0, Electricity: 0 };
        $scope.liquidFuelPriceValue = 0;
        $scope.electricityPriceValue = 0;
        $scope.currency = 'money';
        var avgConsumptionAlgorithm = 'optimized';
        $scope.avgConsumptionAlgorithm = 'optimized';
        loadAvgConsumptionAlgorithm(function (val) {
          avgConsumptionAlgorithm = val === 'direct' ? 'direct' : 'optimized';
          if (typeof $scope.$evalAsync === 'function') {
            $scope.$evalAsync(function () {
              $scope.avgConsumptionAlgorithm = avgConsumptionAlgorithm;
            });
          } else {
            $scope.avgConsumptionAlgorithm = avgConsumptionAlgorithm;
          }
        });

        function updateCostPrice(unitLabels, priceForMode) {
          var mode = getActiveUnitMode() || 'metric';
          if (!unitLabels) {
            unitLabels = getUnitLabels(mode);
          }
          if (!$scope.fuelType || $scope.fuelType === 'None') {
            priceForMode = 0;
          } else if (typeof priceForMode !== 'number') {
            priceForMode =
              mode === 'electric'
                ? $scope.electricityPriceValue
                : $scope.liquidFuelPriceValue;
          }
          $scope.costPrice =
            priceForMode.toFixed(2) +
            ' ' +
            $scope.currency +
            '/' +
            unitLabels.volume;
        }

        loadFuelPriceConfig(function (cfg) {
          var applyInit = function () {
            $scope.fuelPrices = cfg.prices || { Gasoline: 0, Electricity: 0 };
            $scope.liquidFuelPriceValue = $scope.fuelPrices.Gasoline || 0;
            $scope.electricityPriceValue = $scope.fuelPrices.Electricity || 0;
            $scope.currency = cfg.currency;
            updateCostPrice();
            setTimeout(refreshCostOutputs, 0);
            fetchFuelType();
          };
          if (typeof $scope.$evalAsync === 'function') $scope.$evalAsync(applyInit); else applyInit();
        });
        loadFuelEmissionsConfig();

      var pollMs = 1000;
      if (typeof process !== 'undefined' && process.env && process.env.KRTEKTM_FUEL_POLL_MS) {
        var intVal = parseInt(process.env.KRTEKTM_FUEL_POLL_MS, 10);
        if (intVal > 0) pollMs = intVal;
      }
        var priceTimer = setInterval(function () {
          loadFuelPriceConfig(function (cfg) {
            var pricesChanged = JSON.stringify(cfg.prices || {}) !== JSON.stringify($scope.fuelPrices);
            if (
              pricesChanged ||
              cfg.currency !== $scope.currency
            ) {
              var apply = function () {
                $scope.fuelPrices = cfg.prices || {};
                if ($scope.fuelType === 'None') {
                  $scope.liquidFuelPriceValue = 0;
                  $scope.electricityPriceValue = 0;
                } else {
                  var ftPrice = $scope.fuelPrices[$scope.fuelType];
                  $scope.liquidFuelPriceValue =
                    typeof ftPrice === 'number'
                      ? ftPrice
                      : $scope.fuelPrices.Gasoline || 0;
                  $scope.electricityPriceValue = $scope.fuelPrices.Electricity || 0;
                }
                $scope.currency = cfg.currency;
                updateCostPrice();
                refreshCostOutputs();
              };
              if (typeof $scope.$evalAsync === 'function') $scope.$evalAsync(apply); else apply();
            }
          });
        }, pollMs);
      if (priceTimer.unref) priceTimer.unref();
        var emissionsTimer = setInterval(function () {
          loadFuelEmissionsConfig();
        }, pollMs);
      if (emissionsTimer.unref) emissionsTimer.unref();

      var removeMinimizeListeners = function () {};

      $scope.$on('$destroy', function () {
        StreamsManager.remove(streamsList);
        clearInterval(priceTimer);
        clearInterval(emissionsTimer);
        if (rowObserver && typeof rowObserver.disconnect === 'function') {
          rowObserver.disconnect();
        }
        if (typeof removeMinimizeListeners === 'function') {
          try {
            removeMinimizeListeners();
          } catch (e) {
            /* ignore */
          }
        }
      });

      // Settings for visible fields
      var SETTINGS_KEY = 'okFuelEconomyVisible';
      var UNIT_MODE_KEY = 'okFuelEconomyUnitMode';
      var STYLE_KEY = 'okFuelEconomyUseCustomStyles';
      var PREFERRED_UNIT_KEY = 'okFuelEconomyPreferredUnit';
      var ROW_ORDER_KEY = 'okFeRowOrder';
      var MINIMIZED_KEY = 'okFuelEconomyMinimized';
      var DISPLAY_MODE_KEY = 'okFuelEconomyDisplayMode';
      var LAST_EXPANDED_MODE_KEY = 'okFuelEconomyLastExpandedMode';
      var COMPACT_SETTINGS_KEY = 'okFuelEconomyCompactVisible';
      var rowOrder = [];
      var defaultRowOrder = [];
      var rowAnchorMap = {};
      var rowObserver = null;
      var applyingRowOrder = false;
      var fullVisible = null;
      var compactVisible = null;
      var minimizeStateCache =
        typeof window !== 'undefined' && window
          ? window.__okFuelEconomyMinimizeState ||
            (window.__okFuelEconomyMinimizeState = {})
          : null;
      var storedDisplayMode = 'full';
      var lastExpandedMode = 'full';

      function isExpandedDisplayMode(mode) {
        return mode === 'full' || mode === 'compact';
      }

      function normalizeDisplayMode(mode) {
        return mode === 'compact' || mode === 'minimized' ? mode : 'full';
      }

      function readStoredDisplayMode() {
        var rawMode = null;
        var legacyMinimized = null;
        try {
          rawMode = localStorage.getItem(DISPLAY_MODE_KEY);
        } catch (e) {
          rawMode = null;
        }
        if (
          rawMode === 'full' ||
          rawMode === 'compact' ||
          rawMode === 'minimized'
        ) {
          return rawMode;
        }
        if (
          minimizeStateCache &&
          (minimizeStateCache.displayMode === 'full' ||
            minimizeStateCache.displayMode === 'compact' ||
            minimizeStateCache.displayMode === 'minimized')
        ) {
          return minimizeStateCache.displayMode;
        }
        try {
          legacyMinimized = localStorage.getItem(MINIMIZED_KEY);
        } catch (e) {
          legacyMinimized = null;
        }
        if (legacyMinimized === 'true') return 'minimized';
        if (legacyMinimized === 'false') return 'full';
        if (
          minimizeStateCache &&
          typeof minimizeStateCache.minimized === 'boolean'
        ) {
          return minimizeStateCache.minimized ? 'minimized' : 'full';
        }
        return 'full';
      }

      function readStoredLastExpandedMode(displayMode) {
        var rawMode = null;
        try {
          rawMode = localStorage.getItem(LAST_EXPANDED_MODE_KEY);
        } catch (e) {
          rawMode = null;
        }
        if (isExpandedDisplayMode(rawMode)) return rawMode;
        if (minimizeStateCache && typeof minimizeStateCache === 'object') {
          if (isExpandedDisplayMode(minimizeStateCache.lastExpandedMode)) {
            return minimizeStateCache.lastExpandedMode;
          }
        }
        return displayMode === 'compact' ? 'compact' : 'full';
      }

      function syncActiveVisibilityProfile() {
        if (!fullVisible || !compactVisible) return;
        var activeMode =
          $scope.displayMode === 'minimized'
            ? lastExpandedMode
            : $scope.displayMode;
        $scope.visible = activeMode === 'compact' ? compactVisible : fullVisible;
      }

      function applyDisplayMode(mode, options) {
        var normalized = normalizeDisplayMode(mode);
        if (normalized !== 'minimized') lastExpandedMode = normalized;
        storedDisplayMode = normalized;

        var apply = function () {
          $scope.displayMode = normalized;
          $scope.isMinimized = normalized === 'minimized';
          $scope.isCompact = normalized === 'compact';
          syncActiveVisibilityProfile();
        };
        if (typeof $scope.$evalAsync === 'function') {
          try {
            $scope.$evalAsync(apply);
          } catch (e) {
            apply();
          }
        } else {
          apply();
        }

        if (minimizeStateCache && typeof minimizeStateCache === 'object') {
          minimizeStateCache.displayMode = normalized;
          minimizeStateCache.lastExpandedMode = lastExpandedMode;
          minimizeStateCache.minimized = normalized === 'minimized';
        }
        if (!options || options.persist !== false) {
          try {
            localStorage.setItem(DISPLAY_MODE_KEY, normalized);
            localStorage.setItem(LAST_EXPANDED_MODE_KEY, lastExpandedMode);
            localStorage.setItem(MINIMIZED_KEY, normalized === 'minimized' ? 'true' : 'false');
          } catch (e) {
            /* ignore */
          }
        }
      }

      function syncDisplayModeFromPreference() {
        var pref = readStoredDisplayMode();
        var preferredLastExpandedMode = readStoredLastExpandedMode(pref);
        if (
          pref !== storedDisplayMode ||
          $scope.displayMode !== pref ||
          $scope.isMinimized !== (pref === 'minimized') ||
          $scope.isCompact !== (pref === 'compact') ||
          lastExpandedMode !== preferredLastExpandedMode
        ) {
          lastExpandedMode = preferredLastExpandedMode;
          applyDisplayMode(pref, { persist: false });
        }
      }

      storedDisplayMode = readStoredDisplayMode();
      lastExpandedMode = readStoredLastExpandedMode(storedDisplayMode);
      $scope.displayMode = storedDisplayMode;
      $scope.isMinimized = storedDisplayMode === 'minimized';
      $scope.isCompact = storedDisplayMode === 'compact';
      if (minimizeStateCache && typeof minimizeStateCache === 'object') {
        minimizeStateCache.displayMode = storedDisplayMode;
        minimizeStateCache.lastExpandedMode = lastExpandedMode;
        minimizeStateCache.minimized = $scope.isMinimized;
      }
      try {
        var storedRowOrder = JSON.parse(localStorage.getItem(ROW_ORDER_KEY));
        if (Array.isArray(storedRowOrder)) rowOrder = storedRowOrder.slice();
      } catch (e) {
        rowOrder = [];
      }

      function isWhitespaceNode(node) {
        return node && node.nodeType === 3 && !(node.textContent || '').trim();
      }

      function findRowAnchors(rowEl) {
        var anchors = { before: null, after: null };
        if (!rowEl || !rowEl.parentNode) return anchors;
        var prev = rowEl.previousSibling;
        while (isWhitespaceNode(prev)) {
          prev = prev.previousSibling;
        }
        if (prev && prev.nodeType === 8) {
          anchors.before = prev;
        }
        var next = rowEl.nextSibling;
        while (isWhitespaceNode(next)) {
          next = next.nextSibling;
        }
        if (next && next.nodeType === 8) {
          anchors.after = next;
        }
        return anchors;
      }

      function getRowAnchors(id, rowEl, parent) {
        var anchors = rowAnchorMap[id];
        var beforeOwner = anchors && anchors.before ? anchors.before.parentNode || anchors.before.parentElement : null;
        var afterOwner = anchors && anchors.after ? anchors.after.parentNode || anchors.after.parentElement : null;
        if (!anchors || (anchors.before && beforeOwner !== parent) || (anchors.after && afterOwner !== parent)) {
          anchors = findRowAnchors(rowEl);
          if (anchors.before || anchors.after) {
            rowAnchorMap[id] = anchors;
          }
        }
        return anchors || {};
      }

      function collectRowNodes(rowEl, parent) {
        var nodes = [];
        if (!rowEl || rowEl.parentNode !== parent) return nodes;
        var id = rowEl.id;
        var anchors = getRowAnchors(id, rowEl, parent);
        var beforeOwner = anchors.before ? anchors.before.parentNode || anchors.before.parentElement : null;
        if (anchors.before && beforeOwner === parent) {
          nodes.push(anchors.before);
          var lead = anchors.before.nextSibling;
          while (lead && lead !== rowEl && isWhitespaceNode(lead)) {
            nodes.push(lead);
            lead = lead.nextSibling;
          }
        }
        nodes.push(rowEl);
        var afterOwner = anchors.after ? anchors.after.parentNode || anchors.after.parentElement : null;
        if (anchors.after && afterOwner === parent) {
          var trail = rowEl.nextSibling;
          while (trail && trail !== anchors.after && isWhitespaceNode(trail)) {
            nodes.push(trail);
            trail = trail.nextSibling;
          }
          nodes.push(anchors.after);
        }
        return nodes;
      }

      function ensureDefaultOrder() {
        if (defaultRowOrder.length || typeof document === 'undefined') return;
        var settingsList = document.getElementById('settingsList');
        if (settingsList && settingsList.children) {
          defaultRowOrder = Array.prototype.slice
            .call(settingsList.children)
            .map(function (item) {
              return item.getAttribute('data-row');
            })
            .filter(Boolean);
        } else {
          var tbody = document.getElementById('dataRows');
          if (tbody && tbody.children) {
            defaultRowOrder = Array.prototype.slice
              .call(tbody.children)
              .map(function (row) {
                return row && row.id;
              })
              .filter(Boolean);
          }
        }
        if (typeof document !== 'undefined') {
          defaultRowOrder.forEach(function (id) {
            if (!rowAnchorMap[id]) {
              var rowEl = document.getElementById(id);
              if (rowEl) {
                var anchors = findRowAnchors(rowEl);
                if (anchors.before || anchors.after) {
                  rowAnchorMap[id] = anchors;
                }
              }
            }
          });
        }
      }

      function mergeRowOrder(existing) {
        ensureDefaultOrder();
        var allowed = defaultRowOrder;
        if (!allowed.length) {
          return Array.isArray(existing) ? existing.slice() : [];
        }
        var merged = [];
        if (Array.isArray(existing)) {
          existing.forEach(function (id) {
            if (id && allowed.indexOf(id) !== -1 && merged.indexOf(id) === -1) {
              merged.push(id);
            }
          });
        }
        allowed.forEach(function (id) {
          if (merged.indexOf(id) === -1) merged.push(id);
        });
        return merged;
      }

      function persistRowOrder() {
        try {
          localStorage.setItem(ROW_ORDER_KEY, JSON.stringify(rowOrder));
        } catch (e) { /* ignore */ }
        sendWebData();
      }

      function applyRowOrder() {
        if (typeof document === 'undefined') return false;
        var merged = mergeRowOrder(rowOrder);
        var changed =
          merged.length !== rowOrder.length ||
          merged.some(function (id, idx) { return id !== rowOrder[idx]; });
        rowOrder = merged;

        var tbody = document.getElementById('dataRows');
        if (tbody) {
          var currentIds = Array.prototype.slice
            .call(tbody.children)
            .map(function (row) { return row && row.id; })
            .filter(Boolean);
          var desiredRows = [];
          var desiredIds = [];
          rowOrder.forEach(function (id) {
            var rowEl = document.getElementById(id);
            if (rowEl && rowEl.parentElement === tbody) {
              var nodes = collectRowNodes(rowEl, tbody);
              if (!nodes.length) nodes = [rowEl];
              desiredRows.push({ id: id, nodes: nodes });
              desiredIds.push(id);
            }
          });
          var needsReorder =
            currentIds.length !== desiredIds.length ||
            desiredIds.some(function (id, idx) { return currentIds[idx] !== id; });
          if (needsReorder) {
            applyingRowOrder = true;
            try {
              desiredRows.forEach(function (entry) {
                entry.nodes.forEach(function (node) {
                  if (!node) return;
                  var owner = node.parentNode || node.parentElement;
                  if (owner === tbody) {
                    tbody.appendChild(node);
                  }
                });
              });
            } finally {
              applyingRowOrder = false;
            }
          }
          changed = changed || needsReorder;
        }

        var settingsList = document.getElementById('settingsList');
        if (settingsList && settingsList.children) {
          var settingsChildren = Array.prototype.slice.call(settingsList.children);
          var settingsMap = {};
          settingsChildren.forEach(function (item) {
            var key = item && typeof item.getAttribute === 'function'
              ? item.getAttribute('data-row')
              : null;
            if (key) settingsMap[key] = item;
          });
          var desiredSettings = rowOrder
            .map(function (id) { return settingsMap[id]; })
            .filter(Boolean);
          settingsChildren.forEach(function (item) {
            if (desiredSettings.indexOf(item) === -1) desiredSettings.push(item);
          });
          var needsSettingsReorder =
            desiredSettings.length !== settingsChildren.length ||
            desiredSettings.some(function (item, idx) { return settingsChildren[idx] !== item; });
          if (needsSettingsReorder) {
            desiredSettings.forEach(function (item) {
              settingsList.appendChild(item);
            });
          }
          changed = changed || needsSettingsReorder;
        }

        return changed;
      }

      function setupRowObserver() {
        if (
          typeof document === 'undefined' ||
          typeof MutationObserver !== 'function'
        ) {
          return;
        }
        var tbody = document.getElementById('dataRows');
        if (!tbody) return;
        if (rowObserver && typeof rowObserver.disconnect === 'function') {
          rowObserver.disconnect();
        }
        rowObserver = new MutationObserver(function () {
          if (applyingRowOrder) return;
          applyRowOrder();
        });
        rowObserver.observe(tbody, { childList: true });
      }
      $scope.useCustomStyles = localStorage.getItem(STYLE_KEY) !== 'false';
      $scope.toggleCustomStyles = function () {
        $scope.useCustomStyles = !$scope.useCustomStyles;
        try { localStorage.setItem(STYLE_KEY, $scope.useCustomStyles ? "true" : "false"); } catch (e) {}
      };
      $scope.toggleCompactMode = function ($event) {
        if ($event && typeof $event.stopPropagation === 'function') {
          $event.stopPropagation();
        }
        applyDisplayMode($scope.displayMode === 'compact' ? 'full' : 'compact');
      };
      $scope.minimize = function ($event) {
        if ($event && typeof $event.stopPropagation === 'function') {
          $event.stopPropagation();
        }
        applyDisplayMode('minimized');
        $scope.settingsOpen = false;
      };
      $scope.restoreFromMinimize = function () {
        applyDisplayMode(lastExpandedMode);
      };
      if (
        (typeof document !== 'undefined' &&
          typeof document.addEventListener === 'function') ||
        (typeof window !== 'undefined' &&
          typeof window.addEventListener === 'function')
      ) {
        var displayModeSyncHandler = function () {
          syncDisplayModeFromPreference();
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', displayModeSyncHandler);
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('pageshow', displayModeSyncHandler);
          window.addEventListener('focus', displayModeSyncHandler);
        }
        removeMinimizeListeners = function () {
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', displayModeSyncHandler);
          }
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('pageshow', displayModeSyncHandler);
            window.removeEventListener('focus', displayModeSyncHandler);
          }
        };
      }
      if (typeof $timeout === 'function') {
        $timeout(syncDisplayModeFromPreference, 0);
      } else {
        syncDisplayModeFromPreference();
      }
      $scope.settingsOpen = false;
      $scope.openFuelPriceEditor = function ($event) {
        $event.preventDefault();
        var liquid = preferredLiquidUnit === 'imperial' ? 'gal' : 'L';
        fuelPriceEditorLoaded = true;
        bngApi.engineLua(
          'extensions.load("fuelPriceEditor") extensions.fuelPriceEditor.setLiquidUnit("' + liquid + '") extensions.fuelPriceEditor.open()'
        );
      };
      $scope.openFuelEmissionsEditor = function ($event) {
        $event.preventDefault();
        var liquid = preferredLiquidUnit === 'imperial' ? 'gal' : 'L';
        fuelEmissionsEditorLoaded = true;
        bngApi.engineLua(
          'extensions.load("fuelEmissionsEditor") extensions.fuelEmissionsEditor.setLiquidUnit("' + liquid + '") extensions.fuelEmissionsEditor.open()'
        );
      };
      $scope.unitModeLabels = {
        metric: 'Metric (L, km)',
        imperial: 'Imperial (gal, mi)',
        electric: 'Electric (kWh, km)',
        food: 'Food (kcal, km)'
      };
      $scope.unitModeOptions = {
        metric: $scope.unitModeLabels.metric,
        imperial: $scope.unitModeLabels.imperial,
        electric: $scope.unitModeLabels.electric
      };
        $scope.unitMenuOpen = false;
        $scope.unitMode = localStorage.getItem(UNIT_MODE_KEY) || 'metric';
        var preferredLiquidUnit = localStorage.getItem(PREFERRED_UNIT_KEY);
        if (preferredLiquidUnit !== 'imperial' && preferredLiquidUnit !== 'metric') {
          preferredLiquidUnit =
            $scope.unitMode === 'imperial' ? 'imperial' : 'metric';
          try {
            localStorage.setItem(PREFERRED_UNIT_KEY, preferredLiquidUnit);
          } catch (e) {
            /* ignore */
          }
        }
        var fuelPriceEditorLoaded = false;
        var fuelEmissionsEditorLoaded = false;
        var manualUnit = false;
        var lastFuelType = '';

        $scope.avgConsumptionAlgorithmLabels = {
          optimized: 'Optimized',
          direct: 'Direct'
        };
        $scope.avgConsumptionAlgorithmOptions = {
          optimized: $scope.avgConsumptionAlgorithmLabels.optimized,
          direct: $scope.avgConsumptionAlgorithmLabels.direct
        };
        $scope.avgConsumptionAlgorithmMenuOpen = false;
        $scope.setAvgConsumptionAlgorithm = function (algo) {
          $scope.avgConsumptionAlgorithm = algo;
          avgConsumptionAlgorithm = algo === 'direct' ? 'direct' : 'optimized';
          $scope.avgConsumptionAlgorithmMenuOpen = false;
        };

        function getActiveUnitMode() {
          return resolveUnitModeForFuelType(lastFuelType, $scope.unitMode);
        }
        $scope.setUnit = function (mode) {
          $scope.unitMode = mode;
          if (mode !== 'electric') {
            preferredLiquidUnit = mode;
            try { localStorage.setItem(PREFERRED_UNIT_KEY, preferredLiquidUnit); } catch (e) {}
            var liquid = preferredLiquidUnit === 'imperial' ? 'gal' : 'L';
            if (fuelPriceEditorLoaded) {
              bngApi.engineLua(
                'extensions.fuelPriceEditor.setLiquidUnit("' + liquid + '")'
              );
            }
            if (fuelEmissionsEditorLoaded) {
              bngApi.engineLua(
                'extensions.fuelEmissionsEditor.setLiquidUnit("' + liquid + '")'
              );
            }
          }
          manualUnit = true;
          updateUnitLabels();
          updateCostPrice();
          refreshCostOutputs();
          $scope.unitMenuOpen = false;
        };
        function updateUnitLabels() {
          var lbls = getUnitLabels($scope.unitMode);
          $scope.unitConsumptionUnit = lbls.consumption;
          $scope.unitEfficiencyUnit = lbls.efficiency;
          $scope.unitFlowUnit = lbls.flow;
          $scope.unitDistanceUnit = lbls.distance;
        }
        updateUnitLabels();
        updateCostPrice();

        function applyAutoUnitMode(type) {
          var desired = resolveUnitModeForFuelType(type, preferredLiquidUnit);
          if (desired === 'food') {
            if ($scope.unitMode !== 'food') {
              $scope.unitMode = 'food';
              updateUnitLabels();
              updateCostPrice();
              refreshCostOutputs();
            }
            return;
          }
          if ($scope.unitMode === 'food' && desired !== 'food') {
            $scope.unitMode = desired;
            updateUnitLabels();
            updateCostPrice();
            refreshCostOutputs();
            return;
          }
          if (!manualUnit && desired !== $scope.unitMode) {
            $scope.unitMode = desired;
            updateUnitLabels();
            updateCostPrice();
            refreshCostOutputs();
          }
        }

        function fetchFuelType() {
          if (
            typeof window === 'undefined' ||
            typeof bngApi === 'undefined' ||
            typeof bngApi.activeObjectLua !== 'function'
          )
            return;
          var lua = [
            '(function()',
            'local stor=energyStorage.getStorages and energyStorage.getStorages()',
            'local t=""',
            'local hasEnergy=false',
            'if stor then',
            '  for _,s in pairs(stor) do',
            '    hasEnergy=true',
            '    if s.energyType and s.energyType:lower()~="air" then t=s.energyType break end',
            '  end',
            '  if t=="" then for _,s in pairs(stor) do if s.energyType then t=s.energyType break end end end',
            'end',
            'local hasTire=false',
            'if wheels and wheels.wheels then',
            '  for _,w in pairs(wheels.wheels) do if w.hasTire then hasTire=true break end end',
            'end',
            'if not hasEnergy and not hasTire then t="Food" end',
            'return jsonEncode({t=t})',
            'end)()'
          ].join('\n');
          bngApi.activeObjectLua(lua, function (res) {
            var parsed = {};
            try { parsed = JSON.parse(res); } catch (e) {}
            $scope.$evalAsync(function () {
              var prevType = lastFuelType;
              lastFuelType = resolveFuelType(lastFuelType, parsed.t);
              $scope.fuelType = formatFuelTypeLabel(lastFuelType);
              if ($scope.fuelType !== 'None' && $scope.fuelPrices[$scope.fuelType] == null) {
                $scope.fuelPrices[$scope.fuelType] = 0;
                if (typeof require === 'function' && loadFuelPriceConfig.userFile) {
                  try {
                    const fs = require('fs');
                    const data = { prices: $scope.fuelPrices, currency: $scope.currency };
                    fs.writeFileSync(loadFuelPriceConfig.userFile, JSON.stringify(data));
                  } catch (e) {}
                } else if (typeof bngApi !== 'undefined' && typeof bngApi.engineLua === 'function') {
                  var cmd = 'extensions.load("fuelPriceEditor")';
                  bngApi.engineLua(cmd, function () {
                    bngApi.engineLua('extensions.fuelPriceEditor.ensureFuelType(' + JSON.stringify($scope.fuelType) + ')');
                  });
                }
              }
              if (
                $scope.fuelType !== 'None' &&
                CO2_FACTORS_G_PER_L[$scope.fuelType] == null
              ) {
                ensureFuelEmissionType($scope.fuelType);
              }
              if ($scope.fuelType !== 'None') {
                $scope.liquidFuelPriceValue = $scope.fuelPrices[$scope.fuelType] || 0;
                $scope.electricityPriceValue = $scope.fuelPrices.Electricity || 0;
              } else {
                $scope.liquidFuelPriceValue = 0;
                $scope.electricityPriceValue = 0;
              }
              applyAutoUnitMode(lastFuelType);
              if (lastFuelType && lastFuelType.toLowerCase() === 'food') {
                updateCostPrice();
                if (shouldResetOnFoot(prevType, lastFuelType)) {
                  resetOnFootOutputs();
                }
              } else {
                updateCostPrice();
                if (prevType !== lastFuelType) {
                  var mode = getActiveUnitMode();
                  resetVehicleOutputs(mode);
                }
                refreshCostOutputs();
              }
            });
          });
        }
      $scope.visible = {
        heading: true,
        distanceMeasured: true,
        distanceEcu: true,
        fuelUsed: true,
        fuelLeft: true,
        fuelCap: true,
        fuelGauge: false,
        fuelType: true,
        costPrice: false,
        totalCost: false,
        instantLph: true,
        instantL100km: true,
        instantKmL: true,
        instantGraph: true,
        instantKmLGraph: true,
        instantCO2: true,
        avgL100km: true,
        avgKmL: true,
        avgGraph: true,
        avgKmLGraph: true,
        avgCost: false,
        avgCO2: true,
        range: true,
        tripDistance: true,
        tripFuelUsed: false,
        tripFuelUsedLiquid: false,
        tripFuelUsedElectric: false,
        tripTotalCost: false,
        tripTotalCostLiquid: false,
        tripTotalCostElectric: false,
        tripTotalCO2: false,
        tripTotalNOx: false,
        tripAvgL100km: true,
        tripAvgKmL: true,
        tripGraph: true,
        tripKmLGraph: true,
        tripRange: true,
        tripAvgCost: false,
        tripAvgCostLiquid: false,
        tripAvgCostElectric: false,
        tripAvgCO2: true,
        tripReset: true,
        webEndpoint: false
      };
      try {
        var s = JSON.parse(localStorage.getItem(SETTINGS_KEY));
        if (s && typeof s === 'object') {
          // backward compatibility for old "instant" flag
          if ('instant' in s && !('instantLph' in s) && !('instantL100km' in s) && !('instantKmL' in s)) {
            s.instantLph = s.instantL100km = s.instantKmL = s.instant;
            delete s.instant;
          }
          // backward compatibility for old avg flag
          if ('avg' in s && !('avgL100km' in s) && !('avgKmL' in s)) {
            s.avgL100km = s.avgKmL = s.avg;
            delete s.avg;
          }
          // backward compatibility for old tripAvg flag
          if ('tripAvg' in s && !('tripAvgL100km' in s) && !('tripAvgKmL' in s)) {
            s.tripAvgL100km = s.tripAvgKmL = s.tripAvg;
            delete s.tripAvg;
          }
          if ('tripFuelUsed' in s && !('tripFuelUsedLiquid' in s) && !('tripFuelUsedElectric' in s)) {
            s.tripFuelUsedLiquid = s.tripFuelUsedElectric = s.tripFuelUsed;
          }
          if ('tripTotalCost' in s && !('tripTotalCostLiquid' in s) && !('tripTotalCostElectric' in s)) {
            s.tripTotalCostLiquid = s.tripTotalCostElectric = s.tripTotalCost;
          }
          if ('tripAvgCost' in s && !('tripAvgCostLiquid' in s) && !('tripAvgCostElectric' in s)) {
            s.tripAvgCostLiquid = s.tripAvgCostElectric = s.tripAvgCost;
          }
          if ('avgCostTotal' in s) { delete s.avgCostTotal; }
          if ('avgCostPerDistance' in s) { s.avgCost = s.avgCostPerDistance; delete s.avgCostPerDistance; }
          if ('tripAvgCostTotal' in s) { s.tripTotalCost = s.tripAvgCostTotal; delete s.tripAvgCostTotal; }
          if ('tripAvgCostPerDistance' in s) { s.tripAvgCost = s.tripAvgCostPerDistance; delete s.tripAvgCostPerDistance; }
          if ('costTotal' in s) { s.totalCost = s.costTotal; delete s.costTotal; }
          if ('costPerDistance' in s) { s.avgCost = s.costPerDistance; delete s.costPerDistance; }
          if ('tripCostTotal' in s) { s.tripTotalCost = s.tripCostTotal; delete s.tripCostTotal; }
          if ('tripCostPerDistance' in s) { s.tripAvgCost = s.tripCostPerDistance; delete s.tripCostPerDistance; }
          Object.assign($scope.visible, s);
        }
      } catch (e) { /* ignore */ }

      fullVisible = $scope.visible;
      compactVisible = {};
      Object.keys(fullVisible).forEach(function (key) {
        compactVisible[key] = false;
      });
      Object.assign(compactVisible, {
        heading: true,
        fuelLeft: true,
        fuelGauge: true,
        avgL100km: true,
        avgKmL: true,
        range: true
      });
      try {
        var savedCompactVisible = JSON.parse(
          localStorage.getItem(COMPACT_SETTINGS_KEY)
        );
        if (savedCompactVisible && typeof savedCompactVisible === 'object') {
          Object.keys(compactVisible).forEach(function (key) {
            if (typeof savedCompactVisible[key] === 'boolean') {
              compactVisible[key] = savedCompactVisible[key];
            }
          });
        }
      } catch (e) { /* ignore */ }

      $scope.compactVisible = compactVisible;
      $scope.settingsVisibilityProfile =
        ($scope.displayMode === 'minimized' ? lastExpandedMode : $scope.displayMode) ===
          'compact'
          ? 'compact'
          : 'full';
      $scope.settingsVisible =
        $scope.settingsVisibilityProfile === 'compact'
          ? compactVisible
          : fullVisible;
      $scope.setVisibilityProfile = function (profile) {
        $scope.settingsVisibilityProfile = profile === 'compact' ? 'compact' : 'full';
        $scope.settingsVisible =
          $scope.settingsVisibilityProfile === 'compact'
            ? compactVisible
            : fullVisible;
      };
      $scope.webEndpointEnabled = !!fullVisible.webEndpoint;
      syncActiveVisibilityProfile();

      $scope.webEndpointRunning = false;
      $scope.webEndpointPort = 23512;
      if ($scope.webEndpointEnabled && bngApi && typeof bngApi.engineLua === 'function') {
        bngApi.engineLua('extensions.load("okWebServer")');
        bngApi.engineLua('extensions.okWebServer.start()', function (portInit) {
          if (portInit) {
            var update = function () {
              $scope.webEndpointPort =
                parseInt(portInit, 10) || $scope.webEndpointPort;
            };
            if (typeof $scope.$evalAsync === 'function') $scope.$evalAsync(update);
            else update();
          }
        });
        $scope.webEndpointRunning = true;
      }

      $scope.saveSettings = function () {
        fullVisible.webEndpoint = !!$scope.webEndpointEnabled;
        try {
          localStorage.setItem(SETTINGS_KEY, JSON.stringify(fullVisible));
          localStorage.setItem(COMPACT_SETTINGS_KEY, JSON.stringify(compactVisible));
          localStorage.setItem(UNIT_MODE_KEY, $scope.unitMode);
          if (
            $scope.unitMode === 'imperial' ||
            $scope.unitMode === 'metric'
          ) {
            localStorage.setItem(PREFERRED_UNIT_KEY, $scope.unitMode);
          }
        } catch (e) { /* ignore */ }

        avgConsumptionAlgorithm =
          $scope.avgConsumptionAlgorithm === 'direct' ? 'direct' : 'optimized';
        saveAvgConsumptionAlgorithm(avgConsumptionAlgorithm);

        if ($scope.webEndpointEnabled) {
          if (bngApi && typeof bngApi.engineLua === 'function') {
            bngApi.engineLua('extensions.load("okWebServer")');
            bngApi.engineLua('extensions.okWebServer.start()', function (port) {
              if (port) {
                var update = function () {
                  $scope.webEndpointPort =
                    parseInt(port, 10) || $scope.webEndpointPort;
                };
                if (typeof $scope.$evalAsync === 'function') $scope.$evalAsync(update);
                else update();
              }
            });
          }
          $scope.webEndpointRunning = true;
        } else if ($scope.webEndpointRunning) {
          if (bngApi && typeof bngApi.engineLua === 'function') {
            bngApi.engineLua('extensions.okWebServer.stop()');
          }
          $scope.webEndpointRunning = false;
        }
        $scope.settingsOpen = false;
      };

      $scope.moveRow = function ($event, dir) {
        var item = $event.target.closest('.setting-item');
        if (!item) return;
        var rowId = item.getAttribute('data-row');
        rowOrder = mergeRowOrder(rowOrder);
        var idx = rowOrder.indexOf(rowId);
        if (idx === -1) return;
        var targetIndex = idx + (dir < 0 ? -1 : 1);
        if (targetIndex < 0 || targetIndex >= rowOrder.length) return;
        var moved = rowOrder.splice(idx, 1)[0];
        rowOrder.splice(targetIndex, 0, moved);
        applyRowOrder();
        persistRowOrder();
      };
        $timeout(function () {
          var changed = applyRowOrder();
          setupRowObserver();
          if (changed) {
            persistRowOrder();
          }
        }, 0);

      // UI outputs
      $scope.data1 = ''; // distance measured
      $scope.data6 = ''; // distance from ECU
      $scope.fuelUsed = '';
      $scope.fuelLeft = '';
      $scope.fuelCap = '';
      $scope.avgL100km = ''; // avg consumption L/100km
      $scope.avgKmL = ''; // avg consumption km/L
      $scope.data4 = ''; // range
      $scope.fuelGaugeAvailable = false;
      $scope.fuelGaugeIsElectric = false;
      $scope.fuelGaugePercent = 0;
      $scope.fuelGaugePercentText = '--';
      $scope.fuelGaugeBatteryWidth = 0;
      $scope.fuelGaugeLevelClass = 'unknown';
      $scope.fuelGaugeLiquidPath = '';
      $scope.fuelGaugeSurfacePath = '';
      var fuelGaugeInstanceId =
        $scope.$id != null ? String($scope.$id) : String(Math.floor(Math.random() * 1000000000));
      fuelGaugeInstanceId = fuelGaugeInstanceId.replace(/[^a-zA-Z0-9_-]/g, '');
      $scope.fuelGaugeLiquidGradientId = 'okFeFuelLiquid' + fuelGaugeInstanceId;
      $scope.fuelGaugeBatteryGradientId = 'okFeFuelBattery' + fuelGaugeInstanceId;
      $scope.fuelGaugePrimaryColor = '#25c6d9';
      $scope.fuelGaugeSecondaryColor = '#68f0d3';
      $scope.instantLph = '';
      $scope.instantL100km = '';
      $scope.instantKmL = '';
      $scope.tripAvgL100km = ''; // overall average L/100km
      $scope.tripAvgKmL = ''; // overall average km/L
      $scope.tripAvgCO2 = '';
      $scope.tripCo2Class = '';
      $scope.tripAvgHistory = '';
      $scope.tripAvgKmLHistory = '';
      $scope.avgHistory = '';
      $scope.avgKmLHistory = '';
      $scope.instantHistory = '';
      $scope.instantKmLHistory = '';
      $scope.costPrice = '';
      $scope.avgCost = '';
      $scope.totalCost = '';
      $scope.tripAvgCostLiquid = '';
      $scope.tripAvgCostElectric = '';
      $scope.tripTotalCostLiquid = '';
      $scope.tripTotalCostElectric = '';
      $scope.tripFuelUsedLiquid = '';
      $scope.tripFuelUsedElectric = '';
      $scope.tripTotalCO2 = '';
      $scope.tripTotalNOx = '';

      var distance_m = 0;
      var lastDistance_m = 0;
      var lastTrip_m = 0;
      var lastTime_ms = performance.now();
      var startFuel_l = null;
      var previousFuel_l = null;
      var previousFuelGaugeSpeed = null;
      var fuelGaugeAcceleration = 0;
      var tripFuelUsedLiquid_l = 0;
      var tripFuelUsedElectric_l = 0;
      var tripCostLiquid = 0;
      var tripCostElectric = 0;
      var tripDistanceLiquid_m = 0;
      var tripDistanceElectric_m = 0;
      var tripCo2_g = 0;
      var tripNox_g = 0;
      var lastFuelFlow_lps = 0; // last smoothed value
      var idleFuelFlow_lps = 0;
      var idleRpm = 0;
      var foodFuel_kcal = FOOD_CAPACITY_KCAL;
        var lastThrottle = 0;
        var engineWasRunning = false;
        var initialized = false;

        var lastCapacity_l = null;
      var lastInstantUpdate_ms = 0;
      var INSTANT_UPDATE_INTERVAL = 250;

      function resetFuelGaugeMotion() {
        previousFuelGaugeSpeed = null;
        fuelGaugeAcceleration = 0;
      }

      function updateFuelGauge(current, capacity, mode, speed, dt, nowMs) {
        if (Number.isFinite(speed)) {
          if (
            Number.isFinite(previousFuelGaugeSpeed) &&
            Number.isFinite(dt) &&
            dt > 0.03
          ) {
            var acceleration = (speed - previousFuelGaugeSpeed) / dt;
            acceleration = Math.max(-8, Math.min(8, acceleration));
            fuelGaugeAcceleration =
              fuelGaugeAcceleration * 0.68 + acceleration * 0.32;
          } else {
            fuelGaugeAcceleration *= 0.55;
          }
          previousFuelGaugeSpeed = speed;
        } else {
          fuelGaugeAcceleration *= 0.55;
        }

        var state = calculateFuelGaugeState(
          current,
          capacity,
          fuelGaugeAcceleration,
          nowMs
        );
        var fuelTypeKey =
          typeof lastFuelType === 'string' ? lastFuelType.toLowerCase() : '';
        $scope.fuelGaugeAvailable = state.available;
        $scope.fuelGaugeIsElectric = fuelTypeKey
          ? fuelTypeKey.indexOf('electric') !== -1
          : mode === 'electric';
        $scope.fuelGaugePercent = state.percent;
        $scope.fuelGaugePercentText = state.percentText;
        $scope.fuelGaugeBatteryWidth = state.batteryWidth;
        $scope.fuelGaugeLevelClass = state.levelClass;
        $scope.fuelGaugeLiquidPath = state.liquidPath;
        $scope.fuelGaugeSurfacePath = state.surfacePath;
        $scope.fuelGaugePrimaryColor =
          state.levelClass === 'critical'
            ? '#ff526d'
            : state.levelClass === 'low'
            ? '#ffb454'
            : '#25c6d9';
        $scope.fuelGaugeSecondaryColor =
          state.levelClass === 'critical'
            ? '#ff9a8b'
            : state.levelClass === 'low'
            ? '#ffe08a'
            : '#68f0d3';
      }

      $scope.vehicleNameStr = "";

      // --------- Overall persistence (NEW) ----------
      var OVERALL_KEY = 'okFuelEconomyOverall';
      var TRIP_KEY = 'okFuelEconomyTripTotals';
      var MAX_ENTRIES = 20000; // pevný počet hodnot pro frontu

      var overall = {
          queue: [],
          co2Queue: [],
          distance: 0,
          fuelUsedLiquid: 0,
          fuelUsedElectric: 0,
          tripCostLiquid: 0,
          tripCostElectric: 0,
          tripDistanceLiquid: 0,
          tripDistanceElectric: 0,
          tripCo2: 0,
          tripNox: 0
      }; // fronta posledních průměrů + celková ujetá vzdálenost a spotřebované palivo
      try {
          var saved = JSON.parse(localStorage.getItem(OVERALL_KEY));
          if (saved && Array.isArray(saved.queue)) {
              overall = saved;
              if (!Array.isArray(overall.co2Queue)) overall.co2Queue = [];
              if (!Number.isFinite(overall.fuelUsedLiquid)) {
                  overall.fuelUsedLiquid = Number.isFinite(overall.fuelUsed) ? overall.fuelUsed : 0;
              }
              if (!Number.isFinite(overall.fuelUsedElectric)) overall.fuelUsedElectric = 0;
              if (!Number.isFinite(overall.tripCostLiquid)) overall.tripCostLiquid = 0;
              if (!Number.isFinite(overall.tripCostElectric)) overall.tripCostElectric = 0;
              if (!Number.isFinite(overall.tripDistanceLiquid)) overall.tripDistanceLiquid = 0;
              if (!Number.isFinite(overall.tripDistanceElectric)) overall.tripDistanceElectric = 0;
              if (!Number.isFinite(overall.tripCo2)) overall.tripCo2 = 0;
              if (!Number.isFinite(overall.tripNox)) overall.tripNox = 0;
          }
      } catch (e) { /* ignore */ }

      // Separate trip totals persistence to avoid accidental resets
      var tripTotals = {
          fuelUsedLiquid: overall.fuelUsedLiquid || 0,
          fuelUsedElectric: overall.fuelUsedElectric || 0,
          costLiquid: overall.tripCostLiquid || 0,
          costElectric: overall.tripCostElectric || 0,
          co2: overall.tripCo2 || 0,
          nox: overall.tripNox || 0
      };
      try {
          var savedTrip = JSON.parse(localStorage.getItem(TRIP_KEY));
          if (savedTrip) {
              if (Number.isFinite(savedTrip.fuelUsedLiquid)) tripTotals.fuelUsedLiquid = savedTrip.fuelUsedLiquid;
              if (Number.isFinite(savedTrip.fuelUsedElectric)) tripTotals.fuelUsedElectric = savedTrip.fuelUsedElectric;
              if (Number.isFinite(savedTrip.costLiquid)) tripTotals.costLiquid = savedTrip.costLiquid;
              if (Number.isFinite(savedTrip.costElectric)) tripTotals.costElectric = savedTrip.costElectric;
              if (Number.isFinite(savedTrip.co2)) tripTotals.co2 = savedTrip.co2;
              if (Number.isFinite(savedTrip.nox)) tripTotals.nox = savedTrip.nox;
          }
      } catch (e) { /* ignore */ }

      tripFuelUsedLiquid_l = tripTotals.fuelUsedLiquid;
      tripFuelUsedElectric_l = tripTotals.fuelUsedElectric;
      tripCostLiquid = tripTotals.costLiquid;
      tripCostElectric = tripTotals.costElectric;
      tripCo2_g = tripTotals.co2;
      tripNox_g = tripTotals.nox;
      tripDistanceLiquid_m = overall.tripDistanceLiquid || 0;
      tripDistanceElectric_m = overall.tripDistanceElectric || 0;

      overall.fuelUsedLiquid = tripFuelUsedLiquid_l;
      overall.fuelUsedElectric = tripFuelUsedElectric_l;
      overall.tripCostLiquid = tripCostLiquid;
      overall.tripCostElectric = tripCostElectric;
      overall.tripCo2 = tripCo2_g;
      overall.tripNox = tripNox_g;

      // helper to update trip-related scope values from persisted totals
      function applyTripTotals(mode) {
          var liquidMode = mode === 'imperial' ? 'imperial' : 'metric';
          var avgMode = mode === 'food' ? 'metric' : mode;
          var totalTripFuel = (overall.fuelUsedLiquid || 0) + (overall.fuelUsedElectric || 0);
          var totalTripDistance = overall.distance || 0;
          var tripAvg =
              avgConsumptionAlgorithm === 'direct'
                  ? calculateAverageConsumption(totalTripFuel, totalTripDistance)
                  : overall.queue && overall.queue.length > 0
                  ? calculateMedian(overall.queue)
                  : 0;
          var tripAvgCo2 =
              totalTripDistance > 0
                  ? (overall.tripCo2 || 0) / (totalTripDistance / 1000)
                  : 0;
          $scope.tripAvgL100km = formatConsumptionRate(tripAvg, avgMode, 1);
          $scope.tripAvgKmL = formatEfficiency(
              tripAvg > 0 ? 100 / tripAvg : Infinity,
              avgMode,
              2
          );
          $scope.tripAvgCO2 = formatCO2(tripAvgCo2, 0, avgMode);
          $scope.tripCo2Class = classifyCO2(tripAvgCo2);
          $scope.tripAvgHistory =
              overall.queue && overall.queue.length > 0
                  ? buildQueueGraphPoints(overall.queue, 100, 40)
                  : '';
          $scope.tripAvgKmLHistory =
              overall.queue && overall.queue.length > 0
                  ? buildQueueGraphPoints(
                      overall.queue.map(function (v) {
                          return v > 0 ? Math.min(100 / v, MAX_EFFICIENCY) : MAX_EFFICIENCY;
                      }),
                      100,
                      40
                  )
                  : '';
          var unitLabels = getUnitLabels(mode);
          var distLiquidUnit = convertDistanceToUnit(tripDistanceLiquid_m, mode);
          var distElectricUnit = convertDistanceToUnit(tripDistanceElectric_m, mode);
          var tripAvgCostLiquidVal =
              distLiquidUnit > 0 ? tripCostLiquid / distLiquidUnit : 0;
          var tripAvgCostElectricVal =
              distElectricUnit > 0 ? tripCostElectric / distElectricUnit : 0;
          $scope.tripFuelUsedLiquid = tripFuelUsedLiquid_l > 0
              ? formatVolume(tripFuelUsedLiquid_l, liquidMode, 2)
              : '';
          $scope.tripFuelUsedElectric = tripFuelUsedElectric_l > 0
              ? formatVolume(tripFuelUsedElectric_l, 'electric', 2)
              : '';
          $scope.tripAvgCostLiquid = distLiquidUnit > 0
              ? tripAvgCostLiquidVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripAvgCostElectric = distElectricUnit > 0
              ? tripAvgCostElectricVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripTotalCostLiquid = tripCostLiquid > 0
              ? tripCostLiquid.toFixed(2) + ' ' + $scope.currency
              : '';
          $scope.tripTotalCostElectric = tripCostElectric > 0
              ? tripCostElectric.toFixed(2) + ' ' + $scope.currency
              : '';
          $scope.tripTotalCO2 = tripCo2_g > 0 ? formatMass(tripCo2_g) : '';
          $scope.tripTotalNOx = tripNox_g > 0 ? formatMass(tripNox_g) : '';
          $scope.data8 = formatDistance(overall.distance || 0, avgMode, 1);
      }

      // initialise scope with persisted trip values so they survive game restarts
      applyTripTotals($scope.unitMode);
      refreshCostOutputs();

      function saveTripTotals() {
          tripTotals.fuelUsedLiquid = tripFuelUsedLiquid_l;
          tripTotals.fuelUsedElectric = tripFuelUsedElectric_l;
          tripTotals.costLiquid = tripCostLiquid;
          tripTotals.costElectric = tripCostElectric;
          tripTotals.co2 = tripCo2_g;
          tripTotals.nox = tripNox_g;
          try { localStorage.setItem(TRIP_KEY, JSON.stringify(tripTotals)); } catch (e) { /* ignore */ }
      }

        function saveOverall() {
            saveTripTotals();
            try { localStorage.setItem(OVERALL_KEY, JSON.stringify(overall)); } catch (e) { /* ignore */ }
        }

        function refreshCostOutputs() {
          var mode = getActiveUnitMode();
          var unitLabels = getUnitLabels(mode);
          var priceForMode =
            mode === 'electric'
              ? $scope.electricityPriceValue
              : $scope.liquidFuelPriceValue;
          updateCostPrice(unitLabels, priceForMode);
          if (mode === 'food') return;
          var fuelUsed_l = 0;
          if (startFuel_l !== null && previousFuel_l !== null) {
            fuelUsed_l = startFuel_l - previousFuel_l;
            if (fuelUsed_l < 0) fuelUsed_l = 0;
          }
          var fuelUsedUnit = convertVolumeToUnit(fuelUsed_l, mode);
          var totalCostVal = fuelUsedUnit * priceForMode;
          $scope.totalCost = totalCostVal.toFixed(2) + ' ' + $scope.currency;
          var avgLitersPerKm = (overall.previousAvgTrip || overall.previousAvg || 0) / 100;
          var avgVolPerDistUnit = convertVolumePerDistance(avgLitersPerKm, mode);
          var avgCostVal = avgVolPerDistUnit * priceForMode;
          $scope.avgCost =
            avgCostVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance;
          var distLiquidUnit = convertDistanceToUnit(tripDistanceLiquid_m, mode);
          var distElectricUnit = convertDistanceToUnit(tripDistanceElectric_m, mode);
          var tripAvgCostLiquidVal =
            distLiquidUnit > 0 ? tripCostLiquid / distLiquidUnit : 0;
          var tripAvgCostElectricVal =
            distElectricUnit > 0 ? tripCostElectric / distElectricUnit : 0;
          $scope.tripAvgCostLiquid =
            distLiquidUnit > 0
              ? tripAvgCostLiquidVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripAvgCostElectric =
            distElectricUnit > 0
              ? tripAvgCostElectricVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripTotalCostLiquid =
            tripCostLiquid.toFixed(2) + ' ' + $scope.currency;
          $scope.tripTotalCostElectric =
            tripCostElectric.toFixed(2) + ' ' + $scope.currency;
        }
        if (typeof module !== 'undefined') {
          module.exports.refreshCostOutputs = refreshCostOutputs;
        }

      // --------- Average history persistence (NEW) ----------
  var AVG_KEY = 'okFuelEconomyAvgHistory';
  var AVG_MAX_ENTRIES = 1000;

  var avgHistory = { queue: [] };
  try {
      var savedAvg = JSON.parse(localStorage.getItem(AVG_KEY));
      if (savedAvg && Array.isArray(savedAvg.queue)) {
          avgHistory = savedAvg;
      }
  } catch (e) { /* ignore */ }

  var speedAvg = { queue: [] };
  var avgRecent = { queue: [] };

      function saveAvgHistory() {
          try { localStorage.setItem(AVG_KEY, JSON.stringify(avgHistory)); } catch (e) { /* ignore */ }
      }

      // --------- Instant history persistence (NEW) ----------
      var INST_KEY = 'okFuelEconomyInstantHistory';
      var INST_EFF_KEY = 'okFuelEconomyInstantEffHistory';
      var INSTANT_MAX_ENTRIES = 1000;

      var instantHistory = { queue: [] };
      try {
          var savedInst = JSON.parse(localStorage.getItem(INST_KEY));
          if (savedInst && Array.isArray(savedInst.queue)) {
              instantHistory = savedInst;
          }
      } catch (e) { /* ignore */ }

      var instantEffHistory = { queue: [] };
      try {
          var savedInstEff = JSON.parse(localStorage.getItem(INST_EFF_KEY));
          if (savedInstEff && Array.isArray(savedInstEff.queue)) {
              instantEffHistory = savedInstEff;
          }
      } catch (e) { /* ignore */ }

      function saveInstantHistory() {
          try { localStorage.setItem(INST_KEY, JSON.stringify(instantHistory)); } catch (e) { /* ignore */ }
      }

      function saveInstantEffHistory() {
          try { localStorage.setItem(INST_EFF_KEY, JSON.stringify(instantEffHistory)); } catch (e) { /* ignore */ }
      }

      function resetInstantHistory() {
          instantHistory = { queue: [] };
          instantEffHistory = { queue: [] };
          saveInstantHistory();
          saveInstantEffHistory();
          $scope.instantHistory = '';
          $scope.instantKmLHistory = '';
      }

      function resetAvgHistory() {
          avgHistory = { queue: [] };
          saveAvgHistory();
          $scope.avgHistory = '';
          $scope.avgKmLHistory = '';
          speedAvg = { queue: [] };
          avgRecent = { queue: [] };
      }

      function hardReset(preserveTripFuel) {
        distance_m = 0;
        lastDistance_m = 0;
        lastTrip_m = 0;
        startFuel_l = null;
        previousFuel_l = null;
        lastCapacity_l = null;
        lastFuelFlow_lps = 0;
        idleFuelFlow_lps = 0;
        idleRpm = 0;
        lastThrottle = 0;
        var resetMode = getActiveUnitMode();
        $scope.avgL100km = formatConsumptionRate(0, resetMode, 1);
        $scope.avgKmL = formatEfficiency(0, resetMode, 2);
        resetInstantHistory();
        resetAvgHistory();
        if (!preserveTripFuel) {
          overall.previousAvg = 0;
          overall.previousAvgTrip = 0;
          tripFuelUsedLiquid_l = 0;
          tripFuelUsedElectric_l = 0;
          tripCostLiquid = 0;
          tripCostElectric = 0;
          tripDistanceLiquid_m = 0;
          tripDistanceElectric_m = 0;
          overall.queue = [];
          overall.co2Queue = [];
          overall.distance = 0;
          overall.fuelUsedLiquid = 0;
          overall.fuelUsedElectric = 0;
          overall.tripCostLiquid = 0;
          overall.tripCostElectric = 0;
          overall.tripDistanceLiquid = 0;
          overall.tripDistanceElectric = 0;
          $scope.tripFuelUsedLiquid = '';
          $scope.tripFuelUsedElectric = '';
          $scope.tripTotalCostLiquid = '';
          $scope.tripTotalCostElectric = '';
        }
        saveOverall();
        lastTime_ms = performance.now();
        $scope.vehicleNameStr = "";
        engineWasRunning = false;
        speedAvg = { queue: [] };
      }

      function resetOnFootOutputs() {
        hardReset(true);
        resetFoodSimulation();
        foodFuel_kcal = FOOD_CAPACITY_KCAL;
        var mode = 'food';
        var labels = getUnitLabels(mode);
        $scope.data1 = formatDistance(0, mode, 1);
        $scope.data6 = formatDistance(0, mode, 1);
        $scope.fuelUsed = formatVolume(0, mode, 2);
        $scope.fuelLeft = formatVolume(0, mode, 2);
        $scope.fuelCap = formatVolume(0, mode, 1);
        $scope.avgL100km = formatConsumptionRate(0, mode, 1);
        $scope.avgKmL = formatEfficiency(0, mode, 2);
        $scope.avgCO2 = formatCO2(0, 0, mode);
        $scope.avgCo2Class = classifyCO2(0);
        $scope.avgCo2Compliant = false;
        $scope.data4 = formatDistance(0, mode, 0);
        $scope.instantLph = formatFlow(0, mode, 1);
        $scope.instantL100km = formatConsumptionRate(0, mode, 1);
        $scope.instantKmL = formatEfficiency(0, mode, 2);
        $scope.instantCO2 = formatCO2(0, 0, mode);
        $scope.co2Class = classifyCO2(0);
        $scope.totalCost = '0.00 ' + $scope.currency;
        $scope.avgCost =
          '0.00 ' + $scope.currency + '/' + labels.distance;
        applyTripTotals(mode);
        refreshCostOutputs();
      }

      function resetVehicleOutputs(mode) {
        hardReset(true);
        var labels = getUnitLabels(mode);
        $scope.data1 = formatDistance(0, mode, 1);
        $scope.fuelUsed = formatVolume(0, mode, 2);
        $scope.fuelLeft = formatVolume(0, mode, 2);
        $scope.fuelCap = formatVolume(0, mode, 1);
        $scope.avgL100km = formatConsumptionRate(0, mode, 1);
        $scope.avgKmL = formatEfficiency(0, mode, 2);
        $scope.avgCO2 = formatCO2(0, 0, mode);
        $scope.avgCo2Class = classifyCO2(0);
        $scope.avgCo2Compliant = false;
        $scope.data4 = formatDistance(0, mode, 0);
        $scope.instantLph = formatFlow(0, mode, 1);
        $scope.instantL100km = formatConsumptionRate(0, mode, 1);
        $scope.instantKmL = formatEfficiency(0, mode, 2);
        $scope.instantCO2 = formatCO2(0, 0, mode);
        $scope.co2Class = classifyCO2(0);
        $scope.totalCost = '0.00 ' + $scope.currency;
        $scope.avgCost =
          '0.00 ' + $scope.currency + '/' + labels.distance;
        applyTripTotals(mode);
        refreshCostOutputs();
      }

      $scope.reset = function () {
        $log.debug('<ok-fuel-economy> manual reset');
        hardReset(true);
        applyTripTotals(getActiveUnitMode());
        refreshCostOutputs();
      };

      // reset overall včetně vzdálenosti
      $scope.resetOverall = function () {
          $log.debug('<ok-fuel-economy> manual reset overall');
          overall = { queue: [], co2Queue: [], distance: 0, fuelUsedLiquid: 0, fuelUsedElectric: 0, tripCostLiquid: 0, tripCostElectric: 0, tripDistanceLiquid: 0, tripDistanceElectric: 0, tripCo2: 0, tripNox: 0 };
          avgHistory = { queue: [] };
          resetInstantHistory();
          tripFuelUsedLiquid_l = 0;
          tripFuelUsedElectric_l = 0;
          tripCostLiquid = 0;
          tripCostElectric = 0;
          tripDistanceLiquid_m = 0;
          tripDistanceElectric_m = 0;
          tripCo2_g = 0;
          tripNox_g = 0;
          tripTotals.co2 = 0;
          tripTotals.nox = 0;
          var resetMode = getActiveUnitMode();
          $scope.tripAvgL100km = formatConsumptionRate(0, resetMode, 1);
          $scope.tripAvgKmL = formatEfficiency(Infinity, resetMode, 2);
          $scope.tripAvgCO2 = formatCO2(0, 0, resetMode);
          $scope.tripCo2Class = classifyCO2(0);
          $scope.tripTotalCO2 = '';
          $scope.tripTotalNOx = '';
          $scope.tripAvgCostLiquid = '';
          $scope.tripAvgCostElectric = '';
          $scope.tripTotalCostLiquid = '';
          $scope.tripTotalCostElectric = '';
          $scope.tripFuelUsedLiquid = '';
          $scope.tripFuelUsedElectric = '';
          $scope.data6 = formatDistance(0, resetMode, 1); // reset trip
          $scope.tripAvgHistory = '';
          $scope.tripAvgKmLHistory = '';
          $scope.avgHistory = '';
          $scope.avgKmLHistory = '';
          saveAvgHistory();
          saveOverall();
      };

      $scope.$on('VehicleFocusChanged', function () {
        $log.debug('<ok-fuel-economy> vehicle changed -> reset trip');
        resetFuelGaugeMotion();
        resetVehicleOutputs(getActiveUnitMode());
        manualUnit = false;
        lastFuelType = '';
        $scope.fuelType = 'None';
        fetchFuelType();
      });

      function sendWebData() {
        if ($scope.webEndpointRunning && bngApi && typeof bngApi.engineLua === 'function') {
          var mergedOrder = mergeRowOrder(rowOrder);
          rowOrder = mergedOrder.slice();
          var payload = {
            distanceMeasured: extractValueUnit($scope.data1),
            distanceEcu: extractValueUnit($scope.data6),
            fuelUsed: extractValueUnit($scope.fuelUsed),
            fuelLeft: extractValueUnit($scope.fuelLeft),
            fuelCap: extractValueUnit($scope.fuelCap),
            avgL100km: extractValueUnit($scope.avgL100km),
            avgKmL: extractValueUnit($scope.avgKmL),
            range: extractValueUnit($scope.data4),
            instantLph: extractValueUnit($scope.instantLph),
            instantL100km: extractValueUnit($scope.instantL100km),
            instantKmL: extractValueUnit($scope.instantKmL),
            instantCO2: extractValueUnit($scope.instantCO2),
            tripAvgL100km: extractValueUnit($scope.tripAvgL100km),
            tripAvgKmL: extractValueUnit($scope.tripAvgKmL),
            avgCO2: extractValueUnit($scope.avgCO2),
            avgCo2Class: $scope.avgCo2Class,
            tripAvgCO2: extractValueUnit($scope.tripAvgCO2),
            tripCo2Class: $scope.tripCo2Class,
            costPrice: extractValueUnit($scope.costPrice),
            avgCost: extractValueUnit($scope.avgCost),
            totalCost: extractValueUnit($scope.totalCost),
            tripAvgCostLiquid: extractValueUnit($scope.tripAvgCostLiquid),
            tripAvgCostElectric: extractValueUnit($scope.tripAvgCostElectric),
            tripTotalCostLiquid: extractValueUnit($scope.tripTotalCostLiquid),
            tripTotalCostElectric: extractValueUnit($scope.tripTotalCostElectric),
            tripFuelUsedLiquid: extractValueUnit($scope.tripFuelUsedLiquid),
            tripFuelUsedElectric: extractValueUnit($scope.tripFuelUsedElectric),
            tripTotalCO2: extractValueUnit($scope.tripTotalCO2),
            tripTotalNOx: extractValueUnit($scope.tripTotalNOx),
            tripDistance: extractValueUnit($scope.data8),
            tripRange: extractValueUnit($scope.data9),
            fuelGaugePercent: $scope.fuelGaugeAvailable
              ? $scope.fuelGaugePercent
              : null,
            fuelGaugeType: $scope.fuelGaugeIsElectric ? 'electric' : 'liquid',
            vehicleName: $scope.vehicleNameStr,
            fuelType: $scope.fuelType,
            gameStatus: $scope.gamePaused ? 'paused' : 'running',
            gameIsPaused: $scope.gamePaused ? 1 : 0,
            settings: {
              visible: fullVisible,
              compactVisible: compactVisible,
              displayMode: $scope.displayMode,
              rowOrder: mergedOrder.length ? mergedOrder : null,
              useCustomStyles: $scope.useCustomStyles,
              unitMode: $scope.unitMode
            }
          };
          bngApi.engineLua('extensions.okWebServer.setData(' + JSON.stringify(JSON.stringify(payload)) + ')');
        }
      }

      $scope.$on('streamsUpdate', function (event, streams) {
        $scope.$evalAsync(function () {
          var pausedChanged = false;
          if (streams.okGameState && typeof streams.okGameState.paused !== 'undefined') {
            pausedChanged = updateGamePausedState(streams.okGameState.paused);
          }
          if ($scope.gamePaused) {
            lastTime_ms = performance.now();
            if (!pausedChanged) {
              sendWebData();
            }
            return;
          }
          if ($scope.fuelType === 'Food') {
            fetchFuelType();
            if (!streams.electrics) return;
            var now_ms = performance.now();
            var dt = Math.max(0, (now_ms - lastTime_ms) / 1000);
            lastTime_ms = now_ms;
            var speed_mps = resolveSpeed(
              streams.electrics.wheelspeed,
              streams.electrics.airspeed,
              EPS_SPEED
            );
            var deltaDistance = speed_mps * dt;
            distance_m += deltaDistance;
            // Record resolved speed with timestamp for EU compliance window.
            speedAvg.queue.push({ speed: Math.abs(speed_mps), time: now_ms });
            while (
              speedAvg.queue.length > 0 &&
              now_ms - speedAvg.queue[0].time > EU_SPEED_WINDOW_MS
            ) {
              speedAvg.queue.shift();
            }
            var res = simulateFood(speed_mps, dt, foodFuel_kcal, now_ms / 1000);
            foodFuel_kcal = res.remaining;
            var mode = 'food';
            updateFuelGauge(
              foodFuel_kcal,
              FOOD_CAPACITY_KCAL,
              mode,
              speed_mps,
              dt,
              now_ms
            );
            var labels = getUnitLabels(mode);
            var price = $scope.liquidFuelPriceValue || 0;
            updateCostPrice(labels, price);
            var used_kcal = FOOD_CAPACITY_KCAL - foodFuel_kcal;
            $scope.data1 = formatDistance(distance_m, mode, 1);
            $scope.data6 = formatDistance(streams.electrics.trip || 0, mode, 1);
            $scope.fuelUsed = formatVolume(used_kcal, mode, 2);
            $scope.fuelLeft = formatVolume(foodFuel_kcal, mode, 2);
            $scope.fuelCap = formatVolume(FOOD_CAPACITY_KCAL, mode, 1);
            $scope.instantLph = formatFlow(res.rate, mode, 1);
            $scope.instantL100km = formatConsumptionRate(res.instPer100km, mode, 1);
            $scope.instantKmL = formatEfficiency(res.efficiency, mode, 2);
            $scope.avgL100km = formatConsumptionRate(res.instPer100km, mode, 1);
            $scope.avgKmL = formatEfficiency(res.efficiency, mode, 2);
            $scope.avgCO2 = formatCO2(0, 0, mode);
            $scope.avgCo2Class = classifyCO2(0);
            var avgSpeed_kph =
              speedAvg.queue.length > 0
                ? calculateAverage(
                    speedAvg.queue.map(function (s) {
                      return s.speed;
                    })
                  ) * 3.6
                : 0;
            var topSpeed_kph =
              (speedAvg.queue.length > 0
                ? Math.max.apply(
                    null,
                    speedAvg.queue.map(function (s) {
                      return s.speed;
                    })
                  )
                : 0) * 3.6;
            var topSpeedValid = topSpeed_kph <= 120;
            $scope.avgCo2Compliant =
              distance_m > 0 &&
              avgSpeed_kph >= 18 &&
              avgSpeed_kph <= 65 &&
              topSpeedValid;
            $scope.data4 = formatDistance(Infinity, mode, 0);
            $scope.totalCost = (used_kcal * price).toFixed(2) + ' ' + $scope.currency;
            $scope.avgCost =
              ((res.instPer100km / 100) * price).toFixed(2) +
              ' ' +
              $scope.currency +
              '/' +
              labels.distance;
            $scope.instantCO2 = formatCO2(0, 0, mode);
            $scope.co2Class = classifyCO2(0);
            updateFoodHistories(
              $scope,
              res,
              now_ms,
              instantHistory,
              instantEffHistory,
              avgHistory,
              saveInstantHistory,
              saveInstantEffHistory,
              saveAvgHistory,
              INSTANT_MAX_ENTRIES,
              AVG_MAX_ENTRIES,
              MAX_EFFICIENCY
            );
            lastDistance_m = distance_m;
            sendWebData();
            return;
          }
          if (!streams.engineInfo || !streams.electrics) return;
          if (!lastFuelType) fetchFuelType();

          var now_ms = performance.now();
          var dt = Math.max(0, (now_ms - lastTime_ms) / 1000);
          lastTime_ms = now_ms;

          var speed_mps = resolveSpeed(
            streams.electrics.wheelspeed,
            streams.electrics.airspeed,
            EPS_SPEED
          );
          var deltaDistance = speed_mps * dt;
          // Track speeds over a time window for EU compliance.
          speedAvg.queue.push({ speed: Math.abs(speed_mps), time: now_ms });
          while (
            speedAvg.queue.length > 0 &&
            now_ms - speedAvg.queue[0].time > EU_SPEED_WINDOW_MS
          ) {
            speedAvg.queue.shift();
          }
          var trip_m = streams.electrics.trip || 0;
          if (trip_m < lastTrip_m) {
            // Vehicle reset – clear per-run accumulators but keep trip stats.
            resetVehicleOutputs(getActiveUnitMode());
          }
          lastTrip_m = trip_m;

          var currentFuel_l = streams.engineInfo[11];
          var capacity_l = streams.engineInfo[12];
          var throttle = streams.electrics.throttle_input || 0;
          var engineTemp_c = streams.engineInfo[13] || 0;
          var n2oActive = !!(streams.electrics && streams.electrics.n2oActive);
          var engineRunning = isEngineRunning(streams.electrics, streams.engineInfo);
          var rpmTacho = normalizeRpm(
            streams.electrics.rpmTacho || 0,
            engineRunning
          );
          if (!engineRunning && engineWasRunning) {
            resetVehicleOutputs(getActiveUnitMode());
          }
          engineWasRunning = engineRunning;
          if (Number.isFinite(currentFuel_l) && Number.isFinite(capacity_l)) {
            var gaugeFuelLevel = currentFuel_l;
            if (
              gaugeFuelLevel <= 0 &&
              Number.isFinite(previousFuel_l) &&
              previousFuel_l > 0.1
            ) {
              gaugeFuelLevel = previousFuel_l;
            }
            updateFuelGauge(
              gaugeFuelLevel,
              capacity_l,
              getActiveUnitMode(),
              speed_mps,
              dt,
              now_ms
            );
          }
          if (!engineRunning && rpmTacho < MIN_RPM_RUNNING) {
            resetVehicleOutputs(getActiveUnitMode());
            idleFuelFlow_lps = 0;
            idleRpm = 0;
            lastFuelFlow_lps = 0;
            startFuel_l = currentFuel_l;
            previousFuel_l = currentFuel_l;
            return;
          }

          if (!Number.isFinite(currentFuel_l) || !Number.isFinite(capacity_l)) return;

          if (lastCapacity_l !== null && capacity_l !== lastCapacity_l) {
            $log.debug('<ok-fuel-economy> capacity changed -> reset trip');
            resetVehicleOutputs(getActiveUnitMode());
          }
          lastCapacity_l = capacity_l;

          if (startFuel_l === null) {
            startFuel_l = currentFuel_l;
            distance_m = 0;
          }
          if (previousFuel_l === null) {
            previousFuel_l = currentFuel_l;
            distance_m = 0;
          }

          if (currentFuel_l <= 0 && previousFuel_l > 0.1) {
            currentFuel_l = previousFuel_l;
          }

          var fuel_used_l = startFuel_l - currentFuel_l;
          if (fuel_used_l >= capacity_l || fuel_used_l < 0) {
            // Fuel level jumped (vehicle reset or refuel). Preserve trip totals
            // and only reset the per-run accumulators.
            resetVehicleOutputs(getActiveUnitMode());
            startFuel_l = currentFuel_l;
            previousFuel_l = currentFuel_l;
            fuel_used_l = 0;
            distance_m = 0;
          }

          if (engineRunning) {
            var deltaTripFuel = previousFuel_l - currentFuel_l;
            if (Math.abs(deltaTripFuel) < capacity_l) {
              var deltaFuelUnit = convertVolumeToUnit(deltaTripFuel, $scope.unitMode);
              if ($scope.unitMode === 'electric') {
                tripFuelUsedElectric_l += deltaTripFuel;
                overall.fuelUsedElectric = tripFuelUsedElectric_l;
                tripCostElectric += deltaFuelUnit * $scope.electricityPriceValue;
                var electricDelta = Math.max(0, deltaTripFuel);
                var co2Factor = calculateCO2Factor(
                  'Electricity',
                  engineTemp_c,
                  n2oActive,
                  true
                );
                var noxFactor = calculateNOxFactor(
                  'Electricity',
                  engineTemp_c,
                  n2oActive,
                  true
                );
                tripCo2_g += electricDelta * co2Factor;
                tripNox_g += electricDelta * noxFactor;
              } else if (deltaTripFuel > 0) {
                tripFuelUsedLiquid_l += deltaTripFuel;
                overall.fuelUsedLiquid = tripFuelUsedLiquid_l;
                tripCostLiquid += deltaFuelUnit * $scope.liquidFuelPriceValue;
                var co2Factor = calculateCO2Factor(
                  $scope.fuelType,
                  engineTemp_c,
                  n2oActive,
                  false
                );
                var noxFactor = calculateNOxFactor(
                  $scope.fuelType,
                  engineTemp_c,
                  n2oActive,
                  false
                );
                tripCo2_g += deltaTripFuel * co2Factor;
                tripNox_g += deltaTripFuel * noxFactor;
              }
              overall.tripCo2 = tripCo2_g;
              overall.tripNox = tripNox_g;
            }
            if (speed_mps > EPS_SPEED) {
              if ($scope.unitMode === 'electric') {
                tripDistanceElectric_m += deltaDistance;
              } else {
                tripDistanceLiquid_m += deltaDistance;
              }
            }
            overall.tripCostLiquid = tripCostLiquid;
            overall.tripCostElectric = tripCostElectric;
            overall.tripDistanceLiquid = tripDistanceLiquid_m;
            overall.tripDistanceElectric = tripDistanceElectric_m;
            if (now_ms - (overall.lastCostSaveTime || 0) >= 100) {
              saveOverall();
              overall.lastCostSaveTime = now_ms;
            }
          }

          if (distance_m === 0 && lastDistance_m > 0) {
            resetAvgHistory();
          }

          distance_m += deltaDistance;

          if (throttle <= 0.05 && lastThrottle > 0.05) {
            previousFuel_l = currentFuel_l;
          }
          var rawFuelFlow_lps = calculateFuelFlow(currentFuel_l, previousFuel_l, dt);
          rpmTacho = normalizeRpm(
            streams.electrics.rpmTacho || 0,
            engineRunning
          );
          if (
            $scope.unitMode !== 'electric' &&
            throttle <= 0.05 &&
            rawFuelFlow_lps > 0
          ) {
            idleFuelFlow_lps =
              idleFuelFlow_lps > 0
                ? Math.min(idleFuelFlow_lps, rawFuelFlow_lps)
                : rawFuelFlow_lps;
            idleRpm = idleRpm > 0 ? Math.min(idleRpm, rpmTacho) : rpmTacho;
          }
          var fuelFlow_lps = smoothFuelFlow(
            rawFuelFlow_lps,
            speed_mps,
            throttle,
            lastFuelFlow_lps,
            idleFuelFlow_lps,
            idleRpm,
            rpmTacho,
            EPS_SPEED,
            $scope.unitMode === 'electric'
          );
          var sampleValid =
            (engineRunning || rpmTacho >= MIN_RPM_RUNNING) &&
            ($scope.unitMode === 'electric' || fuelFlow_lps >= 0);
          if (!sampleValid) {
            fuelFlow_lps = 0;
            lastFuelFlow_lps = 0;
          } else {
            lastFuelFlow_lps = fuelFlow_lps;
          }
          previousFuel_l = currentFuel_l;
          lastThrottle = throttle;

          var inst_l_per_h = sampleValid ? fuelFlow_lps * 3600 : 0;
          var inst_l_per_100km = sampleValid
            ? calculateInstantConsumption(
                fuelFlow_lps,
                speed_mps,
                $scope.unitMode === 'electric'
              )
            : 0;
          var eff =
            Number.isFinite(inst_l_per_100km) && inst_l_per_100km > 0
              ? 100 / inst_l_per_100km
              : Math.abs(speed_mps) <= EPS_SPEED
              ? 0
              : MAX_EFFICIENCY;
          eff = Math.min(eff, MAX_EFFICIENCY);
          if (now_ms - lastInstantUpdate_ms >= INSTANT_UPDATE_INTERVAL) {
            $scope.instantLph = formatFlow(inst_l_per_h, $scope.unitMode, 1);
            $scope.instantL100km = formatConsumptionRate(
              inst_l_per_100km,
              $scope.unitMode,
              1
            );
            $scope.instantKmL = formatEfficiency(eff, $scope.unitMode, 2);
            var co2_val = calculateCO2gPerKm(
              inst_l_per_100km,
              $scope.fuelType,
              engineTemp_c,
              n2oActive,
              $scope.unitMode === 'electric'
            );
            $scope.instantCO2 = formatCO2(co2_val, 0, $scope.unitMode);
            $scope.co2Class = classifyCO2(co2_val);
            lastInstantUpdate_ms = now_ms;
          }

          var avgSpeed_kph =
            speedAvg.queue.length > 0
              ? calculateAverage(
                  speedAvg.queue.map(function (s) {
                    return s.speed;
                  })
                ) * 3.6
              : 0;
          var topSpeed_kph =
            (speedAvg.queue.length > 0
              ? Math.max.apply(
                  null,
                  speedAvg.queue.map(function (s) {
                    return s.speed;
                  })
                )
              : 0) * 3.6;
          var topSpeedValid = topSpeed_kph <= 120;
          $scope.avgCo2Compliant =
            distance_m > 0 &&
            avgSpeed_kph >= 18 &&
            avgSpeed_kph <= 65 &&
            topSpeedValid;

          if (!engineRunning && initialized) {
            previousFuel_l = currentFuel_l;
            lastThrottle = throttle;
            return;
          }

          if (sampleValid) {
            instantHistory.queue.push(inst_l_per_h);
            trimQueue(instantHistory.queue, INSTANT_MAX_ENTRIES);
            $scope.instantHistory = buildQueueGraphPoints(instantHistory.queue, 100, 40);
            instantEffHistory.queue.push(Number.isFinite(eff) ? eff : MAX_EFFICIENCY);
            trimQueue(instantEffHistory.queue, INSTANT_MAX_ENTRIES);
            $scope.instantKmLHistory = buildQueueGraphPoints(instantEffHistory.queue, 100, 40);
            if (!instantHistory.lastSaveTime) instantHistory.lastSaveTime = 0;
            if (now_ms - instantHistory.lastSaveTime >= 100) {
              saveInstantHistory();
              instantHistory.lastSaveTime = now_ms;
            }
            if (!instantEffHistory.lastSaveTime) instantEffHistory.lastSaveTime = 0;
            if (now_ms - instantEffHistory.lastSaveTime >= 100) {
              saveInstantEffHistory();
              instantEffHistory.lastSaveTime = now_ms;
            }
          } else {
            resetInstantHistory();
          }

          var avg_l_per_100km_ok;
          if (avgConsumptionAlgorithm === 'direct') {
            avg_l_per_100km_ok = calculateAverageConsumption(
              fuel_used_l,
              distance_m
            );
          } else {
            avg_l_per_100km_ok = resolveAverageConsumption(
              sampleValid,
              inst_l_per_100km,
              avgRecent,
              AVG_MAX_ENTRIES,
              $scope.unitMode === 'electric'
            );
          }
          var avgMax =
            $scope.unitMode === 'electric'
              ? MAX_ELECTRIC_CONSUMPTION
              : MAX_CONSUMPTION;
          if (!Number.isFinite(avg_l_per_100km_ok)) {
            avg_l_per_100km_ok = 0;
          } else if (avg_l_per_100km_ok > avgMax) {
            avg_l_per_100km_ok =
              avgConsumptionAlgorithm === 'direct' ? avgMax : 0;
          }
          var avgCo2Val = calculateCO2gPerKm(
            avg_l_per_100km_ok,
            $scope.fuelType,
            engineTemp_c,
            n2oActive,
            $scope.unitMode === 'electric'
          );

          // ---------- Overall update (NEW) ----------
          if (sampleValid) {
            overall.queue.push(avg_l_per_100km_ok);
            trimQueue(overall.queue, MAX_ENTRIES);
            overall.co2Queue.push(avgCo2Val);
            trimQueue(overall.co2Queue, MAX_ENTRIES);

            if (speed_mps > EPS_SPEED) {
              overall.distance = (overall.distance || 0) + deltaDistance;
            }

            overall.previousAvg = avg_l_per_100km_ok;
            var totalTripFuelNow =
              (overall.fuelUsedLiquid || 0) + (overall.fuelUsedElectric || 0);
            var totalTripDistanceNow = overall.distance || 0;
            overall.previousAvgTrip =
              avgConsumptionAlgorithm === 'direct'
                ? calculateAverageConsumption(
                    totalTripFuelNow,
                    totalTripDistanceNow
                  )
                : avg_l_per_100km_ok;

            if (!overall.lastSaveTime) overall.lastSaveTime = 0;
            var now = performance.now();
            if (now - overall.lastSaveTime >= 100) {
              saveOverall();
              overall.lastSaveTime = now;
            }
          }

          var totalTripFuel =
            (overall.fuelUsedLiquid || 0) + (overall.fuelUsedElectric || 0);
          var totalTripDistance = overall.distance || 0;

          // Use the median of the recorded averages for trip stats and graphs
          var overall_median =
            avgConsumptionAlgorithm === 'direct'
              ? calculateAverageConsumption(totalTripFuel, totalTripDistance)
              : calculateMedian(overall.queue);
          var tripAvgCo2Val =
            totalTripDistance > 0
              ? (overall.tripCo2 || 0) / (totalTripDistance / 1000)
              : 0;
          $scope.tripAvgHistory = buildQueueGraphPoints(overall.queue, 100, 40);
          $scope.tripAvgKmLHistory = buildQueueGraphPoints(
            overall.queue.map(function (v) {
              return v > 0 ? Math.min(100 / v, MAX_EFFICIENCY) : MAX_EFFICIENCY;
            }),
            100,
            40
          );

          // ---------- Average Consumption ----------
          if (sampleValid) {
            avgHistory.queue.push(avg_l_per_100km_ok);
            trimQueue(avgHistory.queue, AVG_MAX_ENTRIES);
            $scope.avgHistory = buildQueueGraphPoints(avgHistory.queue, 100, 40);
            $scope.avgKmLHistory = buildQueueGraphPoints(
              avgHistory.queue.map(function (v) {
                return v > 0 ? Math.min(100 / v, MAX_EFFICIENCY) : MAX_EFFICIENCY;
              }),
              100,
              40
            );
            if (!avgHistory.lastSaveTime) avgHistory.lastSaveTime = 0;
            if (now_ms - avgHistory.lastSaveTime >= 100) {
              saveAvgHistory();
              avgHistory.lastSaveTime = now_ms;
            }
            // Record the resolved speed (airspeed or wheelspeed) for EU compliance checks.
            // (handled globally above)
          } else {
            avgHistory = { queue: [] };
            $scope.avgHistory = '';
            $scope.avgKmLHistory = '';
          }

          var mode = getActiveUnitMode();
          var rangeVal = calculateRange(currentFuel_l, avg_l_per_100km_ok, speed_mps, EPS_SPEED);
          var rangeStr = Number.isFinite(rangeVal)
                         ? formatDistance(rangeVal, mode, 0)
                         : 'Infinity';

          var rangeOverallMedianVal = calculateRange(currentFuel_l, overall_median, speed_mps, EPS_SPEED);
          var rangeOverallMedianStr = Number.isFinite(rangeOverallMedianVal)
                         ? formatDistance(rangeOverallMedianVal, mode, 0)
                         : 'Infinity';

          var unitLabels = getUnitLabels(mode);
          var priceForMode =
            mode === 'electric'
              ? $scope.electricityPriceValue
              : $scope.liquidFuelPriceValue;
          updateCostPrice(unitLabels, priceForMode);

          var fuelUsedUnit = convertVolumeToUnit(fuel_used_l, mode);
          var totalCostVal = fuelUsedUnit * priceForMode;
          $scope.totalCost = totalCostVal.toFixed(2) + ' ' + $scope.currency;

          var avgLitersPerKm = avg_l_per_100km_ok / 100;
          var avgVolPerDistUnit = convertVolumePerDistance(avgLitersPerKm, mode);
          var avgCostVal = avgVolPerDistUnit * priceForMode;
          $scope.avgCost =
            avgCostVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance;

          var distLiquidUnit = convertDistanceToUnit(tripDistanceLiquid_m, mode);
          var distElectricUnit = convertDistanceToUnit(tripDistanceElectric_m, mode);
          var tripAvgCostLiquidVal =
            distLiquidUnit > 0 ? tripCostLiquid / distLiquidUnit : 0;
          var tripAvgCostElectricVal =
            distElectricUnit > 0 ? tripCostElectric / distElectricUnit : 0;
          $scope.tripAvgCostLiquid =
            distLiquidUnit > 0
              ? tripAvgCostLiquidVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripAvgCostElectric =
            distElectricUnit > 0
              ? tripAvgCostElectricVal.toFixed(2) + ' ' + $scope.currency + '/' + unitLabels.distance
              : '';
          $scope.tripTotalCostLiquid =
            tripCostLiquid.toFixed(2) + ' ' + $scope.currency;
          $scope.tripTotalCostElectric =
            tripCostElectric.toFixed(2) + ' ' + $scope.currency;
          var liquidUnitMode = mode === 'imperial' ? 'imperial' : 'metric';
          $scope.tripFuelUsedLiquid = formatVolume(
            tripFuelUsedLiquid_l,
            liquidUnitMode,
            2
          );
          $scope.tripFuelUsedElectric = formatVolume(
            tripFuelUsedElectric_l,
            'electric',
            2
          );

          $scope.data1 = formatDistance(distance_m, mode, 1);
          $scope.fuelUsed = formatVolume(fuel_used_l, mode, 2);
          $scope.fuelLeft = formatVolume(currentFuel_l, mode, 2);
          $scope.fuelCap = formatVolume(capacity_l, mode, 1);
          $scope.avgL100km = formatConsumptionRate(avg_l_per_100km_ok, mode, 1);
          $scope.avgKmL = formatEfficiency(
            avg_l_per_100km_ok > 0 ? 100 / avg_l_per_100km_ok : Infinity,
            mode,
            2
          );
          $scope.avgCO2 = formatCO2(avgCo2Val, 0, mode);
          $scope.avgCo2Class = classifyCO2(avgCo2Val);
          $scope.data4 = rangeStr;
          $scope.data6 = formatDistance(trip_m, mode, 1);
          $scope.tripAvgL100km = formatConsumptionRate(overall_median, mode, 1);
          $scope.tripAvgKmL = formatEfficiency(
            overall_median > 0 ? 100 / overall_median : Infinity,
            mode,
            2
          );
          $scope.tripAvgCO2 = formatCO2(tripAvgCo2Val, 0, mode);
          $scope.tripCo2Class = classifyCO2(tripAvgCo2Val);
          $scope.tripTotalCO2 = tripCo2_g > 0 ? formatMass(tripCo2_g) : '';
          $scope.tripTotalNOx = tripNox_g > 0 ? formatMass(tripNox_g) : '';
          $scope.data8 = formatDistance(overall.distance, mode, 1);
          $scope.data9 = rangeOverallMedianStr;
          $scope.vehicleNameStr = bngApi.engineLua("be:getPlayerVehicle(0)");

          sendWebData();

          lastDistance_m = distance_m;
          initialized = true;
        });
      });
    }]
  };
}]);
