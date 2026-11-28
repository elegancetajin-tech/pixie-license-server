import { google } from 'googleapis';
import { Mutex, sleep } from './util.js';
function statusOf(error) {
    const e = error;
    const raw = e?.response?.status ?? e?.status ?? e?.code;
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : undefined;
}
export function isRetryable(error) {
    const status = statusOf(error);
    return status === 429 || (status !== undefined && status >= 500 && status < 600);
}
/**
 * Retries 429 and 5xx with exponential backoff. Google Sheets allows roughly
 * one write per second per user; a burst without backoff earns 429s, and a
 * silent drop would leave the sheet and the cache disagreeing.
 */
export async function withRetry(fn, options = {}) {
    const attempts = options.attempts ?? 6;
    const wait = options.sleep ?? sleep;
    let last;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            return await fn();
        }
        catch (error) {
            last = error;
            if (!isRetryable(error) || attempt === attempts - 1)
                throw error;
            const base = Math.min(250 * 2 ** attempt, 4000);
            await wait(base + Math.floor(Math.random() * 120));
        }
    }
    throw last;
}
function quote(title) {
    return `'${title.replace(/'/g, "''")}'`;
}
export class GoogleSheetsApi {
    spreadsheetId;
    options;
    client;
    writes = new Mutex();
    constructor(spreadsheetId, serviceAccountJson, options = {}) {
        this.spreadsheetId = spreadsheetId;
        this.options = options;
        const credentials = JSON.parse(serviceAccountJson);
        const auth = new google.auth.GoogleAuth({
            credentials,
            scopes: ['https://www.googleapis.com/auth/spreadsheets'],
        });
        this.client = google.sheets({ version: 'v4', auth });
    }
    retry(fn) {
        return withRetry(fn, { sleep: this.options.sleep });
    }
    async ensureTabs(specs) {
        const meta = await this.retry(() => this.client.spreadsheets.get({ spreadsheetId: this.spreadsheetId }));
        const titles = new Set((meta.data.sheets ?? []).map((sheet) => sheet.properties?.title ?? ''));
        const missing = specs.filter((spec) => !titles.has(spec.title));
        if (missing.length) {
            await this.retry(() => this.client.spreadsheets.batchUpdate({
                spreadsheetId: this.spreadsheetId,
                requestBody: {
                    requests: missing.map((spec) => ({
                        addSheet: { properties: { title: spec.title } },
                    })),
                },
            }));
        }
        for (const spec of specs) {
            const existing = await this.retry(() => this.client.spreadsheets.values.get({
                spreadsheetId: this.spreadsheetId,
                range: `${quote(spec.title)}!A1:1`,
            }));
            const header = existing.data.values?.[0] ?? [];
            if (header.length === 0) {
                await this.writes.run(() => this.retry(() => this.client.spreadsheets.values.update({
                    spreadsheetId: this.spreadsheetId,
                    range: `${quote(spec.title)}!A1`,
                    valueInputOption: 'RAW',
                    requestBody: { values: [spec.header] },
                })));
                continue;
            }
            const found = header.map((cell) => String(cell));
            if (found.join('|') !== spec.header.join('|')) {
                throw new Error(`sheet "${spec.title}" header mismatch: found [${found.join(', ')}], ` +
                    `expected [${spec.header.join(', ')}]. Do not reorder or rename columns.`);
            }
        }
    }
    async read(title) {
        const res = await this.retry(() => this.client.spreadsheets.values.get({
            spreadsheetId: this.spreadsheetId,
            range: quote(title),
        }));
        return (res.data.values ?? []).map((row) => row.map((cell) => String(cell ?? '')));
    }
    async append(title, values) {
        return this.writes.run(async () => {
            const res = await this.retry(() => this.client.spreadsheets.values.append({
                spreadsheetId: this.spreadsheetId,
                range: `${quote(title)}!A1`,
                valueInputOption: 'RAW',
                insertDataOption: 'INSERT_ROWS',
                requestBody: { values: [values] },
            }));
            const updated = res.data.updates?.updatedRange ?? '';
            const match = /[A-Z]+(\d+)/.exec(updated);
            return match ? Number(match[1]) : 0;
        });
    }
    async update(title, row, values) {
        await this.writes.run(() => this.retry(() => this.client.spreadsheets.values.update({
            spreadsheetId: this.spreadsheetId,
            range: `${quote(title)}!A${row}`,
            valueInputOption: 'RAW',
            requestBody: { values: [values] },
        })));
    }
}
