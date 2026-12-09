/** Return true when `element` is the last mounted modal dialog in DOM order. */
export function isTopmostDialog(element: HTMLElement | null): boolean {
	if (!element) return false;
	const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
	return dialogs.length > 0 && dialogs[dialogs.length - 1] === element;
}
