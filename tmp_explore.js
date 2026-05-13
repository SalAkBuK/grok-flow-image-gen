const { chromium } = require('playwright');
const fs = require('fs');

async function run() {
    const cookiesText = process.argv[2];
    if (!cookiesText) {
        console.error("No cookies provided.");
        return;
    }
    const cookies = JSON.parse(cookiesText);

    const pwCookies = cookies.map(c => {
        let sameSiteValue = c.sameSite;
        if (sameSiteValue === 'no_restriction') sameSiteValue = 'None';
        if (sameSiteValue && ['strict', 'lax', 'none'].includes(sameSiteValue.toLowerCase())) {
            sameSiteValue = sameSiteValue.charAt(0).toUpperCase() + sameSiteValue.slice(1).toLowerCase();
        } else {
            sameSiteValue = undefined;
        }

        return {
            name: c.name,
            value: c.value,
            domain: c.domain || '.grok.com',
            path: c.path || '/',
            secure: c.secure,
            httpOnly: c.httpOnly,
            sameSite: sameSiteValue,
            expires: c.expirationDate
        };
    });

    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    await context.addCookies(pwCookies);
    const page = await context.newPage();

    console.log("Navigating to imagine...");
    await page.goto('https://grok.com/imagine', { waitUntil: 'domcontentloaded' });

    console.log("Waiting for input...");
    await page.waitForTimeout(5000); // Wait for UI to settle

    // Dump all buttons texts
    const buttons = await page.evaluate(() => {
        return Array.from(document.querySelectorAll('button')).map(b => ({
            text: b.innerText,
            ariaLabel: b.getAttribute('aria-label'),
            className: b.className
        }));
    });

    fs.writeFileSync('buttons.json', JSON.stringify(buttons, null, 2));
    await page.screenshot({ path: 'bottom-bar.png' });

    // Attempt to find the aspect ratio button. In the screenshot, it shows a button with text "2:3" or "1:1" next to "Image" / "Video"
    // Let's just dump the HTML of the main container.
    const html = await page.content();
    fs.writeFileSync('page-dump.html', html);

    await browser.close();
    console.log("Done");
}

run().catch(console.error);
