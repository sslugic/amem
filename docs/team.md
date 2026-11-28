# amem for teams

Share memory with your teammates, so every agent on the team knows what one of you learned: how to deploy, which test is flaky, why a decision was made.

It runs on a server **your team** controls: a spare machine, a VM in your cloud account, or a container next to your other internal tools. Nothing goes to amem or any other cloud. It is free.

## How it works

- **Each person keeps their own amem.** Memory stays local; agents keep reading it through the usual hooks and MCP tools.
- **You choose what to share.** Open a fact in the dashboard's Memory page and click **Share with team**, or run `amem team share <factId>`. Personal memory never leaves your machine unless you share it.
- **An admin approves it.** Members' shares wait in the admin's review queue. Admins' own shares go straight through. Small teams can approve everything automatically (`--auto-approve`).
- **Everyone's agents get it.** amem pulls approved facts every few minutes (while the dashboard runs) into the memory for the same repo or workspace on each teammate's machine. A repo is matched by its git remote, so every clone gets the same facts.
- **Retired facts disappear** from teammates on their next sync.

## Start a server

You need Node 20 or newer on the server.

```bash
npm install -g @iamem/amem
amem team serve --data /srv/amem-team --host 0.0.0.0 --port 7850 --name "Acme"
```

The first start prints a one-time **admin invite**. Join with it from your own machine:

```bash
amem team join https://amem.acme.internal <admin-invite> --name "Your name"
```

Then invite teammates from the dashboard's **Team** page, or:

```bash
amem team invite            # a member invite, valid 72 hours, works once
amem team invite --admin    # another admin
```

Teammates join from their **Team** page (paste the address and invite) or with `amem team join <server> <invite>`.

### Use HTTPS

Anything beyond `127.0.0.1` should be behind HTTPS. Either give the server a certificate:

```bash
amem team serve --data /srv/amem-team --host 0.0.0.0 --tls-cert /etc/amem/cert.pem --tls-key /etc/amem/key.pem
```

or keep it on `127.0.0.1` and put your usual reverse proxy in front. With Caddy:

```
amem.acme.internal {
  reverse_proxy 127.0.0.1:7850
}
```

### Keep it running

systemd (`/etc/systemd/system/amem-team.service`):

```ini
[Unit]
Description=amem team server
After=network.target

[Service]
User=amem
ExecStart=/usr/bin/env amem team serve --data /srv/amem-team --host 127.0.0.1 --port 7850 --name "Acme"
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Docker Compose:

```yaml
services:
  amem-team:
    image: node:22-slim
    command: sh -c "npm install -g @iamem/amem && amem team serve --data /data --host 0.0.0.0 --port 7850 --name Acme"
    volumes:
      - ./amem-team-data:/data
    ports:
      - "127.0.0.1:7850:7850"   # put your HTTPS proxy in front
    restart: unless-stopped
```

The admin invite appears in the container's logs on first start (`docker compose logs amem-team`).

### Back it up

Everything lives in one SQLite file, `<data>/team.db`. Back it up like any SQLite database, for example:

```bash
sqlite3 /srv/amem-team/team.db ".backup '/backups/amem-team-$(date +%F).db'"
```

## Commands

| | |
|---|---|
| `amem team serve --data <dir> [--host] [--port] [--name] [--tls-cert --tls-key] [--auto-approve]` | Run the server |
| `amem team join <server> <invite> [--name]` | Join a team from this machine |
| `amem team status` | Which team, as whom, last sync |
| `amem team share <factId...> [--workspace <name>]` | Share facts from this repo or workspace |
| `amem team sync` | Pull approved facts now (the dashboard does this every few minutes) |
| `amem team review` / `review approve <id>` / `review reject <id>` | Admins: the approval queue |
| `amem team retire <id>` | Remove a shared fact for everyone (authors and admins) |
| `amem team invite [--admin] [--hours N]` | Admins: create a one-time invite |
| `amem team members` / `remove <memberId>` | Admins: who is in the team; revoke access |
| `amem team leave` | Disconnect this machine (pulled facts stay) |

## Security

- **Your infrastructure only.** The server makes no outbound calls and sends nothing to amem.
- **Tokens and invites are stored as SHA-256 hashes.** Invites work once and expire. Removing a member revokes their token at once.
- **Files are private.** The server database and each person's `~/.amem/team.json` (which holds their token) are created with mode 600.
- **Secrets are refused** before a fact leaves your machine and again on the server, which also records the attempt.
- **Audit log.** Joins, shares, approvals, rejections, retirements, invites and removals are logged; admins can read it at `GET /v1/audit`.
- **Personal memory stays personal.** Only facts someone explicitly shares are sent, and only to the space for that repo or workspace.
- Use HTTPS for anything that leaves the machine; `amem team serve` warns when it listens on the network without TLS.
