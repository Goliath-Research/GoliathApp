import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const stylesCss = readFileSync(resolve(here, "../../../../packages/ui/src/styles.css"), "utf8");
const globalsCss = readFileSync(resolve(here, "../app/globals.css"), "utf8");

const AA = 4.5;

function srgbToLin(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relLum(hex: string): number {
  const raw = hex.trim().replace("#", "");
  const body = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
  const n = Number.parseInt(body, 16);
  return 0.2126 * srgbToLin((n >> 16) & 255) + 0.7152 * srgbToLin((n >> 8) & 255) + 0.0722 * srgbToLin(n & 255);
}

function contrastRatio(fg: string, bg: string): number {
  const a = relLum(fg);
  const b = relLum(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

function blockTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const re = /(--g-[\w-]+)\s*:\s*([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block))) tokens.set(m[1], m[2].trim());
  return tokens;
}

function rootBlock(css: string): string {
  const start = css.indexOf(":root {");
  const media = css.indexOf("@media (prefers-color-scheme: dark)");
  if (start < 0 || media < 0) throw new Error("expected :root and dark media query");
  return css.slice(start, media);
}

function darkBlock(css: string): string {
  const media = css.indexOf("@media (prefers-color-scheme: dark)");
  if (media < 0) throw new Error("expected dark media query");
  const open = css.indexOf("{", media);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}") {
      depth--;
      if (depth === 0) return css.slice(media, i + 1);
    }
  }
  throw new Error("unclosed dark media query");
}

describe("platform button & navigation tree theme contrast", () => {
  const light = blockTokens(rootBlock(stylesCss));
  const dark = blockTokens(darkBlock(stylesCss));

  it("defines cohesive hover, selected, and button accent tokens in both light and dark themes", () => {
    for (const token of [
      "--g-accent",
      "--g-accent-hover",
      "--g-accent-active",
      "--g-accent-fg",
      "--g-accent-soft",
      "--g-accent-soft-strong",
      "--g-accent-ink",
      "--g-hover",
      "--g-selected",
    ]) {
      expect(light.has(token), `light missing ${token}`).toBe(true);
      expect(dark.has(token), `dark missing ${token}`).toBe(true);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for primary and secondary button contrast in light mode", () => {
    const fg = light.get("--g-accent-fg")!;
    const ink = light.get("--g-accent-ink")!;
    expect(contrastRatio(fg, light.get("--g-accent")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(fg, light.get("--g-accent-hover")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(ink, light.get("--g-bg-elevated")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(ink, light.get("--g-accent-soft")!)).toBeGreaterThanOrEqual(AA);
  });

  it("meets WCAG AA (>= 4.5:1) for primary and secondary button contrast in dark mode", () => {
    const fg = dark.get("--g-accent-fg")!;
    const ink = dark.get("--g-accent-ink")!;
    expect(contrastRatio(fg, dark.get("--g-accent")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(fg, dark.get("--g-accent-hover")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(ink, dark.get("--g-bg-elevated")!)).toBeGreaterThanOrEqual(AA);
    expect(contrastRatio(ink, dark.get("--g-accent-soft")!)).toBeGreaterThanOrEqual(AA);
  });

  it("styles all host button variants, interactive states, form submit buttons, and active tree toggles", () => {
    expect(globalsCss).toMatch(/\.g-host-button--primary\s*\{/);
    expect(globalsCss).toMatch(/\.g-host-button--ghost\s*\{/);
    expect(globalsCss).toMatch(/\.g-host-button--small\s*\{/);
    expect(globalsCss).toMatch(/\.g-host-button:hover:not\(:disabled\)/);
    expect(globalsCss).toMatch(/\.g-host-button:focus-visible/);
    expect(globalsCss).toMatch(/\.g-portal-form button\[type="submit"\]/);
    expect(globalsCss).toMatch(/\.g-tree-editor__view-toggle \.g-host-button\.is-active\s*\{[\s\S]*background:\s*var\(--g-accent\)/);
  });

  it("sets base portal typography and preserves table-cell borders on record grid actions", () => {
    expect(globalsCss).toMatch(/html,\s*body\s*\{[\s\S]*font-family:\s*var\(--g-font\)/);
    expect(globalsCss).toMatch(/\.g-portal\s*\{[\s\S]*font-family:\s*var\(--g-font\)/);
    const rowActions = globalsCss.match(/\.g-record-grid__row-actions\s*\{[^}]*\}/);
    expect(rowActions).not.toBeNull();
    expect(rowActions![0]).not.toMatch(/display:\s*flex/);
    expect(globalsCss).toContain(".g-record-grid__row-actions button:not(.g-host-button)");
    expect(globalsCss).toContain(".g-record-editor__toolbar button:not(.g-host-button)");
  });
});
