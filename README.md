# FRCE dashboard

Check your Slurm jobs, find free GPUs, and explore BeeGFS storage in your
Mac’s browser.

[Install](#install-on-a-mac) · [Jobs and GPUs](#jobs-and-gpus) · [Pool 1](#pool-1-folders) · [Settings](#settings)

![FRCE overview for the fictional Linden lab, with five active jobs, one pending job, available CPUs and GPUs, and usage by account.](.github/screenshots/overview.png)

*All screenshots show a fictional lab with simulated accounts, jobs, paths, and usage.*

## Install on a Mac

You need an FRCE account and [Python 3.11 or newer](https://www.python.org/downloads/macos/).
No Git or extra Python packages required.

1. Connect to the [NIH network or VPN](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/UsageGuides/ConnectingFRCE).
2. Choose **Code → Download ZIP** on GitHub. Unzip it and move the folder somewhere permanent, like your home folder.
3. Double-click **Open FRCE Dashboard.command**. Use it again after a break, or [set up a bookmark](#open-from-a-bookmark-optional).

The dashboard signs in to `frce` and `frce-xfer` over SSH. Both connections
need to work without a password prompt.

<details>
<summary><strong>Set up passwordless SSH on your Mac and FRCE</strong></summary>

Open Terminal on your Mac. If you’ve set up SSH before, start with the
two checks in step 4.

**1. Create a key.** Pick a passphrase when prompted. Your Mac’s
[Keychain](https://developer.apple.com/library/archive/technotes/tn2449/_index.html)
can remember it. If you have an FRCE key, skip `ssh-keygen` and use that
key’s filename below. Never overwrite an existing key.

```sh
mkdir -p ~/.ssh
chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_frce
/usr/bin/ssh-add --apple-use-keychain ~/.ssh/id_ed25519_frce
```

**2. Give the [two FRCE hosts](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/UsageGuides/QuickStart) short names.**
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

**3. Copy your public key to FRCE.** Verify each new host’s fingerprint
with [FRCE support](https://ncifrederick.cancer.gov/staff/FRCE/Support/ContactUs)
before accepting it. Enter your NIH password if prompted. Only the
`.pub` file goes to FRCE. Keep the private key on your Mac.

```sh
chmod 600 ~/.ssh/config
ssh-copy-id -i ~/.ssh/id_ed25519_frce.pub frce
ssh-copy-id -i ~/.ssh/id_ed25519_frce.pub frce-xfer
```

It’s fine if the second host says the key already exists.

**4. Check both logins.** Each command should print the same NIH username
without prompting you.

```sh
ssh -S none -o BatchMode=yes -o StrictHostKeyChecking=yes frce whoami
ssh -S none -o BatchMode=yes -o StrictHostKeyChecking=yes frce-xfer whoami
```

If both checks pass, click **Detect account** in the dashboard. For help,
see [FRCE’s SSH key guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/UsageGuides/SSHkeybasedauthentication).

</details>

### First launch

In **Profile & lab**, keep **My account only** or choose your **FRCE group**.
For the folder map, enter your **BeeGFS folder** (for example,
`/mnt/beegfs/your-lab`). If your group shares a CryoSPARC account, add it here too.

To use the defaults, click **Continue** twice, then **Open dashboard**.

### Open from a bookmark (optional)

1. Click the gear in the top bar and choose **Monitoring → Enable bookmark**.
2. Press **Command-D** to bookmark `http://127.0.0.1:8765/` in your browser.

After 15 minutes of inactivity, the dashboard goes to sleep. Opening the
bookmark wakes it up, even after you restart your Mac and sign back in.
This adds a macOS login item without adding any background checks on FRCE.

Keep the dashboard folder in place. Before moving or deleting it, choose
**Settings → Monitoring → Disable bookmark** to remove the login item.

## Jobs and GPUs

Select a name in **Accounts** to filter jobs and history. In **Jobs → Pending**,
expand a job to see why it’s waiting. **Check fit** finds nodes that meet
the request. **Compare waits** shows how long similar jobs waited.

![A pending particle-picking job asks for two L40S GPUs, 16 CPUs, and 128 GiB of RAM on one node. Check fit and Compare waits are on the right.](.github/screenshots/pending.png)

<details>
<summary><strong>Why is this job waiting when five L40S GPUs are free?</strong></summary>

The job needs two GPUs on one node. Each of the five available GPUs is on
a different node. In **Planner → Availability & fit**, try changing the
request to see what would fit. This preview leaves your queued job alone.

![The resource planner shows five free L40S GPUs, a maximum of one per node, and zero nodes that fit the request.](.github/screenshots/planner.png)

</details>

<details>
<summary><strong>How much compute time did we use?</strong></summary>

Open **Utilization**, pick a time range, and choose **By GPU model**.
Point to a day to see how many hours Slurm allocated.

![Thirty days of GPU-hours by model and CPU-hours alongside CPU efficiency, peak memory use, and failed jobs.](.github/screenshots/utilization.png)

</details>

**GPU utilization statistics are unavailable.** Two GPUs reserved for one
hour count as two GPU-hours, even if they sat idle.

## Pool 1 folders

1. Open **Folders → Pool 1** and choose **Build Pool 1 map**.
2. Confirm **Start Pool 1 scan**. You can close the dashboard while the
   read-only Slurm job runs.
3. When it finishes, click a slice of the sunburst or a folder name to
   explore. Expand the amber warning to see paths the scan couldn’t read.

![Pool 1 sunburst with CryoSPARC taking 61% of the mapped space. The amber warning lists 19 inaccessible paths.](.github/screenshots/folders.png)

Use **Update Pool 1** to scan again. **Refresh** keeps the saved map.

**By account** counts files each account owns across Pool 1. **By folder**
counts files the scan could verify under your chosen path. The totals can differ.

<details>
<summary><strong>Already have an all-pools scan?</strong></summary>

To import a `scan_usage.py` report for the same BeeGFS folder, run this
in Terminal from the dashboard folder. Replace `JOB_ID` with the report’s
Slurm job number.

```sh
python3 -m frce_dashboard import-scan --job-id JOB_ID
```

Open **Folders → All pools** to explore it. The two maps update separately.

</details>

## Settings

Click the **gear** in the top bar. Click **Save changes** when you’re done.

- To add a group later, use **Profile & lab → Detect account**. Add network shares in **Storage**.
- Set your preferred GPU and auto-refresh in **Defaults**, and low-space alerts in **Monitoring**.
- Rearrange sections in **Dashboard** or change the theme in **Appearance**.

Settings stay on your Mac. You can leave `config.json` alone.

<details>
<summary><strong>Trouble opening the dashboard?</strong></summary>

In Terminal, type `sh` followed by a space, drag **Open FRCE Dashboard.command**
into the window, and press **Return**. This also shows any startup errors.
For more help, open `docs/guide.md` on the `dev` branch.

</details>
