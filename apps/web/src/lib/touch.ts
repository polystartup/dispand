/** Whether the device is only touched, so its Return key adds a line: the test assistant-ui makes for `unstable_insertNewlineOnTouchEnter`. */
export const touchOnly = () => window.matchMedia("(pointer: coarse) and (not (any-pointer: fine))").matches;
