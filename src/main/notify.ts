// Tell the user the assistant is waiting on them, but only when the window isn't in front of them.
interface Win { isVisible(): boolean; isFocused(): boolean; show(): void; focus(): void }

export function notifyNeedsYou(
  win: Win | null,
  body: string,
  deps: { notify(title: string, body: string, onClick: () => void): void; bounce(): void },
): void {
  if (win && win.isVisible() && win.isFocused()) return;
  deps.notify("The assistant needs you", body, () => { win?.show(); win?.focus(); });
  deps.bounce();
}
