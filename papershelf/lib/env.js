// Where this code is running: inside the Chrome extension (the Mac), or as the hosted
// web page that phones and tablets open. The same library, reader and sync code serves both.

export const IS_EXT = typeof chrome !== 'undefined' && !!chrome.runtime?.id;

/** Absolute URL of a file of the app, e.g. appUrl('reader/reader.html'). */
export const appUrl = (path) => new URL(`../${path}`, import.meta.url).href;

/** Phones and tablets: finger input, no hover. */
export const IS_TOUCH = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
