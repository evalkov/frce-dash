# FRCE dashboard

Check your jobs, find available GPUs, and see how much storage is left.
The dashboard runs on your Mac using your FRCE login.

> **GPU utilization statistics are unavailable.** If a job is allocated two
> GPUs for one hour, the dashboard counts two GPU-hours even if both GPUs sit idle.

**Already installed?** Double-click **Open FRCE Dashboard.command** in the
`frce-dash` folder. It starts the local service and opens your browser.

## Install on macOS

You’ll need Git, Python 3.11 or newer, and an FRCE account.

### Check your FRCE login

Connect to the NIH network or VPN. The dashboard needs to log in to both
FRCE hosts without prompting you. In Terminal, run these two checks.

```sh
ssh -S none -o BatchMode=yes -o StrictHostKeyChecking=yes frce whoami
ssh -S none -o BatchMode=yes -o StrictHostKeyChecking=yes frce-xfer whoami
```

If both print your NIH username, skip to [Download and open](#download-and-open).
Otherwise, expand the instructions below.

<details>
<summary><strong>Set up passwordless SSH on your Mac and FRCE</strong></summary>

Run these steps in Terminal on your Mac. [macOS Keychain](https://developer.apple.com/library/archive/technotes/tn2449/_index.html)
remembers your SSH key’s passphrase so you don’t have to type it on every refresh.

**1. Create a key.** Choose a passphrase when prompted. If you already have
an FRCE key, skip `ssh-keygen` and use your existing key’s filename throughout.
Never overwrite an existing key.

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_frce
/usr/bin/ssh-add --apple-use-keychain ~/.ssh/id_ed25519_frce
```

**2. Give the [FRCE hosts](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/UsageGuides/QuickStart) short names.**
Run `nano ~/.ssh/config`. Add or update these entries above any `Host *`
section. Replace `your_nih_id` with your lowercase NIH username, without
the domain.

```sshconfig
Host frce
    HostName batch.ncifcrf.gov

Host frce-xfer
    HostName fsitgl-xfer03p.ncifcrf.gov

Host frce frce-xfer
    User your_nih_id
    IdentityFile ~/.ssh/id_ed25519_frce
    IdentitiesOnly yes
    AddKeysToAgent yes
    UseKeychain yes
```

Press **Control-O**, **Return**, then **Control-X** to save and exit.

**3. Add your public key to FRCE.** Check each new host’s fingerprint with
[FRCE support](https://ncifrederick.cancer.gov/staff/FRCE/Support/ContactUs)
before accepting it. Enter your NIH password if prompted during setup.
Only the `.pub` file goes to FRCE. Keep the private key on your Mac.

```sh
chmod 600 ~/.ssh/config
ssh-copy-id -i ~/.ssh/id_ed25519_frce.pub frce
ssh-copy-id -i ~/.ssh/id_ed25519_frce.pub frce-xfer
```

It’s fine if the second host says the key already exists. Rerun the
[two login checks](#check-your-frce-login) above. If you’re still stuck,
see [FRCE’s SSH key guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/UsageGuides/SSHkeybasedauthentication).

</details>

### Download and open

On GitHub, click **Code** and copy the repository URL. In Terminal, go to
the folder where you want to install the dashboard and replace
`REPOSITORY_URL` below with the URL you copied.

```sh
git clone REPOSITORY_URL frce-dash
cd frce-dash
./"Open FRCE Dashboard.command"
```

## First launch

1. Check the login shown in **Profile & lab**. Keep **My account only** to
   get started. To see lab jobs, choose your FRCE group.
2. In **Storage**, check your home and scratch folders. Add any network
   shares you use, or leave the list empty.
3. Review **Defaults** and click **Open dashboard**.

To explore folder sizes, add your folder under `/mnt/beegfs/` in
**Profile & lab**. If your lab uses a shared CryoSPARC account, enter it
there too. The dashboard uses the folder to identify your lab’s jobs.

Open **Accounts** to see your lab’s share of running jobs and allocations.
Switch to **Cluster** to look up users across FRCE.

In **Planner → Availability & fit**, select a GPU model or CPU partition
to see which nodes can fit your job. Adjust the request to check again.

In **Utilization**, choose an account and date range to compare allocated
CPU and GPU hours with job efficiency.

Choose **BeeGFS** to see free space, health checks, and who owns space on
Pool 1. Choose **Folders** to explore the latest saved scan.
In **Storage**, select a location to see its usage history, copy its path,
or check your access.

Open **Folders → Pool 1** and choose **Build Pool 1 map**. Confirm once to
start a read-only Slurm job. You can close the dashboard while it runs.
Reopen it to explore the sunburst or choose **Update Pool 1** for a fresh scan.
If you have an [all-pools report](docs/guide.md#all-pools-folder-map),
import it to switch between both views of the same folder.

## Settings

Click the gear next to **Refresh**, make your changes, then click **Save changes**.

| Page | What you can change |
| --- | --- |
| Dashboard | Which sections appear and in what order |
| Appearance | Theme, colors, and spacing |
| Defaults | Opening view, GPU model, partitions, history ranges, and auto-refresh |
| Profile & lab | Lab details and CryoSPARC account. Use **Detect account** if your SSH login changes. |
| Storage | Network shares shown alongside your home and scratch folders |
| Monitoring | Refresh intervals, low-space warnings, and [daily scratch checks](docs/guide.md#daily-personal-scratch-estimate) |

Your settings stay on your Mac in `~/Library/Application Support/FRCE Dashboard/`.
The repository contains only shared FRCE defaults. Leave `config.json` as it is.

[Full dashboard guide](docs/guide.md) · [Troubleshooting](docs/guide.md#configuration-and-troubleshooting)
