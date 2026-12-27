## 2026-12-27

The user requested simpler phone and tablet layouts, faster interaction, bug fixes and a GitHub push. We shortened Today and Customers, grouped phone destinations in a grid, kept the active page visible and reused customer search keys and unchanged rows. The dashboard search now replaces a failed response on success, and the task arrow belongs to the tap target. In the 320px Chromium fixture, the first customer task moved 196px higher. Test the arrow itself and retry the same query after clearing an error. Browser emulation does not verify physical keyboards. No specific design preference was endorsed.

## 2026-12-27 — Dependency remediation for PR 68

The user requested clean dependency and security checks before merging and deploying. Updated npm overrides and pypdf, and pinned Pillow's upstream ImageMath fix by commit and SHA-256 because no fixed wheel was available. PyPI skips development versions, so CI and predeployment also check the installed Pillow version with OSV. Source builds need JPEG, zlib and WebP support. PyPDF 7 joins adjacent cells, so layout tests use PyMuPDF to inspect rendered lines. Preserve the existing security gates. No new design preferences were stated.
