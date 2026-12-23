/** Reading and changing disc elements, and the stacks that swaps and undo leave. */
import type { DriverCommandRequest, SubscribedDrawdyElement } from "@drawdy/driver-protocol";
import { call, sleep, unwrap } from "../host";
import { removeHub } from "../hubs";
import { DEBUG, debug, error, log } from "../log";
import { META_KEY, readMeta, type DiscMeta, type Rect } from "../model";
import { appearedAt, ownRemovals, spinning, type Disc } from "./state";

const STACK_EPSILON = 1;

/**
 * How long a replaced disc stays under its replacement. The other boards download the new image,
 * draw nothing until they have it, and cannot report when they do; the old disc covers that time.
 */
const RETIRE_AFTER_MS = 3000;

/** Replaced discs still under their replacement, by id; see retire. */
const retiring = new Map<string, Disc>();
export const isRetiring = (discId: string) => retiring.has(discId);

export function rectOf(el: SubscribedDrawdyElement): Rect | null {
    if (el.x === undefined || el.y === undefined || el.width === undefined || el.height === undefined) return null;
    return { x: el.x, y: el.y, width: el.width, height: el.height };
}

/** The wheel discs on the board. `ready` holds the ones waiting to be raised, which are in no other list. */
export async function queryBoard(): Promise<{ discs: Disc[]; ready: Disc[]; legacyHubs: { id: string; locked: boolean }[] }> {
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

/** Removes elements, unlocking first where needed. */
export async function removeElements(elements: { id: string; locked: boolean }[]): Promise<void> {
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

export const isStacked = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) < STACK_EPSILON && Math.abs(a.y - b.y) < STACK_EPSILON;

/**
 * The disc of a stack that owns the hub: the one drawn on top (latest in scene order),
 * then the most recently added or restored, then the highest version.
 */
export function topOf(stack: Disc[]): Disc {
    return stack.reduce((a, b) => {
        if (a.z !== b.z) return b.z > a.z ? b : a;
        const ta = appearedAt.get(a.id) ?? 0;
        const tb = appearedAt.get(b.id) ?? 0;
        if (ta !== tb) return tb > ta ? b : a;
        return b.meta.version > a.meta.version ? b : a;
    });
}

/** Undo can leave several discs of one wheel stacked at one spot; only the top one shows a hub. */
export function stackOwners(discs: Disc[]): Disc[] {
    return discs.filter((d) => {
        const stack = stackOf(d, discs);
        const owner = topOf([d, ...stack]);
        if (DEBUG && owner.id === d.id && stack.length > 0) {
            debug("stack", { owner: d.id, members: [d, ...stack].map((m) => ({ id: m.id, version: m.meta.version, z: m.z })) });
        }
        return owner.id === d.id;
    });
}

export function stackOf(disc: Disc, discs: Disc[]): Disc[] {
    return discs.filter((d) => d.id !== disc.id && d.meta.wheelId === disc.meta.wheelId && isStacked(d.rect, disc.rect));
}

/**
 * Removes every disc of `wheelId` stacked at `spot` except `keepId`. Only called for user
 * actions (drag, resize, delete), never in response to undo, so it cannot loop with history.
 */
export async function clearStackAt(wheelId: string, spot: { x: number; y: number }, keepId: string | null, discs: Disc[], action: string): Promise<void> {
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
export function retire(discs: Disc[]): void {
    const fresh = discs.filter((d) => !retiring.has(d.id));
    if (fresh.length === 0) return;
    fresh.forEach((d) => retiring.set(d.id, d));
    void sleep(RETIRE_AFTER_MS)
        .then(() => removeElements(fresh.filter((d) => retiring.has(d.id))))
        .catch((err) => error("removing replaced discs failed", { err }))
        .finally(() => fresh.forEach((d) => retiring.delete(d.id)));
}

/**
 * Removes the replaced discs of a wheel right away, because a drag is pulling the wheel off them.
 * They are known by id: by the time a drag is reported, the wheel has already moved.
 */
export async function dropRetiring(wheelId: string): Promise<void> {
    const old = [...retiring.values()].filter((d) => d.meta.wheelId === wheelId);
    if (old.length === 0) return;
    old.forEach((d) => retiring.delete(d.id));
    log("removing replaced discs before a drag", { wheelId, ids: old.map((d) => d.id) });
    await removeElements(old);
}

export type ElementUpdate = Extract<DriverCommandRequest, { type: "command:scene:update-drawdy-elements" }>["req"]["updates"][number];

/** Applies element updates in one command, which is one step in history. */
export async function updateElements(updates: ElementUpdate[]): Promise<void> {
    if (updates.length > 0) await call({ type: "command:scene:update-drawdy-elements", req: { updates } });
}

/** The update that crops the "Picked" label off a result disc, leaving the wheel where it is; none without a label. */
export function labelCrop(disc: Disc): ElementUpdate[] {
    if (disc.rect.height <= disc.rect.width + 1) return [];
    return [{ drawdyElementId: disc.id, properties: { crop: { topLeft: [0, 0], bottomRight: [1, disc.rect.width / disc.rect.height] } } }];
}

export function discElement(id: string, rect: Rect, blob: Blob, meta: DiscMeta, frameId?: string) {
    return { type: "image" as const, drawdyElementId: id, ...rect, blob, meta: { [META_KEY]: meta }, ...(frameId ? { frameId } : {}) };
}
