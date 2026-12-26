# Remote access: your dashboard on any device

Open your dashboard from a phone or another computer without opening a port. Your hub (the Yardmaster program on your main computer) makes one outgoing connection to a relay on Cloudflare. The relay serves the page and passes requests to your hub.

Remote access is off until you turn it on.

## What works when

Your dashboard link opens at any time. What it shows depends on the hub computer:

| Hub computer | What you see |
|---|---|
| Awake, with Yardmaster running | Live: new events, agent activity and changes arrive within seconds, and you can manage work. |
| Asleep, offline, or Yardmaster stopped | On a paired device, the last board that device saved, with its time and the computer's name, marked as not live. Some changes are queued on the device and sent later. The page updates by itself when the computer is back. |

The relay stores no board, so a device sees only what it saved itself. A new device cannot be paired while the hub computer is away. Work runs on your computers, never on the relay.

To have live data and work around the clock, run the hub on a computer that stays on: a desktop that does not sleep, a home server or a VPS. Install Yardmaster and your coding agents there, sign the agents in, clone your projects, and set up remote access on that computer. A second hub is separate: tasks and paired devices stay with the hub they were made on.

## Set up

You run your own relay on Cloudflare. From a clone of the repository, with a Cloudflare account:

```sh
npm install -g cf
cf auth login
npm ci
npm run relay:deploy
```

It prints the relay's address. On your hub computer, connect to it, and keep the hub running in the background:

```sh
ym cloud setup --url https://YOUR-RELAY
ym service install
```

Yardmaster remembers the address, so you give it once. The relay serves its own copy of the dashboard: after you update Yardmaster, pull the repository and run `npm ci` and `npm run relay:deploy` again. A hub and a relay of different versions keep working together, but live updates need both to be current.

## Add a phone or another computer

This opens your dashboard on another device. To let another computer run tasks, use `ym pair invite` instead: [FLEET.md](FLEET.md).

On your hub computer:

```sh
ym cloud invite
```

Scan the QR code with the phone's camera, or open the link on the other device. Your code and a name for the device are filled in; press **Pair this device**. The link works once, for 10 minutes. A coding agent that runs the command gets the link without the picture.

The code sits after `#` in the link. Browsers do not send that part when they load a page, and the dashboard removes it from the address bar before it does anything else.

To use a code you choose yourself, more than once:

```sh
ym cloud code "..."
```

Open your dashboard link on the device and type it. Yardmaster never puts this code in a link.

## Access code rules

A new access code must be 12 to 64 characters long, use at least 5 different characters, and not be the example code. A few unrelated words work well. A shorter code set with a source build before this rule keeps working; replace it with `ym cloud code "..."`.

A code belongs to the first hub that uses it. If you reinstall Yardmaster and the hub gets a new id, your old code can stay with the old hub for up to 30 days: choose a new code, or use `ym cloud invite`. Pairing stops for a few minutes after 15 attempts from one network.

## Manage access and devices

A device you use stays paired: its 30 days start again about once a day while you use it, for up to 180 days in all. Then pair it again. A device nobody uses is signed out after 30 days. A session with a length you chose (`ym dashboard invite --session-ttl-ms`) keeps that length.

Run these on the hub computer:

```sh
ym cloud status                 # check remote access
ym cloud code "..."             # set or change the access code
ym cloud clear-code             # remove the access code
ym cloud invite                 # add a device with a link that works once
ym cloud off                    # turn remote access off
ym dashboard devices            # list paired devices, with when each was last used
ym dashboard revoke DEVICE_ID   # end a device's access; an open page closes within seconds
```

Changing or removing the access code does not sign out paired devices. If someone else may know it, change it, then look through `ym dashboard devices` and revoke any device you do not recognize.

A paired device can view and manage work, projects and tasks, connect a coding agent installed on the hub computer, and set up a project there. It cannot change access codes, create invitations or change remote access. Pair only devices you trust: tasks run agents on your computer.

## Cloudflare's free plan

A relay for one person fits the free plan. The [limits](https://developers.cloudflare.com/durable-objects/platform/pricing/) that matter, per day for your whole Cloudflare account:

| Limit | What uses it |
|---|---|
| 100,000 requests | Each request a page makes. An open page uses about 270 an hour while nothing changes. While work changes all the time it uses up to about 1,800 an hour, and about twice that with a running task open. |
| 13,000 GB-seconds of running time | The relay runs only while it handles something and sleeps in between, open pages included. A page still open from an earlier version keeps it awake: one, all day, uses about 11,000. Reload such pages after you deploy. |

A computer that runs tasks for your hub uses about 5 requests an hour while idle and up to about 300 while a task is running, plus about 15 to start and finish a task. An open coding agent session there adds about 12 an hour while idle.

A hidden page and a closed one use nothing, and a hub with no page open uses almost nothing: Cloudflare answers its connection checks without waking the relay or charging for them. When a limit is reached, the link stops working until 00:00 UTC. Your hub and its work are not affected.

## What passes through the relay

**Computers that run tasks** are encrypted end to end: the relay sees their addresses, and the size and time of messages, and nothing else ([FLEET.md](FLEET.md#what-the-relay-can-see)).

**The dashboard is not.** Your browser connects to the relay over HTTPS, and your hub connects to the relay over a separate encrypted connection. Dashboard requests and answers, live events and agent activity, the access code when it is typed, and the device's sign-in token pass through the relay in readable form. Events and activity are sent only while a paired device has the page open.

The relay stores a random hub id, a hash of the hub's secret, the computer's name, the Yardmaster version, when the hub was last seen, and hashes of the active codes. It does not give the name or the time to a browser. The hub stores a salted hash of the access code and the same lookup hash the relay gets. Whoever runs a relay can read the dashboard traffic that passes through it, and could use a paired device's token to add tasks, which run on your computers. Use only your own relay or one run by someone you trust.

## Without a relay

For private HTTPS pairing without a relay, see [FLEET.md](FLEET.md).
