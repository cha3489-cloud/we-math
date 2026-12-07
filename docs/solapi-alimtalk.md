# SOLAPI Kakao AlimTalk adapter (daily report)

Status: **implemented, disabled by default.** Without every gate below, `parent-message-dispatch`
keeps using the network-free `dry_run` provider and never contacts SOLAPI.

## What is sent

Only one approved Kakao template is supported. It is mapped from internal outbox template
`daily_report`, version `1`:

- Template name: `수업리포트 등록 안내`
- Variables (exact): `#{학생명}`, `#{수업일}`, `#{button-url-01}`
- Button: `수업 리포트 확인하기`, URL pattern `https://#{button-url-01}`
- `#{button-url-01}` is always `sequencemath.co.kr/report/#access=<share token>`. It has no scheme
  and is validated against that exact host/path/token shape. A userinfo part, port, percent-encoding,
  protocol-relative form, another host, or a second `https://` is rejected.

Variables come only from canonical database fields: `students.name`, `session_checkins.lesson_date`,
and a guardian share token issued at claim time. They are never parsed from the free-form body. The
full student name goes into the template, as the owner approved. It is never logged.

Each request posts one `ATA` message to `POST https://api.solapi.com/messages/v4/send-many/detail`
with `strict: true`, `showMessageList: true` and `kakaoOptions.disableSms: true`. There is no
SMS/LMS fallback.

## Server-side configuration (names only, never commit values)

Edge Function secrets for `parent-message-dispatch`:

| Name | Meaning |
| --- | --- |
| `PARENT_MESSAGE_PROVIDER` | must be `kakao_alimtalk` (unset = `dry_run`) |
| `SOLAPI_LIVE_ENABLED` | must be exactly `true` |
| `SOLAPI_API_KEY` | SOLAPI REST API key |
| `SOLAPI_API_SECRET` | SOLAPI REST API secret (HMAC-SHA256 signing only) |
| `SOLAPI_PF_ID` | Kakao channel (PF) id registered in SOLAPI |
| `SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID` | SOLAPI template id of the approved `수업리포트 등록 안내` template |
| `SOLAPI_SENDER_NUMBER` | registered sender number |
| `SOLAPI_RECIPIENT_ALLOWLIST` | comma-separated guardian mobile numbers allowed during the initial rollout |
| `SOLAPI_REPORT_BASE_URL` | must be exactly `https://sequencemath.co.kr/report/` |

Edge Function secret for `solapi-webhook`:

| Name | Meaning |
| --- | --- |
| `SOLAPI_WEBHOOK_SECRET` | webhook signing secret; without it the endpoint answers 503 |

If any gate is missing, the dispatcher answers 503 with a fixed code such as
`solapi_live_disabled` or `solapi_allowlist_invalid`, and it claims nothing and fetches nothing.
Errors and logs never contain values.

## Selection: what the live dispatcher claims

`service_claim_solapi_daily_reports` (service role only) claims a row only when all of these hold:
it is a queued `daily_report`, it uses internal template `daily_report` v1, that template is approved
at the same version, its approved revision and body hash still match, it has a canonical student
name and lesson date, and its frozen recipient is on the allowlist. A fresh guardian share token is
issued in the same transaction (`issued_via = 'dispatcher'`). Existing admin shares are never revoked.

All other queued rows are left **queued, unclaimed and unmodified**. That covers attendance and
makeup messages, other template codes or versions, and recipients not on the allowlist. They stay
available to their own provider path (today the `dry_run` dispatcher). Enabling live delivery never
turns them into failures. They wait until the gate that excludes them is lifted. To see what is still
waiting, query `parent_messages` by `status = 'queued'` and `message_type` from the admin side. No
phone or name diagnostics are emitted.

## Outcomes and manual reconciliation

SOLAPI has no verified idempotency key (`customFields.ref` is correlation only). Therefore:

| Provider result | Outbox result |
| --- | --- |
| 2xx with exactly one `messageList[].messageId` and no failed message | provider id persisted with `sent`; only then reported as sent |
| 2xx with `failedMessageList` | `failed` (`solapi_<code>`) |
| 400 / other 4xx | `failed` (`http_4xx`), terminal |
| 429 whose error body proves nothing was accepted | `retryable` (re-claimed later; the unsent dispatcher token is revoked) |
| 2xx without a messageId, every 5xx, network error, timeout, lost response | `failed` + `failure_code = 'manual_reconcile'`, never retried |
| accepted but the database did not record it | `manual_reconcile` (best effort immediately, otherwise when the live lease expires), never retried |

A `manual_reconcile` message appears in the existing manual follow-up queue. Before contacting the
guardian, check the SOLAPI console for message `customFields.ref = <message id>`. Never resend
automatically.

## Delivery receipts

`solapi-webhook` parses `X-Solapi-Signature: t=<unix seconds>,v1=<signature>` and verifies `v1` as
`HMAC-SHA256(key = lowercase hex SHA1(secret), "<t>." + raw body bytes)`. It uses a
constant-time comparison and a ±5 minute window. Receipts go to `service_record_solapi_receipt`,
which is duplicate-safe and never regresses a terminal attempt (`recorded`, `duplicate`,
`ignored_terminal`, `unmatched`). Status `4000` means delivered, `2000`/`3000` mean pending (ignored),
and any other code means failed.

If a signed receipt arrives before the provider message ID has been committed locally, it is
temporarily `unmatched` and the webhook returns 500 so SOLAPI retries it. Once the acceptance record
is committed, the retry is correlated normally; duplicate and out-of-order terminal receipts remain
idempotent.

The signature header format and payload fields (`messageId`, `statusCode`) follow SOLAPI's official
webhook documentation. Keep `SOLAPI_WEBHOOK_SECRET` unset until the endpoint is deployed and the
registered SINGLE-REPORT webhook can be verified end to end with the allowlisted test recipient.

## Activation sequence

1. Review and merge. Apply migration `20261211000000_solapi_alimtalk_adapter.sql` through the
   reviewed migration workflow.
2. Deploy `parent-message-dispatch` and `solapi-webhook` through the operations workflow. Both stay
   inert: dry-run and webhook 503.
3. In SOLAPI, confirm that the `수업리포트 등록 안내` template is approved with exactly the copy, variables
   and button above.
4. Set the secrets by NAME (values entered only in the Supabase dashboard or CLI prompt, never in
   files): `SOLAPI_API_KEY`, `SOLAPI_API_SECRET` (already created), `SOLAPI_PF_ID`,
   `SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID`, `SOLAPI_SENDER_NUMBER`, `SOLAPI_REPORT_BASE_URL`, and a
   `SOLAPI_RECIPIENT_ALLOWLIST` that holds only the owner's own test guardian number.
5. Confirm the webhook header contract, then set `SOLAPI_WEBHOOK_SECRET` and register the webhook URL.
6. Publish one daily report for the allowlisted test guardian. Set `PARENT_MESSAGE_PROVIDER=kakao_alimtalk`
   and `SOLAPI_LIVE_ENABLED=true`, run one dispatch, and verify `sent`, then `delivered`.
7. Widen `SOLAPI_RECIPIENT_ALLOWLIST` gradually.

## Rollback

Set `SOLAPI_LIVE_ENABLED` to anything other than `true`, or unset `PARENT_MESSAGE_PROVIDER`. The next
run claims nothing live. Outstanding live leases become `manual_reconcile` instead of being sent
again by the dry-run path.
