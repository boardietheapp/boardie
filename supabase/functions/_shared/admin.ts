import { errorResponse } from './http.js';
import { getAuthenticatedUser } from './supabase.js';

const denoRuntime = globalThis as typeof globalThis & {
  Deno: { env: { get: (name: string) => string | undefined } };
};

type AdminUser = { id: string };
type AdminAuthorization = { user: AdminUser; response: null } | { user: null; response: Response };

function isValidUserId(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export async function requireAdminUser(request: Request): Promise<AdminAuthorization> {
  const { user, error } = await getAuthenticatedUser(request);
  if (!user) return { user: null, response: errorResponse(error || 'Sign in to continue.', 401) };

  const ownerUserId = denoRuntime.Deno.env.get('ADMIN_USER_ID');
  if (!ownerUserId || !isValidUserId(ownerUserId)) {
    console.error('Admin console is unavailable because ADMIN_USER_ID is not configured correctly.');
    return { user: null, response: errorResponse('The admin console is not configured.', 503) };
  }
  if (user.id !== ownerUserId) {
    return { user: null, response: errorResponse('You are not authorized to use the admin console.', 403) };
  }

  return { user, response: null };
}
