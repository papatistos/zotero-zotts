/**
 * Local TTS Engine - OpenAI-compatible API
 * 
 * This module reuses the OpenAI TTS implementation with a custom API URL.
 * The only differences are:
 * - Uses a configurable local API URL instead of OpenAI's endpoint
 * - No API key required (or optional depending on local setup)
 * - Default voice is "bm_fable"
 */

import { getPref, setPref } from "../utils/prefs";
import { notifyGeneric } from "../utils/notify";
import { getString } from "../utils/locale";
import type { SpeechVoiceOverride } from "./index";

// Error codes for Local TTS
const ErrorCodes = {
    CONFIG_INCOMPLETE: "config-incomplete",
    AUTH_FAILED: "auth-failed",
    CONNECTION_FAILED: "connection-failed",
    RATE_LIMITED: "rate-limited",
    API_ERROR: "api-error"
} as const;

// Get AbortController from window object
const AbortController = window.AbortController;

/**
 * Get configuration for local API
 */
function getLocalConfig(): { apiUrl: string } {
    const apiUrl = (getPref("local.apiUrl") as string || "http://localhost:8880").trim();
    return { apiUrl };
}

/**
 * Set default preferences for local TTS
 */
function setDefaultPrefs(): void {
    if (!getPref("local.apiUrl")) {
        setPref("local.apiUrl", "http://localhost:8880");
    }

    if (!getPref("local.model")) {
        setPref("local.model", "model");
    }

    if (!getPref("local.voice")) {
        setPref("local.voice", "bm_fable");
    }

    if (!getPref("local.volume")) {
        setPref("local.volume", 100);
    }

    if (!getPref("local.rate")) {
        setPref("local.rate", 100);
    }
}

/**
 * Initialize the local TTS engine
 */
async function initEngine(): Promise<void> {
    // Local engine initialization always succeeds
    // Actual validation happens when user tries to speak
    return Promise.resolve();
}

// ============================================================================
// Audio Player - Handles MP3 playback
// ============================================================================

class AudioPlayer {
    private audioElement: HTMLAudioElement | null = null;
    private isPlaying: boolean = false;
    private isPaused: boolean = false;
    private isInitialized: boolean = false;
    private onComplete?: () => void;
    private currentBlobUrl: string | null = null;
    private playbackId = 0;
    private onError?: () => void;

    public setOnErrorCallback(callback: () => void): void { this.onError = callback; }

    private failPlayback(id: number, error: unknown): void {
        if (id !== this.playbackId) return;
        ztoolkit.log(`Audio playback error: ${error}`);
        this.stop();
        addon.data.tts.state = "idle";
        this.onError?.();
    }

    public async initialize(): Promise<void> {
        if (this.isInitialized) return;
        this.audioElement = new window.Audio();
        this.audioElement.autoplay = false;
        this.isInitialized = true;
    }

    public setOnCompleteCallback(callback: () => void): void {
        this.onComplete = callback;
    }

    public prepareForNewSection(): void {
        this.stop();
        if (this.audioElement) {
            this.audioElement.pause();
            this.audioElement.currentTime = 0;
            this.isPlaying = false;
            this.isPaused = false;
            if (this.currentBlobUrl) {
                URL.revokeObjectURL(this.currentBlobUrl);
                this.currentBlobUrl = null;
            }
        }
    }

    public async playAudio(audioBlob: Blob): Promise<void> {
        const id = ++this.playbackId;
        if (!this.isInitialized) await this.initialize();
        if (id !== this.playbackId || !this.audioElement) return;
        if (this.currentBlobUrl) URL.revokeObjectURL(this.currentBlobUrl);
        const url = URL.createObjectURL(audioBlob);
        this.currentBlobUrl = url;
        const audio = this.audioElement;
        audio.src = url;
        audio.volume = (getPref("local.volume") as number) / 100;
        audio.playbackRate = (getPref("local.rate") as number) / 100;
        this.isPlaying = true;
        this.isPaused = false;
        addon.data.tts.state = "playing";
        audio.onended = () => {
            if (id !== this.playbackId) return;
            URL.revokeObjectURL(url);
            this.currentBlobUrl = null;
            this.isPlaying = false;
            this.onComplete?.();
        };
        audio.onerror = () => this.failPlayback(id, audio.error);
        try {
            await audio.play();
        } catch (error) {
            this.failPlayback(id, error);
        }
    }

    public pause(): void {
        if (this.audioElement && this.isPlaying) {
            this.audioElement.pause();
            this.isPaused = true;
            addon.data.tts.state = "paused";
        }
    }

    public resume(): void {
        if (!this.audioElement || !this.isPaused) return;
        const id = this.playbackId;
        this.isPaused = false;
        addon.data.tts.state = "playing";
        try {
            Promise.resolve(this.audioElement.play()).catch(error => this.failPlayback(id, error));
        } catch (error) {
            this.failPlayback(id, error);
        }
    }

    public getCurrentTime(): number {
        return this.audioElement?.currentTime || 0;
    }

    public skipBackward(seconds: number = 10): void {
        if (this.audioElement && this.isInitialized) {
            this.audioElement.currentTime = Math.max(0, this.audioElement.currentTime - seconds);
        }
    }

    public skipForward(seconds: number = 10): void {
        if (this.audioElement && this.isInitialized) {
            const newTime = this.audioElement.currentTime + seconds;
            if (newTime < this.audioElement.duration) {
                this.audioElement.currentTime = newTime;
            }
        }
    }

    public stop(): void {
        this.playbackId++;
        if (this.audioElement) {
            this.audioElement.onended = null;
            this.audioElement.onerror = null;
        }
        if (this.audioElement) {
            this.audioElement.pause();
            this.audioElement.currentTime = 0;
            this.isPlaying = false;
            this.isPaused = false;
            if (this.currentBlobUrl) {
                URL.revokeObjectURL(this.currentBlobUrl);
                this.currentBlobUrl = null;
            }
        }
    }

    public dispose(): void {
        this.stop();
        if (this.audioElement) {
            this.audioElement.src = "";
            this.audioElement = null;
        }
        this.isInitialized = false;
    }
}

// ============================================================================
// Text Section Splitter - Splits long text into manageable chunks
// ============================================================================

class TextSectionSplitter {
    private static readonly MAX_SECTION_SIZE = 4096;
    private static readonly FIRST_SECTION_SIZE = 250;
    private static readonly STANDARD_SECTION_SIZE = 1024;
    private static readonly SENTENCE_ADJUSTMENT_LIMIT = 50;

    private fullText: string = "";
    private currentIndex: number = 0;
    private isFirstSection: boolean = true;

    public initialize(text: string): void {
        this.fullText = text;
        this.currentIndex = 0;
        this.isFirstSection = true;
    }

    public hasMore(): boolean {
        return this.currentIndex < this.fullText.length;
    }

    public getNextSection(): string {
        if (!this.hasMore()) return "";

        const targetSize = this.isFirstSection 
            ? TextSectionSplitter.FIRST_SECTION_SIZE 
            : TextSectionSplitter.STANDARD_SECTION_SIZE;
        
        const remaining = this.fullText.length - this.currentIndex;
        
        let sectionEnd: number;
        if (remaining <= targetSize + TextSectionSplitter.SENTENCE_ADJUSTMENT_LIMIT) {
            sectionEnd = this.fullText.length;
        } else {
            sectionEnd = this.findBreakPoint(this.currentIndex, targetSize);
        }

        const section = this.fullText.substring(this.currentIndex, sectionEnd);
        this.currentIndex = sectionEnd;
        this.isFirstSection = false;

        return section;
    }

    public reset(): void {
        this.fullText = "";
        this.currentIndex = 0;
        this.isFirstSection = true;
    }

    private findBreakPoint(startIndex: number, targetSize: number): number {
        const maxEnd = Math.min(this.fullText.length, startIndex + TextSectionSplitter.MAX_SECTION_SIZE);
        const baseSearchEnd = Math.min(startIndex + targetSize, maxEnd);
        const searchText = this.fullText.substring(startIndex, baseSearchEnd);

        // Try to find sentence boundaries
        const breakPatterns = [/[.!?]\s/g, /\n\n/g, /\n/g, /,\s/g, /\s/g];
        
        for (const pattern of breakPatterns) {
            pattern.lastIndex = 0;
            let lastMatch: RegExpExecArray | null = null;
            let match: RegExpExecArray | null;
            
            while ((match = pattern.exec(searchText)) !== null) {
                if (match.index > targetSize * 0.5) {
                    lastMatch = match;
                }
            }
            
            if (lastMatch) {
                return startIndex + lastMatch.index + lastMatch[0].length;
            }
        }

        return baseSearchEnd;
    }
}

// ============================================================================
// Session Cache - Stores audio for replay
// ============================================================================

interface SessionCache {
    text: string;
    voice: string;
    sections: Blob[];
    complete: boolean;
}

interface QueuedAudio {
    blob: Blob;
    section: string;
    index: number;
}

// ============================================================================
// Local TTS Synthesizer
// ============================================================================

class LocalSynthesizer {
    private audioPlayer: AudioPlayer;
    private textSplitter: TextSectionSplitter;
    private isStopped: boolean = false;
    private activeAbortControllers = new Set<AbortController>();
    private currentOverride?: SpeechVoiceOverride;
    private activeSessionId = 0;
    private waitingForPrefetch = false;
    
    private audioQueue: QueuedAudio[] = [];
    private prefetchInProgress: Set<number> = new Set();
    private readonly MAX_PREFETCH = 2;
    
    private sessionCache: SessionCache | null = null;
    private currentSectionIndex: number = -1;
    private nextCachedPlaybackIndex: number = 0;
    private nextSectionIndex: number = 0;
    private cachePlaybackActive: boolean = false;

    constructor() {
        this.audioPlayer = new AudioPlayer();
        this.audioPlayer.setOnErrorCallback(() => this.stop());
        this.textSplitter = new TextSectionSplitter();
        this.audioPlayer.setOnCompleteCallback(() => this.onAudioComplete());
    }

    public async speak(text: string, voiceOverride?: SpeechVoiceOverride): Promise<void> {
        this.invalidateActiveSession();
        const sessionId = this.activeSessionId;
        this.currentOverride = voiceOverride;
        this.audioPlayer.stop();
        this.clearQueue();
        
        this.currentSectionIndex = -1;
        this.nextCachedPlaybackIndex = 0;
        this.nextSectionIndex = 0;
        this.cachePlaybackActive = false;

        const voice = voiceOverride?.voice || getPref("local.voice") as string || "bm_fable";
        
        // Check cache
        if (this.sessionCache?.complete && this.sessionCache?.text === text && this.sessionCache?.voice === voice) {
            ztoolkit.log(`Playing from cache: ${this.sessionCache.sections.length} sections`);
            this.isStopped = false;
            await this.playCachedSection();
            return;
        }

        this.sessionCache = { text, voice, sections: [], complete: false };
        this.textSplitter.initialize(text);
        this.isStopped = false;

        const firstSection = this.textSplitter.getNextSection();
        const firstIndex = this.nextSectionIndex++;
        
        ztoolkit.log(`Local speak: ${text.length} chars, first section ${firstSection.length} chars`);

        if (this.textSplitter.hasMore()) {
            this.startPrefetching();
        }

        await this.speakSection(firstSection, firstIndex, sessionId);
    }

    private async speakSection(sectionText: string, sectionIndex: number, sessionId = this.activeSessionId): Promise<void> {
        if (this.isStopped || sessionId !== this.activeSessionId) return;
        this.audioPlayer.prepareForNewSection();
        await this.audioPlayer.initialize();
        if (this.isStopped || sessionId !== this.activeSessionId) return;
        try {
            const audioBlob = await this.synthesizeToBlob(sectionText, sessionId);
            if (this.isStopped || sessionId !== this.activeSessionId) return;
            if (this.sessionCache) this.sessionCache.sections[sectionIndex] = audioBlob;
            this.currentSectionIndex = sectionIndex;
            await this.audioPlayer.playAudio(audioBlob);
        } catch (error) {
            if (sessionId !== this.activeSessionId || this.isStopped) return;
            if (error instanceof Error && error.name === "AbortError") return;
            this.stop();
            throw error;
        }
    }

    private startPrefetching(): void {
        const sessionId = this.activeSessionId;
        if (this.isStopped) return;
        const count = this.MAX_PREFETCH - this.audioQueue.length - this.prefetchInProgress.size;
        for (let i = 0; i < count && this.textSplitter.hasMore(); i++) {
            const index = this.nextSectionIndex++;
            const section = this.textSplitter.getNextSection();
            this.prefetchInProgress.add(index);
            void this.fetchSection(section, index, sessionId);
        }
    }

    private async fetchSection(sectionText: string, sectionIndex: number, sessionId = this.activeSessionId): Promise<void> {
        if (this.isStopped || sessionId !== this.activeSessionId) return;
        try {
            const audioBlob = await this.synthesizeToBlob(sectionText, sessionId);
            if (this.isStopped || sessionId !== this.activeSessionId) return;
            if (this.sessionCache) this.sessionCache.sections[sectionIndex] = audioBlob;
            this.audioQueue.push({blob: audioBlob, section: sectionText, index: sectionIndex});
            this.audioQueue.sort((a, b) => a.index - b.index);
            this.prefetchInProgress.delete(sectionIndex);
            if (this.waitingForPrefetch) this.onAudioComplete();
        } catch (error) {
            if (this.isStopped || sessionId !== this.activeSessionId) return;
            ztoolkit.log(`Prefetch error: ${error}`);
            // Do not silently skip a failed document section.
            this.stop();
        }
    }

    private onAudioComplete(): void {
        if (this.isStopped) return;
        this.waitingForPrefetch = false;
        if (this.cachePlaybackActive) {
            if (this.sessionCache && this.nextCachedPlaybackIndex < this.sessionCache.sections.length) {
                void this.playCachedSection();
                return;
            }
            this.cachePlaybackActive = false;
        }
        const expectedIndex = this.currentSectionIndex + 1;
        if (this.audioQueue[0]?.index === expectedIndex) {
            const queued = this.audioQueue.shift()!;
            this.currentSectionIndex = queued.index;
            void this.audioPlayer.playAudio(queued.blob);
            this.startPrefetching();
            return;
        }
        if (this.prefetchInProgress.size > 0) {
            this.waitingForPrefetch = true;
            return;
        }
        if (this.textSplitter.hasMore()) {
            const section = this.textSplitter.getNextSection();
            const index = this.nextSectionIndex++;
            const sessionId = this.activeSessionId;
            void this.speakSection(section, index, sessionId).catch(error => {
                if (sessionId !== this.activeSessionId) return;
                ztoolkit.log(`Error synthesizing: ${error}`);
            });
        } else {
            if (this.sessionCache) this.sessionCache.complete = true;
            this.textSplitter.reset();
            addon.data.tts.state = "idle";
        }
    }

    private async synthesizeToBlob(sectionText: string, sessionId = this.activeSessionId): Promise<Blob> {
        const apiUrl = (this.currentOverride?.apiUrl || getLocalConfig().apiUrl).trim();
        const voice = this.currentOverride?.voice || getPref("local.voice") as string || "bm_fable";
        const model = this.currentOverride?.model || (getPref("local.model") as string) || "model";

        if (!apiUrl) {
            throw new Error(ErrorCodes.CONFIG_INCOMPLETE);
        }

        if (this.isStopped || sessionId !== this.activeSessionId) {
            const error = new Error("Request invalidated");
            error.name = "AbortError";
            throw error;
        }
        const controller = new AbortController();
        this.activeAbortControllers.add(controller);

        try {
            const response = await fetch(`${apiUrl}/v1/audio/speech`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    model: model,
                    input: sectionText,
                    voice: voice,
                    response_format: "mp3",
                }),
                signal: controller.signal,
            });

            if (!response.ok) {
                const errorText = await response.text();
                ztoolkit.log(`Local TTS API error: ${response.status} - ${errorText}`);

                if (response.status === 401) throw new Error(ErrorCodes.AUTH_FAILED);
                if (response.status === 429) throw new Error(ErrorCodes.RATE_LIMITED);
                throw new Error(ErrorCodes.API_ERROR);
            }

            return await response.blob();
        } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') throw error;
            if (error instanceof Error && Object.values(ErrorCodes).includes(error.message as any)) throw error;
            
            ztoolkit.log(`Local TTS network error: ${error}`);
            throw new Error(ErrorCodes.CONNECTION_FAILED);
        } finally {
            this.activeAbortControllers.delete(controller);
        }
    }

    private clearQueue(): void {
        this.audioQueue = [];
        this.prefetchInProgress.clear();
        this.waitingForPrefetch = false;
    }

    private invalidateActiveSession(): void {
        this.activeSessionId++;
        for (const controller of this.activeAbortControllers) controller.abort();
        this.activeAbortControllers.clear();
    }

    private async playCachedSection(startIndex?: number): Promise<void> {
        // Cached playback is active again; arriving prefetch must wait for its end.
        this.waitingForPrefetch = false;
        if (!this.sessionCache || this.sessionCache.sections.length === 0) {
            this.cachePlaybackActive = false;
            addon.data.tts.state = "idle";
            return;
        }

        if (typeof startIndex === "number") {
            this.nextCachedPlaybackIndex = Math.max(0, Math.min(startIndex, this.sessionCache.sections.length - 1));
        }

        if (this.nextCachedPlaybackIndex >= this.sessionCache.sections.length) {
            this.cachePlaybackActive = false;
            addon.data.tts.state = "idle";
            return;
        }

        const audioBlob = this.sessionCache.sections[this.nextCachedPlaybackIndex];
        if (!audioBlob) {
            this.cachePlaybackActive = false;
            addon.data.tts.state = "idle";
            return;
        }

        this.currentSectionIndex = this.nextCachedPlaybackIndex;
        this.nextCachedPlaybackIndex++;
        this.cachePlaybackActive = true;

        await this.audioPlayer.playAudio(audioBlob);
    }

    public stop(): void {
        this.invalidateActiveSession();
        this.isStopped = true;
        this.cachePlaybackActive = false;
        this.clearQueue();
        this.textSplitter.reset();
        this.audioPlayer.stop();
        addon.data.tts.state = "idle";
    }

    public pause(): void { this.audioPlayer.pause(); }
    public resume(): void { this.audioPlayer.resume(); }
    
    public skipBackward(): void {
        const currentTime = this.audioPlayer.getCurrentTime();
        if (currentTime >= 10) {
            this.audioPlayer.skipBackward(10);
            return;
        }

        if (this.sessionCache && this.currentSectionIndex > 0) {
            const prevIndex = this.currentSectionIndex - 1;
            if (this.sessionCache.sections[prevIndex]) {
                this.audioPlayer.stop();
                this.isStopped = false;
                this.playCachedSection(prevIndex);
                return;
            }
        }
        this.audioPlayer.skipBackward(10);
    }

    public skipForward(): void { this.audioPlayer.skipForward(10); }

    public async replaySection(): Promise<void> {
        if (this.sessionCache?.sections.length) {
            this.audioPlayer.stop();
            this.currentSectionIndex = -1;
            this.nextCachedPlaybackIndex = 0;
            this.isStopped = false;
            await this.playCachedSection();
        }
    }

    public dispose(): void {
        this.stop();
        this.audioPlayer.dispose();

    }
}

// ============================================================================
// Singleton and Exports
// ============================================================================

let synthesizer: LocalSynthesizer | null = null;

function getSynthesizer(): LocalSynthesizer {
    if (!synthesizer) {
        synthesizer = new LocalSynthesizer();
    }
    return synthesizer;
}

function speak(text: string, voiceOverride?: SpeechVoiceOverride): void {
    getSynthesizer().speak(text, voiceOverride).catch((error) => {
        ztoolkit.log(`Local TTS error: ${error?.message}`);

        let errorKey = "other";
        if (error?.message && Object.values(ErrorCodes).includes(error.message)) {
            errorKey = error.message;
        }

        notifyGeneric(
            [getString("popup-engineErrorTitle", { args: { engine: "local" } }),
             getString("popup-engineErrorCause", { args: { engine: "local", cause: errorKey } })],
            "error"
        );

        // The current synthesizer already stopped before propagating the error.
    });
}

function stop(): void { synthesizer?.stop(); }
function pause(): void { synthesizer?.pause(); }
function resume(): void { synthesizer?.resume(); }
function skipBackward(): void { synthesizer?.skipBackward(); }
function skipForward(): void { synthesizer?.skipForward(); }
function replaySection(): void { synthesizer?.replaySection(); }
function dispose(): void { 
    synthesizer?.dispose(); 
    synthesizer = null; 
}

function getVoices(): string[] {
    return ["bm_fable", "alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"];
}

export {
    setDefaultPrefs,
    initEngine,
    speak,
    stop,
    pause,
    resume,
    skipBackward,
    skipForward,
    replaySection,
    dispose,
    getLocalConfig,
    getVoices
};
