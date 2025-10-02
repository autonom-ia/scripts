import chromium from '@sparticuz/chromium';
import puppeteerCore from 'puppeteer-core';

async function firstVisible(ctx, locatorGetters = []) {
  for (const get of locatorGetters) {
    try {
      const el = await get();
      if (!el) continue;
      // Check visibility in Puppeteer by offsetParent or bounding box
      const visible = await ctx.evaluate((node) => {
        if (!node) return false;
        const style = window.getComputedStyle(node);
        if (style && (style.visibility === 'hidden' || style.display === 'none' || parseFloat(style.opacity || '1') === 0)) return false;
        const rect = node.getBoundingClientRect();
        return !!(rect && rect.width > 0 && rect.height > 0);
      }, el).catch(() => false);
      if (visible) return el;
    } catch (_) {}
  }
  return null;
}

async function getCheckoutContext(page) {
  const candidates = page.frames();
  // Debug: list frames
  try {
    const urls = candidates.map(f => {
      try { return f.url(); } catch { return 'n/a'; }
    });
    console.log('[debug] frames:', urls);
  } catch (_) {}
  for (const f of candidates) {
    try {
      const url = f.url();
      if (/checkout\/.*/i.test(url) || /#\/cart/i.test(url) || /storeplus\.samsung\.com\.br/i.test(url) || /vtex/i.test(url)) {
        return f;
      }
    } catch (_) {}
  }
  return page;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startTs = Date.now();
const log = (...args) => {
  const elapsed = ((Date.now() - startTs) / 1000).toFixed(1);
  console.log(`[scraper ${elapsed}s]`, ...args);
};

// Debug helper: dump a compact DOM snapshot for remote diagnosis
async function logDomSnapshot(page, logFn, label) {
  try {
    const snap = await page.evaluate(() => {
      const html = document.documentElement ? document.documentElement.outerHTML : (document.body ? document.body.outerHTML : '');
      const title = document.title || '';
      const url = location.href;
      return { url, title, html: (html || '').slice(0, 12000) };
    }).catch(() => null);
    if (snap) {
      logFn('[DOMSNAP v1]', { label, url: snap.url, title: snap.title, htmlPrefix: snap.html.slice(0, 500), len: snap.html.length });
    } else {
      logFn('[DOMSNAP v1]', { label, note: 'snapshot-eval-null' });
    }
  } catch (e) {
    try { logFn('[DOMSNAP v1]', { label, err: e?.message }); } catch {}
  }
}

// Ensure Samsung Care is not included: select the option "Não incluir Samsung Care+"
async function selectNoSamsungCare(page, logFn = console.log) {
  try {
    // Wait briefly for the Samsung Care option container to appear
    await page.waitForSelector('.samsungmaster-global-pdp-ea-5-x-samsungCareOption', { timeout: 20000 }).catch(() => {});

    // Helper to verify active state of the "Não incluir" option
    const isNoCareActive = async () => {
      try {
        return await page.evaluate(() => {
          const label = document.querySelector("label[for='samsung-care-0']");
          if (!label) return false;
          const wrapper = label.querySelector('.samsungmaster-global-pdp-ea-5-x-wrapperOption');
          return !!(wrapper && wrapper.className.includes('isActive'));
        });
      } catch { return false; }
    };

    // Preferred target: the label for the #samsung-care-0 input
    let target = await page.$("label[for='samsung-care-0']").catch(() => null);
    let targetBy = "label[for='samsung-care-0']";
    if (!target) {
      // Fallbacks: input by id, other selectors, or label containing text
      const candidates = [
        { by: "#samsung-care-0", get: () => page.$('#samsung-care-0') },
        { by: "input.vtex-checkbox__input[name='WarrantyDetails']", get: () => page.$("input.vtex-checkbox__input[name='WarrantyDetails']") },
        // No XPath: scan DOM and match text
        { by: "label:contains('Não incluir Samsung Care+') (scan)", get: () => page.evaluateHandle(() => {
            const labs = Array.from(document.querySelectorAll('label'));
            return labs.find(l => (l.innerText || '').includes('Não incluir Samsung Care+')) || null;
          }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null) },
        { by: "samsungCareOption contains 'Não incluir' (scan)", get: () => page.evaluateHandle(() => {
            const nodes = Array.from(document.querySelectorAll('[class*="samsungCareOption"], [class*="ssgoptionwrapper"]'));
            return nodes.find(n => (n.innerText || '').includes('Não incluir')) || null;
          }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null) },
      ];
      for (const c of candidates) { const el = await c.get().catch(() => null); if (el) { target = el; targetBy = c.by; break; } }
    }

    if (!target) { logFn('Samsung Care: option not found (skip)'); return false; }

    try { await target.evaluate(el => el.scrollIntoView({ behavior: 'auto', block: 'center' })); } catch {}
    logFn('Samsung Care: candidate element located', { by: targetBy });

    // Retry up to 3x to toggle and verify active state
    for (let attempt = 1; attempt <= 3; attempt++) {
      const activeBefore = await isNoCareActive();
      logFn('Samsung Care: state before click', { active: activeBefore, attempt });
      if (activeBefore) { logFn('Samsung Care: already set to "Não incluir"'); return true; }

      // Try clicking label/input and programmatic click as fallback
      try { await page.evaluate(node => node && node.click && node.click(), target); } catch {}
      try { await target.click({ delay: 10 }); } catch {}
      await sleep(300);

      const activeAfter = await isNoCareActive();
      logFn('Samsung Care: state after click', { active: activeAfter, attempt });
      if (activeAfter) return true;
    }

    // Last resort: programmatically mark input checked=false if possible (ensure "não incluir")
    try {
      const forced = await page.evaluate(() => {
        const inp = document.querySelector('#samsung-care-0');
        if (inp && 'checked' in inp) {
          // Ensure the option is the selected one by firing change
          const was = inp.checked;
          if (was) {
            inp.click(); // toggle off
          } else {
            // If the UI expects a click to confirm selection, click the label
            const lbl = document.querySelector("label[for='samsung-care-0']");
            if (lbl) lbl.click();
          }
          return true;
        }
        return false;
      });
      logFn('Samsung Care: force programmatic toggle result', { ok: forced });
    } catch {}

    return await isNoCareActive();
  } catch { return false; }
}

// Fast CEP filler: finds the CEP input and triggers calculation quickly
async function tryFillCep(page, postalCode, logFn = console.log) {
  try {
    logFn('CEP: start fill (early)');
    let cepInput = null;
    let cepFoundBy = null;
    const cepCandidates = [
      { by: '#postal-code', get: () => page.$('#postal-code') },
      { by: "input[name='postal-code']", get: () => page.$("input[name='postal-code']") },
      { by: "input[placeholder*='CEP' i]", get: () => page.$("input[placeholder*='CEP' i]") },
    ];
    for (const c of cepCandidates) {
      const el = await c.get().catch(() => null);
      if (el) { cepInput = el; cepFoundBy = c.by; break; }
    }
    if (!cepInput) return false;
    try {
      const descr = await page.evaluate(el => ({ tag: el.tagName, id: el.id, name: el.getAttribute('name') }), cepInput).catch(() => ({}));
      logFn('CEP: input found', { by: cepFoundBy, el: descr });
    } catch {}

    const masked = (() => {
      const digits = String(postalCode || '').replace(/\D+/g, '').slice(0, 8);
      return digits.length === 8 ? `${digits.slice(0,5)}-${digits.slice(5)}` : digits;
    })();

    try { await cepInput.focus(); } catch {}
    // Set value directly and dispatch events
    try {
      await page.evaluate((el, val) => {
        const proto = Object.getPrototypeOf(el);
        const desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, val); else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
      }, cepInput, masked);
    } catch {}
    // Fallback type
    try {
      const current = await page.evaluate(el => el && el.value ? el.value : '', cepInput).catch(() => '');
      if (!current || current.replace(/\D+/g,'') !== masked.replace(/\D+/g,'')) {
        await cepInput.click({ clickCount: 3 }).catch(() => {});
        await page.keyboard.type(masked, { delay: 10 });
      }
    } catch {}

    // Click calcular (short waits)
    let calcBtn = null; let calcFoundBy = null;
    const calcCandidates = [
      { by: '#buttonPostalCodePdp', get: () => page.$('#buttonPostalCodePdp') },
      { by: "button[id*='PostalCode' i]", get: () => page.$("button[id*='PostalCode' i]") },
      { by: "//button[contains(.,'Calcular') or contains(.,'calcular')]", get: () => (page.$x ? page.$x("//button[contains(.,'Calcular') or contains(.,'calcular')]").then(r => r[0] || null) : Promise.resolve(null)) },
    ];
    for (const c of calcCandidates) {
      const el = await c.get().catch(() => null);
      if (el) { calcBtn = el; calcFoundBy = c.by; break; }
    }
    if (calcBtn) {
      logFn('CEP: click calcular (early)', { by: calcFoundBy });
      try { await calcBtn.click(); } catch { try { await page.evaluate(el => el && el.click(), calcBtn); } catch {} }
      await Promise.race([
        page.waitForFunction(() => {
          const el = document.querySelector('#postal-code, input[name="postal-code"]');
          const val = el && 'value' in el ? el.value : '';
          const txt = document.body.innerText || '';
          return (val && String(val).length >= 8) && /frete|entrega|prazo/i.test(txt);
        }, { timeout: 20000 }).catch(() => {}),
        sleep(800),
      ]);
      logFn('CEP: calcular done (early)');
    } else {
      await logDomSnapshot(page, logFn, 'cep-calc-miss');
      try { await page.keyboard.press('Enter'); } catch {}
      await sleep(600);
    }
    return true;
  } catch { return false; }
}

// Wait for checkout and click the "Compartilhar link da venda" button (fast path)
async function waitCheckoutAndClickShare(page) {
  log('Checkout: waiting cart page');
  // Wait URL and/or cart root present
  try {
    await Promise.race([
      page.waitForFunction(() => /\/checkout\//i.test(location.href), { timeout: 20000 }),
      page.waitForSelector('#cart-choose-more-products, .cart-links, [data-i18n="cart.finalize"]', { timeout: 20000 }).catch(() => {}),
      sleep(800),
    ]);
  } catch {}
  log('Checkout: url:', page.url());

  // Use checkout frame if present, else top-level
  // const ctx = await getCheckoutContext(page);
  // log('Checkout: searching share button');
  // let shareBtn = null;
  // try {
  //   // short polling to be resilient
  //   for (let i = 0; i < 8 && !shareBtn; i++) {
  //     shareBtn = await firstVisible(ctx, [
  //       () => ctx.$ ? ctx.$('button.endless-aisle-button') : null,
  //       () => ctx.$ ? ctx.$(".cart-links button.endless-aisle-button") : null,
  //       () => ctx.$x ? ctx.$x("//button[contains(.,'Compartilhar link da venda')]").then(r => r[0] || null) : null,
  //     ]);
  //     if (shareBtn) break;
  //     await sleep(800);
  //   }
  // } catch {}

  if (!shareBtn) {
    log('Checkout: share button not found (fast path)');
    return false;
  }

  try {
    await (ctx.evaluate ? ctx.evaluate(el => el.scrollIntoView({ behavior:'auto', block:'center' }), shareBtn) : page.evaluate(el => el.scrollIntoView({ behavior:'auto', block:'center' }), shareBtn));
  } catch {}
  try { await shareBtn.click(); } catch { try { await (ctx.evaluate ? ctx.evaluate(el => el && el.click(), shareBtn) : page.evaluate(el => el && el.click(), shareBtn)); } catch {} }
  log('Checkout: clicked share');
  return true;
}

export async function scrapeEndless({
  baseUrl = 'https://endless.samsung.com.br/login-user',
  email,
  password,
  searchQuery,
  postalCode = '31140450',
  headless = true,
} = {}) {
  if (!email || !password || !searchQuery) {
    throw new Error('email, password, and searchQuery are required');
  }
  // Keep track of the PDP skuId to be able to add the item on storeplus as a fallback
  let lastSkuId = null;
  let browser;
  // Lambda parity: always use @sparticuz/chromium
  let execPath = await chromium.executablePath();
  try {
    browser = await puppeteerCore.launch({
      args: [...chromium.args, '--window-size=1366,768'],
      defaultViewport: { width: 1366, height: 768 },
      executablePath: execPath,
      headless,
      ignoreHTTPSErrors: true,
    });
  } catch (e) {
    // Helpful guidance when running on non-Linux hosts with Lambda binary
    const msg = e && (e.message || String(e));
    throw new Error(`Chromium launch failed: ${msg}. To run identical to Lambda on macOS/Windows, execute inside a Linux container (see README: docker run node:18 ...).`);
  }
  const page = await browser.newPage();
  try {
    // Fixed viewport for deterministic layout across environments
    await page.setViewport({ width: 1366, height: 768, deviceScaleFactor: 1 });
  } catch (_) {}
  let finalLink = null;

  try {
    log('goto login', baseUrl);
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('form', { visible: true, timeout: 20000 });

    const emailLoc = await firstVisible(page, [
      () => page.$('input[name="email"]'),
      () => page.$('input[type="email"]'),
      // Fallback by scanning inputs and matching placeholder text without XPath
      () => page.evaluateHandle(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        return inputs.find(i => (i.getAttribute('placeholder') || '').toLowerCase().includes('email')) || null;
      }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null),
    ]);
    const passLoc = await firstVisible(page, [
      () => page.$('input[name="password"]'),
      () => page.$('input[type="password"]'),
      // Fallbacks without XPath: match placeholder text
      () => page.evaluateHandle(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        return inputs.find(i => (i.getAttribute('placeholder') || '').toLowerCase().includes('senha')) || null;
      }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null),
      () => page.evaluateHandle(() => {
        const inputs = Array.from(document.querySelectorAll('input'));
        return inputs.find(i => (i.getAttribute('placeholder') || '').toLowerCase().includes('password')) || null;
      }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null),
    ]);
    if (!emailLoc || !passLoc) throw new Error('Login fields not found');
    await emailLoc.click({ delay: 10 }).catch(() => {});
    await emailLoc.type(email, { delay: 20 });
    await passLoc.click({ delay: 10 }).catch(() => {});
    await passLoc.type(password, { delay: 20 });

    const submitBtn = await firstVisible(page, [
      () => page.$('button[type="submit"]'),
      // Fallback without XPath: scan buttons and match innerText 'continuar'
      () => page.evaluateHandle(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        return btns.find(b => (b.innerText || '').toLowerCase().includes('continuar')) || null;
      }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null),
    ]);
    if (!submitBtn) throw new Error('Login submit button not found');
    log('click submit login');
    await submitBtn.click();
    // Prefer quick URL stabilization over long networkidle on SPA
    await Promise.race([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch((e) => log('waitForNavigation post-login err:', e?.message)),
      page.waitForFunction(() => location.hostname.includes('endless.samsung.com.br'), { timeout: 20000 }).catch((e) => log('waitForFunction host err:', e?.message)),
      sleep(1200),
    ]);
    // Additionally, wait for a marker that indicates authenticated home (text or menu entries)
    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      return /Bem vindo à loja|Nova Venda|Gerenciamento|Últimas Vendas/i.test(txt);
    }, { timeout: 20000 }).catch((e) => log('post-login marker not found (continuing):', e?.message));
    // If page was swapped/closed by SPA, re-acquire latest page reference
    try {
      if (page.isClosed && page.isClosed()) {
        const pages = await browser.pages();
        page = pages[pages.length - 1] || page;
      }
    } catch (_) {}
    log('after login url:', page.url());

    const currentUrlObj = new URL(page.url());
    const origin = currentUrlObj.origin;
    const sku = (searchQuery || '').trim();
    const skuLower = sku.toLowerCase();
    const scParam = currentUrlObj.searchParams.get('sc');
    const redirectUrl = `${origin}/${skuLower}?_q=${encodeURIComponent(sku)}&map=ft${scParam ? `&sc=${encodeURIComponent(scParam)}` : ''}`;
    log('redirect to PDP/search', redirectUrl);
    // Navigate within same tab to avoid session/context loss
    let redirected = false;
    for (let attempt = 0; attempt < 2 && !redirected; attempt++) {
      try {
        await page.evaluate((u) => { window.location.href = u; }, redirectUrl);
      } catch (e) {
        log('location.href redirect err:', e?.message);
        try { await page.goto(redirectUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (e2) { log('goto fallback err:', e2?.message); }
      }
      await Promise.race([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch((e) => log('waitForNavigation after redirect err:', e?.message)),
        page.waitForFunction((needle) => location.href.includes('_q=') || location.href.toLowerCase().includes(needle), { timeout: 20000 }, skuLower).catch((e) => log('waitForFunction after redirect err:', e?.message)),
        sleep(1200),
      ]);
      redirected = page.url().includes('_q=') || page.url().toLowerCase().includes(skuLower);
      if (!redirected) await sleep(1000);
    }
    log('after redirect url:', page.url());
    // Canonical selector for Samsung "Comprar agora"
    const comprarSel = 'div.samsungbr-store-components-0-x-buyButtonContainer > button.samsungbr-store-components-0-x-buyButton';
    const comprarIdSel = '#button-buy-product';

    // If button not present yet, we may be on the search results page. Click the specific product card (article) that matches the SKU.
    try {
      let listDetected = false;
      for (let i = 0; i < 10 && !listDetected; i++) { // ~3s
        listDetected = await page.evaluate(() => !!document.querySelector('article.vtex-product-summary-2-x-element'));
        if (listDetected) break;
        log(`List detect attempt ${i+1}/10: not yet`);
        await sleep(300);
      }
      if (listDetected) {
        log('Detected product list page; clicking product article matching SKU');
        // Find the article that contains the SKU text
        const articleHandle = await page.evaluateHandle((needle) => {
          const arts = Array.from(document.querySelectorAll('article.vtex-product-summary-2-x-element'));
          return arts.find(a => (a.innerText || '').toLowerCase().includes(needle.toLowerCase())) || arts[0] || null;
        }, sku);
        const asElement = articleHandle && articleHandle.asElement ? articleHandle.asElement() : null;
        if (asElement) {
          try { await asElement.evaluate(el => el.scrollIntoView({ behavior: 'auto', block: 'center' })); } catch {}
          // Try clicking the article itself; fallback to its closest anchor
          let clicked = false;
          try { await asElement.click({ delay: 10 }); clicked = true; } catch {}
          if (!clicked) {
            try {
              clicked = await page.evaluate((el) => {
                const a = el.closest('a');
                if (a) { a.click(); return true; }
                const btn = el.querySelector('button');
                if (btn) { (btn).click(); return true; }
                return false;
              }, asElement);
            } catch {}
          }
          if (!clicked) {
            try { await page.evaluate(el => el.click(), asElement); clicked = true; } catch {}
          }
          log('Product article click issued:', clicked);
          await Promise.race([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
            sleep(1500),
          ]);
          log('after product card click url:', page.url());
    try {
      const m = page.url().match(/[?&]skuId=(\d+)/);
      if (m) { lastSkuId = m[1]; }
    } catch {}
          // Try to fill CEP as soon as PDP opens (no need to wait for buy button)
          try { await tryFillCep(page, postalCode, log); await selectNoSamsungCare(page, log); } catch {}
          // PDP readiness and gentle scroll to trigger lazy rendering
          log('PDP: wait product shell');
          await Promise.race([
            page.waitForSelector('[class*="productNameContainer" i], [data-product-id], #button-buy-product', { timeout: 20000 }).catch(() => {}),
            page.waitForFunction(() => /Galaxy S25|SM-S938B/i.test(document.body.innerText || ''), { timeout: 20000 }).catch(() => {}),
            sleep(1200),
          ]);
          try { await page.evaluate(() => { window.scrollTo(0, 0); window.dispatchEvent(new Event('resize')); }); } catch {}
          for (let i = 0; i < 3; i++) {
            log(`PDP: scroll step ${i+1}`);
            try { await page.evaluate((y) => window.scrollBy(0, y), 400); } catch {}
            await sleep(300);
          }
        } else {
          log('Product article handle not found');
        }
      } else {
        log('List page not detected after retries; proceeding');
      }
    } catch (e) { log('product list detection/click error:', e?.message); }

    // Try to fill CEP early even if we landed directly on PDP
    let cepEarlyDone = false;
    try { cepEarlyDone = await tryFillCep(page, postalCode, log); if (cepEarlyDone) { try { await selectNoSamsungCare(page, log); } catch {} } } catch {}

    // Quick path: buy button by id is usually present e imediatamente clicável
    try {
      const quickBtn = await page.waitForSelector(comprarIdSel, { visible: true, timeout: 20000 }).catch(() => null);
      if (quickBtn) {
        log('PDP: quick buy button found by id, clicking');
        try { await quickBtn.evaluate(el => el.scrollIntoView({ behavior: 'auto', block: 'center' })); } catch {}
        // Extra delay for low-resource environments before critical click
        try { log('LowResource: pre-sleep 5s before PDP buy click'); } catch {}
        await sleep(5000);
        try { await page.evaluate(el => el && el.click(), quickBtn); } catch { try { await quickBtn.click(); } catch {} }
        // Do not wait long; proceed to checkout detection immediately
        await sleep(300);
        // Skip clicking "Compartilhar" — we will use orderFormId fallback instead
        log('Checkout: skipping share-button flow (quick id path)');
      }
    } catch {}

    // Click Comprar Agora (product level) using canonical selector and readiness checks
    // Snappy polling: up to ~2s total
    let comprarBtn = null;
    let comprarFoundBy = null;
    for (let i = 0; i < 4 && !comprarBtn; i++) { // up to ~2s
      log(`PDP: waiting buy button attempt ${i+1}/4`);
      try { comprarBtn = await page.$(comprarIdSel); if (comprarBtn) comprarFoundBy = 'comprarIdSel'; } catch {}
      if (!comprarBtn) { try { comprarBtn = await page.$(comprarSel); if (comprarBtn) comprarFoundBy = 'comprarSel'; } catch {} }
      if (comprarBtn) break;
      // Nudge: small scroll and resize to trigger lazy rendering
      try { await page.evaluate(() => { window.dispatchEvent(new Event('resize')); window.scrollBy(0, 250); }); } catch {}
      // Try to close cookie banner or modal overlays quietly
      try { await page.evaluate(() => {
        const cookieBtn = document.querySelector("button[id*='cookie' i], button[aria-label*='aceitar' i], button[aria-label*='accept' i]");
        if (cookieBtn) (cookieBtn).click();
        const modalClose = document.querySelector('.vtex-modal__close-icon, button[aria-label*="fechar" i]');
        if (modalClose) (modalClose).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }); } catch {}
      await sleep(500);
    }
    if (comprarBtn) {
      log('Comprar button visible, ensuring enabled', { by: comprarFoundBy });
      try { await page.waitForFunction((el) => el && !el.disabled, { timeout: 20000 }, comprarBtn); } catch {}
      // Diagnostics: visibility and hit-test
      try {
        const diag = await page.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          const cx = Math.floor(rect.left + rect.width / 2);
          const cy = Math.floor(rect.top + rect.height / 2);
          const topEl = document.elementFromPoint(cx, cy);
          return {
            rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
            display: cs.display,
            visibility: cs.visibility,
            opacity: cs.opacity,
            pointerEvents: cs.pointerEvents,
            atCenterTag: topEl ? topEl.tagName : undefined,
            atCenterClasses: topEl && topEl.className ? String(topEl.className) : '',
            text: (el && 'innerText' in el && (el).innerText) ? (el).innerText.trim().slice(0, 60) : '',
          };
        }, comprarBtn);
        log('Comprar diagnostics:', JSON.stringify(diag));
      } catch (e) { log('diagnostics error:', e?.message); }
      try { await comprarBtn.evaluate((el) => el.scrollIntoView({ behavior: 'auto', block: 'center' })); } catch {}
      // Robust click with retries and different strategies
      let clicked = false;
      for (let i = 0; i < 3 && !clicked; i++) {
        try {
          await page.evaluate((el) => { if (el) el.click(); }, comprarBtn);
          clicked = true;
        } catch { /* ignore */ }
        if (!clicked) {
          try { await comprarBtn.click({ delay: 10 }); clicked = true; } catch { /* ignore */ }
        }
        if (!clicked) {
          try {
            await page.evaluate((el) => {
              if (!el) return;
              const ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
              el.dispatchEvent(ev);
            }, comprarBtn);
            clicked = true;
          } catch { /* ignore */ }
        }
        if (!clicked) await sleep(300);
      }
      log('clicked Comprar?', clicked);
      // Avoid long network idle; proceed to checkout detection quickly
      await sleep(300);
      // Post-click heuristic: cart/mini-cart signals
      try {
        const added = await page.evaluate(() => {
          const toast = document.querySelector('[class*="toast" i], [role="alert"]');
          const minicart = document.querySelector('[class*="minicart" i]');
          return !!toast || !!minicart;
        });
        log('post-click signals ->', added);
      } catch {}
      log('clicked Comprar, url:', page.url());
      // Ensure the item is actually in the orderForm before proceeding (headless stability)
      try {
        let ensured = false; let ofidForEnsure = null; let itemsCount = 0; let reClicked = false;
        for (let attempt = 1; attempt <= 6 && !ensured; attempt++) {
          try {
            const res = await page.evaluate(async () => {
              const cookieMatch = (document.cookie || '').match(/(?:^|; )__ofid=([^;]+)/);
              const fromCookie = cookieMatch && cookieMatch[1] ? decodeURIComponent(cookieMatch[1]) : null;
              const of = (window && (window.vtexjs?.checkout?.orderFormId || window.vtexjs?.checkout?.orderForm?.orderFormId)) || fromCookie || null;
              if (!of) return { ofid: null, items: -1 };
              try {
                const body = { expectedOrderFormSections: [
                  'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
                ] };
                const r = await fetch(`/api/checkout/pub/orderForm/${of}?refreshOutdatedData=true`, {
                  method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, credentials: 'same-origin', body: JSON.stringify(body)
                });
                const j = await r.json().catch(() => ({}));
                const count = Array.isArray(j?.items) ? j.items.length : 0;
                return { ofid: of, items: count };
              } catch (_) { return { ofid: of, items: 0 }; }
            });
            ofidForEnsure = res?.ofid || ofidForEnsure;
            itemsCount = typeof res?.items === 'number' ? res.items : itemsCount;
            log('PDP: orderForm items probe', { attempt, ofid: ofidForEnsure, items: itemsCount });
            ensured = !!ofidForEnsure && itemsCount > 0;
          } catch (_) {}
          if (!ensured && attempt === 3 && !reClicked) {
            // Re-click buy once if still empty
            try {
              const reBtn = await firstVisible(page, [
                () => page.$('#button-buy-product'),
                () => page.$('button.samsungbr-store-components-0-x-buyButton')
              ]);
              if (reBtn) {
                try { log('LowResource: pre-sleep 5s before PDP re-click buy'); } catch {}
                await sleep(5000);
                try { await reBtn.click(); reClicked = true; log('PDP: re-click buy due to empty orderForm'); } catch {}
              }
            } catch {}
          }
          if (!ensured) await sleep(600);
        }
        log('PDP: orderForm items before checkout', { ofid: ofidForEnsure, items: itemsCount, ensured });
      } catch {}
      // Early bailout to cart if checkout URL doesn't show up quickly (~12s)
      try {
        await Promise.race([
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 20000 }).catch(() => {}),
          sleep(1200),
        ]);
        if (!/checkout\/#\/cart/i.test(page.url())) {
          log('Checkout: early fallback forcing /checkout/#/cart (12s no url change)');
          // Extra delay for low-resource environments before forcing navigation
          try { log('LowResource: pre-sleep 5s before checkout fallback navigation'); } catch {}
          await sleep(5000);
          try { await page.evaluate(() => { location.href = '/checkout/#/cart'; }); } catch {}
          await Promise.race([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
            page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 20000 }).catch(() => {}),
            sleep(1200),
          ]);
        }
      } catch {}
      // Skip clicking "Compartilhar" — we will use orderFormId fallback instead
      log('Checkout: skipping share-button flow (main path)');
    } else {
      // If Comprar button was not found at this stage, the earlier list/tile fallback already handles navigation.
      log('PDP Comprar not found at this stage');
    }

    // CEP form fallback only if not already filled early
    if (!cepEarlyDone) {
      await tryFillCep(page, postalCode, log);
      try { await selectNoSamsungCare(page, log); } catch {}
    }

    // Ensure item in cart via additional PDP buy if present
    const pdpBuy = await firstVisible(page, [
      () => page.$('#button-buy-product'),
      () => page.$('button.samsungbr-app-pdp-2-x-addButton'),
      // Fallback: scan buttons and match innerText 'Comprar'
      () => page.evaluateHandle(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        return btns.find(b => (b.innerText || '').toLowerCase().includes('comprar')) || null;
      }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null),
    ]);
    if (pdpBuy) {
      await pdpBuy.click().catch(() => {});
      // Shorten stabilization to avoid 60s stalls
      await Promise.race([
        page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 20000 }).catch(() => {}),
        page.waitForNetworkIdle({ timeout: 20000 }).catch(() => {}),
        sleep(800),
      ]);
    }
    // Heuristic: wait for mini cart or cart count change when available
    try {
      await page.waitForFunction(() => {
        const mini = document.querySelector('[class*="minicart"], [data-minicart]');
        if (!mini) return true; // don't block if not available
        const text = mini.textContent || '';
        return /\d+/.test(text);
      }, { timeout: 20000 });
    } catch (e) { log('minicart heuristic timeout:', e?.message); }

    // Navigate to cart via UI elements only (no hard navigations)
    let cartTrigger = null; let cartFoundBy = null;
    const cartSelectors = [
      { by: "a[href*='#/cart']", get: () => page.$("a[href*='#/cart']") },
      { by: "a[href*='checkout/#/cart']", get: () => page.$("a[href*='checkout/#/cart']") },
      { by: "button[aria-label*='carrinho'], [class*='minicart'] button, [data-cart]", get: () => page.$("button[aria-label*='carrinho'], [class*='minicart'] button, [data-cart]") },
      { by: "scan anchors with '#/cart'", get: () => page.evaluateHandle(() => {
          const as = Array.from(document.querySelectorAll('a[href]'));
          return as.find(a => (a.getAttribute('href') || '').includes('#/cart')) || null;
        }).then(h => (h && h.asElement ? h.asElement() : null)).catch(() => null) },
    ];
    for (const c of cartSelectors) {
      const el = await c.get().catch(() => null);
      if (!el) continue;
      // Filter out logout or unrelated anchors
      try {
        const info = await page.evaluate(node => ({
          href: node.getAttribute && node.getAttribute('href'),
          cls: node.className || '',
          text: (node.innerText || '').toLowerCase()
        }), el).catch(() => ({}));
        const href = info?.href || '';
        const cls = info?.cls || '';
        const txt = info?.text || '';
        const looksCart = href.includes('#/cart');
        const isLogout = /logout/i.test(href) || /logout|sair/.test(txt) || /link-logout/.test(cls);
        if (!looksCart || isLogout) continue;
      } catch {}
      cartTrigger = el; cartFoundBy = c.by; break;
    }
    if (cartTrigger) {
      try {
        const descr = await page.evaluate(el => ({ tag: el.tagName, id: el.id, cls: el.className, href: el.getAttribute && el.getAttribute('href') }), cartTrigger).catch(() => ({}));
        log('click cart trigger', { by: cartFoundBy, el: descr });
      } catch {}
      try { await cartTrigger.click(); } catch { try { await page.evaluate(el => el && el.click && el.click(), cartTrigger); } catch {} }
      // Fast readiness: wait up to ~5s for URL/cart markers instead of 60s network idle
      try {
        await Promise.race([
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 20000 }),
          page.waitForSelector('.cart-links .endless-aisle-button, #cart-choose-more-products, .cart-links', { timeout: 20000 }).catch(() => {}),
          sleep(1200),
        ]);
      } catch (e) { log('short wait after cart click err:', e?.message); }
      // Recover if Chrome shows internal error page
      if (/^chrome-error:\/\//i.test(page.url())) {
        log('after cart click: chrome error page detected, recovering to /checkout/#/cart');
        try { await page.evaluate(() => { location.href = '/checkout/#/cart'; }); } catch {}
        await Promise.race([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 20000 }).catch(() => {}),
          sleep(1200),
        ]);
      }
      // Recover if platform redirects to changeToAnonymousUser
      if (/\/checkout\/changeToAnonymousUser\/?/i.test(page.url())) {
        log('after cart click: redirected to changeToAnonymousUser, recovering to /checkout/#/cart');
        try { await page.evaluate(() => { location.href = '/checkout/#/cart'; }); } catch {}
        await Promise.race([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 15000 }).catch(() => {}),
          sleep(1200),
        ]);
      }
      log('after cart click url:', page.url());
    } else {
      log('cart trigger not found');
      await logDomSnapshot(page, log, 'cart-trigger-miss');
      // Fallback: force navigate to checkout and wait for stabilization
      try {
        log('Checkout fallback: forcing navigation to /checkout/#/cart');
        await page.evaluate(() => { try { location.href = '/checkout/#/cart'; } catch(_) {} });
      } catch(_) {}
      try {
        await Promise.race([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {}),
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 12000 }).catch(() => {}),
          sleep(1500),
        ]);
      } catch(_) {}
      log('after forced checkout navigation url:', page.url());
      if (/\/checkout\/changeToAnonymousUser\/?/i.test(page.url())) {
        log('after forced nav: changeToAnonymousUser detected, forcing /checkout/#/cart');
        try { await page.evaluate(() => { location.href = '/checkout/#/cart'; }); } catch {}
        await Promise.race([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
          page.waitForFunction(() => /checkout\/#\/cart/i.test(location.href), { timeout: 15000 }).catch(() => {}),
          sleep(1200),
        ]);
        log('after changeToAnonymousUser recovery url:', page.url());
      }
      // Additional readiness: short loops to ensure cart is interactive
      for (let i = 0; i < 3; i++) {
        await (page.waitForSelector('body', { timeout: 5000 }).catch(() => {}));
        await sleep(800);
        const txt = await page.evaluate(() => (document.body.innerText || '').slice(0, 200)).catch(() => '');
        log('checkout readiness probe', { i: i+1, url: page.url(), txtSnippet: txt });
      }
      // As a last resort, reload once on checkout
      if (!/checkout\/#\/cart/i.test(page.url())) {
        try {
          log('Checkout fallback: reload page');
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
          await page.waitForNetworkIdle({ timeout: 30000 }).catch(() => {});
        } catch(_) {}
        log('after reload url:', page.url());
      }
    }

    const ctx = await getCheckoutContext(page);
    try { const ctxUrl = ctx.url ? ctx.url() : '[page]'; log('Checkout: scan ctx', { url: ctxUrl, isFrame: !!ctx.url }); } catch {}

    // Ensure cart UI is rendered, and wait for spinners to disappear
    try {
      if (ctx.waitForSelector) {
        await ctx.waitForSelector('body', { timeout: 15000 });
      } else {
        await page.waitForSelector('body', { timeout: 15000 });
      }
    } catch (e) { log('wait body in cart err:', e?.message); }
    await sleep(1200);
    const waitNoSpinner = async () => {
      try {
        await (ctx.waitForFunction ? ctx.waitForFunction(() => {
          const sel = ['.loading', '.spinner', '.vtex__spinner', '[aria-busy="true"]'];
          return !sel.some(s => Array.from(document.querySelectorAll(s)).some(e => {
            const st = window.getComputedStyle(e); return st.display !== 'none' && st.visibility !== 'hidden';
          }));
        }, { timeout: 3000 }) : page.waitForFunction(() => {
          const sel = ['.loading', '.spinner', '.vtex__spinner', '[aria-busy="true"]'];
          return !sel.some(s => Array.from(document.querySelectorAll(s)).some(e => {
            const st = window.getComputedStyle(e); return st.display !== 'none' && st.visibility !== 'hidden';
          }));
        }, { timeout: 3000 }));
      } catch {}
    };
    await waitNoSpinner();

    // Debug screenshots disabled (no image files will be generated)

    // Ensure there is at least one item in cart (basic heuristics)
    try {
      const itemExists = await (ctx.$ ? ctx.$('[class*="cart"] [class*="item"], [data-cart-item]') : null);
      if (!itemExists) {
        console.log('[debug] no cart item detected by heuristic');
      }
    } catch (_) {}

    // Share flow disabled in favor of orderFormId fast path
    log('Checkout: skipping share-button flow (global disable)');

    // New fast path: derive orderFormId and finalize without UI clicks
    try {
      const ofid = await (ctx.evaluate ? ctx.evaluate(() => {
        const cookieMatch = (document.cookie || '').match(/(?:^|; )__ofid=([^;]+)/);
        const fromCookie = cookieMatch && cookieMatch[1] ? decodeURIComponent(cookieMatch[1]) : null;
        return (
          (window && (window.vtexjs?.checkout?.orderFormId || window.vtexjs?.checkout?.orderForm?.orderFormId))
          || fromCookie
        ) || null;
      }) : page.evaluate(() => {
        const cookieMatch = (document.cookie || '').match(/(?:^|; )__ofid=([^;]+)/);
        const fromCookie = cookieMatch && cookieMatch[1] ? decodeURIComponent(cookieMatch[1]) : null;
        return (
          (window && (window.vtexjs?.checkout?.orderFormId || window.vtexjs?.checkout?.orderForm?.orderFormId))
          || fromCookie
        ) || null;
      }));
      if (ofid) {
        const builtLink = `https://storeplus.samsung.com.br/checkout/?orderFormId=${ofid}${scParam ? `&sc=${encodeURIComponent(scParam)}` : ''}#/cart`;
        log('Checkout: using orderFormId fallback', { orderFormId: ofid, builtLink });
        // 1) Refresh orderForm with expected sections
        try { log('LowResource: pre-sleep 5s before orderForm refresh'); } catch {}
        await sleep(5000);
        try {
          const refreshRes = await (ctx.evaluate ? ctx.evaluate(async (id) => {
            const body = { expectedOrderFormSections: [
              'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
            ] };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}?refreshOutdatedData=true`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                credentials: 'same-origin',
                body: JSON.stringify(body),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid) : page.evaluate(async (id) => {
            const body = { expectedOrderFormSections: [
              'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
            ] };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}?refreshOutdatedData=true`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                credentials: 'same-origin',
                body: JSON.stringify(body),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid));
          try { log('Checkout: orderForm refresh result', refreshRes); } catch {}
        } catch (e) { log('Checkout: orderForm refresh error', e?.message || String(e)); }
        // 2) Set seller customData via same-origin fetch (cookies automatically attached)
        try { log('LowResource: pre-sleep 5s before customData PUT'); } catch {}
        await sleep(5000);
        try {
          const cpfValue = '41954254687';
          const putRes = await (ctx.evaluate ? ctx.evaluate(async (id, cpf) => {
            const payload = {
              codigoVendedor: cpf,
              emailVendedor: 'marcela@samsungbh.com.br',
              storeInformation: 'a76887d6-34b0-11eb-838e-027161fa9961',
              storeName: 'Assistencia Tecnica Belo Horizonte',
            };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}/customData/endlessaisle`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(payload),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid, cpfValue) : page.evaluate(async (id, cpf) => {
            const payload = {
              codigoVendedor: cpf,
              emailVendedor: 'marcela@samsungbh.com.br',
              storeInformation: 'a76887d6-34b0-11eb-838e-027161fa9961',
              storeName: 'Assistencia Tecnica Belo Horizonte',
            };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}/customData/endlessaisle`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(payload),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid, cpfValue));
          try { log('Checkout: customData PUT result', putRes); } catch {}
        } catch (e) {
          log('Checkout: customData PUT error', e?.message || String(e));
        }
        // 3) Attach marketingData with tag 'endlessaisle'
        try { log('LowResource: pre-sleep 5s before marketingData attach'); } catch {}
        await sleep(5000);
        try {
          const marketingRes = await (ctx.evaluate ? ctx.evaluate(async (id) => {
            const body = {
              utmSource: null, utmMedium: null, utmCampaign: null, utmipage: null, utmiPart: null, utmiCampaign: null, coupon: null,
              marketingTags: ['endlessaisle'],
              expectedOrderFormSections: [
                'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
              ]
            };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}/attachments/marketingData`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                credentials: 'same-origin',
                body: JSON.stringify(body),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid) : page.evaluate(async (id) => {
            const body = {
              utmSource: null, utmMedium: null, utmCampaign: null, utmipage: null, utmiPart: null, utmiCampaign: null, coupon: null,
              marketingTags: ['endlessaisle'],
              expectedOrderFormSections: [
                'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
              ]
            };
            try {
              const res = await fetch(`/api/checkout/pub/orderForm/${id}/attachments/marketingData`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                credentials: 'same-origin',
                body: JSON.stringify(body),
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid));
          try { log('Checkout: marketingData attach result', marketingRes); } catch {}
        } catch (e) { log('Checkout: marketingData attach error', e?.message || String(e)); }
        // 4) Delete self_repair custom data
        try { log('LowResource: pre-sleep 5s before delete self_repair'); } catch {}
        await sleep(5000);
        try {
          const delRes = await (ctx.evaluate ? ctx.evaluate(async (id) => {
            try {
              const res = await fetch(`/v1/pub/deleteCheckoutCustomData/${id}/self_repair/self_repair_products`, {
                method: 'POST',
                credentials: 'same-origin',
                body: ''
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid) : page.evaluate(async (id) => {
            try {
              const res = await fetch(`/v1/pub/deleteCheckoutCustomData/${id}/self_repair/self_repair_products`, {
                method: 'POST',
                credentials: 'same-origin',
                body: ''
              });
              return { ok: res.ok, status: res.status };
            } catch (e) { return { ok: false, err: String(e) }; }
          }, ofid));
          try { log('Checkout: delete self_repair result', delRes); } catch {}
        } catch (e) { log('Checkout: delete self_repair error', e?.message || String(e)); }
        finalLink = builtLink;
        // Verification 1: plain HTTP fetch (no JS execution) to inspect server-rendered HTML
        try {
          const res = await fetch(finalLink, {
            redirect: 'follow',
            headers: {
              'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
              'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7'
            }
          }).catch(() => null);
          if (res) {
            const text = await res.text().catch(() => '');
            const prefix = (text || '').slice(0, 2000);
            const empty = /carrinho está vazio|carrinho vazio/i.test(text || '');
            log('VERIFY(fetch): status', res.status, { empty, len: (text || '').length, prefix: prefix });
          } else {
            log('VERIFY(fetch): no response');
          }
        } catch (e) {
          log('VERIFY(fetch) error:', e?.message || String(e));
        }
        // Verification 2: open page in headless browser to allow client-side rendering and inspect
        try {
          const verifyPage = await browser.newPage();
          await verifyPage.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
          await verifyPage.goto(finalLink, { waitUntil: 'domcontentloaded', timeout: 30000 });
          // short settle to allow client JS to render text markers
          try { await verifyPage.waitForSelector('body', { timeout: 5000 }); } catch {}
          await sleep(1200);
          // Force a refresh of the orderForm on storeplus domain to ensure items are materialized
          let refreshRes = null;
          try {
            refreshRes = await verifyPage.evaluate(async (id) => {
              try {
                const body = { expectedOrderFormSections: [
                  'items','totalizers','clientProfileData','shippingData','paymentData','sellers','messages','marketingData','clientPreferencesData','storePreferencesData','giftRegistryData','ratesAndBenefitsData','openTextField','commercialConditionData','customData'
                ] };
                const r = await fetch(`/api/checkout/pub/orderForm/${id}?refreshOutdatedData=true`, {
                  method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, credentials: 'same-origin', body: JSON.stringify(body)
                });
                const j = await r.json().catch(() => ({}));
                const items = Array.isArray(j?.items) ? j.items.length : -1;
                return { ok: r.ok, status: r.status, items };
              } catch (e) { return { ok: false, err: String(e) } }
            }, ofid).catch(() => null);
            if (refreshRes) log('VERIFY(browser): storeplus refresh', refreshRes);
          } catch (e) { log('VERIFY(browser): storeplus refresh error', e?.message || String(e)); }
          // Fallback: if items still 0 and we know a skuId, try to add it directly on storeplus
          if (refreshRes && refreshRes.items === 0 && lastSkuId) {
            try {
              const addRes = await verifyPage.evaluate(async ({ id, sku, sc }) => {
                try {
                  const payload1 = { items: [{ id: String(sku), quantity: 1, seller: '1' }], expectedOrderFormSections: ['items','totalizers'] };
                  let r = await fetch(`/api/checkout/pub/orderForm/${id}/items`, {
                    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, credentials: 'same-origin', body: JSON.stringify(payload1)
                  });
                  if (!r.ok) {
                    const payload2 = { orderItems: [{ id: String(sku), quantity: 1, seller: '1' }], expectedOrderFormSections: ['items','totalizers'] };
                    r = await fetch(`/api/checkout/pub/orderForm/${id}/items`, {
                      method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, credentials: 'same-origin', body: JSON.stringify(payload2)
                    });
                  }
                  const j = await r.json().catch(() => ({}));
                  const count = Array.isArray(j?.items) ? j.items.length : -1;
                  return { ok: r.ok, status: r.status, items: count };
                } catch (e) { return { ok: false, err: String(e) } }
              }, { id: ofid, sku: lastSkuId, sc: scParam || null });
              log('VERIFY(browser): storeplus addItem', addRes);
            } catch (e) {
              log('VERIFY(browser): storeplus addItem error', e?.message || String(e));
            }
            // Refresh again after add and allow render
            try {
              refreshRes = await verifyPage.evaluate(async (id) => {
                try {
                  const body = { expectedOrderFormSections: ['items','totalizers'] };
                  const r = await fetch(`/api/checkout/pub/orderForm/${id}?refreshOutdatedData=true`, {
                    method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, credentials: 'same-origin', body: JSON.stringify(body)
                  });
                  const j = await r.json().catch(() => ({}));
                  const items = Array.isArray(j?.items) ? j.items.length : -1;
                  return { ok: r.ok, status: r.status, items };
                } catch (e) { return { ok: false, err: String(e) } }
              }, ofid).catch(() => null);
              if (refreshRes) log('VERIFY(browser): storeplus refresh (post-add)', refreshRes);
            } catch {}
            try { await sleep(1200); } catch {}
          }
          // Wait briefly for cart items to render
          try {
            await verifyPage.waitForFunction(() => {
              const hasRow = document.querySelector('[data-cart-item], [class*="cart"] [class*="item"], .cart-items');
              const txt = (document.body && document.body.innerText) ? document.body.innerText : '';
              const maybeTotals = /Subtotal|Total|Resumo do pedido/i.test(txt);
              return !!hasRow || maybeTotals;
            }, { timeout: 3000 });
          } catch {}
          const verifyTxt = await verifyPage.evaluate(() => (document.body && document.body.innerText) ? document.body.innerText : '').catch(() => '');
          const verifyHtml = await verifyPage.evaluate(() => (document.documentElement ? document.documentElement.outerHTML : '')).catch(() => '');
          const empty2 = /carrinho está vazio|carrinho vazio/i.test(verifyTxt || '') || /carrinho está vazio|carrinho vazio/i.test(verifyHtml || '');
          const itemHint = /(Subtotal|Total|Quantidade|Remover|Produto)/i.test(verifyTxt || '');
          log('VERIFY(browser): markers', { empty: empty2, itemHint, url: verifyPage.url() });
          try { await verifyPage.close(); } catch {}
        } catch (e) {
          log('VERIFY(browser) error:', e?.message || String(e));
        }
        return { finalLink };
      }
    } catch {}

    // Legacy UI flow disabled: we rely only on orderFormId to build the link and set seller data
    log('Checkout: legacy UI flow disabled; orderFormId required');
    await logDomSnapshot(page, log, 'no-orderFormId');
    throw new Error('orderFormId not found to build checkout link');
  } finally {
    await browser.close();
  }
}
