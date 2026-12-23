/** Everything the rest of the extension uses to work with wheels. */
export { addWheel, writeWheel } from "./edit";
export { onBoardChanged, onSpinEvent, setNotifier, type SpinEvent, type WheelView } from "./events";
export { onDiscRemoved, onDiscUpdated, onDragEnd, onDragStart, onDragging } from "./gestures";
export { closestWheelId, readWheel, selectedWheelIds } from "./lookup";
export { discsAppeared, refreshNow } from "./refresh";
export { isOwnSelectionChange, onSelection, onSelectionChanged } from "./selection";
export { spinFromClick } from "./spin";
export { isBusy, isWheelElement } from "./state";
