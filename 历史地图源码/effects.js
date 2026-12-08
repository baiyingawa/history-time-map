'use strict';

// Screen-space symbols only. Event coordinates anchor the artwork and do not
// reconstruct troop movements, confrontations, or historical travel routes.
window.AtlasEffects = (() => {
  const tau = Math.PI * 2;
  const paper = '#fbf7e9';
  const gold = '#cd9470';
  const ink = '#344548';
  const clamp = value => Math.max(0, Math.min(1, value));
  const ease = value => {
    const t = clamp(value);
    return t * t * (3 - 2 * t);
  };
  const lerp = (from, to, progress) => from + (to - from) * progress;
  const fade = (t, lead = 0.13, tail = 0.26) => ease(t / lead) * (1 - ease((t - 1 + tail) / tail));
  const rider = new Path2D(
    'M-9 1Q-10-2-7-3Q-5-4-2-2L2-2Q4-3 5-6L7-9 7-11 9-9 12-7 12-5 9-5 7-6Q8-3 7 0L5 2Q0 5-6 4Q-9 4-9 1Z '
    + 'M-8-1Q-11-4-13-2L-14 2Q-12 0-9 1Z M-2-1-4-3-3-6-1-8 3-7 5-5 4-4 1-5 0-2 2 1 0 2Z '
    + 'M0-8A2.1 2.1 0 1 1 4.2-8A2.1 2.1 0 1 1 0-8Z',
  );
  const strides = [
    new Path2D('M-7 2-10 6-13 7 M-5 3-5 6-4 9 M4 2 7 4 10 4 M5 1 5 5 8 7'),
    new Path2D('M-7 2-5 6-2 7 M-6 3-9 7-10 9 M4 2 5 7 7 8 M5 1 8 3 10 2'),
    new Path2D('M-7 2-8 7-6 9 M-5 3-3 7-1 7 M4 2 8 6 11 6 M5 1 4 6 5 9'),
  ];

  function disk(ctx, x, y, radius) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, tau);
    ctx.fill();
  }

  function ring(ctx, x, y, radius, opacity, color, dash = []) {
    ctx.save();
    ctx.globalAlpha *= opacity;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, tau);
    ctx.stroke();
    ctx.restore();
  }

  function diamond(ctx, x, y, radius, fill, stroke) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = fill;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.4;
    ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
    ctx.strokeRect(-radius, -radius, radius * 2, radius * 2);
    ctx.restore();
  }

  function grain(index, salt) {
    const value = Math.sin(index * 91.27 + salt * 49.87) * 17341.419;
    return value - Math.floor(value);
  }

  function burst(ctx, progress, { seed, color }, radius = 55, count = 35) {
    const t = clamp(progress);
    if (progress <= 0 || t >= 1) return;
    const expansion = 1 - (1 - t) ** 2;
    const opacity = Math.sin(Math.PI * Math.min(0.5, t * 2)) * (1 - t) ** 1.25;
    ctx.save();
    for (let i = 0; i < count; i++) {
      const angle = tau * grain(i, seed + 1);
      const distance = radius * (0.35 + 0.72 * grain(i, seed + 2)) * expansion;
      const x = Math.cos(angle) * distance;
      const y = Math.sin(angle) * distance * 0.68;
      const size = 0.6 + 1.7 * grain(i, seed + 3);
      ctx.globalAlpha = opacity * (0.42 + 0.58 * grain(i, seed + 4));
      ctx.fillStyle = i % 3 === 0 ? color : (i % 3 === 1 ? gold : paper);
      disk(ctx, x, y, size);
    }
    ctx.restore();
  }

  function war(ctx, t, frame) {
    const march = ease(t / 0.7);
    const fan = ease((t - 0.17) / 0.52);
    const opacity = fade(t, 0.16, 0.31);
    const bend = Math.sin(Math.PI * march);
    // An ornamental stamp of riders, all positions relative to the event mark.
    for (let i = 0; i < 32; i++) {
      const column = i % 8;
      const row = Math.floor(i / 8) - 1.5;
      const phase = t * 43 + i * 0.77;
      const wobble = 2 * grain(i, frame.seed + 7);
      const x = lerp(-112, -4, march) - column * lerp(4, 9, fan) + wobble;
      const y = row * lerp(6, 20, fan) + bend * -13 + Math.sin(phase) * 1.1 + wobble;
      ctx.save();
      ctx.globalAlpha *= opacity * (0.59 + 0.41 * grain(i, frame.seed + 10));
      ctx.translate(x, y);
      const size = 0.44 + grain(i, frame.seed + 3) * 0.16;
      ctx.scale(size, size);
      ctx.strokeStyle = paper;
      ctx.lineJoin = 'round';
      ctx.lineWidth = 1.9;
      ctx.stroke(rider);
      ctx.fillStyle = i % 4 === 0 ? frame.color : ink;
      ctx.fill(rider);
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1.25;
      ctx.stroke(strides[Math.floor(phase) % strides.length]);
      ctx.restore();
    }
    const flash = clamp((t - 0.48) / 0.42);
    ring(ctx, 0, 0, 7 + 45 * ease(flash), Math.sin(Math.PI * flash) * 0.85, frame.color, [4, 5]);
    burst(ctx, (t - 0.48) / 0.51, frame, 89, 56);
  }

  function encounter(ctx, t, frame, opposing = false) {
    const p = ease(t / 0.56);
    const rise = Math.sin(Math.PI * p);
    ctx.save();
    ctx.globalAlpha = fade(t, 0.14, 0.37);
    ring(ctx, 0, 0, 13 + 23 * p, 0.8, frame.color, [3, 4]);
    diamond(ctx, lerp(-54, -7, p), -7 - rise * 7, 4.8, paper, frame.color);
    diamond(ctx, lerp(54, 7, p), 7 + rise * 7, 4.8, paper, opposing ? '#4f756f' : frame.color);
    ctx.restore();
    burst(ctx, (t - 0.44) / 0.55, frame, opposing ? 54 : 41);
  }

  function seal(ctx, t, frame, alternates) {
    const lift = ease(t / 0.32);
    const color = alternates && t < 0.48 ? '#65566d' : frame.color;
    ctx.save();
    ctx.globalAlpha = fade(t, 0.12, 0.3);
    ctx.translate(0, -17 + 12 * lift);
    ctx.fillStyle = paper;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.fillRect(-12, -12, 24, 24);
    ctx.strokeRect(-12, -12, 24, 24);
    ctx.strokeRect(-7, -7, 14, 14);
    ctx.fillStyle = color;
    ctx.fillRect(-3, -3, 6, 6);
    ctx.restore();
    const pulse = clamp((t - 0.19) / 0.73);
    ring(ctx, 0, 0, 16 + 34 * ease(pulse), Math.sin(Math.PI * pulse), color, [4, 4]);
    burst(ctx, (t - 0.32) / 0.67, frame, 44, 28);
  }

  function capital(ctx, t, frame) {
    const { anchor, points } = frame;
    if (points.length < 2) {
      seal(ctx, t, frame, false);
      return;
    }
    const [start, end] = points;
    const x0 = (start[0] - anchor[0]) / frame.scale;
    const y0 = (start[1] - anchor[1]) / frame.scale;
    const x1 = (end[0] - anchor[0]) / frame.scale;
    const y1 = (end[1] - anchor[1]) / frame.scale;
    const span = Math.hypot(x1 - x0, y1 - y0);
    const bow = Math.min(32, span * 0.26);
    const center = [(x0 + x1) / 2, (y0 + y1) / 2 - bow];
    const progress = ease(t / 0.76);
    const trace = p => [(1 - p) ** 2 * x0 + 2 * (1 - p) * p * center[0] + p ** 2 * x1,
      (1 - p) ** 2 * y0 + 2 * (1 - p) * p * center[1] + p ** 2 * y1];
    ctx.save();
    ctx.globalAlpha = fade(t, 0.1, 0.23);
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = frame.color;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    for (let step = 1; step <= 24; step++) ctx.lineTo(...trace(progress * step / 24));
    ctx.stroke();
    ctx.setLineDash([]);
    diamond(ctx, x0, y0, 4, paper, frame.color);
    diamond(ctx, ...trace(progress), 5.5, paper, frame.color);
    if (progress > 0.8) ring(ctx, x1, y1, 8 + 17 * (t - 0.56), 0.7, frame.color);
    ctx.restore();
  }

  function uprising(ctx, t, frame) {
    for (let i = 0; i < 3; i++) {
      const p = clamp((t - i * 0.13) / 0.62);
      ring(ctx, 0, 0, 9 + 51 * ease(p), Math.sin(Math.PI * p), frame.color, [2, 4]);
    }
    burst(ctx, (t - 0.19) / 0.73, frame, 64);
  }

  const presets = Object.freeze({
    war,
    battle: (ctx, progress, frame) => encounter(ctx, progress, frame),
    contest: (ctx, progress, frame) => encounter(ctx, progress, frame, true),
    independence: (ctx, progress, frame) => seal(ctx, progress, frame, false),
    succession: (ctx, progress, frame) => seal(ctx, progress, frame, true),
    capital,
    uprising,
    // The map owns the default color crossfade, with no competing overlay.
    defect: () => {},
  });

  function draw(ctx, preset, progress, frame) {
    const renderer = presets[preset];
    if (!renderer || progress <= 0 || progress >= 1) return;
    const scale = Math.max(0.7, Math.min(frame.width / 850, 1.35));
    ctx.save();
    ctx.translate(...frame.anchor);
    ctx.scale(scale, scale);
    renderer(ctx, progress, { ...frame, scale });
    ctx.restore();
  }

  return Object.freeze({ draw });
})();
