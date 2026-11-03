# End-to-end test findings (October 23, 2026)

Two full API-level test runs against the shared Supabase database, with all outgoing mail disabled.
Both runs gave the same result: 77 checks passed, 16 failed, 1 note. Every failure is listed below.

Test accounts used:

| Account | Role in the test |
| --- | --- |
| Jhon Doe (EMP-12309) | Requester, plain employee |
| Neel Kanani (SFC-0015) | Reporting manager and Change Manager for every category |
| Akash Mahorkar (TAG-105) | Second Change Manager |
| Gautam Shah (SFC-0169) | Admin |
| Rajwinder Dhillon (SFC-0042) | Travel Desk Admin |
| Ashish Chikane (SFC-0112) | Board |

All test records have titles, item descriptions or purposes starting with `[AUTOTEST run1]` or `[AUTOTEST run2]`.

## Critical

### 1. No Change Request can be decided at Stage 2 (FIXED)
- **Fix:** both calls now pass the employee ID (`deciderEmpId` at Stage 2, `cr.employeeId` for draft submit). Verified on October 23, 2026: Neel approved Stage 2 from the worklist and by email link, Admin implemented, Akash rejected, and audit rows show `SFC-0015` and `TAG-105`. 20 of 20 checks passed.
- **What happens:** Every Stage 2 approve or reject returns HTTP 500 (`hot_desk_audit_logs_actor_id_fkey`). The transaction rolls back and the request stays `Pending` at Stage 2. This happens for every approver, from the worklist and from the email link.
- **Cause:** [changeRequest.service.js:1366](../backend/services/changeRequest.service.js#L1366) passes the raw login ID (a `hot_desk_users.id`, for example `31`) as the audit-log actor. Since commit `f3ae0d8` (October 12, 2026), `actor_id` must be an `employees.emp_id`. Every other audit-log call in this file passes `identity?.employeeBusinessId`.
- **Same mistake:** draft submit, [changeRequest.service.js:730](../backend/services/changeRequest.service.js#L730).
- **Knock-on effects:** no Change Request can reach Approved, so Implement can never run. The real request `CR-0049` has been stuck at Stage 2 since October 16.
- **This is the "reporting manager is also the Change Manager" problem.** That case fails at Stage 2 because Stage 2 fails for everyone.

### 2. One shared, hardcoded login password for every account (FIXED)
- **Decision:** first "Microsoft SSO in production, email sign-in in development only". Changed on October 26, 2026: email sign-in stays available in production too.
- **Fix:** the password moved from the code to `EMAIL_LOGIN_PASSWORD` in `backend/.env`. Email sign-in works in every environment when that value is set, and is refused when it is empty. The login rate limit is back on (20 attempts per 15 minutes per IP). A `GET /api/auth/config` endpoint reports which sign-in methods are on. On November 3, 2026 the login page was restored to always show the email + password form next to the Microsoft button, as it did before; it no longer reads that endpoint.
- **Verified:** in development, the right password returns 200, a wrong one 401, and the 21st attempt 429. After the October 26 change, a production-mode server with the password set returns 200 for the right password and 401 for a wrong one; with the password empty it returns 403. The frontend build passes.
- **Still to do outside the code:** the old password is in git history, so treat it as known. The production server's `.env` needs `EMAIL_LOGIN_PASSWORD` set, or email sign-in is off there.
- [auth.controller.js:15](../backend/controllers/auth.controller.js#L15) checks every email login against one constant in the source code.
- The login rate limiter is switched off on purpose: [rateLimit.middleware.js:7](../backend/middlewares/rateLimit.middleware.js#L7).
- Anyone with access to the repository can sign in as any active employee, including Super Admins.

### 3. Approver-only email links are sent to other people (FIXED)
- **Decision:** separate emails. Approvers get the action links; everyone else gets a view-only copy.
- **Fix:** all 7 emails with an approve/reject/implement link (Change Request Stage 2, Change Request implement, Pre-Spend approval, Travel approval, and the 3 manager invitations) now go to the approver alone. `sendMail` has a new `includeSuperAdmins: false` option for these. The requester, manager and Super Admins get one view-only copy with the buttons replaced by "View in ChangeDesk"; no token is signed for it.
- **Verified:** 45 of 45 checks on captured messages (nothing sent): approver copies have one recipient each, view-only copies contain no token in the HTML, text or attachments, and ordinary emails still copy Super Admins. A full end-to-end run then passed 89 of 93; the 4 failures are findings 4, 5 and 6.
- Each Pre-Spend and Travel approver gets their own email whose Approve/Reject link acts as that approver, with no login. That same email is CC'd to the requester: [mail.service.js:1601](../backend/services/mail.service.js#L1601) and [mail.service.js:1833](../backend/services/mail.service.js#L1833).
- **Effect:** a requester receives the Board member's link and can approve their own request as the Board member. The self-approval check passes because the actor is taken from the link, not from who clicked it.
- `sendMail` also adds every Super Admin to every message ([mail.service.js:556-559](../backend/services/mail.service.js#L556-L559)), so Super Admins receive every approver's personal link too.

## High

### 4. Change Managers are never added to the Change Request voter list (FIXED)
- **Fix:** `createApprovalSnapshot` now resolves the category ID from `subcategory_id` (falling back to the category name) before looking up the category's Change Managers.
- **Verified:** new requests in Network and IT Asset list Neel and Akash alongside the 4 admins, and Akash's worklist reads his own Pending row. 8 of 8 checks passed. Requests created before the fix keep their old voter list.
- `change_requests` has no category ID column, so `createApprovalSnapshot` passes `undefined` to `getVotersForCategory` ([changeRequest.service.js:565-567](../backend/services/changeRequest.service.js#L565-L567)).
- Only the 4 admin-level users are added as voters. Both runs and the real `CR-0049` show the same 4 voters, with no Change Managers.
- Once finding 1 is fixed, Stage 2 still creates a row for a Change Manager when they act, but the pending-approver list is incomplete until then.

### 5. Send back is an unfinished feature (DEFERRED)
- **Decision (October 23, 2026):** leave for later.
- [worklist.validation.js](../backend/validations/worklist.validation.js) allows only `approve`, `reject` and `implement`, so `sendback` returns HTTP 400 every time.
- The request window accepts an `onSendBack` handler but never shows a Send back button.
- There is no screen for the requester to edit and resubmit a draft. `useSubmitChangeRequest` in [dashboard.queries.js](../frontend/src/queries/dashboard.queries.js) is defined but never used.
- At Stage 1, `sendback` falls through to the Stage 2 permission checks, so a reporting manager who is not a Change Manager would get 403.

### 6. Reporting managers cannot see Pre-Spend or Travel requests in their worklist (KEPT AS INTENDED)
- **Decision (October 23, 2026):** keep email-only for reporting managers who are not admins. With finding 3 fixed, the manager's email is the one place their action link lives.
- Neel can approve Stage 1 through the API, but `GET /pre-spend?view=worklist` and `GET /travel-desk?view=worklist` return 403 for him: that view needs `preSpend.worklist.view` or `travel.worklist.view`.
- Any reporting manager who is not an admin can only act from the email link. If that email doesn't arrive, there is no way to act in the app.

### 7. Worklist page shows "Approved" after a Stage 1 approval (FIXED, BROWSER CHECK PENDING)
- **Fix:** `handleAction` now uses the status and stage the server returns. A Stage 1 approval stays `Pending` at Stage 2, and `myDecision`, `approvedBy` and `approvedDate` are only set on a final decision. The open request window is refreshed from each worklist reload.
- **Verified:** the frontend build passes. The in-browser check was not completed: signing in the test browser would have meant saving a session token to disk, which was blocked. To check by hand, sign in as the reporting manager, approve Stage 1 from the request window, and confirm it shows Stage 2 with the buttons still available.
- After a Stage 1 approval, [worklist.page.jsx:231-286](../frontend/src/pages/worklist.page.jsx#L231-L286) sets the row and the open request window to `Approved` with `canAct: false`. The server actually says `Pending` at Stage 2.
- The open window never refreshes, so a reporting manager who is also the Change Manager loses the Stage 2 buttons until they close and reopen it.
- Found by reading the code. The test runs were API-only.

### 8. Another server shares this database and its email queue
- In run 1, only 3 of about 12 queued manager-invitation jobs were handled by the local test server. The rest were taken by another server, probably a deployed one.
- Any local server with mail disabled can swallow real invitation emails. A local test can also cause the other server to send real emails.
- All test requests left Stage 1 within seconds, so those invitations would have been cancelled rather than sent.

## Medium

### 9. Server start-up overwrites role permissions
- [server.js:60-70](../backend/server.js#L60-L70) upserts every role from `seed.js` on each start. Edits made in Settings → Roles are lost on restart.
- The code comment there says "Additive-only", which is wrong.

### 10. Request numbering
- `CR-2187` and lower numbers exist from September. October requests restarted at `CR-0049`, and the test reached `CR-0074`. New numbers will collide with the old ones once the counter reaches that range.
- Change Request, Pre-Spend and Travel share one counter, so each module's numbers skip.
- Rejected creates also use up numbers (`CR-0056` and `CR-0057` were never created).

### 11. Requests can be created with no reporting manager
- This applies to Change Requests, Pre-Spend and Travel. No invitation is sent, and the request waits until an admin notices it.

### 12. Stage 2 Change Request email links carry no approval cycle
- [mail.service.js:625-626](../backend/services/mail.service.js#L625-L626) leaves the cycle out of the link. A link from before a send back keeps working after the request is resubmitted. Stage 1 links don't have this problem.

### 13. Short-notice Travel email goes to someone who can't act on it
- The "URGENT (Board Approval Required)" email is also sent to the Travel Desk Admin, who is refused (403) when they try to approve.

### 14. Stage 1 email links refused with "awaiting approval from the assigned reporting manager" (FIXED, November 3, 2026)
- **Cause:** the queue worker loaded the request without its employee and manager records, so the virtual `managerEmail` was empty and every Stage 1 invitation (Change Request, Pre-Spend, Travel) was signed with `approverEmail: null`. The email reached the right manager, but clicking Approve or Reject could not identify them.
- **Fix:** [notificationQueue.service.js](../backend/services/notificationQueue.service.js) now loads both records. For links already sent, [publicAction.routes.js](../backend/routes/publicAction.routes.js) treats a Stage 1 link with no approver email as coming from the request's current reporting manager; the approval-cycle check still applies, and Stage 2 links get no such fallback.
- **Verified:** invitations for all 3 modules now carry the manager's email; an old-style link approved `CR-0100` as Neel, with the audit log showing `SFC-0015`; a Stage 2 link with no approver email is still refused. 7 of 7 checks passed.

## Low

- A second `notification_jobs` table exists in schema `test_isolated_sandbox`.
- [mail.service.js](../backend/services/mail.service.js) and [publicAction.routes.js](../backend/routes/publicAction.routes.js) fall back to a hardcoded JWT secret if `JWT_SECRET` is missing.
- The README describes email-only login and port 5001. The app now needs a password and runs on port 5002.

## What passed in both runs
- Login, unknown email, wrong password, missing token.
- Route access for all 6 test accounts (14 checks).
- Change Request Stage 1: manager approve, reject, and the email link; only the named manager can act; a comment is required.
- Self-approval blocked at both stages. Naming yourself or an unknown person as manager is refused.
- Pre-Spend: both stages, Board approval, Travel Admin blocked, the second decision returns 409, email links, self-approval blocked.
- Travel: standard and short-notice rules (business class, departure under 7 days), Travel Admin limited to standard requests, Board approves short-notice, email reject.
- Settings: lower ranks can't modify or delete a Super Admin; Admin can't edit roles or invite users.

## Not tested
- Implementing a Change Request, and the emails after approval (blocked by finding 1).
- Send back, draft edit and resubmit (blocked by finding 5).
- Change Implementer, Change Desk Admin and Pre-Spend Admin roles: no users hold them.
- Microsoft sign-in and the browser UI. These runs were API-level.

## Test data left in the database
- 10 Change Requests stuck at Stage 2 because of finding 1: `CR-0051, CR-0052, CR-0054, CR-0055, CR-0059, CR-0066, CR-0067, CR-0069, CR-0070, CR-0074`. They appear in the worklists of Neel, Akash and the admins.
- 4 rejected Change Requests, 6 Pre-Spend and 6 Travel requests, all already in a final state.
