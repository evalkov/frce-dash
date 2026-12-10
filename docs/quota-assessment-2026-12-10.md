# FRCE quota assessment — 10 December 2026

Account: `valkove2` (UID 200278034). Observations were collected at approximately 08:22–08:25 EST (13:22–13:25 UTC) from `frce` and `frce-xfer`.

**Home has a usable live directory-capacity report:** 256.00 GiB total, 171.19 GiB used, and 84.81 GiB available (66.9% used). The earlier generic “personal quota unavailable” assessment was too broad for home.

## Personal home and scratch

| Location | Limit or policy | Live usage | Available | Assessment |
| --- | --- | --- | --- | --- |
| `/home/valkove2` | 256 GiB effective directory capacity | 171.19 GiB in the home directory | 84.81 GiB | Live, directory-specific NFS `statvfs`/`df` report; standard UID quota command returns no record |
| `/scratch/cluster_scratch/valkove2` | 5 TB documented per-user default | Personal usage unavailable | Personal remaining allowance unavailable | NFS reports the whole 250 TiB export; about 49.89 TiB shared free is not a personal allowance |

FRCE documents home as “256GB” and shared scratch as “5TB”. The live home limit is exactly 274,877,906,944 bytes, i.e. **256 GiB**. Preserve the source’s 5 TB wording for scratch because its exact byte limit and any account-specific override have not been retrieved. [FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE).

On both hosts, `df -B1` reports the same `/shared-home` NFS source for `/home`, `/home/valkove2`, and `/home/valkove2/soft`, but reports approximately 50 TB for the parent and 256 GiB for the user directory and its child. This demonstrates a directory-scoped server report. It does not retrieve separate UID soft limits, grace periods, or inode quotas.

## BeeGFS ownership quotas

| Scope | Pool 1 SSD usage | Pool 2 capacity usage | Byte and chunk limits reported |
| --- | --- | --- | --- |
| Your UID (`valkove2`) | 0.48 TiB | 43.69 TiB | Unlimited in both pools |
| CryoSPARC service account (`ncifvalkocryosparc`) | 2.05 TiB | 183.26 TiB | Unlimited in both pools |
| Valkov lab group (`ncif-cryoem-valkov-grp`) | 3.24 TiB | 224.82 TiB | Unlimited in both pools |

Your Pool 1 usage is 491.30 GiB. Pool 1 reports approximately 169.06 TiB free across 39 storage targets; Pool 2 reports approximately 3,785.61 TiB free across 126 targets. These are summed, rounded target-capacity readings shared by all users, not reserved personal headroom.

All 165 reported storage targets were Online/Good during this check. Default user/group byte and chunk limits also reported unlimited in Pools 1, 2, and 3. The query without a pool restriction returns separate per-pool tables; it is not independent evidence of a global aggregate limit. Pool 3 has no storage targets.

UID, service-account, and GID usage are overlapping accounting scopes and must not be added together. They cover owned storage chunks throughout each pool, not just one directory. [BeeGFS 7.4.7 quota semantics](https://doc.beegfs.io/7.4.7/advanced_topics/quota.html).

## Group shares and additional locations

The capacity and usage columns below describe the enclosing share/export. No separate usable UID/GID quota record was returned for these network shares. A reported share capacity can reflect a server-side directory or export limit; it is not an exclusively personal allocation.

| Path | Reported capacity | Shared used | Shared available | Access observed |
| --- | --- | --- | --- | --- |
| `/mnt/RBL-MRRD-CryoEM/static` | 20.01 TiB | 8.62 TiB | 11.38 TiB | Writable user-owned directory; share root is not writable |
| `/mnt/rnabl-work/Valkov` | 54.57 TiB | 38.35 TiB | 16.22 TiB | Writable lab directory |
| `/mnt/projects/RNABL-GRID-SPE/active/Valkov` | 80.00 TiB | 22.69 TiB | 57.31 TiB | Writable lab directory |
| `/mnt/EMPIAR` | 272.85 TiB | 23.90 TiB | 248.95 TiB | Root reports writable on the login host |
| `/scratch/RIDE_scratch` | 20.00 TiB | 14.69 TiB | 5.31 TiB | Root reports writable; no personal allocation verified |
| `/mnt/csbms_scratch` | 25.00 TiB | 20.99 TiB | 4.01 TiB | Root reports writable; no personal allocation verified |

The Cryo-EM capacity is approximately 22.00 TB decimal; RNABL work is approximately 60.00 TB decimal. The RNABL-GRID-SPE capacity is exactly 80 TiB. The `Valkov` directories report the same capacity as their respective enclosing shares, so no narrower directory limit was established.

`/mnt/projects/CSB-CryoEM-raw` permits reading/traversal at its root but does not report root write permission for this account. No immediate directory named for Valkov/RBL/MRRD or owned by this UID was found. That is not an exhaustive assessment of descendant access.

Other readable project/software shares are listed in the inventory TSV. A readable or writable permission result alone does not establish a personal allocation or the intended use of another group’s share.

## Host-local scratch

| Host and path | Capacity | Free | Quota observation |
| --- | --- | --- | --- |
| `frce:/scratch/local` | 539.78 GiB | 531.62 GiB | XFS group quota enabled; all 10 current group memberships report zero soft/hard byte and inode limits (no finite cap reported) |
| `frce-xfer:/scratch/local` | 894.15 GiB | 881.42 GiB | XFS mounted with `noquota` |

FRCE documents local scratch as having no quota beyond volume capacity. The live mount/query results above are consistent with that policy. Each host has its own disk; these readings do not represent compute-node scratch. [FRCE storage guide](https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE).

## Evidence and coverage

- Enumerated mounted NFS/BeeGFS sources on the login and transfer hosts: 85 and 82 mount records respectively; 87 distinct source identifiers after normalizing one short hostname. These identifiers are not necessarily independent physical storage capacities.
- Checked directory metadata and read/write/traverse permission, compared path-specific `statvfs`/`df` readings, queried targeted user/group quotas, and used BeeGFS quota/target queries. No recursive usage scans or remote writes were performed.
- Checked immediate children only for selected relevant shares. The assessment does not claim exhaustive discovery of nested shares or ACL grants.
- The actual home and Cryo-EM NFS mount endpoints advertise no `rquotad` RPC service. Their targeted Linux quota commands return no records, including with `-A`. Scratch/RIDE/csbms quota queries report connection refusal. Lack of an RPC quota record does not prove that directory/export quotas are absent.
- Raw evidence is retained locally in `docs/verification-raw/quota-assessment-2026-12-10.json` (private file, excluded from git).
- Full mount inventory: [quota-inventory-2026-12-10.tsv](verification/quota-inventory-2026-12-10.tsv). Permission columns refer to the exact path inspected; blank capacity fields indicate that no capacity query was made because root read/traverse access was unavailable.

The dashboard’s home row can use its existing live counters as a directory-scoped allowance. Shared scratch still needs a separate supported quota/usage source. Group-share rows should name their writable directory and explicitly label free space as shared.
