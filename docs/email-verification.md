# Email verification (6-digit code) — setup

New homeowners who sign up in the SeeWater app get a **6-digit code** by email. They can't
sign in until they enter it on the "Verify your email" screen. This works with any inbox,
including disposable ones such as Mailinator, temp-mail or 10minutemail.

## How it works

1. **Sign-up** (`POST /api/mobile/auth/signup`): the account is saved in Firestore
   (`users`) with a *pending* password. The server makes a random 6-digit code and stores
   only its hash on the user (`verification.codeHash`, expiry 15 min, 5 attempts). Then it
   emails the code.
2. **Verify** (`POST /api/mobile/auth/verify-email`): the right code activates the password,
   sets `emailVerified: true` and signs the user in.
3. **Sign-in before verifying**: refused with `EMAIL_NOT_VERIFIED`. The app opens the code
   screen and a fresh code is sent (at most once a minute). **Resend code** works the same.

### About "Email/Password" in the Firebase console

Turning on **Authentication → Sign-in method → Email/Password** in Firebase does not send
SeeWater codes, and you don't need it for homeowners (you can leave it on — the admin
site uses Firebase sign-in). Firebase's own emails only contain a *link*; they can't carry
a 6-digit code. SeeWater's codes are sent by the SeeWater server through the Gmail
account below.

### Why not Firebase's own "email verification"?

Firebase Authentication's built-in verification email only contains a **link**, never a
code, and it only works for Firebase Auth accounts. SeeWater homeowners sign in through
the SeeWater server. So Firebase (Firestore) stores the account and the code, and the
server sends the email through an SMTP mailbox.

## Setup: send the emails from a Gmail account (free, about 5 minutes)

Gmail can send about 500 emails a day, which is plenty for sign-ups.

1. Use or create a Gmail account for SeeWater (for example `seewater.app@gmail.com`).
2. Turn on 2-Step Verification: <https://myaccount.google.com/security> → **2-Step
   Verification** → On. App passwords need it.
3. Create an App Password: <https://myaccount.google.com/apppasswords> → name it
   `SeeWater server` → **Create**. Copy the 16-letter password (spaces don't matter).
4. Add these lines to `website/server/.env`:

   ```env
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USER=seewater.app@gmail.com
   SMTP_PASS=abcd efgh ijkl mnop
   ```

   `SMTP_PASS` is the App Password, **not** your normal Gmail password (spaces are fine).
   The email always shows **SeeWater** as the sender name, from the Gmail address.
5. Restart the server (`npm run dev` in `website/server`). The terminal shows
   `[mail] Email ready: sending as SeeWater <…>`. If it says `Email login FAILED`, the
   App Password or address is wrong.
6. Send yourself a test: `npm run test-email -- yourname@yopmail.com`, then open
   <https://yopmail.com> → type `yourname` → the email "123456 is your SeeWater
   verification code" should be there (refresh after ~10 s).
7. On Vercel (once the server is deployed): Project → **Settings → Environment Variables**,
   add the same five variables, then redeploy.

Without these settings, a development server prints the code in its terminal
(`──── [dev mail — NOT sent …] to …`) instead of sending it, and the app's verify screen
shows "Email sending isn't set up yet". A production server (`NODE_ENV=production`)
answers "Email delivery is not configured" instead.

## Test it with a disposable inbox

1. Pick any Yopmail name, for example `seewater-test-123@yopmail.com` (or Mailinator).
2. In the app, tap **Create account** and sign up with that address.
3. Open <https://yopmail.com>, type `seewater-test-123`, and open the SeeWater email.
   Yopmail doesn't refresh by itself: press the refresh button after ~10 seconds.
4. Type it in the app. You're signed in, and the account shows in Admin → Users.

If no email arrives:

| Symptom | Fix |
|---|---|
| Server log says `Invalid login` / `535` | Wrong App Password, or 2-Step Verification is off. Make a new App Password. |
| App says "Email delivery is not configured" | `SMTP_HOST` is missing in the environment (on Vercel: add it and redeploy). |
| Email lands in Spam (Gmail/Outlook inboxes) | Normal for a new sender. Mark it "Not spam" once. |
| Yopmail shows nothing | Press Yopmail's refresh button; check the server terminal for `[mail] sending … failed`. Yopmail occasionally delays Gmail mail by a minute; Mailinator is an alternative. |
| App says "We couldn't send the email right now" | The server terminal shows the reason after `[mail]` (usually the App Password). |
| "This code has expired" | Codes last 15 minutes or 5 wrong tries. Tap **Resend code**. |

## Other mail services

Any SMTP service works with the same five variables. For example **Brevo** (free, 300/day):
`SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, user and password from Brevo → SMTP & API,
and `MAIL_FROM=you@yourdomain` set to a sender verified in Brevo.

## Existing accounts

Accounts made before verification was turned back on (for example `faye@seewater.com`)
are already marked verified, so they sign in as before.
