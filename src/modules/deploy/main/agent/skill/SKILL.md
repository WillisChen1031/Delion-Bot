---
name: deploy-site
description: Publish a static website (a single HTML page or a front-end build output) to the user's own Cloudflare, Netlify, Vercel or EdgeOne account, update a site published earlier, bind a custom domain to one, or delete one.
---

# Deploy a static website

Publishing puts every uploaded file on a platform where it is meant to be public on the internet. Whether visitors can really open the address depends on the user's platform account, so the tool opens it once without logging in and returns `access`. Delion Bot does not host sites; it uploads to the platform account the user configured in Settings › 网站发布.

`site_deploy`, `site_domain_bind` and `site_delete` show the user a confirmation card. When the user declines one, that attempt is over: say it did not run and wait for the user. Do not call the tool again unless the user asks for it again.

## 1. Check what exists

Run the `delion` command `site_list`. It returns the websites published from this app and which platforms have credentials.

- If no platform is configured, tell the user to open Settings › 网站发布 and add one. Never ask the user for a token, API key, account ID or password, and never read one from a file.
- If several platforms are configured and none is the default, ask which one to use.

## 2. Prepare the directory

`site_deploy` takes a directory whose root has a regular `index.html`. Never pass an `.html` file as `path`.

- Front-end project: find its real build command and output directory in the project's own configuration, reuse its lockfile and package manager, run the build, and check that the output root has `index.html`. Do not add dependencies or invent a build. Publish the build output, never the source tree.
- Already a self-contained static folder with a root `index.html`: use it directly.
- A single page, or a page whose assets live elsewhere: create a new staging directory inside the workspace, copy the page in as `index.html`, and copy only the files the page needs. Keep or rewrite relative URLs, root-relative assets, `<base>`, CSS `url()`, script imports and fetch targets so they resolve inside the staging directory. Do not modify the user's source files. Do not use symlinks; they are skipped. If a dependency cannot be resolved, stop and explain instead of publishing a broken page or copying a whole tree that may hold private files.
- `.git`, `node_modules`, `.DS_Store` and `.env*` are never uploaded. Keep secrets out of the directory; the tool scans for private keys and common token formats and asks the user before publishing anything that matches.
- Set `spa` to true only for a single-page app that routes on the client.

## 3. Let the user choose new or update

Show the user the matching entries from `site_list` and ask them to choose: create a new site, or update one of the registered sites. Do not decide for them. Tell them the site will be public.

- New site: pick a short `projectName` (lowercase letters, digits, hyphens). Omit `siteId`.
  - If this computer already registered a site with that name, the tool refuses and returns its `siteId`. Ask the user whether to update that site (call again with the `siteId`) or use another name.
  - If the platform has a project with that name that this computer did not publish, the tool refuses rather than overwrite it. Agree on another name with the user.
  - Never delete a live site, or suggest deleting one, just to free a name.
- Update: pass that site's `siteId`. The platform and name stay the same.

## 4. Publish

Call `site_deploy` with `path`, `projectName`, and `provider` when the user picked a platform. EdgeOne has two separate entries with their own tokens: `edgeone` is the international site (edgeone.ai) and `edgeone-china` is the China site (cloud.tencent.com). The app shows the user a confirmation with the file count, total size, platform and whether an existing site is overwritten.

Report the `url` (the address visitors should use) and, when present, `customDomain`. Then tell the user `access.note` in plain words. Never say the site is public unless `access.kind` is `public`.

- `public`: an anonymous visit opened it, or the platform settings leave it open.
- `restricted`: visitors get a login page or 401. The note names the platform setting to change; the user changes it on the platform themselves.
- `preview` (EdgeOne, either site, when the project's zone includes mainland China): `url` only opens through `previewUrl`, which stops working at `previewExpiresAt` (about 3 hours). Give the user `previewUrl` and when it expires, and say the 网站 page has 打开预览链接 and 复制预览链接 for a fresh one. Lasting public access needs a custom domain with ICP filing (备案) bound in EdgeOne.
- `regional`: networks outside mainland China can open it; mainland networks get 401.
- `unchecked`: this computer could not open it, so nobody knows yet.

`deploymentUrl` (Vercel) is this deployment's own address and normally needs a Vercel login; never give it as the site's address. Default `workers.dev`, `netlify.app` and `vercel.app` addresses are often unreachable from mainland China; a custom domain bound on the platform works better.

On failure, pass the platform's `message` to the user as returned. Retry only when `retryable` is true, and wait before retrying a rate limit.

## Custom domain

Use this when the user wants the site on their own domain. Default platform addresses are often slow or blocked, so offer it when access is `restricted`, `preview` or `regional`.

1. Find the site with `site_list` and run `site_domain_options` with its `siteId`. Do this whenever the user has not named the exact domain, even if they mention one loosely ("my domain").
2. Show the user what came back and let them choose; never pick a domain or invent a full hostname for them:
   - `bound`: domains already on this site and their `state`.
   - `choices`: main domains found in their platform accounts. `auto` means the platform adds the DNS records itself, `manual` means they will add records at their DNS provider, `unsupported` cannot be used on this platform (say why from `note`).
   - `lookupErrors`: platforms that could not be searched and why, such as a missing token permission. Pass the message on as returned.
   - `taken`: hostnames other websites in this app already use (`active`) or are still waiting on (`pending`, `certificate`), on any platform. Never offer one of them as an example or a suggestion; they cannot be bound here.
   - `rules`: the platform's limits. For EdgeOne, the token cannot list domains, so ask which main domain to use, and say that a domain used with mainland China regions needs ICP filing (备案).
     Ask in this order on every platform, one `ask_user` call each, and wait for each answer:
     1. The main domain: one option per usable main domain. On Netlify, Vercel and EdgeOne, also say they can name another main domain that is not listed (for example one whose DNS is at another provider), and use it. On Cloudflare only a main domain from `choices` works; when `choices` has none, use the main domain the user names. When there is exactly one usable main domain and no other can be used, say which one it is instead of asking.
     2. The subdomain to put in front of that main domain, such as `www` or `blog`, with `@` for the main domain itself. Give every option a description that shows the full domain it makes (for example `www` → `www.example.com`, `@` → `example.com`), so no option is left without one. Leave out every option whose full domain is in `taken`.
3. Run `site_domain_check` with `siteId`, `apex` (the main domain) and `subdomain`. Tell the user every conflict as returned. When one is `blocking`, do not bind: say what to do from the message (unbind it elsewhere, delete the old record, or pick another subdomain) and ask for another subdomain. When one has `ask` (for example an EdgeOne domain whose suffix most likely cannot get ICP filing), say what it says before any card and ask whether to use another domain or go on; call `site_domain_bind` only after they say to go on. Otherwise call `site_domain_bind` with the same `siteId`, `apex` and `subdomain`. The app shows the user a confirmation with the check result first, and checks again before binding.
4. Tell the user what the check in the result looked at (`check.checked`) and what it found (`check.conflicts`, or no conflicts). Report `state` and `note`. When `records` is not empty, list every record exactly as returned (type, name, value) and say where to add it. Records under a domain on Cloudflare must have the proxy (orange cloud) off. Never invent or change a record, and never offer to change DNS on another platform for them.
5. When the user says they added the records, run `site_domain_status` and report again. `pending` can take minutes and sometimes up to 48 hours. `certificate` means DNS already works and http opens, and only the HTTPS certificate is missing: pass on the note about the certificate, which says whether Delion Bot already applied for a free EdgeOne certificate with the user's Tencent Cloud API key and at which step it is or why it failed, and do not ask the user to change DNS records. Never ask the user for that key; it is saved in Settings › 网站发布 › EdgeOne. Right after a bind the platform may not list the domain yet; `site_domain_status` still returns it as `pending`, and `site_list` shows it in `pendingDomains`.

Once a domain is `active`, it is the address to give visitors, and the 网站 page copies and opens it.

## Delete

Run `site_delete` with the `siteId` only after the user confirms. It deletes the project on the platform and removes it from the registry. DNS records the user added by hand for a custom domain stay at their DNS provider; remind them to remove those.
