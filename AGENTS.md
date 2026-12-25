# Agent instructions

- MIAO is a static workspace. Work on main unless requested otherwise.
- Keep all runtime pages plain HTML and CSS, with relative links. Do not introduce databases, backend services, scripts executing business logic, or build dependencies.
- Process source data outside the published app. Update rendered HTML and publish via Git. Never publish credentials, private source files or sensitive unapproved data.
- New applications live at apps/<slug>/index.html. Update the workspace cards and navigation on all pages when adding/removing an application.
- Keep interfaces quiet, compact and accessible. Clearly mark fictional/demo data. Verify hyperlinks and responsive layouts before publishing.
- Do not claim that a static page provides authentication, real-time writes, or workflow execution.

## Publisher deployment

- Deploy the publisher at `https://m.minapp.xin/` from `tans/miao`'s `main` branch. `miao.minapp.xin` is the legacy service and has its own deployment.
- Push completed publisher changes to `main`. GitHub sends signed JSON push events to `https://m.minapp.xin/data/hook`. The receiver under `/data/hook/miao` validates the signature, repository, and branch before queuing deployment. A timer reconciles missed events.
- The deployment service fetches GitHub `main` into an isolated release under `/srv/miao-publisher/releases`, records the full commit in `publisher/REVISION`, switches `current`, and verifies the running version. On failure it restores the last healthy release. Keep publisher data under `/var/lib/miao-publisher` and credentials under `/etc/miao-publisher`.
- Verify each deploy against `origin/main` with `https://m.minapp.xin/version`. The publisher footer shows the short commit and links to the full GitHub commit.
- Source for the server-side hook is in `deploy/`. When changing the hook or its systemd units, install the reviewed files in `/data/hook/miao` and `/etc/systemd/system` before testing a GitHub push. See [deployment operations](docs/OPERATIONS.md#publisher-auto-deployment).
