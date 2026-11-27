// Light/dark theme. index.html sets <html data-theme> before first paint; this
// wires the header toggle. With no saved choice, the system setting is followed
// live. The choice is a per-browser convenience, so browser storage is enough.
const KEY = "kdbdocs.theme";
type Theme = "light" | "dark";

function saved(): Theme | null {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

export function mountThemeToggle(button: HTMLButtonElement) {
  const system = matchMedia("(prefers-color-scheme: dark)");
  const apply = (theme: Theme) => {
    document.documentElement.dataset.theme = theme;
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.title =
      theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  };
  apply(saved() ?? (system.matches ? "dark" : "light"));
  system.addEventListener("change", () => {
    if (!saved()) apply(system.matches ? "dark" : "light");
  });
  button.onclick = () => {
    const next: Theme =
      document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* storage blocked: the choice lasts until reload */
    }
    apply(next);
  };
}
