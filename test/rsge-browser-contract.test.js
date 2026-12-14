const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
    detectLoginState,
    readSmallBusinessDraftPage,
    readPayerCardTable
} = require('../connectors/rsge/page-readers');
const { writeSmallBusinessDraftPage } = require('../connectors/rsge/page-writers');
const { inspectSmallBusinessSubmissionPage, submitSmallBusinessDeclarationPage } = require('../connectors/rsge/page-submitters');
const {
    ACCOUNTING_URL,
    acknowledgePayerCardNotice,
    launchBrowser,
    matchesSmallBusinessGridResponse,
    parseDeclarationGridCount,
    parsePayerCardRows,
    refreshPayerCardData,
    waitForLoginStep
} = require('../services/playwright');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'rsge');
let browser;

test('opens the payer-card tab directly instead of relying on a legacy tab click', () => {
    assert.match(ACCOUNTING_URL, /[?&]tab=tabPayerCard(?:&|$)/);
    assert.doesNotMatch(ACCOUNTING_URL, /tabComparisoAct/);
});

test('reads the expected declaration count from the RS.GE grid response', () => {
    assert.equal(parseDeclarationGridCount({ d: '{"sums":[{"COUNT":1}]}' }), 1);
    assert.equal(parseDeclarationGridCount({ d: '{"sums":[{"COUNT":0}]}' }), 0);
    assert.equal(parseDeclarationGridCount({ d: '{"sums":[{"COUNT":null}]}' }), null);
    assert.equal(parseDeclarationGridCount({ d: 'unexpected' }), null);
});

test('matches only the selected small-business declaration grid response', () => {
    const response = (gridId, period, status = 200, taxCode = '58') => ({
        url: () => 'https://decl.rs.ge/sys_service.asmx/get_grid_s_data',
        status: () => status,
        request: () => ({
            method: () => 'POST',
            postData: () => `{'grid_id': ${gridId}, 'filters': [` +
                `{'x_name':'gad_kod','value':'${taxCode}'},` +
                `{'x_name':'sag_periodi','value':'${period}'}]}`
        })
    });

    assert.equal(matchesSmallBusinessGridResponse(response(2, '202611'), '11.2026'), false);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202610'), '11.2026'), false);
    assert.equal(matchesSmallBusinessGridResponse(response(35, '202611'), '11.2026'), false);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202611', 200, '57'), '11.2026'), false);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202611', 500), '11.2026'), false);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202611'), '11.2026'), true);
    // null accepts the portal's default period but still checks grid and tax code.
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202610'), null), true);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202610', 200, '57'), null), false);
    assert.equal(matchesSmallBusinessGridResponse(response(3, '202610'), undefined), false);
});

async function withFixture(name, callback) {
    const page = await browser.newPage();
    try {
        const html = await fs.promises.readFile(path.join(FIXTURES_DIR, name), 'utf8');
        await page.setContent(html, { waitUntil: 'domcontentloaded' });
        return await callback(page);
    } finally {
        await page.close();
    }
}

test.before(async () => {
    browser = await launchBrowser(true);
});

test.after(async () => {
    await browser?.close();
});

test('recognizes credentials, SMS and authenticated login states', async () => {
    await withFixture('login-credentials.html', async (page) => {
        assert.equal(await detectLoginState(page), 'credentials');
    });
    await withFixture('login-sms.html', async (page) => {
        assert.equal(await detectLoginState(page), 'sms');
    });
    const page = await browser.newPage();
    try {
        await page.setContent('<main>Authenticated fixture</main>');
        assert.equal(await detectLoginState(page), 'authenticated');
    } finally {
        await page.close();
    }
});

test('login step explains when RS.GE leaves the credentials form open', async () => {
    await withFixture('login-credentials.html', async (page) => {
        await assert.rejects(
            waitForLoginStep(page, 50),
            ({ code, message }) => code === 'RSGE_SMS_NOT_SHOWN' && /не показал поле SMS/.test(message)
        );
    });
    await withFixture('login-sms.html', async (page) => {
        assert.equal(await waitForLoginStep(page, 50), 'sms');
    });
});

test('does not treat the hidden RS.GE template row as a declaration', async () => {
    await withFixture('declarations-empty.html', async (page) => {
        assert.deepEqual(
            await readSmallBusinessDraftPage(page, '10.2026'),
            { exists: false }
        );
    });
});

test('reads a visible saved declaration and its numeric fields', async () => {
    await withFixture('declarations-draft.html', async (page) => {
        const result = await readSmallBusinessDraftPage(page, '10.2026');
        assert.equal(result.exists, true);
        assert.equal(result.status, 'Сохранен');
        assert.equal(result.fields[15], 12000.5);
        assert.equal(result.fields[20], 2000.5);
        assert.equal(result.fields[26], 20.01);
        assert.ok(Buffer.isBuffer(result.screenshotBuffer));
        assert.ok(result.screenshotBuffer.length > 0);
    });
});

test('recognizes the current Georgian sent status used by RS.GE', async () => {
    await withFixture('declarations-sent.html', async (page) => {
        const result = await readSmallBusinessDraftPage(page, '10.2026');
        assert.equal(result.exists, true);
        assert.equal(result.status, 'Sent');
        assert.equal(result.fields[15], 71617.04);
        assert.equal(result.fields[20], 7277.76);
        assert.equal(result.fields[26], 72.78);
        assert.deepEqual(result.metadata, {
            assessmentGel: 72.78,
            reductionGel: 0,
            declarationNumber: 'fixture-declaration-number',
            registrationNumber: 'fixture-registration',
            submittedAt: '17.11.2026 21:16',
            createdAt: '17.11.2026 21:10'
        });
    });
});

test('submits an unchanged draft through the explicit confirmation and proves Sent', async () => {
    await withFixture('declarations-draft-submit.html', async (page) => {
        const draft = await readSmallBusinessDraftPage(page, '10.2026');
        const preview = {
            period: '10.2026',
            fields: { ...draft.fields }
        };
        const result = await submitSmallBusinessDeclarationPage(page, preview);

        assert.equal(await page.evaluate(() => window.__submitted), true);
        assert.equal(await page.evaluate(() => window.__submitClicks), 1);
        assert.equal(result.status, 'Sent');
        assert.equal(result.fields[20], 2000.5);
        assert.ok(Buffer.isBuffer(result.screenshotBuffer));
        assert.ok(Buffer.isBuffer(result.pdfBuffer));
    });
});

test('submission preflight opens result tab without sending', async () => {
    await withFixture('declarations-draft-submit.html', async (page) => {
        const draft = await readSmallBusinessDraftPage(page, '10.2026');
        const inspection = await inspectSmallBusinessSubmissionPage(page, {
            period: '10.2026', fields: { ...draft.fields }
        });
        assert.equal(inspection.ready, true);
        assert.ok(Buffer.isBuffer(inspection.screenshotBuffer));
        assert.ok(Buffer.isBuffer(inspection.taxScreenshotBuffer));
        assert.equal(await page.evaluate(() => window.__nextClicks), 1);
        assert.equal(await page.evaluate(() => window.__submitClicks), 0);
        assert.equal(await page.evaluate(() => window.__submitted), false);
    });
});

test('blocks submit when portal values differ from the confirmed preview', async () => {
    await withFixture('declarations-draft-submit.html', async (page) => {
        const draft = await readSmallBusinessDraftPage(page, '10.2026');
        await assert.rejects(
            submitSmallBusinessDeclarationPage(page, {
                period: '10.2026',
                fields: { ...draft.fields, 20: 9999 }
            }),
            ({ code }) => code === 'RSGE_SUBMISSION_VALUES_MISMATCH'
        );
        assert.equal(await page.evaluate(() => window.__submitClicks), 0);
        assert.equal(await page.evaluate(() => window.__submitted), false);
    });
});

test('creates a saved draft without clicking the final submit control', async () => {
    await withFixture('declarations-new.html', async (page) => {
        const preview = {
            period: '10.2026',
            fields: {
                15: 12000.5,
                16: 1,
                17: 2000.5,
                18: 0,
                19: 0,
                20: 2000.5,
                21: 0,
                26: 20.01
            }
        };
        const write = await writeSmallBusinessDraftPage(page, preview);
        const result = await readSmallBusinessDraftPage(page, '10.2026');

        assert.equal(result.exists, true);
        assert.equal(result.status, 'Сохранен');
        assert.equal(result.fields[20], 2000.5);
        assert.equal(result.fields[26], 20.01);
        assert.ok(Buffer.isBuffer(write.editorScreenshotBuffer));
        assert.equal(await page.evaluate(() => window.__saved), true);
        assert.equal(await page.evaluate(() => window.__submitted), false);
    });
});

test('does not save a draft when RS.GE autofill differs from preview', async () => {
    await withFixture('declarations-new.html', async (page) => {
        const preview = {
            period: '10.2026',
            fields: {
                15: 99999,
                16: 1,
                17: 2000.5,
                18: 0,
                19: 0,
                20: 2000.5,
                21: 0,
                26: 20.01
            }
        };
        await assert.rejects(
            writeSmallBusinessDraftPage(page, preview, { timeout: 200 }),
            ({ code }) => code === 'RSGE_DRAFT_VALUES_MISMATCH'
        );
        assert.equal(await page.evaluate(() => window.__saved), false);
        assert.equal(await page.locator('#control_0_g3g img[src$="view.png"]:visible').count(), 1);
        assert.equal(await page.evaluate(() => window.__submitted), false);
    });
});

test('updates an existing zero draft without creating a second declaration', async () => {
    await withFixture('declarations-new.html', async (page) => {
        await page.locator('#control_0_new').click();
        await page.locator('.ui-dialog-titlebar-close').click();
        const before = await readSmallBusinessDraftPage(page, '10.2026');
        assert.equal(before.fields[20], 0);

        const preview = {
            period: '10.2026',
            fields: { 15: 12000.5, 16: 1, 17: 2000.5, 18: 0, 19: 0,
                20: 2000.5, 21: 0, 26: 20.01 }
        };
        await writeSmallBusinessDraftPage(page, preview, { existing: true });
        const after = await readSmallBusinessDraftPage(page, '10.2026');

        assert.equal(await page.locator('#control_0_g3g img[src$="view.png"]:visible').count(), 1);
        assert.equal(after.fields[20], 2000.5);
        assert.equal(after.fields[26], 20.01);
        assert.equal(await page.evaluate(() => window.__saved), true);
        assert.equal(await page.evaluate(() => window.__submitted), false);
    });
});

test('fails safely on an unexpected period or unknown declaration DOM', async () => {
    await withFixture('declarations-empty.html', async (page) => {
        await assert.rejects(
            readSmallBusinessDraftPage(page, '09.2026'),
            ({ code }) => code === 'RSGE_UNEXPECTED_PERIOD'
        );
    });

    const page = await browser.newPage();
    try {
        await page.setContent('<main>Unknown RS.GE markup</main>');
        await assert.rejects(
            readSmallBusinessDraftPage(page, '10.2026', { timeout: 100 }),
            ({ code }) => code === 'RSGE_PAGE_CONTRACT_CHANGED'
        );
    } finally {
        await page.close();
    }
});

test('reads and parses sanitized payer-card rows', async () => {
    await withFixture('payer-card.html', async (page) => {
        assert.equal(await acknowledgePayerCardNotice(page), true);
        assert.equal(await page.locator('#rsAlert').isVisible(), false);

        await page.route('**/WebServices/hsAccounting.ashx/GetPayerCards', (route) => (
            route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
        ));
        await refreshPayerCardData(page, 1000);
        assert.equal(await page.locator('body').getAttribute('data-refresh-triggered'), 'yes');
        await page.locator('#rsGrid_grdPayerCard select.rsGridMaxRows').selectOption(
            '300',
            { force: true }
        );
        assert.equal(await page.locator('body').getAttribute('data-page-size'), '300');

        const rows = await readPayerCardTable(page);
        const parsed = parsePayerCardRows(rows);

        assert.equal(parsed.payments.length, 1);
        assert.equal(parsed.payments[0].paymentDate, '2026-11-17');
        assert.equal(parsed.payments[0].amount, 73);
        assert.equal(parsed.charges.length, 1);
        assert.equal(parsed.charges[0].amount, 72.78);
        assert.deepEqual(parsed.balance, { debt: 0, overpayment: 5.5 });
    });
});
