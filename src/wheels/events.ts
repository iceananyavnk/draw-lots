/** Listeners for the panel and sound, and notices to the user. */
import type { DiscMeta } from "../model";
import type { SpinSchedule } from "../spin-schedule";

/** A disc as the panel sees it. */
export type WheelView = { discId: string; meta: DiscMeta; selected: boolean };
type BoardListener = (wheels: WheelView[]) => void;
const boardListeners: BoardListener[] = [];

/** Called after every board refresh with the top disc of every wheel. */
export function onBoardChanged(fn: BoardListener): void {
    boardListeners.push(fn);
}

export function emitBoard(wheels: WheelView[]): void {
    for (const fn of boardListeners) fn(wheels);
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

export function emitSpin(event: SpinEvent): void {
    for (const fn of spinListeners) fn(event);
}

export let notify: (text: string) => void = () => {};

export function setNotifier(fn: (text: string) => void): void {
    notify = fn;
}
