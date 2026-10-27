const { BrowserWindow, dialog, session } = require('electron');
const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');

const MAX_TEXT = 24_000;
const SENSITIVE = /password|passcode|one.?time|otp|verification|security.?code|auth.?code|pin|email|e-mail|phone|mobile|\bname\b|user.?name|first.?name|last.?name|full.?name|address|birth|date.?of.?birth|credit.?card|card.?number|cvc|cvv|ssn|social.?security|tax.?id|passport|bank|account.?number|token|secret/i;

class BrowserControl {
  constructor() {
    this.windows = new Map();
    this.lastAgent = 'browser';
    this.httpServer = null;
    this.port = 0;
    this.token = crypto.randomBytes(32).toString('hex');
    this.pending = new Map();
    this.webSessions = new Map();
    this.approvalHandler = null;
    this.enabled = () => false;
  }

  setApprovalHandler(handler) { this.approvalHandler = handler; }
  setEnabled(check) { this.enabled = check || (() => false); }

  async start() {
    if (this.httpServer) return this.port;
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(0, '127.0.0.1', () => {
        this.httpServer.removeListener('error', reject);
        this.port = this.httpServer.address().port;
        resolve();
      });
    });
    return this.port;
  }

  async handleHttp(req, res) {
    if (req.method !== 'POST' || req.url !== '/tool') return this.respond(res, 404, { error: 'Not found.' });
    const supplied = Buffer.from(String(req.headers['x-agent-watch-token'] || ''));
    const expected = Buffer.from(this.token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return this.respond(res, 403, { error: 'Browser bridge authorization failed.' });
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16_000) req.destroy(new Error('Browser request is too large.'));
    });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const result = await this.execute(data.agent, data.action, data.args || {});
        this.respond(res, 200, { result });
      } catch (error) {
        if (!res.destroyed) this.respond(res, 200, { error: error.message || String(error) });
      }
    });
  }

  respond(res, status, value) {
    if (res.destroyed) return;
    const text = JSON.stringify(value);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  }

  async isPublicHttps(value) {
    let url;
    try { url = new URL(String(value)); } catch { throw new Error('Provide a valid HTTPS webpage URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('The browser only opens public HTTPS pages without embedded credentials.');
    const host = url.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) throw new Error('Private and local addresses are blocked in the Agent Watch browser.');
    if (net.isIP(host)) {
      if (!this.isPublicIp(host)) throw new Error('Private and reserved IP addresses are blocked.');
      return url;
    }
    let records;
    try { records = await dns.lookup(host, { all: true, verbatim: true }); }
    catch { throw new Error('Could not resolve this webpage host.'); }
    if (!records.length || records.some((record) => !this.isPublicIp(record.address))) throw new Error('This webpage resolves to a private or reserved address and is blocked.');
    return url;
  }

  isPublicIp(value) {
    if (net.isIPv4(value)) {
      const [a, b, c] = value.split('.').map(Number);
      return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 192 && b === 0 && (c === 0 || c === 2) || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
    }
    if (net.isIPv6(value)) {
      const address = value.toLowerCase();
      return address.startsWith('2') || address.startsWith('3') ? !address.startsWith('2001:db8:') : false;
    }
    return false;
  }

  ensureWindow(agent = 'browser') {
    const current = this.windows.get(agent);
    if (current && !current.isDestroyed()) return current;
    const partition = `browser-control-${this.token.slice(0, 12)}-${agent}`;
    let webSession = this.webSessions.get(agent);
    if (!webSession) {
      webSession = session.fromPartition(partition, { cache: false });
      this.webSessions.set(agent, webSession);
      webSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      webSession.setPermissionCheckHandler(() => false);
      webSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        let protocol;
        try { protocol = new URL(details.url).protocol; }
        catch { return callback({ cancel: true }); }
        if (protocol === 'data:' || protocol === 'blob:') return callback({ cancel: false });
        if (protocol !== 'https:') return callback({ cancel: true });
        this.isPublicHttps(details.url).then(() => callback({ cancel: false }), () => callback({ cancel: true }));
      });
    }

    const browser = new BrowserWindow({
      width: 1100,
      height: 780,
      title: `Agent Watch · ${agent === 'browser' ? 'Isolated' : agent} Browser`,
      show: false,
      webPreferences: { session: webSession, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, allowRunningInsecureContent: false },
    });
    browser.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    browser.webContents.on('will-navigate', (event, url) => {
      try { if (new URL(url).protocol !== 'https:') event.preventDefault(); }
      catch { event.preventDefault(); }
    });
    webSession.on('will-download', (event, item) => {
      item.pause();
      const file = item.getFilename();
      if (!this.enabled()) return item.cancel();
      const url = item.getURL();
      const description = `Download “${file}” from ${url}`;
      this.askApproval({ agent, category: 'download', description, value: `${file}\n${url}` }).then(async (approved) => {
        if (!approved || browser.isDestroyed()) return item.cancel();
        const pick = await dialog.showSaveDialog(browser, { defaultPath: file, title: 'Save approved browser download' });
        if (pick.canceled || !pick.filePath) return item.cancel();
        item.setSavePath(pick.filePath);
        item.resume();
      }).catch(() => item.cancel());
    });
    browser.on('closed', () => { if (this.windows.get(agent) === browser) this.windows.delete(agent); });
    this.windows.set(agent, browser);
    return browser;
  }

  show(agent = this.lastAgent) {
    const browser = this.ensureWindow(agent);
    if (browser.isMinimized()) browser.restore();
    browser.show();
    browser.focus();
    return true;
  }

  async execute(agent, action, args) {
    if (!['claude', 'codex', 'ollama'].includes(agent)) throw new Error('Unknown browser agent.');
    if (!this.enabled()) throw new Error('Browser permission is disabled for the Room.');
    this.lastAgent = agent;
    if (action === 'search') {
      const query = String(args.query || '').trim().slice(0, 500);
      if (!query) throw new Error('Enter a search query.');
      return this.open(agent, `https://duckduckgo.com/?q=${encodeURIComponent(query)}`);
    }
    if (action === 'open') return this.open(agent, args.url);
    const browser = this.ensureWindow(agent);
    if (browser.isMinimized()) browser.restore();
    browser.show();
    browser.focus();
    if (action === 'read') return this.readPage(browser);
    if (action === 'back') {
      if (browser.webContents.navigationHistory.canGoBack()) browser.webContents.navigationHistory.goBack();
      else if (browser.webContents.canGoBack()) browser.webContents.goBack();
      await this.waitForLoad(browser);
      return this.readPage(browser);
    }
    if (action === 'click') return this.click(browser, args.selector);
    if (action === 'type') return this.type(browser, agent, args.selector, args.text, args.sensitive === true);
    if (action === 'press') return this.press(browser, args.key);
    throw new Error('Unsupported browser action.');
  }

  async open(agent, value) {
    const url = await this.isPublicHttps(value);
    const browser = this.ensureWindow(agent);
    browser.show();
    browser.focus();
    await browser.loadURL(url.href);
    return this.readPage(browser);
  }

  waitForLoad(browser) {
    if (browser.webContents.isLoading()) return new Promise((resolve) => browser.webContents.once('did-stop-loading', resolve));
    return Promise.resolve();
  }

  async readPage(browser) {
    if (browser.isDestroyed()) throw new Error('Browser window is closed.');
    await this.waitForLoad(browser);
    return browser.webContents.executeJavaScript(`({url: location.href, title: document.title, text: (document.body?.innerText || '').slice(0, ${MAX_TEXT})})`);
  }

  async inspect(browser, selector) {
    selector = String(selector || '').trim();
    if (!selector || selector.length > 500) throw new Error('Provide a CSS selector up to 500 characters.');
    return browser.webContents.executeJavaScript(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('No element matches that selector.'); const tag=(e.tagName||'').toLowerCase(); const labels=[...(e.labels||[])].map(x=>x.innerText).join(' '); const parent=e.closest('label'); return {tag,type:(e.type||'').toLowerCase(),name:e.name||'',id:e.id||'',autocomplete:e.autocomplete||'',placeholder:e.placeholder||'',aria:e.getAttribute('aria-label')||'',label:labels||parent?.innerText||'',role:e.getAttribute('role')||'',contentEditable:e.isContentEditable?'true':'',disabled:!!e.disabled}; })()`);
    return browser.webContents.executeJavaScript(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('No element matches that selector.'); const tag=(e.tagName||'').toLowerCase(); const labels=[...(e.labels||[])].map(x=>x.innerText).join(' '); const parent=e.closest('label'); return {tag,type:(e.type||'').toLowerCase(),name:e.name||'',id:e.id||'',autocomplete:e.autocomplete||'',placeholder:e.placeholder||'',aria:e.getAttribute('aria-label')||'',label:labels||parent?.innerText||'',text:(e.innerText||e.textContent||'').slice(0,180),role:e.getAttribute('role')||'',contentEditable:e.isContentEditable?'true':'',disabled:!!e.disabled}; })()`);
  }

  sensitiveField(info, text, explicitlySensitive = false) {
    if (explicitlySensitive) return true;
    const description = [info.type, info.name, info.id, info.autocomplete, info.placeholder, info.aria, info.label, info.role].join(' ');
    const value = String(text || '');
    return info.type === 'password' || SENSITIVE.test(description) || /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(value) || /^\+?\d[\d\s().-]{6,}\d$/.test(value.trim()) || /^\d{4,10}$/.test(value.trim());
  }

  async click(browser, selector) {
    const info = await this.inspect(browser, selector);
    if (!this.enabled()) throw new Error('Browser permission was disabled for the Room.');
    if (info.disabled) throw new Error('That element is disabled.');
    if (info.type === 'file' || /upload|attach (?:a )?file|choose file|select file|browse files/i.test(`${info.text} ${info.label} ${info.aria}`)) throw new Error('Local file uploads are not available to agents in the isolated browser.');
    return browser.webContents.executeJavaScript(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({block:'center'}); e.click(); return 'Clicked '+(e.innerText||e.getAttribute('aria-label')||e.tagName).toString().slice(0,180); })()`);
  }

  async type(browser, agent, selector, value, explicitlySensitive = false) {
    value = String(value ?? '').slice(0, 4000);
    if (!value) throw new Error('There is no text to type.');
    const info = await this.inspect(browser, selector);
    if (!this.enabled()) throw new Error('Browser permission was disabled for the Room.');
    if (!['input', 'textarea'].includes(info.tag) && !info.role.includes('textbox') && info.contentEditable !== 'true') throw new Error('Choose a text input or editable element.');
    if (info.type === 'file') throw new Error('Local file uploads are not available to agents in the isolated browser.');
    if (info.disabled) throw new Error('That field is disabled.');
    if (this.sensitiveField(info, value, explicitlySensitive)) {
      const description = `Enter text into a field labeled “${[info.label, info.placeholder, info.aria, info.name].find(Boolean) || 'personal or verification field'}” on ${new URL(browser.webContents.getURL()).hostname}`;
      const approved = await this.askApproval({ agent, category: 'personal-input', description, value });
      if (!approved) throw new Error('User declined to enter personal or verification information.');
      if (!this.enabled()) throw new Error('Browser permission was disabled for the Room.');
    }
    const result = await browser.webContents.executeJavaScript(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); e.focus(); if ('value' in e) { const p=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; const setter=Object.getOwnPropertyDescriptor(p,'value')?.set; if(setter) setter.call(e,${JSON.stringify(value)}); else e.value=${JSON.stringify(value)}; } else e.textContent=${JSON.stringify(value)}; e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:${JSON.stringify(value)}})); e.dispatchEvent(new Event('change',{bubbles:true})); return 'Typed into '+(e.getAttribute('aria-label')||e.name||e.placeholder||e.tagName); })()`);
    return result;
  }

  async press(browser, key) {
    const allowed = new Set(['Enter', 'Tab', 'Escape', 'Space', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']);
    if (!allowed.has(key)) throw new Error('That key is not allowed.');
    await browser.webContents.executeJavaScript(`(() => { const e=document.activeElement||document.body; const key=${JSON.stringify(key)}; const actual=key==='Space'?' ':key; for (const type of ['keydown','keypress','keyup']) e.dispatchEvent(new KeyboardEvent(type,{key:actual,bubbles:true,cancelable:true})); if(key==='Enter' && e.form) e.form.requestSubmit(); return 'Pressed '+key; })()`);
    return this.readPage(browser);
  }

  askApproval({ agent, category, description, value = '' }) {
    if (!this.approvalHandler) return Promise.reject(new Error('Browser approval UI is unavailable.'));
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => this.resolveApproval(id, false), 120_000);
      this.pending.set(id, { resolve, timer });
      this.approvalHandler({ id, agent, category, description, value, ts: Date.now() });
    });
  }

  resolveApproval(id, approved) {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(!!approved);
    return true;
  }

  cancelApprovals() {
    for (const id of [...this.pending.keys()]) this.resolveApproval(id, false);
  }

  reset() {
    this.cancelApprovals();
    for (const browser of this.windows.values()) if (!browser.isDestroyed()) browser.close();
    this.windows.clear();
    this.lastAgent = 'browser';
    for (const webSession of this.webSessions.values()) {
      webSession.clearStorageData().catch(() => {});
      webSession.clearCache().catch(() => {});
    }
  }

  config(agent) {
    if (!this.port) throw new Error('Browser bridge is not running.');
    const script = require('path').join(__dirname, 'browser-mcp.js');
    return { command: process.execPath, args: [script], env: { ELECTRON_RUN_AS_NODE: '1', AGENT_WATCH_BROWSER_ENDPOINT: `http://127.0.0.1:${this.port}`, AGENT_WATCH_BROWSER_TOKEN: this.token, AGENT_WATCH_BROWSER_AGENT: agent } };
  }

  close() {
    this.reset();
    this.httpServer?.close();
  }
}

module.exports = { BrowserControl };
