// Ollama (local models): %LOCALAPPDATA%/Ollama/server.log plus the local API.
// The log is plain text, not JSON (this adapter is `raw`). Per request it has:
//   "slot ... | task N | new prompt ..."                    -> request started
//   "slot print_timing ... total time = X ms / N tokens"    -> tokens used
//   "eval time = ... (... tokens per second)"               -> generation speed
//   "[GIN] 2026/10/23 - 09:20:45 | 200 | 486.3ms | ... POST "/api/chat""  -> done
// The API (/api/ps) says which model is loaded and how much VRAM it holds.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// On Linux `ollama serve` logs to ~/.ollama/logs; the systemd service logs to the journal instead.
const DIR =
  process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Ollama')
    : path.join(os.homedir(), '.ollama', 'logs');
const HOST = { host: '127.0.0.1', port: 11434 };
const ID = 'ollama:server';

function getJson(p) {
  return new Promise((resolve) => {
    const req = http.get({ ...HOST, path: p, timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => req.destroy());
  });
}

// "2026/10/23 - 09:20:45" (local time)
function ginTime(s) {
  const m = /(\d{4})\/(\d\d)\/(\d\d) - (\d\d):(\d\d):(\d\d)/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}

// "486.3187ms", "9.9879013s", "503.6µs", "1m2.5s"
function goDuration(s) {
  let ms = 0;
  for (const [, v, unit] of String(s).matchAll(/([\d.]+)(h|ms|µs|us|ns|m|s)/g)) {
    ms += +v * { h: 3600000, m: 60000, s: 1000, ms: 1, µs: 0.001, us: 0.001, ns: 0.000001 }[unit];
  }
  return ms;
}

module.exports = {
  agent: 'ollama',
  label: 'Ollama',
  raw: true,

  discover() {
    const file = path.join(DIR, 'server.log');
    return fs.existsSync(file) ? [{ id: ID, file }] : [];
  },

  createState() {
    return { tokens: 0, speed: 0, polling: false, lastPoll: 0 };
  },

  handle(s, line, st) {
    if (!s.title) s.title = 'Local model';
    if (/\| new prompt/.test(line)) {
      // Only live lines get the clock; history is placed by the [GIN] line.
      if (st.live) {
        s.startTurn(Date.now());
        st.running = s.toolStart(Date.now(), { id: 'ollama-req', tool: 'Generate', text: 'generating…', label: 'Generating' });
      }
      return;
    }
    let m = /total time =\s*[\d.]+ ms \/\s*(\d+) tokens/.exec(line);
    if (m) {
      st.tokens += +m[1];
      return;
    }
    m = /\beval time =.*?\(\s*[\d.]+ ms per token,\s*([\d.]+) tokens per second\)/.exec(line);
    if (m && !/prompt eval/.test(line)) {
      st.speed = +m[1];
      return;
    }
    m = /^\[GIN\] (.+?) \| (\d+) \|\s*([^|]+?)\s*\|.*?(POST|GET)\s+"([^"]+)"/.exec(line);
    if (m && m[4] === 'POST' && /\/api\/(chat|generate|embed|embeddings)|\/v1\//.test(m[5])) {
      const end = ginTime(m[1]);
      const took = goDuration(m[3]);
      const tokens = st.tokens;
      const label = `${m[5].replace(/^\/(api|v1)\//, '')} · ${tokens} tok${st.speed ? ` · ${Math.round(st.speed)} tok/s` : ''}`;
      if (st.running) {
        s.toolEnd(end, 'ollama-req', { error: +m[2] >= 400 });
        st.running.label = label;
        st.running.text = label;
        st.running = null;
      } else {
        s.startTurn(end - took);
        const ev = s.toolStart(end - took, { tool: 'Generate', text: label, label });
        ev.endedAt = end;
      }
      s.addTokens(end, tokens);
      s.tokens.output += tokens;
      st.tokens = 0;
      st.speed = 0;
      s.endTurn(end, took);
      return;
    }
    m = /^time=(\S+) .*msg="loaded runners"/.exec(line);
    if (m) s.touch(Date.parse(m[1]));
  },

  // Called every poll: refresh which model is loaded (non-blocking).
  tick(s, st) {
    if (st.polling || Date.now() - st.lastPoll < 3000) return false;
    st.polling = true;
    st.lastPoll = Date.now();
    getJson('/api/ps').then(async (ps) => {
      st.polling = false;
      const loaded = ps && ps.models && ps.models[0];
      if (loaded) {
        s.model = loaded.name;
        s.vram = loaded.size_vram || 0;
      } else {
        s.vram = 0;
        if (!s.model) {
          const tags = await getJson('/api/tags');
          if (tags && tags.models && tags.models[0]) s.model = tags.models[0].name;
        }
      }
      s.title = s.model ? `Ollama · ${s.model}` : 'Ollama';
      s.cwd = s.cwd || '';
      s.ollamaUp = !!ps;
      s.version++;
    });
    return false;
  },
};
