// Minimal MCP stdio server for Agent Watch's isolated browser controller.
// It exposes only fixed browser actions; no arbitrary JavaScript or shell.
const readline = require('readline');
const http = require('http');

const endpoint = process.env.AGENT_WATCH_BROWSER_ENDPOINT;
const token = process.env.AGENT_WATCH_BROWSER_TOKEN;
const agent = process.env.AGENT_WATCH_BROWSER_AGENT || 'unknown';
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }

const tools = [
  { name: 'browser_search', description: 'Search public web pages in the Agent Watch isolated browser.', inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 500 } }, required: ['query'] } },
  { name: 'browser_open', description: 'Open a public HTTPS page in the Agent Watch isolated browser.', inputSchema: { type: 'object', properties: { url: { type: 'string', maxLength: 2048 } }, required: ['url'] } },
  { name: 'browser_read', description: 'Read the current public page title, URL and visible text.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_click', description: 'Click a visible element selected by a CSS selector in the current page.', inputSchema: { type: 'object', properties: { selector: { type: 'string', maxLength: 500 } }, required: ['selector'] } },
  { name: 'browser_type', description: 'Type text into a page input selected by CSS. Set sensitive=true for email addresses, credentials, verification codes or any personal information; Agent Watch then asks the user before entering it.', inputSchema: { type: 'object', properties: { selector: { type: 'string', maxLength: 500 }, text: { type: 'string', maxLength: 4000 }, sensitive: { type: 'boolean', description: 'True if the text includes any personal information, email, login, credential or verification code.' } }, required: ['selector', 'text'] } },
  { name: 'browser_press', description: 'Press Enter, Tab, Escape, Space or an arrow key on the current page.', inputSchema: { type: 'object', properties: { key: { type: 'string', enum: ['Enter', 'Tab', 'Escape', 'Space', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'] } }, required: ['key'] } },
  { name: 'browser_back', description: 'Navigate back in the isolated browser.', inputSchema: { type: 'object', properties: {} } },
];

function post(args) {
  if (!endpoint || !token) return Promise.reject(new Error('Agent Watch browser permission is not configured.'));
  const url = new URL('/tool', endpoint);
  const body = Buffer.from(JSON.stringify({ agent, ...args }));
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length, 'x-agent-watch-token': token }, timeout: 180000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        try {
          const data = JSON.parse(text);
          data.error ? reject(new Error(data.error)) : resolve(data.result);
        } catch (error) { reject(new Error(`Browser controller returned invalid data: ${error.message}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Browser action timed out.')));
    req.on('error', reject);
    req.end(body);
  });
}

function handle(message) {
  const { id, method, params = {} } = message;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'agent-watch-browser', version: '1.0.0' } } });
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method !== 'tools/call') return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } });
  const name = params.name;
  const args = params.arguments || {};
  const actions = { browser_search: 'search', browser_open: 'open', browser_read: 'read', browser_click: 'click', browser_type: 'type', browser_press: 'press', browser_back: 'back' };
  if (!actions[name]) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unsupported browser tool.' } });
  post({ action: actions[name], args }).then(
    (value) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: text || '(done)' }] } });
    },
    (error) => send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: error.message || String(error) }] } })
  );
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  if (Buffer.byteLength(line, 'utf8') > 1024 * 1024) { process.exitCode = 1; return; }
  try { handle(JSON.parse(line)); }
  catch (error) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } }); }
});
lines.on('close', () => process.exit(0));
