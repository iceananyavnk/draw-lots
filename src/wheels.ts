import type { DriverCommandRequest, SubscribedDrawdyElement } from "@drawdy/driver-protocol";
import { call, generateId, sleep, unwrap } from "./host";
import { animateSpin, discForHubElement, hubLookOf, isSuppressed, rekeyHub, releaseHub, removeHub, suppressHub, syncHubs, type HubLook } from "./hubs";
import {
    HUB_RADIUS,
    META_KEY,
    MIN_ITEMS,
    RESULT_HEIGHT,
    WHEEL_SIZE,
    discCenter,
    discScale,
    hubState,
    normalizeDeg,
    readMeta,
    spinnableItems,
    visibleItems,
    visibleWinnerIndex,
    type DiscMeta,
    type Rect,
    type WheelItem,
} from "./model";
import { cryptoRandom } from "./random";
import { renderMeta } from "./render";
import { WHEEL_BODY, pickSpin, pushFor, wedgeAtNotch } from "./spin-math";
import type { SpinSchedule } from "./spin-schedule";
import { seedFrom } from "./hand";
import { DEBUG, debug, error, log, warn } from "./log";

/** How often a spun disc is read until Drawdy has saved where it stopped. */
const REST_POLL_MS = 100;
/** Extra time for that save: a hidden tab runs the physics only about once per second. */
const REST_TIMEOUT_MS = 10_000;
/** Another client's spin counts as over this long after it should have stopped, if its result never comes. */
const REMOTE_RESULT_GRACE_MS = 3000;
/** Head start of a new image over the push that turns it: a board without the element yet ignores the push. */
const PUSH_DELAY_MS = 150;
/**
 * How long a replaced disc stays under its replacement. The other boards download the new image,
 * draw nothing until they have it, and cannot report when they do; the old disc covers that time.
 */
const RETIRE_AFTER_MS = 3000;
/** When, into a spin, its result and the disc of the next one are drawn and added: the wheel is slow by then. */
const PREPARE_AFTER_MS = 2000;
/** Size of a waiting disc relative to the wheel, so its uneven rim never shows around the disc on top. */
const READY_SCALE = 0.94;
/** Clicks on discs that appeared or were dragged this recently never start a spin. */
const CLICK_GUARD_MS = 500;
const REFRESH_DELAY_MS = 50;
const RESIZE_SETTLE_MS = 150;
const PLACEMENT_GAP = 40;
/** Selection events this soon after this driver changed the selection are its own echo. */
const OWN_SELECTION_MS = 600;
const STACK_EPSILON = 1;


type Disc = {
    id: string;
    meta: DiscMeta;
    rect: Rect;
    locked: boolean;
    frameId?: string;
    groupId?: string;
    /** Rotation of the element itself, on top of the rotation drawn into its image. */
    turnedDeg: number;
    layer: number;
    /** Position in the scene order returned by Drawdy; higher is drawn later, on top. */
    z: number;
};

/** Disc ids this session has seen on the board; a new id carrying a known wheelId is a copy. */
const seen = new Set<string>();
const appearedAt = new Map<string, number>();
const movedAt = new Map<string, number>();
const lastRect = new Map<string, Rect>();
const wheelOfDisc = new Map<string, string>();
/** Selected element ids, plus ids deselected in the last moment (a delete clears the selection first). */
let selection = new Set<string>();
const recentlySelected = new Map<string, number>();
const SELECTION_GRACE_MS = 1000;
/** Disc ids this client added and has not yet classified. */
const ownAdds = new Set<string>();
/** Every top-left a wheel's discs have occupied this session, by wheelId. */
const knownSpots = new Map<string, { x: number; y: number }[]>();
/** Disc ids reported by elements-added or elements-replaced since the last refresh. */
const pendingAppeared = new Set<string>();
/** wheelIds with a spin in progress on this client. */
const spinning = new Set<string>();
/** wheelIds with a list change being written by this client. */
const writing = new Set<string>();
/** Disc ids this client is removing, so their removal is not taken for a user delete. */
const ownRemovals = new Set<string>();
const metaOfDisc = new Map<string, DiscMeta>();
/** Replaced discs still under their replacement; see retire. */
const retiring = new Set<string>();
let ownSelectionUntil = 0;

/** A disc as the panel sees it. */
export type WheelView = { discId: string; meta: DiscMeta; selected: boolean };
type BoardListener = (wheels: WheelView[]) => void;
const boardListeners: BoardListener[] = [];
const selectionListeners: (() => void)[] = [];

/** Called after every board refresh with the top disc of every wheel. */
export function onBoardChanged(fn: BoardListener): void {
    boardListeners.push(fn);
}

export function onSelectionChanged(fn: () => void): void {
    selectionListeners.push(fn);
}

/**
 * Spin events for sound. `elapsedMs` is how far into the schedule the spin already is when
 * the event fires. Remote events come from another client's spin image (which carries the
 * schedule) or its result; this client does not animate those.
 */
export type SpinEvent =
    | { type: "start"; wheelId: string; schedule: SpinSchedule; elapsedMs: number; local: boolean }
    | { type: "cancel"; wheelId: string }
    | { type: "land"; wheelId: string; local: boolean };
const spinListeners: ((event: SpinEvent) => void)[] = [];

export function onSpinEvent(fn: (event: SpinEvent) => void): void {
    spinListeners.push(fn);
}

function emitSpin(event: SpinEvent): void {
    for (const fn of spinListeners) fn(event);
}

/** wheelIds another client is spinning, until when at the latest; the panel chimes for these by schedule. */
const remoteSpinUntil = new Map<string, number>();

const isWorking = (wheelId: string) => spinning.has(wheelId) || writing.has(wheelId);
const isSpunElsewhere = (wheelId: string) => (remoteSpinUntil.get(wheelId) ?? 0) > Date.now();

/** True while this client changes the wheel or any client spins it. */
export function isBusy(wheelId: string): boolean {
    return isWorking(wheelId) || isSpunElsewhere(wheelId);
}

/** The rotation a disc shows: the one drawn into its image plus the element's own. */
const shownDeg = (d: Disc) => normalizeDeg(d.meta.rotationDeg + d.turnedDeg);

/** True while a selection change this driver made (clear for a spin, reselect after a swap) is echoing back. */
export function isOwnSelectionChange(): boolean {
    return Date.now() < ownSelectionUntil;
}

function quietSelection(): void {
    ownSelectionUntil = Date.now() + OWN_SELECTION_MS;
}
let notify: (text: string) => void = () => {};

export function setNotifier(fn: (text: string) => void): void {
    notify = fn;
}

// ---------------------------------------------------------------------------
// Scene access

function rectOf(el: SubscribedDrawdyElement): Rect | null {
    if (el.x === undefined || el.y === undefined || el.width === undefined || el.height === undefined) return null;
    return { x: el.x, y: el.y, width: el.width, height: el.height };
}

/** The wheel discs on the board. `ready` holds the ones waiting to be raised, which are in no other list. */
async function queryBoard(): Promise<{ discs: Disc[]; ready: Disc[]; legacyHubs: { id: string; locked: boolean }[] }> {
    const { drawdyElements } = unwrap(
        await call({
            type: "command:scene:get-drawdy-elements",
            req: { properties: ["meta", "x", "y", "width", "height", "locked", "frameId", "groupId", "rotation", "layer"] },
        })
    );
    const discs: Disc[] = [];
    const ready: Disc[] = [];
    const legacyHubs: { id: string; locked: boolean }[] = [];
    for (const [z, el] of drawdyElements.entries()) {
        const meta = readMeta(el.meta);
        if (meta === "legacy-hub") {
            legacyHubs.push({ id: el.id, locked: el.locked === true });
            continue;
        }
        const rect = rectOf(el);
        if (!meta || !rect) continue;
        (meta.ready ? ready : discs).push({
            id: el.id,
            meta,
            rect,
            locked: el.locked === true,
            frameId: el.frameId,
            groupId: el.groupId,
            turnedDeg: ((el.rotation ?? 0) * 180) / Math.PI,
            layer: el.layer ?? 0,
            z,
        });
    }
    return { discs, ready, legacyHubs };
}

function noteAppeared(ids: string[]): void {
    const now = Date.now();
    for (const id of ids) appearedAt.set(id, now);
}

/** Records discs reported by elements-added or elements-replaced; the next refresh classifies them. */
export function discsAppeared(ids: string[]): void {
    noteAppeared(ids);
    ids.forEach((id) => pendingAppeared.add(id));
    scheduleRefresh();
}

function rememberSpot(wheelId: string, rect: Rect): void {
    const spots = knownSpots.get(wheelId) ?? [];
    if (!spots.some((p) => isStacked(p, rect))) spots.push({ x: rect.x, y: rect.y });
    knownSpots.set(wheelId, spots);
}

/** Removes elements, unlocking first where needed. */
async function removeElements(elements: { id: string; locked: boolean }[]): Promise<void> {
    if (elements.length === 0) return;
    // Undo, redo or another client may already have removed some of them: act only on what is still there.
    const { drawdyElements } = unwrap(
        await call({ type: "command:scene:get-drawdy-elements", req: { properties: ["x"], drawdyElementIds: elements.map((el) => el.id) } })
    );
    const present = new Set(drawdyElements.map((el) => el.id));
    const existing = elements.filter((el) => present.has(el.id));
    if (existing.length === 0) return;
    const locked = existing.filter((el) => el.locked);
    if (locked.length > 0) {
        await call({
            type: "command:scene:update-drawdy-elements",
            req: { updates: locked.map((el) => ({ drawdyElementId: el.id, properties: { locked: false } })) },
        });
    }
    const ids = existing.map((el) => el.id);
    ids.forEach((id) => ownRemovals.add(id));
    await call({ type: "command:scene:remove-drawdy-elements", req: { drawdyElementIds: ids } });
}

const isStacked = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < STACK_EPSILON && Math.abs(a.y - b.y) < STACK_EPSILON;

/**
 * The disc of a stack that owns the hub: the one drawn on top (latest in scene order),
 * then the most recently added or restored, then the highest version.
 */
function topOf(stack: Disc[]): Disc {
    return stack.reduce((a, b) => {
        if (a.z !== b.z) return b.z > a.z ? b : a;
        const ta = appearedAt.get(a.id) ?? 0;
        const tb = appearedAt.get(b.id) ?? 0;
        if (ta !== tb) return tb > ta ? b : a;
        return b.meta.version > a.meta.version ? b : a;
    });
}

/** Undo can leave several discs of one wheel stacked at one spot; only the top one shows a hub. */
function stackOwners(discs: Disc[]): Disc[] {
    return discs.filter((d) => {
        const stack = stackOf(d, discs);
        const owner = topOf([d, ...stack]);
        if (DEBUG && owner.id === d.id && stack.length > 0) {
            debug("stack", { owner: d.id, members: [d, ...stack].map((m) => ({ id: m.id, version: m.meta.version, z: m.z })) });
        }
        return owner.id === d.id;
    });
}

/**
 * Removes every disc of `wheelId` stacked at `spot` except `keepId`. Only called for user
 * actions (drag, resize, delete), never in response to undo, so it cannot loop with history.
 */
async function clearStackAt(wheelId: string, spot: { x: number; y: number }, keepId: string | null, discs: Disc[], action: string): Promise<void> {
    if (spinning.has(wheelId)) return;
    const others = discs.filter((d) => d.id !== keepId && d.meta.wheelId === wheelId && isStacked(d.rect, spot));
    if (others.length === 0) return;
    log("removing stacked discs on a user action", { action, keep: keepId, remove: others.map((d) => d.id) });
    for (const d of others) await removeHub(d.id);
    await removeElements(others);
}

/**
 * Takes replaced discs off the board once the other boards have had time to load the image on
 * top of them. A "Picked" label sticks out below the new image, so it is cropped off right away.
 */
function retire(discs: Disc[]): void {
    const fresh = discs.filter((d) => !retiring.has(d.id));
    if (fresh.length === 0) return;
    fresh.forEach((d) => retiring.add(d.id));
    void sleep(RETIRE_AFTER_MS)
        .then(() => removeElements(fresh))
        .catch((err) => error("removing replaced discs failed", { err }))
        .finally(() => fresh.forEach((d) => retiring.delete(d.id)));
}

type ElementUpdate = Extract<DriverCommandRequest, { type: "command:scene:update-drawdy-elements" }>["req"]["updates"][number];

/** The update that crops the "Picked" label off a result disc, leaving the wheel where it is; none without a label. */
function labelCrop(disc: Disc): ElementUpdate[] {
    if (disc.rect.height <= disc.rect.width + 1) return [];
    return [{ drawdyElementId: disc.id, properties: { crop: { topLeft: [0, 0], bottomRight: [1, disc.rect.width / disc.rect.height] } } }];
}

async function cropLabel(disc: Disc): Promise<void> {
    const updates = labelCrop(disc);
    if (updates.length > 0) await call({ type: "command:scene:update-drawdy-elements", req: { updates } });
}

function stackOf(disc: Disc, discs: Disc[]): Disc[] {
    return discs.filter((d) => d.id !== disc.id && d.meta.wheelId === disc.meta.wheelId && isStacked(d.rect, disc.rect));
}

// ---------------------------------------------------------------------------
// Board refresh: legacy cleanup, copies, hubs

let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshChain: Promise<void> = Promise.resolve();
let firstRefresh = true;

let refreshRunning = false;
let refreshAgain = false;

/**
 * Refreshes at most REFRESH_DELAY_MS after the first change of a burst. The timer is not
 * reset by later events, so a long burst of undos cannot hold hubs back until it ends; a
 * change during a running refresh queues exactly one more.
 */
export function scheduleRefresh(): void {
    if (refreshTimer) return;
    if (refreshRunning) {
        refreshAgain = true;
        return;
    }
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refreshRunning = true;
        refreshChain = refreshChain
            .then(refresh)
            .catch((err) => error("refresh failed", { err }))
            .finally(() => {
                refreshRunning = false;
                if (refreshAgain) {
                    refreshAgain = false;
                    scheduleRefresh();
                }
            });
    }, REFRESH_DELAY_MS);
}

/** Runs a refresh right away, e.g. from activate. */
export function refreshNow(): Promise<void> {
    refreshChain = refreshChain.then(refresh);
    return refreshChain;
}

async function refresh(): Promise<void> {
    const { discs, ready, legacyHubs } = await queryBoard();
    let remoteSpins: { discId: string; schedule: SpinSchedule; t0: number }[] = [];

    // Committed hubs from builds before the preview hub.
    if (legacyHubs.length > 0) {
        log("removing committed hubs from an earlier build", { ids: legacyHubs.map((h) => h.id) });
        await removeElements(legacyHubs);
    }

    if (firstRefresh) {
        firstRefresh = false;
        discs.forEach((d) => seen.add(d.id));
    } else {
        remoteSpins = await classifyAppeared(discs);
    }

    // A waiting disc is known in advance, so the update that raises it is recognised as a spin.
    ready.forEach((d) => seen.add(d.id));
    for (const d of [...discs, ...ready]) {
        lastRect.set(d.id, d.rect);
        wheelOfDisc.set(d.id, d.meta.wheelId);
        metaOfDisc.set(d.id, d.meta);
    }
    for (const d of discs) rememberSpot(d.meta.wheelId, d.rect);
    // The top disc of every stack gets exactly one hub, centred on it; busy wheels manage their own.
    const owners = stackOwners(discs);
    const shown = owners.filter((d) => !isWorking(d.meta.wheelId) && !isSuppressed(d.id));
    const keepBusy = (discId: string) => discs.some((d) => d.id === discId && isWorking(d.meta.wheelId));
    await syncHubs(
        shown.map((d) => ({ id: d.id, rect: d.rect, look: lookOf(d.meta) })),
        keepBusy
    );
    for (const s of remoteSpins) void animateSpin(s.discId, s.schedule, s.t0);

    const views = owners.map((d) => ({ discId: d.id, meta: d.meta, selected: selection.has(d.id) }));
    for (const fn of boardListeners) fn(views);
}

type Decision = "own" | "restore" | "swap" | "new" | "copy";

/** Records that another client is about to spin a wheel, and starts its sound. */
function noteRemoteSpin(wheelId: string, schedule: SpinSchedule, startsInMs: number): void {
    const spinMs = schedule.durationMs + REMOTE_RESULT_GRACE_MS;
    remoteSpinUntil.set(wheelId, Date.now() + spinMs);
    // If the result never comes, edits waiting for the spin are written on this refresh.
    setTimeout(scheduleRefresh, spinMs + REFRESH_DELAY_MS);
    emitSpin({ type: "start", wheelId, schedule, elapsedMs: -startsInMs, local: false });
}

/**
 * Classifies every disc that appeared since the last refresh and logs the decision. Only a
 * disc whose wheelId is already on the board at a different spot, and never at this spot, is
 * a copy (Duplicate, Paste, an insert from the library); it becomes its own wheel. Nothing
 * here moves a disc. Returns the spins other clients are starting.
 */
async function classifyAppeared(discs: Disc[]): Promise<{ discId: string; schedule: SpinSchedule; t0: number }[]> {
    const remoteSpins: { discId: string; schedule: SpinSchedule; t0: number }[] = [];
    const updates: { drawdyElementId: string; properties: { meta: Record<string, unknown> } }[] = [];
    for (const d of discs) {
        const reported = pendingAppeared.delete(d.id);
        const unseen = !seen.has(d.id);
        if (!reported && !unseen && !ownAdds.has(d.id)) continue;

        const others = discs.filter((o) => o.id !== d.id && o.meta.wheelId === d.meta.wheelId);
        const stackedUnder = others.filter((o) => isStacked(o.rect, d.rect));
        const wasHere = (knownSpots.get(d.meta.wheelId) ?? []).some((p) => isStacked(p, d.rect));
        let decision: Decision;
        let reason: string;
        if (ownAdds.delete(d.id)) {
            decision = "own";
            reason = "added by this client (new wheel or spin swap)";
        } else if (!unseen) {
            decision = "restore";
            reason = "id seen before this session (undo or redo)";
        } else if (others.length === 0) {
            decision = "new";
            reason = "no other disc of this wheel on the board";
        } else if (stackedUnder.length > 0) {
            const lower = stackedUnder.some((o) => o.meta.version < d.meta.version);
            decision = lower ? "swap" : "restore";
            reason = lower ? "on top of a lower version of the same wheel (a spin)" : "at the spot of another disc of the same wheel";
        } else if (wasHere) {
            decision = "restore";
            reason = "at a spot this wheel occupied before";
        } else {
            decision = "copy";
            reason = "same wheelId exists at a different spot";
        }
        seen.add(d.id);
        log("disc appeared", { id: d.id, wheelId: d.meta.wheelId, version: d.meta.version, x: d.rect.x, y: d.rect.y, decision, reason });

        // Another client's spin: its spinning image carries the schedule, its result lands it.
        if ((decision === "swap" || decision === "new") && d.meta.spin) {
            // The push follows the image by PUSH_DELAY_MS, and this refresh by REFRESH_DELAY_MS less.
            const startsInMs = PUSH_DELAY_MS - REFRESH_DELAY_MS;
            remoteSpins.push({ discId: d.id, schedule: d.meta.spin, t0: performance.now() + startsInMs });
            noteRemoteSpin(d.meta.wheelId, d.meta.spin, startsInMs);
        } else if (!d.meta.spin && decision !== "own" && decision !== "copy") {
            const chimed = isSpunElsewhere(d.meta.wheelId);
            remoteSpinUntil.delete(d.meta.wheelId);
            if (decision === "swap" && d.meta.winnerId !== null && !chimed) emitSpin({ type: "land", wheelId: d.meta.wheelId, local: false });
        }

        if (decision === "copy") {
            const wheelId = generateId();
            log("copy gets a new wheelId", { id: d.id, from: d.meta.wheelId, to: wheelId });
            d.meta = { ...d.meta, wheelId };
            updates.push({ drawdyElementId: d.id, properties: { meta: { [META_KEY]: d.meta } } });
        }
    }
    pendingAppeared.clear();
    if (updates.length > 0) {
        await call({ type: "command:scene:update-drawdy-elements", req: { updates } });
    }
    return remoteSpins;
}

// ---------------------------------------------------------------------------
// Adding

function overlaps(a: Rect, b: Rect, gap: number): boolean {
    return a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;
}

function discElement(id: string, rect: Rect, blob: Blob, meta: DiscMeta, frameId?: string) {
    return { type: "image" as const, drawdyElementId: id, ...rect, blob, meta: { [META_KEY]: meta }, ...(frameId ? { frameId } : {}) };
}

/**
 * Places a new wheel at the viewport center, shifted right past any wheel it would overlap,
 * and selects it. This is the only place a placement offset is applied.
 */
export async function addWheel(items: WheelItem[]): Promise<string> {
    const { rect: viewport } = unwrap(await call({ type: "command:camera:get-viewport-rect" }));
    const { discs } = await queryBoard();

    const wheelId = generateId();
    const meta: DiscMeta = {
        role: "disc",
        wheelId,
        seed: seedFrom(wheelId),
        version: 1,
        items,
        rotationDeg: 0,
        winnerId: null,
        picked: [],
        removePicked: true,
    };
    const image = await renderMeta(meta);
    const rect: Rect = {
        x: viewport.x + viewport.width / 2 - WHEEL_SIZE / 2,
        y: viewport.y + viewport.height / 2 - WHEEL_SIZE / 2,
        width: image.width,
        height: image.height,
    };
    for (let i = 0; i < 50 && discs.some((d) => overlaps(rect, d.rect, PLACEMENT_GAP / 2)); i++) {
        rect.x += WHEEL_SIZE + PLACEMENT_GAP;
    }

    const id = generateId();
    ownAdds.add(id);
    noteAppeared([id]);
    unwrap(await call({ type: "command:scene:add-drawdy-elements", req: { elements: [discElement(id, rect, image.blob, meta)] } }));
    log("added wheel", { wheelId: meta.wheelId, discId: id, rect });
    await call({ type: "command:scene:set-selection", req: { drawdyElementIds: [id] } });
    scheduleRefresh();
    return id;
}

/**
 * Adds a disc image rendered from `meta` at the rect of `like`, in the same frame and
 * with the same lock state. The hub moves over to it.
 */
async function addReplacement(like: Disc, meta: DiscMeta): Promise<Disc> {
    const scale = discScale(like.rect);
    const image = await renderMeta(meta);
    const rect: Rect = { x: like.rect.x, y: like.rect.y, width: image.width * scale, height: image.height * scale };
    const id = generateId();
    ownAdds.add(id);
    noteAppeared([id]);
    unwrap(await call({ type: "command:scene:add-drawdy-elements", req: { elements: [discElement(id, rect, image.blob, meta, like.frameId)] } }));
    if (like.locked) {
        await call({ type: "command:scene:update-drawdy-elements", req: { updates: [{ drawdyElementId: id, properties: { locked: true } }] } });
    }
    metaOfDisc.set(id, meta);
    await rekeyHub(like.id, id, rect, lookOf(meta));
    // A freshly added element is drawn on top of everything.
    return { id, meta, rect, locked: like.locked, frameId: like.frameId, turnedDeg: 0, layer: like.layer, z: Number.MAX_SAFE_INTEGER };
}

const sameItems = (a: WheelItem[], b: WheelItem[]) =>
    a.length === b.length && a.every((it, i) => it.id === b[i].id && it.name === b[i].name && it.image === b[i].image);

/** True when the disc on the board already shows exactly what the next spin turns. */
const showsNextSpin = (meta: DiscMeta) => meta.winnerId === null && visibleItems(meta).length === spinnableItems(meta).length;

/** True when a waiting disc shows what a wheel with `meta` spins next. */
const fitsNext = (waiting: Disc, meta: DiscMeta) =>
    waiting.meta.ready === "next" && waiting.meta.wheelId === meta.wheelId && sameItems(visibleItems(waiting.meta), spinnableItems(meta));

const sameAngle = (a: number, b: number) => Math.abs(normalizeDeg(a - b + 180) - 180) < 1;

/** An image for a disc that waits under `over`, slightly smaller than it. A result is squeezed so its label stays hidden too. */
async function waitingElement(over: Disc, meta: DiscMeta) {
    const image = await renderMeta(meta);
    const size = over.rect.width * READY_SCALE;
    const inset = (over.rect.width - size) / 2;
    const id = generateId();
    seen.add(id);
    metaOfDisc.set(id, meta);
    return { ...discElement(id, { x: over.rect.x + inset, y: over.rect.y + inset, width: size, height: size }, image.blob, meta, over.frameId), layer: over.layer - 1 };
}

/**
 * Puts the discs a wheel needs soon under `disc`, and removes waiting discs that no longer fit:
 * the one the next spin turns, for a wheel that shows or is about to show `meta`, and with
 * `landing` also the result `meta` itself. Every board loads the images while they wait, so
 * neither the click nor the landing has anything to draw, send or load. Drawdy adds an image
 * only once it is uploaded, so the result goes first and `onResult` tells when it is there.
 */
async function prepare(disc: Disc, meta: DiscMeta, landing = false, onResult?: () => void): Promise<void> {
    const needed = !showsNextSpin(meta) && spinnableItems(meta).length >= MIN_ITEMS;
    const { discs, ready } = await queryBoard();
    const waiting = ready.filter((d) => d.meta.wheelId === meta.wheelId);
    const keep = needed ? waiting.find((d) => fitsNext(d, meta) && sameAngle(d.meta.rotationDeg, meta.rotationDeg)) : undefined;
    const current = discs.find((d) => d.id === disc.id);
    if (current) {
        const metas: DiscMeta[] = [];
        if (landing) metas.push({ ...meta, ready: "result" });
        if (needed && !keep) metas.push({ ...meta, winnerId: null, labelDeg: undefined, spin: undefined, ready: "next" });
        for (const m of metas) {
            const element = await waitingElement(current, m);
            unwrap(await call({ type: "command:scene:add-drawdy-elements", req: { elements: [element] } }));
            log("disc prepared", { wheelId: meta.wheelId, ready: m.ready, discId: element.drawdyElementId });
            if (m.ready === "result") onResult?.();
        }
    }
    await removeElements(waiting.filter((d) => d !== keep));
}

/** The update that brings a waiting disc up over `over`, at the size of the wheel. */
function raise(waiting: Disc, over: Disc, layer: number, meta: DiscMeta): { disc: Disc; update: ElementUpdate } {
    const height = over.rect.width * (meta.winnerId === null ? 1 : RESULT_HEIGHT / WHEEL_SIZE);
    const rect: Rect = { x: over.rect.x, y: over.rect.y, width: over.rect.width, height };
    // Known before the update comes back, so the new size is not taken for a resize.
    metaOfDisc.set(waiting.id, meta);
    lastRect.set(waiting.id, rect);
    return {
        disc: { ...waiting, meta, rect, layer, locked: over.locked, frameId: over.frameId },
        update: {
            drawdyElementId: waiting.id,
            properties: { transform: { x: rect.x, y: rect.y }, width: rect.width, height: rect.height, layer, locked: over.locked, meta: { [META_KEY]: meta } },
        },
    };
}

const layerAbove = (disc: Disc, discs: Disc[]) => Math.max(...[disc, ...stackOf(disc, discs)].map((d) => d.layer)) + 1;

/** Removes the waiting discs of a wheel that is no longer on the board. */
async function dropWaiting(wheelId: string): Promise<void> {
    const { discs, ready } = await queryBoard();
    if (discs.some((d) => d.meta.wheelId === wheelId)) return;
    await removeElements(ready.filter((d) => d.meta.wheelId === wheelId));
}

// ---------------------------------------------------------------------------
// Spinning

export type SpinTrigger = { hubElementId: string; cursor: { x: number; y: number } };

/** Starts a spin from a click on a preview hub. Every accepted or ignored trigger is logged. */
export async function spinFromClick(trigger: SpinTrigger): Promise<void> {
    const discId = discForHubElement(trigger.hubElementId);
    if (!discId) return;
    const now = Date.now();
    const appeared = now - (appearedAt.get(discId) ?? 0);
    if (appeared < CLICK_GUARD_MS) {
        log("spin ignored: disc appeared recently", { msAgo: appeared, ...trigger });
        return;
    }
    const moved = now - (movedAt.get(discId) ?? 0);
    if (moved < CLICK_GUARD_MS) {
        log("spin ignored: disc was dragged recently", { msAgo: moved, ...trigger });
        return;
    }

    const { discs, ready } = await queryBoard();
    const disc = discs.find((d) => d.id === discId);
    if (!disc) {
        log("spin ignored: disc no longer on the board", { discId });
        return;
    }
    const wheelId = disc.meta.wheelId;
    if (isBusy(wheelId)) {
        log("spin ignored: wheel busy", { wheelId, spinning: spinning.has(wheelId), writing: writing.has(wheelId), elsewhere: isSpunElsewhere(wheelId) });
        return;
    }
    const c = discCenter(disc.rect);
    if (Math.hypot(trigger.cursor.x - c.x, trigger.cursor.y - c.y) > (HUB_RADIUS + 2) * discScale(disc.rect)) {
        log("spin ignored: click outside the hub circle", trigger);
        return;
    }
    const state = hubState(disc.meta);
    if (state === "reset") {
        log("hub trigger: reset picked", { wheelId, discId });
        await resetPicked(wheelId);
        return;
    }
    const spinnable = spinnableItems(disc.meta);
    if (state === "disabled" || spinnable.length < MIN_ITEMS) {
        log("spin ignored: too few items", { min: MIN_ITEMS, spinnable: spinnable.length });
        return;
    }
    if (disc.groupId) {
        log("spin ignored: grouped wheels cannot be pushed", { groupId: disc.groupId });
        notify("Ungroup the wheel to spin it.");
        return;
    }

    spinning.add(wheelId);
    let started = false;
    let landed = false;
    let preparing: Promise<void> = Promise.resolve();
    let resultPrepared: Promise<void> = Promise.resolve();
    try {
        log("spin trigger: scene:click on preview hub", { wheelId, discId, cursor: trigger.cursor });
        quietSelection();
        void call({ type: "command:scene:clear-selection" });

        const count = spinnable.length;
        // Nothing between the click and the push may draw, upload or wait: turn the disc that is
        // on the board, or raise the one that waits under a result.
        const inPlace = showsNextSpin(disc.meta);
        const waiting = inPlace ? undefined : ready.find((d) => fitsNext(d, disc.meta));
        const startDeg = shownDeg(waiting ?? disc);
        const target = pickSpin(count, startDeg, cryptoRandom);
        const push = pushFor(target.deltaDeg);
        const schedule: SpinSchedule = { durationMs: push.durationMs, startDeg, deltaDeg: target.deltaDeg, count, decay: push.decay };
        log("spin target", {
            winnerIndex: target.winnerIndex,
            winner: spinnable[target.winnerIndex].name,
            offset: Number(target.offset.toFixed(4)),
            turns: target.turns,
            startDeg: Number(startDeg.toFixed(2)),
            finalDeg: Number(target.finalDeg.toFixed(2)),
            deltaDeg: Number(target.deltaDeg.toFixed(2)),
        });

        // The schedule in the meta tells other clients that the wheel is spinning, for its sound and notch.
        let turning: Disc;
        if (inPlace || waiting) {
            const from = waiting ?? disc;
            const meta: DiscMeta = { ...disc.meta, rotationDeg: from.meta.rotationDeg, winnerId: null, labelDeg: from.meta.labelDeg, spin: schedule, version: disc.meta.version + 1 };
            const updates: ElementUpdate[] = [];
            if (waiting) {
                const raised = raise(waiting, disc, layerAbove(disc, discs), meta);
                turning = raised.disc;
                updates.push(raised.update, ...labelCrop(disc));
            } else {
                turning = { ...disc, meta };
                metaOfDisc.set(disc.id, meta);
                updates.push({ drawdyElementId: disc.id, properties: { meta: { [META_KEY]: meta } } });
            }
            await call({ type: "command:scene:update-drawdy-elements", req: { updates } });
            if (waiting) retire([disc]);
        } else {
            // A result without a waiting disc, e.g. a copy of a wheel or a board from an earlier version.
            // A result is up: its picked name leaves the wheel, or its dimming and label go. This image
            // has its labels turned for the final rotation.
            turning = await addReplacement(disc, {
                ...disc.meta,
                rotationDeg: startDeg,
                winnerId: null,
                labelDeg: target.finalDeg,
                spin: schedule,
                version: disc.meta.version + 1,
            });
            await cropLabel(disc);
            retire([disc]);
            await sleep(PUSH_DELAY_MS);
        }
        // One push; from here on Drawdy turns the disc on every board and saves where it stops.
        // Not applied when the disc is gone or grouped, the board is view-only, or physics is off.
        const pushed = await call({
            type: "command:scene:apply-force",
            req: { drawdyElementId: turning.id, force: { x: 0, y: 0 }, torque: push.torque, body: WHEEL_BODY },
        });
        const pushedAt = performance.now();
        const applied = pushed.res.value?.applied === true;
        retire(stackOf(disc, discs));
        if (waiting) await rekeyHub(disc.id, turning.id, turning.rect, lookOf(turning.meta));
        let stopped = turning;
        let finalDeg = target.finalDeg;
        if (applied) {
            started = true;
            emitSpin({ type: "start", wheelId, schedule, elapsedMs: 0, local: true });
            void animateSpin(turning.id, schedule, pushedAt);
            const expected = resultMeta(turning.meta, spinnable[target.winnerIndex].id, target.finalDeg);
            resultPrepared = new Promise((resolve) => {
                preparing = sleep(PREPARE_AFTER_MS)
                    .then(() => prepare(turning, expected, true, resolve))
                    .catch((err) => error("preparing the result failed", { err }))
                    .finally(resolve);
            });
            const rest = await waitForRest(turning, push.durationMs);
            if (!rest) {
                log("spin cancelled: disc left the board", { discId: turning.id });
                await preparing;
                await dropWaiting(wheelId);
                return;
            }
            stopped = rest.disc;
            if (rest.turned) finalDeg = shownDeg(stopped);
        } else {
            warn("Drawdy did not apply the spin; showing the result without turning the wheel", { discId: turning.id });
        }

        // The wedge under the notch wins, wherever the disc really stopped: someone may have turned it by hand.
        const winner = spinnable[wedgeAtNotch(count, finalDeg)];
        landed = true;
        await resultPrepared;
        const board = await queryBoard();
        const prepared = board.ready.find(
            (d) => d.meta.ready === "result" && d.meta.wheelId === wheelId && d.meta.winnerId === winner.id && d.meta.version > stopped.meta.version && sameAngle(d.meta.rotationDeg, finalDeg)
        );
        let result: Disc;
        if (prepared) {
            const raised = raise(prepared, stopped, layerAbove(stopped, board.discs), { ...prepared.meta, ready: undefined });
            result = raised.disc;
            await call({ type: "command:scene:update-drawdy-elements", req: { updates: [raised.update] } });
            await rekeyHub(stopped.id, result.id, result.rect, lookOf(result.meta));
        } else {
            // Turned by hand, or not turned at all: this result was not foreseen.
            result = await addReplacement(stopped, resultMeta(stopped.meta, winner.id, finalDeg));
        }
        // The turned disc, plus any disc of this wheel an undo restored at this spot during the spin.
        retire([stopped, ...stackOf(result, (await queryBoard()).discs)]);
        // Usually done during the spin; again here if the disc was turned by hand or the spin was not applied.
        await preparing;
        await prepare(result, result.meta);
    } finally {
        if (started && !landed) emitSpin({ type: "cancel", wheelId });
        spinning.delete(wheelId);
        scheduleRefresh();
    }
}

/** The meta of the result a spin of `meta` ends with. */
function resultMeta(meta: DiscMeta, winnerId: string, finalDeg: number): DiscMeta {
    return {
        ...meta,
        rotationDeg: finalDeg,
        labelDeg: undefined,
        spin: undefined,
        winnerId,
        picked: meta.removePicked ? [...meta.picked, winnerId] : meta.picked,
        version: meta.version + 1,
    };
}

/**
 * Waits until Drawdy has saved where a pushed disc stopped, which it does once, after the disc
 * comes to rest. A user may still be turning it by hand, so its rotation has to be the same on
 * two reads. `turned` is false when nothing was saved in time; null when the disc is gone.
 */
async function waitForRest(turning: Disc, durationMs: number): Promise<{ disc: Disc; turned: boolean } | null> {
    const deadline = performance.now() + durationMs + REST_TIMEOUT_MS;
    let previous = turning.turnedDeg;
    await sleep(durationMs);
    for (;;) {
        const disc = (await queryBoard()).discs.find((d) => d.id === turning.id);
        if (!disc) return null;
        const turned = disc.turnedDeg !== turning.turnedDeg;
        if ((turned && disc.turnedDeg === previous) || performance.now() > deadline) return { disc, turned };
        previous = disc.turnedDeg;
        await sleep(REST_POLL_MS);
    }
}

// ---------------------------------------------------------------------------
// Drag and resize: the hub hides and fades back in when the disc settles

const resizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Discs whose hub is hidden for the current drag. */
let draggedDiscs: string[] = [];

/**
 * Hides the hub of every disc that moves with this drag: the disc itself, a disc inside a
 * dragged frame, or a disc in the same group as a dragged element.
 */
export async function onDragStart(ids: readonly string[]): Promise<void> {
    draggedDiscs = [];
    if (ids.length === 0) return;
    const dragged = new Set(ids);
    const { discs } = await queryBoard();
    const { drawdyElements } = unwrap(
        await call({ type: "command:scene:get-drawdy-elements", req: { properties: ["groupId"], drawdyElementIds: [...ids] } })
    );
    const groups = new Set(drawdyElements.map((el) => el.groupId).filter((g): g is string => !!g));
    const moving = discs.filter(
        (d) => dragged.has(d.id) || (d.frameId !== undefined && dragged.has(d.frameId)) || (d.groupId !== undefined && groups.has(d.groupId))
    );
    const movable = moving.filter((d) => !spinning.has(d.meta.wheelId));

    // A stack would come apart when dragged: keep the top dragged disc of each stack, remove the rest.
    const keep = new Map<string, Disc>();
    for (const d of movable) {
        const key = `${d.meta.wheelId}@${Math.round(d.rect.x)},${Math.round(d.rect.y)}`;
        const current = keep.get(key);
        keep.set(key, current ? topOf([current, d]) : d);
    }
    for (const d of keep.values()) await clearStackAt(d.meta.wheelId, d.rect, d.id, discs, "drag");

    draggedDiscs = [...keep.values()].map((d) => d.id);
    for (const id of draggedDiscs) await suppressHub(id);
}

export function onDragging(): void {
    const now = Date.now();
    for (const id of draggedDiscs) movedAt.set(id, now);
}

/** Shows the hidden hubs again, faded in and centred on each disc's new position. */
export async function onDragEnd(): Promise<void> {
    const hidden = draggedDiscs;
    draggedDiscs = [];
    if (hidden.length === 0) return;
    // get-drawdy-elements skips ids that no longer exist (a disc removed during the drag).
    const { drawdyElements } = unwrap(
        await call({ type: "command:scene:get-drawdy-elements", req: { properties: ["x", "y", "width", "height"], drawdyElementIds: hidden } })
    );
    for (const id of hidden) {
        const found = drawdyElements.find((el) => el.id === id);
        const rect = found ? rectOf(found) : null;
        if (rect) lastRect.set(id, rect);
        await releaseHub(id, rect, lookOfDisc(id));
    }
    scheduleRefresh();
}

/**
 * A disc whose width changed outside a drag is being resized: hide the hub until updates stop.
 * The height alone changes when a replaced disc loses its label (cropLabel), which is no resize.
 */
export async function onDiscUpdated(el: SubscribedDrawdyElement): Promise<void> {
    if (!seen.has(el.id)) {
        scheduleRefresh();
        return;
    }
    const rect = rectOf(el);
    if (!rect) return;
    // Another client raised a waiting disc, or is about to spin this one as it is.
    const meta = readMeta(el.meta);
    const known = metaOfDisc.get(el.id);
    if (meta && meta !== "legacy-hub" && known && !meta.ready && !spinning.has(meta.wheelId)) {
        const t0 = performance.now();
        const spins = meta.spin && meta.version > known.version ? meta.spin : undefined;
        if (known.ready || spins) metaOfDisc.set(el.id, meta);
        if (spins) noteRemoteSpin(meta.wheelId, spins, 0);
        else if (known.ready) remoteSpinUntil.delete(meta.wheelId);
        if (known.ready) {
            // The hub moves to the raised disc, whose new size is no resize.
            lastRect.set(el.id, rect);
            const from = [...wheelOfDisc].find(([id, wheelId]) => id !== el.id && wheelId === meta.wheelId && hubLookOf(id))?.[0];
            if (from) await rekeyHub(from, el.id, rect, lookOf(meta));
        }
        if (spins) void animateSpin(el.id, spins, t0);
    }
    const previous = lastRect.get(el.id);
    lastRect.set(el.id, rect);
    const resized = previous !== undefined && Math.abs(previous.width - rect.width) > 0.5;
    if (!resized && !resizeTimers.has(el.id)) {
        const moved = previous !== undefined && (Math.abs(previous.x - rect.x) > 0.5 || Math.abs(previous.y - rect.y) > 0.5);
        if (moved && !draggedDiscs.includes(el.id)) {
            debug("disc moved outside a drag (e.g. undo of an earlier move)", { id: el.id, from: { x: previous.x, y: previous.y }, to: { x: rect.x, y: rect.y } });
        }
        scheduleRefresh();
        return;
    }
    if (!resizeTimers.has(el.id)) {
        await suppressHub(el.id);
        const wheelId = wheelOfDisc.get(el.id);
        if (wheelId && previous) await clearStackAt(wheelId, previous, el.id, (await queryBoard()).discs, "resize");
    }
    clearTimeout(resizeTimers.get(el.id));
    resizeTimers.set(
        el.id,
        setTimeout(() => {
            resizeTimers.delete(el.id);
            void releaseHub(el.id, lastRect.get(el.id) ?? null, lookOfDisc(el.id)).then(scheduleRefresh);
        }, RESIZE_SETTLE_MS)
    );
}

/**
 * A disc was removed. If it was selected, the user deleted it, so the rest of its stack goes
 * too. A removal by undo or redo does not involve the selection and is left alone.
 */
export async function onDiscRemoved(id: string): Promise<void> {
    const rect = lastRect.get(id);
    const wheelId = wheelOfDisc.get(id);
    const own = ownRemovals.delete(id);
    lastRect.delete(id);
    await removeHub(id);
    if (!own && rect && wheelId && wasSelected(id)) {
        const { discs } = await queryBoard();
        // Under a newer disc it was replaced by another client (a spin or a list edit), not deleted.
        const version = metaOfDisc.get(id)?.version ?? 0;
        const replaced = discs.some((d) => d.meta.wheelId === wheelId && isStacked(d.rect, rect) && d.meta.version > version);
        if (!replaced) {
            await clearStackAt(wheelId, rect, null, discs, "delete");
            if (!spinning.has(wheelId)) await dropWaiting(wheelId);
        }
    }
    scheduleRefresh();
}

export function onSelection(ids: readonly string[]): void {
    const now = Date.now();
    for (const id of selection) if (!ids.includes(id)) recentlySelected.set(id, now);
    selection = new Set(ids);
    for (const fn of selectionListeners) fn();
}

function lookOf(meta: DiscMeta): HubLook {
    return { state: hubState(meta), seed: meta.seed };
}

function lookOfDisc(discId: string): HubLook {
    const meta = metaOfDisc.get(discId);
    if (meta) return lookOf(meta);
    return hubLookOf(discId) ?? { state: "spin", seed: 0 };
}

/** The wheelIds of the selected discs, read from the board. */
export async function selectedWheelIds(): Promise<string[]> {
    if (selection.size === 0) return [];
    const { discs } = await queryBoard();
    return [...new Set(discs.filter((d) => selection.has(d.id)).map((d) => d.meta.wheelId))];
}

/**
 * The wheel to bind the panel to when none is bound: the one whose centre is closest to the
 * viewport centre, preferring wheels whose centre is inside the viewport. Stacked discs count
 * as one wheel (by wheelId, using the top disc). Null when no wheel is on the board.
 */
export async function closestWheelId(): Promise<string | null> {
    const { discs } = await queryBoard();
    if (discs.length === 0) return null;
    const { rect: view } = unwrap(await call({ type: "command:camera:get-viewport-rect" }));
    const cx = view.x + view.width / 2;
    const cy = view.y + view.height / 2;
    const byWheel = new Map<string, Disc[]>();
    for (const d of discs) byWheel.set(d.meta.wheelId, [...(byWheel.get(d.meta.wheelId) ?? []), d]);
    let best: { wheelId: string; inside: boolean; distance: number } | null = null;
    for (const [wheelId, group] of byWheel) {
        const c = discCenter(topOf(group).rect);
        const inside = c.x >= view.x && c.x <= view.x + view.width && c.y >= view.y && c.y <= view.y + view.height;
        const distance = Math.hypot(c.x - cx, c.y - cy);
        if (!best || (inside && !best.inside) || (inside === best.inside && distance < best.distance)) {
            best = { wheelId, inside, distance };
        }
    }
    return best?.wheelId ?? null;
}

/** The meta of a wheel's top disc, or null when the wheel is not on the board. */
export async function readWheel(wheelId: string): Promise<DiscMeta | null> {
    const { discs } = await queryBoard();
    const group = discs.filter((d) => d.meta.wheelId === wheelId);
    return group.length > 0 ? topOf(group).meta : null;
}

// ---------------------------------------------------------------------------
// Writing list changes

export type WriteResult = "done" | "busy" | "missing";

const sameView = (a: DiscMeta, b: DiscMeta) =>
    JSON.stringify(visibleItems(a)) === JSON.stringify(visibleItems(b)) &&
    a.rotationDeg === b.rotationDeg &&
    a.labelDeg === b.labelDeg &&
    visibleWinnerIndex(a) === visibleWinnerIndex(b);

/**
 * Applies `change` to a wheel's meta. When the drawing changes the disc is swapped (same
 * wheelId, version + 1, same position and size; one add and one remove in history) and
 * reselected if it was selected; otherwise only the meta is updated (one step).
 */
export async function writeWheel(wheelId: string, change: (meta: DiscMeta) => DiscMeta, reason: string): Promise<WriteResult> {
    if (isBusy(wheelId)) return "busy";
    writing.add(wheelId);
    try {
        const { discs } = await queryBoard();
        const group = discs.filter((d) => d.meta.wheelId === wheelId);
        if (group.length === 0) return "missing";
        const disc = topOf(group);
        const next: DiscMeta = { ...change(disc.meta), version: disc.meta.version + 1 };

        if (sameView(disc.meta, next)) {
            log("wheel meta updated", { reason, wheelId, discId: disc.id, version: next.version });
            await call({
                type: "command:scene:update-drawdy-elements",
                req: { updates: [{ drawdyElementId: disc.id, properties: { meta: { [META_KEY]: next } } }] },
            });
            metaOfDisc.set(disc.id, next);
            await rekeyHub(disc.id, disc.id, disc.rect, lookOf(next));
            await prepare(disc, next);
            return "done";
        }

        const wasSelected = selection.has(disc.id);
        quietSelection();
        // A disc left turned (by hand, or by a spin whose client went away) is redrawn as it stands.
        const standing = disc.meta.winnerId === null && disc.turnedDeg !== 0 ? { rotationDeg: shownDeg(disc), labelDeg: undefined } : {};
        const replacement = await addReplacement(disc, { ...next, ...standing, spin: undefined });
        await cropLabel(disc);
        retire([disc, ...stackOf(disc, discs)]);
        if (wasSelected) {
            quietSelection();
            await call({ type: "command:scene:set-selection", req: { drawdyElementIds: [replacement.id] } });
        }
        await prepare(replacement, replacement.meta);
        log("wheel swapped", { reason, wheelId, from: disc.id, to: replacement.id, version: next.version });
        return "done";
    } finally {
        writing.delete(wheelId);
        scheduleRefresh();
    }
}

/** Clears the picked list and any shown result in one write. */
export function resetPicked(wheelId: string): Promise<WriteResult> {
    return writeWheel(wheelId, (m) => ({ ...m, picked: [], winnerId: null, labelDeg: undefined }), "reset picked");
}

function wasSelected(id: string): boolean {
    if (selection.has(id)) return true;
    const at = recentlySelected.get(id);
    return at !== undefined && Date.now() - at < SELECTION_GRACE_MS;
}

/** True for a disc, a legacy hub, or an id this session knows as a disc. */
export function isWheelElement(el: SubscribedDrawdyElement): boolean {
    return readMeta(el.meta) !== null || seen.has(el.id);
}
