export class Telegram {
    token;
    apiBase;
    constructor(token, apiBase = 'https://api.telegram.org') {
        this.token = token;
        this.apiBase = apiBase;
    }
    async call(method, body) {
        if (!this.token)
            return undefined;
        const res = await fetch(`${this.apiBase}/bot${this.token}/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            throw new Error(`telegram ${method} ${res.status}: ${text.slice(0, 200)}`);
        }
        return (await res.json());
    }
    async sendMessage(chatId, text, buttons) {
        const result = await this.call('sendMessage', {
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
        });
        return result?.result?.message_id;
    }
    async editMessage(chatId, messageId, text) {
        await this.call('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
        });
    }
    async answerCallback(callbackId, text) {
        await this.call('answerCallbackQuery', {
            callback_query_id: callbackId,
            text,
            show_alert: false,
        });
    }
}
/** Used by tests and by any deployment without a bot token. */
export class NullTelegram {
    sent = [];
    async sendMessage(chatId, text, buttons) {
        this.sent.push({ chatId, text, buttons });
        return this.sent.length;
    }
    async editMessage() { }
    async answerCallback() { }
}
