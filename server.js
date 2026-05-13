const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const FLOW_URL = process.env.FLOW_URL || 'https://flow.google/';
const ENABLE_DEBUG_DUMPS = process.env.ENABLE_DEBUG_DUMPS === '1';
const SESSION_DIR = path.join(__dirname, '.sessions');
const FLOW_PROFILE_DIR = path.join(SESSION_DIR, 'flow-profile');
const FLOW_CHROME_PROFILE_DIR = path.join(SESSION_DIR, 'flow-chrome-profile');
const FLOW_STORAGE_STATE_PATH = path.join(SESSION_DIR, 'flow-storage-state.json');
const FLOW_LAST_URL_PATH = path.join(SESSION_DIR, 'flow-last-url.txt');
const FLOW_PROMPT_SELECTOR = 'textarea, [contenteditable="true"], .ProseMirror, [role="textbox"]';
const FLOW_REMOTE_DEBUG_PORT = Number(process.env.FLOW_REMOTE_DEBUG_PORT || 9222);
const FLOW_RESULT_SETTLE_MS = Number(process.env.FLOW_RESULT_SETTLE_MS || 35000);
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

let flowContext = null;
let flowPage = null;
let flowChromeProcess = null;
let flowBrowser = null;

ensureSessionDir();

app.use(express.json({ limit: '2mb' }));
app.use(express.static('public'));

app.get('/api/providers/flow/status', async (_req, res) => {
    res.json(await getFlowStatus());
});

app.get('/api/providers/flow/models', async (_req, res) => {
    try {
        const status = await getFlowStatus();
        if (!status.connected) {
            return res.status(400).json({
                error: 'Flow is not connected. Save a Flow session first.',
                status
            });
        }

        const models = await getFlowModelState();
        res.json({
            success: true,
            ...models
        });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to inspect Flow models',
            details: error.message
        });
    }
});

app.post('/api/providers/flow/connect', async (_req, res) => {
    try {
        await ensureFlowBrowser();

        res.json({
            success: true,
            message: 'Flow sign-in window is open. Complete sign-in in that browser, then click Check Flow Status.',
            status: await getFlowStatus()
        });
    } catch (error) {
        await closeFlowBrowser();
        res.status(500).json({
            error: 'Failed to start Flow sign-in',
            details: error.message
        });
    }
});

app.post('/api/providers/flow/save', async (_req, res) => {
    try {
        if (!flowContext) {
            return res.status(400).json({
                error: 'Flow sign-in window is not open. Start the Flow connection first.'
            });
        }

        const status = await getFlowStatus();
        if (!status.connected) {
            return res.status(409).json({
                error: 'Flow still appears to need sign-in. Finish the Google login in the opened browser first.',
                status
            });
        }

        await flowContext.storageState({ path: FLOW_STORAGE_STATE_PATH });
        await closeFlowBrowser();

        res.json({
            success: true,
            message: 'Flow session saved locally and the sign-in browser was closed.',
            status: await getFlowStatus()
        });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to save Flow session',
            details: error.message
        });
    }
});

app.post('/api/providers/flow/disconnect', async (_req, res) => {
    try {
        await closeFlowBrowser();
        safeRemove(FLOW_STORAGE_STATE_PATH);
        safeRemove(FLOW_PROFILE_DIR);
        safeRemove(FLOW_CHROME_PROFILE_DIR);
        safeRemove(FLOW_LAST_URL_PATH);

        res.json({
            success: true,
            message: 'Flow session cleared from the local profile.'
        });
    } catch (error) {
        res.status(500).json({
            error: 'Failed to clear Flow session',
            details: error.message
        });
    }
});

app.post('/api/generate', async (req, res) => {
    const { provider = 'grok', prompt, aspectRatio, cookies, modelName, versionCount } = req.body;

    if (!prompt || typeof prompt !== 'string') {
        return res.status(400).json({ error: 'Missing prompt.' });
    }

    try {
        if (provider === 'grok') {
            if (!Array.isArray(cookies) || cookies.length === 0) {
                return res.status(400).json({ error: 'Missing or invalid Grok cookies array.' });
            }

            const imageUrl = await generateGrokImage({ prompt, aspectRatio, cookies });
            return res.json({ success: true, imageUrl, imageUrls: [imageUrl] });
        }

        if (provider === 'flow') {
            const flowStatus = await getFlowStatus();
            if (!flowStatus.connected) {
                return res.status(400).json({
                    error: 'Flow is not connected. Use the Flow connection controls first.',
                    status: flowStatus
                });
            }

            const imageUrls = await generateFlowImage({ prompt, aspectRatio, modelName, versionCount });
            return res.json({ success: true, imageUrl: imageUrls[0] || null, imageUrls });
        }

        return res.status(400).json({ error: `Unsupported provider: ${provider}` });
    } catch (error) {
        console.error('Error generating image:', error);
        return res.status(500).json({
            error: 'Failed to generate image',
            details: error.message
        });
    }
});

app.listen(PORT, () => {
    console.log(`Image backend listening on port ${PORT}`);
});

process.on('SIGINT', async () => {
    await closeFlowBrowser();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    await closeFlowBrowser();
    process.exit(0);
});

async function generateGrokImage({ prompt, aspectRatio, cookies }) {
    let browser;

    try {
        console.log(`[${new Date().toISOString()}] Starting Grok image generation.`);

        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext({
            viewport: DEFAULT_VIEWPORT,
            userAgent: DEFAULT_USER_AGENT
        });

        await context.addCookies(normalizeCookies(cookies, '.grok.com'));

        const page = await context.newPage();

        console.log('Navigating to Grok Imagine...');
        await page.goto('https://grok.com/imagine', { waitUntil: 'domcontentloaded' });

        console.log('Waiting for Grok input area...');
        const inputSelector = 'textarea, div[contenteditable="true"], div[data-testid="grok-text-input"] textarea';

        try {
            await page.waitForSelector(inputSelector, { timeout: 15000, state: 'visible' });
        } catch (error) {
            await maybeWriteDebugDump(page, 'grok-input-missing');
            throw new Error(
                'Could not find the Grok Imagine input area. Verify your Grok/X session cookies are still valid.'
            );
        }

        if (aspectRatio) {
            try {
                console.log(`Setting aspect ratio to ${aspectRatio}...`);
                await page.waitForSelector('button[aria-label="Aspect Ratio"]', { timeout: 5000 });
                await page.click('button[aria-label="Aspect Ratio"]');
                await page.waitForTimeout(500);

                const optionLocator = page.locator(`text=${aspectRatio}`);
                await optionLocator.waitFor({ state: 'visible', timeout: 5000 });
                await optionLocator.click();
                await page.waitForTimeout(500);
            } catch (error) {
                console.warn(`Could not set aspect ratio via UI: ${error.message}`);
            }
        }

        console.log('Typing prompt...');
        await fillPrompt(page, inputSelector, prompt);
        await page.keyboard.press('Enter');

        console.log('Waiting for the image to be generated...');
        const imgSelector = 'img[src*="pbs.twimg.com/media/"], img[alt*="Generated image"], img[alt*="imagine"]';

        await page.waitForFunction(selector => {
            const imgs = Array.from(document.querySelectorAll(selector));
            return imgs.find(img => img.src && img.src.length > 50000);
        }, imgSelector, { timeout: 180000 });

        console.log('Large image detected, waiting 30 seconds for final rendering...');
        await page.waitForTimeout(30000);

        const finalImageElement = await page.evaluateHandle(selector => {
            const imgs = Array.from(document.querySelectorAll(selector));
            return imgs.find(img => img.src && img.src.length > 50000);
        }, imgSelector);

        const imageUrl = await finalImageElement.evaluate(node => node.src);

        if (!imageUrl) {
            throw new Error('No final image URL was found on the Grok page.');
        }

        return imageUrl;
    } catch (error) {
        if (browser && error.message.includes('Timeout')) {
            const context = browser.contexts()[0];
            const page = context?.pages?.()[0];
            if (page) {
                await maybeWriteDebugDump(page, 'grok-timeout');
            }
        }

        throw error;
    } finally {
        if (browser) {
            await browser.close();
        }
    }
}

async function generateFlowImage({ prompt, aspectRatio, modelName, versionCount }) {
    await persistLiveFlowSessionIfConnected();

    if (!fs.existsSync(FLOW_STORAGE_STATE_PATH)) {
        throw new Error('No saved Flow session was found. Connect Flow and save the session first.');
    }

    let browser;

    try {
        console.log(`[${new Date().toISOString()}] Starting Flow image generation.`);

        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext({
            viewport: DEFAULT_VIEWPORT,
            userAgent: DEFAULT_USER_AGENT,
            storageState: FLOW_STORAGE_STATE_PATH
        });

        const page = await context.newPage();
        await page.goto(getPreferredFlowUrl(), { waitUntil: 'domcontentloaded' });

        await ensureFlowWorkspace(page);

        const normalizedModelName = normalizeFlowModelLabel(modelName);
        if (normalizedModelName) {
            await setFlowModel(page, normalizedModelName);
        }

        if (aspectRatio) {
            await setFlowAspectRatio(page, aspectRatio);
        }

        const normalizedVersionCount = normalizeFlowCountLabel(versionCount);
        if (normalizedVersionCount) {
            await setFlowCount(page, normalizedVersionCount);
        }

        await verifyFlowGenerationSelections(page, {
            modelName: normalizedModelName,
            aspectRatio,
            versionCount: normalizedVersionCount
        });

        const generationState = await inspectFlowGenerationOptions(page);
        const expectedCount = parseFlowVersionCount(generationState.currentCount) || 1;

        await closeFlowMenus(page);

        const seenAssets = await snapshotFlowVisualKeys(page);
        await fillPrompt(page, FLOW_PROMPT_SELECTOR, prompt);
        await submitFlowPrompt(page);

        const imageUrls = await waitForNewFlowImages(page, seenAssets, expectedCount, aspectRatio);
        if (!imageUrls || imageUrls.length === 0) {
            throw new Error('Flow finished, but no new image asset was detected.');
        }

        return imageUrls;
    } catch (error) {
        if (browser) {
            const context = browser.contexts()[0];
            const page = context?.pages?.()[0];
            if (page) {
                await maybeWriteDebugDump(page, 'flow-generate-error');
            }
        }

        throw error;
    } finally {
        if (browser) {
            await browser.close();
        }
    }
}

function normalizeCookies(cookies, fallbackDomain) {
    return cookies
        .filter(cookie => cookie && cookie.name && typeof cookie.value === 'string')
        .map(cookie => {
            const sameSite = normalizeSameSite(cookie.sameSite);
            const expires =
                typeof cookie.expires === 'number'
                    ? cookie.expires
                    : typeof cookie.expirationDate === 'number'
                        ? cookie.expirationDate
                        : undefined;

            return {
                name: cookie.name,
                value: cookie.value,
                domain: cookie.domain || fallbackDomain,
                path: cookie.path || '/',
                secure: Boolean(cookie.secure),
                httpOnly: Boolean(cookie.httpOnly),
                sameSite,
                expires
            };
        });
}

function normalizeSameSite(value) {
    if (!value) {
        return undefined;
    }

    const normalizedValue = String(value).toLowerCase();

    if (normalizedValue === 'no_restriction') {
        return 'None';
    }

    if (['strict', 'lax', 'none'].includes(normalizedValue)) {
        return normalizedValue.charAt(0).toUpperCase() + normalizedValue.slice(1);
    }

    return undefined;
}

async function fillPrompt(page, selector, prompt) {
    const locator = page.locator(selector).first();
    await locator.waitFor({ state: 'visible', timeout: 15000 });

    const tagName = await locator.evaluate(node => node.tagName.toLowerCase());
    if (tagName === 'textarea' || tagName === 'input') {
        await locator.fill(prompt);
        return;
    }

    await locator.focus().catch(() => {});
    await locator.evaluate(node => {
        if (typeof node.focus === 'function') {
            node.focus();
        }
    });
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Meta+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await page.keyboard.insertText(prompt);
}

async function maybeWriteDebugDump(page, prefix) {
    if (!ENABLE_DEBUG_DUMPS) {
        return;
    }

    const htmlPath = path.join(__dirname, `${prefix}.html`);
    const imagePath = path.join(__dirname, `${prefix}.png`);

    await page.screenshot({ path: imagePath, fullPage: true });
    fs.writeFileSync(htmlPath, await page.content(), 'utf8');
    console.error(`Saved debug dump to ${imagePath} and ${htmlPath}`);
}

async function persistLiveFlowSessionIfConnected() {
    if (!flowContext) {
        return;
    }

    const status = await getFlowStatus();
    if (status.connected) {
        await flowContext.storageState({ path: FLOW_STORAGE_STATE_PATH });
    }
}

async function ensureFlowBrowser() {
    if (flowContext && !isFlowContextClosed()) {
        return flowContext;
    }

    flowContext = null;
    flowPage = null;

    const wsEndpoint = await ensureFlowChromeDebugEndpoint();
    flowBrowser = await chromium.connectOverCDP(wsEndpoint);
    flowBrowser.on('disconnected', () => {
        flowBrowser = null;
        flowContext = null;
        flowPage = null;
        flowChromeProcess = null;
    });

    flowContext = flowBrowser.contexts()[0] || await flowBrowser.newContext();
    flowPage = flowContext.pages()[0] || await flowContext.newPage();
    await flowPage.goto(getPreferredFlowUrl(), { waitUntil: 'domcontentloaded' }).catch(() => {});

    return flowContext;
}

async function getFlowStatus() {
    if (flowContext && isFlowContextClosed()) {
        flowContext = null;
        flowPage = null;
    }

    const status = {
        connected: false,
        browserOpen: Boolean(flowContext),
        storageStateSaved: fs.existsSync(FLOW_STORAGE_STATE_PATH),
        currentUrl: null,
        lastProjectUrl: readFlowLastUrl(),
        reason: 'No Flow session is connected yet.'
    };

    if (!flowContext) {
        if (status.storageStateSaved) {
            status.connected = true;
            status.reason = 'A saved Flow session exists on disk for this machine.';
        }

        return status;
    }

    try {
        flowPage = flowPage && !flowPage.isClosed() ? flowPage : flowContext.pages()[0] || await flowContext.newPage();
        await flowPage.goto(getPreferredFlowUrl(), { waitUntil: 'domcontentloaded', timeout: 15000 });
        await flowPage.waitForTimeout(1000);

        status.currentUrl = flowPage.url();
        status.connected = isFlowLoggedInUrl(status.currentUrl);
        status.reason = status.connected
            ? 'Flow appears signed in in the local browser profile.'
            : 'Flow browser is open, but Google sign-in still appears incomplete.';

        if (status.connected) {
            await flowContext.storageState({ path: FLOW_STORAGE_STATE_PATH });
            status.storageStateSaved = true;
            saveFlowLastUrl(status.currentUrl);
        }
    } catch (error) {
        status.reason = `Flow status check failed: ${error.message}`;
        status.currentUrl = flowPage && !flowPage.isClosed() ? flowPage.url() : null;
    }

    return status;
}

async function ensureFlowWorkspace(page) {
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1500);

    if (isFlowProjectUrl(page.url())) {
        saveFlowLastUrl(page.url());
    }

    if (await waitForFlowComposerReady(page, 6000)) {
        return;
    }

    const visibleProjectUrl = await resolveVisibleFlowProjectUrl(page);
    if (visibleProjectUrl) {
        await page.goto(visibleProjectUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2000);
        saveFlowLastUrl(visibleProjectUrl);
    }

    if (await waitForFlowComposerReady(page, 12000)) {
        return;
    }

    if (await clickFlowNewProject(page)) {
        await page.waitForLoadState('domcontentloaded');
        await page.waitForTimeout(2500);

        if (isFlowProjectUrl(page.url())) {
            saveFlowLastUrl(page.url());
        }
    }

    if (await waitForFlowComposerReady(page, 15000)) {
        return;
    }

    if (await clickFirstVisibleSelector(page, [
        'a[href*="/project"]',
        'a[href*="/projects/"]',
        'a[href*="/p/"]',
        '[data-testid*="project"] a'
    ])) {
        const projectUrl = await resolveVisibleFlowProjectUrl(page);
        if (projectUrl) {
            await page.goto(projectUrl, { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(1500);
            saveFlowLastUrl(projectUrl);
        } else {
            await page.waitForLoadState('domcontentloaded');
            await page.waitForTimeout(1500);
        }
    }

    if (await waitForFlowComposerReady(page, 12000)) {
        return;
    }

    throw new Error(
        'Flow project workspace was not detected. Open Flow in the sign-in browser once, confirm you can open a project manually, then try again.'
    );
}

async function isFlowComposerReady(page) {
    return page.evaluate(selector => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const composer = Array.from(document.querySelectorAll(selector)).find(isVisible);
        return Boolean(composer);
    }, FLOW_PROMPT_SELECTOR).catch(() => false);
}

async function waitForFlowComposerReady(page, timeoutMs) {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
        if (await isFlowComposerReady(page)) {
            return true;
        }

        await page.waitForTimeout(500);
    }

    return false;
}

async function getFlowModelState() {
    await persistLiveFlowSessionIfConnected();

    if (!fs.existsSync(FLOW_STORAGE_STATE_PATH)) {
        throw new Error('No saved Flow session was found. Connect Flow and save the session first.');
    }

    let browser;

    try {
        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext({
            viewport: DEFAULT_VIEWPORT,
            userAgent: DEFAULT_USER_AGENT,
            storageState: FLOW_STORAGE_STATE_PATH
        });

        const page = await context.newPage();
        await page.goto(getPreferredFlowUrl(), { waitUntil: 'domcontentloaded' });
        await ensureFlowWorkspace(page);

        return await inspectFlowGenerationOptions(page);
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
    }
}

async function inspectFlowGenerationOptions(page) {
    await closeFlowMenus(page);
    const menuOpen = await openFlowGenerationMenu(page);
    const baseState = await readFlowGenerationMenuState(page);
    let availableModels = baseState.availableModels;
    let modelDropdownOpened = false;

    if (menuOpen) {
        modelDropdownOpened = await openFlowModelDropdown(page);
        if (modelDropdownOpened) {
            await page.waitForTimeout(500);
            const discovered = await readVisibleFlowModelOptions(page);
            if (discovered.length > 0) {
                availableModels = discovered;
            }
        }
    }

    await closeFlowMenus(page);

    return {
        currentModel: normalizeFlowModelLabel(baseState.currentModel),
        availableModels: uniqueStrings(availableModels.length > 0 ? availableModels : [baseState.currentModel].filter(Boolean)),
        availableAspectRatios: baseState.availableAspectRatios,
        availableCounts: baseState.availableCounts,
        currentAspectRatio: baseState.currentAspectRatio,
        currentCount: baseState.currentCount,
        modelDropdownOpened
    };
}

async function setFlowModel(page, modelName) {
    const targetModel = normalizeFlowModelLabel(modelName);
    if (!targetModel) {
        return;
    }

    const currentState = await inspectFlowGenerationOptions(page);
    if (normalizeFlowModelLabel(currentState.currentModel) === targetModel) {
        return;
    }

    if (!await openFlowGenerationMenu(page)) {
        throw new Error('Could not open the Flow generation settings menu to change the model.');
    }

    if (await openFlowModelDropdown(page) && await clickVisibleFlowModelOption(page, targetModel)) {
        await page.waitForTimeout(600);
        await closeFlowMenus(page);
        return;
    }

    const refreshedState = await inspectFlowGenerationOptions(page);
    const availableModels = refreshedState.availableModels.join(', ') || refreshedState.currentModel || 'current Flow account defaults only';
    throw new Error(`Flow model "${modelName}" was not found. Available models: ${availableModels}`);
}

async function openFlowGenerationMenu(page) {
    if (await isFlowGenerationMenuOpen(page)) {
        return true;
    }

    let clicked = false;
    const primaryLauncher = page.locator('button').filter({ hasText: /Nano Banana|crop_|x[1-4]/i }).first();
    if (await primaryLauncher.isVisible().catch(() => false)) {
        await primaryLauncher.click({ force: true }).catch(() => {});
        clicked = true;
    }

    if (!clicked) {
        clicked = await page.evaluate(() => {
            const isVisible = element => {
                if (!element) {
                    return false;
                }

                const rect = element.getBoundingClientRect();
                const style = window.getComputedStyle(element);
                return rect.width > 0 &&
                    rect.height > 0 &&
                    style.visibility !== 'hidden' &&
                    style.display !== 'none';
            };

            const buttons = Array.from(document.querySelectorAll('button')).filter(isVisible);
            const launcher = buttons.find(button => {
                const text = (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
                return button.getAttribute('aria-haspopup') === 'menu' &&
                    !/arrow_drop_down/i.test(text) &&
                    (/crop_\d+_\d+/i.test(text) || /\bx[1-4]\b/i.test(text) || /nano banana/i.test(text));
            });

            if (!launcher) {
                return false;
            }

            launcher.click();
            return true;
        }).catch(() => false);
    }

    if (!clicked) {
        const fallback = page.locator('button[aria-haspopup="menu"]').filter({ hasText: /crop_|x[1-4]|Nano Banana/i }).first();
        if (await fallback.isVisible().catch(() => false)) {
            await fallback.click({ force: true }).catch(() => {});
            clicked = true;
        }
    }

    await page.waitForFunction(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        return Array.from(document.querySelectorAll('[role="menu"]')).some(menu => {
            const text = (menu.innerText || menu.textContent || '').replace(/\s+/g, ' ').trim();
            return isVisible(menu) && /Landscape/i.test(text) && /Generating will use/i.test(text);
        });
    }, { timeout: 3000 }).catch(() => {});

    return isFlowGenerationMenuOpen(page);
}

async function openFlowModelDropdown(page) {
    if (!await openFlowGenerationMenu(page)) {
        return false;
    }

    const clicked = await page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const buttons = Array.from(document.querySelectorAll('button')).filter(isVisible);
        const dropdown = buttons.find(button => {
            const text = (button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
            return /arrow_drop_down/i.test(text) && /banana|imagen|veo|model/i.test(text);
        });

        if (!dropdown) {
            return false;
        }

        dropdown.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
        dropdown.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        dropdown.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
        dropdown.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        dropdown.click();
        return true;
    }).catch(() => false);

    if (!clicked) {
        return false;
    }

    await page.waitForFunction(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        return Array.from(document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')).some(node => {
            const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
            return isVisible(node) && /Nano Banana Pro|Imagen 4|Imagen/i.test(text);
        });
    }, { timeout: 3000 }).catch(() => {});

    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        return Array.from(document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]')).some(node => {
            const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
            return isVisible(node) && /Nano Banana Pro|Imagen 4|Imagen/i.test(text);
        });
    }).catch(() => false);
}

async function isFlowGenerationMenuOpen(page) {
    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        return Array.from(document.querySelectorAll('[role="menu"]')).some(menu => {
            const text = (menu.innerText || menu.textContent || '').replace(/\s+/g, ' ').trim();
            return isVisible(menu) && /Landscape/i.test(text) && /Generating will use/i.test(text);
        });
    }).catch(() => false);
}

async function readFlowGenerationMenuState(page) {
    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const normalize = value => (value || '').replace(/\s+/g, ' ').trim();
        const cleanAspect = text => normalize(text).replace(/^crop_[^\s]+\s+/i, '').trim();
        const extractModel = text => {
            const cleaned = normalize(text)
                .replace(/\barrow_drop_down\b/gi, '')
                .replace(/\bcrop_\d+_\d+\b/gi, '')
                .replace(/\bx[1-4]\b/gi, '')
                .replace(/\bLandscape\b|\bPortrait\b|\bImage\b|\bVideo\b/gi, '')
                .replace(/\bGenerating will use\b.*$/i, '')
                .replace(/^[^A-Za-z0-9]+/, '')
                .trim();

            return cleaned || null;
        };

        const launcher = Array.from(document.querySelectorAll('button'))
            .filter(isVisible)
            .find(button => {
                const text = normalize(button.innerText || button.textContent || '');
                return button.getAttribute('aria-haspopup') === 'menu' &&
                    !/arrow_drop_down/i.test(text) &&
                    (/crop_\d+_\d+/i.test(text) || /\bx[1-4]\b/i.test(text) || /nano banana/i.test(text));
            });

        const menu = Array.from(document.querySelectorAll('[role="menu"]'))
            .filter(isVisible)
            .find(candidate => {
                const text = normalize(candidate.innerText || candidate.textContent || '');
                return /Landscape/i.test(text) && /Generating will use/i.test(text);
            });

        const tabs = Array.from(document.querySelectorAll('[role="tab"]')).filter(isVisible);
        const selectedTabs = tabs
            .filter(tab => tab.getAttribute('aria-selected') === 'true')
            .map(tab => normalize(tab.innerText || tab.textContent || ''));
        const allTabs = tabs.map(tab => normalize(tab.innerText || tab.textContent || ''));
        const modelButton = menu
            ? Array.from(menu.querySelectorAll('button')).find(button => isVisible(button) && /arrow_drop_down/i.test(normalize(button.innerText || button.textContent || '')))
            : null;
        const currentModel = extractModel(modelButton ? modelButton.innerText || modelButton.textContent || '' : launcher ? launcher.innerText || launcher.textContent || '' : '');

        return {
            currentModel,
            availableModels: currentModel ? [currentModel] : [],
            availableAspectRatios: allTabs.filter(text => /Landscape|Portrait/i.test(text)).map(cleanAspect),
            availableCounts: allTabs.filter(text => /^x[1-4]$/i.test(text)),
            currentAspectRatio: cleanAspect(selectedTabs.find(text => /Landscape|Portrait/i.test(text)) || '') || null,
            currentCount: selectedTabs.find(text => /^x[1-4]$/i.test(text)) || null
        };
    });
}

async function readVisibleFlowModelOptions(page) {
    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const normalize = value => (value || '').replace(/\s+/g, ' ').trim();
        const modelContainers = Array.from(document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]'))
            .filter(isVisible)
            .filter(node => {
                const text = normalize(node.innerText || node.textContent || '');
                return !/Generating will use/i.test(text) && /(Nano Banana|Imagen|Veo)/i.test(text);
            })
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        const container = modelContainers.find(node => /Nano Banana Pro|Imagen 4|Imagen/i.test(normalize(node.innerText || node.textContent || ''))) || modelContainers[modelContainers.length - 1];
        const extractModel = text => normalize(text)
            .replace(/\barrow_drop_down\b/gi, '')
            .replace(/\bcrop_\d+_\d+\b/gi, '')
            .replace(/\bx[1-4]\b/gi, '')
            .replace(/\bImage\b|\bVideo\b|\bLandscape\b|\bPortrait\b/gi, '')
            .replace(/\bGenerating will use\b.*$/i, '')
            .replace(/^[^A-Za-z0-9]+/, '')
            .trim();

        const nodes = container
            ? Array.from(container.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]'))
            : Array.from(document.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]'));

        return nodes
            .filter(isVisible)
            .map(node => extractModel(node.innerText || node.textContent || ''))
            .filter(text => text && !/^Create$/i.test(text) && !/credits/i.test(text) && !/Go Back|More|Search|Add Media|Scenebuilder|View full dashboard/i.test(text));
    }).then(uniqueStrings).catch(() => []);
}

async function clickVisibleFlowModelOption(page, modelName) {
    return page.evaluate(targetModel => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const normalize = value => (value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const modelContainers = Array.from(document.querySelectorAll('[role="menu"], [data-radix-popper-content-wrapper]'))
            .filter(isVisible)
            .filter(node => {
                const text = normalize(node.innerText || node.textContent || '');
                return !/generating will use/i.test(text) && /(nano banana|imagen|veo)/i.test(text);
            })
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        const container = modelContainers.find(node => /nano banana pro|imagen 4|imagen/i.test(normalize(node.innerText || node.textContent || ''))) || modelContainers[modelContainers.length - 1];
        const extractModel = text => normalize(text)
            .replace(/\barrow_drop_down\b/g, '')
            .replace(/\bcrop_\d+_\d+\b/g, '')
            .replace(/\bx[1-4]\b/g, '')
            .replace(/\bimage\b|\bvideo\b|\blandscape\b|\bportrait\b/g, '')
            .replace(/\bgenerating will use\b.*$/g, '')
            .replace(/^[^a-z0-9]+/g, '')
            .trim();
        const normalizedTarget = normalize(targetModel);

        const nodes = container
            ? Array.from(container.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]'))
            : Array.from(document.querySelectorAll('button, [role="menuitem"], [role="option"], [role="radio"]'));

        const candidates = nodes
            .filter(isVisible)
            .map(node => ({
                node,
                raw: normalize(node.innerText || node.textContent || ''),
                model: extractModel(node.innerText || node.textContent || '')
            }))
            .filter(item => item.model && !/^create$/i.test(item.model) && !/credits/i.test(item.raw))
            .sort((a, b) => {
                const aExact = a.model === normalizedTarget ? 0 : 1;
                const bExact = b.model === normalizedTarget ? 0 : 1;
                return aExact - bExact;
            });

        const match = candidates.find(item => item.model === normalizedTarget) ||
            candidates.find(item => item.model.includes(normalizedTarget) || normalizedTarget.includes(item.model));

        if (!match) {
            return false;
        }

        match.node.click();
        return true;
    }, modelName).catch(() => false);
}

async function closeFlowMenus(page) {
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(120);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(120);
}

async function setFlowAspectRatio(page, aspectRatio) {
    try {
        await openFlowGenerationMenu(page);
        const flowAspect = mapAspectRatioToFlowAspect(aspectRatio);

        if (flowAspect && await clickFirstVisibleRole(page, 'tab', [flowAspect])) {
            await page.waitForTimeout(500);
            return;
        }

        if (await clickFirstVisibleSelector(page, ['button[aria-label="Aspect Ratio"]'])) {
            await page.waitForTimeout(500);

            if (await clickFirstVisibleText(page, [aspectRatio])) {
                await page.waitForTimeout(500);
                return;
            }
        }

        if (await clickFirstVisibleRole(page, 'button', ['Nano Banana 2 crop_16_9 x2', 'Nano Banana 2'])) {
            await page.waitForTimeout(500);

            if (await clickFirstVisibleText(page, [aspectRatio])) {
                await page.waitForTimeout(500);
                return;
            }
        }

        if (await clickFirstVisibleRole(page, 'button', [aspectRatio])) {
            await page.waitForTimeout(500);
            return;
        }

        console.warn(`Could not set Flow aspect ratio to ${aspectRatio}. Continuing with the existing setting.`);
    } catch (error) {
        console.warn(`Could not set Flow aspect ratio to ${aspectRatio}: ${error.message}`);
    }
}

async function setFlowCount(page, versionCount) {
    try {
        const normalizedCount = normalizeFlowCountLabel(versionCount);
        if (!normalizedCount) {
            return;
        }

        await openFlowGenerationMenu(page);

        if (await clickFirstVisibleRole(page, 'tab', [normalizedCount])) {
            await page.waitForTimeout(500);
            return;
        }

        if (await clickFirstVisibleRole(page, 'button', [normalizedCount])) {
            await page.waitForTimeout(500);
            return;
        }

        console.warn(`Could not set Flow version count to ${versionCount}. Continuing with the existing setting.`);
    } catch (error) {
        console.warn(`Could not set Flow version count to ${versionCount}: ${error.message}`);
    }
}

async function verifyFlowGenerationSelections(page, { modelName, aspectRatio, versionCount }) {
    const expectedModel = normalizeFlowModelLabel(modelName);
    const expectedAspect = mapAspectRatioToFlowAspect(aspectRatio);
    const expectedCount = normalizeFlowCountLabel(versionCount);

    if (!expectedModel && !expectedAspect && !expectedCount) {
        return;
    }

    const maxAttempts = 2;
    let lastState = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        lastState = await inspectFlowGenerationOptions(page);

        const modelMatches = !expectedModel || normalizeFlowModelLabel(lastState.currentModel) === expectedModel;
        const aspectMatches = !expectedAspect || normalizeFlowAspectLabel(lastState.currentAspectRatio) === expectedAspect;
        const countMatches = !expectedCount || normalizeFlowCountLabel(lastState.currentCount) === expectedCount;

        if (modelMatches && aspectMatches && countMatches) {
            return;
        }

        if (attempt < maxAttempts) {
            if (!modelMatches && expectedModel) {
                await setFlowModel(page, expectedModel);
            }

            if (!aspectMatches && expectedAspect) {
                await setFlowAspectRatio(page, expectedAspect);
            }

            if (!countMatches && expectedCount) {
                await setFlowCount(page, expectedCount);
            }
        }
    }

    const parts = [];
    if (expectedModel) {
        parts.push(`model "${expectedModel}"`);
    }
    if (expectedAspect) {
        parts.push(`aspect "${expectedAspect}"`);
    }
    if (expectedCount) {
        parts.push(`count "${expectedCount}"`);
    }

    const currentSummary = [
        lastState?.currentModel ? `model "${lastState.currentModel}"` : null,
        lastState?.currentAspectRatio ? `aspect "${lastState.currentAspectRatio}"` : null,
        lastState?.currentCount ? `count "${lastState.currentCount}"` : null
    ].filter(Boolean).join(', ') || 'Flow defaults';

    throw new Error(`Flow settings verification failed. Expected ${parts.join(', ')} but found ${currentSummary}.`);
}

async function submitFlowPrompt(page) {
    await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(400);

    if (await clickFirstVisibleSelector(page, ['button[aria-label="Submit"]'])) {
        await page.waitForTimeout(400);
        await page.keyboard.press('Enter').catch(() => {});
        return;
    }

    if (await clickFlowPrimaryCreate(page)) {
        await page.waitForTimeout(400);
        await page.keyboard.press('Enter').catch(() => {});
        return;
    }

    if (await clickFirstVisibleRole(page, 'button', ['Generate', 'Submit'])) {
        await page.waitForTimeout(400);
        await page.keyboard.press('Enter').catch(() => {});
        return;
    }

    await page.keyboard.press('Enter');
}

async function snapshotFlowVisualKeys(page) {
    return page.evaluate(() => {
        return collectFlowVisualCandidates().map(candidate => candidate.key);

        function collectFlowVisualCandidates() {
            const elements = Array.from(document.querySelectorAll('img, canvas, video'));
            return elements
                .map((element, index) => describeCandidate(element, index))
                .filter(Boolean);
        }

        function describeCandidate(element, index) {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            const visible = Math.max(rect.width, rect.height) >= 160 &&
                Math.min(rect.width, rect.height) >= 120 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';

            if (!visible) {
                return null;
            }

            const tag = element.tagName.toLowerCase();
            const src = element.currentSrc || element.src || '';
            const intrinsicWidth = element.naturalWidth || element.videoWidth || element.width || 0;
            const intrinsicHeight = element.naturalHeight || element.videoHeight || element.height || 0;

            return {
                key: describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element)
            };
        }

        function describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element) {
            if (tag === 'canvas') {
                const parent = element.parentElement;
                const parentText = (parent?.innerText || parent?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                return `${tag}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${parentText}`;
            }

            return `${tag}:${src}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
        }
    });
}

async function waitForNewFlowImages(page, seenKeys, expectedCount = 1, aspectRatio) {
    const targetCount = Math.max(1, Math.min(expectedCount || 1, 4));
    const aspectPreference = mapAspectRatioToFlowAspect(aspectRatio);
    const startedAt = Date.now();
    const timeoutMs = 240000;
    const collectGraceMs = 8000;
    let highestCount = 0;
    let lastIncreaseAt = 0;

    while (Date.now() - startedAt < timeoutMs) {
        const count = await countNewFlowVisualCandidates(page, seenKeys);

        if (count > highestCount) {
            highestCount = count;
            lastIncreaseAt = Date.now();
        }

        if (highestCount >= targetCount) {
            break;
        }

        if (highestCount > 0 && Date.now() - lastIncreaseAt >= collectGraceMs) {
            break;
        }

        await page.waitForTimeout(1000);
    }

    if (highestCount === 0) {
        throw new Error('Flow finished, but no new image asset was detected.');
    }

    await page.waitForTimeout(FLOW_RESULT_SETTLE_MS);

    const candidateKeys = await listNewFlowVisualCandidateKeys(
        page,
        seenKeys,
        Math.max(highestCount, targetCount),
        aspectPreference
    );
    const finalKeys = candidateKeys.slice(0, targetCount);
    const imageUrls = [];

    for (const key of finalKeys) {
        const clip = await waitForFlowVisualCandidateStable(page, key);
        if (!clip) {
            continue;
        }

        const screenshot = await page.screenshot({ type: 'png', clip });
        imageUrls.push(`data:image/png;base64,${screenshot.toString('base64')}`);
    }

    return imageUrls;
}

async function countNewFlowVisualCandidates(page, seenKeys) {
    return page.evaluate(keys => {
        const seen = new Set(keys);
        return collectFlowVisualCandidates().filter(candidate => !seen.has(candidate.key)).length;

        function collectFlowVisualCandidates() {
            const elements = Array.from(document.querySelectorAll('img, canvas, video'));
            return elements
                .map(describeCandidate)
                .filter(Boolean)
                .sort((a, b) => a.top - b.top);
        }

        function describeCandidate(element) {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            const visible = Math.max(rect.width, rect.height) >= 220 &&
                Math.min(rect.width, rect.height) >= 120 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none' &&
                rect.bottom > 0 &&
                rect.right > 0;

            if (!visible) {
                return null;
            }

            const tag = element.tagName.toLowerCase();
            const src = element.currentSrc || element.src || '';
            const intrinsicWidth = element.naturalWidth || element.videoWidth || element.width || 0;
            const intrinsicHeight = element.naturalHeight || element.videoHeight || element.height || 0;
            const ready = tag === 'img'
                ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                : tag === 'video'
                    ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                    : intrinsicWidth >= 256 && intrinsicHeight >= 256;

            if (!ready) {
                return null;
            }

            return {
                key: describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element),
                top: rect.top
            };
        }

        function describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element) {
            if (tag === 'canvas') {
                const parent = element.parentElement;
                const parentText = (parent?.innerText || parent?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                return `${tag}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${parentText}`;
            }

            return `${tag}:${src}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
        }
    }, seenKeys).catch(() => 0);
}

async function listNewFlowVisualCandidateKeys(page, seenKeys, limit, aspectPreference) {
    return page.evaluate(({ keys, maxCount, preferredAspect }) => {
        const seen = new Set(keys);
        const candidates = collectFlowVisualCandidates()
            .filter(candidate => !seen.has(candidate.key))
            .sort((a, b) => {
                const aspectDelta = orientationRank(a.orientation, preferredAspect) - orientationRank(b.orientation, preferredAspect);
                if (aspectDelta !== 0) {
                    return aspectDelta;
                }

                return a.top - b.top;
            })
            .slice(0, maxCount);

        return candidates.map(candidate => candidate.key);

        function collectFlowVisualCandidates() {
            const elements = Array.from(document.querySelectorAll('img, canvas, video'));
            return elements
                .map(describeCandidate)
                .filter(Boolean)
                .sort((a, b) => a.top - b.top);
        }

        function describeCandidate(element) {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            const visible = Math.max(rect.width, rect.height) >= 220 &&
                Math.min(rect.width, rect.height) >= 120 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none' &&
                rect.bottom > 0 &&
                rect.right > 0;

            if (!visible) {
                return null;
            }

            const tag = element.tagName.toLowerCase();
            const src = element.currentSrc || element.src || '';
            const intrinsicWidth = element.naturalWidth || element.videoWidth || element.width || 0;
            const intrinsicHeight = element.naturalHeight || element.videoHeight || element.height || 0;
            const ready = tag === 'img'
                ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                : tag === 'video'
                    ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                    : intrinsicWidth >= 256 && intrinsicHeight >= 256;

            if (!ready) {
                return null;
            }

            return {
                key: describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element),
                element,
                top: rect.top,
                orientation: describeOrientation(intrinsicWidth, intrinsicHeight, rect.width, rect.height)
            };
        }

        function describeOrientation(intrinsicWidth, intrinsicHeight, rectWidth, rectHeight) {
            const width = intrinsicWidth || rectWidth || 0;
            const height = intrinsicHeight || rectHeight || 0;

            if (width <= 0 || height <= 0) {
                return 'unknown';
            }

            if (Math.abs(width - height) <= Math.max(width, height) * 0.08) {
                return 'square';
            }

            return height > width ? 'portrait' : 'landscape';
        }

        function orientationRank(candidateOrientation, preferred) {
            if (!preferred) {
                return 0;
            }

            const normalized = preferred.toLowerCase();
            if (candidateOrientation === normalized) {
                return 0;
            }

            if (candidateOrientation === 'square') {
                return 1;
            }

            if (candidateOrientation === 'unknown') {
                return 2;
            }

            return 3;
        }

        function describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element) {
            if (tag === 'canvas') {
                const parent = element.parentElement;
                const parentText = (parent?.innerText || parent?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                return `${tag}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${parentText}`;
            }

            return `${tag}:${src}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
        }
    }, {
        keys: seenKeys,
        maxCount: Math.max(1, Math.min(limit || 1, 4)),
        preferredAspect: aspectPreference ? aspectPreference.toLowerCase() : ''
    }).catch(() => []);
}

async function getFlowVisualCandidateClip(page, candidateKey) {
    const clip = await page.evaluate(key => {
        const candidate = collectFlowVisualCandidates().find(item => item.key === key);
        if (!candidate) {
            return null;
        }

        candidate.element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
        const rect = candidate.element.getBoundingClientRect();
        const pageX = rect.left + window.scrollX;
        const pageY = rect.top + window.scrollY;

        return rect.width > 0 && rect.height > 0
            ? {
                x: Math.max(0, pageX),
                y: Math.max(0, pageY),
                width: Math.max(1, rect.width),
                height: Math.max(1, rect.height)
            }
            : null;

        function collectFlowVisualCandidates() {
            const elements = Array.from(document.querySelectorAll('img, canvas, video'));
            return elements
                .map(describeCandidate)
                .filter(Boolean)
                .sort((a, b) => a.top - b.top);
        }

        function describeCandidate(element) {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            const visible = Math.max(rect.width, rect.height) >= 220 &&
                Math.min(rect.width, rect.height) >= 120 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none' &&
                rect.bottom > 0 &&
                rect.right > 0;

            if (!visible) {
                return null;
            }

            const tag = element.tagName.toLowerCase();
            const src = element.currentSrc || element.src || '';
            const intrinsicWidth = element.naturalWidth || element.videoWidth || element.width || 0;
            const intrinsicHeight = element.naturalHeight || element.videoHeight || element.height || 0;
            const ready = tag === 'img'
                ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                : tag === 'video'
                    ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256
                    : intrinsicWidth >= 256 && intrinsicHeight >= 256;

            if (!ready) {
                return null;
            }

            return {
                key: describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element),
                element,
                top: rect.top
            };
        }

        function describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element) {
            if (tag === 'canvas') {
                const parent = element.parentElement;
                const parentText = (parent?.innerText || parent?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                return `${tag}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${parentText}`;
            }

            return `${tag}:${src}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
        }
    }, candidateKey).catch(() => null);

    if (!clip) {
        return null;
    }

    await page.waitForTimeout(250);
    return clip;
}

async function waitForFlowVisualCandidateStable(page, candidateKey) {
    const startedAt = Date.now();
    const timeoutMs = 20000;
    let stableReads = 0;
    let lastSignature = '';
    let lastClip = null;

    while (Date.now() - startedAt < timeoutMs) {
        const snapshot = await getFlowVisualCandidateSnapshot(page, candidateKey);
        if (!snapshot || !snapshot.clip) {
            stableReads = 0;
            lastSignature = '';
            await page.waitForTimeout(500);
            continue;
        }

        if (snapshot.signature === lastSignature) {
            stableReads += 1;
        } else {
            stableReads = 1;
            lastSignature = snapshot.signature;
        }

        lastClip = snapshot.clip;

        if (stableReads >= 3) {
            return lastClip;
        }

        await page.waitForTimeout(500);
    }

    return lastClip;
}

async function getFlowVisualCandidateSnapshot(page, candidateKey) {
    return page.evaluate(key => {
        const candidate = collectFlowVisualCandidates().find(item => item.key === key);
        if (!candidate) {
            return null;
        }

        candidate.element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
        const rect = candidate.element.getBoundingClientRect();
        const pageX = rect.left + window.scrollX;
        const pageY = rect.top + window.scrollY;
        const clip = rect.width > 0 && rect.height > 0
            ? {
                x: Math.max(0, pageX),
                y: Math.max(0, pageY),
                width: Math.max(1, rect.width),
                height: Math.max(1, rect.height)
            }
            : null;

        if (!clip) {
            return null;
        }

        return {
            clip,
            signature: [
                candidate.key,
                Math.round(clip.x),
                Math.round(clip.y),
                Math.round(clip.width),
                Math.round(clip.height),
                candidate.renderState
            ].join(':')
        };

        function collectFlowVisualCandidates() {
            const elements = Array.from(document.querySelectorAll('img, canvas, video'));
            return elements
                .map(describeCandidate)
                .filter(Boolean)
                .sort((a, b) => a.top - b.top);
        }

        function describeCandidate(element) {
            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            const visible = Math.max(rect.width, rect.height) >= 220 &&
                Math.min(rect.width, rect.height) >= 120 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none' &&
                rect.bottom > 0 &&
                rect.right > 0;

            if (!visible) {
                return null;
            }

            const tag = element.tagName.toLowerCase();
            const src = element.currentSrc || element.src || '';
            const intrinsicWidth = element.naturalWidth || element.videoWidth || element.width || 0;
            const intrinsicHeight = element.naturalHeight || element.videoHeight || element.height || 0;
            const ready = tag === 'img'
                ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256 && element.complete
                : tag === 'video'
                    ? Boolean(src) && intrinsicWidth >= 256 && intrinsicHeight >= 256 && element.readyState >= 2
                    : intrinsicWidth >= 256 && intrinsicHeight >= 256;

            if (!ready) {
                return null;
            }

            return {
                key: describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element),
                element,
                top: rect.top,
                renderState: `${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${src.slice(-48)}`
            };
        }

        function describeStableKey(tag, src, intrinsicWidth, intrinsicHeight, rect, element) {
            if (tag === 'canvas') {
                const parent = element.parentElement;
                const parentText = (parent?.innerText || parent?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                return `${tag}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}:${parentText}`;
            }

            return `${tag}:${src}:${intrinsicWidth}x${intrinsicHeight}:${Math.round(rect.width)}x${Math.round(rect.height)}`;
        }
    }, candidateKey).catch(() => null);
}

async function clickFirstVisibleRole(page, role, names) {
    for (const name of names) {
        const locator = page.getByRole(role, { name, exact: true }).first();
        if (await locator.isVisible().catch(() => false)) {
            await locator.click();
            return true;
        }

        const fuzzyLocator = page.getByRole(role, { name, exact: false }).first();
        if (await fuzzyLocator.isVisible().catch(() => false)) {
            await fuzzyLocator.click();
            return true;
        }
    }

    return false;
}

async function clickFirstVisibleText(page, texts) {
    for (const text of texts) {
        const locator = page.locator(`text="${text}"`).first();
        if (await locator.isVisible().catch(() => false)) {
            await locator.click();
            return true;
        }
    }

    return false;
}

async function clickFirstVisibleSelector(page, selectors) {
    for (const selector of selectors) {
        const locator = page.locator(selector).first();
        if (await locator.isVisible().catch(() => false)) {
            await locator.click();
            return true;
        }
    }

    return false;
}

async function clickFlowNewProject(page) {
    if (await clickFirstVisibleRole(page, 'button', ['New project', 'Create project', 'New Project', 'Create Project'])) {
        return true;
    }

    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const target = Array.from(document.querySelectorAll('button'))
            .find(button => isVisible(button) && /new project/i.test(button.innerText || button.textContent || ''));

        if (!target) {
            return false;
        }

        target.click();
        return true;
    }).catch(() => false);
}

async function clickFlowPrimaryCreate(page) {
    const clicked = await page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const buttons = Array.from(document.querySelectorAll('button')).filter(isVisible);
        const primary = buttons.find(button => /arrow_forward/i.test(button.innerText || button.textContent || ''));
        if (primary) {
            primary.click();
            return true;
        }

        const createButtons = buttons.filter(button => /\bcreate\b/i.test(button.innerText || button.textContent || ''));
        const fallback = createButtons[createButtons.length - 1];
        if (!fallback) {
            return false;
        }

        fallback.click();
        return true;
    }).catch(() => false);

    if (clicked) {
        return true;
    }

    const arrowCreate = page.locator('button').filter({ hasText: 'arrow_forward' }).first();
    if (await arrowCreate.isVisible().catch(() => false)) {
        await arrowCreate.click();
        return true;
    }

    const createButtons = page.locator('button').filter({ hasText: 'Create' });
    const count = await createButtons.count().catch(() => 0);
    if (count > 0) {
        await createButtons.nth(count - 1).click();
        return true;
    }

    return false;
}

function isFlowLoggedInUrl(url) {
    if (!url) {
        return false;
    }

    try {
        const parsedUrl = new URL(url);
        if (parsedUrl.hostname === 'accounts.google.com') {
            return false;
        }

        return parsedUrl.hostname === 'flow.google' ||
            parsedUrl.hostname.endsWith('.flow.google') ||
            (parsedUrl.hostname === 'labs.google' && parsedUrl.pathname.includes('/fx/tools/flow'));
    } catch (_error) {
        return false;
    }
}

async function closeFlowBrowser() {
    const context = flowContext;
    flowContext = null;
    flowPage = null;
    const browser = flowBrowser;
    flowBrowser = null;

    if (context) {
        await context.close().catch(() => {});
    }

    if (browser) {
        await browser.close().catch(() => {});
    }

    if (flowChromeProcess) {
        try {
            process.kill(flowChromeProcess.pid);
        } catch (_error) {
            // Ignore: the browser may already be closed.
        }

        flowChromeProcess = null;
    }
}

function ensureSessionDir() {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
}

function safeRemove(targetPath) {
    if (!fs.existsSync(targetPath)) {
        return;
    }

    fs.rmSync(targetPath, { recursive: true, force: true });
}

function getPreferredFlowUrl() {
    const savedUrl = readFlowLastUrl();
    return savedUrl || FLOW_URL;
}

async function ensureFlowChromeDebugEndpoint() {
    const existingEndpoint = await getChromeDebugWebSocketUrl();
    if (existingEndpoint) {
        return existingEndpoint;
    }

    const chromePath = findChromeExecutable();
    if (!chromePath) {
        throw new Error('Google Chrome was not found. Install Chrome or set CHROME_PATH in your environment.');
    }

    fs.mkdirSync(FLOW_CHROME_PROFILE_DIR, { recursive: true });

    flowChromeProcess = spawn(
        chromePath,
        [
            `--remote-debugging-port=${FLOW_REMOTE_DEBUG_PORT}`,
            `--user-data-dir=${FLOW_CHROME_PROFILE_DIR}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--new-window',
            FLOW_URL
        ],
        {
            detached: true,
            stdio: 'ignore'
        }
    );

    flowChromeProcess.unref();

    const startedEndpoint = await waitForChromeDebugWebSocketUrl();
    if (!startedEndpoint) {
        throw new Error('Chrome started, but the remote debugging endpoint did not come up.');
    }

    return startedEndpoint;
}

async function waitForChromeDebugWebSocketUrl() {
    const startedAt = Date.now();

    while (Date.now() - startedAt < 15000) {
        const wsEndpoint = await getChromeDebugWebSocketUrl();
        if (wsEndpoint) {
            return wsEndpoint;
        }

        await delay(500);
    }

    return null;
}

async function getChromeDebugWebSocketUrl() {
    try {
        const response = await fetch(`http://127.0.0.1:${FLOW_REMOTE_DEBUG_PORT}/json/version`);
        if (!response.ok) {
            return null;
        }

        const data = await response.json();
        return data.webSocketDebuggerUrl || null;
    } catch (_error) {
        return null;
    }
}

function findChromeExecutable() {
    const candidates = [
        process.env.CHROME_PATH,
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ].filter(Boolean);

    return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

function normalizeFlowModelLabel(value) {
    return typeof value === 'string'
        ? value
            .replace(/\barrow_drop_down\b/gi, '')
            .replace(/\bcrop_\d+_\d+\b/gi, '')
            .replace(/\bx[1-4]\b/gi, '')
            .replace(/^[^A-Za-z0-9]+/, '')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
}

function normalizeFlowCountLabel(value) {
    return typeof value === 'string' && /^x[1-4]$/i.test(value.trim())
        ? value.trim().toLowerCase().replace(/^x/, 'x')
        : '';
}

function parseFlowVersionCount(value) {
    const normalized = normalizeFlowCountLabel(value);
    const parsed = normalized ? Number(normalized.slice(1)) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeFlowAspectLabel(value) {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (normalized === 'landscape') {
        return 'Landscape';
    }
    if (normalized === 'portrait') {
        return 'Portrait';
    }
    return '';
}

function mapAspectRatioToFlowAspect(value) {
    switch (value) {
        case 'Landscape':
        case '16:9':
        case '3:2':
            return 'Landscape';
        case 'Portrait':
        case '9:16':
        case '2:3':
            return 'Portrait';
        default:
            return null;
    }
}

function uniqueStrings(values) {
    return Array.from(new Set((values || []).map(normalizeFlowModelLabel).filter(Boolean)));
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isFlowContextClosed() {
    try {
        return !flowContext || flowContext.pages() === null;
    } catch (_error) {
        return true;
    }
}

function readFlowLastUrl() {
    try {
        if (!fs.existsSync(FLOW_LAST_URL_PATH)) {
            return null;
        }

        const savedUrl = fs.readFileSync(FLOW_LAST_URL_PATH, 'utf8').trim();
        return isFlowLoggedInUrl(savedUrl) ? savedUrl : null;
    } catch (_error) {
        return null;
    }
}

function saveFlowLastUrl(url) {
    if (!isFlowProjectUrl(url)) {
        return;
    }

    fs.writeFileSync(FLOW_LAST_URL_PATH, url, 'utf8');
}

function isFlowProjectUrl(url) {
    if (!url) {
        return false;
    }

    try {
        const parsedUrl = new URL(url);
        return parsedUrl.hostname === 'labs.google' && /\/fx\/tools\/flow\/project\//.test(parsedUrl.pathname);
    } catch (_error) {
        return false;
    }
}

async function resolveVisibleFlowProjectUrl(page) {
    return page.evaluate(() => {
        const isVisible = element => {
            if (!element) {
                return false;
            }

            const rect = element.getBoundingClientRect();
            const style = window.getComputedStyle(element);
            return rect.width > 0 &&
                rect.height > 0 &&
                style.visibility !== 'hidden' &&
                style.display !== 'none';
        };

        const links = Array.from(document.querySelectorAll('a[href*="/fx/tools/flow/project/"]'))
            .filter(isVisible)
            .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);

        return links[0]?.href || null;
    }).catch(() => null);
}
