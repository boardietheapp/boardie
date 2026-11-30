import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { getUsdRates } from '../_shared/fx.js';

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'GET' && request.method !== 'POST') {
    return errorResponse('Method not allowed.', 405);
  }

  try {
    const { rates, updatedAt } = await getUsdRates();
    return jsonResponse(
      { base: 'USD', rates, updatedAt },
      200,
      { 'Cache-Control': 'public, max-age=900' }
    );
  } catch (error) {
    console.error('Could not load pricing FX rates:', error);
    return errorResponse('Current exchange-rate estimates are unavailable. Prices are still shown in USD.', 503);
  }
});
