/** Reactions to drags, resizes, updates and removals of discs. */
import type { SubscribedDrawdyElement } from "@drawdy/driver-protocol";
import { call, unwrap } from "../host";
import { animateSpin, hubLookOf, rekeyHub, releaseHub, removeHub, suppressHub } from "../hubs";
import { debug } from "../log";
import { readMeta } from "../model";
import { clearStackAt, dropRetiring, isStacked, queryBoard, rectOf, topOf } from "./board";
import { noteRemoteSpin, scheduleRefresh } from "./refresh";
import { wasSelected } from "./selection";
import { isWorking, lastRect, lookOf, lookOfDisc, metaOfDisc, movedAt, ownRemovals, remoteSpinUntil, seen, spinning, wheelOfDisc, type Disc } from "./state";
import { dropWaiting } from "./waiting";

const RESIZE_SETTLE_MS = 150;
const resizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Discs whose hub is hidden for the current drag. */
let draggedDiscs: string[] = [];

/** Counts drag starts and ends, so work for a drag that is over already stops. */
let dragSeq = 0;

/** The wheels of the discs being dragged. */
const draggedWheels = () => new Set(draggedDiscs.map((id) => wheelOfDisc.get(id)).filter((w): w is string => !!w));

/**
 * Hides the hub of every disc that moves with this drag: the disc itself, a disc inside a
 * dragged frame, or a disc in the same group as a dragged element. The hub drawn into the disc
 * moves with it exactly; the preview hub would trail behind.
 */
export async function onDragStart(ids: readonly string[]): Promise<void> {
    const seq = ++dragSeq;
    // The discs are moving already, so what is on the board now no longer tells what was stacked.
    const before = new Map(lastRect);
    draggedDiscs = ids.filter((id) => wheelOfDisc.has(id));
    if (ids.length === 0) return;
    await Promise.all([...draggedDiscs.map(suppressHub), ...[...draggedWheels()].map(dropRetiring)]);

    const dragged = new Set(ids);
    const discs = (await queryBoard()).discs.map((d) => ({ ...d, rect: before.get(d.id) ?? d.rect }));
    const { drawdyElements } = unwrap(
        await call({ type: "command:scene:get-drawdy-elements", req: { properties: ["groupId"], drawdyElementIds: [...ids] } })
    );
    const groups = new Set(drawdyElements.map((el) => el.groupId).filter((g): g is string => !!g));
    const moving = discs.filter(
        (d) => dragged.has(d.id) || (d.frameId !== undefined && dragged.has(d.frameId)) || (d.groupId !== undefined && groups.has(d.groupId))
    );

    // A stack would come apart when dragged: keep the top dragged disc of each stack, remove the rest.
    const keep = new Map<string, Disc>();
    for (const d of moving) {
        const key = `${d.meta.wheelId}@${Math.round(d.rect.x)},${Math.round(d.rect.y)}`;
        const current = keep.get(key);
        keep.set(key, current ? topOf([current, d]) : d);
    }
    for (const d of keep.values()) await clearStackAt(d.meta.wheelId, d.rect, d.id, discs, "drag");

    if (seq !== dragSeq) return;
    const more = [...keep.values()].map((d) => d.id).filter((id) => !draggedDiscs.includes(id));
    draggedDiscs.push(...more);
    await Promise.all([...more.map(suppressHub), ...[...draggedWheels()].map(dropRetiring)]);
}

export function onDragging(): void {
    const now = Date.now();
    for (const id of draggedDiscs) movedAt.set(id, now);
    // A result can come up right as the drag starts and leave a replaced disc behind.
    for (const wheelId of draggedWheels()) void dropRetiring(wheelId);
}

/** Shows the hidden hubs again, faded in and centred on each disc's new position. */
export async function onDragEnd(): Promise<void> {
    dragSeq++;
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
    if (meta && meta !== "legacy-hub" && meta.ready) {
        // A waiting disc has no hub, so nothing follows its size.
        lastRect.set(el.id, rect);
        return;
    }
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
        // A refresh leaves the hub of a wheel this client spins alone; follow someone else's drag here.
        const look = hubLookOf(el.id);
        if (moved && look && isWorking(wheelOfDisc.get(el.id) ?? "")) await rekeyHub(el.id, el.id, rect, look);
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
