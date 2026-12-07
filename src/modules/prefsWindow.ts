import { config, repository } from "../../package.json"
import { getString } from "./utils/locale";
import { getPref, setPref } from "./utils/prefs";
import { addFavourite, removeFavourite } from "./favourites";
import {
    findPreferredVoiceForEngineLanguage,
    getLanguageVoices,
    removeLanguageVoice,
    setLanguageVoice,
    suggestLanguageForCurrentEngine,
} from "./languageVoices";

// Azure voices cache (in-memory, cleared on reload)
let azureVoicesCache: any[] | null = null;
let lastAzureKey: string = "";
let lastAzureRegion: string = "";

// Google voices cache (in-memory, cleared on reload)
let googleVoicesCache: any[] | null = null;
let lastGoogleKey: string = "";

// OpenAI cache
let lastOpenAIKey: string = "";

// Kokoro caches (in-memory, cleared on reload)
let kokoroModelsCache: any[] | null = null;
let kokoroVoicesCache: any[] | null = null;
let kokoroLangsCache: any[] | null = null;
let kokoroResolvedBaseUrl: string | null = null;
let lastKokoroApiUrl: string = "";
let kokoroFetchGeneration = 0;

// Kokoro API fetch helpers (standalone — no dependency on engine module loading)
async function kokoroFetchJson(url: string): Promise<any[]> {
    try {
        const response = await fetch(url, {
            method: "GET",
            headers: { "Accept": "application/json" },
        });
        if (!response.ok) return [];
        const data: any = await response.json();
        return Array.isArray(data) ? data : (data.data || data.models || data.voices || data.langs || data.languages || []);
    } catch {
        return [];
    }
}

/**
 * Auto-detect the correct API base URL by probing known path patterns.
 * User enters just the host (e.g. http://kokoro-web.local) and we find
 * whether the API lives at /api/v1, /v1, or root.
 */
async function kokoroResolveBaseUrl(userUrl: string): Promise<string | null> {
    // Strip trailing slashes
    const base = userUrl.replace(/\/+$/, "");
    const withoutV1 = base.replace(/\/v1$/, "");

    // Probe both common base forms:
    //   host          -> host/v1/audio/...
    //   host/api      -> host/api/v1/audio/...
    // This also accepts pasted API URLs like host/api/v1 by normalizing the
    // trailing /v1 before probing.
    const candidates = Array.from(new Set([
        withoutV1,
        withoutV1.endsWith("/api") ? withoutV1.slice(0, -4) : `${withoutV1}/api`,
    ].filter((candidate) => candidate.length > 0)));

    for (const candidate of candidates) {
        try {
            const response = await fetch(`${candidate}/v1/audio/voices`, {
                method: "GET",
                headers: { "Accept": "application/json" },
            });
            if (response.ok) {
                const data = await response.json();
                if (Array.isArray(data) && data.length > 0) {
                    ztoolkit.log(`Kokoro API resolved: ${candidate}`);
                    return candidate;
                }
            }
        } catch {
            // try next candidate
        }
    }

    ztoolkit.log(`Kokoro API: no valid endpoint found for ${base}`);
    return null;
}

// Lazy-load config functions to avoid loading heavy modules on startup
async function getAzureConfigLazy(): Promise<{ key: string; region: string }> {
    const azureModule = addon.data.tts.engines["azure"]?.extras;
    if (azureModule?.getAzureConfig) {
        return azureModule.getAzureConfig();
    }
    // Fallback: read from prefs directly
    return {
        key: (getPref("azure.subscriptionKey") as string || "").trim(),
        region: (getPref("azure.region") as string || "").trim()
    };
}

async function getGoogleConfigLazy(): Promise<{ apiKey: string }> {
    const googleModule = addon.data.tts.engines["google"]?.extras;
    if (googleModule?.getGoogleConfig) {
        return googleModule.getGoogleConfig();
    }
    // Fallback: read from prefs directly
    return {
        apiKey: (getPref("google.apiKey") as string || "").trim()
    };
}

async function getOpenAIConfigLazy(): Promise<{ apiKey: string }> {
    const openaiModule = addon.data.tts.engines["openai"]?.extras;
    if (openaiModule?.getOpenAIConfig) {
        return openaiModule.getOpenAIConfig();
    }
    // Fallback: read from prefs directly
    return {
        apiKey: (getPref("openai.apiKey") as string || "").trim()
    };
}

function registerPrefsWindow() {
    Zotero.PreferencePanes.register(
        {
            pluginID: config.addonID,
            src: rootURI + "chrome/content/preferences.xhtml",
            id: config.addonInstance, // string, generated automatically
            // parent: string, allows hierarchy of panes, could be useful?
            // label: "ZoTTS",
            // image: string, defaults to icon in manifest
            scripts: [],
            stylesheets: [rootURI + "chrome/content/preferences.css"],
            helpURL: repository.url,
            // defaultXUL: boolean
        }
    ).then((e) => {})
}

// one time call on prefs pane loading
function prefsLoadHook(type: string, doc: Document) {
    // disable/grey out engines that have errored
    for (let engine in addon.data.tts.engines) {
        if (addon.data.tts.engines[engine].status === "error") {
            const engineRoot = doc.getElementById(`zotts-${engine}`)
            for (let node of engineRoot?.getElementsByTagName("*") ?? []) {
                if (node.id !== `zotts-${engine}-header`){
                    node.setAttribute("disabled", "true")
                }
            }

            // Disable radio button for failed engine (error details shown in engine's own section)
            const radioButton = doc.getElementById(`engine-${engine}`) as HTMLInputElement
            if (radioButton) {
                radioButton.setAttribute("disabled", "true")
            }

            // Hide settings section for failed engine
            const settingsSection = doc.getElementById(`${config.addonRef}-${engine}`)
            if (settingsSection) {
                settingsSection.style.display = "none"
            }
        }
    }

    // populate voices list for Web Speech
    if (addon.data.tts.engines.webSpeech?.extras?.populateVoiceList) {
        addon.data.tts.engines.webSpeech.extras.populateVoiceList(doc)
    }

    // Initialize Azure voices (async, but we don't wait for it)
    updateAzureVoices(doc);

    // Initialize Google voices (async, but we don't wait for it)
    updateGoogleVoices(doc);

    // shortcuts section modelled on core Zotero
    for (let label of Array.from(doc.querySelectorAll(".modifier")) as Element[]) {
        // Display the appropriate modifier keys for the platform
        if (label.classList.contains("optional-shift")) {
            label.textContent = Zotero.isMac ?
                "Cmd (+ Shift) +" :
                "Ctrl (+ Shift) +"
        } else if (label.classList.contains("required-shift")) {
            label.textContent = Zotero.isMac ?
                "Cmd + Shift +" :
                "Ctrl + Shift +"
        }
    }

    // since subs aren't bound directly, it's value must be set manually on load
    (doc.getElementById(`${config.addonRef}-advanced-subs-input`) as
        // @ts-ignore
        HTMLParagraphElement).value = getPref("subs.customSubs")
    
    // set minSegmentSize radiogroup value from pref (number -> string for UI)
    const minSegmentSizeRadio = doc.getElementById("azure-minSegmentSize") as unknown as XULRadioGroupElement;
    if (minSegmentSizeRadio) {
        const value = getPref("azure.minSegmentSize") as number || 8;
        minSegmentSizeRadio.value = String(value);
    }

    // set default test text for Azure
    const azureTestText = doc.getElementById("azure-testText") as HTMLInputElement;
    if (azureTestText) {
        azureTestText.value = getString("speak-testVoice");
    }

    // set default test text for Google
    const googleTestText = doc.getElementById("google-testText") as HTMLInputElement;
    if (googleTestText) {
        googleTestText.value = getString("speak-testVoice");
    }

    // set default test text for OpenAI
    const openaiTestText = doc.getElementById("openai-testText") as HTMLInputElement;
    if (openaiTestText) {
        openaiTestText.value = getString("speak-testVoice");
    }

    // Initialize OpenAI controls
    updateOpenAIControls(doc);

    // set default test text for Kokoro
    const kokoroTestText = doc.getElementById("kokoro-testText") as HTMLInputElement;
    if (kokoroTestText) {
        kokoroTestText.value = getString("speak-testVoice");
    }

    // Initialize Kokoro controls
    updateKokoroControls(doc);

    // do refresh to set warning if needed
    prefsRefreshHook("load", doc)
}

// called whenever prefs pane needs to respond interactively to input,
// dispatch to other functions based on passed in type
function prefsRefreshHook(type: string, doc: Document) {
    if (type === "load") {
        setTimeout(() => {
            updateTTSEngineStatuses(doc)
            setSubsTextareaWarning(doc)
            setSubsCiteOverall(doc)
            refreshFavesList(doc)
            refreshLanguageVoicesList(doc)
            syncLanguageVoiceSuggestion(doc)
            updateTestVoiceButtons(doc)
        },10)
    } else if (type === "engine-change") {
        handleEngineChange(doc)
    } else if (type === "azure-key-change" || type === "azure-region-change") {
        handleAzureKeyRegionChange(doc)
    } else if (type === "azure-language-change") {
        handleAzureLanguageChange(doc)
    } else if (type === "azure-voice-change") {
        updateTestVoiceButtons(doc)
    } else if (type === "azure-minSegmentSize-change") {
        handleAzureMinSegmentSizeChange(doc)
    } else if (type === "google-key-change") {
        handleGoogleKeyChange(doc)
    } else if (type === "google-language-change") {
        handleGoogleLanguageChange(doc)
    } else if (type === "google-voice-change") {
        updateTestVoiceButtons(doc)
    } else if (type === "openai-key-change") {
        handleOpenAIKeyChange(doc)
    } else if (type === "openai-model-change" || type === "openai-voice-change") {
        updateTestVoiceButtons(doc)
    } else if (type === "kokoro-apiUrl-change") {
        handleKokoroApiUrlChange(doc)
    } else if (type === "kokoro-language-change") {
        handleKokoroLanguageChange(doc)
    } else if (type === "kokoro-model-change" || type === "kokoro-voice-change") {
        updateTestVoiceButtons(doc)
    } else if (type === "subs-text") {
        setSubsTextareaWarning(doc)
    } else if (type === "subs-cite-overall") {
        setSubsCiteSubitems(doc)
    } else if (type === "subs-cite-subitem") {
        setSubsCiteOverall(doc)
    } else if (type === "faves-add-voice") {
        addNewFavourite(doc)
    } else if (type === "faves-remove-voice") {
        removeSelectedFavourite(doc)
    } else if (type === "langVoices-set") {
        setCurrentLanguageVoice(doc)
    } else if (type === "langVoices-remove") {
        removeSelectedLanguageVoice(doc)
    }
}

function handleEngineChange(doc: Document): void {
    const radiogroup = doc.querySelector('radiogroup[preference*="ttsEngine.current"]') as unknown as XULRadioGroupElement;
    const selectedEngine = radiogroup?.value as string;

    if (selectedEngine && selectedEngine !== addon.data.tts.current) {
        // Dispose of the previous engine before switching
        const previousEngine = addon.data.tts.current;
        const prevEngineData = addon.data.tts.engines[previousEngine];
        
        if (prevEngineData?.extras?.dispose) {
            try {
                ztoolkit.log(`Disposing ${previousEngine} engine before switching to ${selectedEngine}`);
                prevEngineData.extras.dispose();
            } catch (error) {
                ztoolkit.log(`Error disposing ${previousEngine} engine: ${error}`);
            }
        }
        
        addon.data.tts.current = selectedEngine;
        syncLanguageVoiceSuggestion(doc, true);
    }
}

function updateTTSEngineStatuses(doc: Document) {
    for (const key in addon.data.tts.engines) {
        const statusPara = doc.getElementById(`${key}-status`)
        if (!statusPara) {
            continue // no status exists for this engine
        }

        if (addon.data.tts.engines[key]?.status === "ready") {
            doc.l10n?.setAttributes(
              statusPara,
              `${config.addonRef}-pref-status-allGood`,
              {
                  "engine": key
              })
            statusPara.style.color = "#94bd3a"
        } else {
            doc.l10n?.setAttributes(
              statusPara,
              `${config.addonRef}-pref-status-error`,
              {
                  "engine": key,
                  "cause": addon.data.tts.engines[key].errorMsg ?? ""
              })
            statusPara.style.color = "tomato"
        }
    }
}

// Test Voice button management
function updateTestVoiceButtons(doc: Document): void {
    // Update Azure Test Voice button (async)
    updateAzureTestVoiceButton(doc);

    // Update Google Test Voice button (async)
    updateGoogleTestVoiceButton(doc);

    // Update OpenAI Test Voice button (async)
    updateOpenAITestVoiceButton(doc);

    // Update Kokoro Test Voice button
    updateKokoroTestVoiceButton(doc);
}

async function updateAzureTestVoiceButton(doc: Document): Promise<void> {
    const azureBtn = doc.getElementById("azure-testVoice-btn") as HTMLButtonElement;
    if (azureBtn) {
        // Start with config values (env vars + preferences)
        const azureConfig = await getAzureConfigLazy();
        let key = azureConfig.key;
        let region = azureConfig.region;

        // Override with UI input if present (captures real-time changes)
        const keyInput = doc.getElementById("azure-key") as HTMLInputElement;
        const regionInput = doc.getElementById("azure-region") as HTMLInputElement;

        const uiKey = (keyInput?.value || "").trim();
        const uiRegion = (regionInput?.value || "").trim();

        if (uiKey) key = uiKey;
        if (uiRegion) region = uiRegion;

        // Read language and voice from UI
        const languageMenu = doc.getElementById("azure-language") as unknown as XULMenuListElement;
        const voiceMenu = doc.getElementById("azure-voice") as unknown as XULMenuListElement;

        const language = (languageMenu?.value || "").trim();
        const voice = (voiceMenu?.value || "").trim();

        const languageDisabled = languageMenu?.hasAttribute("disabled");
        const voiceDisabled = voiceMenu?.hasAttribute("disabled");

        // Enable only if all required fields have values and controls are not disabled
        if (key && region && language && voice && !languageDisabled && !voiceDisabled) {
            azureBtn.removeAttribute("disabled");
        } else {
            azureBtn.setAttribute("disabled", "true");
        }
    }
}

async function updateOpenAITestVoiceButton(doc: Document): Promise<void> {
    // Update OpenAI Test Voice button
    const openaiBtn = doc.getElementById("openai-testVoice-btn") as HTMLButtonElement;
    if (openaiBtn) {
        // Start with config values (env vars + preferences)
        const openaiConfig = await getOpenAIConfigLazy();
        let apiKey = openaiConfig.apiKey;

        // Override with UI input if present (captures real-time changes)
        const keyInput = doc.getElementById("openai-key") as HTMLInputElement;
        const uiKey = (keyInput?.value || "").trim();
        if (uiKey) apiKey = uiKey;

        // Read model and voice from UI
        const modelMenu = doc.getElementById("openai-model") as unknown as XULMenuListElement;
        const voiceMenu = doc.getElementById("openai-voice") as unknown as XULMenuListElement;

        const model = (modelMenu?.value || "").trim();
        const voice = (voiceMenu?.value || "").trim();

        // Enable only if API key, model, and voice are set
        if (apiKey && model && voice) {
            openaiBtn.removeAttribute("disabled");
        } else {
            openaiBtn.setAttribute("disabled", "true");
        }
    }
}

function handleAzureKeyRegionChange(doc: Document): void {
    handleAzureKeyRegionChangeAsync(doc);
}

async function handleAzureKeyRegionChangeAsync(doc: Document): Promise<void> {
    const { key: currentKey, region: currentRegion } = await getAzureConfigLazy();

    // Check if values actually changed
    const keyChanged = currentKey !== lastAzureKey;
    const regionChanged = currentRegion !== lastAzureRegion;

    if (keyChanged || regionChanged) {
        lastAzureKey = currentKey;
        lastAzureRegion = currentRegion;

        // Reset Azure connection to force reconnection with new credentials
        addon.data.tts.engines["azure"]?.extras?.resetConnection?.();

        // If we have cache, don't do anything
        if (azureVoicesCache) {
            return;
        }

        // No cache, attempt to fetch
        updateAzureVoices(doc);
    }
}

function handleAzureLanguageChange(doc: Document): void {
    const languageMenu = doc.getElementById("azure-language") as unknown as XULMenuListElement;
    const language = languageMenu?.value;

    // If we have cache, populate voices for the new language
    if (azureVoicesCache && language) {
        populateAzureVoices(doc, azureVoicesCache, language, true);
        syncLanguageVoiceSuggestion(doc, true);
        updateTestVoiceButtons(doc);
    }
}

// Azure voice management functions
async function updateAzureVoices(doc: Document): Promise<void> {
    // If we already have cache, use it to populate UI
    if (azureVoicesCache) {
        unlockAzureControls(doc);
        populateAzureLanguages(doc, azureVoicesCache);
        const currentLang = getPref("azure.language") as string;
        if (currentLang) {
            populateAzureVoices(doc, azureVoicesCache, currentLang);
        }
        updateTestVoiceButtons(doc);
        return;
    }

    const { key, region } = await getAzureConfigLazy();

    // If either is empty, lock controls
    if (!key || !region) {
        lockAzureControls(doc);
        return;
    }

    // Fetch voices from API
    const azureModule = addon.data.tts.engines["azure"]?.extras;
    if (!azureModule || !azureModule.getAllVoices) {
        ztoolkit.log("Azure module not available");
        lockAzureControls(doc);
        return;
    }

    const result = await azureModule.getAllVoices();

    if (result.success && result.voices.length > 0) {
        // Cache the voices
        azureVoicesCache = result.voices;

        // Unlock controls
        unlockAzureControls(doc);

        // Populate language list
        populateAzureLanguages(doc, result.voices);

        // Populate voices for current language
        const currentLang = getPref("azure.language") as string;
        if (currentLang) {
            populateAzureVoices(doc, result.voices, currentLang);
        }

        // Update test button state after populating voices
        updateTestVoiceButtons(doc);
    } else {
        lockAzureControls(doc);
    }
}

function populateAzureLanguages(doc: Document, voices: any[]): void {
    const languageMenu = doc.getElementById("azure-language") as unknown as XULMenuListElement;
    const languagePopup = doc.getElementById("azure-language-popup");

    if (!languageMenu || !languagePopup) {
        return;
    }

    const azureModule = addon.data.tts.engines["azure"]?.extras;
    if (!azureModule || !azureModule.extractLanguages) {
        return;
    }

    const languages = azureModule.extractLanguages(voices);

    // Clear existing options
    languagePopup.innerHTML = '';

    // Add all language options
    languages.forEach((lang: string) => {
        const item = doc.createXULElement("menuitem");
        item.setAttribute("label", lang);
        item.setAttribute("value", lang);
        languagePopup.appendChild(item);
    });

    // Check if current pref value is in the list
    const currentLang = getPref("azure.language") as string;
    if (currentLang && languages.includes(currentLang)) {
        languageMenu.value = currentLang;
    } else {
        // Value not in list, show empty but don't modify pref
        languageMenu.selectedIndex = -1;
    }
}

function populateAzureVoices(doc: Document, voices: any[], language: string, syncPrefOnMismatch: boolean = false): void {
    const voiceMenu = doc.getElementById("azure-voice") as unknown as XULMenuListElement;
    const voicePopup = doc.getElementById("azure-voice-popup");

    if (!voiceMenu || !voicePopup) {
        return;
    }

    const azureModule = addon.data.tts.engines["azure"]?.extras;
    if (!azureModule || !azureModule.filterVoicesByLanguage) {
        return;
    }

    const voiceList = azureModule.filterVoicesByLanguage(voices, language);

    // Clear existing options
    voicePopup.innerHTML = '';

    // Add all voice options
    voiceList.forEach((voice: string) => {
        const item = doc.createXULElement("menuitem");
        item.setAttribute("label", voice);
        item.setAttribute("value", voice);
        voicePopup.appendChild(item);
    });

    // Check if current pref value is in the list
    const currentVoice = getPref("azure.voice") as string;
    if (currentVoice && voiceList.includes(currentVoice)) {
        voiceMenu.value = currentVoice;
    } else if (syncPrefOnMismatch) {
        const preferred = findPreferredVoiceForEngineLanguage("azure", language);
        if (preferred && voiceList.includes(preferred)) {
            voiceMenu.value = preferred;
            setPref("azure.voice", preferred);
        } else {
            voiceMenu.selectedIndex = -1;
            setPref("azure.voice", "");
        }
    } else {
        // Value not in list, show empty but don't modify pref
        voiceMenu.selectedIndex = -1;
    }
}

function lockAzureControls(doc: Document): void {
    const languageMenu = doc.getElementById("azure-language") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("azure-voice") as unknown as XULMenuListElement;
    const testVoiceBtn = doc.getElementById("azure-testVoice-btn") as HTMLButtonElement;

    if (languageMenu) {
        languageMenu.setAttribute("disabled", "true");
    }
    if (voiceMenu) {
        voiceMenu.setAttribute("disabled", "true");
    }
    if (testVoiceBtn) {
        testVoiceBtn.setAttribute("disabled", "true");
    }
}

function unlockAzureControls(doc: Document): void {
    const languageMenu = doc.getElementById("azure-language") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("azure-voice") as unknown as XULMenuListElement;

    if (languageMenu) {
        languageMenu.removeAttribute("disabled");
    }
    if (voiceMenu) {
        voiceMenu.removeAttribute("disabled");
    }

    // Update Test Voice button state based on current values
    updateTestVoiceButtons(doc);
}

// Google voice management functions
async function updateGoogleTestVoiceButton(doc: Document): Promise<void> {
    const googleBtn = doc.getElementById("google-testVoice-btn") as HTMLButtonElement;
    if (!googleBtn) {
        return;
    }

    // Prefer the key typed in the UI over the saved configuration
    const keyInput = doc.getElementById("google-key") as HTMLInputElement;
    const apiKey = (keyInput?.value || "").trim() || (await getGoogleConfigLazy()).apiKey;

    const languageMenu = doc.getElementById("google-language") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("google-voice") as unknown as XULMenuListElement;
    const language = (languageMenu?.value || "").trim();
    const voice = (voiceMenu?.value || "").trim();
    const disabled = languageMenu?.hasAttribute("disabled") || voiceMenu?.hasAttribute("disabled");

    if (apiKey && language && voice && !disabled) {
        googleBtn.removeAttribute("disabled");
    } else {
        googleBtn.setAttribute("disabled", "true");
    }
}

function handleGoogleKeyChange(doc: Document): void {
    handleGoogleKeyChangeAsync(doc);
}

async function handleGoogleKeyChangeAsync(doc: Document): Promise<void> {
    const { apiKey } = await getGoogleConfigLazy();
    if (apiKey !== lastGoogleKey) {
        lastGoogleKey = apiKey;
        // A different key may see different voices, or none if it is invalid
        googleVoicesCache = null;
        updateGoogleVoices(doc);
    }
}

function handleGoogleLanguageChange(doc: Document): void {
    const languageMenu = doc.getElementById("google-language") as unknown as XULMenuListElement;
    const language = languageMenu?.value;
    if (googleVoicesCache && language) {
        populateGoogleVoices(doc, googleVoicesCache, language, true);
        syncLanguageVoiceSuggestion(doc, true);
        updateTestVoiceButtons(doc);
    }
}

async function updateGoogleVoices(doc: Document): Promise<void> {
    if (!googleVoicesCache) {
        const { apiKey } = await getGoogleConfigLazy();
        lastGoogleKey = apiKey;
        const googleModule = addon.data.tts.engines["google"]?.extras;
        if (!apiKey || !googleModule?.getAllVoices) {
            setGoogleControlsLocked(doc, true);
            return;
        }

        const result = await googleModule.getAllVoices();
        if (!result.success || result.voices.length === 0) {
            setGoogleControlsLocked(doc, true);
            return;
        }
        googleVoicesCache = result.voices;
    }

    setGoogleControlsLocked(doc, false);
    populateGoogleLanguages(doc, googleVoicesCache!);
    const currentLang = getPref("google.language") as string;
    if (currentLang) {
        populateGoogleVoices(doc, googleVoicesCache!, currentLang);
    }
    updateTestVoiceButtons(doc);
}

function fillMenu(doc: Document, menuId: string, values: string[], current: string): void {
    const menu = doc.getElementById(menuId) as unknown as XULMenuListElement;
    const popup = doc.getElementById(`${menuId}-popup`);
    if (!menu || !popup) {
        return;
    }

    popup.innerHTML = '';
    values.forEach((value: string) => {
        const item = doc.createXULElement("menuitem");
        item.setAttribute("label", value);
        item.setAttribute("value", value);
        popup.appendChild(item);
    });

    if (current && values.includes(current)) {
        menu.value = current;
    } else {
        // Value not in list, show empty but don't modify pref
        menu.selectedIndex = -1;
    }
}

function populateGoogleLanguages(doc: Document, voices: any[]): void {
    const googleModule = addon.data.tts.engines["google"]?.extras;
    if (googleModule?.extractLanguages) {
        fillMenu(doc, "google-language", googleModule.extractLanguages(voices), getPref("google.language") as string);
    }
}

function populateGoogleVoices(doc: Document, voices: any[], language: string, syncPrefOnMismatch: boolean = false): void {
    const googleModule = addon.data.tts.engines["google"]?.extras;
    if (!googleModule?.filterVoicesByLanguage) {
        return;
    }
    const voiceList: string[] = googleModule.filterVoicesByLanguage(voices, language);
    const currentVoice = getPref("google.voice") as string;
    let selected = currentVoice;

    if (syncPrefOnMismatch && (!currentVoice || !voiceList.includes(currentVoice))) {
        const preferred = findPreferredVoiceForEngineLanguage("google", language);
        if (preferred && voiceList.includes(preferred)) {
            selected = preferred;
            setPref("google.voice", preferred);
        } else {
            selected = "";
            setPref("google.voice", "");
        }
    }

    fillMenu(doc, "google-voice", voiceList, selected);
}

function setGoogleControlsLocked(doc: Document, locked: boolean): void {
    const ids = locked
        ? ["google-language", "google-voice", "google-testVoice-btn"]
        : ["google-language", "google-voice"];
    for (const id of ids) {
        const element = doc.getElementById(id);
        if (locked) {
            element?.setAttribute("disabled", "true");
        } else {
            element?.removeAttribute("disabled");
        }
    }
}

// OpenAI control management functions
function handleOpenAIKeyChange(doc: Document): void {
    handleOpenAIKeyChangeAsync(doc);
}

async function handleOpenAIKeyChangeAsync(doc: Document): Promise<void> {
    const { apiKey: currentKey } = await getOpenAIConfigLazy();

    // Check if value actually changed
    if (currentKey !== lastOpenAIKey) {
        lastOpenAIKey = currentKey;
        updateOpenAIControls(doc);
    }
}

function updateOpenAIControls(doc: Document): void {
    updateOpenAIControlsAsync(doc);
}

async function updateOpenAIControlsAsync(doc: Document): Promise<void> {
    const { apiKey } = await getOpenAIConfigLazy();

    // Override with UI input if present
    const keyInput = doc.getElementById("openai-key") as HTMLInputElement;
    const uiKey = (keyInput?.value || "").trim();
    const effectiveKey = uiKey || apiKey;

    if (!effectiveKey) {
        lockOpenAIControls(doc);
    } else {
        unlockOpenAIControls(doc);
    }
}

function lockOpenAIControls(doc: Document): void {
    const modelMenu = doc.getElementById("openai-model") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("openai-voice") as unknown as XULMenuListElement;
    const testVoiceBtn = doc.getElementById("openai-testVoice-btn") as HTMLButtonElement;

    if (modelMenu) {
        modelMenu.setAttribute("disabled", "true");
    }
    if (voiceMenu) {
        voiceMenu.setAttribute("disabled", "true");
    }
    if (testVoiceBtn) {
        testVoiceBtn.setAttribute("disabled", "true");
    }
}

function unlockOpenAIControls(doc: Document): void {
    const modelMenu = doc.getElementById("openai-model") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("openai-voice") as unknown as XULMenuListElement;

    if (modelMenu) {
        modelMenu.removeAttribute("disabled");
    }
    if (voiceMenu) {
        voiceMenu.removeAttribute("disabled");
    }

    // Update Test Voice button state based on current values
    updateTestVoiceButtons(doc);
}

// ============================================================================
// Kokoro control management functions
// ============================================================================

function handleKokoroApiUrlChange(doc: Document): void {
    const apiUrlInput = doc.getElementById("kokoro-apiUrl") as HTMLInputElement;
    const currentUrl = (apiUrlInput?.value || "").trim();

    lastKokoroApiUrl = currentUrl;

    // Clear all caches including resolved base URL
    kokoroModelsCache = null;
    kokoroVoicesCache = null;
    kokoroLangsCache = null;
    kokoroResolvedBaseUrl = null;

    updateKokoroControls(doc);
}

function updateKokoroControls(doc: Document): void {
    const userUrl = getKokoroApiUrlFromUI(doc);
    const fetchGeneration = ++kokoroFetchGeneration;
    lastKokoroApiUrl = userUrl;

    if (!userUrl) {
        lockKokoroControls(doc);
        return;
    }

    // If we have caches, use them
    if (kokoroModelsCache && kokoroVoicesCache && kokoroLangsCache) {
        unlockKokoroControls(doc);
        populateKokoroLanguages(doc, kokoroLangsCache, kokoroVoicesCache);
        populateKokoroModels(doc, kokoroModelsCache);
        const currentLang = getPref("kokoro.language") as string;
        populateKokoroVoices(doc, kokoroVoicesCache, currentLang);
        updateTestVoiceButtons(doc);
        return;
    }

    // Lock controls while probing/fetching
    lockKokoroControls(doc);

    // Auto-detect API base URL, then fetch all endpoints
    (async () => {
        // Resolve the base URL (probe known path patterns)
        const baseUrl = kokoroResolvedBaseUrl || await kokoroResolveBaseUrl(userUrl);
        if (fetchGeneration !== kokoroFetchGeneration) {
            return;
        }
        if (!baseUrl) {
            ztoolkit.log("Kokoro API: could not find API at " + userUrl);
            lockKokoroControls(doc);
            return;
        }

        kokoroResolvedBaseUrl = baseUrl;

        // Save the resolved base URL to the pref so the engine uses it for speech
        setPref("kokoro.apiUrl", baseUrl);

        const [models, voices, langs] = await Promise.all([
            kokoroFetchJson(`${baseUrl}/v1/audio/models`),
            kokoroFetchJson(`${baseUrl}/v1/audio/voices`),
            kokoroFetchJson(`${baseUrl}/v1/audio/langs`),
        ]);

        if (fetchGeneration !== kokoroFetchGeneration) {
            return;
        }

        if (models.length > 0) kokoroModelsCache = models;
        if (voices.length > 0) kokoroVoicesCache = voices;
        if (langs.length > 0) kokoroLangsCache = langs;

        if (kokoroVoicesCache) {
            unlockKokoroControls(doc);
            populateKokoroLanguages(doc, kokoroLangsCache || [], kokoroVoicesCache);
            if (kokoroModelsCache) {
                populateKokoroModels(doc, kokoroModelsCache);
            }
            const currentLang = getPref("kokoro.language") as string;
            populateKokoroVoices(doc, kokoroVoicesCache, currentLang);
            updateTestVoiceButtons(doc);
        } else {
            ztoolkit.log("Kokoro API: no voices returned from " + baseUrl);
            lockKokoroControls(doc);
        }
    })().catch((error: any) => {
        if (fetchGeneration !== kokoroFetchGeneration) {
            return;
        }
        ztoolkit.log(`Kokoro API fetch error: ${error}`);
        lockKokoroControls(doc);
    });
}

function getKokoroApiUrlFromUI(doc: Document): string {
    const apiUrlInput = doc.getElementById("kokoro-apiUrl") as HTMLInputElement;
    const uiUrl = (apiUrlInput?.value || "").trim();
    return uiUrl || (getPref("kokoro.apiUrl") as string || "").trim();
}

function populateKokoroLanguages(doc: Document, langs: any[], voices: any[]): void {
    const languageMenu = doc.getElementById("kokoro-language") as unknown as XULMenuListElement;
    const languagePopup = doc.getElementById("kokoro-language-popup");

    if (!languageMenu || !languagePopup) return;

    // Build language entries as {id, name} pairs
    // API returns: [{id: "en-us", name: "English (US)"}, ...]
    let langEntries: { id: string; name: string }[] = [];

    if (langs && langs.length > 0) {
        langEntries = langs.map((l: any) => {
            if (typeof l === "string") return { id: l, name: l };
            return { id: l.id || l.code || String(l), name: l.name || l.id || String(l) };
        });
    } else if (voices && voices.length > 0) {
        // Fallback: extract unique languages from voice metadata
        const seen = new Set<string>();
        voices.forEach((v: any) => {
            const lang = v.lang || v.language;
            if (!lang) return;
            const id = typeof lang === "object" ? (lang.id || String(lang)) : String(lang);
            const name = typeof lang === "object" ? (lang.name || id) : id;
            if (!seen.has(id)) {
                seen.add(id);
                langEntries.push({ id, name });
            }
        });
    }

    languagePopup.innerHTML = '';

    // Add "All" option at the top
    const allItem = doc.createXULElement("menuitem");
    allItem.setAttribute("label", "All");
    allItem.setAttribute("value", "");
    languagePopup.appendChild(allItem);

    langEntries.forEach((lang) => {
        const item = doc.createXULElement("menuitem");
        item.setAttribute("label", lang.name);
        item.setAttribute("value", lang.id);
        languagePopup.appendChild(item);
    });

    const currentLang = getPref("kokoro.language") as string;
    const langIds = langEntries.map((l) => l.id);
    if (currentLang && langIds.includes(currentLang)) {
        languageMenu.value = currentLang;
    } else {
        // Default to "All"
        languageMenu.value = "";
    }
}

function populateKokoroModels(doc: Document, models: any[]): void {
    const modelMenu = doc.getElementById("kokoro-model") as unknown as XULMenuListElement;
    const modelPopup = doc.getElementById("kokoro-model-popup");

    if (!modelMenu || !modelPopup) return;

    modelPopup.innerHTML = '';

    if (models.length === 0) {
        // Add a default entry
        const item = doc.createXULElement("menuitem");
        item.setAttribute("label", "model (default)");
        item.setAttribute("value", "model");
        modelPopup.appendChild(item);
    } else {
        models.forEach((m: any) => {
            const item = doc.createXULElement("menuitem");
            let value: string;
            let label: string;

            if (typeof m === "string") {
                value = m;
                label = m;
            } else {
                value = m.id || m.name || m.model || String(m);
                // Build descriptive label from available metadata
                label = value;
                const parts: string[] = [];
                if (m.quantization) parts.push(m.quantization);
                if (m.size) parts.push(m.size);
                if (m.num_params) parts.push(m.num_params);
                if (parts.length > 0) {
                    label = `${value} (${parts.join(", ")})`;
                }
            }

            item.setAttribute("label", label);
            item.setAttribute("value", value);
            modelPopup.appendChild(item);
        });
    }

    const currentModel = getPref("kokoro.model") as string;
    const modelValues = models.map((m: any) =>
        typeof m === "string" ? m : (m.id || m.name || m.model || String(m))
    );
    if (currentModel && modelValues.includes(currentModel)) {
        modelMenu.value = currentModel;
    } else if (models.length > 0) {
        modelMenu.selectedIndex = 0;
    }
}

function populateKokoroVoices(doc: Document, voices: any[], languageFilter?: string): void {
    const voiceMenu = doc.getElementById("kokoro-voice") as unknown as XULMenuListElement;
    const voicePopup = doc.getElementById("kokoro-voice-popup");

    if (!voiceMenu || !voicePopup) return;

    // Filter voices by language if specified
    // API voice format: {id, name, lang: {id, name}, gender, overallGrade, ...}
    let filteredVoices = voices;
    if (languageFilter) {
        filteredVoices = voices.filter((v: any) => {
            const lang = v.lang || v.language;
            if (!lang) return false;
            const langId = typeof lang === "object" ? (lang.id || "") : String(lang);
            return langId === languageFilter;
        });
        // If filter yields nothing, show all
        if (filteredVoices.length === 0) {
            filteredVoices = voices;
        }
    }

    voicePopup.innerHTML = '';

    filteredVoices.forEach((v: any) => {
        const item = doc.createXULElement("menuitem");
        let value: string;
        let label: string;

        if (typeof v === "string") {
            value = v;
            label = v;
        } else {
            value = v.id || v.name || v.voice || String(v);
            // Build descriptive label: "Name — Language — Gender — Grade"
            const parts: string[] = [];
            if (v.name) parts.push(v.name);
            const lang = v.lang || v.language;
            if (lang) {
                const langName = typeof lang === "object" ? (lang.name || lang.id || "") : String(lang);
                if (langName) parts.push(langName);
            }
            if (v.gender) parts.push(v.gender);
            if (v.overallGrade) parts.push(v.overallGrade);
            label = parts.length > 0 ? `${value} — ${parts.join(", ")}` : value;
        }

        item.setAttribute("label", label);
        item.setAttribute("value", value);
        voicePopup.appendChild(item);
    });

    const currentVoice = getPref("kokoro.voice") as string;
    const voiceValues = filteredVoices.map((v: any) =>
        typeof v === "string" ? v : (v.id || v.name || v.voice || String(v))
    );
    if (currentVoice && voiceValues.includes(currentVoice)) {
        voiceMenu.value = currentVoice;
    } else if (filteredVoices.length > 0) {
        voiceMenu.selectedIndex = 0;
    }
}

function handleKokoroLanguageChange(doc: Document): void {
    const languageMenu = doc.getElementById("kokoro-language") as unknown as XULMenuListElement;
    const language = languageMenu?.value || "";

    if (kokoroVoicesCache) {
        populateKokoroVoices(doc, kokoroVoicesCache, language);
        updateTestVoiceButtons(doc);
    }
}

function lockKokoroControls(doc: Document): void {
    const languageMenu = doc.getElementById("kokoro-language") as unknown as XULMenuListElement;
    const modelMenu = doc.getElementById("kokoro-model") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("kokoro-voice") as unknown as XULMenuListElement;
    const testVoiceBtn = doc.getElementById("kokoro-testVoice-btn") as HTMLButtonElement;

    if (languageMenu) languageMenu.setAttribute("disabled", "true");
    if (modelMenu) modelMenu.setAttribute("disabled", "true");
    if (voiceMenu) voiceMenu.setAttribute("disabled", "true");
    if (testVoiceBtn) testVoiceBtn.setAttribute("disabled", "true");
}

function unlockKokoroControls(doc: Document): void {
    const languageMenu = doc.getElementById("kokoro-language") as unknown as XULMenuListElement;
    const modelMenu = doc.getElementById("kokoro-model") as unknown as XULMenuListElement;
    const voiceMenu = doc.getElementById("kokoro-voice") as unknown as XULMenuListElement;

    if (languageMenu) languageMenu.removeAttribute("disabled");
    if (modelMenu) modelMenu.removeAttribute("disabled");
    if (voiceMenu) voiceMenu.removeAttribute("disabled");

    updateTestVoiceButtons(doc);
}

function updateKokoroTestVoiceButton(doc: Document): void {
    const kokoroBtn = doc.getElementById("kokoro-testVoice-btn") as HTMLButtonElement;
    if (!kokoroBtn) return;

    const apiUrl = getKokoroApiUrlFromUI(doc);
    const voiceMenu = doc.getElementById("kokoro-voice") as unknown as XULMenuListElement;
    const voice = (voiceMenu?.value || "").trim();
    const voiceDisabled = voiceMenu?.hasAttribute("disabled");

    if (apiUrl && voice && !voiceDisabled) {
        kokoroBtn.removeAttribute("disabled");
    } else {
        kokoroBtn.setAttribute("disabled", "true");
    }
}

function handleAzureMinSegmentSizeChange(doc: Document): void {
    const radioGroup = doc.getElementById("azure-minSegmentSize") as unknown as XULRadioGroupElement;
    if (radioGroup?.value) {
        const numValue = parseInt(radioGroup.value, 10);
        if (!isNaN(numValue)) {
            setPref("azure.minSegmentSize", numValue);
        }
    }
}

function setSubsTextareaWarning (doc: Document){
    setTimeout(() => {  // use timeout to allow for prefs to process first
        let warn = (doc.getElementById(`${config.addonRef}-advanced-subs-warning`) as
            HTMLParagraphElement)
        let subs = (doc.getElementById(`${config.addonRef}-advanced-subs-input`) as
            // @ts-ignore
            HTMLParagraphElement).value

        let validation = validateSubs(subs)

        if (validation.valid) {
            warn.style.visibility = "hidden"

            // rather than bind preference to element, only store valid subs
            // direct binding would mean risking loading bad subs on startup
            // this way they're always valid
            setPref("subs.customSubs", subs)
        } else {
            warn.textContent = getString("pref-subs-warning", {
                args: {
                    count: validation.errors.length,
                    lines: validation.errors.join(", ")
                }
            })
            warn.style.visibility = "visible"
        }
    }, 10)
}

function validateSubs(subs: string): SubsValidation {
    let lines: string[] = subs.split("\n")
    let validation: SubsValidation = {
        valid: true,
        errors: [],
        subs: []
    }

    lines.forEach((value, index) => {
        if (value === "" || value.charAt(0) === "#") {
            // skip lines that are empty or commented out
            return
        }

        let results = /^([\/"])(.+?)\1:"(.*?)"$/.exec(value)
        if (! results) {
            validation.valid = false
            validation.errors.push(index + 1)
        } else {
            if (results[1] === "/") {
                try {
                    new RegExp(results[2], "g")
                } catch {
                    validation.valid = false
                    validation.errors.push(index + 1)
                    return
                }
            }
            validation.subs.push([
                results[2],
                results[3],
                results[1] === "/" ? "regex" : "string"
            ])
        }
    })

    return validation
}

type SubsValidation = {
    valid: boolean
    errors: number[]
    subs: [
        string,  // pattern
        string,  // replacement
        "string" | "regex"  // type of pattern
    ][]
}

function setSubsCiteSubitems(doc: Document) {
    let overall = (doc.getElementById(`${config.addonRef}-pref-subs-citationsOverall`) as
        HTMLInputElement)
    let subitems = (doc.querySelectorAll(`.${config.addonRef}-pref-subs-citations-subitems input`) as
        NodeListOf<HTMLInputElement>)

    subitems.forEach((item) => {
            item.checked = overall.checked
        }
    )
}

function setSubsCiteOverall(doc: Document) {
    let overall =
      (doc.getElementById(`${config.addonRef}-pref-subs-citationsOverall`) as HTMLInputElement)
    let subitems = Array.from(
      doc.querySelectorAll(`.${config.addonRef}-pref-subs-citations-subitems input`)
    ) as HTMLInputElement[]

    let checkedCount = 0
    for (let item of subitems) {
        if (item.checked) {
            checkedCount++
        }
    }

    if (checkedCount === 0) {
        overall.indeterminate = false
        overall.checked = false
    } else if (checkedCount === subitems.length) {
        overall.indeterminate = false
        overall.checked = true
    } else {
        overall.indeterminate = true
        overall.checked = false
    }
}

function addNewFavourite(doc: Document) {
    addFavourite()

    refreshFavesList(doc)
}

function removeSelectedFavourite(doc: Document) {
    const selected = (doc.getElementById("faves-list") as HTMLSelectElement).selectedOptions
    if (selected.length === 0) {
        // no children selected, return out
        return
    }

    const favToRemove = JSON.parse(selected[0].value)
    removeFavourite(favToRemove)

    refreshFavesList(doc)
}

function refreshFavesList(doc: Document) {
    let favesListElement = (doc.getElementById("faves-list") as HTMLSelectElement)

    const faves = JSON.parse(getPref("favouritesList") as string)
    const newFaves = faves
        .map((fav : {[key: string]: string | number| boolean}) => {
            const text =
                "<b>" + fav["voice"] +
                "</b> - <i>" +
                // use user-friendly engine name from locale files
                getString("ttsEngine-engineName", {args: {engine: fav["engine"]}}) +
                "</i> || " +
                Object.keys(fav)  // map all other values to an "extra info" section
                    .map(key => {
                        if (key === "engine" || key === "voice") {
                            return ""
                        } else {
                            return key + ": " + fav[key]
                        }
                    })
                    .filter(text => text.length > 0)  // filter the empty strings from engine and voice
                    .join(", ")
            const value = JSON.stringify(fav)

            const elem = ztoolkit.UI.createElement(
                doc, "option",
                {
                    properties: {innerHTML: text},
                    attributes: {value: value}
                }
            )

            return elem
        })

    // removing and adding manually often resulted in incorrect visual output
    // use much more modern replaceChildren call instead
    // thanks to https://stackoverflow.com/a/65413839/7416433 for the heads up
    favesListElement.replaceChildren(...newFaves)

}

let lastSuggestedLanguage: string = "";

function syncLanguageVoiceSuggestion(doc: Document, forceWhenSuggested: boolean = false): void {
    const input = doc.getElementById("langVoices-language") as HTMLInputElement | null;
    if (!input) {
        return;
    }
    const suggestion = suggestLanguageForCurrentEngine();
    if (!suggestion) {
        return;
    }
    const currentValue = (input.value || "").trim();
    if (!currentValue || (forceWhenSuggested && currentValue === lastSuggestedLanguage)) {
        input.value = suggestion;
        lastSuggestedLanguage = suggestion;
    }
}

function setCurrentLanguageVoice(doc: Document): void {
    const input = doc.getElementById("langVoices-language") as HTMLInputElement | null;
    const rawLang = (input?.value || "").trim() || suggestLanguageForCurrentEngine();
    if (!rawLang) {
        return;
    }
    const savedKey = setLanguageVoice(rawLang);
    if (savedKey) {
        if (input) {
            input.value = savedKey;
            lastSuggestedLanguage = savedKey;
        }
        refreshLanguageVoicesList(doc);
    }
}

function removeSelectedLanguageVoice(doc: Document): void {
    const list = doc.getElementById("langVoices-list") as HTMLSelectElement | null;
    const selected = list?.selectedOptions;
    if (!selected || selected.length === 0) {
        return;
    }
    removeLanguageVoice(selected[0].value);
    refreshLanguageVoicesList(doc);
}

function refreshLanguageVoicesList(doc: Document): void {
    const listElement = doc.getElementById("langVoices-list") as HTMLSelectElement | null;
    if (!listElement) {
        return;
    }

    const entries = getLanguageVoices();
    const options = Object.entries(entries)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([langKey, entry]) => {
            const engineLabel = getString("ttsEngine-engineName", { args: { engine: entry.engine } });
            const extras: string[] = [];
            if (entry.language) extras.push(entry.language);
            if (entry.model) extras.push(entry.model);
            const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
            const label = `${langKey} → ${entry.voice} — ${engineLabel}${suffix}`;

            return ztoolkit.UI.createElement(
                doc,
                "option",
                {
                    properties: { textContent: label },
                    attributes: { value: langKey },
                }
            );
        });

    listElement.replaceChildren(...options);
}

export {
    registerPrefsWindow,
    prefsLoadHook,
    prefsRefreshHook,
    validateSubs
}
