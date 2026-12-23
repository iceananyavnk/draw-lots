import { UnauthorizedError } from "./host";
import { error, log } from "./log";
import type { DiscMeta, WheelItem } from "./model";
import { isBusy, writeWheel } from "./wheels";

/**
 * Edits made in the panel, per wheel, from the moment they are made until they are on the board.
 * An edit is kept as a change to whatever the wheel holds, not as a finished list, so an edit
 * made during a write adds to it instead of undoing it. While a write runs the board may or may
 * not have its edits yet, so applying a change twice has to give the same result as once.
 */
export type Change = (meta: DiscMeta) => DiscMeta;

/** Quick edits, e.g. names typed one after another, are written together after this pause. */
const EDIT_DEBOUNCE_MS = 400;

type Edits = {
    /** Edits in the running write; still shown on top of the wheel until it is done. */
    sending: Change[];
    /** Edits for the next write. */
    waiting: Change[];
    timer: ReturnType<typeof setTimeout> | null;
};

const editsOf = new Map<string, Edits>();

type Listener = {
    /** The edits of a wheel changed. */
    changed(wheelId: string): void;
    /** A write is done and the wheel holds `meta`. */
    written(wheelId: string, meta: DiscMeta): void;
    denied(): void;
};
let listener: Listener;

export function initEdits(l: Listener): void {
    listener = l;
}

/** A change to the list. It clears a shown result: back to rest, same rotation. */
export function listChange(change: (items: WheelItem[]) => WheelItem[]): Change {
    return (meta) => {
        const items = change(meta.items);
        const ids = new Set(items.map((it) => it.id));
        return { ...meta, items, picked: meta.picked.filter((id) => ids.has(id)), winnerId: null, labelDeg: undefined };
    };
}

/** The wheel as it will be once its edits are written; this is what the panel shows. */
export function withEdits(wheelId: string, meta: DiscMeta): DiscMeta {
    const edits = editsOf.get(wheelId);
    return edits ? [...edits.sending, ...edits.waiting].reduce((m, change) => change(m), meta) : meta;
}

export const hasEdits = (wheelId: string) => editsOf.has(wheelId);

export function addEdit(wheelId: string, change: Change, delay = EDIT_DEBOUNCE_MS): void {
    const edits = editsOf.get(wheelId) ?? { sending: [], waiting: [], timer: null };
    editsOf.set(wheelId, edits);
    edits.waiting.push(change);
    schedule(wheelId, edits, delay);
    listener.changed(wheelId);
}

/** Writes edits that had to wait, e.g. for a spin to end. Called on every board refresh. */
export function retryEdits(): void {
    for (const [wheelId, edits] of editsOf) if (!edits.timer) void write(wheelId, edits);
}

function schedule(wheelId: string, edits: Edits, delay: number): void {
    if (edits.timer) clearTimeout(edits.timer);
    edits.timer = setTimeout(() => {
        edits.timer = null;
        void write(wheelId, edits);
    }, delay);
}

/** Writes the waiting edits of a wheel in one go. While the wheel is busy they stay for retryEdits. */
async function write(wheelId: string, edits: Edits): Promise<void> {
    if (edits.sending.length > 0 || edits.waiting.length === 0 || isBusy(wheelId)) return;
    edits.sending = edits.waiting;
    edits.waiting = [];
    let written: DiscMeta | null = null;
    try {
        const result = await writeWheel(wheelId, (meta) => (written = edits.sending.reduce((m, change) => change(m), meta)), "panel edit");
        if (result === "busy") edits.waiting = [...edits.sending, ...edits.waiting];
        else if (result === "missing") log("panel edit dropped: wheel not on the board", { wheelId });
        else if (written) listener.written(wheelId, written);
    } catch (err) {
        if (err instanceof UnauthorizedError) listener.denied();
        else error("panel write failed", { err });
    } finally {
        edits.sending = [];
        if (edits.waiting.length === 0) editsOf.delete(wheelId);
        else if (!edits.timer) schedule(wheelId, edits, EDIT_DEBOUNCE_MS);
        listener.changed(wheelId);
    }
}
