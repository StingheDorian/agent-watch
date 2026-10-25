// The colony: every agent session as an ink organism on one living canvas.
// Busy ones are large and drift to the centre; idle ones are small dormant
// seeds circling the edge. Sessions in the same project are joined by faint
// ink threads. New steps fly in as droplets and feed their organism.

const Colony = (() => {
  const TAU = Math.PI * 2;
  const view = document.getElementById('colony');
  const canvas = document.getElementById('colonyCanvas');
  const labels = document.getElementById('colonyLabels');
  const ctx = canvas.getContext('2d');
  const nodes = new Map();
  const ACTIVE = new Set(['working', 'attention', 'finished']);
  const SIZE = { attention: 118, working: 108, finished: 74, stalled: 20, idle: 16 };
  let visible = false;
  let pick = () => {};
  let w = 0;
  let h = 0;
  let hover = null;

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    w = view.clientWidth;
    h = view.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function isActive(n) {
    return ACTIVE.has(n.s.status.key);
  }

  function sync(sessions) {
    if (!w) resize();
    const seen = new Set();
    for (const s of sessions) {
      seen.add(s.id);
      let n = nodes.get(s.id);
      if (!n) {
        const a = Math.random() * TAU;
        const d = 80 + Math.random() * Math.min(w, h) * 0.3;
        n = { id: s.id, x: w / 2 + Math.cos(a) * d, y: h / 2 + Math.sin(a) * d, vx: 0, vy: 0, S: 10, s, steps: s.toolTotal, orbit: a };
        n.o = Orb.create(ctx, () => ({
          mode: n.s.status.key,
          energy: n.s.status.key === 'working' ? 0.55 : 0.2,
          mass: n.s.turnSteps,
          progress: n.s.status.key === 'finished' ? { done: true } : ['working', 'attention'].includes(n.s.status.key) ? { spin: true } : null,
        }));
        n.label = document.createElement('div');
        n.label.className = 'cl';
        labels.appendChild(n.label);
        nodes.set(s.id, n);
      } else {
        if (s.toolTotal > n.steps) feed(n, Math.min(4, s.toolTotal - n.steps));
        if (s.status.key === 'finished' && n.s.status.key !== 'finished' && visible) {
          const r = view.getBoundingClientRect();
          Backdrop.pulse(r.left + n.x, r.top + n.y, 'finished');
        }
      }
      n.steps = s.toolTotal;
      n.s = s;
    }
    for (const [id, n] of nodes) {
      if (!seen.has(id)) {
        n.label.remove();
        nodes.delete(id);
      }
    }
    relabel();
  }

  function clockText(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const p = (x) => String(x).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
  }

  function relabel() {
    const now = Date.now();
    for (const n of nodes.values()) {
      const s = n.s;
      const k = s.status.key;
      const word = { working: 'working', attention: 'needs you', finished: 'complete', stalled: 'dormant', idle: 'dormant' }[k];
      const time = k === 'working' || k === 'attention' ? ' ' + clockText(now - (s.turnStartedAt || now)) : '';
      const agent = (AGENTS[s.agent] || { label: s.agent }).label;
      n.label.className = `cl ${k} ${isActive(n) ? 'big' : 'seed'}`;
      n.label.innerHTML = `<b>${esc(s.title)}</b><span>${esc(agent)}${s.project ? ' · ' + esc(s.project) : ''} · <i>${word}${time}</i></span>`;
    }
    view.classList.toggle('empty', nodes.size === 0);
  }

  function feed(n, count) {
    if (!visible) return;
    const r = view.getBoundingClientRect();
    for (let i = 0; i < count; i++) {
      setTimeout(() => {
        // Droplets arrive from a random point on the edge of the window.
        const side = Math.floor(Math.random() * 4);
        const x = side === 0 ? 0 : side === 1 ? window.innerWidth : Math.random() * window.innerWidth;
        const y = side === 2 ? r.top : side === 3 ? window.innerHeight : Math.random() * window.innerHeight;
        Backdrop.feed(x, y, () => ({ x: r.left + n.x, y: r.top + n.y }), () => (n.o.swell = Math.min(0.25, n.o.swell + 0.07)), 4);
      }, i * 260);
    }
  }

  // Soft physics: active organisms gather at the centre, seeds orbit the rim,
  // and nobody overlaps (labels included).
  function step() {
    const list = [...nodes.values()];
    const cx = w / 2;
    const cy = h / 2 - 10;
    const rim = Math.min(w, h) * 0.4;
    for (const n of list) {
      const target = SIZE[n.s.status.key] || 16;
      n.S += (target - n.S) * 0.05;
      const dx = n.x - cx;
      const dy = n.y - cy;
      const d = Math.hypot(dx, dy) || 1;
      const want = isActive(n) ? 0 : rim;
      const pull = (want - d) * (isActive(n) ? 0.0012 : 0.004);
      n.vx += (dx / d) * pull;
      n.vy += (dy / d) * pull;
      if (!isActive(n)) {
        // Seeds drift slowly around the rim.
        n.vx += (-dy / d) * 0.012;
        n.vy += (dx / d) * 0.012;
      }
    }
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const min = a.S * 0.95 + b.S * 0.95 + (isActive(a) && isActive(b) ? 60 : 34);
        if (d < min) {
          const push = (min - d) * 0.02;
          a.vx -= (dx / d) * push;
          a.vy -= (dy / d) * push;
          b.vx += (dx / d) * push;
          b.vy += (dy / d) * push;
        }
      }
    }
    for (const n of list) {
      n.vx *= 0.88;
      n.vy *= 0.88;
      n.x = Math.max(n.S + 20, Math.min(w - n.S - 20, n.x + n.vx));
      n.y = Math.max(n.S + 20, Math.min(h - n.S - 60, n.y + n.vy));
    }
  }

  // Mycelium: faint wavering ink threads between sessions of the same project.
  function threads(now) {
    const list = [...nodes.values()].filter((n) => n.s.cwd);
    ctx.lineWidth = 1;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.s.cwd.toLowerCase() !== b.s.cwd.toLowerCase()) continue;
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const nx = -(b.y - a.y);
        const ny = b.x - a.x;
        const len = Math.hypot(nx, ny) || 1;
        const bend = Math.sin(now / 1800 + i + j) * 0.18;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.quadraticCurveTo(mx + (nx / len) * len * bend, my + (ny / len) * len * bend, b.x, b.y);
        ctx.strokeStyle = isActive(a) || isActive(b) ? 'rgba(10,10,10,0.16)' : 'rgba(10,10,10,0.07)';
        ctx.stroke();
      }
    }
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (!visible || document.hidden) return;
    if (view.clientWidth !== w || view.clientHeight !== h) resize();
    step();
    ctx.clearRect(0, 0, w, h);
    threads(now);
    const r = view.getBoundingClientRect();
    const pointer = { x: Orb.pointer.x - r.left, y: Orb.pointer.y - r.top };
    const order = [...nodes.values()].sort((a, b) => a.S - b.S);
    for (const n of order) {
      n.o.small = !isActive(n);
      n.o.ring = isActive(n);
      Orb.paint(n.o, n.x, n.y, n.S, now, pointer);
      const below = isActive(n) ? n.S * 0.95 : n.S * 0.6 + 6;
      n.label.style.transform = `translate(${n.x}px, ${n.y + below}px) translateX(-50%)`;
      n.label.classList.toggle('hover', n === hover);
    }
  }

  function hit(e) {
    const r = view.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    let best = null;
    let bestD = Infinity;
    for (const n of nodes.values()) {
      const d = Math.hypot(n.x - x, n.y - y);
      const reach = isActive(n) ? n.S * 0.7 : 26;
      if (d < reach && d < bestD) {
        best = n;
        bestD = d;
      }
    }
    return best;
  }

  canvas.addEventListener('mousemove', (e) => {
    hover = hit(e);
    canvas.style.cursor = hover ? 'pointer' : 'default';
  });
  canvas.addEventListener('click', (e) => {
    const n = hit(e);
    if (n) pick(n.id);
  });
  window.addEventListener('resize', resize);
  setInterval(() => visible && relabel(), 1000);
  requestAnimationFrame(frame);

  return {
    sync,
    show(on) {
      visible = on;
      view.hidden = !on;
      if (on) resize();
    },
    onPick(fn) {
      pick = fn;
    },
  };
})();
