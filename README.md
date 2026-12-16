# FRCE dashboard

Check your lab’s jobs, find free GPUs, and see how much storage is left.
The dashboard runs on your Mac using your FRCE login.

> **GPU utilization statistics are unavailable.** If a job is allocated two
> GPUs for one hour, the dashboard counts two GPU-hours even if both GPUs sit idle.

**Already installed?** Double-click **Open FRCE Dashboard.command** in the
`frce-dash` folder. It starts the local service and opens your browser.

## Install on macOS

You’ll need Git, Python 3.11 or newer, and SSH access to this GitHub repository.
Your FRCE login is separate.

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

```sh
git clone git@github.com:evalkov/frce-dash.git ~/Developer/frce-dash
cd ~/Developer/frce-dash
./"Open FRCE Dashboard.command"
```

## First launch

1. In **Profile & lab**, confirm your lab name, FRCE group, and folder under
   `/mnt/beegfs/`. Leave **CryoSPARC service account** blank unless your lab shares one.
2. In **Storage**, check your home and scratch folders. Add any network shares
   you use under `/mnt/`.
3. In **Defaults**, choose **Whole lab** or **My account**, then click **Open dashboard**.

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
You can leave `config.json` alone.

[Full dashboard guide](docs/guide.md) · [Troubleshooting](docs/guide.md#configuration-and-troubleshooting)
