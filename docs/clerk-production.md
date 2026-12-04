# Clerk production launch

The application lives in `apps/web` and uses the existing Clerk application `nextgen` (`app_3L8cmQoh51L86y2VDEmOPyO1aPh`). Do not initialize a new Clerk application.

## Current status

The Clerk production check on 24 October 2026 returned `state: not_started`: no production instance or domain exists yet. The local application has working development keys. Vercel is the selected host; the intended custom domain must still be supplied.

## Vercel project

The `nextgentool` project was created under `michaels-projects-1b03955c` and linked to the repository. Project ID: `prj_HYhzoyaIO1NLno5NoIAEVBmZEuJt`.

- Framework: Next.js
- Root directory: `apps/web`
- Node.js: `24.x`
- Build command: `pnpm build`
- Install command: `pnpm install --frozen-lockfile`
- Source files outside the root directory: included for workspace packages

Project settings: https://vercel.com/michaels-projects-1b03955c/nextgentool/settings

The current preview is https://nextgentool-7pi8o98e3-michaels-projects-1b03955c.vercel.app using Clerk development keys in Vercel's Preview environment. The earlier authentication-only preview confirmed that login and signup forms render and anonymous dashboard access redirects to login. The new deployment also has a hosted Neon database; see [Neon setup](neon-setup.md) for verification.

Neon project `young-forest-95593920`, branch `production`, is now connected to Vercel Preview through sensitive server-only database variables. All eleven current application migrations are applied. Real HTTP writes and database reads were verified locally and online. The earlier nonconnecting build-only placeholder is no longer used. No existing local business data was copied.

The initial deployment was automatically assigned Production by Vercel because it was the first deployment; it was cancelled and replaced with an explicit Preview deployment. No Clerk production instance or production keys were created. The current preview ID is `dpl_H71wbppSDN7EAz3kGdwMy3DHKm6M`.

Once the custom domain, production Clerk instance, and hosted database are configured, add the live keys and database connection to the project's Production environment. Keep development Clerk keys limited to Preview/Development. Run Vercel commands from the repository root so the configured `apps/web` root is applied once.

Vercel's `*.vercel.app` URLs cannot be the primary domain of a Clerk production instance. Use a custom domain you control. See https://clerk.com/docs/guides/development/deployment/vercel.

## Create the production instance

Run the interactive wizard yourself in a new terminal:

```sh
cd /Users/mf/dev/nextgentool/apps/web
npx -y clerk@latest deploy --mode human
```

The CLI is already signed in and the repository is linked to `nextgen`. Supply the actual application domain you control. The reference website's domain is not a deployment choice for this project.

Follow the wizard's exact DNS records at your DNS provider. Complete production Google OAuth credentials if Google sign-in will remain enabled; development shared credentials do not substitute for production credentials. Use the redirect URI displayed by Clerk when configuring the OAuth provider. Finish the domain, SSL, and email DNS checks.

Verify the resulting configuration:

```sh
cd /Users/mf/dev/nextgentool/apps/web
npx -y clerk@latest deploy status --mode agent
```

Continue only when the report says `complete: true`. Review any unsupported OAuth providers separately. A successful application build alone does not establish Clerk production readiness.

## Configure the application host

Deploy the `apps/web` Next.js application using the repository's root pnpm lockfile. It requires server routes and Proxy support; static hosting cannot protect the dashboard.

Set these values in the hosting service's production environment using the production instance's keys:

| Variable | Where required |
| --- | --- |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Build and runtime; must be a `pk_live_` key |
| `CLERK_SECRET_KEY` | Server only; matching `sk_live_` key |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL` | `/sign-in/` |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL` | `/sign-up/` |
| `NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL` | `/dashboard/` |
| `NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL` | `/dashboard/` |

The provider already sets these route defaults in code. The environment route values keep server-side session redirects aligned. Explicit return destinations from protected tools take precedence over the dashboard fallback.

Keep secret keys out of chat, source control, browser code, and build logs. Preserve the local development keys in `.env.local`; do not pull production keys over that working development file. Rebuild after configuring the production publishable key because Next.js embeds public environment values at build time.

The investment tools also require their database, firm memberships, private storage, and scanner configuration. Clerk login alone does not grant team access or complete those services' production setup.

For online preview testing, `michaelf873@icloud.com` has been provisioned as the NextGen Ventures workspace administrator in the development instance. Research and Company Intelligence use the research admin role; Pipeline and Source Library use an enabled membership linked to the same research firm. Authenticated tool checks and remaining worker/storage limitations are recorded in [Neon setup](neon-setup.md). No password was set or changed; use Google sign-in with the matching email. Temporary developer impersonation sessions were ended after testing.

## Verify on the live domain

1. Confirm `/sign-up/` loads without Clerk's development-mode banner.
2. Create an account and complete any configured verification; confirm arrival at `/dashboard/`.
3. Sign out through the profile menu and confirm return to `/`.
4. Open `/dashboard/` while signed out and confirm redirect to `/sign-in/` without protected content.
5. Sign in again, test password recovery, and test Google sign-in if enabled.
6. Verify protected tools retain their intended return destinations and enforce firm membership.

Production readiness requires both a complete Clerk deploy-status report and successful checks on the deployed domain. No production user has been created as part of the preparation above.
