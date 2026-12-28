---
impacts: [breaking]
---

## What changes

People can see where their account is signed in and sign out other devices under **Account settings → Signed-in devices**. The list includes sessions an administrator opened by impersonating the account.

It uses the new routes `GET /api/me/sessions`, `DELETE /api/me/sessions/{id}` and `POST /api/me/sessions/end-others`, which work with session IDs and never return session tokens, IP addresses or user agents. These sign-in routes, which no OpenMapX client uses, answer `404` instead: `/api/auth/list-sessions`, `/api/auth/revoke-session`, `/api/auth/revoke-sessions` and `/api/auth/revoke-other-sessions`. Managing sessions in the admin panel is unchanged.

## Who is affected

Custom clients that call one of the four removed routes.

## Required action

None for operators. Custom clients must use the routes under `/api/me/sessions`.
