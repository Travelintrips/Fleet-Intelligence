# Fleet DEV deployment

The DEV deployment is intentionally separate from production.

## Required GitHub environment

Create an Actions environment named `fleet-dev`.

Required secrets:

- `HOSTINGER_SSH_HOST`
- `HOSTINGER_SSH_PORT`
- `HOSTINGER_SSH_USER`
- `HOSTINGER_SSH_PRIVATE_KEY`
- `HOSTINGER_SSH_KNOWN_HOSTS`
- `FLEET_DEV_DEPLOY_PATH` (required: `/opt/fleet-intelligence-dev`)

The workflow never writes application secrets to the server. The server must already contain:

`<FLEET_DEV_DEPLOY_PATH>/deploy/.env.dev`

That file must contain DEV-only database, authentication, WA Gateway and Central Finance configuration.

## Safety

- Deployment only runs manually through `workflow_dispatch`. Select the reviewed candidate branch and enter its exact 40-character commit SHA in `candidate_sha`. The validation job refuses a SHA that differs from the selected branch's workflow SHA.
- CI/typecheck/build/Docker builds must pass before SSH deployment starts.
- The deployment checks out the same validated commit in detached HEAD in the dedicated Fleet DEV path and verifies the SHA before Compose starts. It does not reset to `main`. A nonmatching path or SHA fails closed.
- Central Finance writes remain disabled by `deploy/docker-compose.dev.yml`.
- Health checks validate both the web container and Fleet API before success is reported.
