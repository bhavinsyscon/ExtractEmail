# Enquiry email service

Reads enquiry emails, pulls out the shipment details with a small local AI model, and creates an enquiry in the database for each email.

It runs **separately** from the current email service (`index.js`), with its own folder, `.env`, PM2 process name and log files. Nothing in `index.js` is used or changed.

## How it works

Every 60 seconds the service runs one round:

1. **Read mailboxes.** It reads the active mailboxes from `tblEmailReaderConfiguration` in the database set by `DB_NAME`.
2. **Get new emails.** It opens each inbox **read-only** and fetches only emails newer than the last one it processed. The last processed email per mailbox is kept in `state/mailboxes.json`, so the service never relies on the read/unread flag. Emails are never moved or deleted.
3. **Extract.** The model (Ollama `qwen3:1.7b`, CPU only) reads the email and fills 10 fields: trade terms, origin, destination, mode, gross weight, weight unit, packages, commodity, FCL/LCL and volume. The code then removes any value that isn't really in the email.
4. **Save.**
   1. Text is matched to master-data IDs: ports, trade terms, units, FCL/LCL and business segment.
   2. `spInsertEnquiry` creates the enquiry and its enquiry number, the same call the current service makes.
   3. An `UPDATE` fills in the extracted columns.
5. **Mark as read.** Once the enquiry is saved, the email is marked as read in the mailbox. Emails that were skipped (sender not allowed) or failed stay **unread**, so they stand out. `MARK_AS_READ=0` turns this off.
6. **Log.** Each event goes to the console, and each enquiry gets a line in `logs/`.

**Every email becomes its own enquiry**, including replies and forwards. If extraction fails, the enquiry is still created with the email text, as it is today.

**First start:** the service notes where each inbox is now and handles only emails that arrive **after** that. Old emails are not turned into enquiries.

## Files

| File | What it does |
|---|---|
| `service.js` | Main loop: mailboxes, then emails, then extract, then save, then log |
| `lib/mailbox.js` | Read-only IMAP reading; remembers the last processed email |
| `lib/extract.js` | Cleans the email, asks the model, checks the answer |
| `lib/fields.json` | The 10 fields and their descriptions for the model |
| `lib/save.js` | Matches text to IDs, inserts the enquiry, updates the columns |
| `lib/db.js` | Database connection (`DB_NAME` decides which database) |
| `lib/log.js` | Log files |
| `test/run-tests.js` | Accuracy test on 13 labelled emails (read-only) |
| `ecosystem.config.js` | PM2 settings |
| `Dockerfile`, `docker-compose.yml` | Docker setup (instead of PM2) |

## Switching from test to production

Make this one change in `.env`:

```
DB_NAME=sysconTE   ->   DB_NAME=Syscon
```

Mailboxes, master data and new enquiries all follow `DB_NAME`.

At the same time, **stop the current service (`index.js`) reading those mailboxes**. If both run, every email becomes two enquiries.

Then delete `state/mailboxes.json`, so that production starts from "now" and doesn't pick up from where the test mailbox stopped.

## Deploying on the Linux server

You need Node 18 or newer, PM2, and about 3 GB of free RAM for the model.

**1. Install Ollama and the model (once)**

```bash
curl -fsSL https://ollama.com/install.sh | sh          # installs Ollama and its system service
ollama pull qwen3:1.7b
```

Ollama listens on `127.0.0.1:11434` only, so it isn't reachable from outside the server.

**2. Get the code (in its own folder, not the current service's folder)**

```bash
git clone https://github.com/bhavinsyscon/ExtractEmail.git /opt/ExtractEmail
cd /opt/ExtractEmail
npm ci --omit=dev
cp .env.example .env && nano .env     # DB settings, DB_NAME=sysconTE for testing
chmod 600 .env
```

**3. Test once**

```bash
node service.js --once                # first run: notes the inbox position, creates nothing
```

Send a test email to the mailbox, then run `node service.js --once` again. It should log `-> enquiry #...`.

**4. Run it all the time with PM2**

```bash
pm2 start ecosystem.config.js
pm2 save                              # remember it across reboots
pm2 startup                           # once per server: prints a command to run with sudo
```

The current service's PM2 process is not touched. `pm2 list` shows both, under different names.

**Daily use**

| Task | Command |
|---|---|
| Status | `pm2 list` |
| Live log | `pm2 logs enquiry-service` |
| Restart after a change | `git pull && npm ci --omit=dev && pm2 restart enquiry-service` |
| Stop | `pm2 stop enquiry-service` |
| Accuracy check after changing `extract.js` or `fields.json` | `npm test` |

## Deploying with Docker (instead of PM2)

Use **either** Docker **or** PM2 on a server, never both. Two copies would create every enquiry twice.

`docker-compose.yml` starts two containers:

| Container | What it runs |
|---|---|
| `ollama` | The model, CPU only. Models are kept in the `ollama-models` volume. It has no open port, so only the service container can reach it. |
| `enquiry-service` | This service. It uses the DB settings in `.env`, and `OLLAMA_URL` is set to the `ollama` container automatically. |

You need Docker with Compose v2, and about 3 GB of free RAM.

```bash
git clone https://github.com/bhavinsyscon/ExtractEmail.git /opt/ExtractEmail
cd /opt/ExtractEmail
cp .env.example .env && nano .env && chmod 600 .env   # DB settings, DB_NAME=sysconTE for testing
mkdir -p state logs && sudo chown 1000:1000 state logs  # the container runs as user 1000 ("node")

docker compose up -d ollama
docker compose exec ollama ollama pull qwen3:1.7b      # once; kept in the volume
docker compose up -d --build
```

**Daily use**

| Task | Command |
|---|---|
| Status | `docker compose ps` |
| Live log | `docker compose logs -f enquiry-service` (also in `./logs`) |
| Update after `git pull` | `docker compose up -d --build` |
| One test round | `docker compose run --rm enquiry-service node service.js --once` (stop the running one first) |
| Accuracy test | `docker compose run --rm enquiry-service npm test` |
| Stop | `docker compose down` (the model and `state/` are kept) |

`state/` and `logs/` are folders on the server mounted into the container, so they survive restarts and updates.

**Never run `--scale`.** Inside a container the single-copy lock can't see processes in other containers.

**Already running Ollama on the server?** Remove the `ollama` service from `docker-compose.yml`. Then set `OLLAMA_URL=http://host.docker.internal:11434` and add `extra_hosts: ["host.docker.internal:host-gateway"]` to `enquiry-service`. Ollama must also listen beyond `127.0.0.1`.

**Moving a running server from the old folder (`fetchEmailService/enquiry-service`) to this repo.** Copy `state/` as well as `.env`. Without `state/`, the service starts again "from now" and skips emails that arrive during the move.

```bash
cd /path/to/old/enquiry-service && docker compose down        # stop the old copy first
git clone https://github.com/bhavinsyscon/ExtractEmail.git /opt/ExtractEmail
cp -a .env state logs /opt/ExtractEmail/
cd /opt/ExtractEmail && docker compose up -d --build           # same project name: the downloaded model is reused
```

## Logs

- `logs/service-YYYY-MM-DD.log` has one line per event:

  ```
  2026-12-09 14:02:35 INFO    uid 55 -> enquiry #2045 ENQ/MUM/EAF/00021/ | 7/10 fields | 14977 ms latest-first | MUMBAI AIRPORT (BOM) -> Hargeisa, Somaliland [export] | Fwd: PACK_000092.
  ```

- `logs/enquiries-YYYY-MM-DD.jsonl` has one JSON line per enquiry. It records:
  - what the model extracted
  - which values the checks removed (`dropped`)
  - what was saved, as IDs
  - the enquiry ID and number

  Use it to review the quality of the extraction.
- `logs/usage-YYYY-MM-DD.jsonl` has one JSON line per hour with resource use (see below).
- Log files older than `LOG_KEEP_DAYS` (default 30) are deleted automatically.

## Resource usage (for planning)

The service records how much time, CPU and memory the extraction uses. These numbers can answer questions like: is the server big enough, is another model affordable, can more mailboxes be added?

**At start** it writes one line describing the machine:
`Machine: 16 CPU (...), RAM 15.4 GB, Node v20..., linux`

**Per email** it writes a line in the service log:
```
usage: total 7019 ms (extract 6802, save 210) | tokens in/out 512/98, 1 model call(s) | AI cores 2.8 of 16 | server CPU 24% | RAM model 1799 MB, free 2270 MB
```
The same numbers, in full, go into the `usage` block of that email's line in `enquiries-*.jsonl`.

**Every hour** it writes a summary, both in the service log and in `usage-*.jsonl`:
```
Hourly usage: 12 email(s), 0 extraction failure(s), 0 error(s) | extract avg 9800 ms max 21000 ms | tokens in/out avg 900/95 | AI cores avg 2.8 max 3.4 of 16 (hour avg 0.1) | server CPU hour 6%, while extracting 24% | RAM service 80 MB, model 1800 MB, free 5200/15720 MB
```

| Number | Meaning | Use it to decide |
|---|---|---|
| `extractMs` (avg / max) | Model time per email | If the max approaches `POLL_SECONDS × emails per round`, the service falls behind: you need a faster CPU or fewer mailboxes per server |
| `inTokens` / `outTokens` | Size of the email read / answer written | Long emails cost more time; tune `MAX_CHARS` in `extract.js` |
| `model.calls` | 1, or 2 for threads read "latest-first" | Extra cost of thread handling |
| `loadMs`, `modelLoads` | The model had to be loaded into RAM again (about 8 s) | If this happens often, the model is being unloaded: set `OLLAMA_KEEP_ALIVE=-1` |
| `aiCores` (avg / max) | CPU cores the model (Ollama) actually used while extracting. Measured as CPU time ÷ elapsed time, so 2.8 means 2.8 cores busy on average | How many cores to reserve for the AI. Compare with `cpuCount` |
| `aiCoresHour` | AI cores averaged over the whole hour, idle time included | The AI's real share of the server over a day |
| `cpuPercent` | Whole-server CPU while that email was handled; `cpuPercentHour` covers the whole hour | Whether the server has room for more mailboxes, or a bigger model |
| `modelRamMb` | RAM used by the loaded model (from Ollama) | Whether a larger model (for example 4B) would fit |
| `freeRamMb` / `totalRamMb` | Free memory on the whole server | Memory left for other services on the same server |
| `serviceRamMb` | This Node process only | Should stay well under 500 MB; PM2 restarts it above that |

CPU and free RAM are measured for the whole server, Ollama included. In Docker they show the host's figures.

`aiCores` is read from the Ollama processes (`ollama` and its model runner, `llama-server`). In Docker, Ollama runs in another container that the service can't see, so `aiCores` is empty there. Use `serverCores` instead; the model is most of that figure.

**Limiting the AI's cores:** set `OLLAMA_NUM_THREAD` in `.env` (empty means Ollama decides). This was measured on an 8-core laptop, one email each:

| Limit | Time per email | AI cores used |
|---|---|---|
| 2 | 10.4 s | 0.8 |
| 4 | 7.6 s | 1.6 |
| 8 | 6.9 s | 2.9 |
| none | 6.8 s | 2.8 |

A limit of 4 costs about 10% speed and leaves the other cores free for other services on the same server. Repeat this test on the server with its own logs before choosing a value.

## When something goes wrong

| What you see | What happens |
|---|---|
| Mailbox can't be read (password, network) | Logged as an error; the other mailboxes continue, and it retries next round |
| Model not running or too slow | The enquiry is still created with the email text, and a warning is logged |
| Database error on one email | Retried in the next 2 rounds, in order. After 3 failures that email is skipped, and the log says to check it by hand |
| Process crashes | PM2 restarts it after 10 s. Progress is saved after every email; at most the one email being saved at that moment could be created twice |

## Settings (`.env`)

See `.env.example`. The main ones:

| Setting | Meaning |
|---|---|
| `DB_NAME` | Which database to use (`sysconTE` or `Syscon`) |
| `POLL_SECONDS` | Seconds between rounds |
| `OLLAMA_MODEL` | Which model extracts the fields |
| `OWN_ADDRESS_WORDS` | Words from our own office addresses, so a signature address is never used as origin or destination |
