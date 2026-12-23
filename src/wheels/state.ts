/** What this session knows about the discs on the board, shared by the other files here. */
import type { SubscribedDrawdyElement } from "@drawdy/driver-protocol";
import { hubLookOf, type HubLook } from "../hubs";
import { hubState, normalizeDeg, readMeta, type DiscMeta, type Rect } from "../model";

export type Disc = {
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
export const seen = new Set<string>();
export const appearedAt = new Map<string, number>();
export const movedAt = new Map<string, number>();
export const lastRect = new Map<string, Rect>();
export const wheelOfDisc = new Map<string, string>();
export const metaOfDisc = new Map<string, DiscMeta>();
/** Disc ids this client added and has not yet classified. */
export const ownAdds = new Set<string>();
/** Disc ids this client is removing, so their removal is not taken for a user delete. */
export const ownRemovals = new Set<string>();
/** Disc ids reported by elements-added or elements-replaced since the last refresh. */
export const pendingAppeared = new Set<string>();
/** wheelIds with a spin in progress on this client. */
export const spinning = new Set<string>();
/** wheelIds with a list change being written by this client. */
export const writing = new Set<string>();
/** wheelIds another client is spinning, until when at the latest; the panel chimes for these by schedule. */
export const remoteSpinUntil = new Map<string, number>();
export const isWorking = (wheelId: string) => spinning.has(wheelId) || writing.has(wheelId);
export const isSpunElsewhere = (wheelId: string) => (remoteSpinUntil.get(wheelId) ?? 0) > Date.now();

/** True while this client changes the wheel or any client spins it. */
export function isBusy(wheelId: string): boolean {
    return isWorking(wheelId) || isSpunElsewhere(wheelId);
}

/** The rotation a disc shows: the one drawn into its image plus the element's own. */
export const shownDeg = (d: Disc) => normalizeDeg(d.meta.rotationDeg + d.turnedDeg);

export function noteAppeared(ids: string[]): void {
    const now = Date.now();
    for (const id of ids) appearedAt.set(id, now);
}

export function lookOf(meta: DiscMeta): HubLook {
    return { state: hubState(meta), seed: meta.seed };
}

export function lookOfDisc(discId: string): HubLook {
    const meta = metaOfDisc.get(discId);
    if (meta) return lookOf(meta);
    return hubLookOf(discId) ?? { state: "spin", seed: 0 };
}

/** True for a disc, a legacy hub, or an id this session knows as a disc. */
export function isWheelElement(el: SubscribedDrawdyElement): boolean {
    return readMeta(el.meta) !== null || seen.has(el.id);
}
