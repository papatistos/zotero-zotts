import Addon from "../../addon"

async function initEngines(addon: Addon) {
    const { getPref } = await import("../utils/prefs");

    const currentEngine = getPref("ttsEngine.current") as string || "webSpeech";
    addon.data.tts.current = currentEngine;

    // TODO: optim - importing most engines with be similar, abstract this into a function?
    let wsaPromise = import("./webSpeech").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["webSpeech"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              extras: {
                  // technically not needed here since populateVoiceList exists, but could be useful
                  getVoices: e.getVoices,
                  populateVoiceList: e.populateVoiceList
              }
          }

          return e
      }
    ).then(
      async (e) => {
          // ztoolkit.log("WSA Initing")
          await e.initEngine()
          // ztoolkit.log("WSA init success")
          addon.data.tts.engines["webSpeech"].status = "ready"
      }
    ).catch(
      (e) => {
          // ztoolkit.log(`WSA init fail - ${e}`)
          addon.data.tts.engines["webSpeech"].errorMsg = e
          addon.data.tts.engines["webSpeech"].status = "error"
      }
    )

    let azurePromise = import("./azure").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["azure"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              extras: {
                  getAllVoices: e.getAllVoices,
                  extractLanguages: e.extractLanguages,
                  filterVoicesByLanguage: e.filterVoicesByLanguage,
                  resetConnection: e.resetConnection,
                  dispose: e.dispose
              }
          }

          return e
      }
    ).then(
      async (e) => {
          await e.initEngine()
          addon.data.tts.engines["azure"].status = "ready"
      }
    ).catch(
      (e) => {
          addon.data.tts.engines["azure"].errorMsg = e
          addon.data.tts.engines["azure"].status = "error"
      }
    )

    let googlePromise = import("./google").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["google"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              extras: {
                  getGoogleConfig: e.getGoogleConfig,
                  getAllVoices: e.getAllVoices,
                  extractLanguages: e.extractLanguages,
                  filterVoicesByLanguage: e.filterVoicesByLanguage,
                  dispose: e.dispose
              }
          }

          return e
      }
    ).then(
      async (e) => {
          await e.initEngine()
          addon.data.tts.engines["google"].status = "ready"
      }
    ).catch(
      (e) => {
          addon.data.tts.engines["google"].errorMsg = e
          addon.data.tts.engines["google"].status = "error"
      }
    )

    let openaiPromise = import("./openai").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["openai"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              skipBackward: e.skipBackward,
              skipForward: e.skipForward,
              replaySection: e.replaySection,
              extras: {
                  getVoices: e.getVoices,
                  getModels: e.getModels,
                  dispose: e.dispose
              }
          }

          return e
      }
    ).then(
      async (e) => {
          await e.initEngine()
          addon.data.tts.engines["openai"].status = "ready"
      }
    ).catch(
      (e) => {
          addon.data.tts.engines["openai"].errorMsg = e
          addon.data.tts.engines["openai"].status = "error"
      }
    )

    let localPromise = import("./local").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["local"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              skipBackward: e.skipBackward,
              skipForward: e.skipForward,
              replaySection: e.replaySection,
              extras: {
                  getVoices: e.getVoices,
                  dispose: e.dispose
              }
          }

          return e
      }
    ).then(
      async (e) => {
          await e.initEngine()
          addon.data.tts.engines["local"].status = "ready"
      }
    ).catch(
      (e) => {
          addon.data.tts.engines["local"].errorMsg = e
          addon.data.tts.engines["local"].status = "error"
      }
    )

    let kokoroPromise = import("./kokoro").then(
      (e) => {
          e.setDefaultPrefs()

          addon.data.tts.engines["kokoro"] = {
              status: "loading",
              speak: e.speak,
              stop: e.stop,
              canPause: true,
              pause: e.pause,
              resume: e.resume,
              skipBackward: e.skipBackward,
              skipForward: e.skipForward,
              replaySection: e.replaySection,
              extras: {
                  fetchModels: e.fetchModels,
                  fetchVoices: e.fetchVoices,
                  fetchLangs: e.fetchLangs,
                  dispose: e.dispose
              }
          }

          return e
      }
    ).then(
      async (e) => {
          await e.initEngine()
          addon.data.tts.engines["kokoro"].status = "ready"
      }
    ).catch(
      (e) => {
          addon.data.tts.engines["kokoro"].errorMsg = e
          addon.data.tts.engines["kokoro"].status = "error"
      }
    )

    // TODO: future - implement more engines
    //   OS native (macOS, Windows, Linux) but not WSA?
    //   etc

    try {
        await Promise.any([
            wsaPromise,
            azurePromise,
            googlePromise,
            openaiPromise,
            localPromise,
            kokoroPromise,
        ])
        addon.data.tts.status = "ready"
    } catch {
        addon.data.tts.status = "error"
    }
}

function checkEngineStatus(engineName: string = addon.data.tts.current) {
    return addon.data.tts.status === "ready"
      && addon.data.tts.engines[engineName]?.status === "ready"
}

function checkStatus() {
    return checkEngineStatus(addon.data.tts.current)
}

type SpeechVoiceOverride = {
    voice?: string
    language?: string
    model?: string
    apiUrl?: string
}

type TTSEngineWithPause = {
    speak: (t: string, voiceOverride?: SpeechVoiceOverride) => void
    stop: () => void
    canPause: true
    pause: () => void
    resume: () => void
}

type TTSEngineWithoutPause = {
    speak: (t: string, voiceOverride?: SpeechVoiceOverride) => void
    stop: () => void
    canPause: false
}

type TTSEngine = (TTSEngineWithPause | TTSEngineWithoutPause) & {
    status: "loading" | "ready" | "error"
    extras: {
        [key: string]: any
    }
    errorMsg?: string
    skipBackward?: () => void
    skipForward?: () => void
    replaySection?: () => void
}

export {
    initEngines,
    checkStatus,
    checkEngineStatus,
    SpeechVoiceOverride,
    TTSEngine
}