// Connection to the Ask helper on this Mac (host/ask-host.mjs), through Chrome native
// messaging. Chrome starts the helper on connect and stops it when the page closes.
// Extension pages only.

const HOST = 'com.papershelf.ask';

/** `reason`: 'reload' (extension must restart once), 'not-installed', 'forbidden' or 'exited'. */
export class HostUnavailable extends Error {
  constructor(reason, detail = '') {
    super(detail || `Ask helper unavailable: ${reason}`);
    this.name = 'HostUnavailable';
    this.reason = reason;
  }
}

/** A manifest change (the nativeMessaging permission) only takes effect after the extension restarts. */
export const needsReload = () => !chrome.runtime.getManifest().permissions?.includes('nativeMessaging') || !chrome.runtime.connectNative;

export function connectHost() {
  let port = null;
  let counter = 0;
  const calls = new Map(); // rid -> { until, onEvent, events, resolve, reject }

  function open() {
    if (port) return;
    if (needsReload()) throw new HostUnavailable('reload');
    port = chrome.runtime.connectNative(HOST);
    port.onMessage.addListener((msg) => {
      const call = calls.get(msg.rid);
      if (!call) return;
      call.events.push(msg);
      try { call.onEvent?.(msg); } catch (e) { console.error(e); }
      if (msg.type === 'error' && !call.until.includes('error')) {
        calls.delete(msg.rid);
        call.reject(new Error(msg.message || 'The helper reported an error.'));
      } else if (call.until.includes(msg.type)) {
        calls.delete(msg.rid);
        call.resolve(call.events);
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message || '';
      port = null;
      const reason = /not found/i.test(detail) ? 'not-installed' : /forbidden/i.test(detail) ? 'forbidden' : 'exited';
      const err = new HostUnavailable(reason, detail);
      for (const call of calls.values()) call.reject(err);
      calls.clear();
    });
  }

  /**
   * Sends a request. `done` resolves with all events of the request once one whose type
   * is listed in `until` arrives; `onEvent` sees each event as it comes.
   */
  function start(msg, { until, onEvent } = {}) {
    const rid = `q${++counter}`;
    const done = new Promise((resolve, reject) => {
      try { open(); } catch (e) { reject(e); return; }
      calls.set(rid, { until: until || [msg.type], onEvent, events: [], resolve, reject });
      try { port.postMessage({ ...msg, rid }); } catch (e) { calls.delete(rid); reject(new HostUnavailable('exited', e.message)); }
    });
    return { rid, done };
  }

  return {
    start,
    request: (msg, opts) => start(msg, opts).done,
    stop(rid) { try { port?.postMessage({ rid: `s${++counter}`, type: 'stop', target: rid }); } catch {} },
    close() { try { port?.disconnect(); } catch {} port = null; },
  };
}
