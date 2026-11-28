import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { HttpError } from '../lib/errors.js';

let transport = null;

export const mailConfigured = () => Boolean(config.smtp.host && config.smtp.user && config.smtp.pass);

// Sender shown in the inbox: always "SeeWater". With Gmail the address must be the
// SMTP_USER account itself (Gmail rewrites any other address).
function fromAddress() {
  const fromEnv = /<([^>]+)>/.exec(config.smtp.from)?.[1] ?? (config.smtp.from.includes('@') ? config.smtp.from.trim() : '');
  const gmail = /@gmail\.com$/i.test(config.smtp.user);
  return { name: 'SeeWater', address: gmail || !fromEnv ? config.smtp.user : fromEnv };
}

function getTransport() {
  if (!mailConfigured()) return null;
  transport ||= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.port === 465,
    auth: { user: config.smtp.user, pass: config.smtp.pass.replace(/\s+/g, '') }, // Gmail app passwords are shown with spaces
  });
  return transport;
}

/** Logs at start-up whether email works, so a missing/wrong setting is visible at once. */
export async function checkMailOnStartup() {
  if (config.env === 'test') return;
  const t = getTransport();
  if (!t) {
    console.warn('[mail] Email is NOT set up (SMTP_HOST / SMTP_USER / SMTP_PASS in .env). Verification codes are printed here instead of emailed. See website/docs/email-verification.md');
    return;
  }
  try {
    await t.verify();
    console.log(`[mail] Email ready: sending as SeeWater <${fromAddress().address}> via ${config.smtp.host}`);
  } catch (err) {
    console.error(`[mail] Email login FAILED (${config.smtp.host}): ${err.message}. Check SMTP_USER / SMTP_PASS (Gmail needs an App Password).`);
  }
}

export async function sendMail({ to, subject, text, html }) {
  const t = getTransport();
  if (t) {
    try {
      await t.sendMail({ from: fromAddress(), to, subject, text, ...(html && { html }) });
    } catch (err) {
      console.error(`[mail] sending to ${to} failed: ${err.message}`);
      throw new HttpError(502, 'We couldn’t send the email right now. Please try again in a few minutes.');
    }
    return { delivered: true };
  }
  if (config.isProduction) {
    throw new HttpError(503, 'Email delivery is not configured on the server. Please contact MCWD support.');
  }
  // Development only: no SMTP configured, so print the message for the developer.
  if (config.env !== 'test') {
    console.log(`\n──── [dev mail — NOT sent, email is not set up] to ${to} ────\n${subject}\n${text}\n────────────────────────────\n`);
  }
  return { delivered: false };
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function verificationEmail(name, code) {
  return {
    subject: `${code} is your SeeWater verification code`,
    text: `Hi ${name},\n\nYour SeeWater verification code is ${code}. It expires in 15 minutes.\n\nIf you did not create a SeeWater account, you can ignore this email.`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#0f172a">
  <h2 style="margin:0 0 12px;color:#0369a1">SeeWater</h2>
  <p>Hi ${escapeHtml(name)},</p>
  <p>Enter this code in the SeeWater app to verify your email:</p>
  <p style="font-size:34px;font-weight:700;letter-spacing:10px;margin:20px 0;padding:14px;text-align:center;background:#f0f9ff;border-radius:8px">${code}</p>
  <p style="color:#475569;font-size:14px">The code expires in 15 minutes. If you did not create a SeeWater account, you can ignore this email.</p>
</div>`,
  };
}
