const crypto = require('crypto');
const path = require('path');
const express = require('express');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// مفاتيح الذكاء الاصطناعي
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY || process.env.AI_API_KEY;

// النماذج الافتراضية لكل مزود
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'mistral-small-latest';
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openrouter/free';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';

// مفاتيح BingX
const BINGX_API_KEY = (process.env.BINGX_API_KEY || '').trim();
const BINGX_API_SECRET = (
  process.env.BINGX_API_SECRET ||
  process.env.BINGX_SECRET_KEY ||
  ''
).trim();
const BINGX_ENV = (process.env.BINGX_ENV || 'live').toLowerCase();

// إعدادات التشغيل والتحليل
const FALLBACK_SYMBOL = process.env.SYMBOL || 'BTC-USDT';
const TIMEFRAME = process.env.TIMEFRAME || '1m';
const HTF_TIMEFRAME = process.env.HTF_TIMEFRAME || '5m';
const STRICT_HTF_ONLY = String(process.env.STRICT_HTF_ONLY || 'true').toLowerCase() !== 'false';
const KLINES_LIMIT = Number(process.env.KLINES_LIMIT || 35);
const HTF_KLINES_LIMIT = Number(process.env.HTF_KLINES_LIMIT || 35);
const SCAN_CANDIDATES_LIMIT = Number(process.env.SCAN_CANDIDATES_LIMIT || 20);
const MIN_24H_QUOTE_VOLUME = Number(process.env.MIN_24H_QUOTE_VOLUME || 100000);
const MAX_OPEN_POSITIONS = Number(process.env.MAX_OPEN_POSITIONS || 1);
const TRADE_MARGIN_PCT = Number(process.env.TRADE_MARGIN_PCT || 1);
const SAFETY_BUFFER = Math.max(0.02, Math.min(0.5, Number(process.env.SAFETY_BUFFER || 0.08)));
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 120_000);
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS || 180_000);

// إعدادات المنع البرمجي لفتح BUY عند القمم والتشبع والقفزات الحادة
const MAX_BUY_RSI = Number(process.env.MAX_BUY_RSI || 70);
const MAX_BUY_RANGE_POS = Number(process.env.MAX_BUY_RANGE_POS || 0.85);
const MAX_BUY_MOM1_PCT = Number(process.env.MAX_BUY_MOM1_PCT || 1.8);

// إعدادات منع البيع على خسارة وحماية الانعكاس السريع
const MIN_PROFIT_PCT = Number(process.env.MIN_PROFIT_PCT || 0.15);
const ALLOW_NO_LOSS_SELL = String(process.env.ALLOW_NO_LOSS_SELL || 'true').toLowerCase() !== 'false';
const FAST_REVERSAL_GUARD = String(process.env.FAST_REVERSAL_GUARD || 'true').toLowerCase() !== 'false';
const MAX_DRAWDOWN_STOP_PCT = Number(process.env.MAX_DRAWDOWN_STOP_PCT || 8);
const REVERSAL_DROP_PCT = Number(process.env.REVERSAL_DROP_PCT || 1.2);

// إعدادات التكيف مع الرافعة المالية
const LEVERAGE_ADAPT_STEP = Math.max(1, Number(process.env.LEVERAGE_ADAPT_STEP || 5));
const LEVERAGE_ADAPT_MAX = Math.max(10, Number(process.env.LEVERAGE_ADAPT_MAX || 50));

const BINGX_BASE_URL =
  BINGX_ENV === 'demo'
    ? 'https://open-api-vst.bingx.com'
    : 'https://open-api.bingx.com';

if (!BINGX_API_KEY || !BINGX_API_SECRET) {
  console.error(
    'خطأ: يجب ضبط BINGX_API_KEY و BINGX_API_SECRET الخاصة بالحساب الحقيقي في متغيرات البيئة.'
  );
  process.exit(1);
}

if (!MISTRAL_API_KEY && !OPENROUTER_API_KEY && !GROQ_API_KEY) {
  console.error(
    'خطأ: يجب توفر واحد على الأقل من MISTRAL_API_KEY أو OPENROUTER_API_KEY أو GROQ_API_KEY.'
  );
  process.exit(1);
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

const cooldownUntil = {
  mistral: 0,
  openrouter: 0,
  groq: 0
};

const cachedWorkingModel = {
  mistral: null,
  openrouter: null,
  groq: null
};

const contractSpecsMap = new Map();
const topGainersMap = new Map();
const positionPeakPnlMap = new Map();

let botState = {
  env: BINGX_ENV,
  mode: 'mtf-scalp-top-guard-reversal-shield',
  timeframe: TIMEFRAME,
  htfTimeframe: HTF_TIMEFRAME,
  strictHtfOnly: STRICT_HTF_ONLY,
  activeSymbol: FALLBACK_SYMBOL,
  leverage: null,
  lastUpdate: new Date().toISOString(),
  availableBalance: 0,
  markPrice: 0,
  lastDecision: null,
  lastError: null,
  positions: [],
  scannedCount: 0
};

let lastDiagnostics = {
  timestamp: null,
  provider: null,
  model: null,
  symbol: null,
  aiAction: null,
  finalAction: null,
  requestedLeverage: null,
  availableBalance: 0,
  calculatedQty: 0,
  notionalUSDT: 0,
  minQtySpec: 0,
  minNotionalSpec: 0,
  quantityPrecisionSpec: null,
  lastOrderPayload: null,
  marketPrice: 0,
  openPositionsCount: 0,
  holdOrSkipReason: null,
  bingxOrderError: null,
  aiErrors: []
};

function adaptLeverage(rawLeverage, symbolMaxLeverage = LEVERAGE_ADAPT_MAX) {
  const effectiveMax = Math.max(
    10,
    Math.min(
      LEVERAGE_ADAPT_MAX,
      Number.isFinite(Number(symbolMaxLeverage)) && Number(symbolMaxLeverage) > 0
        ? Number(symbolMaxLeverage)
        : LEVERAGE_ADAPT_MAX
    )
  );
  const num = Number(rawLeverage);
  if (!Number.isFinite(num) || num < 10) return Math.min(10, effectiveMax);
  const stepped = Math.round(num / LEVERAGE_ADAPT_STEP) * LEVERAGE_ADAPT_STEP;
  const clampedStep = Math.max(10, stepped);
  return Math.min(clampedStep, effectiveMax);
}

function serializeBingXValue(value) {
  if (value !== null && typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function signBingXParams(params = {}) {
  const cleanParams = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonical = cleanParams
    .map(([key, value]) => `${key}=${serializeBingXValue(value)}`)
    .join('&');

  const signature = crypto
    .createHmac('sha256', BINGX_API_SECRET)
    .update(canonical, 'utf8')
    .digest('hex');

  return { canonical, signature };
}

async function bingxRequest(method, endpoint, params = {}, signed = true) {
  method = String(method).toUpperCase();
  const requestParams = { ...params };

  if (signed) {
    if (!BINGX_API_KEY || !BINGX_API_SECRET) {
      throw new Error('مفاتيح BingX غير مضبوطة في متغيرات Render');
    }
    requestParams.timestamp = Date.now();
    requestParams.recvWindow = 5000;
  }

  const headers = {
    'X-SOURCE-KEY': 'BX-AI-SKILL'
  };

  let url = `${BINGX_BASE_URL}${endpoint}`;
  let body;

  if (signed) {
    headers['X-BX-APIKEY'] = BINGX_API_KEY;
    const { canonical, signature } = signBingXParams(requestParams);
    const signedPayload = `${canonical}&signature=${signature}`;

    if (method === 'GET' || method === 'DELETE') {
      url += `?${signedPayload}`;
    } else if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = signedPayload;
    } else {
      throw new Error(`طريقة طلب BingX غير مدعومة: ${method}`);
    }
  } else if (Object.keys(requestParams).length) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(requestParams)) {
      if (value !== undefined && value !== null) {
        query.append(key, serializeBingXValue(value));
      }
    }
    url += `?${query.toString()}`;
  }

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {})
    });
  } catch (error) {
    throw new Error(`فشل الاتصال بـ BingX [${endpoint}]: ${error.message}`);
  }

  const responseText = await response.text();
  let json;
  try {
    json = JSON.parse(responseText);
  } catch {
    throw new Error(`رد غير صالح من BingX (${response.status}): ${responseText}`);
  }

  if (!response.ok || Number(json.code) !== 0) {
    throw new Error(
      `خطأ من BingX [${endpoint}]: code=${json.code ?? response.status} msg=${json.msg || responseText}`
    );
  }

  return json.data ?? json;
}

async function getPositionMode() {
  const data = await bingxRequest('GET', '/openApi/swap/v1/positionSide/dual', {});
  const value = data?.dualSidePosition;

  if (value === true || value === 'true' || value === 1 || value === '1') {
    return true;
  }
  if (value === false || value === 'false' || value === 0 || value === '0') {
    return false;
  }
  throw new Error(`قيمة وضع الحساب غير معروفة: ${JSON.stringify(data)}`);
}

async function getPlatformContracts() {
  const contractData = await bingxRequest(
    'GET',
    '/openApi/swap/v2/quote/contracts',
    {},
    false
  );

  const contracts = Array.isArray(contractData) ? contractData : [];

  contractSpecsMap.clear();

  const activeSymbols = new Set();

  for (const c of contracts) {
    if (!c.symbol) continue;

    const precision = Number(c.quantityPrecision);
    const stepSize = Number(c.stepSize || 0);
    const rawMaxLev = Number(
      c.maxLongLeverage ?? c.maxLeverage ?? c.leverageMax ?? LEVERAGE_ADAPT_MAX
    );
    const maxLeverage =
      Number.isFinite(rawMaxLev) && rawMaxLev >= 10
        ? Math.min(rawMaxLev, LEVERAGE_ADAPT_MAX)
        : LEVERAGE_ADAPT_MAX;

    contractSpecsMap.set(c.symbol, {
      minQty: Number(c.tradeMinQuantity || c.minQty || 0),
      minNotional: Number(c.minNotional || c.tradeMinUSDT || 0),
      stepSize: Number.isFinite(stepSize) ? stepSize : 0,
      quantityPrecision:
        Number.isInteger(precision) && precision >= 0 ? precision : null,
      maxLeverage,
      status: c.status,
      raw: c
    });

    const status = String(c.status ?? '').toUpperCase();
    const active =
      c.status === undefined ||
      Number(c.status) === 1 ||
      status === 'ACTIVE' ||
      status === 'TRADING';

    if (
      active &&
      String(c.symbol).endsWith('-USDT') &&
      String(c.apiStateOpen ?? 'true').toLowerCase() !== 'false'
    ) {
      activeSymbols.add(c.symbol);
    }
  }

  const tickerData = await bingxRequest(
    'GET',
    '/openApi/swap/v2/quote/ticker',
    {},
    false
  );

  const tickers = Array.isArray(tickerData)
    ? tickerData
    : tickerData && tickerData.symbol
      ? [tickerData]
      : [];

  const gainers = tickers
    .filter((t) => {
      if (!activeSymbols.has(t.symbol)) return false;

      const change = Number(t.priceChangePercent);
      const quoteVolume = Number(t.quoteVolume);
      const lastPrice = Number(t.lastPrice);

      return (
        Number.isFinite(change) &&
        change > 0 &&
        Number.isFinite(quoteVolume) &&
        quoteVolume >= MIN_24H_QUOTE_VOLUME &&
        Number.isFinite(lastPrice) &&
        lastPrice > 0
      );
    })
    .sort(
      (a, b) =>
        Number(b.priceChangePercent) - Number(a.priceChangePercent)
    )
    .slice(0, SCAN_CANDIDATES_LIMIT);

  if (!gainers.length) {
    throw new Error(
      'لم يتم العثور على عملات صاعدة تحقق شروط السيولة وحجم التداول'
    );
  }

  topGainersMap.clear();

  gainers.forEach((t, index) => {
    topGainersMap.set(t.symbol, {
      rank: index + 1,
      change24hPct: Number(t.priceChangePercent),
      quoteVolume24h: Number(t.quoteVolume),
      lastPrice: Number(t.lastPrice)
    });
  });

  console.log(
    'أفضل العملات الصاعدة:',
    gainers.map((t, i) =>
      `${i + 1}. ${t.symbol} (+${Number(t.priceChangePercent).toFixed(2)}%)`
    ).join(' | ')
  );

  return gainers.map((t) => t.symbol);
}

function getContractSpec(symbol) {
  return (
    contractSpecsMap.get(symbol) || {
      minQty: 0,
      minNotional: 0,
      stepSize: 0,
      quantityPrecision: null,
      maxLeverage: LEVERAGE_ADAPT_MAX,
      status: null,
      raw: null
    }
  );
}

function normalizeOrderQuantity(symbol, rawQty) {
  const qty = Number(rawQty);
  if (!Number.isFinite(qty) || qty <= 0) return 0;

  const spec = getContractSpec(symbol);
  let normalized;

  if (spec.stepSize > 0) {
    const step = spec.stepSize;
    const precision = Math.min(12, Math.max(0, (String(step).split('.')[1] || '').length));
    normalized = Number((Math.floor((qty + step * 1e-10) / step) * step).toFixed(precision));
  } else if (Number.isInteger(spec.quantityPrecision)) {
    const factor = Math.pow(10, spec.quantityPrecision);
    normalized = Number((Math.floor(qty * factor) / factor).toFixed(spec.quantityPrecision));
  } else {
    normalized = Number(qty.toFixed(8));
  }

  return Number.isFinite(normalized) ? normalized : 0;
}

function validateContractQuantity(symbol, quantity, price) {
  const spec = getContractSpec(symbol);

  if (!spec.raw) {
    return { valid: false, reason: `لم يتم تحميل مواصفات العقد ${symbol}` };
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { valid: false, reason: 'الكمية المحسوبة غير صالحة' };
  }
  if (spec.minQty > 0 && quantity < spec.minQty) {
    return { valid: false, reason: `الكمية ${quantity} أقل من الحد الأدنى ${spec.minQty}` };
  }

  const notional = quantity * price;
  const effectiveNotional = notional * (1 - SAFETY_BUFFER);
  if (spec.minNotional > 0 && (notional < spec.minNotional || effectiveNotional < spec.minNotional)) {
    return {
      valid: false,
      reason: `قيمة الصفقة ${notional.toFixed(8)} (وبعد خصم هامش الرسوم ${effectiveNotional.toFixed(8)}) أقل من الحد المالي ${spec.minNotional}`
    };
  }

  if (
    spec.stepSize > 0 &&
    Math.abs(quantity / spec.stepSize - Math.round(quantity / spec.stepSize)) > 1e-7
  ) {
    return { valid: false, reason: `الكمية لا تتوافق مع خطوة العقد ${spec.stepSize}` };
  }

  return { valid: true, reason: null, notional };
}

// --- دوال التحليل الفني المتقدم وتأكيد الفريم الأعلى ---
function calculateEMA(values, period) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function calculateRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length < period + 1) return 50;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function calculateATR(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    );
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function calculateVWAP(candles) {
  let pvSum = 0;
  let volSum = 0;
  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    const vol = Number.isFinite(c.volume) && c.volume > 0 ? c.volume : 0;
    pvSum += typical * vol;
    volSum += vol;
  }
  return volSum > 0 ? pvSum / volSum : candles[candles.length - 1]?.close || 0;
}

async function fetchCandles(symbol, interval, limit) {
  const data = await bingxRequest(
    'GET',
    '/openApi/swap/v2/quote/klines',
    { symbol, interval, limit },
    false
  );

  const list = Array.isArray(data) ? data : [];
  const candles = list
    .map((c) => ({
      time: Number(c.time),
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close),
      volume: Number(c.volume)
    }))
    .filter((c) => c.close > 0);

  if (candles.length > 1 && candles[0].time > candles[candles.length - 1].time) {
    candles.reverse();
  }

  return candles;
}

async function getHigherTimeframeBias(symbol, htfInterval = HTF_TIMEFRAME, limit = HTF_KLINES_LIMIT) {
  const candles = await fetchCandles(symbol, htfInterval, limit);
  if (!candles.length) {
    return {
      timeframe: htfInterval,
      bias: 'HTF_NEUTRAL',
      emaTrend: 'NEUTRAL',
      vwapBias: 'NEUTRAL',
      rsi: 50,
      mom3Pct: 0
    };
  }

  const last = candles[candles.length - 1];
  const third = candles[candles.length - 3] || candles[0];
  const closes = candles.map((c) => c.close);
  const emaFast = calculateEMA(closes, 9);
  const emaSlow = calculateEMA(closes, 21);
  const vwap = calculateVWAP(candles);
  const rsi = calculateRSI(closes, 14);
  const mom3Pct = third.close > 0 ? ((last.close - third.close) / third.close) * 100 : 0;

  const emaTrend =
    emaFast && emaSlow
      ? emaFast > emaSlow * 1.0008
        ? 'BULLISH'
        : emaFast < emaSlow * 0.9992
          ? 'BEARISH'
          : 'NEUTRAL'
      : 'NEUTRAL';

  const vwapBias =
    vwap > 0 ? (last.close > vwap ? 'ABOVE_VWAP' : 'BELOW_VWAP') : 'NEUTRAL';

  let bullScore = 0;
  let bearScore = 0;

  if (emaTrend === 'BULLISH') bullScore += 1;
  if (emaTrend === 'BEARISH') bearScore += 1;
  if (vwapBias === 'ABOVE_VWAP') bullScore += 1;
  if (vwapBias === 'BELOW_VWAP') bearScore += 1;
  if (mom3Pct > 0.15) bullScore += 1;
  if (mom3Pct < -0.15) bearScore += 1;

  const bias =
    bullScore >= 2 && bullScore > bearScore
      ? 'HTF_BULLISH'
      : bearScore >= 2 && bearScore > bullScore
        ? 'HTF_BEARISH'
        : 'HTF_NEUTRAL';

  return {
    timeframe: htfInterval,
    bias,
    emaTrend,
    vwapBias,
    rsi,
    mom3Pct: Number(mom3Pct.toFixed(3))
  };
}

function checkHtfAlignment(action, htf) {
  const bias = htf?.bias || 'HTF_NEUTRAL';
  const tfLabel = htf?.timeframe || HTF_TIMEFRAME;

  if (action === 'BUY') {
    if (bias !== 'HTF_BULLISH') {
      return {
        allowed: false,
        reason: `تم منع فتح BUY لأن الفريم الأعلى (${tfLabel}) ليس HTF_BULLISH (الحالة الحالية: ${bias})`
      };
    }
    return { allowed: true, reason: null };
  }

  if (action === 'SELL') {
    if (bias !== 'HTF_BEARISH') {
      return {
        allowed: false,
        reason: `تم منع فتح SELL لأن الفريم الأعلى (${tfLabel}) ليس HTF_BEARISH (الحالة الحالية: ${bias})`
      };
    }
    return { allowed: true, reason: null };
  }

  return { allowed: true, reason: null };
}

function checkBuyTopGuard(metrics) {
  if (!metrics) {
    return { allowed: false, reason: 'تعذر التحقق من مؤشرات القمة لفتح BUY' };
  }
  const rsi = Number(metrics.rsi ?? 50);
  const rangePos = Number(metrics.rangePos ?? 0.5);
  const mom1Pct = Number(metrics.mom1Pct ?? 0);

  if (rsi >= MAX_BUY_RSI) {
    return {
      allowed: false,
      reason: `تم منع فتح BUY برمجياً: RSI (${rsi}) وصل أو تجاوز الحد الأقصى المسموح (${MAX_BUY_RSI})`
    };
  }

  if (rangePos > MAX_BUY_RANGE_POS) {
    return {
      allowed: false,
      reason: `تم منع فتح BUY برمجياً: موقع السعر في النطاق rangePos (${rangePos}) قريب جداً من القمة (> ${MAX_BUY_RANGE_POS})`
    };
  }

  if (mom1Pct > MAX_BUY_MOM1_PCT) {
    return {
      allowed: false,
      reason: `تم منع فتح BUY برمجياً: قفزة السعر الأخيرة mom1Pct (${mom1Pct}%) حادة جداً (> ${MAX_BUY_MOM1_PCT}%)`
    };
  }

  return { allowed: true, reason: null };
}

async function getAdvancedMarketAnalysis(symbol, interval = TIMEFRAME, limit = KLINES_LIMIT) {
  const [candles, htf] = await Promise.all([
    fetchCandles(symbol, interval, limit),
    getHigherTimeframeBias(symbol, HTF_TIMEFRAME, HTF_KLINES_LIMIT).catch(() => ({
      timeframe: HTF_TIMEFRAME,
      bias: 'HTF_NEUTRAL',
      emaTrend: 'NEUTRAL',
      vwapBias: 'NEUTRAL',
      rsi: 50,
      mom3Pct: 0
    }))
  ]);

  const gainInfo = topGainersMap.get(symbol) || {
    rank: null,
    change24hPct: 0,
    quoteVolume24h: 0
  };

  if (!candles.length) {
    return { symbol, markPrice: 0, gain24h: gainInfo, htf, candles: [], metrics: null };
  }

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] || last;
  const third = candles[candles.length - 3] || prev;

  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);

  const maxHigh = Math.max(...highs);
  const minLow = Math.min(...lows);
  const rangeSpan = maxHigh - minLow;

  const avgVol =
    candles.reduce((acc, c) => acc + (Number.isFinite(c.volume) ? c.volume : 0), 0) /
    candles.length;

  const mom1Pct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
  const mom3Pct = third.close > 0 ? ((last.close - third.close) / third.close) * 100 : 0;
  const volSpike = avgVol > 0 ? last.volume / avgVol : 1;
  const rangePos = rangeSpan > 0 ? (last.close - minLow) / rangeSpan : 0.5;

  const candleBody = Math.abs(last.close - last.open);
  const upperWick = Math.max(0, last.high - Math.max(last.open, last.close));
  const lowerWick = Math.max(0, Math.min(last.open, last.close) - last.low);
  const wickImbalance = candleBody > 0 ? (upperWick - lowerWick) / (candleBody + 1e-9) : 0;

  const emaFast = calculateEMA(closes, 9);
  const emaSlow = calculateEMA(closes, 21);
  const rsi = calculateRSI(closes, 14);
  const atr = calculateATR(candles, 14);
  const atrPct = last.close > 0 ? (atr / last.close) * 100 : 0;
  const vwap = calculateVWAP(candles);

  const emaTrend =
    emaFast && emaSlow
      ? emaFast > emaSlow * 1.0005
        ? 'BULLISH'
        : emaFast < emaSlow * 0.9995
          ? 'BEARISH'
          : 'NEUTRAL'
      : 'NEUTRAL';

  const vwapBias =
    vwap > 0 ? (last.close > vwap ? 'ABOVE_VWAP' : 'BELOW_VWAP') : 'NEUTRAL';

  const htfAligned =
    (mom1Pct > 0 && htf.bias === 'HTF_BULLISH') ||
    (mom1Pct < 0 && htf.bias === 'HTF_BEARISH');
  const htfConflict =
    (mom1Pct > 0.1 && htf.bias === 'HTF_BEARISH') ||
    (mom1Pct < -0.1 && htf.bias === 'HTF_BULLISH');
  const overextended = rsi >= MAX_BUY_RSI || rangePos > MAX_BUY_RANGE_POS || rsi <= 22;

  const scalpScore = Number(
    Math.max(
      0,
      Math.abs(mom1Pct) * 1.4 +
        Math.abs(mom3Pct) * 0.9 +
        Math.max(0, volSpike - 1) * 1.2 +
        (emaTrend !== 'NEUTRAL' ? 0.5 : 0) +
        (htfAligned ? 1.1 : 0) -
        (htfConflict ? 1.2 : 0) -
        (overextended ? 0.8 : 0)
    ).toFixed(3)
  );

  return {
    symbol,
    markPrice: last.close,
    gain24h: gainInfo,
    htf,
    candles: candles.slice(-5).map((c) => ({
      o: c.open,
      h: c.high,
      l: c.low,
      c: c.close,
      v: c.volume
    })),
    metrics: {
      rank24h: gainInfo.rank,
      change24hPct: Number(gainInfo.change24hPct.toFixed(3)),
      quoteVolume24h: gainInfo.quoteVolume24h,
      mom1Pct: Number(mom1Pct.toFixed(3)),
      mom3Pct: Number(mom3Pct.toFixed(3)),
      volSpike: Number(volSpike.toFixed(2)),
      rangePos: Number(rangePos.toFixed(2)),
      wickImb: Number(wickImbalance.toFixed(2)),
      rsi,
      atrPct: Number(atrPct.toFixed(3)),
      emaTrend,
      vwapBias,
      htfTimeframe: htf.timeframe,
      htfBias: htf.bias,
      htfEma: htf.emaTrend,
      htfVwap: htf.vwapBias,
      htfRsi: htf.rsi,
      htfMom3Pct: htf.mom3Pct,
      scalpScore
    }
  };
}

async function getAvailableBalance() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/balance', {});
  const bal = data?.balance || data;
  const available = Number(
    bal?.availableMargin ?? bal?.availableBalance ?? bal?.balance ?? 0
  );
  return Number.isFinite(available) ? available : 0;
}

async function getAllOpenPositions(currentMarkPrice) {
  const data = await bingxRequest('GET', '/openApi/swap/v2/user/positions', {});
  const rawList = Array.isArray(data) ? data : [];

  const activePositions = rawList
    .filter((p) => Math.abs(Number(p.positionAmt || 0)) > 0)
    .map((p) => {
      const amt = Number(p.positionAmt);
      const reportedSide = String(p.positionSide || '').toUpperCase();

      const side =
        reportedSide === 'LONG' || reportedSide === 'SHORT'
          ? reportedSide
          : amt > 0
            ? 'LONG'
            : 'SHORT';

      const entryPrice = Number(p.avgPrice || p.entryPrice || 0);
      const markPrice = Number(p.markPrice || currentMarkPrice || entryPrice);
      const unrealizedPnl = Number(p.unrealizedProfit || 0);

      const notional = Math.abs(amt) * entryPrice;
      const pnlPercent =
        notional > 0
          ? (unrealizedPnl / notional) * 100
          : entryPrice > 0
            ? side === 'LONG'
              ? ((markPrice - entryPrice) / entryPrice) * 100
              : ((entryPrice - markPrice) / entryPrice) * 100
            : 0;

      const posKey = `${p.symbol}_${side}`;
      const prevPeak = positionPeakPnlMap.get(posKey) ?? pnlPercent;
      const peakPnlPercent = Math.max(prevPeak, pnlPercent);
      positionPeakPnlMap.set(posKey, peakPnlPercent);

      return {
        symbol: p.symbol,
        side,
        positionAmt: Math.abs(amt),
        entryPrice,
        markPrice,
        unrealizedPnl,
        pnlPercent,
        peakPnlPercent,
        leverage: Number(p.leverage || 0)
      };
    });

  const activeKeys = new Set(activePositions.map((p) => `${p.symbol}_${p.side}`));
  for (const key of positionPeakPnlMap.keys()) {
    if (!activeKeys.has(key)) {
      positionPeakPnlMap.delete(key);
    }
  }

  return activePositions;
}

function checkFastReversal(pos, market) {
  if (!FAST_REVERSAL_GUARD || !pos) {
    return { shouldClose: false, reason: null };
  }

  const peakPnl = Number(pos.peakPnlPercent ?? pos.pnlPercent ?? 0);
  const currPnl = Number(pos.pnlPercent ?? 0);
  const dropFromPeak = peakPnl - currPnl;
  const mom1Pct = Number(market?.metrics?.mom1Pct ?? 0);

  if (currPnl <= -Math.abs(MAX_DRAWDOWN_STOP_PCT)) {
    return {
      shouldClose: true,
      reason: `حماية الانعكاس السريع (${pos.symbol}): الخسارة بلغت ${currPnl.toFixed(2)}% وتجاوزت حد الإيقاف ${-Math.abs(MAX_DRAWDOWN_STOP_PCT)}%`
    };
  }

  const adverseMove =
    pos.side === 'LONG' ? mom1Pct < -Math.abs(REVERSAL_DROP_PCT) : mom1Pct > Math.abs(REVERSAL_DROP_PCT);

  if (peakPnl > 0.3 && dropFromPeak >= Math.max(1.0, REVERSAL_DROP_PCT) && adverseMove) {
    return {
      shouldClose: true,
      reason: `حماية الانعكاس السريع (${pos.symbol}): انعكاس حاد من قمة ربح ${peakPnl.toFixed(2)}% إلى ${currPnl.toFixed(2)}% مع زخم معاكس (${mom1Pct}%)`
    };
  }

  return { shouldClose: false, reason: null };
}

function canClosePositionWithoutLoss(pos) {
  if (!ALLOW_NO_LOSS_SELL) {
    return { allowed: true, reason: null };
  }
  if (!pos) {
    return { allowed: false, reason: 'لا توجد صفقة مفتوحة' };
  }
  if (pos.unrealizedPnl <= 0 || pos.pnlPercent < MIN_PROFIT_PCT) {
    return {
      allowed: false,
      reason: `منع البيع على خسارة (${pos.symbol}): الربح الحالي ${pos.unrealizedPnl.toFixed(4)} USDT (${pos.pnlPercent.toFixed(2)}%) أقل من الحد المطلوب ${MIN_PROFIT_PCT}%`
    };
  }
  return { allowed: true, reason: null };
}

async function setLeverage(symbol, side, leverage, hedgeMode) {
  const correctSide = hedgeMode ? side : 'BOTH';
  const spec = getContractSpec(symbol);
  const lev = adaptLeverage(leverage, spec.maxLeverage);

  const result = await bingxRequest('POST', '/openApi/swap/v2/trade/leverage', {
    symbol,
    side: correctSide,
    leverage: lev
  });

  console.log(`تم ضبط الرافعة: ${symbol} | ${correctSide} | ${lev}x`);
  return { result, appliedLeverage: lev };
}

async function placeOrder({
  symbol,
  side,
  positionSide,
  quantity,
  markPrice,
  reduceOnly = false,
  hedgeMode
}) {
  const formattedQty = normalizeOrderQuantity(symbol, quantity);

  if (!Number.isFinite(formattedQty) || formattedQty <= 0) {
    throw new Error(`كمية الأمر غير صالحة: ${quantity}`);
  }
  if (hedgeMode === undefined) {
    throw new Error('يجب تحديد وضع الحساب قبل إرسال الأمر');
  }

  const expectedSides = hedgeMode ? ['LONG', 'SHORT'] : ['BOTH'];
  if (!expectedSides.includes(positionSide)) {
    throw new Error(`positionSide=${positionSide} لا يتوافق مع وضع الحساب`);
  }

  if (!reduceOnly) {
    const priceToCheck = markPrice || (await getAdvancedMarketAnalysis(symbol)).markPrice;
    const specCheck = validateContractQuantity(symbol, formattedQty, priceToCheck);
    if (!specCheck.valid) {
      throw new Error(specCheck.reason);
    }
  }

  const params = {
    symbol,
    side,
    positionSide,
    type: 'MARKET',
    quantity: formattedQty
  };

  if (!hedgeMode && reduceOnly) {
    params.reduceOnly = 'true';
  }

  try {
    const data = await bingxRequest('POST', '/openApi/swap/v2/trade/order', params);
    return { data, payload: params };
  } catch (err) {
    const finalErr = new Error(`${err.message} | payload=${JSON.stringify(params)}`);
    finalErr.attemptedPayload = params;
    throw finalErr;
  }
}

function calculateFullCapitalQuantity(availableBalance, leverage, price, safetyBuffer) {
  if (availableBalance <= 0 || price <= 0 || leverage <= 0) return 0;
  const marginPct = Number.isFinite(TRADE_MARGIN_PCT) && TRADE_MARGIN_PCT > 0 ? TRADE_MARGIN_PCT : 1;
  const usableMargin = availableBalance * marginPct * (1 - safetyBuffer);
  const positionValueUSDT = usableMargin * leverage;
  return positionValueUSDT / price;
}

function parseDecisionJson(rawContent, availableSymbols = []) {
  const text = String(rawContent || '').trim();
  const fencedMatch = text.match(/\{[\s\S]*\}/);
  const cleanJson = (fencedMatch ? fencedMatch[0] : text)
    .replace(/```json|```/gi, '')
    .trim();

  const parsed = JSON.parse(cleanJson);

  const validActions = ['BUY', 'SELL', 'CLOSE', 'HOLD'];
  const action = validActions.includes(parsed.action) ? parsed.action : 'HOLD';

  let chosenSymbol = parsed.symbol
    ? String(parsed.symbol).trim().toUpperCase()
    : null;

  if (!chosenSymbol || !availableSymbols.includes(chosenSymbol)) {
    return {
      action: 'HOLD',
      symbol: availableSymbols[0] || FALLBACK_SYMBOL,
      leverage: 10,
      reason: 'رفض القرار لأن رمز العملة غير موجود في قائمة المرشحين'
    };
  }

  const spec = getContractSpec(chosenSymbol);
  const leverage = adaptLeverage(parsed.leverage, spec.maxLeverage);

  return {
    action,
    symbol: chosenSymbol,
    leverage,
    reason: parsed.reason || 'قرار مبني على التحليل الفني وتأكيد الفريم الأعلى'
  };
}

async function callOpenAICompatibleProvider({
  id, label, url, apiKey, model,
  systemPrompt, userContent, availableSymbols,
  useJsonFormat = false
}) {
  if (!apiKey) throw new Error(`مفتاح ${label} غير مضبوط`);

  const now = Date.now();

  if (now < cooldownUntil[id]) {
    const remSec = Math.ceil((cooldownUntil[id] - now) / 1000);
    throw new Error(`${label} في فترة انتظار (${remSec} ثانية)`);
  }

  const sendRequest = async (targetModel, jsonMode) => {
    const body = {
      model: targetModel,
      temperature: 0.15,
      max_tokens: 180,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ]
    };

    if (jsonMode) {
      body.response_format = { type: 'json_object' };
    }

    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    });
  };

  let response;

  try {
    response = await sendRequest(model, useJsonFormat);
  } catch (err) {
    throw new Error(`${label} فشل الاتصال: ${err.message}`);
  }

  if (!response.ok) {
    const errorText = await response.text();

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));

      const waitMs = Math.max(
        60000,
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : RATE_LIMIT_BACKOFF_MS
      );

      cooldownUntil[id] = Date.now() + waitMs;

      throw new Error(
        `${label} 429 rate limit (انتظار ${Math.ceil(waitMs / 1000)} ثانية)`
      );
    }

    if (
      response.status === 413 ||
      errorText.toLowerCase().includes('input tokens per minute') ||
      errorText.toLowerCase().includes('itpm')
    ) {
      const waitMs = Math.max(
        RATE_LIMIT_BACKOFF_MS,
        180000
      );

      cooldownUntil[id] = Date.now() + waitMs;

      throw new Error(
        `${label} تجاوز حد الرموز 413، تم إيقاف المحاولات لمدة ${Math.ceil(waitMs / 1000)} ثانية`
      );
    }

    throw new Error(
      `${label} error (${response.status}) [${model}]: ${errorText.slice(0, 700)}`
    );
  }

  const data = await response.json();

  const content = data?.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error(`${label}: لم يرجع النموذج محتوى صالحاً`);
  }

  const parsed = parseDecisionJson(content, availableSymbols);

  cachedWorkingModel[id] = model;

  return {
    ...parsed,
    modelUsed: model,
    reason: `[${label}:${model}] ${parsed.reason}`,
    provider: id
  };
}

async function askAIWithTripleFallback(payload, availableSymbols) {
  const systemPrompt = `
You are a quantitative USDT futures scalping analyst.

Analyze the supplied candidates and select at most ONE trade.

Rules:
1. BUY only if htfBias is HTF_BULLISH.
2. SELL only if htfBias is HTF_BEARISH.
3. Never trade against the higher timeframe.
4. Avoid BUY when RSI >= 70 or rangePosition > 0.85 or momentum1 > 1.8.
5. Avoid SELL when RSI <= 25 or rangePosition < 0.12.
6. Consider momentum, EMA, VWAP, volume, ATR and liquidity.
7. Do not select a symbol outside the candidates list.
8. If signals conflict or are weak, return HOLD.
9. Do not force a trade.
10. Return valid JSON only.

Required JSON:
{
  "symbol": "EXACT-SYMBOL",
  "action": "BUY",
  "leverage": 10,
  "reason": "Short explanation"
}
`;

  const compactPayload = {
    tf: payload.tf,
    htf: payload.htf,
    openPos: payload.openPos || [],
    candidates: (payload.candidates || []).slice(0, 5)
  };

  const userContent = JSON.stringify(compactPayload);

  console.log(
    `AI request: ${userContent.length} characters | ${compactPayload.candidates.length} candidates`
  );

  const providers = [
    {
      id: 'groq',
      label: 'Groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: GROQ_API_KEY,
      model: GROQ_MODEL,
      useJsonFormat: true
    },
    {
      id: 'mistral',
      label: 'Mistral',
      url: 'https://api.mistral.ai/v1/chat/completions',
      apiKey: MISTRAL_API_KEY,
      model: MISTRAL_MODEL,
      useJsonFormat: true
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: OPENROUTER_API_KEY,
      model: OPENROUTER_MODEL,
      useJsonFormat: false
    }
  ];

  const errors = [];

  for (const p of providers) {
    if (!p.apiKey) continue;

    if (Date.now() < cooldownUntil[p.id]) {
      const remaining = Math.ceil(
        (cooldownUntil[p.id] - Date.now()) / 1000
      );

      errors.push(`${p.label} في الانتظار ${remaining} ثانية`);
      continue;
    }

    try {
      const decision = await callOpenAICompatibleProvider({
        ...p,
        systemPrompt,
        userContent,
        availableSymbols
      });

      console.log(
        `AI SUCCESS: ${decision.provider} | ${decision.modelUsed} | ${decision.action} | ${decision.symbol}`
      );

      return {
        decision,
        aiErrors: errors
      };
    } catch (err) {
      errors.push(err.message);

      console.warn(
        `تعذر ${p.label}:`,
        err.message
      );
    }
  }

  const safeSymbol = availableSymbols[0] || FALLBACK_SYMBOL;

  console.warn(
    'جميع مزودات الذكاء الاصطناعي غير متاحة. القرار HOLD.'
  );

  return {
    decision: {
      action: 'HOLD',
      symbol: safeSymbol,
      leverage: 10,
      reason: 'تعذر الحصول على تحليل صالح من جميع مزودات الذكاء الاصطناعي',
      provider: null,
      modelUsed: null
    },
    aiErrors: errors
  };
}

async function executeDecision(decision, { availableBalance, positions, marketMap, hedgeMode }) {
  const targetSymbol = decision.symbol || FALLBACK_SYMBOL;
  const targetMarket =
    marketMap.get(targetSymbol) || (await getAdvancedMarketAnalysis(targetSymbol));
  const markPrice = targetMarket.markPrice;
  const openPosOnTarget = positions.find((p) => p.symbol === targetSymbol) || null;
  const anyOpenPos = positions[0] || null;

  const spec = getContractSpec(targetSymbol);
  const chosenLeverage = adaptLeverage(decision.leverage, spec.maxLeverage);
  const rawQty = calculateFullCapitalQuantity(
    availableBalance,
    chosenLeverage,
    markPrice,
    SAFETY_BUFFER
  );
  const formattedQty = normalizeOrderQuantity(targetSymbol, rawQty);
  const notionalUSDT = Number((formattedQty * markPrice).toFixed(8));

  let holdOrSkipReason = null;
  let bingxOrderError = null;
  let lastOrderPayload = null;

  const baseDiag = {
    calculatedQty: formattedQty,
    notionalUSDT,
    minQtySpec: spec.minQty,
    minNotionalSpec: spec.minNotional,
    quantityPrecisionSpec: spec.quantityPrecision,
    lastOrderPayload
  };

  // فحص حماية الانعكاس السريع على الصفقة المفتوحة أولاً
  if (anyOpenPos) {
    const posMarket =
      marketMap.get(anyOpenPos.symbol) || (await getAdvancedMarketAnalysis(anyOpenPos.symbol));
    const reversalCheck = checkFastReversal(anyOpenPos, posMarket);

    if (reversalCheck.shouldClose) {
      try {
        const closeSide = anyOpenPos.side === 'LONG' ? 'SELL' : 'BUY';
        const closePositionSide = hedgeMode ? anyOpenPos.side : 'BOTH';
        const orderRes = await placeOrder({
          symbol: anyOpenPos.symbol,
          side: closeSide,
          positionSide: closePositionSide,
          quantity: anyOpenPos.positionAmt,
          markPrice: posMarket.markPrice || anyOpenPos.markPrice,
          reduceOnly: !hedgeMode,
          hedgeMode
        });

        positionPeakPnlMap.delete(`${anyOpenPos.symbol}_${anyOpenPos.side}`);

        return {
          result: {
            ...decision,
            symbol: anyOpenPos.symbol,
            leverage: anyOpenPos.leverage || chosenLeverage,
            markPrice: posMarket.markPrice || anyOpenPos.markPrice,
            action: 'CLOSE',
            reason: reversalCheck.reason
          },
          diag: {
            ...baseDiag,
            calculatedQty: anyOpenPos.positionAmt,
            notionalUSDT: Number(
              (anyOpenPos.positionAmt * (posMarket.markPrice || anyOpenPos.markPrice)).toFixed(8)
            ),
            lastOrderPayload: orderRes.payload,
            holdOrSkipReason: reversalCheck.reason,
            bingxOrderError: null
          }
        };
      } catch (revErr) {
        bingxOrderError = revErr.message;
        lastOrderPayload = revErr.attemptedPayload || null;
        holdOrSkipReason = `فشل إغلاق الصفقة عند الانعكاس السريع: ${revErr.message}`;
      }
    }
  }

  if (decision.action === 'CLOSE') {
    const posToClose = openPosOnTarget || anyOpenPos;
    if (!posToClose) {
      holdOrSkipReason = 'طلب الذكاء الاصطناعي CLOSE ولكن لا توجد صفقة مفتوحة لإغلاقها';
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: { ...baseDiag, holdOrSkipReason, bingxOrderError }
      };
    }

    const profitCheck = canClosePositionWithoutLoss(posToClose);
    if (!profitCheck.allowed) {
      holdOrSkipReason = profitCheck.reason;
      return {
        result: {
          ...decision,
          symbol: posToClose.symbol,
          leverage: posToClose.leverage || chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: {
          ...baseDiag,
          calculatedQty: posToClose.positionAmt,
          notionalUSDT: Number((posToClose.positionAmt * markPrice).toFixed(8)),
          holdOrSkipReason,
          bingxOrderError: null
        }
      };
    }

    try {
      const closeSide = posToClose.side === 'LONG' ? 'SELL' : 'BUY';
      const closePositionSide = hedgeMode ? posToClose.side : 'BOTH';

      const orderRes = await placeOrder({
        symbol: posToClose.symbol,
        side: closeSide,
        positionSide: closePositionSide,
        quantity: posToClose.positionAmt,
        markPrice,
        reduceOnly: !hedgeMode,
        hedgeMode
      });
      lastOrderPayload = orderRes.payload;
      positionPeakPnlMap.delete(`${posToClose.symbol}_${posToClose.side}`);

      return {
        result: {
          ...decision,
          symbol: posToClose.symbol,
          leverage: posToClose.leverage || chosenLeverage,
          markPrice,
          action: 'CLOSE'
        },
        diag: {
          ...baseDiag,
          calculatedQty: posToClose.positionAmt,
          notionalUSDT: Number((posToClose.positionAmt * markPrice).toFixed(8)),
          lastOrderPayload,
          holdOrSkipReason: null,
          bingxOrderError: null
        }
      };
    } catch (err) {
      bingxOrderError = err.message;
      lastOrderPayload = err.attemptedPayload || null;
      holdOrSkipReason = `فشل إغلاق الصفقة الحقيقية على BingX: ${err.message}`;
      return {
        result: {
          ...decision,
          symbol: posToClose.symbol,
          leverage: posToClose.leverage || chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: {
          ...baseDiag,
          calculatedQty: posToClose.positionAmt,
          notionalUSDT: Number((posToClose.positionAmt * markPrice).toFixed(8)),
          lastOrderPayload,
          holdOrSkipReason,
          bingxOrderError
        }
      };
    }
  }

  if (decision.action === 'BUY' || decision.action === 'SELL') {
    if (decision.action === 'BUY') {
      const topGuard = checkBuyTopGuard(targetMarket.metrics);
      if (!topGuard.allowed) {
        holdOrSkipReason = topGuard.reason;
        return {
          result: {
            ...decision,
            symbol: targetSymbol,
            leverage: chosenLeverage,
            markPrice,
            action: 'HOLD',
            reason: `${decision.reason} | ${holdOrSkipReason}`
          },
          diag: {
            ...baseDiag,
            holdOrSkipReason,
            lastOrderPayload: null,
            bingxOrderError: null
          }
        };
      }
    }

    const htfCheck = checkHtfAlignment(decision.action, targetMarket.htf);
    if (!htfCheck.allowed) {
      holdOrSkipReason = htfCheck.reason;
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: {
          ...baseDiag,
          holdOrSkipReason,
          lastOrderPayload: null,
          bingxOrderError: null
        }
      };
    }

    if (openPosOnTarget) {
      holdOrSkipReason = `توجد صفقة ${openPosOnTarget.side} مفتوحة على ${targetSymbol} (ربح/خسارة: ${openPosOnTarget.pnlPercent.toFixed(2)}%)`;
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: openPosOnTarget.leverage || chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          holdOrSkipReason,
          bingxOrderError: null
        }
      };
    }

    if (positions.length >= MAX_OPEN_POSITIONS) {
      holdOrSkipReason = `تم بلوغ الحد الأقصى للمراكز المفتوحة (${MAX_OPEN_POSITIONS})`;

      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          holdOrSkipReason,
          bingxOrderError: null
        }
      };
    }

    if (availableBalance <= 0 || markPrice <= 0) {
      holdOrSkipReason = 'الرصيد أو السعر غير صالح';
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: { ...baseDiag, holdOrSkipReason }
      };
    }

    const positionSide = hedgeMode ? (decision.action === 'BUY' ? 'LONG' : 'SHORT') : 'BOTH';
    const orderSide = decision.action;

    const validation = validateContractQuantity(targetSymbol, formattedQty, markPrice);
    if (!validation.valid) {
      holdOrSkipReason = `${validation.reason}؛ سيتم تخطي العملة دون فتح صفقة`;
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          holdOrSkipReason,
          lastOrderPayload: null,
          bingxOrderError: null
        }
      };
    }

    let appliedLeverage = chosenLeverage;
    try {
      const levRes = await setLeverage(targetSymbol, positionSide, chosenLeverage, hedgeMode);
      appliedLeverage = levRes.appliedLeverage;
    } catch (levErr) {
      holdOrSkipReason = `تم إلغاء فتح الصفقة لأن ضبط الرافعة فشل: ${levErr.message}`;
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: chosenLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          holdOrSkipReason,
          bingxOrderError: levErr.message
        }
      };
    }

    const finalQty = normalizeOrderQuantity(
      targetSymbol,
      calculateFullCapitalQuantity(availableBalance, appliedLeverage, markPrice, SAFETY_BUFFER)
    );
    const finalNotional = Number((finalQty * markPrice).toFixed(8));

    const finalValidation = validateContractQuantity(targetSymbol, finalQty, markPrice);
    if (!finalValidation.valid) {
      holdOrSkipReason = `${finalValidation.reason}؛ سيتم تخطي العملة دون فتح صفقة`;
      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: appliedLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          calculatedQty: finalQty,
          notionalUSDT: finalNotional,
          holdOrSkipReason,
          lastOrderPayload: null,
          bingxOrderError: null
        }
      };
    }

    try {
      const orderRes = await placeOrder({
        symbol: targetSymbol,
        side: orderSide,
        positionSide,
        quantity: finalQty,
        markPrice,
        hedgeMode
      });

      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: appliedLeverage,
          markPrice,
          action: decision.action,
          reason: `${decision.reason} | تم قبول طلب BingX`
        },
        diag: {
          ...baseDiag,
          calculatedQty: finalQty,
          notionalUSDT: finalNotional,
          lastOrderPayload: orderRes.payload,
          holdOrSkipReason: null,
          bingxOrderError: null
        }
      };
    } catch (orderErr) {
      bingxOrderError = orderErr.message;
      lastOrderPayload = orderErr.attemptedPayload || null;
      holdOrSkipReason = `رفض BingX فتح الصفقة: ${orderErr.message}`;

      return {
        result: {
          ...decision,
          symbol: targetSymbol,
          leverage: appliedLeverage,
          markPrice,
          action: 'HOLD',
          reason: holdOrSkipReason
        },
        diag: {
          ...baseDiag,
          calculatedQty: finalQty,
          notionalUSDT: finalNotional,
          lastOrderPayload,
          holdOrSkipReason,
          bingxOrderError
        }
      };
    }
  }

  holdOrSkipReason = `قرار الذكاء الاصطناعي هو HOLD: ${decision.reason}`;
  return {
    result: {
      ...decision,
      symbol: targetSymbol,
      leverage: chosenLeverage,
      markPrice,
      action: 'HOLD'
    },
    diag: { ...baseDiag, holdOrSkipReason, bingxOrderError: null }
  };
}

async function runBotCycle() {
  const cycleTime = new Date().toISOString();
  try {
    const hedgeMode = await getPositionMode();
    const platformSymbols = await getPlatformContracts();
    const availableBalance = await getAvailableBalance();
    let positions = await getAllOpenPositions(0);

    const openSymbols = positions.map((p) => p.symbol);
    const symbolsToScan = Array.from(
      new Set([...openSymbols, ...platformSymbols])
    );

    const analyses = [];
    const marketMap = new Map();

    for (const sym of symbolsToScan) {
      try {
        const analysis = await getAdvancedMarketAnalysis(sym, TIMEFRAME, KLINES_LIMIT);
        if (analysis.markPrice > 0) {
          analyses.push(analysis);
          marketMap.set(sym, analysis);
        }
      } catch (symErr) {
        console.warn(`تخطي فحص ${sym}:`, symErr.message);
      }
    }

    if (!analyses.length) {
      throw new Error('لم يتمكن البوت من جلب بيانات أي عقد من المنصة');
    }

    const sortedBySpeed = [...analyses].sort(
      (a, b) =>
        (b.metrics?.change24hPct || 0) -
        (a.metrics?.change24hPct || 0)
    );

    const candidateList = sortedBySpeed.map((a) => ({
      sym: a.symbol,
      px: a.markPrice,
      gain24h: a.gain24h,
      maxLeverage: getContractSpec(a.symbol).maxLeverage,
      m: a.metrics,
      k: a.candles
    }));

    const aiCandidates = candidateList
      .slice()
      .sort((a, b) => Number(b.m?.scalpScore || 0) - Number(a.m?.scalpScore || 0))
      .slice(0, 5);

    const compactCandidates = aiCandidates.map((c) => ({
      symbol: c.sym,
      price: c.px,
      gain24h: c.gain24h,
      maxLeverage: c.maxLeverage,
      scalpScore: c.m?.scalpScore,
      metrics: {
        rsi: c.m?.rsi,
        ema: c.m?.emaTrend,
        atr: c.m?.atrPct,
        vwap: c.m?.vwapBias,
        momentum1: c.m?.mom1Pct,
        momentum3: c.m?.mom3Pct,
        volumeSpike: c.m?.volSpike,
        rangePosition: c.m?.rangePos,
        wickImbalance: c.m?.wickImb,
        htfBias: c.m?.htfBias,
        htfEma: c.m?.htfEma,
        htfVwap: c.m?.htfVwap,
        htfRsi: c.m?.htfRsi,
        htfMom3Pct: c.m?.htfMom3Pct
      }
    }));

    const { decision: aiDecision, aiErrors } = await askAIWithTripleFallback(
      {
        style: 'mtf-scalp-top-guard-reversal-shield',
        env: BINGX_ENV,
        tf: TIMEFRAME,
        htf: HTF_TIMEFRAME,
        strictHtfOnly: STRICT_HTF_ONLY,
        minProfitPct: MIN_PROFIT_PCT,
        maxBuyRsi: MAX_BUY_RSI,
        maxBuyRangePos: MAX_BUY_RANGE_POS,
        maxDrawdownStopPct: MAX_DRAWDOWN_STOP_PCT,
        minLeverage: 10,
        maxLeverage: LEVERAGE_ADAPT_MAX,
        bal: Number(availableBalance.toFixed(8)),
        openPos: positions.map((p) => ({
          sym: p.symbol,
          side: p.side,
          entry: p.entryPrice,
          lev: p.leverage,
          pnlPct: Number(p.pnlPercent.toFixed(2)),
          uPnl: Number(p.unrealizedPnl.toFixed(4))
        })),
        candidates: compactCandidates
      },
      compactCandidates.map((c) => c.symbol)
    );

    const { result: finalDecision, diag } = await executeDecision(aiDecision, {
      availableBalance,
      positions,
      marketMap,
      hedgeMode
    });

    const primaryPrice =
      finalDecision.markPrice ||
      marketMap.get(finalDecision.symbol)?.markPrice ||
      analyses[0].markPrice;

    positions = await getAllOpenPositions(primaryPrice);
    const updatedBalance = await getAvailableBalance();

    botState = {
      env: BINGX_ENV,
      mode: 'mtf-scalp-top-guard-reversal-shield',
      timeframe: TIMEFRAME,
      htfTimeframe: HTF_TIMEFRAME,
      strictHtfOnly: STRICT_HTF_ONLY,
      activeSymbol: finalDecision.symbol,
      leverage: finalDecision.leverage,
      lastUpdate: cycleTime,
      availableBalance: updatedBalance,
      markPrice: primaryPrice,
      lastDecision: finalDecision,
      lastError: diag.bingxOrderError,
      positions,
      scannedCount: analyses.length
    };

    lastDiagnostics = {
      timestamp: cycleTime,
      provider: finalDecision.provider || null,
      model: aiDecision.modelUsed || null,
      symbol: finalDecision.symbol,
      aiAction: aiDecision.action,
      finalAction: finalDecision.action,
      requestedLeverage: finalDecision.leverage,
      availableBalance: updatedBalance,
      calculatedQty: diag.calculatedQty,
      notionalUSDT: diag.notionalUSDT,
      minQtySpec: diag.minQtySpec,
      minNotionalSpec: diag.minNotionalSpec,
      quantityPrecisionSpec: diag.quantityPrecisionSpec,
      lastOrderPayload: diag.lastOrderPayload,
      marketPrice: primaryPrice,
      openPositionsCount: positions.length,
      holdOrSkipReason: diag.holdOrSkipReason,
      bingxOrderError: diag.bingxOrderError,
      aiErrors
    };

    console.log(
      `[${cycleTime}] [LIVE] المزود: ${finalDecision.provider} (${aiDecision.modelUsed || '-'}) | العملة: ${finalDecision.symbol} | السعر: ${primaryPrice} | الرصيد: ${updatedBalance} | الكمية: ${lastDiagnostics.calculatedQty} (~${lastDiagnostics.notionalUSDT} USDT) | القرار: ${finalDecision.action} | الرافعة: ${finalDecision.leverage}x | الصفقات: ${positions.length}${diag.holdOrSkipReason ? ` | السبب: ${diag.holdOrSkipReason}` : ''}`
    );
  } catch (err) {
    console.error('خطأ في دورة البوت:', err.message);
    botState.lastUpdate = cycleTime;
    botState.lastError = err.message;
    lastDiagnostics = {
      ...lastDiagnostics,
      timestamp: cycleTime,
      holdOrSkipReason: err.message,
      bingxOrderError: err.message
    };
  }
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => res.json(botState));

app.get('/api/diagnostics', (req, res) => {
  res.json({
    ok: !botState.lastError && !lastDiagnostics.bingxOrderError,
    botStateSummary: {
      env: botState.env,
      activeSymbol: botState.activeSymbol,
      leverage: botState.leverage,
      availableBalance: botState.availableBalance,
      lastDecision: botState.lastDecision,
      lastError: botState.lastError,
      positionsCount: botState.positions.length
    },
    diagnostics: lastDiagnostics
  });
});

app.get('/api/contract-info', async (req, res) => {
  try {
    const symbol = String(
      req.query.symbol || botState.activeSymbol || FALLBACK_SYMBOL
    ).toUpperCase();

    const data = await bingxRequest('GET', '/openApi/swap/v2/quote/contracts', {}, false);
    const list = Array.isArray(data) ? data : [];
    const contract = list.find((c) => String(c.symbol).toUpperCase() === symbol);

    if (!contract) {
      return res.status(404).json({ ok: false, error: `العقد ${symbol} غير موجود` });
    }

    const spec = getContractSpec(symbol);
    res.json({
      ok: true,
      symbol,
      contractStatus: contract.status,
      quantityPrecision: spec.quantityPrecision,
      pricePrecision: contract.pricePrecision,
      minQty: spec.minQty,
      tradeMinQuantity: contract.tradeMinQuantity,
      stepSize: spec.stepSize,
      minNotional: spec.minNotional,
      maxLeverage: spec.maxLeverage,
      raw: contract
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/bingx-check', async (req, res) => {
  try {
    const symbol = String(req.query.symbol || '1INCH-USDT').toUpperCase();
    const hedgeMode = await getPositionMode();
    const contract = await bingxRequest('GET', '/openApi/swap/v2/quote/contracts', {}, false);
    const found = Array.isArray(contract) ? contract.find((c) => c.symbol === symbol) : null;

    if (!found) {
      throw new Error(`العقد ${symbol} غير موجود`);
    }

    const leverageInfo = await bingxRequest('GET', '/openApi/swap/v2/trade/leverage', { symbol });
    const market = await getAdvancedMarketAnalysis(symbol);

    res.json({
      ok: true,
      symbol,
      positionMode: hedgeMode ? 'HEDGE' : 'ONE_WAY',
      requiredLeverageSide: hedgeMode ? 'LONG/SHORT' : 'BOTH',
      marketPrice: market.markPrice,
      contract: getContractSpec(symbol),
      leverageInfo
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(
    `الخادم يعمل على المنفذ ${PORT} في وضع (${BINGX_ENV}) | فريم ${TIMEFRAME} + تأكيد ${HTF_TIMEFRAME} (strict=${STRICT_HTF_ONLY}) + منع القمم (RSI<=${MAX_BUY_RSI}, range<=${MAX_BUY_RANGE_POS}) + حماية الانعكاس (${MAX_DRAWDOWN_STOP_PCT}%) | تكيف الرافعة: ${LEVERAGE_ADAPT_STEP} → ${LEVERAGE_ADAPT_MAX}x`
  );
  runBotCycle();
  setInterval(runBotCycle, INTERVAL_MS);
});
