import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function requiredEnv(name) {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing required function setting: ${name}`);
  return value;
}

export const supabaseUrl = () => requiredEnv('SUPABASE_URL');
export const supabaseAnonKey = () => requiredEnv('SUPABASE_ANON_KEY');
export const supabaseServiceRoleKey = () => requiredEnv('SUPABASE_SERVICE_ROLE_KEY');

export function createAdminClient() {
  return createClient(supabaseUrl(), supabaseServiceRoleKey(), {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

export async function getAuthenticatedUser(request) {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return { user: null, error: 'Sign in to continue.' };
  }

  const authClient = createClient(supabaseUrl(), supabaseAnonKey(), {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false }
  });
  const { data, error } = await authClient.auth.getUser();
  if (error || !data.user) return { user: null, error: 'Your session is invalid or expired. Sign in again.' };
  return { user: data.user, error: null };
}
