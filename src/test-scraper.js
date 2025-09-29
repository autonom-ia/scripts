import 'dotenv/config';
import { handler } from '../lambda.js';

async function main() {
  const searchQuery = process.env.SEARCH_QUERY || 'SM-S938BZKKZTO';
  const postalCode = process.env.POSTAL_CODE || '31140450';
  const baseUrl = process.env.ENDLESS_BASE_URL || 'https://endless.samsung.com.br/login-user';

  const event = {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ searchQuery, postalCode, baseUrl })
  };

  const res = await handler(event);
  console.log('[Test] status:', res.statusCode);
  try {
    const payload = JSON.parse(res.body || '{}');
    if (payload.finalLink) {
      console.log('FINAL_LINK=' + payload.finalLink);
    } else {
      console.log('[Test] response:', payload);
    }
  } catch (e) {
    console.log('[Test] raw body:', res.body);
  }
}

main().catch((e) => {
  console.error('[Test] error:', e);
  process.exit(1);
});
