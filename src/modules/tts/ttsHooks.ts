import { checkEngineStatus, checkStatus, SpeechVoiceOverride } from "."
import { getString } from "../utils/locale"
import { getPref, setPref } from "../utils/prefs"
import {
    getFullText,
    getSelectedAnnotations,
    getSelectedText,
    getSelectedTextToEnd
} from "../utils/readerUtils"
import { preprocessText } from "../utils/text";
import { notifyTTSStatus } from "../utils/notify";
import { getItemLanguage, getReaderLanguage, resolveLanguageVoice } from "../languageVoices";

export type SpeakContext =
    | string
    | {
        item?: Zotero.Item | null
        reader?: _ZoteroTypes.ReaderInstance | null
        language?: string
    }

function extractRawLanguage(context?: SpeakContext): string {
    if (!context) {
        return ""
    }
    if (typeof context === "string") {
        return context
    }
    if (context.language) {
        return context.language
    }
    if (context.item) {
        return getItemLanguage(context.item)
    }
    if (context.reader) {
        return getReaderLanguage(context.reader)
    }
    return ""
}

function getActiveEngineName(): string {
    return addon.data.tts.activeEngine || addon.data.tts.current
}

function isEngineReady(engineName: string): boolean {
    if (engineName === addon.data.tts.current) {
        return checkStatus()
    }
    return typeof checkEngineStatus === "function"
        ? checkEngineStatus(engineName)
        : addon.data.tts.status === "ready" && addon.data.tts.engines[engineName]?.status === "ready"
}

//   might be nice to reformat text into a better form, might have to be managed by each engine internally
function speak(text: string, context?: SpeakContext) {
    if (!text || text.trim() === "") {
        return
    }

    const rawLanguage = extractRawLanguage(context)
    const resolved = rawLanguage ? resolveLanguageVoice(rawLanguage) : null
    let targetEngine = addon.data.tts.current
    let voiceOverride: SpeechVoiceOverride | undefined

    if (resolved) {
        if (addon.data.tts.engines[resolved.entry.engine]?.status === "ready") {
            targetEngine = resolved.entry.engine
            voiceOverride = {
                voice: resolved.entry.voice,
                language: resolved.entry.language,
                model: resolved.entry.model,
                apiUrl: resolved.entry.apiUrl,
            }
            ztoolkit.log?.(`Inferred item language "${rawLanguage}" -> ${resolved.language} (${targetEngine}: ${resolved.entry.voice})`)
        } else {
            ztoolkit.log?.(`Preferred engine "${resolved.entry.engine}" for language "${resolved.language}" is not ready; using "${targetEngine}"`)
        }
    }

    if (isEngineReady(targetEngine)) {
        text = preprocessText(text)

        if (!text.trim()) {
            return
        }

        const previousEngine = addon.data.tts.activeEngine
        if (previousEngine && previousEngine !== targetEngine && addon.data.tts.state !== "idle") {
            addon.data.tts.engines[previousEngine]?.stop()
        }

        addon.data.tts.activeEngine = targetEngine
        if (voiceOverride) {
            addon.data.tts.engines[targetEngine].speak(text, voiceOverride)
        } else {
            addon.data.tts.engines[targetEngine].speak(text)
        }
    } else {
        notifyTTSStatus(targetEngine)
    }
}

function stop() {
    const engineName = getActiveEngineName()
    if (isEngineReady(engineName)) {
        addon.data.tts.engines[engineName].stop()
        addon.data.tts.activeEngine = undefined
    } else {
        notifyTTSStatus(engineName)
    }
}

// TODO: future - implement skipping to next as well as cancelling all

function pause() {
    const engineName = getActiveEngineName()
    if (isEngineReady(engineName)) {
        if (addon.data.tts.engines[engineName].canPause) {
            // @ts-ignore
            addon.data.tts.engines[engineName].pause()
        }
    } else {
        notifyTTSStatus(engineName)
    }
}

function resume() {
    const engineName = getActiveEngineName()
    if (isEngineReady(engineName)) {
        if (addon.data.tts.engines[engineName].canPause) {
            // @ts-ignore
            addon.data.tts.engines[engineName].resume()
        }
    } else {
        notifyTTSStatus(engineName)
    }
}

// for speaking using shortcuts and UI elements not specifically tied to any text (eg text selection popup)
async function contextualSpeak(shiftHeld?: boolean, targetReader?: _ZoteroTypes.ReaderInstance) {
    const tabs = targetReader ? undefined : (Zotero.getMainWindow() as _ZoteroTypes.MainWindow).Zotero_Tabs
    if (!targetReader && tabs?.selectedType === "library") {
        // library tab context

        let items = Zotero.getActiveZoteroPane().getSelectedItems()
        // TODO: future - add extra handling for other item types?

        let swap: boolean
        if (shiftHeld === undefined) {
            swap = false
        } else {
            swap = shiftHeld !== (getPref("shortcuts.swapLibraryItem") === "true")
        }

        if (items.length === 0) {
            // if none selected, skip
            return
        } else if ((items.length === 1) ||
            (items.length > 1 && getPref("newItemBehaviour") === "cancel")) {
            // if single item, or if multiple items but queue disabled, just read first

            let text = swap ? items[0].getField("abstractNote") : items[0].getDisplayTitle()
            speak(text, { item: items[0] })
        } else {
            // if multiple items and queue enabled, read all

            items.forEach((i) => {
                let text = swap ? i.getField("abstractNote") : i.getDisplayTitle()
                speak(text, { item: i })
            })
        }
    } else {
        // reader tab context

        let reader = targetReader ?? (tabs ? Zotero.Reader.getByTabID(tabs.selectedID) : undefined)
        if (reader === undefined) {
            return
        }
        let selectedAnnos = getSelectedAnnotations(reader)

        if (ztoolkit.Reader.getSelectedText(reader) !== "") {
            // if text selected, read
            let swap: boolean
            if (shiftHeld === undefined) {
                swap = false
            } else {
                swap = shiftHeld !== (getPref("shortcuts.swapSpeakSelection") === "true")
            }

            let text = swap ? await getSelectedTextToEnd(reader) : getSelectedText(reader)
            speak(text, { reader })

        } else if (selectedAnnos.length > 0) {
            // if annos selected, read them instead
            let swap: boolean
            if (shiftHeld === undefined) {
                swap = false
            } else {
                swap = shiftHeld !== (getPref("shortcuts.swapAnnotation") === "true")
            }

            if ((selectedAnnos.length === 1) ||
                (selectedAnnos.length > 1 && getPref("newItemBehaviour") === "cancel")) {
                // if single anno, or if multiple anno and queue disabled, just read first

                let text = swap ? selectedAnnos[0].comment : selectedAnnos[0].text
                speak(text || "", { reader })
            } else {
                // if multiple annotation and queue enabled, read all

                selectedAnnos.forEach((a) => {
                    let text = swap ? a.comment : a.text
                    speak(text || "", { reader })
                })
            }
        } else {
            // no selected text and no selected annos, speak full text

            speak(await getFullText(reader) || "", { reader })
        }
    }
}

function speakOrResume(shiftHeld?: boolean, reader?: _ZoteroTypes.ReaderInstance) {
    if (addon.data.tts.state === "paused") {
        resume()
    } else {
        void contextualSpeak(shiftHeld, reader)
    }
}

// used in prefs window to test voice without having to switch back and forth
function speakTest(engineName?: string, customText?: string) {
    const engine = engineName || addon.data.tts.current;

    if (addon.data.tts.engines[engine]?.status === "ready") {
        const text = customText || getString("speak-testVoice");
        const processedText = preprocessText(text);
        const previousEngine = addon.data.tts.activeEngine;
        if (previousEngine && previousEngine !== engine && addon.data.tts.state !== "idle") {
            addon.data.tts.engines[previousEngine]?.stop();
        }
        addon.data.tts.activeEngine = engine;
        addon.data.tts.engines[engine].speak(processedText);
    } else {
        notifyTTSStatus(engine);
    }
}

function speedChange(speedUp = true){
    const currEngine = (addon.data.tts.state !== "idle" && addon.data.tts.activeEngine)
        || (getPref("ttsEngine.current") as string)
    const currSpeed = getPref(`${currEngine}.rate`) as number
    // find new speed and clip to range
    const newSpeed = Math.min(Math.max(currSpeed + (speedUp ? 10 : -10), 40), 300)
    setPref(`${currEngine}.rate`, newSpeed)
}

function skipBackward() {
    const engine = addon.data.tts.engines[getActiveEngineName()];
    if (engine?.status !== "ready") { return }
    
    if (engine.skipBackward) {
        engine.skipBackward();
    }
}

function skipForward() {
    const engine = addon.data.tts.engines[getActiveEngineName()];
    if (engine?.status !== "ready") { return }
    
    if (engine.skipForward) {
        engine.skipForward();
    }
}

function replaySection() {
    const engine = addon.data.tts.engines[getActiveEngineName()];
    if (engine?.status !== "ready") { return }
    
    if (engine.replaySection) {
        engine.replaySection();
    }
}

export {
    speak,
    stop,
    pause,
    resume,
    speakOrResume,
    speakTest,
    speedChange,
    skipBackward,
    skipForward,
    replaySection
}
