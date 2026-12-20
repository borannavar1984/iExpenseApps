# iFinWell bank link: one-time setup (Plaid Sandbox)

This runs the app plus a small private server on Cloudflare's free plan.
Your Plaid keys live only in Cloudflare's encrypted settings. Never paste
them into chat, email or this repo.

## 1. Cloudflare: create the Worker from this repo
1. Sign in to dash.cloudflare.com (free account).
2. Workers & Pages > Create > Import a repository > connect GitHub > pick **iExpenseApps**.
3. Set: Project name **ifinwell** (renamed from ifinwell-bank on Dec 20, 2026), Git branch **bank-link**, Root directory **cloudflare**.
   Leave Build command empty and Deploy command as `npx wrangler deploy`. Deploy.
   (The import screen may not offer a branch. If so, set Path to `/cloudflare`, deploy,
   then Settings > Builds > Production branch > **bank-link** and save.)

## 2. Turn on sign-in (only your email gets in)
1. Open the ifinwell Worker > Settings > Domains & Routes.
2. Next to the workers.dev address, click **Enable Cloudflare Access**.
3. The box that opens shows an **AUD** tag and a **team domain** (https://...cloudflareaccess.com). Keep it open for step 3.
4. Under Manage Cloudflare Access, make sure the allowed email is yours.

## 3. Add the secrets (Worker > Settings > Variables and Secrets > Add, type **Secret**)
| Name | Value |
|---|---|
| PLAID_CLIENT_ID | Plaid dashboard > Developers > Keys > client_id |
| PLAID_SECRET | same page, the **Sandbox** secret |
| TOKEN_KEY | any long random phrase (a password generator is fine); you won't need it again |
| ALLOWED_EMAIL | your email (the one allowed in step 2) |
| ACCESS_TEAM_DOMAIN | team domain from step 2 |
| ACCESS_AUD | AUD tag from step 2 |

## 4. Try it
Open the workers.dev address on your phone, sign in with the emailed code,
then Settings > Banks and cards > Connect. In Sandbox pick any bank and use
the test login **user_good / pass_good**. Transactions appear in
Dashboard > 🏦 Review.

## Later: real banks
Plaid Trial (free, up to 10 real connections). Change PLAID_ENV to
"production" in wrangler.toml and swap PLAID_SECRET for the Production secret.
Changing TOKEN_KEY disconnects every bank (they must be connected again).
