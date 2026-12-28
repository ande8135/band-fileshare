# VDI File Share

A small Dropbox/ShareFile-style app, deployed with Terraform.

- **Folders, files, versions, comments** (comments can target the whole file or one version)
- **Web app** (`web/`): React + TypeScript built with Vite, served from a private S3 bucket behind CloudFront
- **File storage**: private S3 bucket, browser uploads/downloads via **presigned URLs**
- **Metadata**: DynamoDB (`nodes`, `versions`, `comments` tables)
- **Auth**: Cognito user pool, email+password and Google; API Gateway JWT authorizer
- **API**: one Node.js 22 Lambda (`backend/`) behind an HTTP API

All signed-in users share one workspace (everyone sees everything).

## Deploy

1. **Google OAuth client** (Google Cloud Console → APIs & Services → Credentials → OAuth client ID → *Web application*).
   Add this Authorized redirect URI, using the Cognito domain prefix you'll choose:
   `https://<cognito_domain_prefix>.auth.<region>.amazoncognito.com/oauth2/idpresponse`
2. Configure:
   ```sh
   mkdir -p terraform/deployments
   cp terraform/terraform.tfvars.example terraform/deployments/default.tfvars   # edit it
   export TF_VAR_google_client_secret='GOCSPX-...'
   ```
3. Deploy (needs Node 20+, Terraform and AWS credentials):
   ```sh
   ./deploy.sh            # build web app -> terraform plan -> confirm -> apply
   ./deploy.sh --plan     # build and show the plan only
   ./deploy.sh --yes      # no confirmation prompt (CI)
   ```
   The script runs `npm ci && npm run build` in `web/`, then `terraform init`, saves a plan, lists anything that would be destroyed or replaced, asks for confirmation, and applies exactly that plan. Running `terraform apply` by hand also works, as long as `web/dist` has been built first; without it the plan fails instead of uploading an empty site.
4. Open the `site_url` output and sign in (an invitation email was sent to each `admin_emails` address).

Re-running `./deploy.sh` after changing `web/` or `backend/` redeploys them. `index.html` and `config.js` are served `no-cache`; Vite's content-hashed files in `assets/` are cached for a year, so changes are live on the next page load without CloudFront invalidations.

## More than one band

Each band is a separate deployment with its own users, files, database and URL. They share the code, the AWS account and the web build.

1. If you have `terraform/terraform.tfvars`, move it (Terraform would otherwise apply it to every deployment):
   ```sh
   mkdir -p terraform/deployments && mv terraform/terraform.tfvars terraform/deployments/default.tfvars
   ```
2. Create `terraform/deployments/<name>.tfvars` from `terraform.tfvars.example`, with its own `cognito_domain_prefix`, `custom_domain`, `admin_emails`, `app_name`, `accent_color`, `logo_file` and optionally `logo_light_file` (light mode).
3. In Google Cloud Console, add the new redirect URI `https://<cognito_domain_prefix>.auth.<region>.amazoncognito.com/oauth2/idpresponse`. One OAuth client can serve several deployments.
4. Run `./deploy.sh <name>`. Always pass the name when redeploying that band.

`./deploy.sh` with no name is the `default` deployment. State is kept per deployment in a Terraform workspace (`terraform/terraform.tfstate.d/<name>/` with local state), so back that up too. For manual commands use `TF_WORKSPACE=<name> terraform ...`.

The budget alert covers the whole account, so only the default deployment creates it (`create_budget`).

## Custom domain

By default the site lives at its `cloudfront.net` address. To use your own, e.g. `band.example.com`:

1. In Route 53, create a **public hosted zone** for `example.com`. The domain can be registered anywhere.
2. At the registrar, set the domain's nameservers to the four listed in that zone, and turn DNSSEC off.
3. Wait until this prints those four nameservers:
   ```sh
   dig NS example.com +short
   ```
4. Add `custom_domain = "band.example.com"` to the deployment's tfvars file and run `./deploy.sh`.

Terraform creates the HTTPS certificate and DNS records and switches CloudFront, Cognito, CORS and `config.js` to the new address. The first deploy usually takes 5–20 minutes, because it waits for the certificate and for CloudFront.

- **The old `cloudfront.net` link stops working for sign-in**, so send people the new one. Everyone has to sign in again; accounts and files aren't affected.
- Google sign-in needs no changes, because its redirect URI is on the Cognito domain.
- If the deploy times out on `aws_acm_certificate_validation`, the nameservers aren't live yet. The existing site keeps working; re-run `./deploy.sh` once step 3 passes.
- The address must be exactly one label below the hosted zone (`band.example.com`, not `example.com` or `a.b.example.com`).

## Roles and user management

- **Administrators** can invite people (as member or administrator), change roles, and **remove / restore access** from the **Members** page. **Members** can use files, versions and comments but can't manage users.
- `admin_emails` in Terraform are **owners**: permanent administrators who can't be demoted or removed in the app, so you can never lock yourself out.
- The `users` table is checked on every API request, so removing someone takes effect immediately. Their Cognito logins are also disabled and sessions revoked (best effort), and Restore re-enables them. Removal is reversible (no records are deleted), and their past files and comments stay.
- Anyone invited before roles existed is adopted automatically as a member the first time they make a request.

## Access: invite-only

- `admin_emails` get an invitation email on `terraform apply` (temporary password, set a new one on first sign-in, or just use Google with that email).
- Admins see an **Invite people** button; it creates a Cognito user and emails them. Anyone else can't register: self-signup is off, and a pre-sign-up Lambda rejects first-time Google logins unless an invited user with that email exists.
- To revoke someone: Cognito console → User pools → Users → delete (delete both the invited user and any Google-linked one with the same email). Current sessions stay valid until the 1h token expires.
- Add/remove admins by editing `admin_emails` and re-applying.

## Guitar Pro preview

`.gp`, `.gpx`, `.gp3`, `.gp4` and `.gp5` files get a **Preview** button (details panel, row menu, and per version in the Versions tab). It opens a read-only viewer built on [alphaTab](https://www.alphatab.net/) that renders the notation and tab and plays it back with alphaTab's built-in MIDI synthesizer:

- Play/pause (space), stop, click the progress bar or a beat to jump
- Track picker (one track or **All tracks**), speed (50–150%), metronome, count-in, loop, volume, zoom, single-line layout
- **Mixer**: mute, solo and per-track volume (0–150%) for each instrument, starting from the mute/solo saved in the file. It only changes what that listener hears; the file isn't modified
- Nothing in the viewer can change the file

alphaTab, its notation font (Bravura) and soundfont (Sonivox) load only when a preview is opened, about 300 KB of compressed code plus ~1 MB of sounds, so normal page loads are unaffected. The file itself is fetched through the same short-lived presigned URL used for downloads.

## Cost alert

Terraform creates an **account-wide** AWS Budget (`terraform/budget.tf`) of `monthly_budget_usd` (default $10). It covers everything billed to the account, not only this app, and emails `budget_alert_emails` (default: `admin_emails`) when:

- actual spend passes 80% of the budget,
- actual spend passes 100%,
- AWS forecasts the month will end over 100%.

Budget emails need no confirmation. AWS Budgets updates a few times a day, so alerts can lag spend by several hours. The first two budgets in an account are free.

## Performance notes

- TanStack Query caches folder listings: going back to a folder renders instantly and refreshes in the background. Hovering a folder prefetches it, and duplicate requests are merged.
- The details panel opens immediately from the row's data and loads versions and comments in one request (`GET /files/{id}?include=comments`).
- The API Lambda runs on arm64 with 1 GB of memory (Lambda CPU scales with memory), and independent DynamoDB reads run in parallel.
- `index.html` preconnects to the API and Cognito so the first request skips the TLS handshake.

## Local development

```sh
cd web
npm install
cp ../path/to/deployed/config.js public/config.js   # or write one; see below (git-ignored)
npm run dev                                          # http://localhost:8080
```

`public/config.js` sets `window.APP_CONFIG = { apiUrl, cognitoDomain, clientId, redirectUri: "http://localhost:8080/" }` (the deployed copy is at `<site_url>/config.js`; change `redirectUri`). Add `dev_origins = ["http://localhost:8080"]` to the deployment's tfvars file and deploy once so Cognito and CORS accept the local origin.

`npm run typecheck` and `npm run build` (type-check + production bundle) are what the deploy script runs.

### Front-end layout

- `src/lib/`: API client, auth (PKCE), TanStack Query definitions (`queries.ts`), shared mutations (`actions.tsx`), types, routing
- `src/components/`: UI primitives, dialogs, menus, toasts, uploads tray, details panel
- `src/pages/`: Files, Trash, Members

## How it works

- Upload: `POST /files` (or `/files/{id}/versions`) allocates a version number and returns a presigned PUT URL → browser PUTs to S3 → `POST .../complete` verifies the object exists, records its size and makes it the current version.
- Download: `GET /files/{id}/versions/{n}/download` returns a short-lived presigned GET URL (`presign_expiry_seconds`, default 15 min).
- Every version is a separate S3 object (`files/<fileId>/<version>`); nothing is overwritten.

## Storage limits

- **200 GB for the whole account** and **1 GB per file** by default. Uploads over either limit are refused with a clear message, and the sidebar shows usage (1 GB = 1024³ bytes, the unit the app displays).
- **Extra deployments lock the total** (`lock_total_storage`): admins see it but can't change it. Raise `total_storage_limit_gb` in that deployment's tfvars and redeploy. The default deployment is unlocked.
- **Administrators can change both limits** (unless the total is locked) under **Settings**. A change applies to the very next upload, and every change is kept in a history list. The Terraform variables `total_storage_limit_gb` and `max_file_size_gb` are only the starting values: once an admin has saved limits in the app, those values win and the variables are ignored.
- A per-file limit can be at most 5 GB, because each upload is one request to S3. A cap lower than what is already stored is allowed; it keeps all files and just blocks new uploads until it is raised (the app asks you to confirm). Lowering the file limit never throws away an upload that was already accepted.
- Every stored version counts, and **trashing a file does not free space**, because nothing is ever permanently deleted. If you need space back, that has to be a deliberate decision, so there is no purge button.
- How it works: the API reserves the file's size against a running total (DynamoDB `meta` table) before it hands out an upload URL, and that URL is signed for exactly that size, so S3 itself rejects an upload that differs. Uploads that start but never finish are released after an hour. The total is rebuilt from the versions table whenever it's missing or looks full, so it can't drift permanently.
- Going beyond 5 GB per file would mean switching to S3 multipart uploads, which is a bigger change.

## Deletes, trash and recovery

Nothing is ever hard-deleted:
- Deleting a file, folder or comment only flags it (`status = deleted` / `deletedAt`).
- **Folders** can only be deleted when **no file is inside them at any depth**; empty subfolders are deleted along with it. A file that was moved to the trash doesn't block this. Deleted folders are not listed in the trash.
- **Trash** lists deleted files with a **Restore** button. Restoring puts the file back in its original folder, **re-creating any folders that were deleted** along the way. If a new folder has since taken a deleted folder's name, the file goes into that one instead of making a duplicate. Restore is refused only if a file with the same name is already in the destination folder.
- All file versions stay in S3 (bucket versioning is also on), and the API Lambda's IAM role has no `s3:DeleteObject` / `dynamodb:DeleteItem`, so even a bug can't remove data.
- Deleted comments are hidden but kept in the `comments` table (`deletedAt` set); clear that attribute in the DynamoDB console to bring one back. Users can only edit or delete their own comments. Edited comments show "(edited)", and each previous version of the text is kept in the comment's `history` attribute.
- There is intentionally no permanent purge. The file bucket, all DynamoDB tables and the Cognito user pool have `prevent_destroy` (Terraform errors rather than deleting or replacing them), DynamoDB deletion protection and Cognito deletion protection are on, and the tables have point-in-time recovery (35 days). To ever tear the stack down you'd have to remove those deliberately.

## Profiles and file names

- Everyone can set a **display name** (✎ next to your name, prompted on first sign-in). It's stored per email in the `profiles` table and resolved at read time, so renaming yourself updates your past comments and uploads too.
- Each version records the **original file name** you uploaded (shown with 📎, and used as the download name), even if a new version has a different name than the file's.

## Notes / limits

- Uploads use a single presigned PUT (max 5 GB per file).
- Files and folders can be renamed and moved (drag and drop, or the ⋯ menu; a folder's own ⋯ is next to its title). Previous names are kept in `nameHistory`, and downloads use the current name. Renaming or moving a folder rewrites the stored path of everything inside it, including trashed items, up to 5,000 items per operation. Folders can only be deleted when no file is inside them (see above).
- A Google user and an email/password user with the same address are separate Cognito users (comments show the email either way). Linking them needs a pre-signup Lambda trigger.
- Terraform state holds the Google client secret; use a remote, encrypted backend for real use.
