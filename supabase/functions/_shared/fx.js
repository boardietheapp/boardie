const FX_URL = 'https://open.er-api.com/v6/latest/USD';
const CACHE_MS = 15 * 60 * 1000;
let cachedRates = null;
let cachedAt = 0;

export async function getUsdRates() {
  if (cachedRates && Date.now() - cachedAt < CACHE_MS) return cachedRates;

  const response = await fetch(FX_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`FX provider returned HTTP ${response.status}.`);

  const payload = await response.json();
  const rates = payload?.rates;
  if (payload?.result !== 'success' || !rates || !Number.isFinite(rates.KES) || rates.KES <= 0) {
    throw new Error('FX provider returned an invalid USD exchange-rate response.');
  }

  cachedRates = {
    rates,
    updatedAt: payload.time_last_update_utc || null
  };
  cachedAt = Date.now();
  return cachedRates;
}

export function currencyMinorUnits(currency) {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency })
      .resolvedOptions().maximumFractionDigits;
  } catch {
    return null;
  }
}

export function toMinorUnits(amountMajor, currency) {
  const digits = currencyMinorUnits(currency);
  if (!Number.isInteger(digits) || !Number.isFinite(amountMajor) || amountMajor <= 0) return null;
  return Math.round(amountMajor * (10 ** digits));
}
