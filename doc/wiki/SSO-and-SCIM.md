# SSO and SCIM

Single sign-on and SCIM are optional. Leave them unset and Stakeout is a local username and password app; turn them on when a directory should own identities.

## Sign-in

When SSO is configured, the sign-in dialog offers **Sign in with SSO** alongside the local form. Local sign-in stays available on purpose, so you still have a way in if the identity provider is having a bad day.

![Sign-in, including SSO when it is configured](images/login.png)

Stakeout matches an SSO person on the identity provider's issuer and subject alone. Email and username are not part of that match. A verified email can still grant Administrator on the first SSO sign-in, when that address is listed in the server's bootstrap setting and the provider has marked the email as verified.

A person may have both a local password and an SSO link. To attach SSO to an existing local account, open Profile, confirm the current password, and use **Link single sign-on**. The link expires after ten minutes and only works in that same browser session.

![Linking SSO from Profile](images/profile.png)

## SCIM

SCIM provisioning lives at `/scim/v2`. It stays off, and answers HTTP 503, until the server has a bearer token of at least 32 characters.

The directory can create and update users and groups, while role assignment stays in Stakeout. A SCIM group shows a badge in Administration, and its membership cannot be edited there. Automatic linking needs an active provisioned account and the same immutable identifier the provider sends, which is the `oid` claim by default, with no fallback to email.

If a username from the directory collides with an existing local name, fix the duplicate before migrating. Stakeout will not merge two people into one.

[Administration](Administration) covers how roles are assigned after an account arrives.
