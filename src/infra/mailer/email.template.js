// One responsive, escaped layout for every e-mail, styled like the website:
// cream page, white card with a thick ink border and hard "pop" shadow, lime/pink accents,
// Bricolage Grotesque headlines. Inline styles + tables only, so it survives Gmail and Outlook.
// box-shadow and web fonts are progressive: clients that drop them still get the border and a
// bold system font.

export const THEME = {
  ink: '#0b0b0f',
  cream: '#fffaf3',
  lime: '#c6f432',
  limeSoft: '#effbc8',
  bubble: '#ff8fc7',
  bubbleSoft: '#ffe6f2',
  red: '#e02424',
  muted: '#6b7280',
  faint: '#9ca3af',
  line: '#e5e7eb',
};
const T = THEME;
const DISPLAY = "'Bricolage Grotesque','Arial Black','Helvetica Neue',Arial,sans-serif";
const BODY = "Inter,'Helvetica Neue',Helvetica,Arial,sans-serif";

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** "Monday, 15 December 2026 at 14:30 WIB" */
export function formatWib(date) {
  return `${new Date(date).toLocaleString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta',
  })} WIB`;
}

const safeUrl = (url) => (/^https?:\/\//i.test(String(url ?? '')) ? esc(url) : null);
const siteUrl = () => safeUrl(process.env.FRONTEND_URL);

/** Ink pill button with a lime pop shadow (the site's primary button). */
export function button(label, url) {
  const href = safeUrl(url);
  if (!href) return '';
  return `<table cellpadding="0" cellspacing="0" role="presentation" class="btn" style="margin:8px 0 4px;"><tr>
    <td style="border-radius:999px;background:${T.ink};border:2px solid ${T.ink};box-shadow:4px 4px 0 0 ${T.lime};">
      <a href="${href}" target="_blank" style="display:inline-block;padding:13px 28px;font-family:${BODY};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;">${esc(label)} &rarr;</a>
    </td>
  </tr></table>`;
}

/** Pink sticker (uppercase tag, like the site's .sticker). */
export function sticker(text, bg = T.bubble) {
  return `<span style="display:inline-block;padding:4px 11px;border:2px solid ${T.ink};border-radius:999px;background:${bg};font-family:${BODY};font-size:11px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:${T.ink};">${esc(text)}</span>`;
}

/**
 * Page shell shared by every e-mail.
 * @param {{ title: string, preheader?: string, body: string }} p
 */
export function layout({ title, preheader, body }) {
  const home = siteUrl();
  const wordmark = `<span style="font-family:${DISPLAY};font-size:24px;font-weight:800;letter-spacing:-0.5px;color:${T.ink};">spill<span style="color:${T.red};">the</span>bill</span>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light only" />
  <meta name="supported-color-schemes" content="light" />
  <title>${esc(title)} · Spill the Bill</title>
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:wght@800&family=Inter:wght@400;600;700;800&display=swap" rel="stylesheet" />
  <style>
    @media only screen and (max-width: 600px) {
      .wrap { padding: 20px 12px !important; }
      .inner { padding: 26px 22px 24px !important; }
      .head { padding: 18px 22px !important; }
      .h1 { font-size: 26px !important; }
      .btn, .btn td, .btn a { display: block !important; width: 100% !important; text-align: center !important; box-sizing: border-box; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background:${T.cream};-webkit-text-size-adjust:100%;">
  <span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;max-height:0;overflow:hidden;mso-hide:all;">${esc(preheader ?? '')}</span>
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:${T.cream};">
    <tr><td align="center" class="wrap" style="padding:36px 16px;">
      <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="max-width:560px;">
        <tr><td style="padding:0 4px 14px;">
          ${home ? `<a href="${home}" target="_blank" style="text-decoration:none;">${wordmark}</a>` : wordmark}
        </td></tr>
        <tr><td style="background:#ffffff;border:2px solid ${T.ink};border-radius:24px;box-shadow:6px 6px 0 0 ${T.ink};overflow:hidden;">
          <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
            <tr><td class="head" style="background:${T.lime};border-bottom:2px solid ${T.ink};padding:16px 32px;border-radius:22px 22px 0 0;">
              <p style="margin:0;font-family:${BODY};font-size:12px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:${T.ink};">${esc(title)}</p>
            </td></tr>
            <tr><td class="inner" style="padding:32px 32px 30px;font-family:${BODY};color:${T.ink};">${body}</td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:22px 6px 0;font-family:${BODY};font-size:12px;line-height:1.6;color:${T.muted};">
          <p style="margin:0 0 4px;"><strong style="color:${T.ink};">Spill the Bill</strong> · Preloved, passed on. Every payment is held until the buyer gets their item.</p>
          <p style="margin:0;">You’re getting this e-mail because of activity on your account.${home ? ` <a href="${home}/settings" target="_blank" style="color:${T.ink};font-weight:600;">Account settings</a>` : ''}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/**
 * @param {object} p
 * @param {string} p.title       subject-like title shown in the lime header band
 * @param {string} [p.name]      recipient first name
 * @param {string} p.headline
 * @param {string[]} [p.paragraphs]
 * @param {[string, string][]} [p.details]  label/value rows
 * @param {string[]} [p.steps]   numbered "what happens next"
 * @param {{label: string, url: string}} [p.button]
 * @param {string} [p.note]      small note under the button
 * @param {string} [p.tag]       sticker above the headline (e.g. order code)
 */
export function actionEmailHtml(p) {
  const parts = [];
  if (p.tag) parts.push(`<p style="margin:0 0 14px;">${sticker(p.tag)}</p>`);
  if (p.name) parts.push(`<p style="margin:0 0 6px;font-size:15px;color:${T.muted};">Hi ${esc(p.name)},</p>`);
  parts.push(`<h1 class="h1" style="margin:0 0 16px;font-family:${DISPLAY};font-size:30px;font-weight:800;line-height:1.1;letter-spacing:-0.5px;color:${T.ink};">${esc(p.headline)}</h1>`);
  for (const para of p.paragraphs ?? []) {
    parts.push(`<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#374151;">${esc(para)}</p>`);
  }
  if (p.details?.length) {
    parts.push(`<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:6px 0 22px;background:${T.cream};border:2px solid ${T.ink};border-radius:16px;">
      ${p.details.map(([k, v], i) => `<tr>
        <td style="padding:12px 16px;${i ? `border-top:1px dashed ${T.line};` : ''}font-size:11px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:${T.muted};width:38%;vertical-align:top;">${esc(k)}</td>
        <td style="padding:12px 16px;${i ? `border-top:1px dashed ${T.line};` : ''}font-size:14px;font-weight:700;color:${T.ink};vertical-align:top;">${esc(v)}</td>
      </tr>`).join('')}
    </table>`);
  }
  if (p.steps?.length) {
    parts.push(`<p style="margin:0 0 10px;font-size:11px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:${T.muted};">What happens next</p>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 20px;">
      ${p.steps.map((s, i) => `<tr>
        <td width="34" valign="top" style="padding:0 0 10px;"><span style="display:inline-block;width:22px;height:22px;line-height:20px;border:2px solid ${T.ink};border-radius:999px;background:${T.lime};font-size:11px;font-weight:800;text-align:center;color:${T.ink};">${i + 1}</span></td>
        <td valign="top" style="padding:2px 0 10px;font-size:14px;line-height:1.6;color:#374151;">${esc(s)}</td>
      </tr>`).join('')}
    </table>`);
  }
  if (p.button) parts.push(button(p.button.label, p.button.url));
  if (p.note) {
    parts.push(`<p style="margin:22px 0 0;padding:12px 14px;background:${T.bubbleSoft};border-radius:12px;font-size:13px;line-height:1.55;color:${T.ink};">${esc(p.note)}</p>`);
  }
  return layout({ title: p.title, preheader: p.paragraphs?.[0] ?? p.headline, body: parts.join('\n') });
}

export function actionEmailText(p) {
  const lines = [];
  if (p.name) lines.push(`Hi ${p.name},`, '');
  if (p.tag) lines.push(p.tag);
  lines.push(p.headline, '');
  for (const para of p.paragraphs ?? []) lines.push(para, '');
  for (const [k, v] of p.details ?? []) lines.push(`${k}: ${v}`);
  if (p.details?.length) lines.push('');
  if (p.steps?.length) {
    lines.push('What happens next:');
    p.steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
    lines.push('');
  }
  if (p.button?.url) lines.push(`${p.button.label}: ${p.button.url}`, '');
  if (p.note) lines.push(p.note, '');
  lines.push('— Spill the Bill');
  return lines.join('\n');
}
