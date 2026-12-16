import nodemailer from 'nodemailer';
import logger from '../logger/index.js';
import { config } from '../../config/index.js';
import { otpCopy, otpEmailHtml, otpEmailText } from './otp.template.js';
import { actionEmailHtml, actionEmailText } from './email.template.js';

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});


const FROM = process.env.SMTP_FROM || `"Spill the Bill" <${process.env.SMTP_USER}>`;
const REPLY_TO = process.env.SMTP_USER;

export async function sendMail({ to, subject, html, text }) {
  try {
    const info = await transporter.sendMail({
      from: FROM,
      replyTo: REPLY_TO,
      to,
      subject,
      text: text || '',
      html,
      headers: {
        // Transactional mail (codes, orders): no "Precedence: bulk", which pushes mail to Promotions/spam.
        'List-Unsubscribe': `<mailto:${REPLY_TO}?subject=unsubscribe>`,
      },
    });
    logger.info({ messageId: info.messageId, to }, 'Email sent');
    return info;
  } catch (err) {
    logger.error({ err, to }, 'Failed to send email');
    throw err;
  }
}

/** purpose: 'register' (confirm a new account) | 'reset' (forgot password). */
export async function sendOtpEmail({ to, code, purpose = 'reset' }) {
  try {
    await sendMail({
      to,
      subject: `${otpCopy(purpose).subject} - Spill the Bill`,
      html: otpEmailHtml(code, { purpose }),
      text: otpEmailText(code, { purpose }),
    });
    logger.info({ to }, 'OTP email sent');
  } catch (err) {
    logger.error({ err, to }, 'Failed to send OTP email');
    throw err;
  }
}

/**
 * Generic marketplace e-mail (see email.template.js for the fields).
 * Never throws — a failed e-mail must not break the action that triggered it.
 */
export async function sendActionEmail({ to, subject, ...content }) {
  if (!to) return null;
  try {
    return await sendMail({
      to,
      subject: `${subject} - Spill the Bill`,
      html: actionEmailHtml({ title: subject, ...content }),
      text: actionEmailText({ title: subject, ...content }),
    });
  } catch {
    return null;
  }
}

export default transporter;
