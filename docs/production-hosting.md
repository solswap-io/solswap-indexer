# Production Hosting

Where the production indexer can run without a monthly bill, and the exact steps to
install, check and roll it back. Nothing here has been deployed. The steps were
rehearsed in a local Linux VM on 2026-12-31, except the DNS record, the real
certificate and the publication of the image.

`docs/production-cutover.md` gives the order of a release around these steps.

## The address

Production is `https://indexer.solswap.io`.

- `solswap.io` belongs to the project, and the name does not exist yet, so nothing has
  to be moved or taken over.
- It can point at another server later by changing one DNS record. Releases, wallets and
  evidence keep the same address.
- The release checks of all three repositories accept it. They refuse
  `si.soramitsu.io`, which serves testnet and other products, and `test.solswap.io`.

`serviceId` stays `si.soramitsu.io` in every answer. It is a fixed name that the web
release and Fearless Wallet compare, not an address. A separate deployment behind
`https://si.soramitsu.io` for Fearless Wallet sets `PUBLIC_BASE_URL` to that address.
It cannot serve as evidence for a Solswap release.

## What the service needs

Measured on 2026-12-31 with the production image and the limits of
`docker-compose.production.yml`:

| Resource | Measured | Limit |
| --- | --- | --- |
| Memory | 45 to 91 MiB idle, 74 MB peak during 600 requests per second | 512 MB, no swap |
| CPU | under 1 % idle, up to 80 % of one core at 600 requests per second | 1 core |
| Processes | 24 | 128 |
| Disk | 91 MB image to transfer, 431 MB unpacked, no data directory | 50 MB of logs |
| State | none: every restart starts empty | |

RPC calls for one answer that is not cached:

| Answer | First time | Again |
| --- | --- | --- |
| Health | 2 | 2, at most once every 5 seconds |
| Page of the SS/XOR market with 16 transactions | 20 | 2 to 5 |
| Wallet balances | 5 | 5 |
| Wallet history of 50 transactions | 53, without retries | 53 |

The market pages were measured against the testnet programs, because mainnet has none.
Every other number comes from mainnet.

### RPC provider

The provider, not the server, sets the limit.

| Provider without cost | Result |
| --- | --- |
| `api.mainnet-beta.solana.com`, no account | About 10 transactions per 10 seconds, so a page of 16 fails with HTTP 503. The official testnet endpoint refused such pages in the same way, and there all four market routes worked with `MARKET_SCAN_LIMIT=8`, `ACCOUNT_SCAN_LIMIT=8` and `RPC_BATCH_SIZE=8`. Solana does not intend these endpoints for production. |
| `solana-rpc.publicnode.com`, no account | One transaction per batch, 10 accounts per call, and no wallet balances. Liquidity pages and balances fail. |
| Helius free plan, account needed | 1,000,000 credits a month and 10 requests per second. Not tested. |
| Alchemy free plan, account needed | 30,000,000 compute units a month. Not tested. |

`ops/production.env.template` holds the small limits, so the service starts without an
account. With them, entry prices cover only the last 8 transactions of a wallet, and a
request for more than 8 wallet transactions answers HTTP 400. Use the public endpoint only
until the owner has a free key, then remove the two scan limits. One market answer that
is read once a minute for a month costs about 170,000 calls. Before finalized transactions
were kept in memory it cost about 860,000.

## Free hosting compared

Prices and limits as published on 2026-12-31.

| Option | Cost | Fit |
| --- | --- | --- |
| **A server that the project already has** | 0, already paid for | Always on, already has nginx and TLS. Shared with other services, see below. |
| Oracle Cloud Always Free | 0, needs a card to register | 2 Arm cores and 12 GB. Oracle may reclaim an instance that is idle for 7 days, and this service is idle most of the time. |
| Fly.io free plan | 0 up to 5 USD of usage a month, needs a card | 512 MB costs 4.39 USD a month. Usage above 5 USD is charged. |
| Render free | 0 | Stops after 15 minutes without requests. Render says not to use it for production. |
| Koyeb free | 0 | 0.1 CPU, 512 MB, stops after an hour without requests. |
| Google Cloud e2-micro | 0 for the VM in three US regions, needs a card | 1 GB of traffic a month, and the public IPv4 address may cost about 3.65 USD a month. |
| Bunny Magic Containers | not free | 0.02 USD per CPU hour and 0.005 USD per GB hour. |

Sources, read on 2026-12-31:
[Oracle](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
[Fly.io plan](https://fly.io/changelog/introducing-the-free-plan.md) and
[prices](https://fly.io/pricing),
[Render](https://render.com/docs/free),
[Google Cloud](https://docs.cloud.google.com/free/docs/free-cloud-features),
[Bunny](https://docs.bunny.net/magic-containers/pricing),
[Helius](https://www.helius.dev/docs/billing/plans) and its
[rate limits](https://www.helius.dev/docs/billing/rate-limits),
[Solana public endpoints](https://solana.com/docs/references/clusters).
The Koyeb limits and the statement about the Solana endpoints come from search results,
because both pages refused the request. The limits in the provider table were measured.

**Recommendation: the existing server.** It is the only option that is free, always on
and has no charge above a limit. Oracle Cloud is the fallback if the server fails the
checks below: the steps are the same on any Linux server with Docker, nginx and systemd,
and only the DNS record changes.

## Risk of sharing the server

| Shared with other services | What separates it | What remains |
| --- | --- | --- |
| Files and state | Own directories, a read-only container, no volumes. The indexer has no state. | None for the data of the others. |
| Users and rights | Container user `node`, no capabilities, `no-new-privileges`. | A flaw in the kernel or in Docker crosses this line. Anyone in the `docker` group is root. |
| Ports | `127.0.0.1:8788` only. | The port may be taken, see the checks. |
| Secrets | The indexer signs nothing and has no key. Its only secret is the RPC URL. It cannot read the keys of other services. | Someone with root on the server can read the RPC URL and change what the indexer answers. |
| Memory, CPU, logs | 512 MB, 1 core, 128 processes, 50 MB of logs | Disk and network are shared. |
| Address of the server | | RPC limits per address and a block of the address hit all services. |
| nginx | Own files | A bad reload affects every site. Always run `nginx -t` first. |
| Failure of the server | | Everything on it goes down together. |

If the indexer is down, the web app shows no history, charts or portfolio values. Trading does
not depend on it. A wrong answer can mislead someone who reads it but cannot move funds.

## 1. Check the server first

Read-only commands. They print no secrets. Stop if a result does not match.

```sh
uname -m                                             # x86_64 or aarch64: build the image for it
. /etc/os-release; echo "$PRETTY_NAME"
free -m; df -h /var/lib /opt; nproc; uptime           # 1 GB of memory and 2 GB of disk free
docker --version; docker compose version              # both must exist
systemctl is-active docker nginx
docker info --format '{{.Driver}} {{.DriverStatus}}'  # decides how the image gets here, step 2
ss -ltnp | grep -E ':(80|443|8788)\b'                 # 80 and 443 nginx, 8788 unused
ip route | grep -F 172.31. || echo free               # 172.31.88.0/29 must be unused
docker network ls -q | xargs -r docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}'
nginx -T 2>/dev/null | grep -nE 'server_name|listen|default_server' # no indexer.solswap.io yet
ls -d /opt/solswap-indexer /etc/solswap-indexer       # must not exist
command -v certbot && ls /etc/letsencrypt/renewal     # how certificates are renewed today
getent group docker                                   # who has root through Docker
systemctl --failed                                    # note what already fails
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://api.mainnet-beta.solana.com/health
```

If Docker is missing, decide before going on. Installing it changes the firewall rules of
a server that others use.

## 2. Bring the image to the server

On the computer that has the release commit, build for the server:

```sh
docker buildx build --platform linux/amd64 --load -t "solswap-indexer:$RELEASE_COMMIT" .
```

**Through a registry.** This works with every Docker version. GitHub's container registry
is currently free. This repository is public, so the image discloses nothing new.

```sh
docker tag "solswap-indexer:$RELEASE_COMMIT" "$SOLSWAP_INDEXER_IMAGE_REPOSITORY:$RELEASE_COMMIT"
docker push "$SOLSWAP_INDEXER_IMAGE_REPOSITORY:$RELEASE_COMMIT"
```

The last line of the output is the digest.

**Without a registry.** This works only if `docker info` on the server shows
`io.containerd.snapshotter.v1`. An older image store forgets the digest, and the service
then refuses to start.

```sh
docker save "solswap-indexer:$RELEASE_COMMIT" | gzip > solswap-indexer.tar.gz
shasum -a 256 solswap-indexer.tar.gz                  # compare after copying
docker image inspect "solswap-indexer:$RELEASE_COMMIT" --format '{{.Id}}'
# on the server
docker load < solswap-indexer.tar.gz
docker image inspect "solswap-indexer@sha256:<digest>" --format '{{.Id}}'
```

The repository is then `solswap-indexer`, and the digest is the printed ID.

## 3. Install

From a checkout of the release commit on the server, as root:

```sh
install -d -m 0755 /opt/solswap-indexer
install -d -m 0700 /etc/solswap-indexer
install -m 0644 docker-compose.production.yml /opt/solswap-indexer/
install -m 0600 ops/production.env.template /etc/solswap-indexer/production.env
install -m 0644 ops/solswap-indexer.service /etc/systemd/system/
editor /etc/solswap-indexer/production.env            # replace every CHANGE_ME value
systemctl daemon-reload
systemctl enable --now solswap-indexer
```

`systemctl` returns only when the container's own health check has passed. If it fails,
the container is stopped, and its log names the check that refused the start:

```sh
docker logs --tail 5 solswap-indexer-indexer-1
curl -fsS http://127.0.0.1:8788/api/indexer/v1/health
```

| `reason` in the log | Meaning |
| --- | --- |
| A sentence with a variable name | That variable is wrong |
| `getSlot_failed_after_3_attempts`, `getGenesisHash_failed_after_3_attempts` | The RPC provider does not answer or limits the address |
| `unexpected_solana_genesis_hash` | The RPC provider is not on mainnet |
| `invalid_mainnet_program` | A program ID is not a deployed, upgradeable program |
| `invalid_mainnet_xor_mint`, `invalid_mainnet_ss_mint` | The mint does not exist or is not a plain SPL token |
| `invalid_dlmm_pool`, `invalid_dlmm_vault` | `SS_MINT` is set before the SS/XOR pool exists, or belongs to another pool |

## 4. Open it to the public

Each of these is visible from outside and needs the owner's approval.

1. In the DNS settings of `solswap.io`, add an `A` record `indexer` with the address of
   the server and a TTL of 300 seconds. Wait until `dig +short indexer.solswap.io` prints it.
2. Port 80 and the certificate. The file name sorts last, so that nginx does not make this
   site the default for unknown names:

   ```sh
   install -d -m 0755 /var/www/solswap-indexer-acme
   install -m 0644 ops/nginx-indexer-acme.conf /etc/nginx/conf.d/zz-solswap-indexer-acme.conf
   nginx -t && systemctl reload nginx
   certbot certonly --webroot -w /var/www/solswap-indexer-acme -d indexer.solswap.io \
     --deploy-hook 'systemctl reload nginx'
   ```

3. TLS:

   ```sh
   install -m 0644 ops/nginx-indexer.conf /etc/nginx/conf.d/zz-solswap-indexer.conf
   nginx -t && systemctl reload nginx
   ```

   If `nginx -T` in step 1 showed another directory for sites, use that one.

## 5. Verify

On the server, the other services first:

```sh
systemctl is-active nginx; systemctl --failed         # and open every other site of the server
docker stats --no-stream solswap-indexer-indexer-1
```

From another computer, with the release commit and its dependencies:

```sh
curl -sSI http://indexer.solswap.io/ | head -1        # 301
curl -sS --connect-timeout 5 "http://<server address>:8788/" || echo closed
SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production
```

The smoke check is the evidence that `docs/production-cutover.md` step 5 records. After the
programs exist, `npm run smoke:spot` compares the service with the launch.

Check `https://indexer.solswap.io/api/indexer/v1/health` from outside every few minutes. It
answers 503 when the RPC provider fails.

## Change the settings or the version

```sh
cp -p /etc/solswap-indexer/production.env /etc/solswap-indexer/production.env.before
editor /etc/solswap-indexer/production.env
systemctl restart solswap-indexer                     # a few seconds without answers
```

## Roll back

To the previous settings and image, which stays on the server until someone prunes it:

```sh
cp -p /etc/solswap-indexer/production.env.before /etc/solswap-indexer/production.env
systemctl restart solswap-indexer
```

If only the market routes are wrong, comment out `DLMM_PROGRAM_ID`, `XOR_MINT` and
`SS_MINT` and restart. Wallet routes keep working.

Take the public address away and leave the rest of the server alone:

```sh
rm /etc/nginx/conf.d/zz-solswap-indexer.conf /etc/nginx/conf.d/zz-solswap-indexer-acme.conf
nginx -t && systemctl reload nginx
systemctl disable --now solswap-indexer
```

Remove everything:

```sh
cd /opt/solswap-indexer
docker compose -p solswap-indexer --env-file /etc/solswap-indexer/production.env \
  -f docker-compose.production.yml down
rm -r /opt/solswap-indexer /etc/solswap-indexer /etc/systemd/system/solswap-indexer.service
systemctl daemon-reload
certbot delete --cert-name indexer.solswap.io
```

Then delete the DNS record. Never point the address at the testnet service instead: the web
app would show testnet data as mainnet.
