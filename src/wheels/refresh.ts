/** Board refresh: legacy cleanup, telling copies from swaps and undo, hubs, and spins by other clients. */
import { call, generateId } from "../host";
import { animateSpin, isSuppressed, syncHubs } from "../hubs";
import { error, log } from "../log";
import { META_KEY, type Rect } from "../model";
import type { SpinSchedule } from "../spin-schedule";
import { isRetiring, isStacked, queryBoard, removeElements, stackOwners } from "./board";
import { emitBoard, emitSpin } from "./events";
import { isSelected } from "./selection";
import { isSpunElsewhere, isWorking, lastRect, lookOf, metaOfDisc, noteAppeared, ownAdds, pendingAppeared, remoteSpinUntil, seen, wheelOfDisc, type Disc } from "./state";
import { hideWaiting } from "./waiting";

/** Another client's spin counts as over this long after it should have stopped, if its result never comes. */
const REMOTE_RESULT_GRACE_MS = 3000;
/** Head start of a new image over the push that turns it: a board without the element yet ignores the push. */
export const PUSH_DELAY_MS = 150;
const REFRESH_DELAY_MS = 50;
/** Every top-left a wheel's discs have occupied this session, by wheelId. */
const knownSpots = new Map<string, { x: number; y: number }[]>();

function rememberSpot(wheelId: string, rect: Rect): void {
    const spots = knownSpots.get(wheelId) ?? [];
    if (!spots.some((p) => isStacked(p, rect))) spots.push({ x: rect.x, y: rect.y });
    knownSpots.set(wheelId, spots);
}

/** Records discs reported by elements-added or elements-replaced; the next refresh classifies them. */
export function discsAppeared(ids: string[]): void {
    noteAppeared(ids);
    ids.forEach((id) => pendingAppeared.add(id));
    scheduleRefresh();
}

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
        await hideWaiting(ready);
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
    const owners = stackOwners(discs).filter((d) => !isRetiring(d.id));
    const shown = owners.filter((d) => !isWorking(d.meta.wheelId) && !isSuppressed(d.id));
    const keepBusy = (discId: string) => discs.some((d) => d.id === discId && isWorking(d.meta.wheelId));
    await syncHubs(
        shown.map((d) => ({ id: d.id, rect: d.rect, look: lookOf(d.meta) })),
        keepBusy
    );
    for (const s of remoteSpins) void animateSpin(s.discId, s.schedule, s.t0);

    emitBoard(owners.map((d) => ({ discId: d.id, meta: d.meta, selected: isSelected(d.id) })));
}

type Decision = "own" | "restore" | "swap" | "new" | "copy";

/** Records that another client is about to spin a wheel, and starts its sound. */
export function noteRemoteSpin(wheelId: string, schedule: SpinSchedule, startsInMs: number): void {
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
