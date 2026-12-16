# FRCE dashboard

Check your lab’s jobs, find free GPUs, and see how much storage is left.
The dashboard runs on your Mac using your FRCE login.

**Already installed?** Double-click **Open FRCE Dashboard.command** in the
`frce-dash` folder. It starts the local service and opens your browser.

## Install on macOS

You’ll need Git, Python 3.11 or newer, and SSH access to this GitHub repository.
There’s nothing else to install.

In Terminal, check that both commands print the same FRCE username without
asking for a password.

```sh
ssh -o BatchMode=yes frce whoami
ssh -o BatchMode=yes frce-xfer whoami
```

If either fails, check your VPN and the aliases in `~/.ssh/config`.

Once both work, run these commands to install and open the dashboard.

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
