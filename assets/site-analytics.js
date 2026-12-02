const SUPABASE_URL = 'https://btokprmspwebfddztnho.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_p53asdfUCod7Iu6wkh0dVA_Z1yrdhOp';
const routeNames = {
  '': 'home',
  'index.html': 'home',
  'features.html': 'features',
  'how-it-works.html': 'how-it-works',
  'pricing.html': 'pricing',
  'legal.html': 'legal',
  'studio.html': 'studio'
};
const route = routeNames[window.location.pathname.split('/').pop()] || 'other';

function record(metric, bucket) {
  fetch(`${SUPABASE_URL}/functions/v1/record-site-metric`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      'content-type': 'application/json'
    },
    body: JSON.stringify({ route, metric, bucket }),
    keepalive: true
  }).catch((error) => {
    console.warn('Could not record aggregate site metrics:', error);
  });
}

function bucketFor(metric, value) {
  if (metric === 'lcp') return value <= 2500 ? 0 : value <= 4000 ? 1 : 2;
  if (metric === 'inp') return value <= 200 ? 0 : value <= 500 ? 1 : 2;
  return value <= 0.1 ? 0 : value <= 0.25 ? 1 : 2;
}

record('page_view', 0);
import('https://cdn.jsdelivr.net/npm/web-vitals@6.2.3/+esm')
  .then(({ onCLS, onINP, onLCP }) => {
    onLCP(({ value }) => record('lcp', bucketFor('lcp', value)));
    onINP(({ value }) => record('inp', bucketFor('inp', value)));
    onCLS(({ value }) => record('cls', bucketFor('cls', value)));
  })
  .catch((error) => {
    console.warn('Could not load Core Web Vitals measurement:', error);
  });
