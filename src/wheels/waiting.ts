/** Discs that wait on the board, too small to see, so every board has their image before they are shown. */
import { call, generateId, unwrap } from "../host";
import { log } from "../log";
import { META_KEY, RESULT_HEIGHT, WHEEL_SIZE, hubState, normalizeDeg, spinnableItems, visibleItems, type DiscMeta, type Rect, type WheelItem } from "../model";
import { renderMeta } from "../render";
import { discElement, queryBoard, removeElements, stackOf, updateElements, type ElementUpdate } from "./board";
import { lastRect, metaOfDisc, seen, type Disc } from "./state";

/**
 * Width and height of a waiting disc in board units: far below a pixel at any zoom, so it stays
 * unseen when the wheel is moved away. Drawdy still loads its image, in full resolution.
 */
const WAITING_SIZE = 0.01;

/** The spot of a waiting disc: under the hub of the wheel at `over`. */
const waitingRect = (over: Rect): Rect => ({
    x: over.x + (over.width - WAITING_SIZE) / 2,
    y: over.y + (over.width - WAITING_SIZE) / 2,
    width: WAITING_SIZE,
    height: WAITING_SIZE,
});

const sameItems = (a: WheelItem[], b: WheelItem[]) =>
    a.length === b.length && a.every((it, i) => it.id === b[i].id && it.name === b[i].name && it.image === b[i].image);

/** True when the disc on the board already shows exactly what the next spin turns. */
const showsNextSpin = (meta: DiscMeta) => meta.winnerId === null && visibleItems(meta).length === spinnableItems(meta).length;

/**
 * What the next click on the hub of a wheel with `meta` brings up, when that needs another image:
 * the wheel without its result, or the full wheel once too few names are left to spin. Null when
 * the disc on the board already shows it, or the hub does nothing.
 */
export function upcomingMeta(meta: DiscMeta): DiscMeta | null {
    const state = hubState(meta);
    if (state === "disabled" || (state === "spin" && showsNextSpin(meta))) return null;
    return { ...meta, picked: state === "reset" ? [] : meta.picked, winnerId: null, labelDeg: undefined, spin: undefined };
}

/** The waiting disc that shows the same wheel as `meta`, which has no result. */
export const findWaiting = (ready: Disc[], meta: DiscMeta): Disc | undefined =>
    ready.find((d) => d.meta.ready === "next" && d.meta.wheelId === meta.wheelId && sameItems(visibleItems(d.meta), visibleItems(meta)));

export const sameAngle = (a: number, b: number) => Math.abs(normalizeDeg(a - b + 180) - 180) < 1;

/** An image for a disc that waits under `over`. */
async function waitingElement(over: Disc, meta: DiscMeta) {
    const image = await renderMeta(meta);
    const id = generateId();
    seen.add(id);
    metaOfDisc.set(id, meta);
    return { ...discElement(id, waitingRect(over.rect), image.blob, meta, over.frameId), layer: over.layer - 1 };
}

/**
 * Puts the discs a wheel needs soon under `disc`, and removes waiting discs that no longer fit:
 * the one the next click brings up, for a wheel that shows or is about to show `meta`, and with
 * `landing` also the result `meta` itself. Every board loads the images while they wait, so
 * neither the click nor the landing has anything to draw, send or load. Drawdy adds an image
 * only once it is uploaded, so the result goes first and `onResult` tells when it is there.
 */
export async function prepare(disc: Disc, meta: DiscMeta, landing = false, onResult?: () => void): Promise<void> {
    const upcoming = upcomingMeta(meta);
    const { discs, ready } = await queryBoard();
    const waiting = ready.filter((d) => d.meta.wheelId === meta.wheelId);
    const fitting = upcoming ? findWaiting(waiting, upcoming) : undefined;
    const keep = fitting && sameAngle(fitting.meta.rotationDeg, meta.rotationDeg) ? fitting : undefined;
    const current = discs.find((d) => d.id === disc.id);
    if (current) {
        const metas: DiscMeta[] = [];
        if (landing) metas.push({ ...meta, ready: "result" });
        if (upcoming && !keep) metas.push({ ...upcoming, ready: "next" });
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
export function raise(waiting: Disc, over: Disc, layer: number, meta: DiscMeta): { disc: Disc; update: ElementUpdate } {
    const height = over.rect.width * (meta.winnerId === null ? 1 : RESULT_HEIGHT / WHEEL_SIZE);
    const rect: Rect = { x: over.rect.x, y: over.rect.y, width: over.rect.width, height };
    // Known before the update comes back, so the new size is not taken for a resize.
    metaOfDisc.set(waiting.id, meta);
    lastRect.set(waiting.id, rect);
    return {
        disc: { ...waiting, meta, rect, layer, locked: over.locked, frameId: over.frameId },
        update: {
            drawdyElementId: waiting.id,
            properties: { transform: { x: rect.x, y: rect.y }, width: rect.width, height: rect.height, layer, locked: over.locked, frameId: over.frameId ?? null, meta: { [META_KEY]: meta } },
        },
    };
}

export const layerAbove = (disc: Disc, discs: Disc[]) => Math.max(...[disc, ...stackOf(disc, discs)].map((d) => d.layer)) + 1;

/** Shrinks waiting discs left by an earlier build, which were nearly as large as the wheel. */
export async function hideWaiting(ready: Disc[]): Promise<void> {
    const visible = ready.filter((d) => d.rect.width > 1);
    if (visible.length === 0) return;
    log("hiding waiting discs", { ids: visible.map((d) => d.id) });
    await updateElements(
        visible.map((d) => {
            const { x, y, width, height } = waitingRect(d.rect);
            return { drawdyElementId: d.id, properties: { transform: { x, y }, width, height } };
        })
    );
}

/** Removes the waiting discs of a wheel that is no longer on the board. */
export async function dropWaiting(wheelId: string): Promise<void> {
    const { discs, ready } = await queryBoard();
    if (discs.some((d) => d.meta.wheelId === wheelId)) return;
    await removeElements(ready.filter((d) => d.meta.wheelId === wheelId));
}
