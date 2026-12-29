## 2026-12-27

The user requested simpler phone and tablet layouts, faster interaction, bug fixes and a GitHub push. We shortened Today and Customers, grouped phone destinations in a grid, kept the active page visible and reused customer search keys and unchanged rows. The dashboard search now replaces a failed response on success, and the task arrow belongs to the tap target. In the 320px Chromium fixture, the first customer task moved 196px higher. Test the arrow itself and retry the same query after clearing an error. Browser emulation does not verify physical keyboards. No specific design preference was endorsed.

## 2026-12-27 — Dependency remediation for PR 68

The user requested clean dependency and security checks before merging and deploying. Updated npm overrides and pypdf, and pinned Pillow's upstream ImageMath fix by commit and SHA-256 because no fixed wheel was available. PyPI skips development versions, so CI and predeployment also check the installed Pillow version with OSV. Source builds need JPEG, zlib and WebP support. PyPDF 7 joins adjacent cells, so layout tests use PyMuPDF to inspect rendered lines. Preserve the existing security gates. No new design preferences were stated.

## 2026-12-28 — Release verification for PR 68

The user confirmed the migrated Forge Railway production service. Updated deployment checks and documentation to use its URL and explicit IDs. GitHub evaluates push and pull request refs separately, so the performance runs now use separate concurrency groups. The Pillow container build needs the operating system's multiarch include paths. Kitchen document lists render the latest 20 records first and let users reveal the rest. The recorded performance limit stayed the same. Updated browser assertions to use current workflows and verified download filenames on the local WebKit build. The repository penetration-test check remains blocked by missing configuration. Full CI and the release are still outstanding.

## 2026-12-29 — Interior and architect profiles

The user requested name-only creation, editing under existing permissions, and current profile details throughout linked workflows. Both profile types use the existing MongoDB indexes with optional contact fields. Edits preserve the ID and use a revision check, including for legacy rows with no revision. Read linked labels from the current profile in batches and preserve saved labels for unlinked history. Keep profile updates separate from changes to the linked customer, quotation, or order. No new design preferences were stated.

The release audit flagged the existing Expo transitive dependency pin for node-forge. Updating the existing override to 1.6.0 cleared npm audit without upgrading Expo or changing the release gate.
