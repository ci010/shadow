/** Runs only in an opaque, sandboxed preview. No host APIs, file identity or
 * credentials cross this boundary. The parent treats every reply as untrusted. */
export const canvasInspector = String.raw`<script>
(() => {
  if (parent === window) return;
  let picking = false, mark;
  function clear() { mark?.remove(); mark = undefined; }
  function stop() { picking = false; clear(); }
  function send(type, payload = {}) { parent.postMessage({ type: 'shadow:canvas:' + type, ...payload }, '*'); }
  function selector(node) {
    const parts = [];
    while (node && parts.length < 7) {
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === node.localName) index++;
      }
      parts.unshift(CSS.escape(node.localName) + ':nth-of-type(' + index + ')');
      node = node.parentElement;
    }
    return parts.join(' > ').slice(0, 400);
  }
  addEventListener('message', event => {
    if (event.source !== parent || event.data?.type !== 'shadow:canvas:inspect') return;
    stop(); picking = event.data.enabled === true;
  });
  addEventListener('pointermove', event => {
    if (!picking || !(event.target instanceof Element)) return;
    const r = event.target.getBoundingClientRect();
    if (!mark) {
      mark = document.createElement('div');
      mark.setAttribute('aria-hidden', 'true');
      mark.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;outline:2px solid #245bc1;background:#245bc11a';
      document.documentElement.append(mark);
    }
    Object.assign(mark.style, { left:r.left+'px', top:r.top+'px', width:r.width+'px', height:r.height+'px' });
  }, true);
  addEventListener('keydown', event => {
    if (picking && event.key === 'Escape') { stop(); send('cancel'); }
  }, true);
  addEventListener('click', event => {
    const el = event.target;
    if (!picking || !(el instanceof Element)) return;
    event.preventDefault(); event.stopImmediatePropagation(); stop();
    const text = el.getAttribute('aria-label') || el.getAttribute('alt') || el.innerText || el.textContent || '';
    send('selection', { selector: selector(el), text: text.replace(/\s+/g, ' ').trim().slice(0, 300) });
  }, true);
  send('ready');
})();
</script>`

/** A single-file attachment is NOT a directory lease. Never resolve relative
 * resources against the app or insert attachment markup into the host DOM. */
export function standaloneCanvas(html: string): string {
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'"
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer">${html}${canvasInspector}`
}
