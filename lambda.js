import { scrapeEndless } from './src/scraper.js';
import fs from 'fs';
import path from 'path';

// SQS worker handler: receives records with body { id, payload: { searchQuery, postalCode, baseUrl, callbackUrl } }
export const handler = async (event) => {
  // Deployment trace: read version.json artifact written at deploy time
  let versionInfo = { deployTs: 'unknown', git: 'nogit' };
  try {
    const verPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'version.json');
    const raw = fs.readFileSync(verPath, 'utf8');
    versionInfo = JSON.parse(raw);
  } catch (_) {}
  try {
    const now = new Date().toISOString();
    console.log(`[boot] version`, { deployTs: versionInfo.deployTs, git: versionInfo.git, invocation_ts: now });
  } catch {}
  const results = [];
  for (const record of event?.Records || []) {
    let msg = null;
    try {
      msg = typeof record.body === 'string' ? JSON.parse(record.body) : (record.body || {});
    } catch (_) {}
    const id = msg?.id || null;
    const payload = msg?.payload || {};

    // Fixed Samsung Endless credentials (do not pass via body)
    const EMAIL = 'marcela@samsungbh.com.br';
    const PASSWORD = 'Bkvexpress2207';

    const {
      searchQuery,
      postalCode,
      baseUrl = 'https://endless.samsung.com.br/login-user',
      callbackUrl,
    } = payload || {};

    // headless mode configurable for local debug: set HEADFUL=1 to run headless=false
    const headless = process.env.HEADFUL === '1' ? false : true;

    let outcome = { id, status: 'error', error: 'invalid-message' };
    if (searchQuery && callbackUrl && id) {
      try {
        const { finalLink } = await scrapeEndless({
          email: EMAIL,
          password: PASSWORD,
          searchQuery,
          postalCode,
          headless,
          baseUrl,
        });
        outcome = { id, status: 'done', finalLink, version: versionInfo };
      } catch (err) {
        console.error('Worker error:', err);
        outcome = { id, status: 'error', error: err?.message || String(err), version: versionInfo };
      }
      // Send callback (POST JSON)
      try {
        await fetch(callbackUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(outcome),
        });
      } catch (cbErr) {
        console.error('Callback error:', cbErr?.message || cbErr);
      }
    } else {
      console.error('Invalid SQS message, missing id/searchQuery/callbackUrl');
    }
    results.push({ id, ok: true });
  }
  return { ok: true, processed: results.length };
};
