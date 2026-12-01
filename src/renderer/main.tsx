import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// The window's own errors go to the main process, which scrubs them and sends them only if the user shares.
const report = (e: unknown) => {
  if (e instanceof Error && e.stack) window.audial.usageWindowError({ name: e.name, stack: e.stack });
};
window.addEventListener("error", (ev) => report(ev.error));
window.addEventListener("unhandledrejection", (ev) => report(ev.reason));

createRoot(document.getElementById("root")!).render(<App />);
