// Build-time dark theme for src/style.css (a PostCSS plugin, wired in
// vite.config.mjs). After every rule that sets a colour, it inserts a twin rule
// scoped to <html data-theme="dark"> with each colour's lightness flipped and
// its hue kept. Twins use :where(), so they add no specificity, and they sit
// right after their original, so the cascade is the same in both themes.
// New colours in style.css get a dark version automatically.

const COLOR =
  /#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|(?<![\w-])white(?![\w-])/gi;
const DARK = '[data-theme="dark"]';

function parse(token) {
  if (token.toLowerCase() === "white") return [255, 255, 255, 1];
  let hex = token.slice(1);
  if (hex.length <= 4) hex = [...hex].map((c) => c + c).join("");
  const n = (i) => parseInt(hex.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), hex.length === 8 ? n(6) / 255 : 1];
}

function toHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r
      ? (g - b) / d + (g < b ? 6 : 0)
      : max === g
        ? (b - r) / d + 2
        : (r - g) / d + 4;
  return [h / 6, s, l];
}

function toRgb(h, s, l) {
  if (!s) return [l, l, l].map((v) => Math.round(v * 255));
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255));
}

const hex2 = (n) => n.toString(16).padStart(2, "0");

/** The dark-theme version of one CSS colour token (#rgb, #rrggbb, #rrggbbaa, white). */
export function darkColor(token) {
  const [r, g, b, a] = parse(token);
  const [h, , l] = toHsl(r, g, b);
  // Translucent dark colours are shadows or scrims: keep them dark, a bit stronger.
  if (a < 1 && l < 0.5)
    return `#000000${hex2(Math.round(Math.min(1, a * 1.8) * 255))}`;
  // Flip lightness into a range that avoids pure black and pure white.
  const L = 0.93 - 0.81 * l;
  // Keep the colour's chroma (not HSL saturation, which exaggerates faint
  // tints near white), a little softer on dark surfaces.
  const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
  const S = Math.min(
    1,
    (chroma * (L < 0.35 ? 0.8 : 1)) / (1 - Math.abs(2 * L - 1) || 1),
  );
  const out = toRgb(h, S, L).map(hex2).join("");
  return `#${out}${a < 1 ? hex2(Math.round(a * 255)) : ""}`;
}

function darkSelector(selector) {
  const s = selector.trim();
  if (/^:root\b/.test(s)) return s.replace(/^:root/, `:root:where(${DARK})`);
  if (/^html\b/.test(s)) return s.replace(/^html/, `html:where(${DARK})`);
  return `:where(:root${DARK}) ${s}`;
}

const inKeyframes = (node) => {
  for (let p = node.parent; p; p = p.parent)
    if (p.type === "atrule" && /keyframes$/i.test(p.name)) return true;
  return false;
};

export default function darkTheme({ only = /src[\\/]style\.css$/ } = {}) {
  return {
    postcssPlugin: "kdbdocs-dark-theme",
    Once(root) {
      if (only && !only.test(root.source?.input?.file ?? "")) return;
      const twins = new WeakSet();
      root.walkRules((rule) => {
        if (
          twins.has(rule) ||
          inKeyframes(rule) ||
          rule.selector.includes("data-theme")
        )
          return;
        const colored = rule.nodes.filter(
          (n) => n.type === "decl" && n.value.search(COLOR) >= 0,
        );
        COLOR.lastIndex = 0;
        if (!colored.length) return;
        const twin = rule.clone({ nodes: [] });
        twin.selectors = rule.selectors.map(darkSelector);
        for (const decl of colored)
          twin.append(
            decl.clone({ value: decl.value.replace(COLOR, darkColor) }),
          );
        twins.add(twin);
        rule.after(twin);
      });
      // Page background a step darker than cards, and dark native controls.
      root.append(`:root${DARK} { color-scheme: dark; background: #0f1311; }`);
    },
  };
}
darkTheme.postcss = true;
