import { UnauthorizedError, call, generateId, styling, tokens } from "./host";
import { setReducedMotion } from "./hubs";
import { error, log } from "./log";
import { seedFrom } from "./hand";
import { IMAGE_ITEM_LIMIT, MAX_ITEMS, isImageDataUrl, visibleItems, type DiscMeta, type WheelItem } from "./model";
import { addEdit, hasEdits, initEdits, listChange, retryEdits, withEdits, type Change } from "./panel-edits";
import { PANEL_HTML } from "./panel-html";
import {
    addWheel,
    closestWheelId,
    isBusy,
    isOwnSelectionChange,
    onBoardChanged,
    onSelectionChanged,
    onSpinEvent,
    readWheel,
    selectedWheelIds,
    type SpinEvent,
    type WheelView,
} from "./wheels";

export const WEBVIEW_ID = "draw-lots:panel";
const MAX_NAME_LENGTH = 60;

/** "new": no wheel is bound, and the first added item creates one. "edit": the panel edits the bound wheel. */
type Mode = "new" | "edit";

/** A list row as the panel sees it; the image itself is sent once, by key. */
type PanelItem = { id: string; name: string; imageKey: string | null };

type PanelState = {
    mode: Mode;
    items: PanelItem[];
    /** Items the wheel draws; the panel notes that images only show with IMAGE_ITEM_LIMIT or fewer. */
    visibleCount: number;
    imageLimit: number;
    picked: string[];
    /** The bound wheel shows a result (dimmed wedges and the pill). */
    hasResult: boolean;
    removePicked: boolean;
    status: "idle" | "pending";
    max: number;
    notice: string | null;
};

type PanelMessage =
    | { type: "ready"; reducedMotion?: boolean; soundStored?: boolean }
    | { type: "needImages"; keys: string[] }
    | { type: "reducedMotion"; value: boolean }
    | { type: "setMuted"; muted: boolean }
    | { type: "add"; names: string[] }
    | { type: "rename"; id: string; name: string }
    | { type: "remove"; id: string }
    | { type: "clear" }
    | { type: "setRemovePicked"; value: boolean }
    | { type: "resetWheel" }
    | { type: "setImage"; id: string; image: string }
    | { type: "removeImage"; id: string };

let mode: Mode = "new";
/**
 * The current wheel the panel edits, by wheelId so swaps and spins keep it. It changes only
 * when a single wheel is selected, the panel creates a wheel, or the wheel leaves the board
 * (then the panel is back to "new"). Per client and session; nothing is stored.
 */
let target: string | null = null;
/** Set while the first item creates a wheel, so the new wheel's selection binds the panel to it. */
let addingWheel = false;
/** Names added while the first item's wheel is being created; they go to that wheel once bound. */
let namesWhileCreating: string[] | null = null;
/** The target wheel's meta as last read from the board. */
let targetMeta: DiscMeta | null = null;
let notice: string | null = null;
/** Sound setting for this session; null until read from storage or changed. */
let muted: boolean | null = null;
const SETTINGS_KEY = "settings";

// ---------------------------------------------------------------------------
// Webview

/** Off-state switch track; the theme tokens have no fill with 3:1 contrast against the panel. */
const SWITCH_OFF = { light: "#71717A", dark: "#8E8E93" };

function themeCss(): string {
    const theme = styling?.theme === "dark" ? "dark" : "light";
    const vars = Object.entries(tokens())
        .map(([name, value]) => `${name}: ${value};`)
        .join("");
    return `color-scheme: ${theme};--dl-switch-off: ${SWITCH_OFF[theme]};${vars}`;
}

/**
 * Sends a message to the panel. It is always attempted: the protocol has no signal for
 * whether the panel is open, and post-message answers posted: false for a panel that does
 * not exist or is not connected, which is simply ignored. The panel's "ready" handshake
 * brings it up to date whenever it starts or shows again.
 */
function post(message: unknown): void {
    void call({ type: "command:webview:post-message", req: { webviewDomId: WEBVIEW_ID, message } });
}

/**
 * Opens the panel. The rail button always calls create, which shows the panel: the
 * protocol reports no open, closed or hidden state to toggle on, and closing stays with
 * Drawdy's own close button. create answers created: false for a panel that already exists
 * (it is shown again, not duplicated or reloaded), so the current state is sent right away
 * instead of waiting for a "ready" that a kept document would not send.
 */
export async function openPanel(): Promise<void> {
    const created = await call({
        type: "command:webview:create",
        req: { webviewDomId: WEBVIEW_ID, htmlContent: PANEL_HTML.replace("/*__THEME__*/", themeCss()), keepStateWhenClosed: false },
    });
    if (created.res.error) {
        error("panel could not open", created.res.error);
        return;
    }
    if (created.res.value?.created === false) await sendFullState();
}

/** Everything the panel shows: theme, sound setting, binding, list, picks, toggle and all images. */
async function sendFullState(): Promise<void> {
    sentImages = new Set();
    onThemeChanged();
    // Sound is off until the user turns it on.
    post({ type: "sound", muted: muted ?? true });
    pushState();
}

export function onThemeChanged(): void {
    post({ type: "theme", css: themeCss() });
}

/** Shows a short message in the panel, e.g. when a permission was denied. */
export function showNotice(text: string): void {
    notice = text;
    pushState();
}

// ---------------------------------------------------------------------------
// State

/** The bound wheel with the edits made here that are not on the board yet. */
function shownMeta(): DiscMeta | null {
    return mode === "edit" && target && targetMeta ? withEdits(target, targetMeta) : null;
}

/** Image keys already sent since the last full state; reset by every full state. */
let sentImages = new Set<string>();
/** Image data URLs of the rows last sent, by key, so the panel can ask for one again. */
let imagesByKey = new Map<string, string>();

const imageKey = (image: string) => `${image.length.toString(36)}-${(seedFrom(image) >>> 0).toString(36)}`;

/** Sends the images the panel does not have yet, then the rows refer to them by key. */
function panelItems(items: WheelItem[]): PanelItem[] {
    const fresh: Record<string, string> = {};
    imagesByKey = new Map();
    const rows = items.map((it) => {
        if (!it.image) return { id: it.id, name: it.name, imageKey: null };
        const key = imageKey(it.image);
        imagesByKey.set(key, it.image);
        if (!sentImages.has(key)) {
            fresh[key] = it.image;
            sentImages.add(key);
        }
        return { id: it.id, name: it.name, imageKey: key };
    });
    if (Object.keys(fresh).length > 0) post({ type: "images", images: fresh });
    return rows;
}

function pushState(): void {
    const meta = shownMeta();
    const state: PanelState = {
        mode,
        items: panelItems(meta?.items ?? []),
        visibleCount: meta ? visibleItems(meta).length : 0,
        imageLimit: IMAGE_ITEM_LIMIT,
        picked: meta?.picked ?? [],
        hasResult: (meta?.winnerId ?? null) !== null,
        removePicked: meta?.removePicked ?? true,
        status: target && hasEdits(target) ? "pending" : "idle",
        max: MAX_ITEMS,
        notice,
    };
    post({ type: "state", state });
}

async function setTarget(nextMode: Mode, wheelId: string | null): Promise<void> {
    mode = nextMode;
    if (target !== wheelId) {
        // Unwritten edits of the wheel left behind are kept with it and still written.
        target = wheelId;
        targetMeta = null;
        const meta = wheelId ? await readWheel(wheelId) : null;
        // The panel may have moved on to another wheel in the meantime.
        if (target !== wheelId) return;
        targetMeta = meta;
    }
    pushState();
}

/**
 * Selecting exactly one wheel binds the panel to it. Deselecting, selecting other elements or
 * several wheels, and the driver's own selection changes (spins, swaps) leave the binding alone.
 */
async function onSelection(): Promise<void> {
    if (isOwnSelectionChange() && !addingWheel) return;
    const wheels = await selectedWheelIds();
    if (wheels.length === 1 && (mode !== "edit" || target !== wheels[0])) {
        log("panel bound to wheel", { wheelId: wheels[0] });
        await setTarget("edit", wheels[0]);
    }
}

/** Set while autoBind runs, so board refreshes in the meantime do not start another one. */
let autoBinding = false;

/**
 * With no wheel bound, binds the panel to the wheel closest to the viewport centre, or shows
 * "New wheel" when the board has none, so typing never creates a second wheel by accident.
 */
async function autoBind(): Promise<void> {
    if (autoBinding) return;
    autoBinding = true;
    try {
        const wheelId = await closestWheelId().catch(() => null);
        if (wheelId) log("panel bound to the closest wheel", { wheelId });
        await setTarget(wheelId ? "edit" : "new", wheelId);
    } finally {
        autoBinding = false;
    }
}

function onBoard(wheels: WheelView[]): void {
    retryEdits();
    if (!target) return;
    const view = wheels.find((w) => w.meta.wheelId === target);
    if (!view) {
        // Every disc of the wheel is gone (deleted, or undone away); a swap always keeps one.
        if (!isBusy(target)) {
            log("panel unbound: wheel left the board", { wheelId: target });
            void autoBind().then(sendFullState);
        }
        return;
    }
    // Meta is the source of truth: another client's change shows up here.
    targetMeta = view.meta;
    pushState();
}

// ---------------------------------------------------------------------------
// List operations

function newItems(names: string[]): WheelItem[] {
    return names
        .map((n) => n.trim().slice(0, MAX_NAME_LENGTH))
        .filter((n) => n.length > 0)
        .map((name) => ({ id: generateId(), name }));
}

/** Edits the bound wheel. It works while the wheel is still being read, so no edit is lost. */
function edit(change: Change, delay?: number): void {
    if (mode === "edit" && target) addEdit(target, change, delay);
}

/** Adds items at the end, up to the limit. Items that are on the wheel already are not added again. */
function addItems(added: WheelItem[]): void {
    edit(
        listChange((items) => {
            const ids = new Set(items.map((it) => it.id));
            return [...items, ...added.filter((it) => !ids.has(it.id))].slice(0, Math.max(items.length, MAX_ITEMS));
        })
    );
}

function changeItem(id: string, change: (item: WheelItem) => WheelItem): void {
    edit(listChange((items) => items.map((it) => (it.id === id ? change(it) : it))));
}

function removeItems(ids: string[]): void {
    const gone = new Set(ids);
    edit(listChange((items) => items.filter((it) => !gone.has(it.id))));
}

// ---------------------------------------------------------------------------
// Sound settings and spin sound

/**
 * Reads the stored sound setting. Only called when the panel reports that it was stored
 * before, which means the storage permission was already decided, so reading never prompts.
 */
async function loadMuted(): Promise<void> {
    const res = await call({ type: "command:kv-storage:get", req: { key: SETTINGS_KEY } });
    const stored = res.res.value?.got?.muted;
    if (typeof stored === "boolean") muted = stored;
}

/** Keeps the setting for the session and stores it; the first store asks for the storage permission. */
async function saveMuted(value: boolean): Promise<void> {
    muted = value;
    const res = await call({ type: "command:kv-storage:set", req: { key: SETTINGS_KEY, payload: { muted: value } } });
    if (res.res.error) {
        log("sound setting kept for this session only", { error: res.res.error.type });
        return;
    }
    post({ type: "soundStored" });
}

/** Forwards spin timing to the panel, which plays the sound. A closed panel just drops it. */
function onSpin(event: SpinEvent): void {
    const bound = mode === "edit" && target === event.wheelId;
    if (event.type === "start") {
        if (event.local || bound) post({ type: "spin", wheelId: event.wheelId, schedule: event.schedule, elapsedMs: event.elapsedMs });
    } else if (event.type === "cancel") {
        post({ type: "spinCancel", wheelId: event.wheelId });
    } else if (event.local || bound) {
        post({ type: "land", wheelId: event.wheelId });
    }
}

export async function onPanelMessage(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) return;
    const message = raw as PanelMessage;
    switch (message.type) {
        case "ready":
            // Sent by the panel whenever it loads or shows again; always answered with the full state.
            if (typeof message.reducedMotion === "boolean") setReducedMotion(message.reducedMotion);
            if (muted === null && message.soundStored) await loadMuted().catch(() => undefined);
            await onSelection();
            if (!target) await autoBind();
            await sendFullState();
            return;
        case "needImages": {
            // The panel lost images it was sent (e.g. it reloaded): send them again.
            const images: Record<string, string> = {};
            for (const key of message.keys) {
                const image = imagesByKey.get(key);
                if (image) images[key] = image;
            }
            if (Object.keys(images).length > 0) post({ type: "images", images });
            return;
        }
        case "reducedMotion":
            setReducedMotion(message.value);
            return;
        case "setMuted":
            await saveMuted(message.muted).catch(() => undefined);
            return;
        case "add":
            if (mode === "new" || namesWhileCreating) await createWheel(message.names);
            else addItems(newItems(message.names));
            return;
        case "rename": {
            const name = message.name.trim().slice(0, MAX_NAME_LENGTH);
            if (!name) return;
            changeItem(message.id, (it) => ({ ...it, name }));
            return;
        }
        case "remove":
            removeItems([message.id]);
            return;
        case "setImage":
            // An image change is a list edit: same debounce, same disc swap.
            if (!isImageDataUrl(message.image)) return;
            changeItem(message.id, (it) => ({ ...it, image: message.image }));
            return;
        case "removeImage":
            changeItem(message.id, ({ image: _removed, ...rest }) => rest);
            return;
        case "clear":
            // Only what the panel shows: a name added right after stays.
            removeItems((shownMeta()?.items ?? []).map((it) => it.id));
            return;
        case "setRemovePicked":
            edit((meta) => ({ ...meta, removePicked: message.value }), 0);
            return;
        case "resetWheel":
            // Back to rest at the current rotation, with nothing picked, in one write.
            edit((meta) => ({ ...meta, picked: [], winnerId: null, labelDeg: undefined }), 0);
            return;
    }
}

/**
 * The first item (or a pasted batch) creates a wheel at the viewport centre, selects it and
 * binds the panel to it. Names added before the wheel exists are applied to it as a normal
 * list edit once it is bound.
 */
async function createWheel(names: string[]): Promise<void> {
    if (namesWhileCreating) {
        namesWhileCreating.push(...names);
        return;
    }
    const items = newItems(names).slice(0, MAX_ITEMS);
    if (items.length === 0) return;
    namesWhileCreating = [];
    addingWheel = true;
    try {
        // The new wheel is selected too, but that event may come late or not at all.
        await setTarget("edit", await addWheel(items));
    } catch (err) {
        if (err instanceof UnauthorizedError) showNotice("Draw Lots needs access to the board. Re-enable it in the extension permissions.");
        else error("creating a wheel failed", { err });
    } finally {
        addingWheel = false;
        const later = namesWhileCreating;
        namesWhileCreating = null;
        if (later.length > 0) addItems(newItems(later));
    }
}

export function initPanel(): void {
    initEdits({
        changed: (wheelId) => {
            // Until the wheel is read there is no list to show; the panel keeps the last one.
            if (wheelId === target && targetMeta) pushState();
        },
        written: (wheelId, meta) => {
            // The board may already have reported this write, or a later one by someone else.
            if (wheelId === target && (!targetMeta || targetMeta.version <= meta.version)) targetMeta = meta;
        },
        denied: () => showNotice("Draw Lots needs access to the board. Re-enable it in the extension permissions."),
    });
    onSelectionChanged(() => void onSelection());
    onBoardChanged(onBoard);
    onSpinEvent(onSpin);
}
