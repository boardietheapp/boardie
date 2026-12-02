import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { createAdminClient } from '../_shared/supabase.js';

const denoRuntime = globalThis as typeof globalThis & {
  Deno: {
    serve: (handler: (request: Request) => Response | Promise<Response>) => unknown;
    env: { get: (name: string) => string | undefined };
  };
};

const ROUTES = new Set(['home', 'features', 'how-it-works', 'pricing', 'legal', 'studio', 'other']);
const VITALS = new Set(['lcp', 'inp', 'cls']);

denoRuntime.Deno.serve(async (request: Request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > 1024) return errorResponse('Metric payload is too large.', 413);

  const origin = request.headers.get('origin');
  const appBaseUrl = denoRuntime.Deno.env.get('APP_BASE_URL');
  let allowedOrigin = '';
  try {
    allowedOrigin = new URL(appBaseUrl || '').origin;
  } catch {
    console.error('Aggregate site metrics are unavailable because APP_BASE_URL is invalid.');
    return errorResponse('Site metrics are not configured.', 503);
  }
  if (!origin || origin !== allowedOrigin) {
    return errorResponse('Metric origin is not allowed.', 403);
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse('Invalid site metric.', 400);
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    return errorResponse('Invalid site metric.', 400);
  }

  const route = payload.route;
  const metric = payload.metric;
  const bucket = payload.bucket;
  if (
    typeof route !== 'string'
    || !ROUTES.has(route)
    || typeof metric !== 'string'
    || !(metric === 'page_view' || VITALS.has(metric))
    || typeof bucket !== 'number'
    || !Number.isInteger(bucket)
    || (metric === 'page_view' ? bucket !== 0 : bucket < 0 || bucket > 2)
  ) {
    return errorResponse('Invalid site metric.', 400);
  }

  try {
    const admin = createAdminClient();
    const { error } = await admin.rpc('record_site_metric', {
      p_route: route,
      p_metric: metric,
      p_bucket: bucket
    });
    if (error) throw new Error(`Could not record site metric: ${error.message}`);
    return jsonResponse({ recorded: true });
  } catch (error) {
    console.error('Could not record site metric:', error);
    return errorResponse('Could not record site metric.', 500);
  }
});
