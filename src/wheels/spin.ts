/** A spin, from the click on the hub to its result. */
import { call, sleep } from "../host";
import { animateSpin, discForHubElement, rekeyHub } from "../hubs";
import { error, log, warn } from "../log";
import { HUB_RADIUS, META_KEY, MIN_ITEMS, discCenter, discScale, hubState, spinnableItems, type DiscMeta, type WheelItem } from "../model";
import { cryptoRandom } from "../random";
import { WHEEL_BODY, pickSpin, pushFor, wedgeAtNotch } from "../spin-math";
import type { SpinSchedule } from "../spin-schedule";
import { labelCrop, queryBoard, retire, stackOf, updateElements } from "./board";
import { addReplacement, resetPicked } from "./edit";
import { emitSpin, notify } from "./events";
import { PUSH_DELAY_MS, scheduleRefresh } from "./refresh";
import { quietSelection } from "./selection";
import { appearedAt, isBusy, isSpunElsewhere, lookOf, metaOfDisc, movedAt, shownDeg, spinning, writing, type Disc } from "./state";
import { dropWaiting, findWaiting, layerAbove, prepare, raise, sameAngle, upcomingMeta } from "./waiting";

/** How often a spun disc is read until Drawdy has saved where it stopped. */
const REST_POLL_MS = 100;
/** Extra time for that save: a hidden tab runs the physics only about once per second. */
const REST_TIMEOUT_MS = 10_000;
/** When, into a spin, its result and the disc of the next one are drawn and added: the wheel is slow by then. */
const PREPARE_AFTER_MS = 2000;
/** Clicks on discs that appeared or were dragged this recently never start a spin. */
const CLICK_GUARD_MS = 500;
type SpinTrigger = { hubElementId: string; cursor: { x: number; y: number } };

type Board = { discs: Disc[]; ready: Disc[] };

/** Starts a spin, or a reset, from a click on a preview hub. Every accepted or ignored trigger is logged. */
export async function spinFromClick(trigger: SpinTrigger): Promise<void> {
    const discId = discForHubElement(trigger.hubElementId);
    if (!discId || clickedTooSoon(discId, trigger)) return;
    const board = await queryBoard();
    const disc = clickedDisc(discId, board.discs, trigger);
    if (!disc) return;
    const { wheelId } = disc.meta;

    const state = hubState(disc.meta);
    if (state === "reset") {
        log("hub trigger: reset picked", { wheelId, discId });
        await resetPicked(wheelId);
        return;
    }
    if (state === "disabled") {
        log("spin ignored: too few items", { min: MIN_ITEMS, spinnable: spinnableItems(disc.meta).length });
        return;
    }
    if (disc.groupId) {
        log("spin ignored: grouped wheels cannot be pushed", { groupId: disc.groupId });
        notify("Ungroup the wheel to spin it.");
        return;
    }

    log("spin trigger: scene:click on preview hub", { wheelId, discId, cursor: trigger.cursor });
    spinning.add(wheelId);
    try {
        await spin(disc, board);
    } finally {
        spinning.delete(wheelId);
        scheduleRefresh();
    }
}

/** True for a click on a disc that appeared or was dragged a moment ago, which is not meant for the hub. */
function clickedTooSoon(discId: string, trigger: SpinTrigger): boolean {
    const now = Date.now();
    const appeared = now - (appearedAt.get(discId) ?? 0);
    if (appeared < CLICK_GUARD_MS) {
        log("spin ignored: disc appeared recently", { msAgo: appeared, ...trigger });
        return true;
    }
    const moved = now - (movedAt.get(discId) ?? 0);
    if (moved < CLICK_GUARD_MS) {
        log("spin ignored: disc was dragged recently", { msAgo: moved, ...trigger });
        return true;
    }
    return false;
}

/** The clicked disc, or null when it is gone, its wheel is busy, or the click missed the hub circle. */
function clickedDisc(discId: string, discs: Disc[], trigger: SpinTrigger): Disc | null {
    const disc = discs.find((d) => d.id === discId);
    if (!disc) {
        log("spin ignored: disc no longer on the board", { discId });
        return null;
    }
    const { wheelId } = disc.meta;
    if (isBusy(wheelId)) {
        log("spin ignored: wheel busy", { wheelId, spinning: spinning.has(wheelId), writing: writing.has(wheelId), elsewhere: isSpunElsewhere(wheelId) });
        return null;
    }
    const c = discCenter(disc.rect);
    if (Math.hypot(trigger.cursor.x - c.x, trigger.cursor.y - c.y) > (HUB_RADIUS + 2) * discScale(disc.rect)) {
        log("spin ignored: click outside the hub circle", trigger);
        return null;
    }
    return disc;
}

/** Spins a wheel and shows its result. */
async function spin(disc: Disc, board: Board): Promise<void> {
    const { wheelId } = disc.meta;
    quietSelection();
    void call({ type: "command:scene:clear-selection" });

    const spinnable = spinnableItems(disc.meta);
    const count = spinnable.length;
    // Nothing between the click and the push may draw, upload or wait: turn the disc that is
    // on the board, or raise the one that waits under a result.
    const upcoming = upcomingMeta(disc.meta);
    const waiting = upcoming ? findWaiting(board.ready, upcoming) : undefined;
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
    const spinMeta: DiscMeta = { ...disc.meta, winnerId: null, labelDeg: undefined, spin: schedule, version: disc.meta.version + 1 };
    let turning: Disc;
    if (waiting) turning = await turnWaiting(waiting, disc, board.discs, spinMeta);
    else if (!upcoming) turning = await turnInPlace(disc, spinMeta);
    else turning = await turnNewImage(disc, { ...spinMeta, rotationDeg: startDeg, labelDeg: target.finalDeg });

    // One push; from here on Drawdy turns the disc on every board and saves where it stops.
    // Not applied when the disc is gone or grouped, the board is view-only, or physics is off.
    const pushed = await call({
        type: "command:scene:apply-force",
        req: { drawdyElementId: turning.id, force: { x: 0, y: 0 }, torque: push.torque, body: WHEEL_BODY },
    });
    const pushedAt = performance.now();
    retire(stackOf(disc, board.discs));
    if (waiting) await rekeyHub(disc.id, turning.id, turning.rect, lookOf(turning.meta));

    if (pushed.res.value?.applied !== true) {
        warn("Drawdy did not apply the spin; showing the result without turning the wheel", { discId: turning.id });
        await land(turning, spinnable, target.finalDeg);
        return;
    }

    emitSpin({ type: "start", wheelId, schedule, elapsedMs: 0, local: true });
    void animateSpin(turning.id, schedule, pushedAt);
    let landed = false;
    try {
        const preparing = prepareLanding(turning, resultMeta(turning.meta, spinnable[target.winnerIndex].id, target.finalDeg));
        const rest = await waitForRest(turning, push.durationMs);
        if (!rest) {
            log("spin cancelled: disc left the board", { discId: turning.id });
            await preparing.all;
            await dropWaiting(wheelId);
            return;
        }
        landed = true;
        await land(rest.disc, spinnable, rest.turned ? shownDeg(rest.disc) : target.finalDeg, preparing);
    } finally {
        if (!landed) emitSpin({ type: "cancel", wheelId });
    }
}

/** Raises the waiting disc over the result it waited under, ready to be pushed. */
async function turnWaiting(waiting: Disc, disc: Disc, discs: Disc[], meta: DiscMeta): Promise<Disc> {
    const raised = raise(waiting, disc, layerAbove(disc, discs), { ...meta, rotationDeg: waiting.meta.rotationDeg });
    await updateElements([raised.update, ...labelCrop(disc)]);
    retire([disc]);
    return raised.disc;
}

/** Marks the disc on the board as spinning: it already shows what spins, and every board has its image. */
async function turnInPlace(disc: Disc, spinMeta: DiscMeta): Promise<Disc> {
    const meta: DiscMeta = { ...spinMeta, labelDeg: disc.meta.labelDeg };
    metaOfDisc.set(disc.id, meta);
    await updateElements([{ drawdyElementId: disc.id, properties: { meta: { [META_KEY]: meta } } }]);
    return { ...disc, meta };
}

/**
 * Draws the disc to spin after the click, for a result without a waiting disc, e.g. a copy of a
 * wheel or a board from an earlier version. Its labels are turned for the final rotation.
 */
async function turnNewImage(disc: Disc, meta: DiscMeta): Promise<Disc> {
    const turning = await addReplacement(disc, meta);
    await updateElements(labelCrop(disc));
    retire([disc]);
    await sleep(PUSH_DELAY_MS);
    return turning;
}

/** Resolves when the result waits on the board, and when everything else does too. Neither rejects. */
type Preparing = { result: Promise<void>; all: Promise<void> };

/** Puts the expected result, and what the click after it brings up, under the turning disc. */
function prepareLanding(turning: Disc, expected: DiscMeta): Preparing {
    let all: Promise<void> = Promise.resolve();
    const result = new Promise<void>((resolve) => {
        all = sleep(PREPARE_AFTER_MS)
            .then(() => prepare(turning, expected, true, resolve))
            .catch((err) => error("preparing the result failed", { err }))
            .finally(resolve);
    });
    return { result, all };
}

/** Shows the result of a disc at rest at `finalDeg`, with the image prepared for it where that fits. */
async function land(stopped: Disc, spinnable: WheelItem[], finalDeg: number, preparing?: Preparing): Promise<void> {
    // The wedge under the notch wins, wherever the disc really stopped: someone may have turned it by hand.
    const winner = spinnable[wedgeAtNotch(spinnable.length, finalDeg)];
    await preparing?.result;
    const { discs, ready } = await queryBoard();
    const prepared = ready.find(
        (d) =>
            d.meta.ready === "result" &&
            d.meta.wheelId === stopped.meta.wheelId &&
            d.meta.winnerId === winner.id &&
            d.meta.version > stopped.meta.version &&
            sameAngle(d.meta.rotationDeg, finalDeg)
    );
    // It may have been dragged since it stopped.
    const at = discs.find((d) => d.id === stopped.id) ?? stopped;
    let result: Disc;
    if (prepared) {
        const raised = raise(prepared, at, layerAbove(at, discs), { ...prepared.meta, ready: undefined });
        result = raised.disc;
        await updateElements([raised.update]);
        await rekeyHub(stopped.id, result.id, result.rect, lookOf(result.meta));
    } else {
        // Turned by hand, or not turned at all: this result was not foreseen.
        result = await addReplacement(at, resultMeta(stopped.meta, winner.id, finalDeg));
    }
    // The turned disc, plus any disc of this wheel an undo restored at this spot during the spin.
    retire([stopped, ...stackOf(result, (await queryBoard()).discs)]);
    // Usually done during the spin; again here if the disc was turned by hand or the spin was not applied.
    await preparing?.all;
    await prepare(result, result.meta);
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
