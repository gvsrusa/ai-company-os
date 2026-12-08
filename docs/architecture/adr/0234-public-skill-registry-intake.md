# ADR-0234: Import a digest-pinned public skill through local review

- **Status:** Accepted (stand-in only: live registry access disabled until qualified)
- **Date:** 2026-12-08
- **Owner:** database (0220), api (`skills::registry`), contracts (`skill-registry.ts`), web
  (Skills › Public registry, intake provenance)
- **Builds on:** ADR-0223 and its 06b addendum (versioned skills, package intake, selection of
  an exact digest, revocation), ADR-0232 (unqualified adapters reach a loopback stand-in only)
- **Source:** docs/design/cowork/BATCH5.md §25, DECISIONS.md (reservation 0220 / 0234; "Slice 25
  consumes a reviewed public registry read-only"; "Registry reputation carries a source and
  observation time")

## Context

A company wants skills that other people publish. A public registry offers search, versions and
archives, often with a publisher name and a reputation score. Neither is local authority: the
bytes still have to be inspected, the digest pinned, and the installation approved here. A
registry can also change the bytes behind a version, redirect elsewhere, or serve something
other than what it lists. Sending anything from the tenant (identifiers, prompts, history, local
files) to a public service would be a disclosure.

## Decision

1. **Read-only adapter, `skill-registry-v1`.** Three GETs against one operator-configured base
   URL (`SKILL_REGISTRY_URL`, identity `SKILL_REGISTRY_ID`): search by explicit terms
   (`/v1/skills?q=`), one package's versions (`/v1/skills/{package}`) and one version's archive
   (`/v1/skills/{package}/{version}/archive`). Paths are built from validated package/version
   locators, never from registry-supplied URLs. No credentials, cookies, referer or body are sent;
   no write method exists. Each answer is bounded (listing 256 KiB, archive 512 KiB, 10 s).
   Redirects are followed only within the approved origin (at most three); anything else is
   `skill_registry_redirect_refused`.
2. **Not yet qualified.** Like ADR-0232, the adapter is enabled only for a loopback stand-in where
   loopback integration targets are allowed (development and test). Any other base URL — including
   a real public registry — answers `skill_registry_unavailable` (503) and sends nothing. Live
   qualification records the exact registry, operation set, version and limits with owner, date,
   receipt and invalidation condition, and flips this gate for that registry only.
3. **Who.** Search, version listing and import need `run.start` (owners, admins, members: the
   people who may import packages under 06b). Auditors and suspended members reach nothing. The
   database transaction that checks scope ends before the registry is contacted.
4. **Import binds to what was reviewed.** `POST CO/skill-registry/intakes` names the package,
   version and the listed digest the person reviewed. The API re-reads the listing: a version no
   longer listed or withdrawn is `skill_registry_version_unavailable`; a different listed digest is
   `skill_upstream_changed`. The archive is downloaded, its SHA-256 computed locally and compared
   with the listing (`skill_registry_digest_mismatch`, 502, nothing staged). The bytes then go
   through 06b's unzip ceilings and normalization (`Mode::Detect`); an unreadable archive or one
   holding other than exactly one package is `skill_registry_archive_invalid`. The result is an
   ordinary 06b intake (`source_kind = 'registry'`, publisher `thirdParty` named by the registry's
   claim, `sourceRef = registry:{id}/{package}@{version}`), reviewed with the existing file tree and
   manifest and installed by 06b's selection of the **local normalized package digest** against the
   prior installation revision. A registry import never installs.
5. **Provenance (migration 0220).** `skill_registry_provenance` is immutable, one per registry
   intake and linked to its single item: registry id and origin, package, version, publisher claim,
   upstream digest (claim), download digest (computed; a check constraint requires it to equal the
   claim), size, local package digest (null when rejected), registry publication time, optional
   reputation value with its source and observation time (all or none), observation time and author.
   Row security follows the intake (author and owners/admins). Staging lifetime, disposal, approval,
   installation and revocation are 0209/0204's records, unchanged.
6. **Changed bytes need a fresh review.** `skill_registry_latest_digest` (security definer,
   content-free) returns the bytes most recently observed for a registry version in the company,
   across every member's imports. Selecting a registry item whose download digest is no longer the
   latest is refused by the API (`skill_upstream_changed`) and by a trigger on
   `skill_intake_selections`. Imports and selections of one version serialize on an advisory lock.
7. **Duplicates and lost acknowledgements.** The same person importing the same still-staged bytes
   (and still latest) gets that intake back (200) without another download. Idempotency keys hold
   an effect lock across the download, so one key downloads and stages at most once and replays its
   stored answer; a changed body under one key is `idempotency_key_reuse`. Installation is 06b's,
   so the reviewed digest installs exactly once.
8. **Reputation and publisher claims confer nothing.** They are shown with their source and
   observation time, or explicitly as unavailable. Approval stays with owners/admins under 0204.

## Consequences

- No public registry is reachable until one is qualified; the UI shows the unavailable remedy and
  the upload path. Tests use a loopback stand-in that records every request, so the absence of
  tenant identifiers, credentials, prompts, history and local files in outbound requests is
  asserted on the actual bytes sent.
- 06c can consume the same local review contract: provenance is linked to an intake item.
- A registry that republishes a version invalidates earlier unreviewed imports of it; already
  installed versions are unaffected (their digest is pinned).

## Alternatives considered

- **Trust the registry digest without downloading at review time.** Rejected: the reviewed bytes
  must be the installed bytes; only a local digest over the downloaded archive proves that.
- **Use registry-supplied archive URLs.** Rejected: it would let the registry choose arbitrary
  destinations; locators build fixed paths on the approved origin instead.
- **Re-download at install time.** Rejected: the staged, reviewed bytes are what is installed; a
  later observation of different bytes refuses the install instead, without another egress.
