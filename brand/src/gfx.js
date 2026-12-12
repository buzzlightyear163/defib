// DEFIB graphics: the pulse mark in glossy ceramic, ECG paper, the charge meter.
// Everything returns SVG strings. Rendered by render.py (Playwright, 2x).
let uid = 0; const id = p => `${p}${++uid}`;
const FILTERS = `<defs>
 <filter id="b6" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="6"/></filter>
 <filter id="b14" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter>
 <filter id="b30" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="30"/></filter>
 <filter id="b60" x="-80%" y="-80%" width="260%" height="260%"><feGaussianBlur stdDeviation="60"/></filter>
</defs>`;

// the logo: flat, a small rise, a deep dip, the tall spike, back down to flat
function pulsePts(cx, cy, s) {
  const P = [[1, 13.5], [8.2, 13.5], [10.4, 9.3], [13.5, 20.5], [18.4, 1.5], [21, 13.5], [29, 13.5]];
  return P.map(([x, y]) => [cx + (x - 15) * s, cy + (y - 11) * s]);
}
const pathOf = pts => "M" + pts.map(p => p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" L");

const MAT = {
  white: { top: ["#FFFFFF", "#E4EAEC"], side: ["#C9D2D6", "#8E9BA1"], shade: "#5D6B72", hi: "#FFFFFF", shadow: "#7A1A05" },
  graphite: { top: ["#3A464C", "#11171A"], side: ["#11171A", "#05080A"], shade: "#000000", hi: "#C7D6DB", shadow: "#0D1215" },
  black: { top: ["#1A1E21", "#000000"], side: ["#000000", "#000000"], shade: "#000000", hi: "#8C989D", shadow: "#0D1215" },
  red: { top: ["#FF6A45", "#E2300A"], side: ["#C8290A", "#6E1503"], shade: "#5A1002", hi: "#FFE1D6", shadow: "#8A1D05" },
  coral: { top: ["#FF9A78", "#FF4B1F"], side: ["#D9330E", "#8A1D05"], shade: "#6E1503", hi: "#FFE3D8", shadow: "#8A1D05" },
  glass: { top: ["#FFFFFF", "#DDEFEE"], side: ["#4A5A60", "#1C2428"], shade: "#000000", hi: "#FFFFFF", shadow: "#000000" }
};

// a thick stroke rendered as glossy ceramic: shadow, extrusion, face, light, shade
function ceramic(d, w, m, depth = 18, opt = {}) {
  const mk = id("m"), gt = id("g"), gs = id("s");
  const dx = opt.dx ?? .5, dy = opt.dy ?? .95;
  let s = `<defs>
   <mask id="${mk}" maskUnits="userSpaceOnUse"><path d="${d}" stroke="#fff" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round"/></mask>
   <linearGradient id="${gt}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${m.top[0]}"/><stop offset="1" stop-color="${m.top[1]}"/></linearGradient>
   <linearGradient id="${gs}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${m.side[0]}"/><stop offset="1" stop-color="${m.side[1]}"/></linearGradient>
  </defs>`;
  if (opt.shadow !== false) s += `<path d="${d}" transform="translate(${depth * dx + 18},${depth * dy + 30})" stroke="${m.shadow}" stroke-opacity="${opt.shadowOp ?? .38}" stroke-width="${w * 1.05}" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#b30)"/>`;
  for (let i = depth; i >= 1; i--) s += `<path d="${d}" transform="translate(${(i * dx).toFixed(2)},${(i * dy).toFixed(2)})" stroke="url(#${gs})" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
  s += `<path d="${d}" transform="translate(${depth * dx},${depth * dy})" stroke="${m.shade}" stroke-opacity=".35" stroke-width="${w}" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#b6)"/>`;
  s += `<g mask="url(#${mk})">
    <rect x="0" y="0" width="4000" height="4000" fill="url(#${gt})"/>
    <path d="${d}" transform="translate(${w * .16},${w * .22})" stroke="${m.shade}" stroke-opacity=".42" stroke-width="${w * .55}" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#b14)"/>
    <path d="${d}" transform="translate(${-w * .13},${-w * .17})" stroke="${m.hi}" stroke-opacity=".95" stroke-width="${w * .34}" fill="none" stroke-linecap="round" stroke-linejoin="round" filter="url(#b6)"/>
    <path d="${d}" transform="translate(${-w * .2},${-w * .26})" stroke="${m.hi}" stroke-opacity=".9" stroke-width="${w * .1}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
  </g>`;
  return s;
}

// faint ECG paper grid
function paper(W, H, col = "255,75,31", a1 = .09, a2 = .05, big = 60, small = 12) {
  let s = "";
  for (let x = 0; x <= W; x += small) s += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="rgba(${col},${x % big === 0 ? a1 : a2})"/>`;
  for (let y = 0; y <= H; y += small) s += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="rgba(${col},${y % big === 0 ? a1 : a2})"/>`;
  return s;
}

// an ECG trace for the monitor graphics: beats, a flatline, then the shock
function trace(x0, x1, base, sc, seed = 7) {
  let r = seed; const rnd = () => (r = (r * 9301 + 49297) % 233280) / 233280;
  const beat = a => [0, -2, -4, -5, -4, -2, 0, 0, 0, 0, 3, 6, -18 * a, -46 * a, -70 * a, -46 * a, -10 * a, 14 * a, 22 * a, 12 * a, 4, 0, 0, 0, 0, -3, -6, -8, -9, -8, -6, -3, -1, 0];
  const shock = [0, 0, 0, -30, -90, -150, -200, -200, -200, -200, -200, -190, -160, 40, 90, 110, 100, 70, 30].concat([...Array(40)].map((_, i) => Math.round(Math.sin(i / 2.3) * 38 * Math.exp(-i / 9))));
  const ys = []; const W = x1 - x0;
  const flatFrom = Math.round(W * .48), shockAt = Math.round(W * .7);
  while (ys.length < flatFrom) { for (let i = 0; i < 6 + rnd() * 26; i++) ys.push((rnd() - .5) * 1.2); beat(.45 + rnd() * .55).forEach(v => ys.push(v)) }
  ys.length = flatFrom;
  while (ys.length < shockAt) ys.push((rnd() - .5) * 1.0);
  const sStart = ys.length; shock.forEach(v => ys.push(v)); const sEnd = ys.length;
  while (ys.length < W) ys.push((rnd() - .5) * 1.0);
  ys.length = W;
  const pt = i => `${(x0 + i).toFixed(1)} ${(base + ys[i] * sc).toFixed(1)}`;
  let a = "M" + pt(0); for (let i = 1; i <= sStart; i++) a += " L" + pt(i);
  let b = "M" + pt(sStart); for (let i = sStart + 1; i < sEnd; i++) b += " L" + pt(i);
  let c = "M" + pt(sEnd - 1); for (let i = sEnd; i < W; i++) c += " L" + pt(i);
  return { a, b, c, flatX: x0 + flatFrom, shockX: x0 + sStart };
}
