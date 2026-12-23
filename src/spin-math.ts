import { normalizeDeg } from "./model";

export const MIN_TURNS = 4;
export const MAX_TURNS = 5;
export const WINNER_MARGIN = 0.15;

export type SpinTarget = {
    winnerIndex: number;
    /** Where the notch lands inside the winning wedge, as a fraction in [WINNER_MARGIN, 1 - WINNER_MARGIN]. */
    offset: number;
    turns: number;
    /** Clockwise disc rotation after the spin, in [0, 360). */
    finalDeg: number;
    /** Clockwise rotation from startDeg to finalDeg, in degrees. */
    deltaDeg: number;
};

export type RandomSource = {
    int(n: number): number;
    between(min: number, max: number): number;
};

/**
 * Picks the winner first, then the rotation that puts the notch (12 o'clock) inside it.
 * Wedge i spans [i, i + 1) * wedgeDeg clockwise from 12 o'clock at rotation 0, so after a
 * clockwise rotation R the notch sits at -R on the disc.
 */
export function pickSpin(count: number, startDeg: number, random: RandomSource): SpinTarget {
    const wedgeDeg = 360 / count;
    const winnerIndex = random.int(count);
    const offset = random.between(WINNER_MARGIN, 1 - WINNER_MARGIN);
    const finalDeg = normalizeDeg(-(winnerIndex + offset) * wedgeDeg);
    const turns = MIN_TURNS + random.int(MAX_TURNS - MIN_TURNS + 1);
    const deltaDeg = turns * 360 + normalizeDeg(finalDeg - startDeg);
    return { winnerIndex, offset, turns, finalDeg, deltaDeg };
}

/** The wedge under the notch of a disc at rest at `rotationDeg`. */
export function wedgeAtNotch(count: number, rotationDeg: number): number {
    return Math.min(count - 1, Math.floor((normalizeDeg(-rotationDeg) * count) / 360));
}

/** Drawdy's physics tick, and the angular speed (rad/s) under which it calls an element at rest. */
const TICK_HZ = 120;
const REST_SPEED = 0.01;
/** Fraction of the angular velocity lost per second: a spin takes about 5 seconds. */
const ANGULAR_DRAG = 1.8;
const KEEP_PER_TICK = 1 - ANGULAR_DRAG / TICK_HZ;

export const WHEEL_BODY = { mass: 1, inertia: 1, gravity: false, linearDrag: 1, angularDrag: ANGULAR_DRAG };

export type Push = {
    /** Torque (N·m) for one tick on WHEEL_BODY. */
    torque: number;
    /** Time until Drawdy calls the disc at rest. */
    durationMs: number;
    /** Decay rate per second: after t seconds the disc has turned delta * (1 - e^(-decay * t)). */
    decay: number;
};

/**
 * The single push that turns the disc by `deltaDeg`. Each tick Drawdy does
 * omega = (omega + torque / inertia / 120) * keep, then theta += omega / 120, so a disc
 * pushed to omega0 turns omega0 * keep / drag in all. It is stopped at REST_SPEED, at most
 * 0.32 degrees short of that, which is inside WINNER_MARGIN even with 50 wedges (1.08 degrees).
 */
export function pushFor(deltaDeg: number): Push {
    const omega0 = (((deltaDeg * Math.PI) / 180) * ANGULAR_DRAG) / KEEP_PER_TICK;
    const ticks = Math.ceil(Math.log(REST_SPEED / omega0) / Math.log(KEEP_PER_TICK));
    return {
        torque: omega0 * TICK_HZ * WHEEL_BODY.inertia,
        durationMs: (ticks * 1000) / TICK_HZ,
        decay: -TICK_HZ * Math.log(KEEP_PER_TICK),
    };
}
