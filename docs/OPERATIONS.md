# Operations

## Publish

Publish only index.html, assets/ and apps/ to any static web host. No build step or server-side application is required. Use HTTPS. Restrict access at the hosting/reverse-proxy layer when publishing nonpublic content; do not use a URL as an access-control mechanism.

## Maintain

An external Agent or human reads local source material, transforms it into the final static HTML, reviews changes and commits to Git. Keep raw private documents outside the public document root. All sample content should remain marked as such until replaced by verified data.

To add an application, create apps/<slug>/index.html, use relative asset links, and update the homepage links and application navigation. Each page should load independently, including from a subdirectory.

Rollback via Git revert or redeploy an earlier commit. The legacy server version is preserved on legacy/pocketbase and has its own installation and migration instructions; old deployment processes must be replaced separately with static hosting.

## Publisher auto-deployment

GitHub sends `push` events for `tans/miao` to `https://hook.minapp.xin/hooks/miao`. OpenResty forwards that exact path to the loopback receiver on port 17672. The receiver verifies the raw-body signature and only queues updates to `main`. The signing secret lives in `/etc/miao-publisher/github-webhook-secret` and is passed to the receiver as a systemd credential.

Install `deploy/webhook.mjs` and `deploy/deploy.sh` into root-owned `/data/hook/miao` and the units from `deploy/systemd/` into `/etc/systemd/system`. Only the `inbox` directory is writable to the `miao-hook` service account. Enable `miao-hook.service`, `miao-deploy.path`, and `miao-deploy.timer`. The listener accepts POST at the webhook endpoint. It does not accept deployment commands or revision arguments from requests.

Install `deploy/nginx/miao.conf` in the `hook.minapp.xin` virtual host's proxy include directory. The rate-limit zone `miao_sites_management` is declared by the publisher's OpenResty configuration. Run the OpenResty configuration check before reloading.

Install `deploy/nginx/publisher.conf` as the `m.minapp.xin` virtual host. The OneAuth callback accepts HTTPS only. Both callback locations omit access logs. Use a synthetic query marker to verify that the proxy and any monitoring layers omit the query.

The deployment job reads the current GitHub `main` commit via the GitHub API, downloads that exact commit's source archive, and extracts `publisher/` into a fresh release directory. It writes the commit to `REVISION`, installs the locked runtime dependencies, switches the release symlink, restarts `miao-publisher.service` and checks the version. If startup or the version check fails, it restores the last healthy release. The timer reconciles every five minutes after an unsuccessful or missed deployment. A restart briefly interrupts this single-instance service.

Check the full commit via `curl -fsS https://m.minapp.xin/version`, or click the short commit in the publisher footer. Use `journalctl -u miao-deploy.service -n 100` and the GitHub webhook delivery history to diagnose failures. To roll back a code change, revert it on `main`; the next deployment will apply the revert. The service uses the existing persistent work catalog. Plan a compatible migration before changing its format.
