/** The UI controller: turns the harness into the view models and handles what the webview asks for. Other code imports from here and nowhere else in ui/controller/ (ADR 45). */
export { Controller } from "./controller.ts";
export { type Platform } from "./platform.ts";
export { minimalChange, panelState } from "./session-panel.ts";
