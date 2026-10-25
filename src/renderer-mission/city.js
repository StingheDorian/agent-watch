// Agent City: every agent as a glowing tower on a perspective grid.
//   height  = tokens used today        lit windows = current CPU load
//   a light runs up towers that are working; a beacon on top shows status
//   (red blink = needs you). Idle agents stand as faint ghosts
//   in the back row. Click a tower to open that agent.
// Also here: the ring gauges.

const City = (() => {
  const canvas = $('cityCanvas');
  const TAU = Math.PI * 2;
  let towers = [];
  let hover = null;
  let skyline = null; // distant silhouette, generated once per size
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  function hash(a, b, c) {
    const x = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
    return x - Math.floor(x);
  }

  function seedOf(id) {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return Math.abs(h % 1000) / 7;
  }

  function colorFor(s) {
    if (s.status.key === 'attention') return '#d4421f';
    if (s.status.key === 'idle' || s.status.key === 'stalled') return '#a9a59d';
    return agentOf(s.agent).color;
  }

  function pickSessions() {
    const sessions = state.snap.sessions.filter((s) => s.agent !== 'folders');
    const live = (s) => ACTIVE.includes(s.status.key) || (telOf(s.id) || {}).running;
    const rank = { attention: 0, working: 1, finished: 2 };
    const front = sessions.filter(live).sort((a, b) => (rank[a.status.key] ?? 3) - (rank[b.status.key] ?? 3)).slice(0, 7);
    const back = sessions.filter((s) => !live(s)).sort((a, b) => b.lastActivity - a.lastActivity).slice(0, 9);
    return { front, back };
  }

  function drawGround(ctx, w, h, horizon, now) {
    // horizon glow
    const g = ctx.createLinearGradient(0, horizon - 60, 0, horizon + 30);
    g.addColorStop(0, 'rgba(11,11,11,0)');
    g.addColorStop(0.7, 'rgba(11,11,11,0.04)');
    g.addColorStop(1, 'rgba(11,11,11,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, horizon - 60, w, 90);

    // distant skyline silhouette
    if (!skyline || skyline.w !== w) {
      skyline = { w, blocks: [] };
      for (let x = 0; x < w; ) {
        const bw = 8 + hash(x, 1, 2) * 26;
        skyline.blocks.push({ x, w: bw, h: 8 + hash(x, 3, 4) ** 2 * 60 });
        x += bw + hash(x, 5, 6) * 6;
      }
    }
    ctx.fillStyle = 'rgba(11,11,11,0.06)';
    for (const b of skyline.blocks) ctx.fillRect(b.x, horizon - b.h, b.w, b.h);

    // perspective floor grid
    const vx = w / 2;
    ctx.strokeStyle = 'rgba(11,11,11,0.09)';
    ctx.lineWidth = 1;
    for (let i = -14; i <= 14; i++) {
      ctx.beginPath();
      ctx.moveTo(vx + i * 14, horizon);
      ctx.lineTo(vx + i * (w / 7), h);
      ctx.stroke();
    }
    const scroll = reduced ? 0 : (now / 2600) % 1;
    for (let k = 0; k < 12; k++) {
      const f = (k + scroll) / 12;
      const y = horizon + (h - horizon) * f * f;
      ctx.strokeStyle = `rgba(11,11,11,${0.03 + f * 0.1})`;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  }

  function drawTower(ctx, t, now) {
    const { x, base, tw, th, color, s } = t;
    const d = tw * 0.42; // side depth
    const lift = d * 0.5;
    const top = base - th;
    const working = s.status.key === 'working';
    const ghost = t.ghost;
    const A = ghost ? 0.35 : 1;

    // pool of light on the floor
    const pool = ctx.createRadialGradient(x, base + 4, 0, x, base + 4, tw * 1.6);
    pool.addColorStop(0, `rgba(11,11,11,${0.1 * A})`);
    pool.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = pool;
    ctx.fillRect(x - tw * 1.8, base - 10, tw * 3.6, 30);

    // reflection
    const ref = ctx.createLinearGradient(0, base, 0, base + th * 0.4);
    ref.addColorStop(0, rgba(color, 0.08 * A));
    ref.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = ref;
    ctx.fillRect(x - tw / 2, base + 2, tw, th * 0.4);

    // side face
    ctx.beginPath();
    ctx.moveTo(x + tw / 2, base);
    ctx.lineTo(x + tw / 2 + d, base - lift);
    ctx.lineTo(x + tw / 2 + d, top - lift);
    ctx.lineTo(x + tw / 2, top);
    ctx.closePath();
    ctx.fillStyle = rgba(color, 0.14 * A);
    ctx.fill();

    // top face
    ctx.beginPath();
    ctx.moveTo(x - tw / 2, top);
    ctx.lineTo(x + tw / 2, top);
    ctx.lineTo(x + tw / 2 + d, top - lift);
    ctx.lineTo(x - tw / 2 + d, top - lift);
    ctx.closePath();
    ctx.fillStyle = rgba(color, 0.28 * A);
    ctx.fill();

    // front face
    const fg = ctx.createLinearGradient(0, top, 0, base);
    fg.addColorStop(0, `rgba(255,255,255,${A})`);
    fg.addColorStop(1, `rgba(255,255,255,${A})`);
    ctx.fillStyle = fg;
    ctx.fillRect(x - tw / 2, top, tw, th);

    // windows: lit share follows CPU load (plus a little life when working)
    const tel = telOf(s.id);
    const load = tel && tel.running ? Math.min(1, 0.15 + tel.cpu / 25) : working ? 0.35 : ghost ? 0.06 : 0.18;
    const cols = Math.max(2, Math.floor((tw - 6) / 6));
    const rows = Math.max(1, Math.floor((th - 8) / 7));
    const flick = working && !reduced ? Math.floor(now / 400) : 0;
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const r = hash(i, j, t.seed + (hash(i, j, 9) < 0.15 ? flick : 0));
        if (r > load) continue;
        ctx.fillStyle = rgba(color, (0.55 + r * 0.45) * A);
        ctx.fillRect(x - tw / 2 + 4 + i * 6, top + 5 + j * 7, 3, 3);
      }
    }

    // light running up the facade while working
    if (working && !reduced) {
      const p = (now / 1400 + t.seed) % 1;
      const sy = base - p * th;
      const sg = ctx.createLinearGradient(0, sy - 26, 0, sy);
      sg.addColorStop(0, rgba(color, 0));
      sg.addColorStop(1, rgba(color, 0.22));
      ctx.fillStyle = sg;
      ctx.fillRect(x - tw / 2, Math.max(top, sy - 26), tw, Math.min(26, sy - top));
    }

    // glowing edges
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = 0;
    ctx.strokeStyle = rgba(color, 0.95 * A);
    ctx.lineWidth = t === hover ? 2 : 1.2;
    ctx.strokeRect(x - tw / 2 + 0.5, top + 0.5, tw - 1, th);
    ctx.beginPath();
    ctx.moveTo(x + tw / 2, top);
    ctx.lineTo(x + tw / 2 + d, top - lift);
    ctx.lineTo(x + tw / 2 + d, base - lift);
    ctx.stroke();
    ctx.restore();

    // beacon
    const k = s.status.key;
    const blink = k === 'attention' ? Math.sin(now / 120) > 0 : k === 'working' ? Math.sin(now / 500) > -0.3 : true;
    if (blink && !ghost) {
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 0;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x + d / 2, top - lift / 2 - 6, k === 'attention' ? 4 : 2.6, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  }

  function layout(w, h, horizon) {
    const { front, back } = pickSessions();
    const maxTok = Math.max(1, ...[...front, ...back].map((s) => (telOf(s.id) || {}).tokensToday || 0));
    const out = [];
    const place = (list, row) => {
      const n = list.length;
      if (!n) return;
      const ghost = row === 'back';
      const span = ghost ? w * 0.86 : w * 0.78;
      const base = ghost ? horizon + 8 : horizon + (h - horizon) * 0.62;
      const maxH = ghost ? (horizon - 30) * 0.55 : base - 26;
      const tw = ghost ? 18 : Math.min(54, Math.max(30, (span / n) * 0.42));
      list.forEach((s, i) => {
        const tok = (telOf(s.id) || {}).tokensToday || 0;
        const f = Math.log10(1 + tok) / Math.log10(1 + maxTok);
        const x = w / 2 - span / 2 + (span / n) * (i + 0.5);
        out.push({ s, x, base, tw, th: Math.max(ghost ? 14 : 30, maxH * (0.18 + 0.82 * f)), color: colorFor(s), ghost, seed: seedOf(s.id) });
      });
    };
    place(back, 'back');
    place(front, 'front');
    return out;
  }

  function draw(now) {
    const { ctx, w, h } = fit(canvas);
    if (!w || !h) return;
    const horizon = Math.round(h * 0.42);
    drawGround(ctx, w, h, horizon, now);
    towers = layout(w, h, horizon);
    for (const t of towers) drawTower(ctx, t, now);

    // labels under front towers, never wider than the gap between towers
    ctx.textAlign = 'center';
    const frontCount = towers.filter((t) => !t.ghost).length || 1;
    const labelMax = Math.min(160, (w * 0.78) / frontCount - 14);
    for (const t of towers) {
      if (t.ghost && t !== hover) continue;
      let title = t.s.title;
      ctx.font = '11.5px "Segoe UI Variable Text", "Segoe UI", sans-serif';
      while (ctx.measureText(title).width > labelMax && title.length > 4) title = title.slice(0, -2);
      if (title !== t.s.title) title += '…';
      ctx.fillStyle = 'rgba(11,11,11,0.85)';
      ctx.fillText(title, t.x, t.base + 18);
      const tel = telOf(t.s.id);
      ctx.font = '10px "Cascadia Mono", Consolas, monospace';
      ctx.fillStyle = rgba(t.color, 0.9);
      ctx.fillText(`${num(tel ? tel.tokensToday : 0)} tok${tel && tel.running ? ' · ' + tel.cpu.toFixed(1) + '%' : ''}`, t.x, t.base + 32);
    }
    if (!towers.length) {
      ctx.fillStyle = 'rgba(11,11,11,0.45)';
      ctx.font = '11px Bahnschrift, sans-serif';
      ctx.fillText('NO AGENTS YET — SUMMON ONE', w / 2, horizon + 60);
    }
    const live = towers.filter((t) => !t.ghost).length;
    $('cityNote').textContent = `${live} live · ${towers.length - live} dormant`;
  }

  function loop() {
    const busy = state.snap.sessions.some((s) => ['working', 'attention'].includes(s.status.key));
    try {
      draw(performance.now());
    } catch (err) {
      console.error('city:', err);
    }
    setTimeout(() => requestAnimationFrame(loop), busy ? 33 : 400);
  }

  function towerAt(e) {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    // front row first (drawn last, on top)
    return [...towers].reverse().find((t) => x >= t.x - t.tw / 2 - 4 && x <= t.x + t.tw / 2 + t.tw * 0.42 + 4 && y >= t.base - t.th - 16 && y <= t.base + 36);
  }

  canvas.addEventListener('mousemove', (e) => {
    hover = towerAt(e);
    canvas.style.cursor = hover ? 'pointer' : 'default';
    const tip = $('cityTip');
    if (!hover) return (tip.hidden = true);
    const s = hover.s;
    const tel = telOf(s.id);
    tip.innerHTML = `<b>${esc(s.title)}</b><span>${agentOf(s.agent).label} · ${esc(s.status.label)} · ${num(tel ? tel.tokensToday : 0)} tokens today${tel && tel.running ? ` · ${tel.cpu.toFixed(1)}% cpu · ${mb(tel.mem)}` : ''}</span>${s.action ? `<span>› ${esc(s.action.replace(/^Said: /, '').slice(0, 120))}</span>` : ''}`;
    const r = $('cityWrap').getBoundingClientRect();
    tip.style.left = Math.min(r.width - 330, e.clientX - r.left + 14) + 'px';
    tip.style.top = Math.max(4, e.clientY - r.top - 70) + 'px';
    tip.hidden = false;
  });
  canvas.addEventListener('mouseleave', () => {
    hover = null;
    $('cityTip').hidden = true;
  });
  canvas.addEventListener('click', (e) => {
    const t = towerAt(e);
    if (t) openDrawer(t.s.id);
  });

  loop();
})();

// ── ring gauges ─────────────────────────────────────────────────────────────

function gauge(canvas, frac, value, label, color) {
  const { ctx, w, h } = fit(canvas);
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(w, h) / 2 - 6;
  const a0 = Math.PI * 0.75;
  const sweep = Math.PI * 1.5;
  frac = Math.max(0, Math.min(1, frac || 0));

  // tick ring
  for (let i = 0; i <= 20; i++) {
    const a = a0 + (sweep * i) / 20;
    const long = i % 5 === 0;
    ctx.strokeStyle = i / 20 <= frac ? rgba(color, 0.7) : 'rgba(11,11,11,0.12)';
    ctx.lineWidth = long ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (R - (long ? 7 : 4)), cy + Math.sin(a) * (R - (long ? 7 : 4)));
    ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
    ctx.stroke();
  }
  // track + value arc
  ctx.lineCap = 'round';
  ctx.lineWidth = 5;
  ctx.strokeStyle = 'rgba(11,11,11,0.1)';
  ctx.beginPath();
  ctx.arc(cx, cy, R - 14, a0, a0 + sweep);
  ctx.stroke();
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 0;
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, R - 14, a0, a0 + sweep * Math.max(0.005, frac));
  ctx.stroke();
  ctx.restore();
  ctx.textAlign = 'center';
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 0;
  ctx.fillStyle = color;
  ctx.font = `${Math.round(R * 0.36)}px "Cascadia Mono", Consolas, monospace`;
  ctx.fillText(value, cx, cy + R * 0.1);
  ctx.restore();
  ctx.fillStyle = '#3a3a38';
  ctx.font = `${Math.max(9, Math.round(R * 0.2))}px Bahnschrift, sans-serif`;
  ctx.fillText(label, cx, cy + R * 0.5);
}

function renderGauges() {
  const t = state.telem;
  if (!t) return;
  gauge($('gCpu'), t.system.cpu / 100, t.system.cpu.toFixed(0) + '%', 'CPU', ACCENT);
  gauge($('gRam'), t.system.memUsed / t.system.memTotal, (t.system.memUsed / 2 ** 30).toFixed(1), 'RAM', ACCENT);
  const now = t.tpm[59] + t.tpm[58];
  const peak = Math.max(...t.tpm, 1);
  gauge($('gTok'), now / peak, num(now), 'TOKENS', INK);
  const agentsCpu = Object.values(t.sessions).reduce((n, s) => n + (s.running ? s.cpu : 0), 0);
  $('gaugeNote').textContent = `agents ${agentsCpu.toFixed(1)}% cpu`;
}

window.watch.onTelemetry(() => renderGauges());
window.addEventListener('resize', renderGauges);
