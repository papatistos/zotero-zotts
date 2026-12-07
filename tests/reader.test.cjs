const test = require("node:test");
const assert = require("node:assert/strict");
const {load, prefs} = require("./helpers.cjs");
test("detached Play reads its reader rather than a library tab", async () => {
    const reader = {id: "detached"};
    const spoken = [];
    const hooks = load("src/modules/tts/ttsHooks.ts", {
        ".": {checkStatus: () => true}, "../utils/locale": {},
        "../utils/prefs": prefs({}), "../utils/text": {preprocessText: s => s}, "../utils/notify": {},
        "../utils/readerUtils": {getSelectedAnnotations(r) {assert.equal(r, reader); return [];}, getFullText: async r => {assert.equal(r, reader); return "detached text";}},
        "../languageVoices": {getItemLanguage: () => "", getReaderLanguage: () => "", resolveLanguageVoice: () => null},
    }, {Zotero_Tabs: {selectedType: "library"}, Zotero: {getActiveZoteroPane() {throw Error("Wrong library context");}}, ztoolkit: {Reader: {getSelectedText: () => ""}}, addon: {data: {tts: {state: "idle", current: "azure", engines: {azure: {speak: t => spoken.push(t)}}}}}});
    hooks.speakOrResume(undefined, reader);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(spoken, ["detached text"]);
});
test("toolbar Play passes the event reader to the speech hook", () => {
    const events = {};
    let options;
    const reader = {id: "detached"};
    const calls = [];
    const module = load("src/modules/reader.ts", {
        "../../package.json": {config: {addonID: "test"}}, "./utils/locale": {}, "./utils/readerUtils": {}, "./utils/prefs": prefs({}),
    }, {Zotero: {Reader: {_unregisterEventListenerByPluginID() {}, registerEventListener(name, fn) {events[name]=fn;}}},
        ztoolkit: {UI: {createElement(doc, tag, value) {options=value; return {};}}}, addon: {data: {ui: {icons: {}, toolbars: []}}, hooks: {onSpeakOrResume: (...args) => calls.push(args)}}});
    module.registerReaderListeners();
    events.renderToolbar({reader, doc: {}, append() {}});
    options.children[3].listeners[0].listener();
    assert.equal(calls[0][0], undefined);
    assert.equal(calls[0][1], reader);
});
test("read-to-end extracts PDF pages in small batches and yields between them", async () => {
    let active = 0, maxActive = 0, yields = 0;
    const pdfDocument = {numPages: 40, async getPage(n) {
        return {async getTextContent() {
            active++; maxActive = Math.max(maxActive, active);
            await new Promise(resolve => setImmediate(resolve));
            active--;
            return {items: [{str: n === 1 ? "before Start here" : "page " + n}]};
        }};
    }};
    const reader = {type: "pdf", _internalReader: {_annotationManager: {_annotations: []},
        _primaryView: {initializedPromise: Promise.resolve(), _iframeWindow: {PDFViewerApplication: {pdfDocument}}}}};
    const utils = load("src/modules/utils/readerUtils.ts", {
        "./notify": {notifyGeneric() {}}, "./locale": {getString: s => s}, "./prefs": prefs({}),
    }, {ztoolkit: {log() {}, Reader: {getSelectedText: () => "Start here"}},
        setTimeout(fn, ms) { yields++; return setTimeout(fn, ms); }});
    const text = await utils.getSelectedTextToEnd(reader, {position: {pageIndex: 0}});
    assert.ok(text.startsWith("Start here\n\npage 2\n\npage 3"));
    assert.ok(text.endsWith("page 40"));
    assert.ok(maxActive <= 4, "at most four pages are extracted at once, saw " + maxActive);
    assert.ok(yields >= 9, "extraction yields to the event loop between batches, saw " + yields);
});
