# Time Capsule (card style)

Private letters delivered to the sender's own email on a chosen date. There is no public feed or browse page.

## Run
1. `cp .env.example .env` and fill in SMTP settings.
2. `npm install`
3. `npm start`, then open http://localhost:3000

## Privacy model
- Letters are never listed or exposed by any route. The only read access is the confirm link, which is in the sender's email.
- Confirm and cancel links use a random token. Only its SHA-256 hash is stored.
- Unconfirmed letters are deleted after 7 days.
- The letter card is the same HTML in the email, the confirm page, and the preview.

## Known limits
- The confirm page shows the letter to anyone who has the link. Anyone with access to the sender's inbox can read it.
- Email clients may block remote artwork until the user allows images. The card still shows the song title and link.
- Handwriting uses Caveat on the site, with fallbacks in email. Clients without web fonts will show a standard script or cursive font.
- Email clients may prefetch the confirm link. Confirming is idempotent, so this is harmless.
- Delivery is by UTC calendar date.

## Before going live
- Use HTTPS and set BASE_URL to the public address.
- Set SPF, DKIM, and DMARC on the sending domain.
- Run one server process. The scheduler runs in-process, and SQLite assumes a single writer.
- Add a privacy policy.

## Not verified
Written without being run. Test create, confirm, cancel, and a delivery with the date set to tomorrow.
