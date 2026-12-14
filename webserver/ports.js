/**
 * Default port for the overlay dashboard.
 * The dashboard server and the overlay origin allowlist both read this value so they cannot drift apart.
 */
export const DEFAULT_WEB_PORT = 8081;

/**
 * Default port for the overlay WebSocket feed.
 * The overlay listener, the served overlay page, and the origin allowlist all read this value so they cannot drift apart.
 */
export const DEFAULT_OVERLAY_PORT = 8080;

/**
 * Placeholder the dashboard replaces with the overlay port when it serves the overlay page.
 * The page cannot import a module, so the port reaches it in the HTML instead.
 */
export const OVERLAY_PORT_PLACEHOLDER = "__OVERLAY_PORT__";
