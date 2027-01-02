## 2026-12-27

The user requested simpler phone and tablet layouts, faster interaction, bug fixes and a GitHub push. We shortened Today and Customers, grouped phone destinations in a grid, kept the active page visible and reused customer search keys and unchanged rows. The dashboard search now replaces a failed response on success, and the task arrow belongs to the tap target. In the 320px Chromium fixture, the first customer task moved 196px higher. Test the arrow itself and retry the same query after clearing an error. Browser emulation does not verify physical keyboards. No specific design preference was endorsed.

## 2026-12-27 — Dependency remediation for PR 68

The user requested clean dependency and security checks before merging and deploying. Updated npm overrides and pypdf, and pinned Pillow's upstream ImageMath fix by commit and SHA-256 because no fixed wheel was available. PyPI skips development versions, so CI and predeployment also check the installed Pillow version with OSV. Source builds need JPEG, zlib and WebP support. PyPDF 7 joins adjacent cells, so layout tests use PyMuPDF to inspect rendered lines. Preserve the existing security gates. No new design preferences were stated.

## 2026-12-28 — Release verification for PR 68

The user confirmed the migrated Forge Railway production service. Updated deployment checks and documentation to use its URL and explicit IDs. GitHub evaluates push and pull request refs separately, so the performance runs now use separate concurrency groups. The Pillow container build needs the operating system's multiarch include paths. Kitchen document lists render the latest 20 records first and let users reveal the rest. The recorded performance limit stayed the same. Updated browser assertions to use current workflows and verified download filenames on the local WebKit build. The repository penetration-test check remains blocked by missing configuration. Full CI and the release are still outstanding.

## 2026-12-29 — Interior and architect profiles

The user requested name-only creation, editing under existing permissions, and current profile details throughout linked workflows. Both profile types use the existing MongoDB indexes with optional contact fields. Edits preserve the ID and use a revision check, including for legacy rows with no revision. Read linked labels from the current profile in batches and preserve saved labels for unlinked history. Keep profile updates separate from changes to the linked customer, quotation, or order. No new design preferences were stated.

The release audit flagged the existing Expo transitive dependency pin for node-forge. Updating the existing override to 1.6.0 cleared npm audit without upgrading Expo or changing the release gate.

## 2027-01-01 — Sanitary Grohe retirement

The user asked to clear the active Grohe catalogue before continuing feature work so the client can prepare the replacement workbook. The retirement command uses the exact Sanitary floor and Grohe brand scope. It inventories active dependencies, checks the reviewed catalogue revision, and verifies a private backup before deactivation. Retain product IDs and media for saved quotations and orders. The production operation retired 1,350 Grohe records. All 20 linked quotation snapshots and the other Sanitary brands’ active counts matched before and after.

The user's category deletion screenshot showed the same admission conflict as the retirement attempt. Railway marked both exact lock owners as removed deployments. After verifying their deployment, process, start time and token fingerprint, we released those two records with a guarded write and private pre-image. Keep active and unknown writers in the admission gate. The user also requested a Delete brand option and asked that the Grohe clearance take priority over those feature changes.

Category removal preserves historical references and requires moving active placements first. Brand removal uses a named owner confirmation and retains its product IDs, media and historical documents. Grohe import fixtures verified workbook category order, Chrome priority within each category and exact Must Buy article matching. The Sanitary changes distinguish customer reassignment from copying and preserve separate customer IDs for shared numbers. Local verification passed 4,518 backend cases, with two optional cases skipped, plus targeted phone, tablet, desktop and WebKit checks. The actual replacement workbook and final category list are still pending.

Hosted CI exposed a hierarchy test that depended on a locally running MongoDB. Keep the category order read explicit in that fixture and also run the unit suite against an unreachable Mongo endpoint. A category order lookup failure keeps retrieved categories usable while staff retry the ordering controls. An explicitly selected customer from another permitted floor remains available inside quotation copying and replacement. Save the local customer link and quotation in the same transaction so a failed quotation change cannot leave a separate profile behind.

## 2027-01-02 — Grohe 2026–27 catalogue

The client supplied the replacement workbook and a 26-category sequence. The workbook uses native Excel in-cell photos and swaps the product description and photo headings. The import preserves original photo bytes, 2,845 source placements on 2,784 exact article numbers, and the requested order. The workbook-only BAU LINE category follows the supplied sequence. Interrupted uploads retain their job and retry individual parts. Add new products preserves existing product details, and archived brands can be reopened by exact name through Catalogue Management without publishing their old range.

The signed-in catalogue can show newly written products before its reference list refreshes. Grohe now loads its ordered category tabs directly when selected or when the browser regains focus. A live brand deletion hit the earlier broad import lock, so reviewed Grohe batches fence their own brand and category deletion waits briefly for conflicting writes. Price replacement, catalogue deletion and repeat application were exercised through the app or its normal API against a disposable Mongo replica.

## 2027-01-02 — Grohe finish families

The user asked for one Grohe product card with named, selectable finishes, including newly added articles. The replacement workbook verifies 2,784 articles and 2,845 placements, yielding 1,240 category cards and 409 with multiple finishes. Preserve distinct configurations that share a model prefix and distinct supplier listings that share a category. When two finishes share a name, show the exact article as secondary text. Keep the selected article's price, photo and required accessories when switching or adding to a quotation.

Apply migration 0049 through the controlled runner with Grohe catalogue writes fenced through the writer handoff. The migration changes grouping and finish metadata, preserves exact IDs and commercial data, and can be safely rerun. Tests cover manual additions, exact listing identity in memory and Mongo reads, and repeated migration execution. The local release audit passed all 1,188 stability and 60 timing cases. No new design preference was explicitly endorsed.

The quotation rename contract fixture needs the builder's brand references and pricing descriptor. Keep the existing immediate rename behavior for other brands and wait for the server's named label on a Grohe code. The updated frontend contract suite and all 4,541 backend unit tests passed locally.

The user asked for glossy as the first Grohe finish and requested live release. Ordinary cards open on Glossy when available, including a manually added finish, while an exact article search opens the article it matched. Preserve category order independently of the opening finish. The production preview found four legacy labels that included the last model digit in the finish code. The corrected preview yields 1,239 cards, 404 with finish choices, and zero unnamed choices. The final glossy flow passed all eight browser profiles and both catalogue read modes.

The live Grohe migration's initial scan reached Atlas's socket timeout before any updates. Bound the product cursor in small batches so the controlled retry can keep each read within its budget. Verify the reviewed revision and backup again before retrying.
