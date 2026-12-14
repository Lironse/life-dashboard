# Life Dashboard: phone-only version

This folder is the dashboard without a server. Everything is saved on your phone
(in the browser's storage), and after the first visit it works offline.

## What's different from the server version

- **Bank balance:** tap the card and type it in from the Discount app (no automatic login).
- **Salary:** typed in under Money → Salary → Settings (no bank deposits to scan).
- **Transactions:** not shown.
- **Meal photos:** sent straight from the phone to Claude. Add your Anthropic API key once
  (tap 📷, or Home → Backup & settings). The key stays on the phone and isn't in backups.
- **Backup:** Home → Backup & settings → *Save backup* downloads a JSON file. *Restore* loads one.
  Your data lives only on this phone, so save a backup now and then. Clearing Safari/Chrome
  website data, or deleting the home-screen app, deletes it.

## Hosting

These are plain static files (no build step). Put the contents of this folder on any static host,
for example GitHub Pages, open the address on your phone once, then add it to the home screen:

- **iPhone (Safari):** Share → *Add to Home Screen*
- **Android (Chrome):** ⋮ → *Add to Home screen*

The files contain no personal data, so a public host is fine. Your numbers never leave the phone.

To try it on the computer: serve this folder with any static server and open it in a browser.
