import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { password } from '@inquirer/prompts';
import qrcode from 'qrcode-terminal';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { LogLevel } from 'telegram/extensions/Logger.js';

/**
 * MTProto access through your Telegram account (api_id from my.telegram.org in .env).
 * Used only to download videos that the web preview does not provide (too big for t.me/s).
 * The session file .telegram_session gives full access to the account: keep it private.
 */

const SESSION_FILE = path.resolve('./.telegram_session');

function credentials(): { apiId: number; apiHash: string } {
    const apiId = Number(process.env.TG_API_ID);
    const apiHash = process.env.TG_API_HASH;
    if (!apiId || !apiHash) throw new Error('в .env нет TG_API_ID и TG_API_HASH');
    return { apiId, apiHash };
}

function savedSession(): string {
    return fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : '';
}

let client: TelegramClient | null = null;

async function connect(): Promise<TelegramClient> {
    if (client) return client;
    const { apiId, apiHash } = credentials();
    const c = new TelegramClient(new StringSession(savedSession()), apiId, apiHash, { connectionRetries: 5 });
    c.setLogLevel(LogLevel.ERROR);
    await c.connect();
    if (!(await c.checkAuthorization())) {
        await c.disconnect();
        throw new Error('Telegram-аккаунт не авторизован: запустите `yarn telegram-login`');
    }
    client = c;
    return c;
}

/**
 * One-time login by QR code (Telegram app -> Settings -> Devices -> Link Desktop Device).
 */
export async function loginWithQr(): Promise<void> {
    const { apiId, apiHash } = credentials();
    const c = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
    c.setLogLevel(LogLevel.ERROR);
    await c.connect();

    await c.signInUserWithQrCode({ apiId, apiHash }, {
        qrCode: async ({ token }) => {
            console.clear();
            console.log('📷 В Telegram на телефоне: Настройки → Устройства → «Подключить устройство», отсканируйте код:\n');
            qrcode.generate(`tg://login?token=${token.toString('base64url')}`, { small: true });
            console.log('\n(код обновляется каждые 30 секунд)');
        },
        password: async (hint) => password({ message: `Пароль двухэтапной проверки${hint ? ` (подсказка: ${hint})` : ''}:`, mask: '*' }),
        onError: async (error: any) => {
            if (error.errorMessage === 'PASSWORD_HASH_INVALID') {
                console.log('❌ Неверный пароль.');
                return false;
            }
            console.error(`❌ ${error.errorMessage || error.message}`);
            return true;
        },
    });

    fs.writeFileSync(SESSION_FILE, String(c.session.save()), { mode: 0o600 });
    await c.disconnect();
    console.log('✅ Вход выполнен. Сессия сохранена в .telegram_session.');
}

/**
 * Downloads the video of one message of a public channel into filePath. Returns false if it is not a video.
 * The connection is closed afterwards: relay waits for Gemini for minutes between downloads, and an idle
 * connection makes gramjs print "Error: TIMEOUT" from its update loop. Next download reconnects.
 */
export async function downloadVideoByMessage(channel: string, messageId: number, filePath: string): Promise<boolean> {
    try {
        const c = await connect();
        const [message] = await c.getMessages(channel, { ids: [messageId] });
        if (!(message instanceof Api.Message) || !message.video) return false;

        const buffer = await c.downloadMedia(message, {});
        if (!buffer || typeof buffer === 'string') return false;
        fs.writeFileSync(filePath, buffer);
        return true;
    } finally {
        await disconnectTelegram();
    }
}

/**
 * Sends a video from your account to a chat (e.g. a private chat with the bot), up to 2 GB.
 */
export async function sendVideoFromAccount(peer: string, filePath: string, caption: string): Promise<void> {
    const c = await connect();
    let lastPercent = -1;
    try {
        await c.sendFile(peer, {
            file: filePath,
            caption,
            supportsStreaming: true,
            workers: 4,
            progressCallback: (progress: number) => {
                const percent = Math.floor(progress * 100);
                if (percent !== lastPercent) {
                    lastPercent = percent;
                    process.stdout.write(`\r⬆️ Загрузка видео в Telegram: ${percent}%`);
                }
            },
        });
    } finally {
        process.stdout.write('\n');
    }
}

/**
 * Forwards a message (e.g. the original post with the video) from your account to a chat.
 * Happens on Telegram servers: nothing is downloaded or uploaded.
 */
export async function forwardFromAccount(peer: string, fromChannel: string, messageId: number): Promise<void> {
    const c = await connect();
    await c.forwardMessages(peer, { messages: [messageId], fromPeer: fromChannel });
}

/**
 * Closes the connection so the process can exit.
 */
export async function disconnectTelegram(): Promise<void> {
    if (client) {
        const c = client;
        client = null;
        await c.destroy().catch(() => undefined);
    }
}
