// Self-hosted fonts (SIL OFL 1.1), latin subset only, just the weights the tokens use.
import "@fontsource/fredoka/latin-500.css";
import "@fontsource/fredoka/latin-600.css";
import "@fontsource/fredoka/latin-700.css";
import "@fontsource/figtree/latin-400.css";
import "@fontsource/figtree/latin-500.css";
import "@fontsource/figtree/latin-600.css";
import "@fontsource/figtree/latin-700.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "./styles/tokens.css";
import "./styles/app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./lib/settings";

// Review P1-03: keyboard-only focus rings on the canvas. The flag goes on with the first key press
// and off with the next pointer press (styles/tokens.css scopes canvas:focus-visible to it).
const html = document.documentElement;
window.addEventListener("keydown", () => html.setAttribute("data-kbd", "true"), true);
window.addEventListener("pointerdown", () => html.removeAttribute("data-kbd"), true);

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
