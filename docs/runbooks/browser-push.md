# Browser push notifications

Operator notes for browser push of work-queue items (ADR-0058).

## Switch it on

1. Generate a VAPID key pair once per deployment and keep the private key with the other API
   secrets (never in git):

   ```sh
   node -e "const e=require('crypto').createECDH('prime256v1');e.generateKeys();console.log('VAPID_PUBLIC_KEY='+e.getPublicKey('base64url')+'\nVAPID_PRIVATE_KEY='+e.getPrivateKey('base64url'))"
   ```

2. Set on the API: `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`
   (`mailto:ops@your-domain` or an `https:` contact URL). All three or none; the API refuses to
   start with a partial or mismatched pair.
3. Keep `PUSH_SENDER=true` (default) on at least one API process; `PUSH_POLL_MS` (default 5000)
   is how often it looks for pending deliveries. Every process may run it (leased claims).
4. The worker's outbox relay must be on (`RELAY_DATABASE_URL`): it plans the deliveries.
5. Browsers need the app over https (or `http://localhost`) for service workers and push.

With no keys, the home page's "Notify me in this browser" says notifications are not set up and
`POST /v1/me/push-subscriptions` answers 503 `push_not_configured`.

## What is sent, and to whom

- Only to a person who is an active member and has the item in their own work queue when the
  sender runs; the creator of a task is never asked to review it.
- Generic text ("A task needs your review in Acme.") and a link to the item. No titles or other
  content. The payload is encrypted to the browser; the push service sees only ciphertext.

## Checking it

```sql
-- As the owner role, for one tenant: what was planned and what happened.
SELECT status, reason, count(*) FROM push_deliveries
 WHERE tenant_id = '<tenant id>' AND created_at > now() - interval '1 day'
 GROUP BY 1, 2 ORDER BY 3 DESC;
```

- `skipped / not actionable by the subscriber`: expected for everyone who asked for the kind
  but may not act on that item.
- `failed / HTTP 4xx|5xx` or a network reason: the push service refused or was unreachable; not
  retried (the item stays in the queue).
- A 404/410 from the push service removes the subscription; the person opts in again from the
  home page.
- Sender errors are logged as `push delivery not processed` / `push sender pass failed`;
  planning errors in the worker as `push not planned`.

## Rotating the keys

Replace all three variables and restart the API. Existing browser subscriptions were made with
the old public key: the push service rejects them (they are then removed on 404/410), and the
home page re-subscribes a browser with the new key the next time the person saves. Tell people to
open the home page and save once.

## Turning it off

Unset the three variables and restart: nothing is sent, pending deliveries are skipped
(`push is not configured`) or expire after an hour. Existing subscriptions stay until people turn
them off or a later 404/410 removes them; to forget them all, `DELETE FROM push_subscriptions`
as the owner role.
