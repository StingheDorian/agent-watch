// The colony: every agent session as an ink organism on one living stage.
// Working ones are large and drift to the centre; idle ones are small seeds
// circling the edge; sessions in one project are joined by faint ink threads.
//
// Watching them work:
//   - the current step is written out in ink beside the creature, letter by
//     letter, with the previous steps fading beneath it;
//   - files it edits this task float around it as small ink nodes; each new
//     edit shoots a tendril of ink to that file and makes it pulse;
//   - every step flies in as a droplet that feeds it.

const Colony = (() => {
  const TAU = Math.PI * 2;
  const view = $('colony');
  const canvas = $('colonyCanvas');
  const labels = $('colonyLabels');
  const ctx = canvas.getContext('2d');
  const nodes = new Map();
  const ACTIVE = new Set(['working', 'attention', 'finished']);
  const SIZE = { attention: 132, working: 124, finished: 76, stalled: 20, idle: 16 };
  const FLASH_MS = 1600;
  let pick = () => {};
  let w = 0;
  let h = 0;
  let hover = null;
  let collaboration = { participants: [], sessions: {}, active: false };
  let collisions = []; // [{ name, sessions: [{ id }] }] from the monitor

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    w = view.clientWidth;
    h = view.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  const isActive = (n) => ACTIVE.has(n.s.status.key);
  const isWorking = (n) => n.s.status.key === 'working' || n.s.status.key === 'attention';
  const isCollaborating = (id) => collaboration.active && Object.values(collaboration.sessions).includes(id);

  function setCollaboration(room = {}) {
    const participants = Array.isArray(room.participants) ? room.participants : [];
    const working = participants.filter((agent) => room.busy && room.busy[agent]);
    collaboration = {
      participants,
      sessions: room.sessions || {},
      working,
      active: working.length > 0,
    };
  }

  function sync(sessions) {
    if (!w) resize();
    const seen = new Set();
    const now = Date.now();
    for (const s of sessions) {
      if (s.agent === 'folders') continue;
      seen.add(s.id);
      let n = nodes.get(s.id);
      if (!n) {
        const a = Math.random() * TAU;
        const d = 80 + Math.random() * Math.min(w, h) * 0.3;
        n = { id: s.id, x: w / 2 + Math.cos(a) * d, y: h / 2 + Math.sin(a) * d, vx: 0, vy: 0, S: 10, s, steps: s.toolTotal, trail: [], typed: '', files: new Map() };
        n.o = Orb.create(ctx, () => ({
          mode: n.s.status.key,
          energy: n.s.status.key === 'working' ? 0.6 : 0.2,
          mass: n.s.turnSteps,
          collaborating: isCollaborating(n.id),
          progress: n.s.status.key === 'finished' ? { done: true } : isWorking(n) ? { spin: true } : null,
        }));
        n.label = document.createElement('div');
        n.work = document.createElement('div');
        n.work.className = 'work';
        labels.append(n.label, n.work);
        nodes.set(s.id, n);
      } else {
        if (s.toolTotal > n.steps) feed(n, Math.min(4, s.toolTotal - n.steps));
        if (s.status.key === 'finished' && n.s.status.key !== 'finished') {
          const r = view.getBoundingClientRect();
          Backdrop.pulse(r.left + n.x, r.top + n.y, 'finished');
        }
      }
      // A new task starts with a clean slate.
      if (s.turnStartedAt !== n.turn) {
        n.turn = s.turnStartedAt;
        n.trail = [];
        n.current = '';
      }
      // New step: the old one joins the fading trail.
      if (s.step && s.step !== n.current) {
        if (n.current) n.trail.unshift(n.current);
        n.trail = n.trail.slice(0, 3);
        n.current = s.step;
        n.typed = '';
      }
      // Files: a newer edit time means a fresh edit -> tendril flash.
      for (const f of s.recentFiles || []) {
        const prev = n.files.get(f.path);
        n.files.set(f.path, { ...f, flash: prev && f.last > prev.last ? now : prev ? prev.flash : 0 });
      }
      for (const p of [...n.files.keys()]) if (!(s.recentFiles || []).some((f) => f.path === p)) n.files.delete(p);
      n.steps = s.toolTotal;
      n.s = s;
    }
    for (const [id, n] of nodes) {
      if (!seen.has(id)) {
        n.label.remove();
        n.work.remove();
        nodes.delete(id);
      }
    }
    relabel();
  }

  function relabel() {
    const now = Date.now();
    for (const n of nodes.values()) {
      const s = n.s;
      const k = s.status.key;
      const word = { working: '', attention: 'needs you', finished: 'done', stalled: '', idle: '' }[k];
      const time = isWorking(n) ? clockDur(now - (s.turnStartedAt || now)) : '';
      const t = telOf(s.id);
      const usage = t && t.running ? ` · ${t.cpu.toFixed(0)}% · ${mb(t.mem)}` : '';
      n.label.className = `cl ${k} ${isActive(n) ? 'big' : 'seed'}`;
      n.label.innerHTML = `<b>${esc(s.title)}</b><span>${esc(agentOf(s.agent).label)}${word ? ' · ' + word : ''}${time ? ' · ' + time : ''}${usage}</span>`;
    }
    view.classList.toggle('empty', nodes.size === 0);
  }

  // The current step types itself out; earlier steps fade below it.
  function renderWork(n) {
    if (!isWorking(n) || !n.current) {
      n.work.hidden = true;
      return;
    }
    n.work.hidden = false;
    if (n.typed.length < n.current.length) n.typed = n.current.slice(0, n.typed.length + 2);
    const html =
      `<div class="now">${esc(n.typed)}<i class="caret"></i></div>` +
      n.trail.map((t, i) => `<div class="past" style="opacity:${0.55 - i * 0.16}">${esc(t)}</div>`).join('');
    if (n.work._html !== html) n.work.innerHTML = n.work._html = html;
  }

  function feed(n, count) {
    const r = view.getBoundingClientRect();
    for (let i = 0; i < count; i++) {
      setTimeout(() => {
        // Droplets arrive from a random point on the edge of the stage.
        const side = Math.floor(Math.random() * 4);
        const x = side === 0 ? r.left : side === 1 ? r.right : r.left + Math.random() * r.width;
        const y = side === 2 ? r.top : side === 3 ? r.bottom : r.top + Math.random() * r.height;
        Backdrop.feed(x, y, () => ({ x: r.left + n.x, y: r.top + n.y }), () => (n.o.swell = Math.min(0.25, n.o.swell + 0.07)), 4);
      }, i * 260);
    }
  }

  // Soft physics: active organisms gather in the middle, seeds orbit the rim,
  // nobody overlaps (their writing and files included).
  function step() {
    const list = [...nodes.values()];
    const cx = w * 0.46;
    const cy = h / 2 - 10;
    for (const n of list) {
      n.S += ((SIZE[n.s.status.key] || 16) - n.S) * 0.05;
      const dx = n.x - cx;
      const dy = n.y - cy;
      const d = Math.hypot(dx, dy) || 1;
      // distance to an oval hugging the stage edges, along this direction
      const rim = 1 / Math.hypot(dx / d / (w * 0.44), dy / d / (h * 0.42));
      const want = isActive(n) ? 0 : rim;
      const pull = (want - d) * (isActive(n) ? 0.0012 : 0.004);
      n.vx += (dx / d) * pull;
      n.vy += (dy / d) * pull;
      if (!isActive(n)) {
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
        // Working creatures need room for their writing on the right.
        const pad = (isWorking(a) || isWorking(b) ? 150 : 0) + (isActive(a) && isActive(b) ? 60 : 34);
        const min = a.S * 0.95 + b.S * 0.95 + pad;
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
      const right = isWorking(n) ? 240 : 20;
      n.x = Math.max(n.S + 30, Math.min(w - n.S - right, n.x + n.vx));
      n.y = Math.max(n.S + 40, Math.min(h - n.S - 70, n.y + n.vy));
    }
  }

  function threads(now) {
    // Hub chats all run in one scratch folder; that isn't a shared project.
    const list = [...nodes.values()].filter((n) => n.s.cwd && !/agent-watch[\\/]chats|[\\/]temp[\\/]/i.test(n.s.cwd));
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
        ctx.strokeStyle = isActive(a) || isActive(b) ? 'rgba(10,10,10,0.14)' : 'rgba(10,10,10,0.06)';
        ctx.stroke();
      }
    }
  }

  function collaborationThreads(now) {
    if (!collaboration.active) return;
    const involved = [...new Set(collaboration.participants.map((agent) => collaboration.sessions[agent]).filter((id) => nodes.has(id)))];
    if (involved.length < 2) return;
    ctx.save();
    ctx.lineCap = 'round';
    for (let i = 1; i < involved.length; i++) {
      const a = nodes.get(involved[i - 1]);
      const b = nodes.get(involved[i]);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distance = Math.hypot(dx, dy) || 1;
      const bend = Math.sin(now / 650 + i) * Math.min(34, distance * 0.08);
      const cx = (a.x + b.x) / 2 - (dy / distance) * bend;
      const cy = (a.y + b.y) / 2 + (dx / distance) * bend;

      // A soft green core binds the pair; two phase-shifted strands coil
      // around it, like a living DNA helix, while a bright pulse travels along.
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(cx, cy, b.x, b.y);
      ctx.strokeStyle = 'rgba(37,163,74,0.24)';
      ctx.lineWidth = 22;
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(cx, cy, b.x, b.y);
      ctx.strokeStyle = 'rgba(52,211,99,0.72)';
      ctx.lineWidth = 9;
      ctx.stroke();

      const turns = Math.max(3, Math.min(8, Math.round(distance / 90)));
      const phase = now / 260 + i * 1.4;
      const amplitude = 8;
      const strands = [0, Math.PI];
      for (let strand = 0; strand < strands.length; strand++) {
        ctx.beginPath();
        for (let sample = 0; sample <= 64; sample++) {
          const u = sample / 64;
          const oneMinus = 1 - u;
          const x = oneMinus * oneMinus * a.x + 2 * oneMinus * u * cx + u * u * b.x;
          const y = oneMinus * oneMinus * a.y + 2 * oneMinus * u * cy + u * u * b.y;
          const angle = u * turns * TAU + phase + strands[strand];
          const offset = Math.sin(angle) * amplitude;
          if (sample) ctx.lineTo(x - (dy / distance) * offset, y + (dx / distance) * offset);
          else ctx.moveTo(x - (dy / distance) * offset, y + (dx / distance) * offset);
        }
        ctx.strokeStyle = strand ? 'rgba(119,255,157,0.95)' : 'rgba(25,151,62,0.95)';
        ctx.lineWidth = 3.5;
        ctx.shadowColor = '#35cf67';
        ctx.shadowBlur = 8;
        ctx.stroke();
      }

      const pulse = (now / 1250 + i * 0.37) % 1;
      const pulseU = pulse * pulse * (3 - 2 * pulse);
      const inverse = 1 - pulseU;
      const px = inverse * inverse * a.x + 2 * inverse * pulseU * cx + pulseU * pulseU * b.x;
      const py = inverse * inverse * a.y + 2 * inverse * pulseU * cy + pulseU * pulseU * b.y;
      ctx.beginPath();
      ctx.arc(px, py, 5 + Math.sin(now / 100) * 1.2, 0, TAU);
      ctx.fillStyle = '#c5ffd4';
      ctx.shadowColor = '#35cf67';
      ctx.shadowBlur = 18;
      ctx.fill();
      ctx.shadowBlur = 0;
    }
    ctx.restore();
  }

  // Agents editing the same file: a jagged red bolt between them and a
  // throbbing red halo, so a collision is visible from across the room.
  function collisionMarks(now) {
    if (!collisions.length) return;
    const beat = 0.55 + 0.45 * Math.sin(now / 160);
    ctx.save();
    const ringed = new Set();
    for (const c of collisions) {
      const list = c.sessions.map((x) => nodes.get(x.id)).filter(Boolean);
      for (const n of list) {
        if (ringed.has(n)) continue;
        ringed.add(n);
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.S * 0.62 + beat * 6, 0, TAU);
        ctx.strokeStyle = `rgba(214,58,42,${0.35 + 0.5 * beat})`;
        ctx.lineWidth = 3;
        ctx.stroke();
      }
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1];
        const b = list[i];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const segs = Math.max(6, Math.round(d / 28));
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        for (let k = 1; k < segs; k++) {
          const u = k / segs;
          const jag = Math.sin(k * 12.9898 + Math.floor(now / 90)) * 9;
          ctx.lineTo(a.x + dx * u - (dy / d) * jag, a.y + dy * u + (dx / d) * jag);
        }
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = `rgba(214,58,42,${0.45 + 0.4 * beat})`;
        ctx.lineWidth = 2.2;
        ctx.stroke();
        ctx.font = '600 12px "Segoe UI Variable Text", "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#d63a2a';
        ctx.fillText(`⚠ ${c.name}`, (a.x + b.x) / 2, (a.y + b.y) / 2 - 12);
      }
    }
    ctx.restore();
  }

  // Files float on an arc above the creature; fresh edits get a tendril.
  function drawFiles(n, now) {
    const files = [...n.files.values()];
    if (!files.length || !isActive(n)) return;
    const R = n.S * 1.12;
    const t = now / 1000;
    files.forEach((f, i) => {
      const a = -Math.PI * 0.92 + (Math.PI * 0.84 * (i + 0.5)) / files.length + Math.sin(t * 0.4 + i) * 0.03;
      const fx = n.x + Math.cos(a) * R;
      const fy = n.y + Math.sin(a) * R;
      const age = now - (f.flash || 0);
      if (f.flash && age < FLASH_MS) {
        // the tendril: a wavering ink stroke from the body to the file
        const k = 1 - age / FLASH_MS;
        const ex = n.x + Math.cos(a) * n.S * 0.3;
        const ey = n.y + Math.sin(a) * n.S * 0.3;
        const mx = (ex + fx) / 2 + Math.sin(t * 9) * 8;
        const my = (ey + fy) / 2 + Math.cos(t * 7) * 8;
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.quadraticCurveTo(mx, my, fx, fy);
        ctx.strokeStyle = `rgba(10,10,10,${0.75 * k})`;
        ctx.lineWidth = 1 + 3 * k;
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(fx, fy, 5 + (1 - k) * 14, 0, TAU);
        ctx.strokeStyle = `rgba(10,10,10,${0.4 * k})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(fx, fy, 3 + Math.min(3, f.edits * 0.4), 0, TAU);
      ctx.fillStyle = 'rgba(10,10,10,0.85)';
      ctx.fill();
      ctx.font = '11px "Segoe UI Variable Text", "Segoe UI", sans-serif';
      ctx.textAlign = Math.cos(a) < -0.2 ? 'right' : Math.cos(a) > 0.2 ? 'left' : 'center';
      ctx.fillStyle = 'rgba(10,10,10,0.6)';
      const off = ctx.textAlign === 'right' ? -9 : ctx.textAlign === 'left' ? 9 : 0;
      ctx.fillText(f.name, fx + off, fy - (ctx.textAlign === 'center' ? 10 : -4));
    });
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (document.hidden || !view.offsetParent) return; // hidden, e.g. in a pop-out window
    if (view.clientWidth !== w || view.clientHeight !== h) resize();
    step();
    ctx.clearRect(0, 0, w, h);
    threads(now);
    collaborationThreads(now);
    collisionMarks(now);
    const r = view.getBoundingClientRect();
    const pointer = { x: Orb.pointer.x - r.left, y: Orb.pointer.y - r.top };
    const wall = Date.now();
    for (const n of [...nodes.values()].sort((a, b) => a.S - b.S)) {
      n.o.small = !isActive(n);
      n.o.ring = isActive(n);
      drawFiles(n, wall);
      ctx.globalAlpha = isActive(n) || n === hover ? 1 : 0.28;
      Orb.paint(n.o, n.x, n.y, n.S, now, pointer);
      ctx.globalAlpha = 1;
      const below = isActive(n) ? n.S * 0.95 : n.S * 0.6 + 6;
      n.label.style.transform = `translate(${n.x}px, ${n.y + below}px) translateX(-50%)`;
      n.label.classList.toggle('hover', n === hover);
      n.work.style.transform = `translate(${n.x + n.S * 0.95}px, ${n.y - 14}px)`;
      renderWork(n);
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
      const reach = isActive(n) ? n.S * 0.75 : 26;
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
  setInterval(relabel, 1000);
  requestAnimationFrame(frame);

  return {
    sync,
    setCollaboration,
    setCollisions(list) {
      collisions = Array.isArray(list) ? list : [];
    },
    onPick(fn) {
      pick = fn;
    },
  };
})();
