# Sample plan: notification service refactor

Goal: decouple email notifications and add webhook delivery, tested together.

Whole-plan check: `npm test`

## 1. Refactor the email formatter

- Deliver: the formatter builds messages from templates instead of string concatenation.
- Files: `src/email/formatter.js`, `tests/email_test.js`
- Check: `node --test tests/email_test.js`
- Difficulty: routine

## 2. Add the webhook dispatcher

- Deliver: a dispatcher that signs each payload and retries failed deliveries with backoff.
- Files: `src/webhooks/`, `tests/webhook_test.js`
- Check: `node --test tests/webhook_test.js`
- Difficulty: hard (payload signing is security-sensitive)

## 3. Document both channels

- Deliver: one page explaining how to configure email and webhook notifications.
- Files: `docs/notifications.md`
- Check: the page has an "Email" section and a "Webhook" section, and every setting it names exists in the code.
- Difficulty: lookup
- Needs: items 1 and 2
