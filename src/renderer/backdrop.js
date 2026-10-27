// Ink-on-paper backdrop: drifting ink haze, ripples when a task finishes, and
// the "feeding" droplets that travel from the agent's steps into the orb.

const Backdrop = (() => {
  const canvas = document.getElementById('backdrop');
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let w = 0;
  let h = 0;
  let mood = 'idle';
  let haze = [];
  let ripples = [];
  let drops = [];
  let last = 0;

  const ACCENT = { attention: [214, 64, 43], finished: [20, 20, 20], working: [10, 10, 10], idle: [10, 10, 10] };

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    haze = Array.from({ length: 7 }, (_, i) => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: 180 + Math.random() * 320,
      vx: (Math.random() - 0.5) * 6,
      vy: (Math.random() - 0.5) * 4,
      a: 0.018 + Math.random() * 0.025,
      seed: i * 1.7,
    }));
  }

  function frame(now) {
    requestAnimationFrame(frame);
    if (document.hidden || now - last < 16) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;

    const theme = document.documentElement.dataset.theme;
    const dark = theme === 'dark' || theme === 'system-dark' || theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches;
    ctx.fillStyle = dark ? '#15191f' : '#f6f5f1';
    ctx.fillRect(0, 0, w, h);

    // Slow ink haze, like diluted ink settling in water.
    for (const b of haze) {
      if (!reduced) {
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        if (b.x < -b.r) b.x = w + b.r;
        if (b.x > w + b.r) b.x = -b.r;
        if (b.y < -b.r) b.y = h + b.r;
        if (b.y > h + b.r) b.y = -b.r;
      }
      const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, b.r);
      const k = mood === 'attention' ? '120,40,30' : '20,20,20';
      g.addColorStop(0, `rgba(${k},${b.a})`);
      g.addColorStop(1, `rgba(${k},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(b.x - b.r, b.y - b.r, b.r * 2, b.r * 2);
    }

    ripples = ripples.filter((r) => r.t < 1);
    for (const r of ripples) {
      r.t += dt / 2.2;
      const e = 1 - (1 - r.t) ** 3;
      for (let k = 0; k < 3; k++) {
        ctx.beginPath();
        ctx.arc(r.x, r.y, e * Math.max(w, h) * (0.5 + k * 0.12), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${r.rgb.join(',')},${0.22 * (1 - r.t) / (k + 1)})`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    // Feeding droplets: curved flight with a fading ink trail.
    drops = drops.filter((d) => !d.done);
    for (const d of drops) {
      d.t += dt / d.dur;
      if (d.t >= 1) {
        d.done = true;
        if (d.onArrive) d.onArrive();
        continue;
      }
      const tgt = d.target();
      d.trail.push(point(d, tgt, d.t));
      if (d.trail.length > 18) d.trail.shift();
      for (let i = 1; i < d.trail.length; i++) {
        const p0 = d.trail[i - 1];
        const p1 = d.trail[i];
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.strokeStyle = `rgba(10,10,10,${(i / d.trail.length) * 0.35})`;
        ctx.lineWidth = d.size * (i / d.trail.length);
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      const p = d.trail[d.trail.length - 1];
      ctx.beginPath();
      ctx.arc(p.x, p.y, d.size * (1 - d.t * 0.4), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(8,8,8,0.92)';
      ctx.fill();
    }
  }

  // Quadratic curve that bows sideways, eased so the drop accelerates in.
  function point(d, tgt, t) {
    const e = t * t * (3 - 2 * t);
    const cx = (d.x + tgt.x) / 2 + d.bow;
    const cy = Math.min(d.y, tgt.y) - 60;
    const u = 1 - e;
    return { x: u * u * d.x + 2 * u * e * cx + e * e * tgt.x, y: u * u * d.y + 2 * u * e * cy + e * e * tgt.y };
  }

  window.addEventListener('resize', resize);
  resize();
  requestAnimationFrame(frame);

  return {
    setMood(m) {
      mood = m;
    },
    pulse(x = w / 2, y = h / 2, m = 'finished') {
      if (!reduced) ripples.push({ x, y, t: 0, rgb: ACCENT[m] || ACCENT.finished });
    },
    // Sends an ink droplet from (x, y) to wherever target() points; target is
    // a function so the drop follows the orb even if the page scrolls.
    feed(x, y, target, onArrive, size = 3.5) {
      if (reduced) return onArrive && onArrive();
      drops.push({ x, y, target, onArrive, size, t: 0, dur: 0.9 + Math.random() * 0.5, bow: (Math.random() - 0.5) * 220, trail: [] });
    },
  };
})();
