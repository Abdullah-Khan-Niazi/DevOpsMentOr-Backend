/**
 * Brand frame for every platform email.
 *
 * The look follows the product's starfield panels: warm near-black ink, pearl type, a single signal-red
 * dot, mono wordmark. Email clients ignore CSS variables, SVG and most CSS, so this is a table layout
 * with inline styles and solid `bgcolor` fallbacks. The hex values are the theme tokens in
 * `frontend/src/styles/globals.css`, converted from oklch:
 *   ink #14140f · ink-deep #0c0c09 · ink-soft #232320 · ink-faint #3a3a35
 *   pearl #fdfcfa · text-secondary #a09f98 · text-tertiary #4e4d47 · accent-signal #d71921
 * No images are used (a localhost image cannot render in a real inbox): the stars are glyphs.
 */

export const EMAIL_TOKENS = {
  void: '#0c0c09',
  ink: '#14140f',
  inkSoft: '#232320',
  line: '#3a3a35',
  pearl: '#fdfcfa',
  body: '#d6d4cb',
  muted: '#a09f98',
  faint: '#4e4d47',
  signal: '#d71921',
} as const;

const T = EMAIL_TOKENS;
const SANS = "Geist,-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
const MONO = "'JetBrains Mono','SFMono-Regular',Menlo,Consolas,monospace";

/** Constellation strip: glyphs in two tints, set in mono so the spacing holds in every client. */
function starRow(pattern: string): string {
  const spans = [...pattern]
    .map((ch) => {
      if (ch === ' ') return '&nbsp;';
      if (ch === '*') return `<span style="color:${T.pearl};">&#10022;</span>`;
      if (ch === '+') return `<span style="color:${T.muted};">&#10022;</span>`;
      return `<span style="color:${T.faint};">&middot;</span>`;
    })
    .join('');
  return `<div style="font-family:${MONO};font-size:13px;line-height:20px;letter-spacing:6px;white-space:nowrap;overflow:hidden;text-align:center;">${spans}</div>`;
}

const STARS_TOP = starRow(' .   +  .      *   .  .    +    .   *    .   ');
const STARS_BOTTOM = starRow('  .    *    .   .   +      .   .  *   .   +  ');

export interface BrandLayoutOptions {
  appName: string;
  appUrl: string;
  /** Hidden inbox preview line. */
  preheader?: string;
}

/** Style snippets shared by template bodies so every email keeps one voice. */
export const emailStyle = {
  h1: `margin:0 0 16px 0;font-family:${SANS};font-size:22px;line-height:30px;font-weight:600;letter-spacing:-0.01em;color:${T.pearl};`,
  p: `margin:0 0 16px 0;font-family:${SANS};font-size:15px;line-height:24px;color:${T.body};`,
  small: `margin:24px 0 0 0;font-family:${MONO};font-size:12px;line-height:20px;color:${T.muted};`,
  button: `display:inline-block;padding:13px 26px;background-color:${T.pearl};color:${T.ink};font-family:${MONO};font-size:13px;line-height:18px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;text-decoration:none;border-radius:8px;`,
  code: `display:block;margin:8px 0 20px 0;padding:18px 16px;background-color:${T.void};border:1px solid ${T.line};border-radius:10px;font-family:${MONO};font-size:30px;line-height:36px;font-weight:700;letter-spacing:10px;text-align:center;color:${T.pearl};`,
  codeSmall: `display:block;margin:8px 0 20px 0;padding:12px 14px;background-color:${T.void};border:1px solid ${T.line};border-radius:8px;font-family:${MONO};font-size:14px;line-height:22px;word-break:break-all;color:${T.pearl};`,
  link: `color:${T.pearl};text-decoration:underline;`,
} as const;

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** Wraps a template body (already rendered) in the brand frame and returns a full HTML document. */
export function wrapBrandLayout(bodyHtml: string, options: BrandLayoutOptions): string {
  const appName = escapeAttr(options.appName);
  const appUrl = escapeAttr(options.appUrl);
  const preheader = options.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${T.void};">${escapeAttr(options.preheader)}</div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${appName}</title>
</head>
<body style="margin:0;padding:0;background-color:${T.void};" bgcolor="${T.void}">
${preheader}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${T.void}" style="background-color:${T.void};">
<tr><td align="center" style="padding:28px 12px 36px 12px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;table-layout:fixed;">
<tr><td style="padding:0 0 18px 0;overflow:hidden;">${STARS_TOP}</td></tr>
<tr><td style="padding:0 4px 18px 4px;font-family:${MONO};font-size:13px;line-height:18px;letter-spacing:0.2em;text-transform:uppercase;color:${T.pearl};">
<span style="color:${T.signal};">&#9679;</span>&nbsp;&nbsp;${appName}
</td></tr>
<tr><td bgcolor="${T.ink}" style="background-color:${T.ink};border:1px solid ${T.line};border-radius:14px;padding:32px 30px 28px 30px;font-family:${SANS};color:${T.body};">
${bodyHtml}
</td></tr>
<tr><td style="padding:18px 4px 0 4px;font-family:${MONO};font-size:11px;line-height:18px;color:${T.muted};">
Learn DevOps by doing, in real labs.&nbsp;<a href="${appUrl}" style="color:${T.muted};text-decoration:underline;">${appUrl.replace(/^https?:\/\//, '')}</a>
</td></tr>
<tr><td style="padding:22px 0 0 0;overflow:hidden;">${STARS_BOTTOM}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
