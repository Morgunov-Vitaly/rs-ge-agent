const { readSmallBusinessDraftPage } = require('./page-readers');
const { fieldsMatch, readEditorFields } = require('./page-writers');

function contractError(message, code = 'RSGE_PAGE_CONTRACT_CHANGED', cause) {
    const error = new Error(`RS.GE page contract changed: ${message}`);
    error.code = code;
    if (cause) error.cause = cause;
    return error;
}

// Opens the result tab and verifies the send control without clicking it.
async function inspectSmallBusinessSubmissionPage(page, preview, options = {}) {
    const timeout = options.timeout || 10000;
    const periodInput = page.locator('#control_0_m input.d_value');
    await periodInput.waitFor({ state: 'attached', timeout }).catch(() => {
        throw contractError('declaration period field was not found before submit');
    });
    const selectedPeriod = await periodInput.inputValue();
    if (selectedPeriod !== preview.period) {
        const error = new Error(
            `RS.GE opened period ${selectedPeriod || 'unknown'}, expected ${preview.period}. Submission is blocked.`
        );
        error.code = 'RSGE_UNEXPECTED_PERIOD';
        throw error;
    }

    const draftWindow = page.locator('.window_panel:visible').filter({
        has: page.locator('input[id$="_20"]')
    }).last();
    await draftWindow.waitFor({ state: 'visible', timeout }).catch(() => {
        throw contractError('saved declaration window was not open before submit');
    });
    if (!fieldsMatch(await readEditorFields(draftWindow), preview.fields)) {
        const error = new Error('RS.GE declaration values changed after preview. Submission is blocked.');
        error.code = 'RSGE_SUBMISSION_VALUES_MISMATCH';
        throw error;
    }

    const notice = page.locator('.ui-dialog:visible').filter({ hasText: /გაფრთხილება!/ }).last();
    let portalWarning = '';
    if (await notice.isVisible().catch(() => false)) {
        const noticeText = await notice.innerText();
        if (!/სამშენებლო მომსახურებას/.test(noticeText)) {
            throw contractError('unrecognized RS.GE warning before submit');
        }
        portalWarning = 'construction-services';
        await notice.locator('.ui-dialog-titlebar-close').click();
    }

    const resultTab = draftWindow.locator('li.ks_tab.result_tab');
    if (!/active_tab/.test(await resultTab.getAttribute('class') || '')) {
        const next = draftWindow.locator('li.next:visible');
        if (await next.count() !== 1 || /btn_disable/.test(await next.getAttribute('class') || '')) {
            throw contractError('result-tab navigation was not available');
        }
        await next.click();
    }
    await resultTab.waitFor({ state: 'visible', timeout }).catch(() => {
        throw contractError('declaration result tab did not open');
    });
    if (!/active_tab/.test(await resultTab.getAttribute('class') || '')) {
        throw contractError('declaration result tab did not become active');
    }

    const send = draftWindow.locator('li.send:visible');
    if (await send.count() !== 1 ||
        (await send.innerText()).trim() !== 'გადაგზავნა' ||
        /btn_disable/.test(await send.getAttribute('class') || '')) {
        throw contractError('unambiguous enabled final-send control was not found');
    }
    // The portal may recalculate values while switching tabs.
    if (!fieldsMatch(await readEditorFields(draftWindow), preview.fields)) {
        const error = new Error('RS.GE declaration values changed on the result tab. Submission is blocked.');
        error.code = 'RSGE_SUBMISSION_VALUES_MISMATCH';
        throw error;
    }
    const screenshotBuffer = await draftWindow.screenshot();
    const taxField = draftWindow.locator('input[id$="_26"]');
    const taxRow = taxField.locator('xpath=ancestor::tr[1]');
    const taxScreenshotBuffer = await (await taxRow.count() === 1 ? taxRow : taxField).screenshot();
    return { ready: true, screenshotBuffer, taxScreenshotBuffer, portalWarning, send };
}

async function submitSmallBusinessDeclarationPage(page, preview, options = {}) {
    const timeout = options.timeout || 10000;
    const inspected = await inspectSmallBusinessSubmissionPage(page, preview, { timeout });
    let submissionInitiated = false;
    let dialogFailure = null;
    let confirmationSeen = false;
    const dialogHandler = async (dialog) => {
        if (dialog.type() === 'confirm' && /გსურთ დეკლარაციის გადაგზავნა/.test(dialog.message())) {
            confirmationSeen = true;
            await dialog.accept();
            return;
        }
        dialogFailure = contractError('unexpected browser confirmation dialog during submit');
        await dialog.dismiss();
    };
    page.on('dialog', dialogHandler);

    try {
        submissionInitiated = true;
        await inspected.send.click();
        if (dialogFailure) throw dialogFailure;
        if (!confirmationSeen) throw contractError('expected final-send confirmation was not shown');
        await page.waitForFunction(() => (
            Array.from(document.querySelectorAll('#control_0_g3g td')).some((cell) => (
                cell.getClientRects().length > 0 &&
                /გაგზავნილ|გადაგზავნილ|sent/i.test(cell.innerText)
            ))
        ), undefined, { timeout });

        const declaration = await readSmallBusinessDraftPage(page, preview.period, { timeout });
        if (!/sent|გაგზავნილ|გადაგზავნილ/i.test(declaration.status || '')) {
            throw contractError('portal did not expose a Sent declaration after submit');
        }
        const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
        return { ...declaration, preSubmitScreenshotBuffer: inspected.screenshotBuffer, pdfBuffer };
    } catch (cause) {
        if (submissionInitiated) {
            throw contractError(
                'submission was initiated but its final status could not be proven; do not retry automatically',
                'RSGE_SUBMISSION_OUTCOME_UNKNOWN', cause
            );
        }
        throw cause;
    } finally {
        page.off('dialog', dialogHandler);
    }
}

module.exports = { inspectSmallBusinessSubmissionPage, submitSmallBusinessDeclarationPage };
