const test = require('node:test');
const assert = require('node:assert/strict');
const {load, prefs} = require('./helpers.cjs');

function loadLanguageVoices(values = {}, globals = {}) {
    return load('src/modules/languageVoices.ts', {'./utils/prefs': prefs(values)}, {ztoolkit: {log() {}}, ...globals});
}

test('normalizes BCP-47 tags, ISO 639-2/3 codes, and language names from Zotero Language fields', () => {
    const lv = loadLanguageVoices();
    assert.equal(lv.normalizeLanguageTag('en_gb'), 'en-GB');
    assert.equal(lv.normalizeLanguageTag('de-de'), 'de-DE');
    assert.equal(lv.normalizeLanguageTag('ger'), 'de');
    assert.equal(lv.normalizeLanguageTag('deu'), 'de');
    assert.equal(lv.normalizeLanguageTag('Deutsch'), 'de');
    assert.equal(lv.normalizeLanguageTag('Swedish'), 'sv');
    assert.equal(lv.normalizeLanguageTag('Svenska'), 'sv');
    assert.equal(lv.normalizeLanguageTag('British English'), 'en-GB');
    assert.equal(lv.normalizeLanguageTag('English (US)'), 'en-US');
    assert.deepEqual(Array.from(lv.parseLanguageField('German; en-GB')), ['de', 'en-GB']);
});

test('matches exact regional tags first, then primary language, then saved regional fallback', () => {
    const lv = loadLanguageVoices();
    const entries = {
        en: {engine: 'google', voice: 'en-US-Chirp3-HD-Charon', language: 'en-US'},
        'en-GB': {engine: 'azure', voice: 'en-US-FableTurboMultilingualNeural', language: 'en-GB'},
        'de-DE': {engine: 'google', voice: 'de-DE-Chirp3-HD-Orus', language: 'de-DE'},
        no: {engine: 'google', voice: 'nb-NO-Wavenet-A', language: 'nb-NO'},
    };

    assert.equal(lv.matchLanguageVoice('en-GB', entries).entry.voice, 'en-US-FableTurboMultilingualNeural');
    assert.equal(lv.matchLanguageVoice('en-US', entries).entry.voice, 'en-US-Chirp3-HD-Charon');
    assert.equal(lv.matchLanguageVoice('English', entries).entry.voice, 'en-US-Chirp3-HD-Charon');
    assert.equal(lv.matchLanguageVoice('German', entries).entry.voice, 'de-DE-Chirp3-HD-Orus');
    assert.equal(lv.matchLanguageVoice('de-AT', entries).entry.voice, 'de-DE-Chirp3-HD-Orus');
    assert.equal(lv.matchLanguageVoice('nb-NO', entries).entry.voice, 'nb-NO-Wavenet-A');
    assert.equal(lv.matchLanguageVoice('fr', entries), null);
});

test('reads Zotero Language field from regular items and attachment parent items', () => {
    const parent = {getField: field => field === 'language' ? 'German' : ''};
    const attachment = {getField: () => '', parentItem: parent};
    const attachmentById = {getField: () => '', parentItemID: 42};
    const lv = loadLanguageVoices({}, {
        Zotero: {
            Items: {
                get: id => id === 42 ? parent : id === 99 ? attachment : null,
            },
        },
    });

    assert.equal(lv.getItemLanguage(parent), 'German');
    assert.equal(lv.getItemLanguage(attachment), 'German');
    assert.equal(lv.getItemLanguage(attachmentById), 'German');
    assert.equal(lv.getReaderLanguage({itemID: 99}), 'German');
    assert.equal(lv.getReaderLanguage({itemID: 777}), '');
});

test('ttsHooks infers language from Zotero item and routes controls to the active engine', async () => {
    const values = {
        'ttsEngine.current': 'google',
        'autoLanguage.enabled': true,
        languageVoices: JSON.stringify({
            de: {engine: 'azure', voice: 'de-DE-KatjaNeural', language: 'de-DE'},
            en: {engine: 'google', voice: 'en-GB-Chirp3-HD-Charon', language: 'en-GB'},
        }),
    };
    const lv = loadLanguageVoices(values, {
        Zotero: {
            Items: {
                get: id => {
                    if (id === 10) return {getField: () => '', parentItem: {getField: f => f === 'language' ? 'Deutsch' : ''}};
                    if (id === 20) return {getField: () => '', parentItem: {getField: () => ''}};
                    return null;
                },
            },
        },
    });

    const calls = [];
    const addon = {
        data: {
            tts: {
                status: 'ready',
                state: 'idle',
                current: 'google',
                engines: {
                    google: {
                        status: 'ready', canPause: true,
                        speak(text, override) { addon.data.tts.state = 'playing'; calls.push(['google.speak', text, override]); },
                        stop() { addon.data.tts.state = 'idle'; calls.push(['google.stop']); },
                        pause() { addon.data.tts.state = 'paused'; calls.push(['google.pause']); },
                        resume() { addon.data.tts.state = 'playing'; calls.push(['google.resume']); },
                    },
                    azure: {
                        status: 'ready', canPause: true,
                        speak(text, override) { addon.data.tts.state = 'playing'; calls.push(['azure.speak', text, override]); },
                        stop() { addon.data.tts.state = 'idle'; calls.push(['azure.stop']); },
                        pause() { addon.data.tts.state = 'paused'; calls.push(['azure.pause']); },
                        resume() { addon.data.tts.state = 'playing'; calls.push(['azure.resume']); },
                    },
                },
            },
        },
    };

    const hooks = load('src/modules/tts/ttsHooks.ts', {
        '.': {
            checkStatus: () => true,
            checkEngineStatus: name => addon.data.tts.engines[name]?.status === 'ready',
        },
        '../utils/locale': {},
        '../utils/prefs': prefs(values),
        '../utils/text': {preprocessText: s => s},
        '../utils/notify': {notifyTTSStatus() {}},
        '../utils/readerUtils': {getSelectedAnnotations: () => [], getFullText: async () => ''},
        '../languageVoices': lv,
    }, {addon, ztoolkit: {log() {}}});

    // German attachment triggers Azure German voice without changing default engine
    hooks.speak('Hallo Welt.', {reader: {itemID: 10}});
    assert.equal(addon.data.tts.current, 'google');
    assert.equal(calls[0][0], 'azure.speak');
    assert.equal(calls[0][1], 'Hallo Welt.');
    assert.deepEqual({...calls[0][2]}, {voice: 'de-DE-KatjaNeural', language: 'de-DE', model: undefined, apiUrl: undefined});

    // Pause and stop go to Azure while it is active
    hooks.pause();
    hooks.resume();
    assert.deepEqual(calls.slice(1, 3), [['azure.pause'], ['azure.resume']]);

    // Speaking an item without a Language field stops Azure and falls back to default Google voice
    hooks.speak('Default text.', {reader: {itemID: 20}});
    assert.deepEqual(calls.slice(3), [['azure.stop'], ['google.speak', 'Default text.', undefined]]);

    // Disabling autoLanguage bypasses preferred language mapping
    values['autoLanguage.enabled'] = false;
    hooks.speak('Noch ein Satz.', {reader: {itemID: 10}});
    assert.deepEqual(calls.at(-1), ['google.speak', 'Noch ein Satz.', undefined]);
});

test('changing Google language in preferences restores preferred voice or clears stale voice pref', async () => {
    const values = {
        'google.apiKey': 'test-key',
        'google.language': 'de-DE',
        'google.voice': 'de-DE-Chirp3-HD-Orus',
        languageVoices: JSON.stringify({
            en: {engine: 'google', voice: 'en-GB-Chirp3-HD-Charon', language: 'en-GB'},
        }),
    };
    const lv = loadLanguageVoices(values);

    const makeMenu = (id) => ({
        id,
        value: '',
        selectedIndex: -1,
        attrs: new Map(),
        setAttribute(k, v) { this.attrs.set(k, v); },
        removeAttribute(k) { this.attrs.delete(k); },
        hasAttribute(k) { return this.attrs.has(k); },
    });
    const makePopup = () => ({
        children: [],
        set innerHTML(_) { this.children = []; },
        appendChild(child) { this.children.push(child); },
    });

    const elements = {
        'google-language': makeMenu('google-language'),
        'google-language-popup': makePopup(),
        'google-voice': makeMenu('google-voice'),
        'google-voice-popup': makePopup(),
        'google-key': {value: 'test-key'},
        'google-testVoice-btn': makeMenu('google-testVoice-btn'),
        'langVoices-language': {value: ''},
    };
    const doc = {
        getElementById: id => elements[id] || null,
        createXULElement: tag => ({tag, attrs: new Map(), setAttribute(k, v) { this.attrs.set(k, v); }}),
    };

    const voices = [
        {name: 'de-DE-Chirp3-HD-Orus', languageCodes: ['de-DE']},
        {name: 'en-GB-Chirp3-HD-Charon', languageCodes: ['en-GB']},
        {name: 'fr-FR-Neural2-A', languageCodes: ['fr-FR']},
    ];

    const prefsWin = load('src/modules/prefsWindow.ts', {
        '../../package.json': require('../package.json'),
        './utils/locale': {getString: () => ''},
        './utils/prefs': prefs(values),
        './favourites': {},
        './languageVoices': lv,
    }, {
        setTimeout: fn => fn(),
        ztoolkit: {log() {}},
        addon: {
            data: {
                tts: {
                    engines: {
                        google: {
                            extras: {
                                getGoogleConfig: () => ({apiKey: 'test-key'}),
                                getAllVoices: async () => ({success: true, voices}),
                                extractLanguages: list => [...new Set(list.flatMap(v => v.languageCodes))].sort(),
                                filterVoicesByLanguage: (list, lang) => list.filter(v => v.languageCodes.includes(lang)).map(v => v.name).sort(),
                            },
                        },
                    },
                },
            },
        },
    });

    // Trigger initial voice fetch to warm cache
    prefsWin.prefsRefreshHook('google-key-change', doc);
    await new Promise(resolve => setImmediate(resolve));

    // Switch to en-GB -> restores saved preferred English voice
    elements['google-language'].value = 'en-GB';
    values['google.language'] = 'en-GB';
    prefsWin.prefsRefreshHook('google-language-change', doc);
    assert.equal(values['google.voice'], 'en-GB-Chirp3-HD-Charon');
    assert.equal(elements['google-voice'].value, 'en-GB-Chirp3-HD-Charon');

    // Switch to fr-FR (no saved preference) -> clears stale voice instead of sending mismatched pair
    elements['google-language'].value = 'fr-FR';
    values['google.language'] = 'fr-FR';
    prefsWin.prefsRefreshHook('google-language-change', doc);
    assert.equal(values['google.voice'], '');
    assert.equal(elements['google-voice'].selectedIndex, -1);
});
