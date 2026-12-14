/**
 * services/playwright.js
 * Браузерная автоматизация портала налоговой службы Грузии (rs.ge).
 * Авторизация, обработка SMS 2FA, навигация к декларациям малого бизнеса.
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const logger = require('./logger');
const { config, assertConfig } = require('../config');
const {
    detectLoginState,
    readSmallBusinessDraftPage,
    readPayerCardTable
} = require('../connectors/rsge/page-readers');
const { writeSmallBusinessDraftPage } = require('../connectors/rsge/page-writers');
const { inspectSmallBusinessSubmissionPage, submitSmallBusinessDeclarationPage } = require('../connectors/rsge/page-submitters');

const SESSION_STORAGE_PATH = config.rsGe.sessionStoragePath;
const SCREENSHOTS_DIR = config.rsGe.screenshotsDir;
const LOGIN_URL = 'https://eservices.rs.ge/Login.aspx?redirect_url=http://eservices.rs.ge/Login.aspx';
const MAIN_PAGE_URL = 'https://eservices.rs.ge/MainPage.aspx';
const DECLARATIONS_URL = 'https://decl.rs.ge/decls.aspx';
const ACCOUNTING_URL = 'https://eservices.rs.ge/Accounting.aspx?tab=tabPayerCard';
const SMALL_BUSINESS_TAX_NAME = 'მცირე ბიზნესის საშემოსავლო გადასახადი';
const RS_MONTHS = {
    იან: 1,
    თებ: 2,
    მარ: 3,
    აპრ: 4,
    მაი: 5,
    ივნ: 6,
    ივლ: 7,
    აგვ: 8,
    სექ: 9,
    ოქტ: 10,
    ნოე: 11,
    დეკ: 12
};

function parseDeclarationGridCount(payload) {
    try {
        const decoded = typeof payload?.d === 'string'
            ? JSON.parse(payload.d)
            : payload;
        const countValue = decoded?.sums?.find((item) => item?.COUNT !== undefined)?.COUNT;
        if (countValue === null || countValue === undefined || countValue === '') return null;
        const count = Number(countValue);
        return Number.isFinite(count) && count >= 0 ? count : null;
    } catch {
        return null;
    }
}

function matchesDeclarationGridResponse(response, expectedPeriod, taxCode) {
    // expectedPeriod null matches any period (the portal's default one).
    const period = expectedPeriod === null ? null : /^(\d{2})\.(\d{4})$/.exec(expectedPeriod);
    if ((expectedPeriod !== null && !period) || !/^\d{1,3}$/.test(String(taxCode))) return false;

    const url = new URL(response.url());
    if (url.hostname !== 'decl.rs.ge' ||
        !url.pathname.endsWith('/sys_service.asmx/get_grid_s_data') ||
        response.request().method() !== 'POST' ||
        response.status() !== 200) return false;

    // Several grids send the same AJAX request while this page loads. Match
    // the selected tax category and period, not a neighbouring grid's COUNT.
    const body = response.request().postData() || '';
    const gridId = /['"]grid_id['"]\s*:\s*['"]?(\d+)/.exec(body)?.[1];
    const periodFilter = /\{[^{}]*['"]x_name['"]\s*:\s*['"]sag_periodi['"][^{}]*\}/.exec(body)?.[0];
    const taxFilter = /\{[^{}]*['"]x_name['"]\s*:\s*['"]gad_kod['"][^{}]*\}/.exec(body)?.[0];
    return gridId === '3' && Boolean(periodFilter && taxFilter &&
        (!period || new RegExp(`['"]value['"]\\s*:\\s*['"]${period[2]}${period[1]}['"]`).test(periodFilter)) &&
        new RegExp(`['"]value['"]\\s*:\\s*['"]${taxCode}['"]`).test(taxFilter));
}

function matchesSmallBusinessGridResponse(response, expectedPeriod) {
    return matchesDeclarationGridResponse(response, expectedPeriod, '58');
}

function declarationGridSignature(page) {
    return page.evaluate(() => Array.from(document.querySelectorAll('#control_0_g3g tr'))
        .filter((row) => row.getClientRects().length > 0 && row.querySelector('img[src$="view.png"]'))
        .map((row) => row.innerText.trim()).join('\n'));
}

async function waitForDeclarationGridRows(page, count, stage, staleSignature = null) {
    await page.locator('#control_0_g3g').waitFor({ state: 'attached', timeout: 10000 });
    await page.waitForFunction(({ expectedCount, stale }) => {
        const grid = document.querySelector('#control_0_g3g');
        if (!grid || !grid.classList.contains('end_out')) return false;
        // Rows of the previously shown period can stay for a moment with the
        // same row count; declaration numbers differ between periods.
        const rows = Array.from(grid.querySelectorAll('tr'))
            .filter((row) => row.getClientRects().length > 0 && row.querySelector('img[src$="view.png"]'))
            .map((row) => row.innerText.trim()).join('\n');
        if (stale && rows === stale) return false;
        const visibleViews = Array.from(grid.querySelectorAll('img[src$="view.png"]'))
            .filter((image) => image.getClientRects().length > 0).length;
        const configuredPageSize = Number(grid.querySelector('select')?.value || 20);
        const pageSize = Number.isInteger(configuredPageSize) && configuredPageSize > 0
            ? configuredPageSize : 20;
        return visibleViews === Math.min(expectedCount, pageSize);
    }, { expectedCount: count, stale: staleSignature }, { timeout: 10000 }).catch((cause) => {
        throw new Error(`${stage} grid did not show ${count} declaration rows`, { cause });
    });
}

if (!fs.existsSync(SCREENSHOTS_DIR)) {
    fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
}

/**
 * Запуск браузера с поддержкой headless и системного chromium
 */
async function launchBrowser(headless = true) {
    const launchOptions = {
        headless,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    };

    if (config.rsGe.chromiumExecutablePath) {
        launchOptions.executablePath = config.rsGe.chromiumExecutablePath;
    } else {
        // New Playwright versions prefer a separate headless-shell binary.
        // Reuse the installed full Chromium build when the shell is absent.
        const browserCandidates = [
            chromium.executablePath(),
            '/usr/bin/chromium',
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable'
        ];
        launchOptions.executablePath = browserCandidates.find((candidate) => fs.existsSync(candidate));
        if (!launchOptions.executablePath) delete launchOptions.executablePath;
    }

    return await chromium.launch(launchOptions);
}

/**
 * Создание контекста с возможностью переиспользования сохраненной сессии
 */
async function createBrowserContext(browser, useSavedSession = true) {
    let contextOptions = {
        viewport: { width: 1280, height: 800 },
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
    };

    if (useSavedSession && fs.existsSync(SESSION_STORAGE_PATH)) {
        try {
            contextOptions.storageState = SESSION_STORAGE_PATH;
            logger.info('Загружена сохраненная сессия из session_state.json');
        } catch (e) {
            logger.warn('Не удалось загрузить session_state.json:', e.message);
        }
    }

    return await browser.newContext(contextOptions);
}

async function saveRuntimeScreenshot(fileName, screenshotBuffer) {
    try {
        await fs.promises.writeFile(path.join(SCREENSHOTS_DIR, fileName), screenshotBuffer);
        return true;
    } catch (error) {
        // Скриншот — диагностический артефакт, а не результат операции.
        // Особенно важно не сообщать failure после уже выполненного DRAFT_WRITE.
        logger.warn(`Не удалось сохранить временный скриншот ${fileName}: ${error.code || error.name}`);
        return false;
    }
}

async function waitForLoginStep(page, timeout = 15000) {
    try {
        await Promise.any([
            page.locator('#smsText').waitFor({ state: 'visible', timeout }),
            page.waitForURL(
                (url) => !url.toString().toLowerCase().includes('login.aspx'),
                { timeout }
            )
        ]);
    } catch {
        // The page state below is more useful to the user than a selector timeout.
    }

    const state = await detectLoginState(page);
    if (state === 'credentials') {
        const error = new Error(
            'RS.GE оставил форму входа открытой и не показал поле SMS. Проверьте RS_USERNAME и RS_PASSWORD в .env, затем повторите попытку. Если вход через сайт работает, попробуйте позже: портал мог отклонить запрос.'
        );
        error.code = 'RSGE_SMS_NOT_SHOWN';
        throw error;
    }
    if (state !== 'sms' && page.url().toLowerCase().includes('login.aspx')) {
        const error = new Error('RS.GE не подтвердил вход и не показал поле SMS. Повторите попытку позже.');
        error.code = 'RSGE_LOGIN_UNCONFIRMED';
        throw error;
    }
    return state;
}

/**
 * Авторизация на eservices.rs.ge с точными селекторами (#username, #password, #btnLogin, #smsText)
 * @param {Function} onSmsRequired - callback: async (screenshotBuffer) => string (возвращает sms код)
 * @returns {Promise<{page, browser, context, isLoggedIn: boolean}>}
 */
async function loginToRsGe(onSmsRequired) {
    let browser;
    let context;
    let page;

    try {
        assertConfig(config, ['rsge']);

        browser = await launchBrowser(true);
        context = await createBrowserContext(browser);
        page = await context.newPage();

        logger.info('Открываем https://eservices.rs.ge/Login.aspx...');
        await page.goto(LOGIN_URL, {
            waitUntil: 'domcontentloaded',
            timeout: 60000
        });

        // Проверяем, авторизованы ли мы уже
        const currentUrl = page.url();
        if (!currentUrl.toLowerCase().includes('login.aspx')) {
            logger.info('Уже авторизованы по сохраненной сессии.');
            return { browser, context, page, isLoggedIn: true };
        }

        if (fs.existsSync(SESSION_STORAGE_PATH)) {
            logger.info('Сохраненная сессия RS.GE больше не действует. Повторяем вход в чистом контексте.');
            await context.close();
            context = await createBrowserContext(browser, false);
            page = await context.newPage();
            await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
        }

        logger.info('Вводим логин и пароль...');
        await page.locator('#username').fill(config.rsGe.username);
        await page.locator('#password').fill(config.rsGe.password);

        logger.info('Отправляем форму авторизации...');
        await page.locator('#btnLogin').click();

        // Ожидаем появления поля ввода SMS
        logger.info('Ожидаем подтверждения входа или появления SMS...');
        const loginStep = await waitForLoginStep(page);
        if (loginStep === 'authenticated') {
            await context.storageState({ path: SESSION_STORAGE_PATH });
            logger.info('Вход подтвержден без SMS, сессия сохранена.');
            return { browser, context, page, isLoggedIn: true };
        }
        logger.info('Поле ввода SMS (#smsText) появилось на экране.');

        const screenshotPath = path.join(SCREENSHOTS_DIR, 'login_step.png');
        const loginScreenshot = await page.screenshot({ fullPage: true });
        await fs.promises.writeFile(screenshotPath, loginScreenshot);

        if (!onSmsRequired) {
            throw new Error('Не задан обработчик получения SMS-кода');
        }

        const smsCode = await onSmsRequired(loginScreenshot);
        if (!smsCode) {
            throw new Error('SMS-код не был получен');
        }

        logger.info('SMS-код получен из пользовательского интерфейса, отправляем его на RS.GE...');
        await page.locator('#smsText').fill(String(smsCode).trim());
        await page.locator('#btnSmsLogin').click();

        logger.info('Ожидаем результат проверки SMS-кода...');
        await Promise.any([
            page.waitForURL(
                (url) => !url.toString().toLowerCase().includes('login.aspx'),
                { timeout: 20000 }
            ),
            page.locator('#smsText').waitFor({ state: 'hidden', timeout: 20000 })
        ]).catch(() => undefined);

        // Форма может скрываться на время postback, поэтому даем странице
        // закончить отрисовку ошибки или личного кабинета.
        await page.waitForTimeout(1200);
        const loginState = await detectLoginState(page);
        if (loginState !== 'authenticated') {
            const rejectedPath = path.join(SCREENSHOTS_DIR, 'sms_rejected.png');
            await page.screenshot({ path: rejectedPath, fullPage: true });
            throw new Error('RS.GE не принял SMS-код или срок его действия истек. Запустите /fill заново.');
        }

        const afterSmsPath = path.join(SCREENSHOTS_DIR, 'after_sms.png');
        await page.screenshot({ path: afterSmsPath, fullPage: true });

        await context.storageState({ path: SESSION_STORAGE_PATH });
        logger.info('Авторизация подтверждена, сессия сохранена в session_state.json');

        return { browser, context, page, isLoggedIn: true };
    } catch (err) {
        logger.error('Ошибка на этапе ожидания/ввода SMS:', err);
        if (page && !page.isClosed()) {
            const errPath = path.join(SCREENSHOTS_DIR, 'error_step.png');
            await page.screenshot({ path: errPath, fullPage: true }).catch(() => undefined);
        }
        if (browser) {
            await browser.close().catch(() => undefined);
        }
        throw err;
    }
}

// The list defaults to the latest period; older periods must be picked in the
// month/year popup, otherwise the grid request never carries expectedPeriod.
async function selectDeclarationListPeriod(page, expectedPeriod) {
    const [, month, year] = /^(\d{2})\.(\d{4})$/.exec(expectedPeriod);
    const periodValue = page.locator('.d_input:visible input.d_value').first();
    await periodValue.waitFor({ state: 'attached', timeout: 15000 });
    if (await periodValue.inputValue() === expectedPeriod) return;

    await page.locator('.d_input:visible .d_img').first().click();
    const popup = page.locator('.d_div.ks_popup:visible').first();
    await popup.waitFor({ state: 'visible', timeout: 10000 });
    const yearCell = popup.locator('td.y').filter({ hasText: new RegExp(`^${year}$`) });
    // The popup shows ten years; page towards the target year if needed.
    for (let step = 0; step < 10 && await yearCell.count() === 0; step += 1) {
        const firstYear = Number(await popup.locator('td.y').first().innerText());
        await popup.locator(Number(year) < firstYear ? 'td.py' : 'td.ny').click();
    }
    await yearCell.click();
    await popup.locator(`td.m[v="${Number(month)}"]`).click();
    await popup.locator('.d_ok_img').click();
    await page.waitForLoadState('networkidle', { timeout: 15000 });
    if (await periodValue.inputValue() !== expectedPeriod) {
        const error = new Error(`RS.GE declaration list period was not switched to ${expectedPeriod}`);
        error.code = 'RSGE_PAGE_CONTRACT_CHANGED';
        throw error;
    }
}

/**
 * Открывает существующий сохраненный черновик декларации малого бизнеса.
 * Функция ничего не изменяет и не отправляет на RS.GE.
 *
 * @param {import('playwright').Page} page
 * @param {number} year
 * @param {number} month 1-12
 * @returns {Promise<{
 *   exists: boolean,
 *   status?: string,
 *   fields?: Record<string, number>,
 *   screenshotBuffer?: Buffer
 * }>}
 */
async function openSmallBusinessDeclarationsOnce(page, expectedPeriod) {
    logger.info(`Открываем раздел деклараций за ${expectedPeriod}...`);
    await page.goto(MAIN_PAGE_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });

    if (page.url().toLowerCase().includes('login.aspx')) {
        throw new Error('Сессия RS.GE истекла. Запустите /fill и войдите заново.');
    }

    // Авторизация на decl.rs.ge устанавливается только при переходе через
    // карточку модуля на главной странице, прямой goto не переносит сессию.
    const declarationsModule = page
        .locator('.divModuleName')
        .filter({ hasText: /^დეკლარაციები$/ })
        .first();
    await declarationsModule.waitFor({ state: 'visible', timeout: 30000 });
    await declarationsModule.click();
    await page.waitForURL(DECLARATIONS_URL, { timeout: 30000 });

    await page.getByRole('tab', { name: 'ყოველთვიური' }).click({ timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 });

    // A click on an already selected category may not send a request. Switch
    // to another tax category first, then back, so the target grid is freshly
    // filtered by tax code and reporting period. The portal's refresh button
    // does not preserve these filters and must not be used here.
    const otherCategory = page.locator('td.acc_item[value="02"]:visible').first();
    await otherCategory.waitFor({ state: 'visible', timeout: 10000 });
    const otherTaxCode = await otherCategory.getAttribute('value');
    if (!/^\d{1,3}$/.test(otherTaxCode || '')) {
        throw new Error('RS.GE page contract changed: alternate tax category was not found');
    }
    const otherResponse = page.waitForResponse(
        // Each category keeps its own period filter, reset to the latest one.
        (response) => matchesDeclarationGridResponse(response, null, otherTaxCode),
        { timeout: 30000 }
    );
    await otherCategory.click();
    try {
        const otherCount = parseDeclarationGridCount(await (await otherResponse).json().catch(() => null));
        if (otherCount === null) throw new Error('RS.GE alternate grid response has no valid COUNT');
        await page.waitForLoadState('networkidle', { timeout: 15000 });
        await waitForDeclarationGridRows(page, otherCount, 'alternate');
    } catch (cause) {
        const error = new Error('RS.GE page contract changed: alternate grid did not finish loading');
        error.code = 'RSGE_PAGE_CONTRACT_CHANGED';
        error.cause = cause;
        throw error;
    }

    const category = page.getByRole('cell', { name: SMALL_BUSINESS_TAX_NAME });
    const defaultResponse = page.waitForResponse(
        (response) => matchesSmallBusinessGridResponse(response, null),
        { timeout: 30000 }
    );
    await category.click();
    await page.locator('td.acc_item.acc_sel_item[value="58"]')
        .waitFor({ state: 'visible', timeout: 10000 });
    try {
        let response = await defaultResponse;
        let staleSignature = null;
        if (!matchesSmallBusinessGridResponse(response, expectedPeriod)) {
            const defaultCount = parseDeclarationGridCount(await response.json().catch(() => null));
            if (defaultCount === null) throw new Error('RS.GE default grid response has no valid COUNT');
            await waitForDeclarationGridRows(page, defaultCount, 'default-period');
            staleSignature = await declarationGridSignature(page) || null;
            const periodResponse = page.waitForResponse(
                (candidate) => matchesSmallBusinessGridResponse(candidate, expectedPeriod),
                { timeout: 30000 }
            );
            await selectDeclarationListPeriod(page, expectedPeriod);
            response = await periodResponse;
        }
        const declarationCount = parseDeclarationGridCount(
            await response.json().catch(() => null)
        );
        if (declarationCount === null) {
            throw new Error('RS.GE declaration grid response has no valid COUNT');
        }
        await page.waitForLoadState('networkidle', { timeout: 15000 });
        await waitForDeclarationGridRows(page, declarationCount, 'small-business', staleSignature);
    } catch (cause) {
        const error = new Error('RS.GE page contract changed: declaration grid did not finish loading');
        error.code = 'RSGE_PAGE_CONTRACT_CHANGED';
        error.cause = cause;
        throw error;
    }
}

async function openSmallBusinessDeclarations(page, expectedPeriod) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            return await openSmallBusinessDeclarationsOnce(page, expectedPeriod);
        } catch (error) {
            if (error.code !== 'RSGE_PAGE_CONTRACT_CHANGED' || attempt === 3) throw error;
            logger.warn(`RS.GE показал незавершенную загрузку списка за ${expectedPeriod}; ` +
                `повторяем чтение (${attempt}/3).`);
        }
    }
}

async function openExistingSmallBusinessDraft(page, year, month) {
    const expectedPeriod = `${String(month).padStart(2, '0')}.${year}`;
    await openSmallBusinessDeclarations(page, expectedPeriod);

    const result = await readSmallBusinessDraftPage(page, expectedPeriod);
    if (!result.exists) {
        logger.info(`Сохраненный черновик за ${expectedPeriod} не найден.`);
        return result;
    }
    await saveRuntimeScreenshot('declaration_draft.png', result.screenshotBuffer);

    logger.info(`Декларация за ${expectedPeriod} открыта в режиме просмотра (статус: ${result.status}).`);
    return result;
}

/**
 * Создает и сохраняет черновик декларации. Финальная отправка декларации
 * не входит в контракт этой функции и технически здесь не реализована.
 */
async function createSmallBusinessDraft(page, preview) {
    await openSmallBusinessDeclarations(page, preview.period);
    const editor = await writeSmallBusinessDraftPage(page, preview);
    const result = await openExistingSmallBusinessDraft(page, preview.year, preview.month);
    if (!result.exists) {
        const error = new Error('RS.GE не подтвердил сохранение черновика после повторного чтения.');
        error.code = 'RSGE_DRAFT_OUTCOME_UNKNOWN';
        throw error;
    }
    await saveRuntimeScreenshot('declaration_draft_created.png', result.screenshotBuffer);
    logger.info(`Черновик за ${preview.period} сохранен и повторно проверен.`);
    return { ...result, editorScreenshotBuffer: editor.editorScreenshotBuffer };
}

async function updateSmallBusinessDraft(page, preview) {
    const editor = await writeSmallBusinessDraftPage(page, preview, { existing: true });
    const result = await openExistingSmallBusinessDraft(page, preview.year, preview.month);
    if (!result.exists) {
        const error = new Error('RS.GE не подтвердил обновление черновика после повторного чтения.');
        error.code = 'RSGE_DRAFT_OUTCOME_UNKNOWN';
        throw error;
    }
    await saveRuntimeScreenshot('declaration_draft_created.png', result.screenshotBuffer);
    logger.info(`Черновик за ${preview.period} обновлен и повторно проверен.`);
    return { ...result, editorScreenshotBuffer: editor.editorScreenshotBuffer };
}

/**
 * Executes the separately confirmed irreversible submit operation.
 * The final-submit selectors live only in page-submitters.js.
 */
async function submitSmallBusinessDeclaration(page, preview, options = {}) {
    const result = await submitSmallBusinessDeclarationPage(page, preview, options);
    await saveRuntimeScreenshot('declaration_submitted.png', result.screenshotBuffer);
    logger.info(`Декларация за ${preview.period} подтверждена в статусе Sent.`);
    return result;
}

async function inspectSmallBusinessSubmission(page, preview, options = {}) {
    const { ready, screenshotBuffer, taxScreenshotBuffer, portalWarning } =
        await inspectSmallBusinessSubmissionPage(page, preview, options);
    return { ready, screenshotBuffer, taxScreenshotBuffer, portalWarning };
}

function formatIsoDate(year, month, day) {
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() + 1 !== month ||
        parsed.getUTCDate() !== day
    ) {
        return '';
    }

    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseRsGeDate(value) {
    const match = String(value || '').trim().match(/^(\d{1,2})-([^\s-]+)-(\d{4})$/);
    if (!match) return '';

    const month = RS_MONTHS[match[2]];
    if (!month) return '';
    return formatIsoDate(Number(match[3]), month, Number(match[1]));
}

function parsePaymentOrderDate(description) {
    const match = String(description || '').match(/(?:^|[^\d])(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[^\d]|$)/);
    if (!match) return '';
    return formatIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
}

async function setRsGeDate(page, selector, date) {
    await page.locator(selector).waitFor({ state: 'attached', timeout: 10000 });
    await page.evaluate(({ dateSelector, day, month, year }) => {
        const widget = document.querySelector(dateSelector);
        const dayInput = widget.querySelector('.rsDateDay');
        const monthSelect = widget.querySelector('.rsDateMonth');
        const yearSelect = widget.querySelector('.rsDateYear');

        dayInput.value = String(day);
        monthSelect.value = String(month);
        yearSelect.value = String(year);
        dayInput.dispatchEvent(new Event('change', { bubbles: true }));
        monthSelect.dispatchEvent(new Event('change', { bubbles: true }));
        yearSelect.dispatchEvent(new Event('change', { bubbles: true }));
        widget.querySelector('.rsDateRefresh').click();
    }, {
        dateSelector: selector,
        day: date.getUTCDate(),
        month: date.getUTCMonth(),
        year: date.getUTCFullYear()
    });
}

function parsePayerCardRows(rows) {
    const operations = rows
        .filter((row) => row.length === 20 && row[0] && row[2])
        .map((row) => ({
            postedDate: parseRsGeDate(row[0]),
            taxType: row[1],
            description: row[2],
            effectiveDate: parseRsGeDate(row[3]),
            charged: Number(row[4]) || 0,
            paid: Number(row[8]) || 0,
            debt: Number(row[13]) || 0,
            overpayment: Number(row[18]) || 0
        }));

    const payments = operations
        .filter((operation) => operation.paid > 0)
        .map((operation) => ({
            paymentDate: parsePaymentOrderDate(operation.description) || operation.effectiveDate || operation.postedDate,
            postedDate: operation.postedDate,
            effectiveDate: operation.effectiveDate,
            amount: operation.paid,
            description: operation.description,
            reference: operation.description.match(/;\s*(\d+)\s*$/)?.[1] || ''
        }));

    const charges = operations
        .filter((operation) => operation.charged > 0)
        .map((operation) => ({
            postedDate: operation.postedDate,
            effectiveDate: operation.effectiveDate,
            amount: operation.charged,
            taxType: operation.taxType,
            description: operation.description
        }));

    const endingBalance = [...operations]
        .reverse()
        .find((operation) => operation.description.includes('ნაშთი პერიოდის ბოლოს'));

    return {
        payments,
        charges,
        balance: endingBalance
            ? { debt: endingBalance.debt, overpayment: endingBalance.overpayment }
            : null
    };
}

async function triggerPayerCardRefresh(page) {
    await page.evaluate(() => {
        if (typeof window.updateGrdPayerCard !== 'function') {
            throw new Error('RS.GE payer-card refresh function is unavailable');
        }
        window.updateGrdPayerCard();
    });
}

async function refreshPayerCardData(page, timeout = 30000) {
    const [response] = await Promise.all([
        page.waitForResponse(
            (candidate) => (
                candidate.url().endsWith('/WebServices/hsAccounting.ashx/GetPayerCards') &&
                candidate.request().method() === 'POST' &&
                candidate.status() === 200
            ),
            { timeout }
        ),
        triggerPayerCardRefresh(page)
    ]);
    await response.finished();
    // The legacy callback updates the grid only after parsing the response body.
    await page.waitForTimeout(750);
    return response;
}

function hasPayerCardData(parsed) {
    return Boolean(parsed.balance) || parsed.payments.length > 0 || parsed.charges.length > 0;
}

async function acknowledgePayerCardNotice(page) {
    const alert = page.locator('#rsAlert');
    if (!await alert.isVisible().catch(() => false)) return false;

    const alertText = (await alert.innerText()).replace(/\s+/g, ' ').trim();
    const isInformationNotice = alertText.includes('სერვისით სარგებლობისას ინფორმაციას იღებთ') &&
        alertText.includes('გავეცანი');
    if (!isInformationNotice) {
        throw new Error(`RS.GE не смог открыть личную карточку: ${alertText}`);
    }

    await alert.getByRole('button', { name: 'გავეცანი', exact: true }).click();
    await alert.waitFor({ state: 'hidden', timeout: 10000 });
    logger.info('Информационное уведомление личной карточки RS.GE подтверждено.');
    return true;
}

/**
 * Читает личную карточку налогоплательщика за указанные календарные годы.
 * Функция только читает данные и ничего не изменяет на RS.GE.
 *
 * @param {import('playwright').Page} page
 * @param {{years?: number[]}} options
 */
async function getPaymentHistory(page, options = {}) {
    const currentYear = new Date().getFullYear();
    const years = [...new Set(options.years || [currentYear])]
        .map(Number)
        .filter((year) => Number.isInteger(year) && year >= 2016 && year <= currentYear)
        .sort((left, right) => left - right);

    if (years.length === 0) years.push(currentYear);

    logger.info(`Открываем личную карточку RS.GE за годы: ${years.join(', ')}...`);
    await page.goto(ACCOUNTING_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });

    if (page.url().toLowerCase().includes('login.aspx')) {
        throw new Error('Сессия RS.GE истекла. Запустите команду повторно и войдите заново.');
    }

    // Вкладки старого ASP.NET-интерфейса получают обработчики после
    // DOMContentLoaded. Ранний click визуально проходит, но панель не меняется.
    await page.waitForLoadState('load', { timeout: 30000 });
    await page.waitForFunction(
        () => typeof window.updateGrdPayerCard === 'function',
        undefined,
        { timeout: 30000 }
    );
    await page.locator('#tabPayerCard.tab_active').waitFor({ state: 'visible', timeout: 30000 });
    await acknowledgePayerCardNotice(page);
    await page.locator('#drpPayerCardType select').waitFor({ state: 'attached', timeout: 30000 });
    await page.locator('#drpPayerCardType select').selectOption('2', { force: true });
    await page.locator('#drpPayerCardCategory select').selectOption('0', { force: true });

    const allPayments = [];
    const allCharges = [];
    let latestBalance = null;

    for (const year of years) {
        const endDate = year === currentYear
            ? new Date()
            : new Date(Date.UTC(year, 11, 31));

        await setRsGeDate(page, '#dpPayerCardStart', new Date(Date.UTC(year, 0, 1)));
        await setRsGeDate(page, '#dpPayerCardEnd', endDate);

        let parsed;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            // The legacy page can render a hidden duplicate of the visual button.
            // Invoke its own read-only refresh function instead of clicking a
            // presentation element whose visibility changes between layouts.
            await refreshPayerCardData(page);

            const alert = page.locator('#rsAlert');
            if (await alert.isVisible().catch(() => false)) {
                const alertText = (await alert.innerText()).replace(/\s+/g, ' ').trim();
                throw new Error(`RS.GE не смог загрузить личную карточку за ${year} год: ${alertText}`);
            }

            const pageSize = page.locator('#rsGrid_grdPayerCard select.rsGridMaxRows');
            if (await pageSize.count()) {
                const gridText = await page.locator('#rsGrid_grdPayerCard').innerText();
                const totalRows = Number(gridText.match(/(\d+)\s*ჩანაწერი/)?.[1] || 0);
                // RS.GE hides the native select behind a custom pager widget.
                // force still dispatches the native input/change events expected by
                // the grid while avoiding a click on the hidden presentation control.
                await pageSize.selectOption('300', { force: true });
                if (totalRows > 10) {
                    await page.waitForFunction(
                        ({ selector, expectedRows }) => (
                            Array.from(document.querySelectorAll(`${selector} tr`))
                                .filter((row) => row.querySelectorAll('td').length === 20)
                                .length >= expectedRows
                        ),
                        { selector: '#rsGrid_grdPayerCard', expectedRows: totalRows },
                        { timeout: 10000 }
                    );
                }
            }

            const rows = await readPayerCardTable(page);
            parsed = parsePayerCardRows(rows);
            if (hasPayerCardData(parsed) || attempt === 2) break;

            logger.warn(`RS.GE вернул пустую карточку за ${year} год; повторяем чтение один раз.`);
        }

        allPayments.push(...parsed.payments);
        allCharges.push(...parsed.charges);
        if (year === years.at(-1)) latestBalance = parsed.balance;
    }

    logger.info(`RS.GE: найдено платежей ${allPayments.length}, начислений ${allCharges.length}.`);
    return {
        years,
        payments: allPayments,
        charges: allCharges,
        balance: latestBalance
    };
}

module.exports = {
    ACCOUNTING_URL,
    acknowledgePayerCardNotice,
    loginToRsGe,
    openExistingSmallBusinessDraft,
    createSmallBusinessDraft,
    updateSmallBusinessDraft,
    submitSmallBusinessDeclaration,
    inspectSmallBusinessSubmission,
    getPaymentHistory,
    parseRsGeDate,
    parsePaymentOrderDate,
    parsePayerCardRows,
    parseDeclarationGridCount,
    matchesSmallBusinessGridResponse,
    refreshPayerCardData,
    triggerPayerCardRefresh,
    launchBrowser,
    createBrowserContext,
    waitForLoginStep
};
