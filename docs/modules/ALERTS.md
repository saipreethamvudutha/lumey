# Alerts by email and Slack

An agent that waits for an answer at two in the morning should not wait until somebody
opens a browser. Lumey can send an email or a Slack message when a notification stays
unread.

![The channels a super admin sets up](images/alerts.png)

## Set it up

A super admin opens **Connections → Reach people outside Lumey**. **Send me a test** sends
one message to the person who presses it, and to nobody else.

**Email.** Any SMTP server: address, encryption, user, password and sender. A password is
never sent over an unencrypted connection.

**Slack.** Make a Slack app for your workspace, then:

1. Under *OAuth & Permissions* add the bot scopes `chat:write`, `users:read` and `users:read.email`. Install the app and copy the bot token (`xoxb-`).
2. For buttons, turn on *Socket Mode* and *Interactivity*, and create an app-level token with `connections:write` (`xapp-`). Lumey opens the connection itself, so your server does not have to be reachable from the internet.

Set `LUMEY_PUBLIC_URL` if people open Lumey under another address than the one in `CORS_ORIGIN`.

Then each person chooses under **Account → Email and Slack** what they want to hear about
and how long to wait first. Nobody gets anything they did not ask for.

## What is in a message

By default only that something waits, and a link. The link opens the normal sign-in; it
carries no key. **Put the details in the message** adds the title, the question or the
command. Those words then pass through your mail server or Slack. Work with a `privacy:` label (other than `privacy:public`) never gets details or buttons, whatever this is set to.

## Allow or refuse in Slack

The buttons appear only when the details are on and the whole action fits in the message.
Otherwise there is only the link, because nobody should allow what they cannot read.

A press counts for the Lumey account with the same email address as the Slack account. It is
checked like the button in Lumey: the account is active, may control runs and may open that
project. What was decided replaces the message. Refused presses go to the security log.

## How sending works

A sweep looks for unread notifications every 15 seconds (`alert.service.ts`).

- Each notification goes out once per channel. The database guarantees it, also with several servers.
- It is dropped when it was read, answered or turned off meanwhile.
- A failed try is repeated after 1, 5, 15 and 60 minutes, then given up. The last problem is shown to the super admin.
- At most 20 messages per person, channel and hour. Everything is still in Lumey.
- Nothing older than 12 hours is sent, so switching it on does not flood anyone.

## Limits

There are no push messages to phones; the Slack app and email cover that. A server that is
off sends nothing.

## API

`GET/PUT/DELETE /alerts/channels/:kind`, `POST /alerts/channels/:kind/test` (super admin),
`GET/PUT /alerts/me`. Passwords and tokens are stored encrypted and never returned.

## Tests

`alerts.real.test.ts` runs against a real database with a mail server and a Slack of its
own. `smtp.test.ts` covers encryption, wrong certificates and injected recipients.
