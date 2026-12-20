# Operations

## Publish

Publish only index.html, assets/ and apps/ to any static web host. No build step or server-side application is required. Use HTTPS. Restrict access at the hosting/reverse-proxy layer when publishing nonpublic content; do not use a URL as an access-control mechanism.

## Maintain

An external Agent or human reads local source material, transforms it into the final static HTML, reviews changes and commits to Git. Keep raw private documents outside the public document root. All sample content should remain marked as such until replaced by verified data.

To add an application, create apps/<slug>/index.html, use relative asset links, and update the homepage links and application navigation. Each page should load independently, including from a subdirectory.

Rollback via Git revert or redeploy an earlier commit. The legacy server version is preserved on legacy/pocketbase and has its own installation and migration instructions; old deployment processes must be replaced separately with static hosting.
