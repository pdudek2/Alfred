const CONTENT = ".cm-content, .csv-view table, .file-view-image";

/** Gives the panel the keyboard: its content if it is shown, else its body until the content comes. */
export function focusPanelBody(body: HTMLElement): void {
  body.focus({ preventScroll: true });
  takeWaitingFocus(body);
}

/** Content that has just been drawn takes the keyboard from the body that was holding it. */
export function takeWaitingFocus(inside: HTMLElement | null): void {
  const body = inside?.closest(".page-panel-body");
  if (body && body === document.activeElement) body.querySelector<HTMLElement>(CONTENT)?.focus({ preventScroll: true });
}
