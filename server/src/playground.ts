// Test page served at /playground when USERSCRIPT_MCP_DEV=1.
// It shims the GM_* APIs and loads the userscript directly, so the whole stack can be
// exercised without a userscript manager (e.g. from Playwright).

const GM_SHIM = `
(() => {
  const realFetch = window.fetch.bind(window); // captured before the userscript hooks fetch
  window.unsafeWindow = window;
  window.GM_getValue = (k, d) => { const v = localStorage.getItem("gm_" + k); return v == null ? d : JSON.parse(v); };
  window.GM_setValue = (k, v) => localStorage.setItem("gm_" + k, JSON.stringify(v));
  window.GM_registerMenuCommand = () => {};
  // Like Tampermonkey, run the script's requests one at a time across ALL tabs: a request sent
  // while another is in flight (in any tab) waits for it. A Web Lock spans same-origin tabs.
  // (A concurrent shim hid real-world 25s stalls twice.)
  const serial = (fn) => navigator.locks.request("gm-xhr", fn);
  window.GM_xmlhttpRequest = (d) => {
    const ctrl = new AbortController();
    let timedOut = false;
    let finished = false;
    let started = false;
    const finish = (cb, arg) => { if (!finished) { finished = true; cb && cb(arg); } };
    serial(() => new Promise((done) => {
      started = true;
      if (ctrl.signal.aborted) return done(); // aborted while waiting its turn
      const t = d.timeout ? setTimeout(() => { timedOut = true; ctrl.abort(); }, d.timeout) : null;
      realFetch(d.url, { method: d.method, headers: d.headers, body: d.data, signal: ctrl.signal })
        // Decode as Latin-1 like some managers do, so non-ASCII replies must be escaped by the bridge.
        .then(async (r) => { const text = new TextDecoder("latin1").decode(await r.arrayBuffer()); clearTimeout(t); done(); finish(d.onload, { status: r.status, responseText: text }); })
        .catch((e) => { clearTimeout(t); done(); if (e.name !== "AbortError") finish(d.onerror, e); else if (timedOut) finish(d.ontimeout); });
    }));
    // Worst case for the caller: aborting a request still waiting its turn fires no callback at all.
    return { abort: () => { if (!ctrl.signal.aborted) { ctrl.abort(); if (started) finish(d.onabort); else finished = true; } } };
  };
})();
`;

export function playgroundHtml(page: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Playground page ${page}</title>
<script>${GM_SHIM}</script>
<script src="/userscript-mcp.user.js"></script>
<style>
  body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; }
  .card { border: 1px solid #ccc; padding: .5rem; margin: .5rem 0; cursor: pointer; }
  .hidden { display: none; }
</style>
</head><body>
<h1>Playground page ${page}</h1>
<nav><a href="/playground?page=1">Page 1</a> | <a href="/playground?page=2">Page 2</a></nav>

<form id="signup" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'Submitted: ' + new FormData(this).get('email') + ' / ' + new FormData(this).get('plan') + ' / terms=' + !!new FormData(this).get('terms');">
  <label>Email <input name="email" type="email" placeholder="you@example.com"></label><br>
  <label>Password <input name="password" type="password"></label><br>
  <label for="plan">Plan</label>
  <select id="plan" name="plan"><option value="free">Free</option><option value="pro">Pro</option></select><br>
  <label><input type="checkbox" name="terms"> I accept the terms</label><br>
  <textarea name="bio" aria-label="Bio"></textarea><br>
  <button type="submit">Sign up</button>
</form>
<p id="status" role="status"></p>

<button id="add" onclick="const li = document.createElement('li'); li.textContent = 'Item ' + (document.querySelectorAll('#items li').length + 1); document.getElementById('items').append(li); console.log('added item');">Add item</button>
<button onclick="if (confirm('Really delete everything?')) { document.getElementById('items').innerHTML=''; console.warn('deleted'); }">Delete all</button>
<button onclick="fetch('/playground/echo?q=hello').then(r => r.json()).then(j => { document.getElementById('status').textContent = 'Echo: ' + j.echo; })">Fetch echo</button>
<button onclick="setTimeout(() => document.getElementById('late').classList.remove('hidden'), 1500)">Show later</button>
<ul id="items"><li>Item 1</li></ul>
<p id="late" class="hidden">Loaded late!</p>

<div class="card" onclick="this.textContent = 'Card clicked'">Clickable card (div with cursor:pointer)</div>
<div contenteditable="true" aria-label="Notes" style="border:1px dashed #999;min-height:2em"></div>

<fancy-widget></fancy-widget>

<div style="cursor:pointer" onclick="void 0"><a href="/playground?page=2">Wrapped link</a></div>
<p>中文测试</p>
<div id="drawn"><canvas id="chart" width="120" height="40"></canvas></div>
<iframe title="Long frame" style="height:120px" srcdoc="<p style='height:600px'>Top of long frame</p><p>Bottom of long frame</p>"></iframe>
<div id="outer-scroll" style="height:100px;overflow:auto"><iframe title="Tall frame" style="height:400px;display:block" srcdoc="<p>Frame sized to its content</p>"></iframe></div>
<div id="wheel-only" style="height:60px;overflow:hidden" onwheel="event.preventDefault(); this.textContent = 'wheel ' + (event.deltaY > 0 ? 'down' : 'up')">Wheel target</div>
<script>
{ const ctx = document.getElementById("chart").getContext("2d"); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, 120, 40); ctx.fillStyle = "#000"; ctx.font = "16px sans-serif"; ctx.fillText("Drawn", 10, 26); }
</script>
<p><span>正</span><span>在</span><span>加载</span> <b>split</b><span>text</span><br><i>next line</i></p>
<iframe title="Inner frame" srcdoc="<button onclick=&quot;this.textContent='frame clicked'&quot;>Frame button</button><input aria-label='Frame field'>"></iframe>
<script>
customElements.define("fancy-widget", class extends HTMLElement {
  connectedCallback() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<button>Shadow button</button><span></span>';
    root.querySelector("button").onclick = () => root.querySelector("span").textContent = " shadow clicked";
  }
});
</script>
</body></html>`;
}
