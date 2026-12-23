/**
 * Timing of one spin, shared by the notch animation in the driver and the sound in the panel.
 * It describes the motion Drawdy's physics gives the disc after the push (see pushFor).
 * The panel receives the same fields in one message and repeats tickTimes there.
 */
export type SpinSchedule = {
    durationMs: number;
    /** Clockwise disc rotation at the start, in degrees. */
    startDeg: number;
    /** Clockwise rotation added by the spin, in degrees (several full turns). */
    deltaDeg: number;
    /** Wedges on the turning image. */
    count: number;
    /** Decay rate of the rotation still to go, per second. */
    decay: number;
};

/** Ticks closer together than this are dropped, as in the prototype. */
export const MIN_TICK_GAP_MS = 45;

/**
 * Times, in ms from the start, at which a wedge boundary passes the notch. The disc shows
 * wedge floor(-rotation / wedge) under the notch, so a boundary passes whenever the
 * rotation crosses a multiple of the wedge angle. Inverting rotation = start + delta *
 * (1 - e^(-decay * t)) gives t = -ln(1 - u) / decay for u = (boundary - start) / delta.
 */
export function tickTimes(s: SpinSchedule): number[] {
    if (s.count < 2 || s.deltaDeg <= 0) return [];
    const wedge = 360 / s.count;
    const end = s.startDeg + s.deltaDeg;
    const times: number[] = [];
    let last = -Infinity;
    for (let m = Math.floor(s.startDeg / wedge) + 1; m * wedge < end; m++) {
        const u = (m * wedge - s.startDeg) / s.deltaDeg;
        const t = (-Math.log(1 - u) / s.decay) * 1000;
        if (t > s.durationMs) break;
        if (t - last >= MIN_TICK_GAP_MS) {
            times.push(t);
            last = t;
        }
    }
    return times;
}
