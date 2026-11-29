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
const BINGX_API_KEY = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_ENV = (process.env.BINGX_ENV || 'live').toLowerCase();

// إعدادات التشغيل
const FALLBACK_SYMBOL = process.env.SYMBOL || 'BTC-USDT';
const TIMEFRAME = process.env.TIMEFRAME || '1m';
const SCAN_CANDIDATES_LIMIT = Number(process.env.SCAN_CANDIDATES_LIMIT || 12);
const SAFETY_BUFFER = Number(process.env.SAFETY_BUFFER || 0.02);
const INTERVAL_MS = Number(process.env.INTERVAL_MS || 120_000);
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS || 180_000);

// إعدادات التكيف مع الرافعة المالية
const LEVERAGE_ADAPT_STEP = Number(process.env.LEVERAGE_ADAPT_STEP || 5);
const LEVERAGE_ADAPT_MAX = Number(process.env.LEVERAGE_ADAPT_MAX || 50);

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

const badModelsCache = {
  mistral: new Set(),
  openrouter: new Set(),
  groq: new Set()
};

const contractSpecsMap = new Map();

let botState = {
  env: BINGX_ENV,
  mode: 'scalp-sniper-unrestricted',
  timeframe: TIMEFRAME,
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

function signBingXParams(params = {}) {
  const cleanParams = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b));

  const queryString = cleanParams
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

  const signature = crypto
    .createHmac('sha256', BINGX_API_SECRET)
    .update(queryString)
    .digest('hex');

  return {
    queryString: queryString ? `${queryString}&signature=${signature}` : `signature=${signature}`,
    signature
  };
}

async function bingxRequest(method, endpoint, params = {}, signed = true) {
  const requestParams = { ...params };
  if (signed) {
    requestParams.timestamp = Date.now();
    requestParams.recvWindow = 5000;
  }

  const { queryString } = signed
    ? signBingXParams(requestParams)
    : {
        queryString: Object.entries(requestParams)
          .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
          .join('&')
      };

  const url = `${BINGX_BASE_URL}${endpoint}${queryString ? `?${queryString}` : ''}`;
  const headers = { 'Content-Type': 'application/json' };
  if (signed) headers['X-BX-APIKEY'] = BINGX_API_KEY;

  let res;
  try {
    res = await fetch(url, { method, headers });
  } catch (netErr) {
    throw new Error(`فشل الاتصال بشبكة BingX [${endpoint}]: ${netErr.message}`);
  }

  const text = await res.text();

  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`رد غير صالح من BingX (${res.status}): ${text}`);
  }

  if (!res.ok || (json.code !== undefined && Number(json.code) !== 0)) {
    throw new Error(
      `خطأ من BingX [${endpoint}]: code=${json.code ?? res.status} msg=${json.msg || text}`
    );
  }

  return json.data ?? json;
}

async function getPlatformContracts() {
  const data = await bingxRequest('GET', '/openApi/swap/v2/quote/contracts', {}, false);
  const list = Array.isArray(data) ? data : [];

  for (const c of list) {
    if (c.symbol) {
      const prec =
        c.quantityPrecision !== undefined && c.quantityPrecision !== null
          ? Number(c.quantityPrecision)
          : null;
      const step = Number(c.stepSize || 0);
      const minNotional = Number(c.minNotional || c.tradeMinUSDT || 0);
      contractSpecsMap.set(c.symbol, {
        minQty: Number(c.tradeMinQuantity || c.minQty || 0),
        minNotional: Number.isFinite(minNotional) ? minNotional : 0,
        stepSize: step,
        quantityPrecision: Number.isInteger(prec) ? prec : null
      });
    }
  }

  const active = list.filter((c) => {
    const statusOk =
      c.status === undefined ||
      Number(c.status) === 1 ||
      String(c.status).toUpperCase() === 'ACTIVE' ||
      String(c.status).toUpperCase() === 'TRADING';
    return Boolean(c.symbol) && statusOk;
  });

  active.sort((a, b) => {
    const aUsdt = String(a.symbol).endsWith('-USDT') ? 1 : 0;
    const bUsdt = String(b.symbol).endsWith('-USDT') ? 1 : 0;
    if (bUsdt !== aUsdt) return bUsdt - aUsdt;
    return String(a.symbol).localeCompare(String(b.symbol));
  });

  return active.slice(0, SCAN_CANDIDATES_LIMIT).map((c) => c.symbol);
}

function getContractSpec(symbol) {
  return (
    contractSpecsMap.get(symbol) || {
      minQty: 0,
      minNotional: 0,
      stepSize: 0,
      quantityPrecision: null
    }
  );
}

function normalizeOrderQuantity(symbol, rawQty) {
  const qty = Number(rawQty);
  if (!Number.isFinite(qty) || qty <= 0) return 0;

  const spec = getContractSpec(symbol);
  if (Number.isInteger(spec.quantityPrecision) && spec.quantityPrecision >= 0) {
    const factor = Math.pow(10, spec.quantityPrecision);
    return Number((Math.floor(qty * factor) / factor).toFixed(spec.quantityPrecision));
  }

  if (spec.stepSize > 0 && spec.stepSize < 1) {
    const step = spec.stepSize;
    const floored = Math.floor(qty / step) * step;
    const decimals = Math.max(0, Math.min(8, String(step).split('.')[1]?.length || 4));
    return Number(floored.toFixed(decimals));
  }

  return Number(qty.toFixed(4));
}

async function getAdvancedMarketAnalysis(symbol, interval = TIMEFRAME, limit = 12) {
  const data = await bingxRequest(
    'GET',
    '/openApi/swap/v2/quote/klines',
    { symbol, interval, limit },
    false
  );

  const list = Array.isArray(data) ? data : [];
  const candles = list.map((c) => ({
    time: c.time,
    open: Number(c.open),
    high: Number(c.high),
    low: Number(c.low),
    close: Number(c.close),
    volume: Number(c.volume)
  }));

  if (!candles.length) {
    return { symbol, markPrice: 0, candles: [], metrics: null };
  }

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] || last;
  const third = candles[candles.length - 3] || prev;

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

  const scalpScore = Number(
    (
      Math.abs(mom1Pct) * 1.4 +
      Math.abs(mom3Pct) * 0.9 +
      Math.max(0, volSpike - 1) * 1.2
    ).toFixed(3)
  );

  return {
    symbol,
    markPrice: last.close,
    candles: candles.slice(-5).map((c) => ({
      o: c.open, h: c.high, l: c.low, c: c.close, v: c.volume
    })),
    metrics: {
      mom1Pct: Number(mom1Pct.toFixed(3)),
      mom3Pct: Number(mom3Pct.toFixed(3)),
      volSpike: Number(volSpike.toFixed(2)),
      rangePos: Number(rangePos.toFixed(2)),
      wickImb: Number(wickImbalance.toFixed(2)),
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

  return rawList
    .filter((p) => Math.abs(Number(p.positionAmt || 0)) > 0)
    .map((p) => {
      const amt = Number(p.positionAmt);
      const side = p.positionSide || (amt > 0 ? 'LONG' : 'SHORT');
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

      return {
        symbol: p.symbol,
        side,
        positionAmt: Math.abs(amt),
        entryPrice,
        markPrice,
        unrealizedPnl,
        pnlPercent,
        leverage: Number(p.leverage || 0)
      };
    });
}

// ✅ إصلاح: في وضع التحوط، معامل side لضبط الرافعة المالية قد يحتاج إلى BOTH
async function setLeverage(symbol, side, leverage) {
  // جرّب BOTH أولاً (ccxt يستخدم هذه الطريقة)، إذا فشل استخدم LONG/SHORT التي تم تمريرها
  try {
    return await bingxRequest('POST', '/openApi/swap/v2/trade/leverage', {
      symbol,
      side: 'BOTH',
      leverage
    });
  } catch (firstErr) {
    // إذا فشل BOTH، جرّب side التي تم تمريرها (LONG/SHORT)
    try {
      return await bingxRequest('POST', '/openApi/swap/v2/trade/leverage', {
        symbol,
        side,
        leverage
      });
    } catch (secondErr) {
      throw new Error(`فشل ضبط الرافعة (BOTH: ${firstErr.message}; ${side}: ${secondErr.message})`);
    }
  }
}

// ✅ وضع التحوط: يجب تمرير positionSide
async function placeOrder({ symbol, side, positionSide, quantity, reduceOnly = false }) {
  const formattedQty = normalizeOrderQuantity(symbol, quantity);
  if (!Number.isFinite(formattedQty) || formattedQty <= 0) {
    throw new Error(`الكمية المحسوبة (${quantity}) بعد التقريب غير صالحة لفتح الأمر`);
  }

  if (!positionSide || !['LONG', 'SHORT'].includes(positionSide)) {
    throw new Error(`وضع التحوط يتطلب positionSide=LONG أو SHORT، القيمة الحالية: ${positionSide}`);
  }

  const params = {
    symbol,
    side,
    positionSide,
    type: 'MARKET',
    quantity: formattedQty
  };
  if (reduceOnly) params.reduceOnly = 'true';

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
  const usableMargin = availableBalance * (1 - safetyBuffer);
  const positionValueUSDT = usableMargin * leverage;
  return positionValueUSDT / price;
}

// ✅ إصلاح: 109400 هو خطأ في المعاملات وليس خطأ في الرصيد. هنا فقط نحدد أخطاء الرصيد الحقيقية
function isInsufficientFundsError(errorMsg) {
  if (!errorMsg) return false;
  const msg = String(errorMsg).toLowerCase();
  // فقط حدد أخطاء الرصيد/الهامش الحقيقية، لا تشمل 109400
  return (
    msg.includes('insufficient') ||
    msg.includes('not enough') ||
    msg.includes('margin is not enough') ||
    msg.includes('available margin') ||
    msg.includes('balance is not enough')
  );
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

  let chosenSymbol = parsed.symbol ? String(parsed.symbol).trim().toUpperCase() : null;
  if (chosenSymbol && availableSymbols.length > 0 && !availableSymbols.includes(chosenSymbol)) {
    const normalized = chosenSymbol.replace('-', '');
    const matched = availableSymbols.find((s) => s.replace('-', '') === normalized);
    chosenSymbol = matched || availableSymbols[0];
  } else if (!chosenSymbol) {
    chosenSymbol = availableSymbols[0] || FALLBACK_SYMBOL;
  }

  const rawLev = Number(parsed.leverage);
  const leverage = Number.isFinite(rawLev) && rawLev >= 1 ? Math.round(rawLev) : null;

  return {
    action,
    symbol: chosenSymbol,
    leverage,
    reason: parsed.reason || 'اصطياد سريع بناءً على التحليل المتقدم'
  };
}

function isLikelyChatModel(id) {
  if (!id) return false;
  const lower = String(id).toLowerCase();
  const blockedKeywords = [
    'guard', 'prompt-guard', 'orpheus', 'whisper', 'embed', 'embedding',
    'tts', 'audio', 'speech', 'vision', 'moderation', 'transcribe',
    'safeguard', 'rerank', 'gpt-oss'
  ];
  if (blockedKeywords.some((k) => lower.includes(k))) return false;

  const preferredPrefixes = ['llama', 'qwen', 'gemma', 'mistral', 'deepseek', 'mixtral'];
  return preferredPrefixes.some((p) => lower.includes(p));
}

async function fetchAvailableChatModels(baseUrl, apiKey) {
  try {
    const modelsUrl = baseUrl.replace('/chat/completions', '/models');
    const res = await fetch(modelsUrl, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    if (!res.ok) return [];
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : [];
    return list.map((m) => m.id).filter(isLikelyChatModel);
  } catch {
    return [];
  }
}

async function callOpenAICompatibleProvider({
  id, label, url, apiKey, model, systemPrompt, userContent, availableSymbols, useJsonFormat = false
}) {
  if (!apiKey) throw new Error(`مفتاح ${label} غير مضبوط`);

  const now = Date.now();
  if (now < cooldownUntil[id]) {
    const remSec = Math.ceil((cooldownUntil[id] - now) / 1000);
    throw new Error(`${label} في فترة انتظار (${remSec} ثانية)`);
  }

  const sendChatRequest = async (targetModel, jsonMode) => {
    const body = {
      model: targetModel,
      temperature: 0.35,
      max_tokens: 180,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
      ]
    };
    if (jsonMode) body.response_format = { type: 'json_object' };

    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body)
    });
  };

  async function trySingleModel(targetModel) {
    let response;
    try {
      response = await sendChatRequest(targetModel, useJsonFormat);
    } catch (netErr) {
      throw { retryableModel: true, message: `${label} شبكة [${targetModel}]: ${netErr.message}` };
    }

    if (!response.ok && response.status === 400 && useJsonFormat) {
      const firstErr = await response.text();
      if (firstErr.includes('json_validate_failed') || firstErr.includes('response_format')) {
        try {
          response = await sendChatRequest(targetModel, false);
        } catch (netErr) {
          throw { retryableModel: true, message: `${label} شبكة [${targetModel}]: ${netErr.message}` };
        }
      } else {
        throw { retryableModel: true, message: `${label} error (400) [${targetModel}]: ${firstErr}` };
      }
    }

    if (response.status === 429) {
      const retryAfterHeader = Number(response.headers.get('retry-after'));
      const waitMs = Math.max(
        30_000,
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader * 1000
          : RATE_LIMIT_BACKOFF_MS
      );
      cooldownUntil[id] = Date.now() + waitMs;
      throw {
        retryableModel: false,
        message: `${label} 429 rate limit (انتظار ${Math.ceil(waitMs / 1000)} ثانية)`
      };
    }

    if (!response.ok) {
      const errText = await response.text();
      throw {
        retryableModel: [400, 403, 404].includes(response.status),
        message: `${label} error (${response.status}) [${targetModel}]: ${errText}`
      };
    }

    const data = await response.json();
    const parsed = parseDecisionJson(data?.choices?.[0]?.message?.content, availableSymbols);
    cachedWorkingModel[id] = targetModel;
    return {
      ...parsed,
      modelUsed: targetModel,
      reason: `[${label}:${targetModel}] ${parsed.reason}`,
      provider: id
    };
  }

  const initialCandidates = Array.from(
    new Set([cachedWorkingModel[id], model].filter(Boolean))
  ).filter((m) => !badModelsCache[id].has(m));

  let lastErrorMsg = '';

  for (const targetModel of initialCandidates) {
    try {
      return await trySingleModel(targetModel);
    } catch (errObj) {
      lastErrorMsg = errObj.message || String(errObj);
      if (errObj.retryableModel) {
        badModelsCache[id].add(targetModel);
        if (cachedWorkingModel[id] === targetModel) cachedWorkingModel[id] = null;
        continue;
      }
      throw new Error(lastErrorMsg);
    }
  }

  const discovered = (await fetchAvailableChatModels(url, apiKey)).filter(
    (m) => !badModelsCache[id].has(m)
  );
  if (discovered.length > 0) {
    const fallbackModel = discovered[0];
    try {
      return await trySingleModel(fallbackModel);
    } catch (errObj) {
      badModelsCache[id].add(fallbackModel);
      lastErrorMsg = errObj.message || String(errObj);
      if (!errObj.retryableModel) throw new Error(lastErrorMsg);
    }
  }

  throw new Error(lastErrorMsg || `فشلت النماذج المتاحة لدى ${label}`);
}

async function askAIWithTripleFallback(payload, availableSymbols) {
  const systemPrompt = `أنت بوت اصطياد سريع (Scalping / Sniper) في عقود الآجلة الحقيقية على BingX.
تم تجهيز تحليل متقدم لكل عملة من المنصة (زخم mom1Pct/mom3Pct، قفزة حجم volSpike، موقع السعر في المدى rangePos، ذيول wickImb، ودرجة السرعة scalpScore).
اختر بحرية العملة التي تراها من المنصة، والقرار (BUY|SELL|CLOSE|HOLD)، والرافعة المالية التي تراها مناسبة لحجم الرصيد وحركة الاصطياد السريعة دون تقييد مني.
ركز على الاصطياد السريع والخروج الفوري عند تغير الزخم أو انعكاس السعر، ولا تلتزم بصفقات طويلة.
أرجع JSON فقط دون أي نص إضافي بهذا الشكل:
{"symbol":"اسم_العملة_من_القائمة","action":"BUY|SELL|CLOSE|HOLD","leverage":10,"reason":"سبب سريع ومباشر"}`;

  const userContent = JSON.stringify(payload);

  const providers = [
    {
      id: 'mistral', label: 'Mistral',
      url: 'https://api.mistral.ai/v1/chat/completions',
      apiKey: MISTRAL_API_KEY, model: MISTRAL_MODEL, useJsonFormat: true
    },
    {
      id: 'openrouter', label: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: OPENROUTER_API_KEY, model: OPENROUTER_MODEL, useJsonFormat: false
    },
    {
      id: 'groq', label: 'Groq',
      url: 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: GROQ_API_KEY, model: GROQ_MODEL, useJsonFormat: true
    }
  ];

  const errors = [];

  for (const p of providers) {
    try {
      const decision = await callOpenAICompatibleProvider({
        ...p, systemPrompt, userContent, availableSymbols
      });
      return { decision, aiErrors: errors };
    } catch (err) {
      errors.push(err.message);
      console.warn(`تعذر ${p.label}، جاري الانتقال للمزود التالي:`, err.message);
    }
  }

  throw new Error(`تعذرت جميع مزودات الذكاء الاصطناعي الثلاثة: ${errors.join(' | ')}`);
}

async function executeDecision(decision, { availableBalance, positions, marketMap }) {
  const targetSymbol = decision.symbol || FALLBACK_SYMBOL;
  const targetMarket =
    marketMap.get(targetSymbol) || (await getAdvancedMarketAnalysis(targetSymbol));
  const markPrice = targetMarket.markPrice;
  const openPosOnTarget = positions.find((p) => p.symbol === targetSymbol) || null;
  const anyOpenPos = positions[0] || null;

  const spec = getContractSpec(targetSymbol);
  let chosenLeverage = decision.leverage || 10;
  const rawQty = calculateFullCapitalQuantity(
    availableBalance, chosenLeverage, markPrice, SAFETY_BUFFER
  );
  let formattedQty = normalizeOrderQuantity(targetSymbol, rawQty);
  let notionalUSDT = Number((formattedQty * markPrice).toFixed(4));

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

  if (decision.action === 'CLOSE') {
    const posToClose = openPosOnTarget || anyOpenPos;
    if (!posToClose) {
      holdOrSkipReason = 'طلب الذكاء الاصطناعي CLOSE ولكن لا توجد صفقة مفتوحة لإغلاقها';
      return {
        result: {
          ...decision, symbol: targetSymbol, leverage: chosenLeverage, markPrice,
          action: 'HOLD', reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: { ...baseDiag, holdOrSkipReason, bingxOrderError }
      };
    }

    try {
      const closeSide = posToClose.side === 'LONG' ? 'SELL' : 'BUY';
      const orderRes = await placeOrder({
        symbol: posToClose.symbol,
        side: closeSide,
        positionSide: posToClose.side,
        quantity: posToClose.positionAmt,
        reduceOnly: true
      });
      lastOrderPayload = orderRes.payload;

      return {
        result: {
          ...decision, symbol: posToClose.symbol,
          leverage: posToClose.leverage || chosenLeverage, markPrice, action: 'CLOSE'
        },
        diag: {
          ...baseDiag, calculatedQty: posToClose.positionAmt,
          notionalUSDT: Number((posToClose.positionAmt * markPrice).toFixed(4)),
          lastOrderPayload, holdOrSkipReason: null, bingxOrderError: null
        }
      };
    } catch (err) {
      bingxOrderError = err.message;
      lastOrderPayload = err.attemptedPayload || null;
      holdOrSkipReason = `فشل إغلاق الصفقة الحقيقية على BingX: ${err.message}`;
      return {
        result: {
          ...decision, symbol: posToClose.symbol,
          leverage: posToClose.leverage || chosenLeverage, markPrice,
          action: 'HOLD', reason: `${decision.reason} | ${holdOrSkipReason}`
        },
        diag: {
          ...baseDiag, calculatedQty: posToClose.positionAmt,
          notionalUSDT: Number((posToClose.positionAmt * markPrice).toFixed(4)),
          lastOrderPayload, holdOrSkipReason, bingxOrderError
        }
      };
    }
  }

  if (decision.action === 'BUY' || decision.action === 'SELL') {
    if (openPosOnTarget) {
      holdOrSkipReason = `توجد صفقة ${openPosOnTarget.side} مفتوحة بالفعل على ${targetSymbol}`;
      return {
        result: {
          ...decision, symbol: targetSymbol,
          leverage: openPosOnTarget.leverage || chosenLeverage, markPrice,
          action: 'HOLD',
          reason: `${holdOrSkipReason}؛ انتظر CLOSE أولاً للخروج السريع أو عكس الاتجاه`
        },
        diag: { ...baseDiag, holdOrSkipReason, bingxOrderError: null }
      };
    }

    if (availableBalance <= 0) {
      holdOrSkipReason = `الرصيد الحقيقي المتاح (${availableBalance}) يساوي أو أقل من صفر في حساب العقود`;
      return {
        result: {
          ...decision, symbol: targetSymbol, leverage: chosenLeverage, markPrice,
          action: 'HOLD', reason: holdOrSkipReason
        },
        diag: { ...baseDiag, holdOrSkipReason, bingxOrderError: null }
      };
    }

    const positionSide = decision.action === 'BUY' ? 'LONG' : 'SHORT';
    const orderSide = decision.action === 'BUY' ? 'BUY' : 'SELL';
    let lastLeverageError = null;
    let lastOrderError = null;
    let attemptedLev = chosenLeverage;
    let attemptedQty = formattedQty;
    let attemptedNotional = notionalUSDT;

    // آلية التكيف مع الرافعة المالية: فقط عندما يكون هناك خطأ حقيقي في الرصيد، قم برفع الرافعة
    for (let lev = chosenLeverage; lev <= LEVERAGE_ADAPT_MAX; lev += LEVERAGE_ADAPT_STEP) {
      const qty = calculateFullCapitalQuantity(availableBalance, lev, markPrice, SAFETY_BUFFER);
      const normQty = normalizeOrderQuantity(targetSymbol, qty);
      const ntl = Number((normQty * markPrice).toFixed(4));

      if (normQty <= 0) {
        lastOrderError = `الكمية المحسوبة (${normQty}) غير صالحة عند الرافعة ${lev}x`;
        continue;
      }

      attemptedLev = lev;
      attemptedQty = normQty;
      attemptedNotional = ntl;

      try {
        await setLeverage(targetSymbol, positionSide, lev);
      } catch (levErr) {
        lastLeverageError = levErr.message;
        console.warn(`تنبيه ضبط الرافعة [${targetSymbol}] (${lev}x):`, levErr.message);
        // لا تتوقف هنا، قد تكون الرافعة مضبوطة بالفعل
      }

      try {
        const orderRes = await placeOrder({
          symbol: targetSymbol,
          side: orderSide,
          positionSide,
          quantity: normQty
        });

        // نجاح
        chosenLeverage = lev;
        formattedQty = normQty;
        notionalUSDT = ntl;
        lastOrderPayload = orderRes.payload;

        return {
          result: {
            ...decision, symbol: targetSymbol, leverage: lev, markPrice,
            reason: `${decision.reason} (تكيف الرافعة إلى ${lev}x)`
          },
          diag: {
            ...baseDiag,
            calculatedQty: formattedQty,
            notionalUSDT,
            lastOrderPayload,
            holdOrSkipReason: null,
            bingxOrderError: null
          }
        };
      } catch (orderErr) {
        lastOrderError = orderErr.message;

        // ✅ المفتاح: فقط عندما يكون هناك خطأ حقيقي في الرصيد، استمر في رفع الرافعة؛ وإلا توقف فوراً
        if (!isInsufficientFundsError(orderErr.message)) {
          holdOrSkipReason = `رفضت BingX تنفيذ أمر ${decision.action} على ${targetSymbol} (قيمة الصفقة ~${ntl} USDT): ${orderErr.message}`;
          return {
            result: {
              ...decision, symbol: targetSymbol, leverage: lev, markPrice,
              action: 'HOLD', reason: `${decision.reason} | ${holdOrSkipReason}`
            },
            diag: {
              ...baseDiag, calculatedQty: normQty, notionalUSDT: ntl,
              lastOrderPayload: orderErr.attemptedPayload || null,
              holdOrSkipReason, bingxOrderError: orderErr.message
            }
          };
        }

        // خطأ رصيد حقيقي، جرب الرافعة التالية
        console.log(`⚠️ رصيد غير كافٍ عند ${lev}x (${normQty} ≈ ${ntl} USDT)، جاري رفع الرافعة إلى ${lev + LEVERAGE_ADAPT_STEP}x...`);
      }
    }

    holdOrSkipReason = `فشلت جميع محاولات فتح الصفقة حتى الرافعة ${LEVERAGE_ADAPT_MAX}x. آخر خطأ: ${lastOrderError || lastLeverageError || 'غير معروف'}`;
    return {
      result: {
        ...decision, symbol: targetSymbol, leverage: attemptedLev, markPrice,
        action: 'HOLD', reason: `${decision.reason} | ${holdOrSkipReason}`
      },
      diag: {
        ...baseDiag, calculatedQty: attemptedQty, notionalUSDT: attemptedNotional,
        lastOrderPayload, holdOrSkipReason,
        bingxOrderError: lastOrderError || lastLeverageError
      }
    };
  }

  holdOrSkipReason = `قرار الذكاء الاصطناعي هو HOLD: ${decision.reason}`;
  return {
    result: {
      ...decision, symbol: targetSymbol, leverage: chosenLeverage, markPrice, action: 'HOLD'
    },
    diag: { ...baseDiag, holdOrSkipReason, bingxOrderError: null }
  };
}

async function runBotCycle() {
  const cycleTime = new Date().toISOString();
  try {
    const platformSymbols = await getPlatformContracts();
    const availableBalance = await getAvailableBalance();
    let positions = await getAllOpenPositions(0);

    const openSymbols = positions.map((p) => p.symbol);
    const symbolsToScan = Array.from(new Set([...openSymbols, ...platformSymbols])).slice(
      0, SCAN_CANDIDATES_LIMIT
    );

    const analyses = [];
    const marketMap = new Map();

    for (const sym of symbolsToScan) {
      try {
        const analysis = await getAdvancedMarketAnalysis(sym, TIMEFRAME, 12);
        if (analysis.markPrice > 0) {
          analyses.push(analysis);
          marketMap.set(sym, analysis);
        }
      } catch (symErr) {
        console.warn(`تخطي فحص ${sym}:`, symErr.message);
      }
    }

    if (!analyses.length) throw new Error('لم يتمكن البوت من جلب بيانات أي عقد من المنصة');

    const sortedBySpeed = [...analyses].sort(
      (a, b) => (b.metrics?.scalpScore || 0) - (a.metrics?.scalpScore || 0)
    );

    const candidateList = sortedBySpeed.map((a) => ({
      sym: a.symbol, px: a.markPrice, m: a.metrics, k: a.candles
    }));

    const { decision: aiDecision, aiErrors } = await askAIWithTripleFallback(
      {
        style: 'fast-scalp-sniper',
        env: BINGX_ENV,
        tf: TIMEFRAME,
        bal: Number(availableBalance.toFixed(2)),
        openPos: positions.map((p) => ({
          sym: p.symbol, side: p.side, entry: p.entryPrice,
          lev: p.leverage, pnlPct: Number(p.pnlPercent.toFixed(2))
        })),
        candidates: candidateList
      },
      analyses.map((a) => a.symbol)
    );

    const { result: finalDecision, diag } = await executeDecision(aiDecision, {
      availableBalance, positions, marketMap
    });

    const primaryPrice =
      finalDecision.markPrice ||
      marketMap.get(finalDecision.symbol)?.markPrice ||
      analyses[0].markPrice;

    positions = await getAllOpenPositions(primaryPrice);
    const updatedBalance = await getAvailableBalance();

    botState = {
      env: BINGX_ENV,
      mode: 'scalp-sniper-unrestricted',
      timeframe: TIMEFRAME,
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
      env: botState.env, activeSymbol: botState.activeSymbol,
      leverage: botState.leverage, availableBalance: botState.availableBalance,
      lastDecision: botState.lastDecision, lastError: botState.lastError,
      positionsCount: botState.positions.length
    },
    diagnostics: lastDiagnostics
  });
});

app.get('/api/contract-info', async (req, res) => {
  try {
    const sym = String(req.query.symbol || botState.activeSymbol || FALLBACK_SYMBOL).toUpperCase();
    const data = await bingxRequest('GET', '/openApi/swap/v2/quote/contracts', {}, false);
    const list = Array.isArray(data) ? data : [];
    const found = list.find((c) => String(c.symbol).toUpperCase() === sym);

    if (!found) return res.status(404).json({ ok: false, error: `العقد ${sym} غير موجود` });

    res.json({
      ok: true, symbol: found.symbol, status: found.status,
      quantityPrecision: found.quantityPrecision, pricePrecision: found.pricePrecision,
      tradeMinQuantity: found.tradeMinQuantity, minQty: found.minQty,
      stepSize: found.stepSize, raw: found
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(
    `الخادم يعمل على المنفذ ${PORT} في وضع (${BINGX_ENV}) | اصطياد سريع حر (${TIMEFRAME}) | تكيف الرافعة: ${LEVERAGE_ADAPT_STEP} → ${LEVERAGE_ADAPT_MAX}x`
  );
  runBotCycle();
  setInterval(runBotCycle, INTERVAL_MS);
});
