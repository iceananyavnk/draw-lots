/** Adding wheels and writing list changes. */
import { seedFrom } from "../hand";
import { call, generateId, unwrap } from "../host";
import { rekeyHub } from "../hubs";
import { log } from "../log";
import { META_KEY, WHEEL_SIZE, discScale, visibleItems, visibleWinnerIndex, type DiscMeta, type Rect, type WheelItem } from "../model";
import { renderMeta } from "../render";
import { discElement, labelCrop, queryBoard, retire, stackOf, topOf, updateElements } from "./board";
import { scheduleRefresh } from "./refresh";
import { isSelected, quietSelection } from "./selection";
import { isBusy, lookOf, metaOfDisc, noteAppeared, ownAdds, shownDeg, writing, type Disc } from "./state";
import { findWaiting, layerAbove, prepare, raise } from "./waiting";

const PLACEMENT_GAP = 40;

function overlaps(a: Rect, b: Rect, gap: number): boolean {
    return a.x < b.x + b.width + gap && b.x < a.x + a.width + gap && a.y < b.y + b.height + gap && b.y < a.y + a.height + gap;
}

/**
 * Places a new wheel at the viewport center, shifted right past any wheel it would overlap,
 * and selects it. This is the only place a placement offset is applied. Returns the wheelId.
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
    return wheelId;
}

/**
 * Adds a disc image rendered from `meta` at the rect of `like`, in the same frame and
 * with the same lock state. The hub moves over to it.
 */
export async function addReplacement(like: Disc, meta: DiscMeta): Promise<Disc> {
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

type WriteResult = "done" | "busy" | "missing";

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
        const { discs, ready } = await queryBoard();
        const group = discs.filter((d) => d.meta.wheelId === wheelId);
        if (group.length === 0) return "missing";
        const disc = topOf(group);
        const next: DiscMeta = { ...change(disc.meta), version: disc.meta.version + 1 };

        if (sameView(disc.meta, next)) {
            log("wheel meta updated", { reason, wheelId, discId: disc.id, version: next.version });
            await updateElements([{ drawdyElementId: disc.id, properties: { meta: { [META_KEY]: next } } }]);
            metaOfDisc.set(disc.id, next);
            await rekeyHub(disc.id, disc.id, disc.rect, lookOf(next));
            await prepare(disc, next);
            return "done";
        }

        const reselect = isSelected(disc.id);
        quietSelection();
        // A disc left turned (by hand, or by a spin whose client went away) is redrawn as it stands.
        const standing = disc.meta.winnerId === null && disc.turnedDeg !== 0;
        const waiting = next.winnerId === null && !standing ? findWaiting(ready, next) : undefined;
        let replacement: Disc;
        if (waiting) {
            // Every board has this image already, e.g. the full wheel after a reset.
            const raised = raise(waiting, disc, layerAbove(disc, discs), { ...next, rotationDeg: waiting.meta.rotationDeg, labelDeg: waiting.meta.labelDeg, spin: undefined });
            replacement = raised.disc;
            await updateElements([raised.update, ...labelCrop(disc)]);
            await rekeyHub(disc.id, replacement.id, replacement.rect, lookOf(replacement.meta));
        } else {
            replacement = await addReplacement(disc, { ...next, ...(standing ? { rotationDeg: shownDeg(disc), labelDeg: undefined } : {}), spin: undefined });
            await updateElements(labelCrop(disc));
        }
        retire([disc, ...stackOf(disc, discs)]);
        if (reselect) {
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
