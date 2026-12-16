/**
 * Store and kiosk features (kiosk health, store/kiosk filters, the Stores & Kiosks pages) are hidden unless
 * VITE_SHOW_KIOSK_FEATURES=true is set when the web app is built. The data and API stay as they are.
 */
export const SHOW_KIOSK_FEATURES = import.meta.env.VITE_SHOW_KIOSK_FEATURES === "true";
