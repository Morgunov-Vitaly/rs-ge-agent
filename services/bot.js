/**
 * services/bot.js
 * Основной модуль Telegram-бота: интерфейс пользователя, команды,
 * пошаговый диалог добавления дохода, ввод SMS прямо в чат и запуск Playwright.
 */

const { Telegraf, Markup } = require('telegraf');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const logger = require('./logger');
const nbg = require('./nbg');
const rules = require('./rules');
const playwright = require('./playwright');
const { config, assertConfig } = require('../config');
const { createIncomeRepository } = require('../connectors/income-repository');
const { createRsGeBrowserClient } = require('../connectors/rsge/browser-client');
const { executePaymentReconciliation } = require('../workflows/payment-reconciliation');
const { executeAccountCheck } = require('../workflows/account-check');
const {
    buildPaymentReconciliationPreview,
    formatPaymentReconciliationPreview
} = require('../workflows/payment-reconciliation-sync');
const { executeDeclarationReview } = require('../workflows/declaration-review');
const {
    buildDeclarationDraftPreview,
    getDeclarationPreviewFingerprint,
    createDraftIdempotencyKey
} = require('../workflows/declaration-draft');
const {
    buildDeclarationSubmissionPreview,
    createSubmissionIdempotencyKey,
    getSubmissionPreviewFingerprint
} = require('../workflows/declaration-submit');
const { executeModuleAction } = require('../core/action-contract');
const smallBusinessModule = require('../modules/small-business/manifest');
const { getPreviousReportPeriod } = require('../domain/reporting-period');

assertConfig(config, ['telegram', 'submission']);
const BOT_TOKEN = config.telegram.token;
const ALLOWED_CHAT_ID = config.telegram.allowedChatId;
const recordsRepository = createIncomeRepository();
const storageLabel = recordsRepository.driver === 'sqlite' ? 'локальный журнал' : 'Google Sheets';
const storageLocation = recordsRepository.driver === 'sqlite' ? 'локальный журнал' : 'Google Таблицу';

// Долгие браузерные операции запускаются в фоне, поэтому Telegram handler
// не должен ждать SMS-код и блокировать получение следующих update.
const bot = new Telegraf(BOT_TOKEN, {
    handlerTimeout: 60000
});

// Состояние сессий пользователей
const sessionState = {
    fillInProgress: false,
    fillChatId: null,
    activeOperation: null,
    waitingForSms: false,
    smsResolver: null,
    smsRejecter: null,
    smsChatId: null,
    smsTimeout: null,
    draftConfirmation: null,
    submissionConfirmation: null,
    reconciliationConfirmation: null,
    incomeWizard: {}
};

const SMS_WAIT_TIMEOUT_MS = 5 * 60 * 1000;
const DRAFT_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;
const SUBMISSION_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;
const RECONCILIATION_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RECONCILIATION_REFRESHES = 2;

function createFlowError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function clearSmsWaitState() {
    if (sessionState.smsTimeout) {
        clearTimeout(sessionState.smsTimeout);
    }
    sessionState.waitingForSms = false;
    sessionState.smsResolver = null;
    sessionState.smsRejecter = null;
    sessionState.smsChatId = null;
    sessionState.smsTimeout = null;
}

function resolveSmsCode(chatId, code) {
    if (!sessionState.waitingForSms || sessionState.smsChatId !== chatId || !sessionState.smsResolver) {
        return false;
    }

    const resolve = sessionState.smsResolver;
    clearSmsWaitState();
    resolve(code);
    return true;
}

function rejectSmsWait(chatId, error) {
    if (!sessionState.waitingForSms || sessionState.smsChatId !== chatId || !sessionState.smsRejecter) {
        return false;
    }

    const reject = sessionState.smsRejecter;
    clearSmsWaitState();
    reject(error);
    return true;
}

async function requestSmsCode(ctx, screenshotBuffer) {
    if (sessionState.waitingForSms) {
        throw createFlowError('Бот уже ожидает SMS-код для другой операции.', 'SMS_ALREADY_PENDING');
    }

    const smsPromise = new Promise((resolve, reject) => {
        sessionState.waitingForSms = true;
        sessionState.smsResolver = resolve;
        sessionState.smsRejecter = reject;
        sessionState.smsChatId = ctx.chat.id;
        sessionState.smsTimeout = setTimeout(() => {
            rejectSmsWait(
                ctx.chat.id,
                createFlowError('Время ожидания SMS-кода истекло. Запустите команду заново.', 'SMS_TIMEOUT')
            );
        }, SMS_WAIT_TIMEOUT_MS);
    });

    try {
        await ctx.replyWithPhoto({ source: screenshotBuffer }, {
            caption: '📲 На ваш телефон отправлен SMS-код от RS.GE!\n\nОтправьте код сюда одним сообщением. Ожидание — 5 минут.'
        });
    } catch (error) {
        rejectSmsWait(ctx.chat.id, error);
        throw error;
    }

    return smsPromise;
}

function clearDraftConfirmation() {
    if (sessionState.draftConfirmation?.timeout) {
        clearTimeout(sessionState.draftConfirmation.timeout);
    }
    sessionState.draftConfirmation = null;
}

function settleDraftConfirmation(chatId, token, error) {
    const pending = sessionState.draftConfirmation;
    if (!pending || pending.chatId !== chatId || pending.token !== token) return false;

    clearDraftConfirmation();
    if (error) pending.reject(error);
    else pending.resolve(true);
    return true;
}

function cancelDraftConfirmation(chatId, error) {
    const pending = sessionState.draftConfirmation;
    if (!pending || pending.chatId !== chatId) return false;
    return settleDraftConfirmation(chatId, pending.token, error);
}

function formatDeclarationPreview(preview, existingDraft = null) {
    const warningText = preview.warnings.length
        ? `\n\n⚠️ ${preview.warnings.join('\n⚠️ ')}`
        : '';
    const currentText = existingDraft
        ? `\n\nСейчас на RS.GE: графа 20 — ${existingDraft.fields[20].toFixed(2)} GEL, ` +
            `графа 26 — ${existingDraft.fields[26].toFixed(2)} GEL.`
        : '';
    return (
        `🧾 PREVIEW черновика за ${preview.period}\n\n` +
        `Класс риска: DRAFT_WRITE\n` +
        `Графа 15 — нарастающий доход: ${preview.fields[15].toFixed(2)} GEL\n` +
        `Графа 16 — ставка: ${preview.fields[16].toFixed(0)}%\n` +
        `Графа 17 — доход за месяц: ${preview.fields[17].toFixed(2)} GEL\n` +
        `Графы 18, 19, 21: 0.00 GEL\n` +
        `Графа 20 — безналичный доход: ${preview.fields[20].toFixed(2)} GEL\n` +
        `Графа 26 — налог: ${preview.fields[26].toFixed(2)} GEL` +
        currentText +
        warningText +
        (existingDraft
            ? '\n\nПодтверждение обновит сохраненный черновик. Декларация НЕ будет отправлена.'
            : '\n\nПодтверждение только создаст и сохранит черновик. Декларация НЕ будет отправлена.')
    );
}

async function requestDraftConfirmation(ctx, preview, existingDraft = null) {
    if (sessionState.draftConfirmation) {
        throw createFlowError(
            'Уже ожидается подтверждение другой операции.',
            'DRAFT_CONFIRMATION_ALREADY_PENDING'
        );
    }

    const token = crypto.randomUUID();
    const confirmationPromise = new Promise((resolve, reject) => {
        sessionState.draftConfirmation = {
            chatId: ctx.chat.id,
            token,
            resolve,
            reject,
            timeout: setTimeout(() => {
                settleDraftConfirmation(
                    ctx.chat.id,
                    token,
                    createFlowError(
                        'Время подтверждения истекло. Запустите /fill заново.',
                        'DRAFT_CONFIRMATION_TIMEOUT'
                    )
                );
            }, DRAFT_CONFIRMATION_TIMEOUT_MS)
        };
    });

    try {
        await ctx.reply(
            formatDeclarationPreview(preview, existingDraft),
            Markup.inlineKeyboard([
                [Markup.button.callback(existingDraft ? '🟢 Обновить черновик' : '🟢 Создать и сохранить черновик', `draft_confirm:${token}`)],
                [Markup.button.callback('🔴 Отмена', `draft_cancel:${token}`)]
            ])
        );
    } catch (error) {
        clearDraftConfirmation();
        throw error;
    }

    return confirmationPromise;
}

function clearSubmissionConfirmation() {
    if (sessionState.submissionConfirmation?.timeout) {
        clearTimeout(sessionState.submissionConfirmation.timeout);
    }
    sessionState.submissionConfirmation = null;
}

function settleSubmissionConfirmation(chatId, token, error) {
    const pending = sessionState.submissionConfirmation;
    if (!pending || pending.chatId !== chatId || pending.token !== token) return false;

    clearSubmissionConfirmation();
    if (error) pending.reject(error);
    else pending.resolve(true);
    return true;
}

function cancelSubmissionConfirmation(chatId, error) {
    const pending = sessionState.submissionConfirmation;
    if (!pending || pending.chatId !== chatId) return false;
    return settleSubmissionConfirmation(chatId, pending.token, error);
}

function formatSubmissionPreview(preview) {
    return (
        `⚠️ ФИНАЛЬНАЯ ОТПРАВКА за ${preview.period}\n\n` +
        'Класс риска: IRREVERSIBLE\n' +
        `Доход за месяц: ${preview.fields[20].toFixed(2)} GEL\n` +
        `Доход с начала года: ${preview.fields[15].toFixed(2)} GEL\n` +
        `Ставка: ${preview.fields[16].toFixed(0)}%\n` +
        `Налог: ${preview.fields[26].toFixed(2)} GEL\n` +
        `Текущий статус RS.GE: ${preview.sourceStatus}\n\n` +
        'После подтверждения декларация будет отправлена на RS.GE. ' +
        'Это действие нельзя отменить.'
    );
}

async function requestSubmissionConfirmation(ctx, preview) {
    if (sessionState.submissionConfirmation) {
        throw createFlowError(
            'Уже ожидается подтверждение финальной отправки.',
            'SUBMISSION_CONFIRMATION_ALREADY_PENDING'
        );
    }

    const token = crypto.randomUUID();
    const confirmationPromise = new Promise((resolve, reject) => {
        sessionState.submissionConfirmation = {
            chatId: ctx.chat.id,
            token,
            resolve,
            reject,
            timeout: setTimeout(() => {
                settleSubmissionConfirmation(
                    ctx.chat.id,
                    token,
                    createFlowError(
                        'Время подтверждения истекло. Запустите /submit заново.',
                        'SUBMISSION_CONFIRMATION_TIMEOUT'
                    )
                );
            }, SUBMISSION_CONFIRMATION_TIMEOUT_MS)
        };
    });

    try {
        await ctx.reply(
            formatSubmissionPreview(preview),
            Markup.inlineKeyboard([
                [Markup.button.callback(
                    `🔴 БЕЗВОЗВРАТНО отправить ${preview.period}`,
                    `submit_confirm:${token}`
                )],
                [Markup.button.callback('⚪️ Отмена', `submit_cancel:${token}`)]
            ])
        );
    } catch (error) {
        clearSubmissionConfirmation();
        throw error;
    }

    return confirmationPromise;
}

function clearReconciliationConfirmation() {
    if (sessionState.reconciliationConfirmation?.timeout) {
        clearTimeout(sessionState.reconciliationConfirmation.timeout);
    }
    sessionState.reconciliationConfirmation = null;
}

function settleReconciliationConfirmation(chatId, token, error) {
    const pending = sessionState.reconciliationConfirmation;
    if (!pending || pending.chatId !== chatId || pending.token !== token) return false;

    clearReconciliationConfirmation();
    if (error) pending.reject(error);
    else pending.resolve(true);
    return true;
}

function cancelReconciliationConfirmation(chatId, error) {
    const pending = sessionState.reconciliationConfirmation;
    if (!pending || pending.chatId !== chatId) return false;
    return settleReconciliationConfirmation(chatId, pending.token, error);
}

async function requestReconciliationConfirmation(ctx, preview) {
    if (sessionState.reconciliationConfirmation) {
        throw createFlowError(
            'Уже ожидается подтверждение другой синхронизации.',
            'RECONCILIATION_CONFIRMATION_ALREADY_PENDING'
        );
    }

    const token = crypto.randomUUID();
    const confirmationPromise = new Promise((resolve, reject) => {
        sessionState.reconciliationConfirmation = {
            chatId: ctx.chat.id,
            token,
            resolve,
            reject,
            timeout: setTimeout(() => {
                settleReconciliationConfirmation(
                    ctx.chat.id,
                    token,
                    createFlowError(
                        'Время подтверждения истекло. Запустите /reconcile заново.',
                        'RECONCILIATION_CONFIRMATION_TIMEOUT'
                    )
                );
            }, RECONCILIATION_CONFIRMATION_TIMEOUT_MS)
        };
    });

    try {
        await ctx.reply(
            formatPaymentReconciliationPreview(preview, recordsRepository.driver),
            Markup.inlineKeyboard([
                [Markup.button.callback(
                    `🟢 Применить: ${preview.summary.rowsToUpdate} обновить, ` +
                    `${preview.summary.portalRowsToInsert} добавить`,
                    `reconcile_confirm:${token}`
                )],
                [Markup.button.callback('🔴 Отмена', `reconcile_cancel:${token}`)]
            ])
        );
    } catch (error) {
        clearReconciliationConfirmation();
        throw error;
    }

    return confirmationPromise;
}

async function runFillFlow(ctx) {
    let result;

    try {
        const now = new Date();
        let reportYear = now.getFullYear();
        let reportMonth = now.getMonth();
        if (reportMonth < 1) {
            reportMonth = 12;
            reportYear -= 1;
        }

        const periodInfo = rules.checkSubmissionPeriod(reportYear, reportMonth, now);
        if (!periodInfo.canSubmit) {
            throw new Error(periodInfo.message);
        }

        result = await playwright.loginToRsGe((screenshotBuffer) => requestSmsCode(ctx, screenshotBuffer));

        await ctx.reply('🎉 Успешный вход в личный кабинет rs.ge!');

        const review = await executeDeclarationReview({
            recordsRepository,
            rsGeClient: createRsGeBrowserClient(result.page),
            year: reportYear,
            month: reportMonth
        });
        const { summary, yearSummary, draft, comparison: draftComparison } = review;

        const updateExisting = review.exists && !draftComparison.valuesMatch &&
            draft.status === 'Сохранен';
        if (!review.exists || updateExisting) {
            const preview = buildDeclarationDraftPreview({
                year: reportYear,
                month: reportMonth,
                summary,
                yearSummary
            });
            const previewFingerprint = getDeclarationPreviewFingerprint(preview);
            const idempotencyKey = createDraftIdempotencyKey(preview);

            await requestDraftConfirmation(ctx, preview, updateExisting ? draft : null);
            await ctx.reply('⏳ Подтверждение получено. Сохраняю черновик и проверяю его значения...');

            const creation = await executeModuleAction(
                smallBusinessModule,
                'create-declaration-draft',
                {
                    recordsRepository,
                    rsGeClient: createRsGeBrowserClient(result.page),
                    year: reportYear,
                    month: reportMonth,
                    previewFingerprint
                },
                { confirmed: true, idempotencyKey }
            );
            const outcome = creation.created
                ? '✅ Черновик создан и сохранен на RS.GE.'
                : creation.updated
                    ? '✅ Черновик обновлен и сохранен на RS.GE.'
                    : '✅ Такой же черновик уже существует; повторная запись не выполнялась.';
            const submitHint = config.rsGe.enableSubmission
                ? 'Декларация НЕ отправлена. После ручной проверки запустите /submit.'
                : 'Декларация НЕ отправлена. Финальная отправка заблокирована флагом безопасности.';
            await ctx.replyWithPhoto(
                { source: creation.draft.screenshotBuffer },
                {
                    caption:
                        `${outcome}\n` +
                        `Период: ${preview.period}\n` +
                        `Графа 15: ${creation.draft.fields[15].toFixed(2)} GEL\n` +
                        `Графа 20: ${creation.draft.fields[20].toFixed(2)} GEL\n` +
                        `Графа 26: ${creation.draft.fields[26].toFixed(2)} GEL\n\n` +
                        submitHint
                }
            );
            return;
        }

        const comparison = draftComparison.valuesMatch
            ? `✅ Данные совпадают с ${storageLabel}.`
            : `⚠️ Данные черновика отличаются от ${storageLabel}. Не отправляйте декларацию до проверки.`;
        const statusComparison = draftComparison.statusMismatch
            ? '⚠️ В журнале указано «подана», но на RS.GE найдена сохраненная, не отправленная декларация.'
            : '';
        const paymentInfo = summary.isPaid
            ? `Оплата по журналу: ${summary.paymentDate}`
            : 'Оплата по журналу не отмечена';

        const declarationSent = draftComparison.rsStatusIsSent;
        const declarationLabel = declarationSent ? 'Декларация' : 'Черновик';
        const finalState = declarationSent
            ? 'Декларация уже отправлена; данные RS.GE не изменялись.'
            : 'Форма открыта только для просмотра и не отправлена.';
        const caption =
            `${declarationLabel} за ${String(reportMonth).padStart(2, '0')}.${reportYear}\n` +
            `Статус RS.GE: ${draft.status || 'сохранен'}\n` +
            `Статус журнала: ${summary.status}\n` +
            `${paymentInfo}\n` +
            `Графа 15: ${draft.fields[15].toFixed(2)} GEL\n` +
            `Графа 20: ${draft.fields[20].toFixed(2)} GEL\n` +
            `Графа 26: ${draft.fields[26].toFixed(2)} GEL\n` +
            `${comparison}\n` +
            `${statusComparison ? `${statusComparison}\n` : ''}` +
            `\n${finalState}`;

        await ctx.replyWithPhoto(
            { source: draft.screenshotBuffer },
            { caption }
        );
    } catch (err) {
        logger.error('Ошибка при запуске /fill:', err);

        if (err.code !== 'USER_CANCELLED') {
            await ctx.reply(`❌ Ошибка подготовки декларации: ${err.message}`);
            const errPath = path.join(config.rsGe.screenshotsDir, 'error_step.png');
            if (fs.existsSync(errPath)) {
                await ctx.replyWithPhoto({ source: errPath });
            }
        }
    } finally {
        if (sessionState.smsChatId === ctx.chat.id) {
            clearSmsWaitState();
        }
        if (sessionState.draftConfirmation?.chatId === ctx.chat.id) {
            clearDraftConfirmation();
        }
        if (result && result.browser) {
            await result.browser.close().catch((err) => {
                logger.warn('Не удалось закрыть браузер:', err.message);
            });
        }
        sessionState.fillInProgress = false;
        sessionState.fillChatId = null;
        sessionState.activeOperation = null;
    }
}

async function replyLongText(ctx, text) {
    const maxLength = 3900;
    const lines = text.split('\n');
    let chunk = '';

    for (const line of lines) {
        const next = chunk ? `${chunk}\n${line}` : line;
        if (next.length > maxLength && chunk) {
            await ctx.reply(chunk);
            chunk = line;
        } else {
            chunk = next;
        }
    }

    if (chunk) await ctx.reply(chunk);
}

async function runSubmissionFlow(ctx) {
    let loginResult;

    try {
        if (!config.rsGe.enableSubmission) {
            throw createFlowError(
                'Финальная отправка пока заблокирована флагом безопасности.',
                'SUBMISSION_DISABLED'
            );
        }

        const { year, month } = getPreviousReportPeriod();
        const periodInfo = rules.checkSubmissionPeriod(year, month, new Date());
        if (!periodInfo.canSubmit) throw new Error(periodInfo.message);

        loginResult = await playwright.loginToRsGe(
            (screenshotBuffer) => requestSmsCode(ctx, screenshotBuffer)
        );
        await ctx.reply('🎉 Вход выполнен. Проверяю черновик перед финальной отправкой...');

        const rsGeClient = createRsGeBrowserClient(loginResult.page);
        const review = await executeDeclarationReview({
            recordsRepository,
            rsGeClient,
            year,
            month
        });
        if (!review.exists) {
            throw createFlowError(
                'Сначала создайте и проверьте черновик через /fill.',
                'DECLARATION_DRAFT_NOT_FOUND'
            );
        }
        if (review.comparison.rsStatusIsSent) {
            await ctx.reply(
                `✅ Декларация за ${String(month).padStart(2, '0')}.${year} уже имеет статус Sent. ` +
                'Повторная отправка не выполнялась.'
            );
            return;
        }

        const preview = buildDeclarationSubmissionPreview({
            year,
            month,
            summary: review.summary,
            yearSummary: review.yearSummary,
            draft: review.draft
        });
        const previewFingerprint = getSubmissionPreviewFingerprint(preview);
        const idempotencyKey = createSubmissionIdempotencyKey(preview);

        await requestSubmissionConfirmation(ctx, preview);
        await ctx.reply(
            '⏳ Подтверждение получено. Повторно сверяю суммы и статус перед отправкой...'
        );

        const result = await executeModuleAction(
            smallBusinessModule,
            'submit-declaration',
            {
                recordsRepository,
                rsGeClient,
                year,
                month,
                previewFingerprint
            },
            { confirmed: true, idempotencyKey }
        );

        if (result.alreadySent) {
            await ctx.reply('✅ RS.GE уже показывает Sent. Повторный клик не выполнялся.');
            return;
        }

        await ctx.replyWithPhoto(
            { source: result.declaration.screenshotBuffer },
            {
                caption:
                    `✅ Декларация за ${preview.period} отправлена.\n` +
                    `Статус RS.GE: ${result.declaration.status}\n` +
                    `Доход: ${preview.fields[20].toFixed(2)} GEL\n` +
                    `Налог: ${preview.fields[26].toFixed(2)} GEL\n\n` +
                    'Screenshot, PDF и SHA-256 сохранены в evidence-хранилище. ' +
                    (recordsRepository.driver === 'sqlite' ? 'Локальный журнал на этом шаге не изменялся.' : 'Google Sheets на этом шаге не изменялась.')
            }
        );
        await ctx.replyWithDocument({
            source: result.declaration.pdfBuffer,
            filename: `rs-ge-declaration-${year}-${String(month).padStart(2, '0')}.pdf`
        });
    } catch (err) {
        logger.error('Ошибка при запуске /submit:', err);
        if (err.code !== 'USER_CANCELLED') {
            const prefix = err.code === 'RSGE_SUBMISSION_OUTCOME_UNKNOWN' ||
                String(err.code || '').startsWith('SUBMISSION_SUCCEEDED_')
                ? '⚠️ Не повторяйте отправку. '
                : '❌ ';
            await ctx.reply(`${prefix}${err.message}`);
        }
    } finally {
        if (sessionState.smsChatId === ctx.chat.id) clearSmsWaitState();
        if (sessionState.submissionConfirmation?.chatId === ctx.chat.id) {
            clearSubmissionConfirmation();
        }
        if (loginResult?.browser) {
            await loginResult.browser.close().catch((err) => {
                logger.warn('Не удалось закрыть браузер:', err.message);
            });
        }
        sessionState.fillInProgress = false;
        sessionState.fillChatId = null;
        sessionState.activeOperation = null;
    }
}

async function runPaymentsFlow(ctx) {
    let loginResult;

    try {
        const { year, month } = getPreviousReportPeriod();
        loginResult = await playwright.loginToRsGe(
            (screenshotBuffer) => requestSmsCode(ctx, screenshotBuffer)
        );

        await ctx.reply(
            `🎉 Вход выполнен. Проверяю декларацию, оплату и задолженность за ` +
            `${String(month).padStart(2, '0')}.${year}, затем сверяю историю платежей...`
        );
        const result = await executeAccountCheck({
            recordsRepository,
            rsGeClient: createRsGeBrowserClient(loginResult.page),
            year,
            month
        });

        await replyLongText(ctx, result.report);
        if (result.needsReconciliation) {
            await ctx.reply(
                `Записать найденные расхождения в ${storageLabel}?`,
                Markup.inlineKeyboard([
                    [Markup.button.callback('🧩 Записать расхождения', 'offer_reconcile')]
                ])
            );
        }
    } catch (err) {
        logger.error('Ошибка при запуске /payments:', err);
        if (err.code !== 'USER_CANCELLED') {
            await ctx.reply(`❌ Ошибка проверки налогового статуса: ${err.message}`);
        }
    } finally {
        if (sessionState.smsChatId === ctx.chat.id) {
            clearSmsWaitState();
        }
        if (loginResult?.browser) {
            await loginResult.browser.close().catch((err) => {
                logger.warn('Не удалось закрыть браузер:', err.message);
            });
        }
        sessionState.fillInProgress = false;
        sessionState.fillChatId = null;
        sessionState.activeOperation = null;
    }
}

async function runReconciliationFlow(ctx) {
    let loginResult;

    try {
        loginResult = await playwright.loginToRsGe(
            (screenshotBuffer) => requestSmsCode(ctx, screenshotBuffer)
        );
        await ctx.reply(`🎉 Вход выполнен. Готовлю preview сверки RS.GE и ${storageLabel}...`);

        const rsGeClient = createRsGeBrowserClient(loginResult.page);
        const reconciliationResult = await executePaymentReconciliation({
            recordsRepository,
            rsGeClient
        });
        await replyLongText(ctx, reconciliationResult.report);

        let preview = buildPaymentReconciliationPreview({
            records: reconciliationResult.records,
            reconciliation: reconciliationResult.reconciliation
        });
        if (
            preview.summary.rowsToUpdate === 0 &&
            preview.summary.portalRowsToInsert === 0
        ) {
            await ctx.reply(
                `✅ Данные сверки в ${storageLabel} уже актуальны. Повторная запись не требуется.`
            );
            return;
        }
        let result;
        for (let refreshCount = 0; ; refreshCount += 1) {
            await requestReconciliationConfirmation(ctx, preview);
            await ctx.reply('⏳ Подтверждение получено. Повторно проверяю данные перед записью...');

            try {
                result = await executeModuleAction(
                    smallBusinessModule,
                    'sync-payment-reconciliation',
                    {
                        recordsRepository,
                        rsGeClient,
                        previewFingerprint: preview.fingerprint
                    },
                    {
                        confirmed: true,
                        idempotencyKey: preview.idempotencyKey
                    }
                );
                break;
            } catch (error) {
                if (
                    error.code !== 'PAYMENT_RECONCILIATION_STALE' ||
                    !error.refreshedPreview ||
                    refreshCount >= MAX_RECONCILIATION_REFRESHES
                ) {
                    throw error;
                }

                preview = error.refreshedPreview;
                await ctx.reply(
                    `⚠️ RS.GE или ${storageLabel} вернули обновлённые данные. ` +
                    'Ничего не записано. Проверьте новый preview и подтвердите его повторно.'
                );
            }
        }
        await ctx.reply(
            `✅ Сверка записана в ${storageLabel}.\n` +
            `Дополнено существующих строк: ${result.writeResult.updatedRows}.\n` +
            `Добавлено несопоставленных платежей RS.GE: ${result.writeResult.insertedRows}.\n` +
            (recordsRepository.driver === 'sheets' ? 'Исходные колонки A–I не изменялись.' : 'Исходные доходы не изменялись.')
        );
    } catch (err) {
        logger.error('Ошибка при запуске /reconcile:', err);
        if (err.code !== 'USER_CANCELLED') {
            await ctx.reply(`❌ Ошибка синхронизации сверки: ${err.message}`);
        }
    } finally {
        if (sessionState.smsChatId === ctx.chat.id) {
            clearSmsWaitState();
        }
        if (sessionState.reconciliationConfirmation?.chatId === ctx.chat.id) {
            clearReconciliationConfirmation();
        }
        if (loginResult?.browser) {
            await loginResult.browser.close().catch((err) => {
                logger.warn('Не удалось закрыть браузер:', err.message);
            });
        }
        sessionState.fillInProgress = false;
        sessionState.fillChatId = null;
        sessionState.activeOperation = null;
    }
}

async function startReconciliationFlow(ctx) {
    if (sessionState.fillInProgress) {
        return ctx.reply('⏳ Операция с RS.GE уже запущена. Завершите её или нажмите /cancel.');
    }

    sessionState.fillInProgress = true;
    sessionState.fillChatId = ctx.chat.id;
    sessionState.activeOperation = 'reconcile';
    await ctx.reply(
        '🧩 Готовлю расхождения для записи. Сначала будет показан preview; ' +
        `до подтверждения ${storageLabel} не изменяется.`
    );

    setImmediate(() => {
        runReconciliationFlow(ctx).catch((err) => {
            logger.error('Фоновый процесс /reconcile завершился с ошибкой:', err);
        });
    });
}

// Middleware: доступ только для владельца бота
bot.use(async (ctx, next) => {
    if (ALLOWED_CHAT_ID && ctx.chat && ctx.chat.id !== ALLOWED_CHAT_ID) {
        return ctx.reply('⛔ Доступ запрещен. Этот бот настроен на приватное использование владельцем.');
    }
    return next();
});

bot.catch(async (err, ctx) => {
    logger.error('Необработанная ошибка Telegram update:', err);
    try {
        await ctx.reply('❌ Внутренняя ошибка бота. Попробуйте повторить действие.');
    } catch (replyError) {
        logger.warn('Не удалось отправить сообщение об ошибке:', replyError.message);
    }
});

// Главная клавиатура
function getMainMenu() {
    const rows = [
        ['➕ Добавить доход', '📊 Статус за месяц'],
        ['📝 Подготовить декларацию', '💳 Оплатить налог'],
        ['🔍 Проверить оплаты'],
        ['❓ Помощь']
    ];
    if (config.rsGe.enableSubmission) {
        rows.splice(2, 0, ['📨 Отправить декларацию']);
    }
    return Markup.keyboard(rows).resize();
}

// Клавиатура отмены мастера
function getCancelKeyboard() {
    return Markup.keyboard([['❌ Отмена']]).resize();
}

// Клавиатура выбора валюты
function getCurrencyKeyboard() {
    return Markup.keyboard([
        ['USD', 'EUR', 'GEL'],
        ['RUB', '❌ Отмена']
    ]).resize();
}

// /start
bot.start(async (ctx) => {
    const submissionMenuText = config.rsGe.enableSubmission
        ? `• 📨 *Отправить декларацию* — отдельно подтверждаемая финальная отправка\n`
        : '';
    const welcome = `👋 Привет! Я твой налоговый агент по Грузии (ИП, малый бизнес 1%).\n\n` +
        `Выбери нужное действие в меню снизу:\n\n` +
        `• ➕ *Добавить доход* — пошаговый ввод нового поступления (сумма, валюта, дата)\n` +
        `• 📊 *Статус за месяц* — сводка из учета, налог 1% и сроки\n` +
        `• 📝 *Подготовить декларацию* — preview и подтверждаемое сохранение черновика на rs.ge\n` +
        submissionMenuText +
        `• 💳 *Оплатить налог* — ссылка и реквизиты Казначейства\n` +
        `• 🔍 *Проверить оплаты* — единая проверка декларации, платежей, задолженности и истории RS.GE\n\n` +
        `💡 Также можно быстро отправить строку вида: \`15.10 2500 USD\``;

    await ctx.replyWithMarkdown(welcome, getMainMenu());
});

// Кнопка "➕ Добавить доход" или команда /add
bot.hears(['➕ Добавить доход', '/add'], async (ctx) => {
    const userId = ctx.from.id;
    sessionState.incomeWizard[userId] = { step: 'amount', data: {} };

    await ctx.reply(
        '💰 *Шаг 1 из 4: Введите сумму дохода*\n\n' +
        'Например: `2500` или `1500.50`',
        { parse_mode: 'Markdown', ...getCancelKeyboard() }
    );
});

// Отмена любого активного действия
bot.hears(['❌ Отмена', '/cancel'], async (ctx) => {
    const userId = ctx.from.id;
    delete sessionState.incomeWizard[userId];
    rejectSmsWait(
        ctx.chat.id,
        createFlowError('Авторизация отменена пользователем.', 'USER_CANCELLED')
    );
    cancelDraftConfirmation(
        ctx.chat.id,
        createFlowError('Создание черновика отменено пользователем.', 'USER_CANCELLED')
    );
    cancelSubmissionConfirmation(
        ctx.chat.id,
        createFlowError('Финальная отправка отменена пользователем.', 'USER_CANCELLED')
    );
    cancelReconciliationConfirmation(
        ctx.chat.id,
        createFlowError('Синхронизация сверки отменена пользователем.', 'USER_CANCELLED')
    );
    await ctx.reply('Действие отменено.', getMainMenu());
});

// /help или кнопка "Помощь"
bot.hears(['❓ Помощь', '/help'], async (ctx) => {
    const submissionHelp = config.rsGe.enableSubmission
        ? `\n\n4. *📨 Отправить декларацию (/submit)*\n` +
            `Повторно сверяет черновик и после отдельного IRREVERSIBLE-подтверждения отправляет его на RS.GE.`
        : '';
    const helpText = `📖 *Как пользоваться ботом:*\n\n` +
        `1. *➕ Добавить доход (/add)*\n` +
        `Пошаговый мастер запросит сумму, валюту (USD/EUR/GEL), дату поступления и назначение. Бот сам обратится к Нацбанку Грузии (NBG), пересчитает сумму в лари по курсу на этот день и добавит запись в ${storageLocation}.\n\n` +
        `2. *📊 Статус за месяц (/status)*\n` +
        `Показывает доходы из таблицы, налог 1% и подсказывает, когда открыто окно подачи.\n\n` +
        `3. *📝 Подготовить декларацию (/fill)*\n` +
        `Бот входит на rs.ge, показывает preview и только после отдельного подтверждения сохраняет черновик.` +
        submissionHelp + `\n\n` +
        `${config.rsGe.enableSubmission ? '5' : '4'}. *💳 Оплатить налог (/pay)*\n` +
        `Ссылка на официальный шлюз rs.ge и реквизиты Казначейства (101001000).\n\n` +
        `${config.rsGe.enableSubmission ? '6' : '5'}. *🔍 Проверить оплаты (/payments)*\n` +
        `Одним входом проверяет декларацию за последний период, фактическую оплату, задолженность и всю историю платежей. ` +
        `Если появились новые расхождения, бот предложит записать их в журнал после отдельного подтверждения.`;

    await ctx.replyWithMarkdown(helpText);
});

// /status или кнопка "📊 Статус за месяц"
bot.hears(['📊 Статус за месяц', '/status'], async (ctx) => {
    await ctx.reply(`⏳ Запрашиваю данные из ${storageLabel}...`);

    try {
        const now = new Date();
        const curYear = now.getFullYear();
        const curMonth = now.getMonth() + 1;

        let reportYear = curYear;
        let reportMonth = curMonth - 1;
        if (reportMonth < 1) {
            reportMonth = 12;
            reportYear -= 1;
        }

        const periodInfo = rules.checkSubmissionPeriod(reportYear, reportMonth, now);
        const reportSummary = await recordsRepository.getMonthlySummary(reportYear, reportMonth);
        const yearSummary = await recordsRepository.getYearlySummary(reportYear, reportMonth);
        const curSummary = await recordsRepository.getMonthlySummary(curYear, curMonth);
        const paymentStatus = reportSummary.isPaid
            ? `оплачен ${reportSummary.paymentDate}`
            : 'оплата не отмечена';

        let msg = `📅 *Отчетный период: ${String(reportMonth).padStart(2, '0')}.${reportYear}*\n\n` +
            `• Записей в журнале: ${reportSummary.recordsCount}\n` +
            `• Доход: *${reportSummary.totalIncomeGel.toFixed(2)} GEL*\n` +
            `• Налог по журналу: *${reportSummary.totalTaxGel.toFixed(2)} GEL*\n` +
            `• Статус: _${reportSummary.status}_\n` +
            `• Оплата: _${paymentStatus}_\n` +
            `• Доход с начала ${reportYear} года: *${yearSummary.totalIncomeGel.toFixed(2)} GEL*\n\n` +
            `🗓 *Календарь подачи:*\n${periodInfo.message}\n\n` +
            `📈 *Текущий месяц (${String(curMonth).padStart(2, '0')}.${curYear}):*\n` +
            `• Доход: ${curSummary.totalIncomeGel.toFixed(2)} GEL (налог по журналу: ${curSummary.totalTaxGel.toFixed(2)} GEL)`;

        await ctx.replyWithMarkdown(msg);
    } catch (err) {
        logger.error('Ошибка в /status:', err);
        await ctx.reply(`❌ Ошибка получения статуса: ${err.message}`);
    }
});

// /pay или кнопка "💳 Оплатить налог"
bot.hears(['💳 Оплатить налог', '/pay'], async (ctx) => {
    try {
        const now = new Date();
        let reportYear = now.getFullYear();
        let reportMonth = now.getMonth();
        if (reportMonth < 1) {
            reportMonth = 12;
            reportYear -= 1;
        }

        const reportSummary = await recordsRepository.getMonthlySummary(reportYear, reportMonth);
        const details = rules.getPaymentDetails('', reportSummary.totalTaxGel);
        if (reportSummary.isPaid) {
            return ctx.reply(
                `✅ Налог за ${String(reportMonth).padStart(2, '0')}.${reportYear} уже отмечен оплаченным ` +
                `${reportSummary.paymentDate}. Повторную оплату не формирую.\n` +
                `Сумма по журналу: ${reportSummary.totalTaxGel.toFixed(2)} GEL.`,
                Markup.inlineKeyboard([[Markup.button.url('📒 Открыть личную карточку RS.GE', details.paymentUrl)]])
            );
        }

        await ctx.reply(details.instructions, Markup.inlineKeyboard([
            [Markup.button.url('📒 Личная карточка RS.GE', details.paymentUrl)]
        ]));
    } catch (err) {
        await ctx.reply(`❌ Ошибка получения реквизитов: ${err.message}`);
    }
});

// /fill или кнопка подготовки декларации. Старое название оставлено как alias.
bot.hears(['📝 Подготовить декларацию', '📝 Подать декларацию', '/fill'], async (ctx) => {
    if (sessionState.fillInProgress) {
        return ctx.reply('⏳ Операция с RS.GE уже запущена. Отправьте SMS-код или нажмите /cancel.');
    }

    sessionState.fillInProgress = true;
    sessionState.fillChatId = ctx.chat.id;
    sessionState.activeOperation = 'fill';
    await ctx.reply('🚀 Запускаю процесс авторизации на rs.ge...\nЭто займет около 10-15 секунд.');

    // Не await: Telegram polling должен получить следующее сообщение с SMS-кодом.
    setImmediate(() => {
        runFillFlow(ctx).catch((err) => {
            logger.error('Фоновый процесс /fill завершился с ошибкой:', err);
        });
    });
});

bot.hears(['📨 Отправить декларацию', '/submit'], async (ctx) => {
    if (!config.rsGe.enableSubmission) {
        return ctx.reply(
            '🔒 Финальная отправка пока заблокирована. ' +
            'Функция будет включена только для согласованного live smoke.'
        );
    }
    if (sessionState.fillInProgress) {
        return ctx.reply('⏳ Операция с RS.GE уже запущена. Завершите ее или нажмите /cancel.');
    }

    sessionState.fillInProgress = true;
    sessionState.fillChatId = ctx.chat.id;
    sessionState.activeOperation = 'submit';
    await ctx.reply(
        '🔍 Готовлю независимый preview для финальной отправки. ' +
        'До отдельного подтверждения ничего на RS.GE не изменится.'
    );
    setImmediate(() => {
        runSubmissionFlow(ctx).catch((err) => {
            logger.error('Фоновый процесс /submit завершился с ошибкой:', err);
        });
    });
});

bot.action(/^draft_confirm:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const accepted = settleDraftConfirmation(ctx.chat.id, token);
    await ctx.answerCbQuery(accepted ? 'Подтверждение принято' : 'Это подтверждение уже недействительно');
    if (accepted) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
    }
});

bot.action(/^draft_cancel:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const cancelled = settleDraftConfirmation(
        ctx.chat.id,
        token,
        createFlowError('Создание черновика отменено пользователем.', 'USER_CANCELLED')
    );
    await ctx.answerCbQuery(cancelled ? 'Создание черновика отменено' : 'Это подтверждение уже недействительно');
    if (cancelled) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
        await ctx.reply('Создание черновика отменено. Данные на RS.GE не изменены.', getMainMenu());
    }
});

bot.action(/^submit_confirm:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const accepted = settleSubmissionConfirmation(ctx.chat.id, token);
    await ctx.answerCbQuery(accepted ? 'Финальное подтверждение принято' : 'Это подтверждение уже недействительно');
    if (accepted) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
    }
});

bot.action(/^submit_cancel:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const cancelled = settleSubmissionConfirmation(
        ctx.chat.id,
        token,
        createFlowError('Финальная отправка отменена пользователем.', 'USER_CANCELLED')
    );
    await ctx.answerCbQuery(cancelled ? 'Отправка отменена' : 'Это подтверждение уже недействительно');
    if (cancelled) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
        await ctx.reply('Отправка отменена. Данные RS.GE не изменены.', getMainMenu());
    }
});

bot.action(/^reconcile_confirm:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const accepted = settleReconciliationConfirmation(ctx.chat.id, token);
    await ctx.answerCbQuery(accepted ? 'Подтверждение принято' : 'Это подтверждение уже недействительно');
    if (accepted) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
    }
});

bot.action(/^reconcile_cancel:(.+)$/, async (ctx) => {
    const token = ctx.match[1];
    const cancelled = settleReconciliationConfirmation(
        ctx.chat.id,
        token,
        createFlowError('Синхронизация сверки отменена пользователем.', 'USER_CANCELLED')
    );
    await ctx.answerCbQuery(cancelled ? 'Синхронизация отменена' : 'Это подтверждение уже недействительно');
    if (cancelled) {
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
        await ctx.reply(recordsRepository.driver === 'sqlite'
            ? 'Синхронизация отменена. Локальный журнал не изменялся.'
            : 'Синхронизация отменена. Google Sheets не изменена.', getMainMenu());
    }
});

bot.action('offer_reconcile', async (ctx) => {
    await ctx.answerCbQuery('Готовлю preview расхождений');
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => undefined);
    await startReconciliationFlow(ctx);
});

// Единая read-only проверка. Старые названия и /check сохранены как alias.
bot.hears(['🔍 Проверить оплаты', '✅ Проверить период', '/payments', '/check'], async (ctx) => {
    if (sessionState.fillInProgress) {
        return ctx.reply('⏳ Операция с RS.GE уже запущена. Отправьте SMS-код или нажмите /cancel.');
    }

    sessionState.fillInProgress = true;
    sessionState.fillChatId = ctx.chat.id;
    sessionState.activeOperation = 'payments';
    await ctx.reply(
        '🔍 Проверяю декларацию, оплату, задолженность и историю платежей RS.GE. ' +
        'Это только чтение: данные на портале и в журнале не изменятся.'
    );

    // Не await: Telegram polling должен продолжать принимать SMS-код.
    setImmediate(() => {
        runPaymentsFlow(ctx).catch((err) => {
            logger.error('Фоновый процесс /payments завершился с ошибкой:', err);
        });
    });
});

// Скрытая advanced-команда; обычному пользователю бот предлагает ее только при необходимости.
bot.hears(['🧩 Записать сверку', '/reconcile'], async (ctx) => {
    await startReconciliationFlow(ctx);
});

// Быстрый регулярный формат: "10.11 2500 USD", "5000 GEL"
const QUICK_INCOME_REGEX = /^(?:(\d{1,2}\.\d{1,2}(?:\.\d{2,4})?|\d{4}-\d{2}-\d{2})\s+)?(\d+(?:[.,]\d+)?)\s*([a-zA-Z]{3})(?:\s+(.*))?$/i;

// Обработка текстовых сообщений
bot.on('text', async (ctx) => {
    const text = ctx.message.text.trim();
    const userId = ctx.from.id;

    // 1. Ожидание SMS-кода для rs.ge
    if (sessionState.waitingForSms && sessionState.smsChatId === ctx.chat.id) {
        if (!/^\d{4,8}$/.test(text)) {
            return ctx.reply('⚠️ Ожидаю SMS-код из 4–8 цифр или команду /cancel.');
        }

        if (resolveSmsCode(ctx.chat.id, text)) {
            await ctx.reply('Код получен, проверяю его на RS.GE...');
            return;
        }
    }

    // 2. Пошаговый мастер добавления дохода (Income Wizard)
    const wizard = sessionState.incomeWizard[userId];
    if (wizard) {
        if (wizard.step === 'amount') {
            const cleaned = text.replace(',', '.');
            const amount = parseFloat(cleaned);
            if (isNaN(amount) || amount <= 0) {
                return ctx.reply('⚠️ Введите корректное положительное число (например `3000`):', { parse_mode: 'Markdown' });
            }
            wizard.data.amount = amount;
            wizard.step = 'currency';
            return ctx.reply('💱 *Шаг 2 из 4: Выберите или введите валюту дохода:*', {
                parse_mode: 'Markdown',
                ...getCurrencyKeyboard()
            });
        }

        if (wizard.step === 'currency') {
            const cur = text.toUpperCase();
            if (!/^[A-Z]{3}$/.test(cur)) {
                return ctx.reply('⚠️ Укажите 3-буквенный код валюты (USD, EUR, GEL, RUB):', getCurrencyKeyboard());
            }
            wizard.data.currency = cur;
            wizard.step = 'date';
            const todayStr = new Date().toISOString().slice(0, 10);
            return ctx.reply(
                `📅 *Шаг 3 из 4: Укажите дату поступления платежа*\n\n` +
                `Формат: \`ДД.ММ.ГГГГ\` (например \`15.10.2026\`) или напишите \`сегодня\` (по умолчанию: \`${todayStr}\`):`,
                { parse_mode: 'Markdown', ...getCancelKeyboard() }
            );
        }

        if (wizard.step === 'date') {
            let targetDate;
            if (text.toLowerCase() === 'сегодня') {
                targetDate = new Date().toISOString().slice(0, 10);
            } else {
                targetDate = nbg.formatDate(text);
            }
            wizard.data.date = targetDate;
            wizard.step = 'desc';
            return ctx.reply(
                `📝 *Шаг 4 из 4: Укажите описание / источник платежа*\n\n` +
                `Например: \`Upwork\`, \`Зарплата разработчика\`, \`Банковский перевод TBC\`:`,
                { parse_mode: 'Markdown', ...getCancelKeyboard() }
            );
        }

        if (wizard.step === 'desc') {
            wizard.data.description = text;
            const data = wizard.data;
            delete sessionState.incomeWizard[userId];

            await ctx.reply(`⏳ Запрашиваю курс NBG на ${data.date} и сохраняю...`, getMainMenu());

            try {
                const converted = await nbg.convertToGel(data.amount, data.currency, data.date);
                const tax = rules.calculateSmallBusinessTax(converted.amountGel);

                const addResult = await recordsRepository.addIncomeRecord({
                    date: converted.date,
                    amountOriginal: converted.amountOriginal,
                    currency: converted.currency,
                    rate: converted.rate,
                    amountGel: converted.amountGel,
                    taxGel: tax.taxAmount,
                    description: data.description,
                    status: 'Ожидает подачи'
                });

                let replyMsg = addResult.added
                    ? `✅ *Доход успешно записан в ${storageLocation}!*\n\n`
                    : `⚠️ *${addResult.message}*\n\n`;

                replyMsg += `📅 Дата: ${converted.date}\n` +
                    `💵 Сумма: ${converted.amountOriginal} ${converted.currency}\n` +
                    (converted.currency !== 'GEL' ? `🏛 Курс NBG: ${converted.rate.toFixed(4)}\n` : '') +
                    `🇬🇪 Сумма в лари: *${converted.amountGel.toFixed(2)} GEL*\n` +
                    `🧾 Налог 1%: *${tax.taxAmount.toFixed(2)} GEL*\n` +
                    `📝 Назначение: ${data.description}`;

                return ctx.replyWithMarkdown(replyMsg, getMainMenu());
            } catch (err) {
                logger.error('Ошибка сохранения дохода через мастер:', err);
                return ctx.reply(`❌ Ошибка сохранения: ${err.message}`, getMainMenu());
            }
        }
    }

    // 3. Быстрый формат: "10.11 2500 USD"
    const match = text.match(QUICK_INCOME_REGEX);
    if (match) {
        const rawDate = match[1];
        const rawAmount = parseFloat(match[2].replace(',', '.'));
        const currency = match[3].toUpperCase();
        const description = match[4] || 'Банковский перевод';

        await ctx.reply(`⏳ Запрашиваю официальный курс NBG на ${rawDate || 'сегодня'}...`);

        try {
            const date = nbg.formatDate(rawDate);
            const converted = await nbg.convertToGel(rawAmount, currency, date);
            const tax = rules.calculateSmallBusinessTax(converted.amountGel);

            const addResult = await recordsRepository.addIncomeRecord({
                date: converted.date,
                amountOriginal: converted.amountOriginal,
                currency: converted.currency,
                rate: converted.rate,
                amountGel: converted.amountGel,
                taxGel: tax.taxAmount,
                description,
                status: 'Ожидает подачи'
            });

            let replyMsg = addResult.added
                ? `✅ *Доход успешно записан в ${storageLocation}!*\n\n`
                : `⚠️ *${addResult.message}*\n\n`;

            replyMsg += `📅 Дата: ${converted.date}\n` +
                `💵 Сумма: ${converted.amountOriginal} ${converted.currency}\n` +
                (currency !== 'GEL' ? `🏛 Курс NBG: ${converted.rate.toFixed(4)}\n` : '') +
                `🇬🇪 Сумма в лари: *${converted.amountGel.toFixed(2)} GEL*\n` +
                `🧾 Налог 1%: *${tax.taxAmount.toFixed(2)} GEL*\n` +
                `📝 Назначение: ${description}`;

            return ctx.replyWithMarkdown(replyMsg, getMainMenu());
        } catch (err) {
            logger.error('Ошибка добавления дохода:', err);
            return ctx.reply(`❌ Ошибка: ${err.message}`, getMainMenu());
        }
    }

    return ctx.reply('ℹ️ Выберите команду в меню снизу или нажмите *➕ Добавить доход*', {
        parse_mode: 'Markdown',
        ...getMainMenu()
    });
});

module.exports = {
    bot,
    getPreviousReportPeriod,
    sessionState
};
