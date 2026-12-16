# Storage checklist

Use this checklist when changing storage collection or labels. See
[storage sources](research.md#storage-and-quotas) and
[verification](verification.md#storage-and-folders) for background.

- Test a personal profile with home and shared scratch only. Confirm that
  missing optional locations trigger no requests or error messages.
- Use an explicit path under the configured share to check its permissions.
  Access at the mount root alone cannot describe every project folder.
- Distinguish a personal allowance, a directory capacity, a default
  policy and free space on a shared export. Give every figure a source.
- Show account usage only when the owner is known. Present a partial
  scratch measurement as a lower bound on usage. A finite quota from the
  server supersedes the published default.
- Test multiple names for one filesystem, a missing mount, an inaccessible
  path, and an incomplete quota response. Keep the last good timestamp.
- Keep sample paths fictitious and real measurements outside the checkout.
