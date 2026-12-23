/** The selection on the board, and telling the user's changes from our own. */

/** Selection events this soon after this driver changed the selection are its own echo. */
const OWN_SELECTION_MS = 600;
const SELECTION_GRACE_MS = 1000;
/** Selected element ids, plus ids deselected in the last moment (a delete clears the selection first). */
export let selection = new Set<string>();
const recentlySelected = new Map<string, number>();
let ownSelectionUntil = 0;
const selectionListeners: (() => void)[] = [];

export function onSelectionChanged(fn: () => void): void {
    selectionListeners.push(fn);
}

/** True while a selection change this driver made (clear for a spin, reselect after a swap) is echoing back. */
export function isOwnSelectionChange(): boolean {
    return Date.now() < ownSelectionUntil;
}

export function quietSelection(): void {
    ownSelectionUntil = Date.now() + OWN_SELECTION_MS;
}

export function onSelection(ids: readonly string[]): void {
    const now = Date.now();
    for (const id of selection) if (!ids.includes(id)) recentlySelected.set(id, now);
    selection = new Set(ids);
    for (const fn of selectionListeners) fn();
}

export const isSelected = (id: string) => selection.has(id);

export function wasSelected(id: string): boolean {
    if (selection.has(id)) return true;
    const at = recentlySelected.get(id);
    return at !== undefined && Date.now() - at < SELECTION_GRACE_MS;
}
