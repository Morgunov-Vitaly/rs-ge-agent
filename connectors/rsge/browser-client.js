const playwright = require('../../services/playwright');

function createRsGeBrowserClient(page) {
    if (!page) throw new Error('RS.GE browser client требует активную Playwright page');

    return Object.freeze({
        getPaymentHistory: (options) => playwright.getPaymentHistory(page, options),
        openExistingSmallBusinessDraft: (year, month) => (
            playwright.openExistingSmallBusinessDraft(page, year, month)
        ),
        createSmallBusinessDraft: (preview, options) => (
            playwright.createSmallBusinessDraft(page, preview, options)
        ),
        updateSmallBusinessDraft: (preview, options) => (
            playwright.updateSmallBusinessDraft(page, preview, options)
        ),
        submitSmallBusinessDeclaration: (preview, options) => (
            playwright.submitSmallBusinessDeclaration(page, preview, options)
        ),
        verifySubmittedSmallBusinessDeclaration: async (year, month) => {
            const declaration = await playwright.openExistingSmallBusinessDraft(page, year, month);
            return declaration.exists
                ? { ...declaration, pdfBuffer: await page.pdf({ format: 'A4', printBackground: true }) }
                : declaration;
        },
        inspectSmallBusinessSubmission: (preview, options) => (
            playwright.inspectSmallBusinessSubmission(page, preview, options)
        )
    });
}

module.exports = { createRsGeBrowserClient };
