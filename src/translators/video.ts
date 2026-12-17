import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { askGemini, askGeminiWithFile, openGeminiChat } from './gemini.js';

const RETRY_REQUEST = 'Ещё раз';

const SUBTITLE_PROMPT = [
    'Посмотри это видео и сделай русские субтитры в формате .srt. Распознай всю речь и переведи её на русский язык.',
    '',
    'Правила тайминга и синхронизации:',
    '',
    'Ставь таймкоды строго по фактическому началу и окончанию звучания каждой фразы в аудиопотоке (с точностью до десятых долей секунды, не округляй до целых).',
    '',
    'Учитывай паузы в речи: если спикер молчит, следующий блок должен начинаться только тогда, когда снова начинается звук, а не встык к предыдущему.',
    '',
    'Каждую минуту проверяй привязку к таймлайну видео, чтобы избежать смещения и отставания субтитров к концу ролика.',
    '',
    'Субтитры должны охватывать видео целиком от первой реплики до самого конца.',
    '',
    'Формат вывода:',
    'Таймкоды в формате 00:00:00,000 --> 00:00:04,350, нумерация блоков с 1. Короткие фразы, по 1–2 строки на блок. Верни только содержимое файла .srt в одном блоке кода, без пояснений.',
].join('\n');

const TIMING = /^(\d{2}:\d{2}:\d{2})[,.](\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2})[,.](\d{3})/;
// Lines Gemini's UI adds around a code block
const UI_LINES = /^(Copy|Копировать|srt|SRT|Code snippet)$/;

/**
 * Turns Gemini's answer into a valid .srt: keeps only the cues and renumbers them.
 */
export function extractSrt(answer: string): string {
    const lines = answer.replace(/\r\n/g, '\n').split('\n')
        .map(l => l.trim())
        .filter(l => !UI_LINES.test(l) && !/^```/.test(l));

    const cues: string[] = [];
    let timing: string | null = null;
    let text: string[] = [];
    const flush = () => {
        if (timing && text.length) cues.push(`${cues.length + 1}\n${timing}\n${text.join('\n')}`);
        timing = null;
        text = [];
    };

    for (const line of lines) {
        const match = line.match(TIMING);
        if (match) {
            flush();
            timing = `${match[1]},${match[2]} --> ${match[3]},${match[4]}`;
        } else if (!line) {
            // Blank line: the cue text ends here (a number line before the next cue is ignored)
            flush();
        } else if (timing && !/^\d+$/.test(line)) {
            text.push(line);
        }
    }
    flush();

    if (!cues.length) throw new Error('Gemini did not return subtitles in .srt format');
    return cues.join('\n\n') + '\n';
}

// The speech often ends before the file does (trailing silence, music). A cut-off answer from Gemini
// usually misses minutes, not seconds, so a short gap at the end is accepted.
const END_TOLERANCE = 10;

/** Returns the .srt text if the answer has subtitles covering the whole video, otherwise null. Exported for tests. */
export function usableSrt(answer: string, duration: number): string | null {
    let srt: string;
    try {
        srt = extractSrt(answer);
    } catch {
        return null; // no subtitles in the answer (e.g. "couldn't open the file")
    }
    // Gemini sometimes stops early: the last cue must reach (almost) the end of the video
    const ends = [...srt.matchAll(/-->\s*(\d{2}):(\d{2}):(\d{2}),(\d{3})/g)];
    const last = ends.at(-1);
    const lastEnd = last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) + Number(last[4]) / 1000 : 0;
    return lastEnd >= duration - END_TOLERANCE ? srt : null;
}

/**
 * Finds an external tool. relay runs with a minimal PATH (no Homebrew), so the usual install
 * locations are checked too. An env variable (e.g. HANDBRAKE_CLI) overrides the lookup.
 */
function findTool(name: string, envVar: string): string {
    if (process.env[envVar]) return process.env[envVar]!;
    const dirs = [...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin'];
    for (const dir of dirs) {
        const file = path.join(dir, name);
        if (dir && fs.existsSync(file)) return file;
    }
    return name; // let execFile fail with a clear ENOENT
}

/** Duration of the media file in seconds (ffprobe). */
export function mediaDuration(file: string): Promise<number> {
    const exe = findTool('ffprobe', 'FFPROBE');
    return new Promise((resolve, reject) => {
        execFile(exe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], (error, stdout, stderr) => {
            const value = Number(stdout.trim());
            if (error || !Number.isFinite(value)) {
                const reason = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
                    ? `${exe} не найден (задайте FFPROBE в .env)`
                    : stderr.split('\n')[0] || 'пустой ответ';
                reject(new Error(`не удалось узнать длительность видео: ${reason}`));
            } else {
                resolve(value);
            }
        });
    });
}

/**
 * Uploads the video to a new Gemini chat and returns the .srt file path (next to the video).
 */
export async function translateVideoSubtitles(videoPath: string, geminiUrl: string): Promise<string> {
    const duration = await mediaDuration(videoPath);
    const page = await openGeminiChat(geminiUrl);
    try {
        let srt = usableSrt(await askGeminiWithFile(page, SUBTITLE_PROMPT, path.resolve(videoPath)), duration);
        if (srt === null) {
            // The first answer is often "couldn't open the file" or stops before the end of the video.
            // Sending "Ещё раз" in the same chat gives a fresh answer, so do exactly that once.
            console.log('⚠️ Субтитры неполные или не получены — пишу «Ещё раз» в том же чате...');
            srt = usableSrt(await askGemini(page, RETRY_REQUEST), duration);
        }
        if (srt === null) throw new Error('Gemini did not return complete subtitles in .srt format');

        const srtPath = videoPath.replace(/\.[^./\\]+$/, '.srt');
        fs.writeFileSync(srtPath, srt, 'utf8');
        return srtPath;
    } finally {
        await page.close().catch(() => undefined);
    }
}

/**
 * Burns the .srt into the video with HandBrakeCLI (the command: -i <video> -o <out> --srt-file <srt> --srt-codeset UTF-8 --srt-burn).
 * The binary can be overridden with HANDBRAKE_CLI in .env.
 */
export function burnSubtitles(videoPath: string, srtPath: string, outPath: string): Promise<void> {
    const exe = findTool('HandBrakeCLI', 'HANDBRAKE_CLI');
    const args = ['-i', videoPath, '-o', outPath, '--srt-file', srtPath, '--srt-codeset', 'UTF-8', '--srt-burn'];
    return new Promise((resolve, reject) => {
        execFile(exe, args, { maxBuffer: 64 * 1024 * 1024 }, (error, _stdout, stderr) => {
            if (error) {
                const reason = (error as NodeJS.ErrnoException).code === 'ENOENT'
                    ? `${exe} не найден (установите HandBrake CLI или задайте HANDBRAKE_CLI в .env)`
                    : `${error.message.split('\n')[0]}\n${stderr.split('\n').slice(-5).join('\n')}`;
                reject(new Error(reason));
            } else {
                resolve();
            }
        });
    });
}
