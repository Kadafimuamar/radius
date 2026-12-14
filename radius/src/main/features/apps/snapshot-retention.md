# Bundle snapshot admission and retention

The host stores snapshots at
`<userData>/radius-apps-v2/<sha256(profileId)>/bundles/`. The sibling `ledger/`
owns installations, instances, runs, triggers, artifacts and events. Local
authoring directories are inputs, never storage or deletion targets. Native
views and workers receive immutable bundle bytes, not authoring paths.

## Admission cap (safe first phase)

Each profile has a host-owned ceiling of **64 MiB encoded on disk** and **512
records**, shared across all its apps/releases, independent of the 16 MiB
expanded per-bundle limit. These conservative defaults use the existing
`APP_LIMITS.storeBytes` budget and allow 128 installed catalog releases (two
records each) plus review/update history, subject to bytes. The host/test
constructor seam can only lower them; neither manifests nor dispatch arguments
can set them. This is a profile quota, not a machine-wide pool.

Accounting includes digest JSON, permanent catalog version pins, the 32-byte
seal key and orphan publication temporaries. Only one fixed-size admission
owner record (at most 1 KiB) is excluded. Bytes mean logical file lengths
(including base64 and seal overhead), not filesystem blocks. A temporary and
its final hard link share one inode and payload; there can briefly be one extra
directory name during publication, not an extra record allocation.

Admission scans bounded directory entries under the root's process queue and
exclusive disk owner. It reserves the complete snapshot plus any catalog pin
before writing either. Existing identical snapshots/provenance and catalog
pins are validated and reused without publishing duplicate bytes. Exhaustion
returns `LIMIT_EXCEEDED` without evicting data, granting permissions or changing
an installation. Startup also checks existing usage; lowering ceilings below
the retained working set refuses runtime creation, not deletion. Direct bounded
`get()` reads remain available for diagnosis.

There is deliberately **no snapshot GC or automatic review expiry**. All staged
snapshots are conservatively protected, including failed installs/updates,
abandoned reviews and removed installations. Repeated reviewed updates are
bounded by admission failure, not an unbounded cache. Existing approval digest
checks remain unchanged; quota pressure cannot replace a reviewed digest.
There is no automatic cleanup API; do not advise deleting random digest files
to recover space.

## Concurrency, restart and crash boundary

All store objects for the same canonical root serialize reads and admission in
one process. An exclusive `.quota-owner` also prevents another process from
passing the capacity check concurrently; contenders fail closed. Runtime
dead-owner recovery requires the already-held profile/ledger singleton and uses
the same checked PID/identity recovery model as `DurableAppState`. This is not a
portable distributed lock. Standalone stores do not reclaim stale owners.

Usage is reconstructed from disk on every admission, not a counter that resets
on restart. Publication remains fsync + exclusive link + unlink-temp + directory
fsync. A crash can leave a reserved pin or a partial temporary: these continue
to consume quota. An incomplete/invalid owner, missing seal key in a nonempty
store, a two-link interrupted publication, foreign entry, symlink, hard link or
unexpected directory fails closed, without traversing or deleting it. Such
ambiguous crash damage requires exclusive host repair; it is not silently
reclassified as reclaimable. Ordinary pre-publication I/O failures clean up only
the current publisher's temporary, and retries recount whatever actually exists.

## Why ledger-only GC is unsafe, and the exact next phase

The complete protected set is broader than current installation digests:

- Current installations, including disabled installations, plus removed
  installations whose remaining receipts/artifacts may still need metadata.
- All retained run receipts, not just queued/running/cancelling runs:
  `runPayload()` and idempotent retries reload the old digest for permission
  checks. Artifact records also carry their producing release digest.
- The gap between staging and a durable install/update commit, asynchronous
  metadata reads, admitted/queued/active executions and unsettled host work.
- Outstanding `apps.review` results and approval callbacks. `service.ts`
  stages them, while `management-page.ts` retains the digest in closures. There
  is no durable review inventory, completion/cancellation notification or expiry
  contract. A snapshot absent from the ledger is therefore **not** unreferenced.
- Catalog publisher/app/version pins must survive snapshot reclamation or a
  previously reviewed version could silently be republished with different bytes.

Safe GC needs host-owned, durable review leases with explicit completion or
visible expiry semantics across local/catalog review and install/update paths;
transient leases covering stage-to-commit and asynchronous read/execution gaps;
a coordinated barrier with ledger commits/poisoned-state handling; and a
restart-rebuilt reference inventory covering receipts/artifacts and pending host
work. Only then can authenticated unreferenced records be deterministically
selected (for example oldest admission, digest tie-break), identity-rechecked,
unlinked and directory-synced under the same admission owner. Foreign files,
source trees and permanent catalog identity pins must remain outside GC.
Implementing that review lifecycle is a separate change; this phase intentionally
uses the approved admission-cap fallback instead of guessing review liveness.

## Proposed next slice: cancelled reviews at cold startup

This is a design boundary, **not implemented reclamation**. Start with explicitly
cancelled, post-migration reviews whose digest has never been activated. Do not
collect installed/history snapshots or silently expire approvals. Native
StoragePartition retirement is a separate lifecycle and is not required for
this narrow slice.

Prerequisites, in order:

1. Introduce bounded durable review records (`reviewId`, digest, provenance,
   creator, creation time, status and existing update digest/epoch guards).
   Stage through runtime-owned methods with a durable publication hold. Return
   a review token only after both snapshot and review persistence succeed.
   Consume the review in the same ledger commit as installation/update; failed
   approvals keep their lease. Add user-only list/inspect/cancel operations.
   Navigation and restart do not cancel a review. Reserve enough ledger capacity
   to close a lease when admitting it; a lease is not a permission grant.
2. Persist sealed, permanent digest-to-provenance identity independently of the
   payload. Current catalog version pins alone do not preserve local/catalog,
   publisher and key identity after deleting a snapshot. Charge these records
   against the existing store caps and validate them on every later admission.
3. Fence the migrated format against older writers. Pin **all** existing
   snapshots as legacy, including those absent from the ledger. Re-reviewing a
   legacy digest must not remove that hold. For new managed digests, maintain
   a monotonic `everActivated` flag. Interrupted or quota-full migration remains
   non-collecting and must not delete data to make room.
4. Prove exclusive profile ownership and revalidate the on-disk ledger owner,
   not only in-memory health. The current stale-owner recovery assumption is
   insufficient evidence for deletion. Without a verified external singleton,
   do not unlink stale owner files or substitute an age-based timeout.
5. Run only during trusted cold-process startup, before exposing the runtime or
   starting schedulers. `Runtime.create()` or same-process close/reopen alone
   does not prove old asynchronous host work has settled. There is no online,
   tick-time, read-time or quota-error collection in this slice.

Collection retains every installation row (including disabled/removed), every
retained run receipt regardless of status/age, artifact release digests, active
reviews, staging/uncertain-operation holds, legacy digests and every
`everActivated` digest. Cancelling one of several reviews does not release their
shared payload. Never prune receipts as a GC shortcut. Terminal run status does
not prove pending host calls have settled.

Acquire profile/ledger ownership, then the lifecycle barrier, canonical bundle
queue and disk admission owner. Validate migration, inventory, sealing and all
reference roots before selecting cancelled-only candidates in digest order.
Before each unlink recheck root/owner/file identity, single-link regular-file
status, permanent provenance and absence from the protected set. Delete only
the computed digest payload, fsync the directory and recount actual disk use.
Any identity, integrity or persistence uncertainty stops collection; never
continue with cached reclaimed capacity. Keep filesystem I/O outside synchronous
ledger `mutate()` callbacks.

Required regressions include multiple reviews of one digest; cancellation and
approval races; restart and quota exhaustion; legacy and ever-activated holds;
artifact-only and historical-receipt roots; provenance reuse after deletion;
collector/publisher cross-process contention; owner replacement; malformed or
foreign files; interrupted migration; and failure injection at publication,
lease/cancellation/install persistence, unlink and directory fsync. Previously
admitted reviews, grants and idempotency must remain unchanged on failure.

Permanent identity metadata remains bounded and non-collectible. This does not
promise unlimited churn or retroactively recover legacy quota exhaustion. Do
not clear Sessions, refund native partition reservations or treat closing a tab
as proof of partition destruction.
