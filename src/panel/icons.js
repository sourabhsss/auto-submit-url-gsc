// A few line icons, drawn for this panel (stroke only, 24×24 grid). Status is
// never shown with an icon; these are only for small controls.

// Each icon is a list of [tag, attributes] built with DOM calls (no HTML strings).
const path = (d) => ['path', { d }];
const circle = (cx, cy, r) => ['circle', { cx, cy, r }];
const P = {
  sliders: [path('M4 7h9M17 7h3M4 17h3M11 17h9'), circle(15, 7, 2), circle(9, 17, 2)],
  chevron: [path('m7 10 5 5 5-5')],
  back: [path('M19 12H5M11 6l-6 6 6 6')],
  close: [path('M6 6l12 12M18 6 6 18')],
  search: [circle(11, 11, 6), path('m20 20-4.5-4.5')],
  refresh: [path('M20 12a8 8 0 1 1-2.34-5.66'), path('M20 4v5h-5')],
  download: [path('M12 4v11M7 10l5 5 5-5M5 20h14')],
  plus: [path('M12 5v14M5 12h14')],
  external: [path('M14 5h5v5M19 5l-8 8'), path('M18 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4')],
};

const NS = 'http://www.w3.org/2000/svg';

export function icon(name, cls = '') {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `ic ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of P[name] || []) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}
