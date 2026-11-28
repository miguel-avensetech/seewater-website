// Sends a sample SeeWater verification email, to check the SMTP settings in .env.
//
//   npm run test-email -- someone@yopmail.com
import { config } from '../src/config.js';
import { checkMailOnStartup, mailConfigured, sendMail, verificationEmail } from '../src/services/mailer.js';

const to = process.argv[2];
if (!to || !to.includes('@')) {
  console.error('Usage: npm run test-email -- someone@yopmail.com');
  process.exit(1);
}
if (!mailConfigured()) {
  console.error('Email is not set up: add SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASS to website/server/.env (see website/docs/email-verification.md).');
  process.exit(1);
}
await checkMailOnStartup();
try {
  await sendMail({ to, ...verificationEmail('SeeWater test', '123456') });
  console.log(`Sent a test code (123456) to ${to} via ${config.smtp.host}. Check the inbox (and Spam).`);
  process.exit(0);
} catch (err) {
  console.error(`Not sent: ${err.message}`);
  process.exit(1);
}
