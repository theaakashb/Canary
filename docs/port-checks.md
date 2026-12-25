# Port checks

A port check opens a TCP connection to a port on a host, measures how long that
took, and closes it. Use it for things that do not speak HTTP: databases, mail,
SSH, game servers. Canary sends nothing and reads nothing, so `up` means that
something accepted the connection. It does not say whether the service behind
the port works.

## Add one

In the dashboard, choose **Port** under **Add monitor** and fill in the host and
the port. Through the API it is a pull monitor whose `url` is `tcp://host:port`:

```sh
curl -X POST https://canary.example.com/api/v1/monitors \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Database - Example", "type": "pull", "url": "tcp://db.example.com:5432", "interval_seconds": 60}'
```

The form cannot turn a saved web monitor into a port monitor, or the other way
round. Add a new monitor, or change `url` through the API.

An IPv6 address goes in brackets: `tcp://[2001:db8::1]:22`. The settings that
only make sense for a web address (`method`, `expected_status`,
`follow_redirects`, `ignore_tls`, `basic_auth`, `request_headers`, `keyword` and
`json_path`) are refused.

## Results

| Result | When |
|---|---|
| `up` | The connection opened within the timeout. |
| `degraded` | It opened, but slower than the monitor's latency threshold. |
| failure | The port is closed or silent, the name does not exist, or Canary refuses the target. |

Two failures in a row make the monitor `down`, or
[the number you set](http-checks.md#failed-checks-until-down), as for a web
check. History, alerts, pauses and the schedule are the
same too. The latency includes looking up the name.

## On Docker / Node

Private and local hosts are allowed, and so is every port.

## On Cloudflare

Cloudflare does not let a Worker connect everywhere
([its documentation](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations)).
Canary refuses these when you save:

- private-network and local hosts, as for web checks;
- port 25;
- addresses that belong to Cloudflare.

A name is not looked up when you save. **If a host is behind Cloudflare's proxy,
its name leads to a Cloudflare address and the check fails**, whatever the port.
Use a web monitor for it. Cloudflare gives the same error for a closed port, an
unknown name and an address it blocks, so the message names all three.

Each port check counts as one web check toward the 40 a minute.

A silent port can keep its connection busy until the end of the run, and a
Worker has only six. So port checks run after the web checks, three at a time,
and after three silent ports the remaining port checks wait for the next
minute. Web checks get their places in a run first, then ports that worked last
time, then failing ports, so waiting ports never delay a web check. The one
exception is a [device at home](two-canaries.md#let-the-backup-see-your-home)
that shows "no data" because home can't be reached. It goes behind the ports
that worked and three failing ones, but for 10 of every 29 minutes it goes before
all ports. So once home is back, ports hold up its next check by 29 minutes at
most, and usually not at all. That holds if the device would get a place within
5 minutes without the ports. Very close to the monitor limit it can take longer.
A device whose monitor follows redirects is
[also tried once every interval](two-canaries.md#let-the-backup-see-your-home).
While home stays unreachable and its devices fill
every place left, ports can wait those 10 minutes too.

With many silent ports, port checks run late: a failing port gets its turn about
every N / 3 minutes when N ports are failing, or at its own interval if that is
longer. With 45 silent ports that is every 15 minutes, and it can take that long
to see that one works again. Until its turn a port keeps showing its last state.

The monitor limit leaves room for ports. If you moved more web checks from Docker
than that limit allows, ports may not run until you remove some or check them
less often.

Port checks also need time at the end of the run. In a minute in which 37 or
more web checks wait the full 8 seconds without an answer, a port with the usual
8-second timeout is not checked.

## Going back to an older version

A version without port checks reports every port monitor as down. Pause them
before you go back.

## On a backup

The [settings copy](two-canaries.md) includes port checks that a backup on
Cloudflare can make. Settings on the main Canary lists the others: hosts at home,
port 25 and hosts behind Cloudflare. If the backup runs a version without port
checks, everything else is still copied. After you update it, they follow with
the next copy, within a day.
