import { THEME as T, esc, layout } from './email.template.js';

// Same OTP flow is used to confirm a new account and to reset a password; the copy differs.
const COPY = {
  register: {
    subject: 'Confirm your email',
    title: 'Confirm your email',
    headline: 'Welcome to Spill the Bill!',
    intro: 'Enter this code to confirm your email and finish creating your account.',
  },
  reset: {
    subject: 'Reset your password',
    title: 'Password reset',
    headline: 'Reset your password',
    intro: 'Enter this code to choose a new password for your account.',
  },
};

export const otpCopy = (purpose) => COPY[purpose] ?? COPY.reset;

export function otpEmailHtml(code, { purpose = 'reset', minutes = 10 } = {}) {
  const c = otpCopy(purpose);
  const digits = String(code).split('').map((d) => `<td style="padding:0 3px;"><span style="display:inline-block;width:42px;height:54px;line-height:50px;border:2px solid ${T.ink};border-radius:12px;background:#ffffff;font-family:'SF Mono',Menlo,Consolas,monospace;font-size:28px;font-weight:800;text-align:center;color:${T.ink};">${esc(d)}</span></td>`).join('');
  const body = `
    <h1 class="h1" style="margin:0 0 12px;font-family:'Bricolage Grotesque','Arial Black','Helvetica Neue',Arial,sans-serif;font-size:30px;font-weight:800;line-height:1.1;letter-spacing:-0.5px;color:${T.ink};">${esc(c.headline)}</h1>
    <p style="margin:0 0 22px;font-size:15px;line-height:1.65;color:#374151;">${esc(c.intro)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 20px;background:${T.limeSoft};border:2px solid ${T.ink};border-radius:18px;">
      <tr><td align="center" style="padding:22px 12px 20px;">
        <p style="margin:0 0 12px;font-size:11px;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;color:${T.ink};">Your code</p>
        <table cellpadding="0" cellspacing="0" role="presentation"><tr>${digits}</tr></table>
        <p style="margin:14px 0 0;font-size:13px;font-weight:600;color:${T.muted};">Expires in ${minutes} minutes</p>
      </td></tr>
    </table>
    <p style="margin:0;padding:12px 14px;background:${T.bubbleSoft};border-radius:12px;font-size:13px;line-height:1.55;color:${T.ink};">
      <strong>Never share this code.</strong> Spill the Bill will never ask for it by chat, phone or DM. Didn’t request it? You can ignore this e-mail.
    </p>`;
  return layout({ title: c.title, preheader: `Your code is ${code}. It expires in ${minutes} minutes.`, body });
}

export function otpEmailText(code, { purpose = 'reset', minutes = 10 } = {}) {
  const c = otpCopy(purpose);
  return `${c.headline}

${c.intro}

Your code: ${code}
It expires in ${minutes} minutes.

Never share this code. Spill the Bill will never ask for it by chat, phone or DM. Didn't request it? You can ignore this e-mail.

— Spill the Bill`;
}
