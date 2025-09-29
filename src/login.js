import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE_URL = process.env.ENDLESS_BASE_URL || 'https://endless.samsung.com.br/login-user';
const EMAIL = process.env.ENDLESS_EMAIL;
const PASSWORD = process.env.ENDLESS_PASSWORD;
const SEARCH_QUERY = process.env.SEARCH_QUERY || 'SM-S938BZKKZTO';
const POSTAL_CODE = process.env.POSTAL_CODE || '31140450';
const HEADLESS = (process.env.HEADLESS || 'true').toLowerCase() !== 'false';

if (!EMAIL || !PASSWORD) {
  console.error('ERROR: Please set ENDLESS_EMAIL and ENDLESS_PASSWORD in .env');
  process.exit(1);
}

/**
 * Try a series of locators until one is visible, then return it.
 */
async function firstVisible(page, locatorGetters = []) {
  for (const get of locatorGetters) {
    const loc = get();
    try {
      if (await loc.first().isVisible({ timeout: 1500 })) {
        return loc.first();
      }
    } catch (_) {
      // ignore and continue trying next locator
    }
  }
  return null;
}

async function ensureAuthDir() {
  const dir = path.resolve('.auth');
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (_) {}
  return path.join(dir, 'state.json');
}

// Try to find the checkout/cart frame if the cart is rendered inside an iframe
async function getCheckoutContext(page) {
  // Prefer a frame with URL matching checkout/cart from samsung domains
  const candidates = page.frames();
  for (const f of candidates) {
    try {
      const url = f.url();
      if (/checkout\/.*/i.test(url) || /#\/cart/i.test(url) || /storeplus\.samsung\.com\.br/i.test(url)) {
        return f;
      }
    } catch (_) {}
  }
  // Wait briefly for a new frame to appear
  try {
    const evt = await page.waitForEvent('frameattached', { timeout: 3000 }).catch(() => null);
    if (evt) {
      const f = evt.frame || evt;
      return f;
    }
  } catch (_) {}
  return page; // fallback to main page
}

(async () => {
  console.log(`[Login] Starting Playwright (headless=${HEADLESS})...`);
  const browser = await chromium.launch({ headless: HEADLESS });
  const context = await browser.newContext();
  let page = await context.newPage();

  try {
    console.log(`[Login] Navigating to: ${BASE_URL}`);
    await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Wait for the login form to be present
    await page.locator('form').first().waitFor({ state: 'visible', timeout: 15000 });

    // Potential selectors for email field
    const emailLoc = await firstVisible(page, [
      () => page.locator('input[name="email"]'),
      () => page.getByPlaceholder(/email/i),
      () => page.getByLabel(/e-?mail/i),
      () => page.locator('input[type="email"]'),
      () => page.locator('input[name*="email" i]'),
      () => page.locator('input#email'),
      () => page.locator('input[id*="email" i]'),
    ]);

    if (!emailLoc) throw new Error('Could not find email field');

    await emailLoc.fill(EMAIL, { timeout: 15000 });

    // Potential selectors for password field
    const passwordLoc = await firstVisible(page, [
      () => page.locator('input[name="password"]'),
      () => page.getByPlaceholder(/senha|password/i),
      () => page.getByLabel(/senha|password/i),
      () => page.locator('input[type="password"]'),
      () => page.locator('input[name*="pass" i]'),
      () => page.locator('input#password'),
      () => page.locator('input[id*="pass" i]'),
    ]);

    if (!passwordLoc) throw new Error('Could not find password field');

    await passwordLoc.fill(PASSWORD, { timeout: 15000 });

    // Potential selectors for submit button
    const submitLoc = await firstVisible(page, [
      () => page.getByRole('button', { name: /continuar/i }),
      () => page.locator('button[type="submit"]'),
      () => page.locator('input[type="submit"]'),
      () => page.locator('button:has-text("CONTINUAR")'),
    ]);

    if (!submitLoc) throw new Error('Could not find submit/login button');

    // Click and wait for either navigation or a new page
    const pagePromise = context.waitForEvent('page').catch(() => null);
    const navPromise = page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => null);
    await submitLoc.click({ timeout: 15000 });
    const maybeNewPage = await Promise.race([pagePromise, navPromise]);
    if (maybeNewPage && typeof maybeNewPage === 'object' && 'isClosed' in maybeNewPage) {
      // A new page (popup/tab) opened after login
      try {
        await maybeNewPage.waitForLoadState('domcontentloaded', { timeout: 30000 });
      } catch (_) {}
      if (!maybeNewPage.isClosed()) {
        page = maybeNewPage;
      }
    }

    if (page.isClosed()) throw new Error('Login page closed unexpectedly after submit');

    const loginFailed = await page.locator('text=/senha incorreta|credenciais|inválid/i').first().isVisible().catch(() => false);
    if (loginFailed) {
      throw new Error('Login appears to have failed based on page message');
    }

    // After login, redirect directly to product URL based on SEARCH_QUERY
    try {
      const origin = new URL(page.url()).origin;
      const sku = (SEARCH_QUERY || '').trim();
      if (!sku) throw new Error('SEARCH_QUERY is empty');
      const redirectUrl = `${origin}/${sku.toLowerCase()}?_q=${encodeURIComponent(sku)}&map=ft`;
      console.log(`[Login] Redirecting to product URL: ${redirectUrl}`);
      await page.goto(redirectUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
      console.log(`[Login] Reached product page for: ${sku}`);
      // Wait for and click the explicit product buy button first
      console.log('[Login] Waiting for explicit buy button #button-buy-product...');
      let comprarBtn = null;
      try {
        const idBtn = page.locator('#button-buy-product').first();
        await idBtn.waitFor({ state: 'visible', timeout: 8000 });
        comprarBtn = idBtn;
      } catch (_) {
        console.warn('[Login] #button-buy-product not visible within timeout. Falling back to text-based selectors...');
      }

      if (!comprarBtn) {
        console.log('[Login] Trying text-based "Comprar Agora" selectors...');
        comprarBtn = await firstVisible(page, [
          () => page.getByRole('button', { name: /comprar agora/i }).first(),
          () => page.locator('button:has-text("Comprar Agora")').first(),
          () => page.locator('[aria-label="Comprar Agora"]').first(),
          () => page.locator('a:has-text("Comprar Agora")').first(),
          () => page.locator('button.buy-button, a.buy-button').first(),
        ]);
        if (!comprarBtn) {
          console.warn('[Login] "Comprar Agora" button not found within initial selectors. Waiting a bit and retrying...');
          await page.waitForTimeout(1500);
          comprarBtn = await firstVisible(page, [
            () => page.locator('#button-buy-product').first(),
            () => page.getByRole('button', { name: /comprar agora/i }).first(),
            () => page.locator('button:has-text("Comprar Agora")').first(),
            () => page.locator('[aria-label="Comprar Agora"]').first(),
            () => page.locator('a:has-text("Comprar Agora")').first(),
            () => page.locator('button.buy-button, a.buy-button').first(),
          ]);
        }
      }

      if (comprarBtn) {
        try {
          await comprarBtn.click({ timeout: 20000 });
          // Wait for possible cart/navigation after click
          await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
          console.log('[Login] "Comprar Agora" clicked successfully.');

          // CEP form: wait for postal code input and calculate shipping
          try {
            console.log('[Flow] Looking for CEP form to calculate shipping...');
            const cepInput = await firstVisible(page, [
              () => page.locator('#postal-code').first(),
              () => page.getByPlaceholder(/digite o cep/i).first(),
              () => page.locator('input[name="postal-code"]').first(),
            ]);
            if (cepInput) {
              await cepInput.click({ timeout: 8000 }).catch(() => {});
              await cepInput.fill(POSTAL_CODE, { timeout: 15000 });
              const calcBtn = await firstVisible(page, [
                () => page.locator('#buttonPostalCodePdp').first(),
                () => page.getByRole('button', { name: /calcular/i }).first(),
              ]);
              if (calcBtn) {
                await calcBtn.click({ timeout: 15000 });
                await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
                console.log(`[Flow] CEP calculated with ${POSTAL_CODE}.`);
              } else {
                console.warn('[Flow] CEP calculate button not found.');
              }
            } else {
              console.warn('[Flow] CEP input not found.');
            }
          } catch (e) {
            console.warn('[Flow] CEP form interaction warning:', e.message || e);
          }

          // Ensure item is added to cart on PDP (some flows require a second buy button)
          console.log('[Flow] Ensuring item is added to cart on PDP...');
          try {
            const pdpBuy = await firstVisible(page, [
              () => page.locator('#button-buy-product').first(),
              () => page.locator('button.samsungbr-app-pdp-2-x-addButton').first(),
              () => page.getByRole('button', { name: /comprar( agora)?/i }).first(),
            ]);
            if (pdpBuy) {
              await pdpBuy.click({ timeout: 20000 });
              await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
              console.log('[Flow] PDP buy button clicked.');
            } else {
              console.warn('[Flow] PDP buy button not found, proceeding to cart anyway...');
            }
          } catch (e) {
            console.warn('[Flow] PDP buy flow warning:', e.message || e);
          }

          // Wait for cart links container and click "Compartilhar link da venda"
          console.log('[Flow] Waiting for cart-links and clicking "Compartilhar link da venda"...');
          let ctx = page;
          try {
            // Try current page first
            let cartLinks = ctx.locator('.cart-links-bottom, .cart-links').first();
            try {
              await cartLinks.waitFor({ state: 'visible', timeout: 8000 });
            } catch (_) {
              // Navigate to checkout cart if not on it
              console.warn('[Flow] Cart controls not visible on main page. Navigating to checkout cart...');
              const origin = new URL(page.url()).origin;
              await page.goto(`${origin}/checkout/#/cart`, { waitUntil: 'domcontentloaded', timeout: 60000 });
              await page.waitForLoadState('networkidle', { timeout: 60000 }).catch(() => {});
            }
            // Determine if a frame hosts the cart
            ctx = await getCheckoutContext(page);
            cartLinks = ctx.locator('.cart-links-bottom, .cart-links').first();
            await cartLinks.waitFor({ state: 'visible', timeout: 20000 });
          } catch (cartErr) {
            console.warn('[Flow] Cart controls still not visible:', cartErr.message || cartErr);
          }
          // Click share button in detected context (frame or page)
          const shareBtn = await firstVisible(ctx, [
            () => ctx.getByRole('button', { name: /compartilhar link da venda/i }).first(),
            () => ctx.locator('button.endless-aisle-button:has-text("Compartilhar link da venda")').first(),
            () => ctx.locator('button.endless-aisle-button').first(),
          ]);
          if (!shareBtn) throw new Error('Share button not found in cart');
          await shareBtn.click({ timeout: 20000 });

          // SweetAlert: click "Prosseguir sem vendedor"
          console.log('[Flow] Waiting for popup and clicking "Prosseguir sem vendedor"...');
          try {
            const popup = ctx.locator('.swal2-popup.popupAisleStore').first();
            await popup.waitFor({ state: 'visible', timeout: 20000 });
            const proceedBtn = await firstVisible(ctx, [
              () => ctx.getByRole('button', { name: /prosseguir sem vendedor/i }).first(),
              () => ctx.locator('button.swal2-cancel.swal2-styled:has-text("Prosseguir sem vendedor")').first(),
            ]);
            if (!proceedBtn) throw new Error('"Prosseguir sem vendedor" button not found');
            await proceedBtn.click({ timeout: 15000 });
          } catch (e) {
            console.warn('[Flow] Could not click "Prosseguir sem vendedor":', e.message || e);
          }

          // Next popup: click "Gerar Link"
          console.log('[Flow] Waiting for "Gerar Link" popup and clicking...');
          try {
            const popup2 = ctx.locator('.swal2-popup.popupAisleStore').first();
            await popup2.waitFor({ state: 'visible', timeout: 20000 });
            const gerarBtn = await firstVisible(ctx, [
              () => ctx.getByRole('button', { name: /gerar link/i }).first(),
              () => ctx.locator('button.swal2-confirm.swal2-styled:has-text("Gerar Link")').first(),
            ]);
            if (!gerarBtn) throw new Error('"Gerar Link" button not found');
            await gerarBtn.click({ timeout: 15000 });
          } catch (e) {
            console.warn('[Flow] Could not click "Gerar Link":', e.message || e);
          }

          // Final popup: ready-for-share, extract input value
          console.log('[Flow] Waiting for "Pronto para compartilhar" popup and extracting link...');
          try {
            const readyPopup = ctx.locator('.swal2-popup.ready-for-share').first();
            await readyPopup.waitFor({ state: 'visible', timeout: 25000 });
            const linkInput = ctx.locator('.eapopup_group input.eapopup_inputLink').first();
            await linkInput.waitFor({ state: 'visible', timeout: 10000 });
            const value = await linkInput.inputValue();
            console.log(`[Flow] Extracted link: ${value}`);
            // Print a clear final line for programmatic capture
            console.log(`FINAL_LINK=${value}`);
          } catch (e) {
            console.warn('[Flow] Could not extract share link:', e.message || e);
          }
        } catch (clickErr) {
          console.warn('[Login] Could not click "Comprar Agora":', clickErr.message || clickErr);
        }
      } else {
        console.warn('[Login] "Comprar Agora" button not found.');
      }
    } catch (redirErr) {
      console.warn('[Login] Redirect warning:', redirErr.message || redirErr);
    }

    // Save storage state for future authenticated scraping
    const statePath = await ensureAuthDir();
    await context.storageState({ path: statePath });
    console.log(`[Login] Storage state saved to: ${statePath}`);

    // Log current URL and maybe a user indicator if available
    console.log(`[Login] Final URL: ${page.url()}`);

    console.log('[Login] Done.');
  } catch (err) {
    console.error('[Login] ERROR:', err.message || err);
    // Try to capture a screenshot for debugging
    try {
      const shotsDir = path.resolve('.log');
      await fs.mkdir(shotsDir, { recursive: true });
      const shotPath = path.join(shotsDir, `login-error-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      console.error(`[Login] Screenshot saved at: ${shotPath}`);
    } catch (_) {}
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
