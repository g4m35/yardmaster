# Use Yardmaster from any device

Open your Yardmaster dashboard from a phone or another computer without opening a port. Your hub makes one outgoing connection to a relay on Cloudflare. The relay serves the page and passes requests to your hub.

Cloud access is off until you turn it on. Your hub must be running and online; the relay cannot do work by itself. Queued work runs on your computer.

## Set up

You run your own relay on Cloudflare. From a clone of the repository, with a Cloudflare account:

```sh
npm install -g cf
cf auth login
npm ci
npm run relay:deploy
```

It prints the relay's address. On your hub computer, connect to it with your own access code:

```sh
ym cloud setup --url https://YOUR-RELAY --code "..."
```

The relay serves its own copy of the dashboard. After you update Yardmaster, pull the repository and run `npm ci` and `npm run relay:deploy` again.

Yardmaster remembers the address, so you give it once. Open it on the other device, then type the code and a device name. To use a one-time code valid for 10 minutes instead:

```sh
ym cloud setup --url https://YOUR-RELAY
ym cloud invite
```

Keep the hub running in the background:

```sh
ym service install
```

## Access code rules

A new access code must be 12 to 64 characters long, use at least 5 different characters, and not be the example code. A few unrelated words work well. A shorter code set with a source build before this rule keeps working; replace it with `ym cloud code "..."`. Replacing or clearing a code does not sign out paired devices.

A code belongs to the first hub that uses it. If you reinstall Yardmaster and the hub gets a new id, your old code can stay with the old hub for up to 30 days: choose a new code, or use `ym cloud invite`. Pairing stops for a few minutes after 15 attempts from one network.

## Manage access and devices

A device stays paired for 30 days by default. Run these on the hub computer:

```sh
ym cloud status                 # check the relay connection
ym cloud code "..."             # set or replace the access code
ym cloud clear-code             # remove the reusable access code
ym cloud invite                 # create a 10-minute one-time code
ym cloud off                    # turn off the cloud connection
ym dashboard devices            # list paired devices and invitations
ym dashboard revoke DEVICE_ID   # end a device's access
```

A paired device can view and manage work, projects and tasks, connect a coding agent installed on the hub computer, and set up a project there. It cannot change access codes, create invitations or change the cloud connection. Pair only devices you trust: tasks run agents on your computer.

## What passes through the relay

Your browser connects to the relay over HTTPS, and your hub connects to the relay over a separate encrypted connection. It is not end-to-end encrypted. Dashboard requests and answers, the access code when it is typed, and the device's sign-in token pass through the relay in readable form.

The relay stores a random hub id, a hash of the hub's secret, the computer's name, the Yardmaster version, when the hub was last seen, and hashes of the active codes. The hub stores a salted hash of the access code and the same lookup hash the relay gets. Whoever runs a relay can read what passes through it, so use only your own or one run by someone you trust.

## Without a relay

For private HTTPS pairing without a relay, see [FLEET.md](FLEET.md).
