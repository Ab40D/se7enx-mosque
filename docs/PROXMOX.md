# SE7ENX on Proxmox VE (with Home Assistant)

This guide runs SE7ENX and Home Assistant side by side on one Proxmox VE host,
each in its own virtual machine, on the same local network.

> **Status: guide and configuration only. Nothing here has been run on a
> Proxmox host yet.** No Proxmox environment was available while this release
> was prepared. The SE7ENX steps inside the VM are the standard self-hosted
> installation ([INSTALL.md](INSTALL.md)), which is verified on Debian 12. The
> Proxmox commands (`qm`, `vzdump`, `qmrestore`, firewall files) follow the
> Proxmox VE 8/9 command syntax but are **untested**. Use the
> [validation checklist](#validation-checklist-first-real-installation) on the
> first real installation, and report what differs.

There is no SE7ENX appliance or image: you install a normal Debian VM, then
SE7ENX as a systemd service.

---

## Architecture

```
                         Proxmox VE host
  ┌───────────────────────────────────────────────────────────────┐
  │  vmbr0 (Linux bridge on the LAN)                              │
  │                                                               │
  │  VM "se7enx" (Debian)              VM "haos" (Home Assistant OS)
  │  ┌──────────────────────────┐      ┌───────────────────────────┐
  │  │ SE7ENX server (systemd)  │◄─────│ SE7ENX integration        │
  │  │ :3000  HTTP API + UI     │ API  │ (HTTP, API token)         │
  │  │ /var/lib/se7enx (data)   │token │                           │
  │  │                          │─────►│ Mosquitto add-on :1883    │
  │  └──────────┬───────────────┘ MQTT │ (optional)                │
  │             │                 (opt)└───────────────────────────┘
  └─────────────┼─────────────────────────────────────────────────┘
                │ LAN
       KNX/IP interface or router (optional, UDP 3671)
       network audio receivers (optional, discovered by mDNS/SSDP)
```

- **VM 1, SE7ENX:** Debian with the SE7ENX service. It owns all SE7ENX data.
- **VM 2, Home Assistant OS:** the official image. The SE7ENX integration reads
  SE7ENX over its HTTP API with an **API token**
  ([HOME-ASSISTANT.md](HOME-ASSISTANT.md)).
- **MQTT (optional):** SE7ENX can publish to a broker, for example the
  Mosquitto add-on inside Home Assistant OS.
- **KNX (optional):** through a KNX/IP interface on the LAN. **Bus writes stay
  off** unless `KNX_PRODUCTION_ENABLED=true` and the procedure in
  [KNX-PRODUCTION.md](KNX-PRODUCTION.md) are both done.

Both VMs sit on the same bridge (`vmbr0`), so they reach each other and the LAN
directly. That matters: receiver discovery (mDNS, SSDP) and KNX/IP routing use
multicast, which does not cross routers or NAT.

## Sizing

| | SE7ENX VM | Home Assistant OS VM |
|---|---|---|
| vCPU | 1 (2 make upgrades faster) | 2 |
| Memory | 1 GB | 4 GB (2 GB minimum) |
| Disk | 8 GB | 32 GB |
| Basis | measured, see below | Home Assistant's published minimum for virtual machines |

SE7ENX figures measured for this release (x86-64, Node 22, on a machine with
2 vCPUs and 3.9 GB of memory):

- about **90 MB** resident memory when idle;
- a stress test sent 24,000 authenticated dashboard requests at about 550 per
  second. All were answered, at 2.9 ms per request when sent one at a time.
  Memory levelled off at about **520 MB** and did not keep growing.
- with `NODE_OPTIONS=--max-old-space-size=256`, the same test levelled off at
  about **330 MB**, with the same throughput.

Node sizes its heap from the machine's memory (half of it on that machine). On
a 1 GB VM, add `NODE_OPTIONS=--max-old-space-size=256` to
`/etc/se7enx/se7enx.env`. Code and production dependencies take under 35 MB on
disk, plus your adhan audio files. These figures leave room in 1 GB for Debian
and for `npm ci` during upgrades (the service is stopped then), but no VM of
that size, or smaller, has been tried.

---

## 1. Create the SE7ENX VM

**Web interface:**
1. Download a Debian 12 or 13 netinst ISO to a storage: *local → ISO Images →
   Download from URL*.
2. *Create VM*:
   - General: name `se7enx`, *Start at boot* on.
   - OS: the Debian ISO, type Linux.
   - System: defaults, *QEMU Agent* on.
   - Disks: 8 GB, bus SCSI, *Discard* on if the storage is thin (LVM-thin, ZFS).
   - CPU: 1–2 cores.
   - Memory: 1024 MB.
   - Network: bridge `vmbr0`, model VirtIO.
3. *Options → Start/Shutdown order*: `2`, startup delay 30 s. Home Assistant
   (order `1`) starts first if it hosts the MQTT broker.

**Same thing on the host shell** (untested; adjust the VM ID, the storage names
and the ISO file name):

```sh
qm create 7001 --name se7enx --ostype l26 --cores 2 --memory 1024 \
  --net0 virtio,bridge=vmbr0 --scsihw virtio-scsi-single \
  --scsi0 local-lvm:8,discard=on \
  --ide2 local:iso/debian-12-amd64-netinst.iso,media=cdrom \
  --boot 'order=scsi0;ide2' --agent enabled=1 --onboot 1 --startup order=2,up=30
qm start 7001
```

Install Debian with only *SSH server* and *standard system utilities*. Then, in
the VM:

```sh
apt update && apt install -y qemu-guest-agent curl git ca-certificates
systemctl enable --now qemu-guest-agent
```

The guest agent lets Proxmox shut the VM down cleanly and freeze its file system
for consistent backups.

**Network:** give the VM a fixed address (a DHCP reservation in your router, or a
static address in `/etc/network/interfaces`). Home Assistant stores that address.

## 2. Install SE7ENX in the VM

Follow [INSTALL.md](INSTALL.md), sections 1 (install) and, if you want HTTPS,
2 (reverse proxy). In short:

- **Node.js:** use Node.js 22 LTS, the version every SE7ENX test runs on.
  Debian 12 ships Node 18, which is too old. Install Node 22 from nodejs.org or
  the NodeSource packages. The service file starts `/usr/bin/node`; if
  `command -v node` prints another path, change `ExecStart` in the unit.
- **Service:** the unit files in `packaging/systemd/` run SE7ENX as the
  unprivileged `se7enx` user. `Restart=on-failure` restarts it after a crash. All
  data lives in `/var/lib/se7enx`, and the configuration in
  `/etc/se7enx/se7enx.env`.
- **Hardware stays off by default:** KNX bus writes need
  `KNX_PRODUCTION_ENABLED=true` (it is `false` in `packaging/se7enx.env`),
  building monitoring starts in mode `off`, and network audio stays off until it
  is enabled per prayer. On a trial installation you can add `SALAT_DRY_RUN=1`
  to `/etc/se7enx/se7enx.env` so nothing fires at prayer time. It is a test
  gate (see the INSTALL.md configuration reference): remove it before real use.

Check it:

```sh
systemctl status se7enx
curl -s http://127.0.0.1:3000/health
journalctl -u se7enx -n 50
```

From a computer on the LAN, open `http://<se7enx-vm-address>:3000/` and sign in
with the first administrator created during the installation.

## 3. Create the Home Assistant OS VM

Home Assistant OS has an official image for KVM/QEMU (`haos_ova-<version>.qcow2.xz`,
from the Home Assistant OS releases). It needs UEFI firmware.

**Web interface:**
1. *Create VM*:
   - OS: *Do not use any media*.
   - System: machine `q35`, BIOS `OVMF (UEFI)`, add an EFI disk, untick
     *Pre-Enroll keys*.
   - Disks: delete the proposed disk.
   - CPU: 2 cores.
   - Memory: 4096 MB.
   - Network: `vmbr0`, VirtIO.
2. On the host shell, download and import the image:

   ```sh
   xz -d haos_ova-<version>.qcow2.xz
   qm disk import <vmid> haos_ova-<version>.qcow2 local-lvm
   ```

3. In *Hardware*, attach the imported *Unused Disk* as SCSI, then resize it to
   32 GB. In *Options → Boot Order*, put that disk first. *Start/Shutdown
   order*: `1`.
4. Start the VM and finish onboarding at `http://<haos-address>:8123/`.

These steps follow Home Assistant's generic virtual machine installation. They
have not been run for this release.

## 4. Connect Home Assistant to SE7ENX

1. In SE7ENX, as administrator: create an account for Home Assistant with the
   smallest role that fits. **Viewer** is read-only. **Muezzin** or **imam** let
   Home Assistant acknowledge their notices. Then click **New API token**
   ([HOME-ASSISTANT.md, "Create the API token"](HOME-ASSISTANT.md#create-the-api-token)).
2. Install the integration in Home Assistant (HACS custom repository or a manual
   copy of `custom_components/se7enx`).
3. *Settings → Devices & services → Add integration → SE7ENX*. Enter
   `http://<se7enx-vm-address>:3000` (or your HTTPS address) and the `sx_…` token.

If SE7ENX stops or restarts, the entities become *unavailable* and come back on
their own when it answers again. A revoked token makes Home Assistant ask for a
new one. Both behaviours are covered by the integration tests on Home Assistant
2024.3.3.

**Keep the API reachable only where needed.** The token is the only credential
Home Assistant holds, so:
- use HTTPS through a reverse proxy when the network is not fully trusted
  ([INSTALL.md §2](INSTALL.md));
- optionally limit port 3000 with the Proxmox firewall (next section).

## 5. Optional: Proxmox firewall for the SE7ENX VM

The Proxmox firewall applies to a VM only when it is enabled at the datacenter
level, on the VM, and on the network device (`firewall=1` on `net0`). Example
`/etc/pve/firewall/7001.fw` (untested; replace the addresses):

```
[OPTIONS]
enable: 1
policy_in: DROP

[RULES]
# 192.0.2.0/24 is a documentation range: use your LAN, and your Home Assistant VM's address
IN ACCEPT -source 192.0.2.20 -p tcp -dport 3000       # Home Assistant VM
IN ACCEPT -source 192.0.2.0/24 -p tcp -dport 3000   # dashboard from the LAN
IN ACCEPT -source 192.0.2.0/24 -p tcp -dport 22     # SSH from the LAN
IN ACCEPT -source 192.0.2.0/24 -p udp -dport 5353   # mDNS (receiver discovery)
IN ACCEPT -source 192.0.2.0/24 -p udp -dport 1900   # SSDP (receiver discovery)
IN ACCEPT -source 192.0.2.0/24 -p udp -dport 3671   # KNXnet/IP (only with KNX)
```

With a `DROP` policy, forgetting the multicast rules silently breaks receiver
discovery and KNX. The wall display port (3003) is needed only if you run
`se7enx-display` and use it from other machines.

**Behind the HTTPS reverse proxy** ([INSTALL.md §2](INSTALL.md)), replace the
two port-3000 rules with 80 and 443 (80 only redirects to HTTPS). With
`SE7ENX_LISTEN_HOST=127.0.0.1` in `/etc/se7enx/se7enx.env`, port 3000 then
answers on the VM's loopback address only, and Home Assistant uses the HTTPS
address:

```
IN ACCEPT -source 192.0.2.0/24 -p tcp -dport 443    # dashboard and Home Assistant (HTTPS)
IN ACCEPT -source 192.0.2.0/24 -p tcp -dport 80     # redirect to HTTPS only
```

## 6. Optional: MQTT and KNX

- **MQTT:** install the *Mosquitto broker* add-on in Home Assistant and create a
  user for SE7ENX. In `/etc/se7enx/se7enx.env`, set the broker
  (`MQTT_URL=mqtt://<haos-address>:1883` and the credentials), then restart
  SE7ENX. Once connected, SE7ENX publishes its state (prayer planning, notices,
  availability) and Home Assistant MQTT discovery entries under its base topic,
  and the prayer events you configure. Building monitoring's MQTT mode only
  reads. The HTTP integration in section 4 does not need MQTT.
- **Native integration or MQTT discovery, not both:** once connected to a
  broker, SE7ENX also creates its MQTT discovery entities (device *Salat
  Adhan*). Together with the native integration from section 4, Home Assistant
  then shows most values twice. Use one of them
  ([HOME-ASSISTANT.md](HOME-ASSISTANT.md#native-integration-or-mqtt-discovery)).
  To keep MQTT for prayer events and still use the native integration, set
  `SE7ENX_HA_DISCOVERY=off` in `/etc/se7enx/se7enx.env` and restart: SE7ENX
  clears its retained discovery configs and Home Assistant removes the
  duplicate entities (tested against a test broker, `tests/mqtt-switch.test.js`).
- **Without MQTT:** set `SE7ENX_MQTT=off`. SE7ENX then never connects or
  retries, and every status shows MQTT as **disabled** instead of
  disconnected. Prayer times, the display, dashboard notices, audio and KNX are
  unaffected. Left on without a broker, SE7ENX retries every 3 seconds, shows
  MQTT as disconnected and logs the error once per outage.
- **KNX:** point SE7ENX at your KNX/IP interface. Monitoring works without
  writes. Writing to the bus needs the production procedure in
  [KNX-PRODUCTION.md](KNX-PRODUCTION.md). KNX through a Proxmox bridge has not
  been tested.

## 7. Backups and restore

Use both layers. They protect against different problems.

**a) SE7ENX data backup** (portable, restores onto any machine or a new VM): the
backup script covers every persisted file, including settings, accounts, notices,
history, the installation identity and audio files (list in
[INSTALL.md §3](INSTALL.md)). Run it nightly (the cron example is there). Copy
the archives off the VM: **they contain credentials**.

**b) Whole-VM backups with Proxmox** (fast rollback of the entire system):
*Datacenter → Backup → Add*: select both VMs, mode *Snapshot*, compression
ZSTD, a schedule and a retention. By hand (untested):

```sh
vzdump 7001 --mode snapshot --compress zstd --storage local
# restore as a NEW VM ID first, to test without touching the running one:
qmrestore /var/lib/vz/dump/vzdump-qemu-7001-<date>.vma.zst 7101 --storage local-lvm
```

Restore-test both kinds at least once. To restore only SE7ENX data, use
`scripts/backup.js restore` (it refuses to run while the server is up and keeps
every replaced file).

Home Assistant has its own backups (*Settings → System → Backups*). Use them as
well as the Proxmox backup of the `haos` VM.

## 8. Startup, restart and shutdown

- Both VMs start with the host (*Start at boot*), Home Assistant first.
- Inside the SE7ENX VM: `systemctl restart se7enx`, `systemctl stop se7enx`,
  `journalctl -u se7enx -f`.
- With the guest agent, *Shutdown* in Proxmox stops Debian cleanly.
- If the server process dies, systemd restarts it after 5 seconds (checked
  with `kill -9`).
- SE7ENX writes each data file to a temporary file and renames it into place.
  A crash or a killed process therefore leaves the old or the new version of a
  file, never a half-written one. It does not force writes to disk, so after a
  power cut the last changes can be missing: the backups in section 7 cover
  that.

## 9. Upgrades

1. Snapshot the VM first (needs snapshot-capable storage, such as LVM-thin,
   ZFS or Ceph):
   `qm snapshot 7001 before-upgrade --description "before SE7ENX <version>"`.
2. Follow [INSTALL.md §4](INSTALL.md): data backup, new release, `npm ci
   --omit=dev`, start, check `/health`.
3. If something is wrong: `qm rollback 7001 before-upgrade` (the whole VM), or
   the per-application rollback in INSTALL.md.
4. Delete the snapshot once the new version is confirmed. Old snapshots slow
   the disk down and use space.

Upgrade the integration in Home Assistant separately (HACS or a new copy of the
folder). Its version matches the server release it was tested with.

## Alternative: an LXC container for SE7ENX

SE7ENX is a plain Node.js service. It needs no kernel modules and no
privileges, so an **unprivileged** Debian LXC container also works: the
existing deployments of the project run SE7ENX that way. Use the same
installation steps inside the container, with the same sizing. Two points:
- keep the container on `vmbr0` with a bridged interface, so multicast
  (discovery, KNX/IP) works;
- Home Assistant OS itself needs a VM.

This guide's LXC variant was not tested for this release either.

---

## Validation checklist (first real installation)

Tick these on the first installation and report the results with the Proxmox
VE version:

- [ ] SE7ENX VM boots. `systemctl status se7enx` shows active. `/health` answers
      after a VM reboot.
- [ ] The dashboard opens from another computer. Sign-in works with the
      administrator account.
- [ ] Home Assistant VM boots (UEFI, Secure Boot keys not enrolled) and finishes
      onboarding.
- [ ] Integration added through *Devices & services* with a viewer token.
      Prayer, iqama and notice entities have values.
- [ ] Stop the SE7ENX service: the entities turn *unavailable*. Start it: they
      recover without touching Home Assistant.
- [ ] Revoke the token in SE7ENX: Home Assistant asks for re-authentication. A
      new token restores it.
- [ ] `vzdump` of the SE7ENX VM, then `qmrestore` to a new VM ID: data,
      accounts and the Home Assistant device identity are intact.
- [ ] `scripts/backup.js create` and `verify`, then a restore on a fresh VM.
- [ ] Upgrade with a snapshot, then a rollback to the snapshot.
- [ ] MQTT through the Mosquitto add-on (if used): SE7ENX shows the broker as
      connected.
- [ ] KNX monitoring through the bridge (if used), with production writes still
      off.
- [ ] Firewall rules (if used): the dashboard is reachable only from the allowed
      addresses, and discovery still finds receivers.

## What is and is not verified

| Item | Status |
|---|---|
| SE7ENX installation, systemd service, restart after a crash, backup, restore, upgrade, uninstall | verified under systemd 252 on Debian 12, outside Proxmox ([INSTALL.md](INSTALL.md#what-was-verified-for-this-guide)) |
| Home Assistant integration against real SE7ENX servers | verified on Home Assistant 2024.3.3 (CI) |
| SE7ENX memory and disk use | measured (above) |
| Any step on a Proxmox host: `qm`, image import, firewall, `vzdump`/`qmrestore`, snapshots | **not tested** |
| Home Assistant OS as a VM, MQTT add-on, KNX through the bridge, LXC variant | **not tested** |
| Debian 13 and Node.js 24 | not tested (Debian 12 and Node 22 are) |
