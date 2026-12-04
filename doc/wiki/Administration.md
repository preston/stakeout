# Administration

**Administration** is for people who can manage the system, and everyone else never sees the link. It covers users, groups, roles, alerts, maintenance, and jobs. This page is the people side; alerts have their own page.

## Users

Create a local user with a username, display name, and password of at least 12 characters. New local users receive the Viewer role until you assign another.

You can deactivate a user, reset a password, or delete an account that was not provisioned by SCIM. Accounts that SCIM provisioned stay under directory control, and Stakeout will not let you casually rewrite them.

![Users](images/admin-users.png)

## Groups

Groups are how you collect users, and membership is what you edit here. A group marked SCIM was created by the directory, so its membership is locked in Stakeout.

![Groups](images/admin-groups.png)

## Roles

Roles hold privileges. Three of them matter day to day:

- **System management** opens Administration, including users, groups, roles, and alert destinations. It already includes the other two privileges.
- **Dashboard management** lets someone create and edit dashboards and services, and attach alert destinations to a board.
- **Profile management** covers the signed-in person's own profile.

Built-in roles can be renamed, but they cannot be deleted. The checkboxes show what is saved on the role, rather than a live preview of some other user.

![Roles](images/admin-roles.png)

A person can belong to groups and hold roles at the same time, and what they can do is the combination of those grants. [SSO and SCIM](SSO-and-SCIM) explains how directory accounts arrive, and [Alerts](Alerts) covers destinations.
