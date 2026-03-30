const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 5500;
const REFRESH_INTERVAL_MS = 60 * 1000;
const DATA_CACHE_TTL_MS = 10 * 60 * 1000;

const dataCache = {
  value: null,
  fetchedAt: 0
};

function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

async function fetchLatestMilitarySpend(countryCode) {
  const url = `https://api.worldbank.org/v2/country/${countryCode}/indicator/MS.MIL.XPND.CD?format=json&per_page=70`;
  const response = await fetch(url, { headers: { Accept: "application/json" } });

  if (!response.ok) {
    throw new Error(`World Bank request failed for ${countryCode}`);
  }

  const payload = await response.json();
  const rows = Array.isArray(payload) ? payload[1] : [];
  if (!Array.isArray(rows)) {
    throw new Error(`Unexpected World Bank payload for ${countryCode}`);
  }

  const latest = rows.find((row) => row && typeof row.value === "number");
  if (!latest) {
    return null;
  }

  return {
    countryCode,
    year: Number(latest.date),
    usd: latest.value
  };
}

async function fetchUsdFx() {
  const exchangeRateHost = async () => {
    const response = await fetch("https://api.exchangerate.host/latest?base=USD&symbols=ILS,IRR", {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error("exchangerate.host failed");
    }

    const payload = await response.json();
    const rates = payload && payload.rates ? payload.rates : {};

    return {
      base: "USD",
      ils: numberOrNull(rates.ILS),
      irr: numberOrNull(rates.IRR),
      date: typeof payload.date === "string" ? payload.date : null,
      provider: "exchangerate.host"
    };
  };

  const openExchangeRates = async () => {
    const response = await fetch("https://open.er-api.com/v6/latest/USD", {
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      throw new Error("open.er-api.com failed");
    }

    const payload = await response.json();
    const rates = payload && payload.rates ? payload.rates : {};

    return {
      base: "USD",
      ils: numberOrNull(rates.ILS),
      irr: numberOrNull(rates.IRR),
      date: typeof payload.time_last_update_utc === "string" ? payload.time_last_update_utc : null,
      provider: "open.er-api.com"
    };
  };

  const candidates = [];

  try {
    candidates.push(await exchangeRateHost());
  } catch {
    // Fall through to secondary source.
  }

  try {
    candidates.push(await openExchangeRates());
  } catch {
    // Intentionally ignored so we can evaluate what data is available.
  }

  const best = candidates.find((item) => item && (item.ils !== null || item.irr !== null));
  if (best) {
    return best;
  }

  throw new Error("No exchange rate source returned USD pairs");
}

function computeBaselineModel(israelSpendUsd) {
  if (!israelSpendUsd || israelSpendUsd <= 0) {
    return {
      dailyBurnUsd: 0,
      annualSharePercent: 0,
      assumptions: {
        operationShare: 0.28,
        missionIntensity: 1.0,
        defensePerDay: 180,
        defenseUnitCostUsd: 50000,
        sortiePerDay: 75,
        sortieUnitCostUsd: 90000,
        reserveCostPerDayUsd: 14000000
      }
    };
  }

  const assumptions = {
    operationShare: 0.28,
    missionIntensity: 1.0,
    defensePerDay: 180,
    defenseUnitCostUsd: 50000,
    sortiePerDay: 75,
    sortieUnitCostUsd: 90000,
    reserveCostPerDayUsd: 14000000
  };

  const baselineDaily = (israelSpendUsd * assumptions.operationShare) / 365;
  const variableDaily =
    assumptions.defensePerDay * assumptions.defenseUnitCostUsd +
    assumptions.sortiePerDay * assumptions.sortieUnitCostUsd +
    assumptions.reserveCostPerDayUsd;
  const dailyBurnUsd = (baselineDaily + variableDaily) * assumptions.missionIntensity;

  return {
    dailyBurnUsd,
    annualSharePercent: (dailyBurnUsd * 365 * 100) / israelSpendUsd,
    assumptions
  };
}

async function fetchLiveData() {
  const now = Date.now();
  if (dataCache.value && now - dataCache.fetchedAt < DATA_CACHE_TTL_MS) {
    return dataCache.value;
  }

  const [israelSpend, iranSpend, fx] = await Promise.all([
    fetchLatestMilitarySpend("ISR"),
    fetchLatestMilitarySpend("IRN"),
    fetchUsdFx()
  ]);

  const baseline = computeBaselineModel(israelSpend ? israelSpend.usd : 0);

  const snapshot = {
    fetchedAt: new Date().toISOString(),
    sources: {
      militarySpend: "World Bank indicator MS.MIL.XPND.CD",
      fx: `${fx.provider || "unknown provider"} latest rates`
    },
    israelMilitarySpend: israelSpend,
    iranMilitarySpend: iranSpend,
    fx,
    baseline
  };

  dataCache.value = snapshot;
  dataCache.fetchedAt = now;
  return snapshot;
}

async function getDataSafely() {
  try {
    return await fetchLiveData();
  } catch (error) {
    console.error("Failed to refresh live data:", error.message);
    if (dataCache.value) {
      return {
        ...dataCache.value,
        stale: true,
        staleReason: error.message
      };
    }

    return {
      fetchedAt: new Date().toISOString(),
      stale: true,
      staleReason: error.message,
      sources: {
        militarySpend: "World Bank indicator MS.MIL.XPND.CD",
        fx: "exchangerate.host latest rates"
      },
      israelMilitarySpend: null,
      iranMilitarySpend: null,
      fx: { base: "USD", ils: null, irr: null, date: null },
      baseline: computeBaselineModel(0)
    };
  }
}

app.use(express.static(path.join(__dirname)));

app.get("/api/live-data", async (_req, res) => {
  const data = await getDataSafely();
  res.json(data);
});

io.on("connection", (socket) => {
  getDataSafely().then((data) => {
    socket.emit("data:update", data);
  });
});

setInterval(async () => {
  const data = await getDataSafely();
  io.emit("data:update", data);
}, REFRESH_INTERVAL_MS);

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
