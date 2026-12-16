---
name: deploy-site
description: Publish a static website (a single HTML page or a front-end build output) to the user's own Cloudflare, Netlify, Vercel or EdgeOne account, update a site published earlier, or delete one.
---

# Deploy a static website

Publishing makes every uploaded file public on the internet. Delion Bot does not host sites; it uploads to the platform account the user configured in Settings › 网站发布.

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

- New site: pick a short `projectName` (lowercase letters, digits, hyphens). Omit `siteId`. If the platform already has a project with that name, the tool refuses rather than overwrite it; choose another name.
- Update: pass that site's `siteId`. The platform and name stay the same.

## 4. Publish

Call `site_deploy` with `path`, `projectName`, and `provider` when the user picked a platform. EdgeOne has two separate entries with their own tokens: `edgeone` is the international site (edgeone.ai) and `edgeone-china` is the China site (cloud.tencent.com). The app shows the user a confirmation with the file count, total size, platform and whether an existing site is overwritten.

Report the `url` and, when present, `customDomain`. Default `workers.dev`, `netlify.app` and `vercel.app` addresses are often unreachable from mainland China; a custom domain bound on the platform works better. For EdgeOne, `previewUrl` is a temporary link; long-term access needs a custom domain.

On failure, pass the platform's `message` to the user as returned. Retry only when `retryable` is true, and wait before retrying a rate limit.

## Delete

Run `site_delete` with the `siteId` only after the user confirms. It deletes the project on the platform and removes it from the registry.
