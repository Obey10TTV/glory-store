# Regional admin foundation

## Scope of the first release candidate

The verification workspace is a read-only summary of submitted seller verification records. A reviewer uses a dedicated account marked `verificationReviewerAccount`, verifies their email, and signs in with the existing MFA flow. The workspace requires a separate, unexpired, unrevoked `AdminMarketGrant` for each market. Grant authors cannot approve their own access. Registration creates ordinary accounts. An MFA-authenticated Super Admin can convert an eligible dedicated account and issue or revoke each grant from Admin Dashboard → Manage admin access. The first assignment clears prior sign-in sessions.

Reviewers can see brand, market, verification status, and submission time. Unsubmitted drafts, contact details, evidence, and notes are excluded. The dedicated account cannot access legacy admin routes, exports, or seller and buyer APIs. The API scopes both queue and detail queries by market and records access before returning seller data. Global administration retains its existing access model pending a separate migration.

## Staging and acceptance

1. Use a separate staging API, frontend and MongoDB database. Keep cloud credentials, mail, and payments isolated from production. Set `GLORY_STATIC_CATALOGUE=off` for frontend CI builds that use synthetic data.
2. Verify the additive reviewer field, grant collection and indexes in staging. Provision dedicated synthetic accounts and grant fixtures via the staging operator. Use a second account as the grant approver and assign the reviewer to Canada. Use only synthetic seller records.
3. Confirm the reviewer cannot see the UK queue or retrieve a UK record through the Canadian detail endpoint. Confirm the original admin dashboard, evidence routes, and other business APIs deny the reviewer. Revoke the grant and verify the next request is denied. Simulate a failed audit write and confirm that seller data is withheld.
4. Run `npm test` in the backend and `npx playwright test tests/reviewer-workspace.spec.js` in the frontend. Check that the read-only GitHub Actions workflows pass before using them as required branch checks.

## Rollback

Revoke reviewer grants and sessions before rolling either application back to a revision without the reviewer restriction. If a dedicated reviewer must be removed from active use, follow the account offboarding process. Redeploy the last approved frontend and API together. Keep the added index, grant records and audit history so rollback does not erase the access record.

## Before real reviewer access

The privileged sign-in flow still uses the existing MFA factor. Passkeys or managed privileged identity, staff invitations and migration of older global permissions remain follow-up work. Evidence downloads and verification decisions require the case-assignment and evidence controls in the subsequent phase.
