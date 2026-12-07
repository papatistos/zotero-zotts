import { getPref, setPref } from "../utils/prefs";
import { notifyGeneric } from "../utils/notify";
import { getString } from "../utils/locale";
import { PcmStreamPlayer } from "../utils/pcmPlayer";
import type { SpeechVoiceOverride } from "./index";

// Google Cloud Text-to-Speech over its REST API, authenticated with an API key.
// Text is synthesized section by section as 24 kHz LINEAR16, and the PCM of all
// sections is played as one continuous stream, so there are no gaps between them.

const API_BASE = "https://texttospeech.googleapis.com/v1";
const SAMPLE_RATE = 24000;

// Google's rate limits: 0.25x to 4x, but Chirp HD voices only go up to 2x
const MIN_RATE = 0.25;
const MAX_RATE = 4;
const MAX_CHIRP_RATE = 2;

// Section sizes. The first section is short so playback starts quickly.
// Google accepts up to 5000 UTF-8 bytes per request; Chirp 3 HD voices also
// enforce a much smaller (~900 UTF-8 byte) limit per individual sentence and
// do not treat newlines or semicolons as sentence boundaries, so Chirp 3 HD
// sections are capped in UTF-8 bytes well below that limit.
const FIRST_SECTION_SIZE = 300;
const STANDARD_SECTION_SIZE = 1000;
const SECTION_OVERFLOW = 1.5;
const MAX_REQUEST_BYTES = 4500;
const CHIRP3_FIRST_BYTES = 300;
const CHIRP3_STANDARD_BYTES = 600;
const CHIRP3_MAX_BYTES = 750;

// Retry transient server/rate-limit/network failures before aborting playback
const RETRY_DELAYS_MS = [1000, 2500];
const MAX_SPLIT_DEPTH = 4;
const MIN_BISECT_LENGTH = 40;

// Synthesize at most this many seconds of audio ahead of what is playing,
// so a long document is not synthesized (and billed) before it is listened to
const MAX_SECONDS_AHEAD = 30;
const THROTTLE_POLL_MS = 1000;

const ErrorCodes = {
    CONFIG_INCOMPLETE: "config-incomplete",
    AUTH_FAILED: "auth-failed",
    CONNECTION_FAILED: "connection-failed",
    RATE_LIMITED: "rate-limited",
    API_ERROR: "api-error",
    PLAYBACK_UNSUPPORTED: "playback-unsupported",
} as const;

type GoogleErrorCode = typeof ErrorCodes[keyof typeof ErrorCodes];

class GoogleTtsError extends Error {
    public readonly code: GoogleErrorCode;
    public readonly detail?: string;

    constructor(code: GoogleErrorCode, detail?: string) {
        super(code);
        this.name = "GoogleTtsError";
        this.code = code;
        this.detail = detail;
    }
}

interface GoogleVoice {
    name: string;
    languageCodes: string[];
    ssmlGender?: string;
    naturalSampleRateHertz?: number;
}

function isChirp3Voice(voiceName: string): boolean {
    return /Chirp3-HD/i.test(voiceName);
}

// Bare voice names (e.g. "Orus", "Zephyr") are Gemini-TTS voices that require
// a separate voice.modelName field; standard Cloud TTS voices are locale-prefixed.
function isSupportedVoice(voice: GoogleVoice): boolean {
    return Boolean(voice?.name && voice.name.includes("-"));
}

function sanitizeText(text: string): string {
    return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, " ");
}

function utf8ByteLength(text: string): number {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code <= 0x7f) {
            bytes += 1;
        } else if (code <= 0x7ff) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i++;
                continue;
            }
            bytes += 3;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function prefixIndexWithinBytes(text: string, start: number, maxBytes: number): number {
    let bytes = 0;
    let i = start;
    while (i < text.length) {
        const code = text.charCodeAt(i);
        let step = 1;
        let charBytes = 3;
        if (code <= 0x7f) {
            charBytes = 1;
        } else if (code <= 0x7ff) {
            charBytes = 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                charBytes = 4;
                step = 2;
            }
        }
        if (bytes + charBytes > maxBytes) {
            break;
        }
        bytes += charBytes;
        i += step;
    }
    // Always advance by at least one code point to guarantee progress
    if (i === start && start < text.length) {
        const code = text.charCodeAt(start);
        if (code >= 0xd800 && code <= 0xdbff && start + 1 < text.length) {
            const next = text.charCodeAt(start + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                return start + 2;
            }
        }
        return start + 1;
    }
    return i - start;
}

function findLastBoundary(window: string, pattern: RegExp, minPos: number, maxPos: number): number {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    let best = -1;
    while ((match = pattern.exec(window)) !== null) {
        const position = match.index + match[0].length;
        if (position > maxPos) {
            break;
        }
        if (position > minPos) {
            best = position;
        }
    }
    return best;
}

function findFirstBoundaryAfter(window: string, pattern: RegExp, target: number): number {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(window)) !== null) {
        const position = match.index + match[0].length;
        if (position > target) {
            return position;
        }
    }
    return -1;
}

// Split text into sections that end at a sentence, line, or clause break where possible
function splitSections(text: string, voiceName: string = ""): string[] {
    const cleaned = sanitizeText(text);
    const chirp3 = isChirp3Voice(voiceName);
    const sections: string[] = [];
    let start = 0;

    while (start < cleaned.length) {
        const isFirst = sections.length === 0;
        const remaining = cleaned.length - start;

        let target: number;
        let limit: number;
        if (chirp3) {
            const targetBytes = isFirst ? CHIRP3_FIRST_BYTES : CHIRP3_STANDARD_BYTES;
            const limitBytes = isFirst ? Math.min(Math.floor(CHIRP3_FIRST_BYTES * SECTION_OVERFLOW), CHIRP3_MAX_BYTES) : CHIRP3_MAX_BYTES;
            target = prefixIndexWithinBytes(cleaned, start, targetBytes);
            limit = prefixIndexWithinBytes(cleaned, start, limitBytes);
        } else {
            const charTarget = isFirst ? FIRST_SECTION_SIZE : STANDARD_SECTION_SIZE;
            const charLimit = Math.floor(charTarget * SECTION_OVERFLOW);
            const byteLimit = prefixIndexWithinBytes(cleaned, start, MAX_REQUEST_BYTES);
            limit = Math.min(charLimit, byteLimit);
            target = Math.min(charTarget, limit);
        }

        if (remaining <= limit) {
            sections.push(cleaned.substring(start));
            break;
        }

        const window = cleaned.substring(start, start + limit);
        const sentenceOrLine = /[.!?。！？]["')\]]*\s+|\n+/g;
        const clause = /[;:—–,]\s+/g;

        // 1. Last sentence or line end before target, past half of target
        let end = findLastBoundary(window, sentenceOrLine, target / 2, target);

        // 2. Otherwise the first sentence or line end after target, within overflow
        if (end === -1) {
            end = findFirstBoundaryAfter(window, sentenceOrLine, target);
        }

        // 3. Otherwise a clause boundary before target, or within overflow
        if (end === -1) {
            end = findLastBoundary(window, clause, target / 2, target);
        }
        if (end === -1) {
            end = findLastBoundary(window, clause, target / 2, limit);
        }

        // 4. Otherwise the last space before target (or before limit), else hard split
        if (end === -1) {
            const space = window.lastIndexOf(" ", target);
            if (space > target / 2) {
                end = space + 1;
            } else {
                const overflowSpace = window.lastIndexOf(" ", limit);
                end = overflowSpace > target / 2 ? overflowSpace + 1 : target;
            }
        }

        sections.push(cleaned.substring(start, start + end));
        start += end;
    }

    return sections.filter(section => section.trim().length > 0);
}

// Split a single failing section into two halves near its midpoint
function bisectSection(text: string): [string, string] | null {
    if (text.trim().length < MIN_BISECT_LENGTH) {
        return null;
    }
    const mid = Math.floor(text.length / 2);
    const min = Math.floor(text.length * 0.25);
    const max = Math.floor(text.length * 0.75);

    const patterns = [
        /[.!?。！？]["')\]]*\s+|\n+/g,
        /[;:—–,]\s+/g,
        /\s+/g,
    ];

    let best = -1;
    for (const pattern of patterns) {
        let match: RegExpExecArray | null;
        let bestDist = Infinity;
        pattern.lastIndex = 0;
        while ((match = pattern.exec(text)) !== null) {
            const pos = match.index + match[0].length;
            if (pos >= min && pos <= max) {
                const dist = Math.abs(pos - mid);
                if (dist < bestDist) {
                    bestDist = dist;
                    best = pos;
                }
            }
        }
        if (best !== -1) {
            break;
        }
    }

    if (best === -1) {
        best = mid;
        const code = text.charCodeAt(best - 1);
        if (code >= 0xd800 && code <= 0xdbff && best < text.length) {
            best++;
        }
    }

    const left = text.slice(0, best);
    const right = text.slice(best);
    if (!left.trim() || !right.trim()) {
        return null;
    }
    return [left, right];
}

function extractGoogleErrorMessage(errorText: string): string | undefined {
    try {
        const parsed = JSON.parse(errorText) as { error?: { message?: string } };
        const message = parsed?.error?.message?.trim();
        if (message) {
            return message.length > 200 ? `${message.slice(0, 197)}...` : message;
        }
    } catch {
        // Non-JSON response body
    }
    const compact = errorText.replace(/\s+/g, " ").trim();
    if (!compact) {
        return undefined;
    }
    return compact.length > 200 ? `${compact.slice(0, 197)}...` : compact;
}

function retryDelayMs(response: Response | null, attempt: number): number {
    const base = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
    const header = response?.headers?.get?.("Retry-After");
    if (header) {
        const seconds = Number(header);
        if (Number.isFinite(seconds) && seconds > 0) {
            return Math.min(10000, Math.max(500, Math.round(seconds * 1000)));
        }
    }
    return base;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        const aborted = new Error("Request cancelled");
        aborted.name = "AbortError";
        return Promise.reject(aborted);
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            if (typeof clearTimeout === "function") {
                clearTimeout(timer);
            }
            const aborted = new Error("Request cancelled");
            aborted.name = "AbortError";
            reject(aborted);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function concatUint8Arrays(a: Uint8Array, b: Uint8Array): Uint8Array {
    if (a.length === 0) return b;
    if (b.length === 0) return a;
    const merged = new Uint8Array(a.length + b.length);
    merged.set(a, 0);
    merged.set(b, a.length);
    return merged;
}

// LINEAR16 responses are WAV files; return the PCM samples of the "data" chunk
function extractWavPcm(bytes: Uint8Array): Uint8Array {
    const ascii = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (bytes.length < 12 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") {
        return bytes;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = ascii(offset);
        const size = view.getUint32(offset + 4, true);
        if (id === "data") {
            // Streamed WAVs can declare a size larger than the data present
            return bytes.subarray(offset + 8, Math.min(bytes.length, offset + 8 + size));
        }
        offset += 8 + size + (size % 2);
    }
    return new Uint8Array(0);
}

function decodeBase64(base64: string): Uint8Array {
    const binary = window.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function speakingRateFor(voiceName: string, ratePercent: number): number {
    const max = /Chirp/i.test(voiceName) ? MAX_CHIRP_RATE : MAX_RATE;
    const rate = Math.min(max, Math.max(MIN_RATE, ratePercent / 100));
    if (rate !== ratePercent / 100) {
        ztoolkit.log(`Google rate ${ratePercent}% is outside the range of ${voiceName}, using ${Math.round(rate * 100)}%`);
    }
    return rate;
}

class GoogleSynthesizer {
    private audioPlayer: PcmStreamPlayer;
    // Incremented on every speak and stop so work for an old request is dropped
    private session: number = 0;
    private activeControllers: Set<AbortController> = new Set();

    constructor() {
        this.audioPlayer = new PcmStreamPlayer("google", SAMPLE_RATE);
    }

    public async speak(text: string, voiceOverride?: SpeechVoiceOverride): Promise<void> {
        this.stop();
        const session = this.session;

        const { apiKey } = getGoogleConfig();
        const languageCode = (voiceOverride?.language ?? getPref("google.language") as string ?? "").trim();
        const voiceName = (voiceOverride?.voice ?? getPref("google.voice") as string ?? "").trim();
        if (!apiKey || !languageCode || !voiceName) {
            ztoolkit.log(`Google TTS configuration incomplete: key=${apiKey ? "set" : "missing"}, language="${languageCode}", voice="${voiceName}"`);
            throw new GoogleTtsError(ErrorCodes.CONFIG_INCOMPLETE);
        }

        const sections = splitSections(text, voiceName);
        if (sections.length === 0) {
            return;
        }
        ztoolkit.log(`Google speak: ${text.length} chars in ${sections.length} sections (${languageCode} / ${voiceName})`);

        try {
            await this.audioPlayer.startStream();
        } catch (error) {
            throw new GoogleTtsError(ErrorCodes.PLAYBACK_UNSUPPORTED);
        }
        if (session !== this.session) return;

        // Each section starts playing as soon as it arrives
        this.audioPlayer.preloadBytes = 0;
        addon.data.tts.state = "playing";

        for (const section of sections) {
            const pcm = await this.synthesize(section, apiKey, languageCode, voiceName, session);
            if (session !== this.session) return;
            await this.audioPlayer.queueAudioChunk(pcm);

            while (session === this.session && this.audioPlayer.bufferedSeconds() > MAX_SECONDS_AHEAD) {
                await new Promise(resolve => setTimeout(resolve, THROTTLE_POLL_MS));
            }
            if (session !== this.session) return;
        }

        await this.audioPlayer.onSynthesisComplete();
    }

    public stop(): void {
        this.session++;
        for (const controller of this.activeControllers) {
            controller.abort();
        }
        this.activeControllers.clear();
        this.audioPlayer.stop();
    }

    public pause(): void {
        this.audioPlayer.pause();
    }

    public resume(): void {
        this.audioPlayer.resume();
    }

    public dispose(): void {
        this.stop();
        this.audioPlayer.dispose();
    }

    private async synthesize(
        text: string,
        apiKey: string,
        languageCode: string,
        voiceName: string,
        session: number,
        depth: number = 0
    ): Promise<Uint8Array> {
        const controller = new window.AbortController();
        this.activeControllers.add(controller);

        try {
            for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
                let response: Response;
                try {
                    response = await fetch(`${API_BASE}/text:synthesize`, {
                        method: "POST",
                        headers: {
                            "X-Goog-Api-Key": apiKey,
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            input: { text },
                            voice: { languageCode, name: voiceName },
                            audioConfig: {
                                audioEncoding: "LINEAR16",
                                sampleRateHertz: SAMPLE_RATE,
                                speakingRate: speakingRateFor(voiceName, getPref("google.rate") as number || 100),
                            },
                        }),
                        signal: controller.signal,
                    });
                } catch (error) {
                    if (session !== this.session || (error instanceof Error && error.name === "AbortError")) {
                        const aborted = new Error("Request cancelled");
                        aborted.name = "AbortError";
                        throw aborted;
                    }
                    ztoolkit.log(`Google TTS network error (attempt ${attempt + 1}): ${error}`);
                    if (attempt < RETRY_DELAYS_MS.length) {
                        await abortableDelay(retryDelayMs(null, attempt), controller.signal);
                        if (session !== this.session) {
                            const aborted = new Error("Request cancelled");
                            aborted.name = "AbortError";
                            throw aborted;
                        }
                        continue;
                    }
                    throw new GoogleTtsError(ErrorCodes.CONNECTION_FAILED);
                }

                if (!response.ok) {
                    const errorText = await response.text();
                    const detail = extractGoogleErrorMessage(errorText);
                    ztoolkit.log(`Google TTS API error (attempt ${attempt + 1}): ${response.status} ${response.statusText} - ${errorText}`);

                    if (response.status === 401 || response.status === 403) {
                        throw new GoogleTtsError(ErrorCodes.AUTH_FAILED, detail);
                    }

                    // If Google still considers a sentence/chunk too long, split it and retry both halves
                    if (response.status === 400 && /too long/i.test(errorText) && depth < MAX_SPLIT_DEPTH) {
                        const halves = bisectSection(text);
                        if (halves) {
                            ztoolkit.log(`Google TTS section rejected as too long (${utf8ByteLength(text)} bytes); splitting in half (depth ${depth + 1})`);
                            const leftPcm = await this.synthesize(halves[0], apiKey, languageCode, voiceName, session, depth + 1);
                            if (session !== this.session) {
                                const aborted = new Error("Request cancelled");
                                aborted.name = "AbortError";
                                throw aborted;
                            }
                            const rightPcm = await this.synthesize(halves[1], apiKey, languageCode, voiceName, session, depth + 1);
                            return concatUint8Arrays(leftPcm, rightPcm);
                        }
                    }

                    const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
                    if (retryable && attempt < RETRY_DELAYS_MS.length) {
                        await abortableDelay(retryDelayMs(response, attempt), controller.signal);
                        if (session !== this.session) {
                            const aborted = new Error("Request cancelled");
                            aborted.name = "AbortError";
                            throw aborted;
                        }
                        continue;
                    }

                    if (response.status === 429) {
                        throw new GoogleTtsError(ErrorCodes.RATE_LIMITED, detail);
                    }
                    throw new GoogleTtsError(ErrorCodes.API_ERROR, detail);
                }

                const json = await response.json() as { audioContent?: string };
                if (!json.audioContent) {
                    ztoolkit.log("Google TTS response had no audioContent");
                    throw new GoogleTtsError(ErrorCodes.API_ERROR);
                }
                return extractWavPcm(decodeBase64(json.audioContent));
            }
            throw new GoogleTtsError(ErrorCodes.API_ERROR);
        } catch (error) {
            if (session !== this.session || (error instanceof Error && error.name === "AbortError")) {
                const aborted = new Error("Request cancelled");
                aborted.name = "AbortError";
                throw aborted;
            }
            if (error instanceof GoogleTtsError) {
                throw error;
            }
            if (error instanceof Error && (Object.values(ErrorCodes) as string[]).includes(error.message)) {
                throw error;
            }
            ztoolkit.log(`Google TTS network error: ${error}`);
            throw new GoogleTtsError(ErrorCodes.CONNECTION_FAILED);
        } finally {
            this.activeControllers.delete(controller);
        }
    }
}

// Singleton instance management
let synthesizer: GoogleSynthesizer | null = null;

function getSynthesizer(): GoogleSynthesizer {
    if (!synthesizer) {
        synthesizer = new GoogleSynthesizer();
    }
    return synthesizer;
}

function setDefaultPrefs(): void {
    if (!getPref("google.apiKey")) {
        setPref("google.apiKey", "");
    }
    if (!getPref("google.language")) {
        setPref("google.language", "en-US");
    }
    if (!getPref("google.volume")) {
        setPref("google.volume", 100);
    }
    if (!getPref("google.rate")) {
        setPref("google.rate", 100);
    }
    // No default voice - user must select after fetching from API
}

async function initEngine(): Promise<void> {
    // Initialization always succeeds; the key is checked when speaking,
    // so users can configure the engine after installation
    return Promise.resolve();
}

// The preference overrides the GOOGLE_TTS_API_KEY environment variable
function getGoogleConfig(): { apiKey: string } {
    let apiKey = "";

    try {
        // @ts-ignore - nsIEnvironment not in type definitions
        const env = Components.classes["@mozilla.org/process/environment;1"]
            .getService(Components.interfaces.nsIEnvironment);
        if (env.exists("GOOGLE_TTS_API_KEY")) {
            apiKey = env.get("GOOGLE_TTS_API_KEY");
        }
    } catch (error) {
        ztoolkit.log(`Failed to read Google environment variable: ${error}`);
    }

    const prefKey = (getPref("google.apiKey") as string || "").trim();
    if (prefKey) {
        apiKey = prefKey;
    }

    return { apiKey: apiKey.trim() };
}

function speak(text: string, voiceOverride?: SpeechVoiceOverride): void {
    getSynthesizer().speak(text, voiceOverride).catch((error) => {
        if (error?.name === "AbortError") {
            return; // Stopped or replaced by a newer request
        }
        ztoolkit.log(`Google TTS error: ${error}`);

        const known = (Object.values(ErrorCodes) as string[]).includes(error?.message);
        const errorKey = known ? error.message : "other";
        const detail = error instanceof GoogleTtsError ? error.detail : undefined;

        // Stop so an error in a later section does not leave earlier audio queued
        synthesizer?.stop();
        const lines: [string, ...string[]] = [
            getString("popup-engineErrorTitle", { args: { engine: "google" } }),
            getString("popup-engineErrorCause", { args: { engine: "google", cause: errorKey } }),
        ];
        if (detail) {
            lines.push(detail);
        }
        notifyGeneric(lines, "error");
        addon.data.tts.state = "idle";
    });
}

function stop(): void {
    if (synthesizer) {
        synthesizer.stop();
    }
    addon.data.tts.state = "idle";
}

function pause(): void {
    if (synthesizer) {
        synthesizer.pause();
    }
}

function resume(): void {
    if (synthesizer) {
        synthesizer.resume();
    }
}

function dispose(): void {
    if (synthesizer) {
        synthesizer.dispose();
        synthesizer = null;
    }
}

// Extras for preferences UI
async function getAllVoices(): Promise<{ success: boolean; voices: GoogleVoice[] }> {
    const { apiKey } = getGoogleConfig();
    if (!apiKey) {
        ztoolkit.log("No Google API key available");
        return { success: false, voices: [] };
    }

    try {
        const response = await fetch(`${API_BASE}/voices`, {
            method: "GET",
            headers: { "X-Goog-Api-Key": apiKey },
        });
        if (!response.ok) {
            ztoolkit.log(`Failed to fetch Google voices: ${response.status} ${response.statusText}`);
            return { success: false, voices: [] };
        }

        const json = await response.json() as { voices?: GoogleVoice[] };
        if (!Array.isArray(json.voices)) {
            ztoolkit.log("Invalid response format from Google voices API");
            return { success: false, voices: [] };
        }
        return { success: true, voices: json.voices };
    } catch (error) {
        ztoolkit.log(`Error fetching voices from Google: ${error}`);
        return { success: false, voices: [] };
    }
}

function extractLanguages(voices: GoogleVoice[]): string[] {
    const languages = new Set<string>();
    for (const voice of voices) {
        if (!isSupportedVoice(voice)) {
            continue;
        }
        for (const code of voice.languageCodes ?? []) {
            languages.add(code);
        }
    }
    return Array.from(languages).sort();
}

function filterVoicesByLanguage(voices: GoogleVoice[], language: string): string[] {
    return voices
        .filter(voice => isSupportedVoice(voice) && (voice.languageCodes ?? []).includes(language))
        .map(voice => voice.name)
        .filter(name => name)
        .sort();
}

export {
    // Lifecycle
    setDefaultPrefs,
    initEngine,

    // TTS Operations
    speak,
    stop,
    pause,
    resume,

    // Resource Management
    dispose,

    // Configuration & Utilities
    getGoogleConfig,
    getAllVoices,
    extractLanguages,
    filterVoicesByLanguage,
};
