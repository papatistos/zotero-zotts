import { getPref, setPref } from "./utils/prefs";

export interface LanguageVoiceEntry {
    engine: string;
    voice: string;
    language?: string;
    model?: string;
    apiUrl?: string;
}

export interface ResolvedLanguageVoice {
    language: string;
    entry: LanguageVoiceEntry;
}

const LANGUAGE_ALIASES: Record<string, string> = {
    // ISO 639-2 / 639-3 codes
    ara: "ar",
    bul: "bg",
    cat: "ca",
    ces: "cs",
    cze: "cs",
    chi: "zh",
    zho: "zh",
    dan: "da",
    deu: "de",
    ger: "de",
    dut: "nl",
    nld: "nl",
    ell: "el",
    gre: "el",
    eng: "en",
    est: "et",
    fin: "fi",
    fra: "fr",
    fre: "fr",
    heb: "he",
    hin: "hi",
    hrv: "hr",
    hun: "hu",
    ice: "is",
    isl: "is",
    ind: "id",
    ita: "it",
    jpn: "ja",
    kor: "ko",
    lat: "la",
    lav: "lv",
    lit: "lt",
    nno: "nn",
    nob: "nb",
    nor: "no",
    pol: "pl",
    por: "pt",
    ron: "ro",
    rum: "ro",
    rus: "ru",
    slk: "sk",
    slo: "sk",
    slv: "sl",
    spa: "es",
    srp: "sr",
    swe: "sv",
    tha: "th",
    tur: "tr",
    ukr: "uk",
    vie: "vi",

    // English and native language names
    arabic: "ar",
    "العربية": "ar",
    bulgarian: "bg",
    catalan: "ca",
    "català": "ca",
    chinese: "zh",
    mandarin: "zh",
    "中文": "zh",
    croatian: "hr",
    czech: "cs",
    "čeština": "cs",
    cestina: "cs",
    danish: "da",
    dansk: "da",
    dutch: "nl",
    nederlands: "nl",
    english: "en",
    "american english": "en-US",
    "us english": "en-US",
    "english (us)": "en-US",
    "english (united states)": "en-US",
    "british english": "en-GB",
    "uk english": "en-GB",
    "english (uk)": "en-GB",
    "english (gb)": "en-GB",
    "english (united kingdom)": "en-GB",
    "australian english": "en-AU",
    estonian: "et",
    finnish: "fi",
    suomi: "fi",
    french: "fr",
    "français": "fr",
    francais: "fr",
    german: "de",
    deutsch: "de",
    "german (germany)": "de-DE",
    "german (austria)": "de-AT",
    "german (switzerland)": "de-CH",
    greek: "el",
    "ελληνικά": "el",
    hebrew: "he",
    "עברית": "he",
    hindi: "hi",
    "हिन्दी": "hi",
    hungarian: "hu",
    magyar: "hu",
    icelandic: "is",
    "íslenska": "is",
    indonesian: "id",
    italian: "it",
    italiano: "it",
    japanese: "ja",
    "日本語": "ja",
    korean: "ko",
    "한국어": "ko",
    latin: "la",
    latvian: "lv",
    lithuanian: "lt",
    norwegian: "no",
    norsk: "no",
    "norwegian bokmal": "nb",
    "norwegian bokmål": "nb",
    bokmal: "nb",
    "bokmål": "nb",
    "norwegian nynorsk": "nn",
    nynorsk: "nn",
    polish: "pl",
    polski: "pl",
    portuguese: "pt",
    "português": "pt",
    portugues: "pt",
    "brazilian portuguese": "pt-BR",
    romanian: "ro",
    "română": "ro",
    russian: "ru",
    "русский": "ru",
    serbian: "sr",
    slovak: "sk",
    slovenian: "sl",
    slovene: "sl",
    spanish: "es",
    "español": "es",
    espanol: "es",
    swedish: "sv",
    svenska: "sv",
    thai: "th",
    turkish: "tr",
    "türkçe": "tr",
    turkce: "tr",
    ukrainian: "uk",
    "українська": "uk",
    vietnamese: "vi",
};

function canonicalizeBcp47(tag: string): string {
    const parts = tag.split("-").filter(Boolean);
    if (parts.length === 0) {
        return "";
    }
    const primaryLower = parts[0].toLowerCase();
    const mappedPrimary = LANGUAGE_ALIASES[primaryLower] || primaryLower;
    if (parts.length === 1) {
        return mappedPrimary;
    }

    const formatted = [mappedPrimary.split("-")[0]];
    for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
        if (part.length === 2 && /^[a-zA-Z]{2}$/.test(part)) {
            formatted.push(part.toUpperCase());
        } else if (part.length === 4 && /^[a-zA-Z]{4}$/.test(part)) {
            formatted.push(part[0].toUpperCase() + part.slice(1).toLowerCase());
        } else {
            formatted.push(part.toLowerCase());
        }
    }
    return formatted.join("-");
}

export function normalizeLanguageTag(raw: string): string {
    let trimmed = (raw || "").trim();
    while (
        (trimmed.startsWith("(") && trimmed.endsWith(")"))
        || (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
        trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed) {
        return "";
    }

    const lower = trimmed.toLowerCase().replace(/\s+/g, " ");
    if (LANGUAGE_ALIASES[lower]) {
        return LANGUAGE_ALIASES[lower];
    }

    // Handle "Language (Region)" strings not explicitly in the alias table
    const parenMatch = /^([a-zA-Z\u00C0-\u024F]+)\s*\(([a-zA-Z]{2})\)$/.exec(trimmed);
    if (parenMatch) {
        const base = LANGUAGE_ALIASES[parenMatch[1].toLowerCase()];
        if (base) {
            return `${base.split("-")[0]}-${parenMatch[2].toUpperCase()}`;
        }
    }

    const hyphenated = trimmed.replace(/_/g, "-");
    if (/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(hyphenated)) {
        return canonicalizeBcp47(hyphenated);
    }

    return "";
}

export function parseLanguageField(raw: string): string[] {
    if (!raw || !raw.trim()) {
        return [];
    }
    const parts = raw.split(/[,;/|]+/);
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
        const normalized = normalizeLanguageTag(part);
        if (normalized && !seen.has(normalized.toLowerCase())) {
            seen.add(normalized.toLowerCase());
            result.push(normalized);
        }
    }
    return result;
}

export function primaryLanguageSubtag(tag: string): string {
    return tag.split("-")[0].toLowerCase();
}

export function getLanguageVoices(): Record<string, LanguageVoiceEntry> {
    const raw = getPref("languageVoices") as string | undefined;
    if (!raw) {
        return {};
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }
        const entries: Record<string, LanguageVoiceEntry> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            const normalizedKey = normalizeLanguageTag(key);
            if (!normalizedKey || !value || typeof value !== "object") {
                continue;
            }
            const candidate = value as Partial<LanguageVoiceEntry>;
            if (typeof candidate.engine === "string" && candidate.engine.trim()
                && typeof candidate.voice === "string" && candidate.voice.trim()) {
                entries[normalizedKey] = {
                    engine: candidate.engine.trim(),
                    voice: candidate.voice.trim(),
                    ...(typeof candidate.language === "string" && candidate.language.trim() ? { language: candidate.language.trim() } : {}),
                    ...(typeof candidate.model === "string" && candidate.model.trim() ? { model: candidate.model.trim() } : {}),
                    ...(typeof candidate.apiUrl === "string" && candidate.apiUrl.trim() ? { apiUrl: candidate.apiUrl.trim() } : {}),
                };
            }
        }
        return entries;
    } catch {
        return {};
    }
}

export function saveLanguageVoices(entries: Record<string, LanguageVoiceEntry>): void {
    const sorted: Record<string, LanguageVoiceEntry> = {};
    for (const key of Object.keys(entries).sort((a, b) => a.localeCompare(b))) {
        sorted[key] = entries[key];
    }
    setPref("languageVoices", JSON.stringify(sorted));
}

export function constructCurrentLanguageVoice(): LanguageVoiceEntry | null {
    const engine = (getPref("ttsEngine.current") as string || "").trim();
    if (!engine) {
        return null;
    }

    const voice = (getPref(`${engine}.voice`) as string || "").trim();
    if (!voice) {
        return null;
    }

    const entry: LanguageVoiceEntry = { engine, voice };

    if (engine === "google" || engine === "azure" || engine === "kokoro") {
        const language = (getPref(`${engine}.language`) as string || "").trim();
        if (language) {
            entry.language = language;
        }
    }
    if (engine === "openai" || engine === "local" || engine === "kokoro") {
        const model = (getPref(`${engine}.model`) as string || "").trim();
        if (model) {
            entry.model = model;
        }
    }
    if (engine === "local" || engine === "kokoro") {
        const apiUrl = (getPref(`${engine}.apiUrl`) as string || "").trim();
        if (apiUrl) {
            entry.apiUrl = apiUrl;
        }
    }

    return entry;
}

export function suggestLanguageForCurrentEngine(): string {
    const engine = (getPref("ttsEngine.current") as string || "").trim();
    if (engine === "google" || engine === "azure" || engine === "kokoro") {
        const engineLang = (getPref(`${engine}.language`) as string || "").trim();
        const normalized = normalizeLanguageTag(engineLang);
        if (normalized) {
            return primaryLanguageSubtag(normalized);
        }
    }
    return "";
}

export function setLanguageVoice(langInput: string, entry?: LanguageVoiceEntry | null): string | null {
    const normalized = normalizeLanguageTag(langInput);
    if (!normalized) {
        return null;
    }

    const resolvedEntry = entry ?? constructCurrentLanguageVoice();
    if (!resolvedEntry || !resolvedEntry.engine || !resolvedEntry.voice) {
        return null;
    }

    const entries = getLanguageVoices();
    // Replace any existing key that differs only in casing
    for (const existingKey of Object.keys(entries)) {
        if (existingKey.toLowerCase() === normalized.toLowerCase() && existingKey !== normalized) {
            delete entries[existingKey];
        }
    }
    entries[normalized] = resolvedEntry;
    saveLanguageVoices(entries);
    return normalized;
}

export function removeLanguageVoice(langKey: string): void {
    const entries = getLanguageVoices();
    const targetLower = langKey.trim().toLowerCase();
    for (const existingKey of Object.keys(entries)) {
        if (existingKey.toLowerCase() === targetLower) {
            delete entries[existingKey];
        }
    }
    saveLanguageVoices(entries);
}

function compatiblePrimarySubtags(primary: string): string[] {
    if (primary === "nb" || primary === "nn") {
        return [primary, "no"];
    }
    if (primary === "no") {
        return ["no", "nb", "nn"];
    }
    return [primary];
}

export function matchLanguageVoice(
    rawLanguage: string,
    entries: Record<string, LanguageVoiceEntry> = getLanguageVoices()
): ResolvedLanguageVoice | null {
    const candidates = parseLanguageField(rawLanguage);
    if (candidates.length === 0) {
        return null;
    }

    const keys = Object.keys(entries).sort((a, b) => a.localeCompare(b));
    if (keys.length === 0) {
        return null;
    }

    for (const candidate of candidates) {
        const candidateLower = candidate.toLowerCase();

        // 1. Exact tag match (e.g. en-GB -> en-GB)
        const exact = keys.find(key => key.toLowerCase() === candidateLower);
        if (exact) {
            return { language: exact, entry: entries[exact] };
        }

        // 2. Primary language exact match (e.g. en-GB -> en)
        const primaries = compatiblePrimarySubtags(primaryLanguageSubtag(candidate));
        for (const primary of primaries) {
            const primaryExact = keys.find(key => key.toLowerCase() === primary);
            if (primaryExact) {
                return { language: primaryExact, entry: entries[primaryExact] };
            }
        }

        // 3. Saved regional entry with the same primary language (e.g. de or de-AT -> de-DE)
        for (const primary of primaries) {
            const regional = keys.find(key => primaryLanguageSubtag(key) === primary);
            if (regional) {
                return { language: regional, entry: entries[regional] };
            }
        }
    }

    return null;
}

export function resolveLanguageVoice(rawLanguage?: string): ResolvedLanguageVoice | null {
    if (getPref("autoLanguage.enabled") === false) {
        return null;
    }
    if (!rawLanguage || !rawLanguage.trim()) {
        return null;
    }
    return matchLanguageVoice(rawLanguage);
}

export function findPreferredVoiceForEngineLanguage(engine: string, language: string): string | null {
    const normalized = normalizeLanguageTag(language);
    if (!normalized) {
        return null;
    }
    const entries = getLanguageVoices();
    const engineEntries: Record<string, LanguageVoiceEntry> = {};
    for (const [key, entry] of Object.entries(entries)) {
        if (entry.engine === engine) {
            engineEntries[key] = entry;
        }
    }
    const match = matchLanguageVoice(normalized, engineEntries);
    return match ? match.entry.voice : null;
}

export function getItemLanguage(item?: Zotero.Item | null): string {
    if (!item) {
        return "";
    }
    try {
        const direct = typeof item.getField === "function" ? String(item.getField("language") || "").trim() : "";
        if (direct) {
            return direct;
        }
        const parent = item.parentItem
            || (typeof item.parentItemID === "number" ? Zotero.Items.get(item.parentItemID) : null);
        if (parent && typeof parent.getField === "function") {
            return String(parent.getField("language") || "").trim();
        }
    } catch (error) {
        ztoolkit.log(`Failed to read item language: ${error}`);
    }
    return "";
}

export function getReaderLanguage(reader?: _ZoteroTypes.ReaderInstance | null): string {
    if (!reader?.itemID) {
        return "";
    }
    try {
        const item = Zotero.Items.get(reader.itemID);
        return getItemLanguage(item);
    } catch (error) {
        ztoolkit.log(`Failed to read reader item language: ${error}`);
    }
    return "";
}
