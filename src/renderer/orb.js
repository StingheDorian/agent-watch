// The ink organism: a living mass of black ink the agent "feeds" with every
// step. It swells when fed, sheds smoke while working, reaches its tendrils
// toward the cursor, and can be circled by a logogram-like ring whose ink
// thickens as the task progresses (thick = elapsed, grey wash = likely finish
// window, blot = median estimate).
//
// Orb.attach() gives an organism its own canvas; Orb.create() + Orb.paint()
// let the colony draw many organisms on one shared canvas.

const Orb = (() => {
  const orbs = new Set();
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const TAU = Math.PI * 2;
  const TOP = -Math.PI / 2;
  const AGENT_INK = {
    claude: '180,83,42',
    codex: '42,111,99',
    copilot: '75,63,143',
    ollama: '61,90,128',
  };

  const MODES = {
    working: { speed: 0.6, amp: 0.07, smoke: 1, tendrils: 1 },
    attention: { speed: 1, amp: 0.05, smoke: 0.5, tendrils: 1, pulse: true },
    finished: { speed: 0.12, amp: 0.025, smoke: 0.1, tendrils: 0.4 },
    stalled: { speed: 0.06, amp: 0.02, smoke: 0, tendrils: 0.2 },
    idle: { speed: 0.04, amp: 0.012, smoke: 0, tendrils: 0.15 },
  };

  // Cheap smooth noise from layered sines.
  function n1(x, s) {
    return Math.sin(x * 1.3 + s) * 0.5 + Math.sin(x * 2.9 - s * 1.7) * 0.3 + Math.sin(x * 5.1 + s * 0.6) * 0.2;
  }

  function angleDiff(a, b) {
    return Math.atan2(Math.sin(a - b), Math.cos(a - b));
  }

  function blobPath(ctx, cx, cy, r, amp, t, seed) {
    ctx.beginPath();
    for (let i = 0; i <= 120; i++) {
      const a = (i / 120) * TAU;
      const k = Math.sin(3 * a + t * 1.3 + seed) * 0.5 + Math.sin(5 * a - t + seed * 2) * 0.3 + Math.sin(7 * a + t * 0.7) * 0.15;
      const rr = r * (1 + amp * k);
      i ? ctx.lineTo(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr) : ctx.moveTo(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
    }
    ctx.closePath();
  }

  function create(ctx, get, { small = false, ring = true } = {}) {
    return { ctx, get, small, ring, amp: 0, frac: 0, swell: 0, reach: 0, motes: [], seed: Math.random() * 10, clock: Math.random() * 100 };
  }

  // Draws organism `o` centred at (cx, cy) inside a box of half-size S.
  // `pointer` is the cursor position in the same coordinates, if any.
  function paint(o, cx, cy, S, now, pointer) {
    const { ctx } = o;
    const s = o.get() || { mode: 'idle' };
    const m = MODES[s.mode] || MODES.idle;
    const energy = Math.min(1, s.energy || 0);
    o.clock += reduced ? 0 : (m.speed * (1 + energy)) / 60;
    o.amp += (m.amp * (1 + energy * 0.7) - o.amp) * 0.05;
    o.swell *= 0.94; // feeding bump decays
    const t = o.clock;
    const accent = AGENT_INK[s.agent] || '10,10,10';

    // Mass grows with how much the agent has fed it this task.
    const mass = Math.min(1, Math.log2(1 + (s.mass || 0)) / 6);
    let R = S * (o.small ? 0.5 : 0.2 + mass * 0.1) * (1 + o.swell);
    if (m.pulse && !reduced) R *= 1 + 0.05 * Math.sin(now / 230);

    // Curiosity: tendrils lean toward a nearby cursor.
    let reachAngle = 0;
    let reachTarget = 0;
    if (pointer && !o.small) {
      const dx = pointer.x - cx;
      const dy = pointer.y - cy;
      const d = Math.hypot(dx, dy);
      reachAngle = Math.atan2(dy, dx);
      reachTarget = Math.max(0, 1 - (d - R) / (S * 2.2));
    }
    o.reach += (reachTarget - o.reach) * 0.06;

    if (!o.small) {
      tendrils(o, cx, cy, R, t, m, accent, reachAngle);
      smoke(o, cx, cy, R, m, energy, accent);
    }

    // Body: stacked translucent layers read as wet, deep ink.
    for (let k = 3; k >= 0; k--) {
      blobPath(ctx, cx, cy, R * (1 + k * 0.06), o.amp * (1 + k * 0.5), t - k * 0.3, k * 1.3);
      ctx.fillStyle = `rgba(${accent},${k === 0 ? 0.95 : 0.12})`;
      ctx.fill();
    }
    // A thin sheen so it reads as a sphere, not a hole.
    const g = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.45, 0, cx - R * 0.35, cy - R * 0.45, R * 0.7);
    g.addColorStop(0, 'rgba(255,255,255,0.22)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    blobPath(ctx, cx, cy, R, o.amp, t, 0);
    ctx.fillStyle = g;
    ctx.fill();

    // The agent initial lives inside the alien core; the body itself carries
    // the agent's color so spheres are recognizable even without labels.
    const initial = String(s.agent || '?').slice(0, 1).toUpperCase();
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${Math.max(8, Math.min(19, R * 0.72))}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(0,0,0,0.3)';
    ctx.strokeText(initial, cx, cy + R * 0.03);
    ctx.fillStyle = 'rgba(255,255,255,0.96)';
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = Math.max(2, R * 0.16);
    ctx.fillText(initial, cx, cy + R * 0.03);
    ctx.restore();

    if (!o.small && o.ring) logogram(o, s.progress, cx, cy, S, t, now, accent);
    return R;
  }

  function tendrils(o, cx, cy, R, t, m, accent, reachAngle) {
    const { ctx } = o;
    const count = 7;
    for (let i = 0; i < count; i++) {
      const base = (i / count) * TAU + Math.sin(t * 0.2 + i) * 0.3;
      // Tendrils facing the cursor stretch and curl toward it.
      const facing = o.reach * Math.max(0, Math.cos(angleDiff(base, reachAngle)));
      const len = R * (0.25 + 0.55 * m.tendrils * (0.5 + 0.5 * Math.sin(t * 0.8 + i * 2.1)) + facing * 1.4);
      ctx.beginPath();
      let x = cx + Math.cos(base) * R * 0.92;
      let y = cy + Math.sin(base) * R * 0.92;
      ctx.moveTo(x, y);
      const steps = 14;
      for (let j = 1; j <= steps; j++) {
        const f = j / steps;
        let a = base + n1(f * 3 + t * 0.6, i) * 0.6 * f;
        a += angleDiff(reachAngle, a) * facing * f * 0.8;
        x = cx + Math.cos(a) * (R * 0.92 + len * f);
        y = cy + Math.sin(a) * (R * 0.92 + len * f);
        ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(${accent},${0.55 + facing * 0.35})`;
      ctx.lineWidth = 2.2 + facing * 1.2;
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  function smoke(o, cx, cy, R, m, energy, accent) {
    const { ctx } = o;
    if (!reduced && Math.random() < m.smoke * (0.25 + energy * 0.5)) {
      o.motes.push({ a: Math.random() * TAU, d: R, v: 6 + Math.random() * 14, r: 1 + Math.random() * 2.5, life: 1 });
    }
    o.motes = o.motes.filter((p) => p.life > 0);
    for (const p of o.motes) {
      p.d += p.v / 60;
      p.a += 0.002;
      p.life -= 1 / 150;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(p.a) * p.d, cy + Math.sin(p.a) * p.d, p.r * (1.6 - p.life), 0, TAU);
      ctx.fillStyle = `rgba(${accent},${0.35 * p.life})`;
      ctx.fill();
    }
  }

  // Circular ink stroke with organic, uneven thickness; reads like an alien
  // logogram. Elapsed portion is heavy ink, the rest a hairline.
  function logogram(o, p, cx, cy, S, t, now, accent) {
    const { ctx } = o;
    const r = S * 0.82;
    let lit = 0;
    let bandFrom = 2;
    let mid = null;
    if (p && p.done) lit = 1;
    else if (p && p.frac != null) {
      o.frac += (Math.min(p.frac, 1) - o.frac) * 0.06;
      lit = o.frac;
      bandFrom = p.low;
      mid = p.mid;
    }
    const spin = p && p.spin && !reduced ? (now / 2600) % 1 : -1;

    const N = Math.max(60, Math.round(S * 1.6));
    for (let i = 0; i < N; i++) {
      const f = i / N;
      const a = TOP + f * TAU;
      const wob = n1(f * 14, o.seed) * 0.5 + 0.5;
      let width;
      let alpha;
      if (f < lit) {
        width = 2.5 + wob * 5.5;
        alpha = 0.92;
      } else if (f >= bandFrom) {
        width = 1.5 + wob * 3;
        alpha = 0.22;
      } else {
        width = 0.8;
        alpha = 0.35;
      }
      if (spin >= 0) {
        const d = (f - spin + 1) % 1;
        if (d > 0.82) {
          width = 1 + (d - 0.82) * 30;
          alpha = 0.8;
        }
      }
      const rr = r + n1(f * 9 + t * 0.15, o.seed + 3) * 2.5;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, width / 2, 0, TAU);
      ctx.fillStyle = `rgba(${accent},${alpha})`;
      ctx.fill();
    }

    // Ink splatter where the ring is "being written" right now.
    if (lit > 0 && lit < 1) {
      const a = TOP + lit * TAU;
      for (let k = 0; k < 5; k++) {
        const jitter = n1(k * 3.3 + t * 2, k) * 10;
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * (r + jitter), cy + Math.sin(a) * (r + jitter), 1.2 + (k % 3), 0, TAU);
        ctx.fillStyle = `rgba(${accent},${0.5 - k * 0.08})`;
        ctx.fill();
      }
    }

    if (mid != null) {
      const a = TOP + Math.min(mid, 1) * TAU;
      const x = cx + Math.cos(a) * (r + 14);
      const y = cy + Math.sin(a) * (r + 14);
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, TAU);
      ctx.fillStyle = `rgba(${accent},0.9)`;
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * (r + 4), cy + Math.sin(a) * (r + 4));
      ctx.lineTo(x, y);
      ctx.strokeStyle = `rgba(${accent},0.7)`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  }

  // Cursor in page coordinates, shared by every organism.
  const pointer = { x: -1e5, y: -1e5 };
  window.addEventListener('mousemove', (e) => {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
  });
  document.addEventListener('mouseleave', () => {
    pointer.x = pointer.y = -1e5;
  });

  function draw(o, now) {
    const { canvas, ctx } = o;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const r = canvas.getBoundingClientRect();
    paint(o, w / 2, h / 2, Math.min(w, h) / 2, now, { x: pointer.x - r.left, y: pointer.y - r.top });
  }

  function loop(now) {
    if (!document.hidden) for (const o of orbs) draw(o, now);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  return {
    pointer,
    create,
    paint,
    // get() returns { mode, energy: 0..1, mass: steps fed this task, progress?: { frac, mid, low } | { done } | { spin } }
    attach(canvas, get, opts = {}) {
      const o = create(canvas.getContext('2d'), get, opts);
      o.canvas = canvas;
      orbs.add(o);
      return {
        detach: () => orbs.delete(o),
        // Called when a droplet lands: a brief swell, like it swallowed something.
        feed: (amount = 0.08) => (o.swell = Math.min(0.25, o.swell + amount)),
        center: () => {
          const r = canvas.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
      };
    },
  };
})();
