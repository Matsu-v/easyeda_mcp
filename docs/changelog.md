# Changelog

All notable changes to the EasyEDA Pro MCP server and browser extension are documented on this page.

For packaged `.eext` and `.mcpb` downloads and checksums, see [GitHub Releases](https://github.com/VLab-Software/easyeda_mcp/releases).

## Unreleased (Extension `0.5.12`)

### Schematic components on the active page

- fix(schematic): moving, updating or deleting a schematic component could be refused with `stale_mutation` for no visible reason. Schematic primitive ids such as `e156` are only unique within one page, and the component lookup read every loaded page, so the stale check and the readback could pick another page's primitive with the same id (seen with a capacitor on one page and a net flag on another). Prepare, the stale check, the write and the readback now all use the component on the active schematic page, which is the page EasyEDA's `modify` and `delete` act on. A primitive id is matched before a designator
- fix(schematic): a component whose designator is only on another page is refused at prepare with `component_on_other_page` and the advice to open that page, instead of a preview for a write that would act on the active page. An id found only on another page gets the same error, with the note that it can be a different object
- fix(schematic): a delete is verified on the active page, so a primitive with the same id on another page no longer makes it look as if the component still exists
- fix(schematic): the `affectedConnections` of a wire or net-label write list pins of the active page only; pins of another page at the same coordinates were reported before

### Unroute, batch delete and paging

- fix(pcb): `unroute` did nothing. It called `pcb_Document.clearRouting({ nets })`, but `clearRouting` only takes `"all"` (its default: every route on the board), `"net"` or `"connection"` (both act on the selection) and silently ignores anything else. Unroute now deletes the tracks, arc tracks and vias of the given nets by id through `pcb_PrimitiveLine` / `pcb_PrimitiveArc` / `pcb_PrimitiveVia` `.delete`, in chunks of 200, and verifies the result (`deleted`, `remaining`, `remainingIds`, `complete`). The preview shows counts per kind and per net and warns about nets without copper; the confirm is refused when that copper changed since the preview
- feat(pcb): `easyeda_prepare_pcb_routing` `unroute` takes `primitiveIds`: any mix of track, arc track, via and fill ids deleted in one confirmed mutation. Unknown ids are refused at prepare. Ids already gone at confirm are skipped, because one missing id makes EasyEDA skip its whole delete call
- fix(pcb): the direct `easyeda_confirmed_action` `unroute` (it only ever called `clearRouting`) now refuses and points to the prepared unroute
- feat(pcb): `easyeda_get_pcb_tracks` and `easyeda_get_pcb_vias` take `offset` and return `offset` and `nextOffset`, for boards with more than 500 tracks or vias
- fix(pcb): net reports, airwire estimates, net-constraint lengths and the create readbacks read every track and via instead of the first 500
- fix: a write readback compares `rotation` modulo 360, so an imported -90 read back as 270 is no longer a mismatch
- feat: every mutation preview names its target in `on` (project and document, with ids), and the prepare summaries print it; a copied project keeps its original's document ids
- docs: the MCP server sends `instructions` to every client: do not reload the extension, restart EasyEDA or the server, or switch tabs while another session works on the board, plus the EasyEDA API pitfalls above. Also in `docs/safety.md`

### Arc tracks and track delete

- fix(pcb): arc-shaped tracks were invisible to the bridge: `fetchPcbTracks` read only `pcb_PrimitiveLine`. Copper arcs from `pcb_PrimitiveArc.getAll` are now listed as tracks with `shape: "arc"`, `arcAngle`, `radius` and the length along the arc, so `easyeda_get_pcb_tracks`, net reports, routing status and net constraints include them. Arcs on silkscreen, the outline and other non-copper layers are left out
- fix(pcb): track modify and delete go to `pcb_PrimitiveArc.modify` / `pcb_PrimitiveArc.delete` for an arc and to `pcb_PrimitiveLine` for a straight track; arc modify accepts `arcAngle` (`0 < |arcAngle| < 360`), and a straight track refuses it. New straight segments are never matched against arcs in the merge/split readback
- fix(pcb): a track delete or modify that EasyEDA did not carry out now says why. In EasyEDA Pro 4.1.126 the API writes only to the active PCB tab and its window bridge swallows canvas errors such as an unknown id, so `pcb_PrimitiveLine.delete` returns `true` even when nothing was deleted; the readback error names the active tab, a read-only document and a stale id as the causes, and reports when `pcb_PrimitiveArc.delete` returned `false`

### Merged from community forks

Thanks to [CDO-Robotics](https://github.com/CDO-Robotics/easyeda_mcp) (branch `fix/bridge-port-in-use`, upstream issue #57) and [H1M4W4R1](https://github.com/H1M4W4R1/easyeda_mcp) (Patryk Pastuszka, `master` of 13-14 Dec). Where a fork and this branch changed the same PCB code, this branch's version is kept because it was verified on a live board: track/via creation, verbose DRC, and copper pours.

- fix(bridge) (CDO-Robotics): a second MCP client no longer makes the server exit with "Connection closed" when port 8765 is in use. An instance that finds the port held by another instance of this server relays its calls through it (`/easyeda-mcp/info`, `/easyeda-mcp/peer`), mirrors its status, keeps the error types (unavailable, timeout, protocol, RPC) and takes over the port when the owner exits. If the port is held by something that cannot relay, `connectionState` is `port-in-use` and the bind is retried every 5 s (server change: needs a rebuild and restart)
- fix(bridge): the relay keeps the stale-instance guard: the owner addresses the current extension instance and ignores stale ones, relayed answers carry the answering `instanceId` and `extensionVersion`, so `lastResponder` is right on every instance, and the "only a stale instance answered" error survives the relay
- feat(schematic) (H1M4W4R1): `easyeda_run_schematic_erc` expands native ERC groups into individual errors and warnings with descriptions or known-rule explanations, rule codes and affected primitives, designators, pins, sheets and nets, and flags boolean-only SDK results instead of inventing a violation
- feat(schematic) (H1M4W4R1): component-backed net ports are discovered and their net renamed where supported; net-port updates from the component tool go through the port adapter, unsupported edits are refused at prepare and updated values are verified on readback (#56)
- fix(mutation) (H1M4W4R1): confirmed mutations re-read their baseline under the execution lock and query the active document again after the write; a stale preview is blocked without a write, and an uncertain outcome (including `readback_failed`) is reported as unknown and not replayed
- fix(pcb): the copper refill baseline is re-read with the same fields and limit as its preview, so confirmed pour and plane refills are not refused as stale
- fix(pcb) (H1M4W4R1): the board outline is read from layer 11 and straight native outline polylines are supported; `easyeda_get_board_outline`, routing net lengths (`netLengthUnit: "mm"`), airwires, placement and net reports, net classes, differential pairs, length groups and 3D inspection report mm, converted from the native mil. Component, pad, track, via and copper zone values stay native mil, and the tool descriptions now say which unit each tool uses
- fix(pcb) (H1M4W4R1): routing completeness is `unknown` (`countsKnown: false`) when EasyEDA gives no connectivity evidence for a net; track length, segment counts and copper zones no longer count a net as routed
- fix(pcb) (H1M4W4R1): external routing imports use the official positional `pcb_PrimitiveLine.create` / `pcb_PrimitiveVia.create` signatures (#58) and verify the returned ids on readback
- fix(pcb): a via create that returns no id is matched by position, and a copper zone or keepout create without an id is no longer "verified" against an existing primitive
- fix(extension) (H1M4W4R1): save goes through the active document's own API and a failed save is reported; file export sends only real File/Blob data and exports real project archives; navigation uses the schematic APIs on schematic canvases and reports native failures; the dispatcher refuses inherited handler names and non-object params; component lists read SDK getters; the legacy net-name API fallback works; missing schematic pin data is not reported as zero pins
- not taken from H1M4W4R1: their track/via, DRC and copper pour changes (this branch's live-verified versions are kept, including the 0.5.7 pour create and plane refill), strict property verification after track/via modify, rejecting via `startLayer`/`endLayer` (this branch accepts them with a warning), and the README badge removal. From CDO-Robotics only `fix/bridge-port-in-use` is taken (its two code commits and its troubleshooting note), not the upstream HEA-skills docs it was based on, nor the rebranding commit

### Navigation

- fix(navigation): `easyeda_navigate_region` in region mode now zooms so the rectangle fills the view (90 % of the limiting side) instead of only re-centering. In EasyEDA Pro 4.1.126, `pcb_Document.navigateToRegion` only pans (and draws a 3 s indicator box), and `dmt_EditorControl.zoomToRegion` on a PCB tab fits the whole design because the PCB `adaptAll` handler ignores the box. On PCB and footprint tabs the bridge now fits the camera through `dmt_EditorControl.zoomTo(x, y, scaleRatio, tabId)`: one call at a known scale reads the view size, a second applies the fitting scale. Coordinates are mil in the track frame, and left/right and top/bottom may come in any order. The result has `zoomed` and a `zoom` block with `method`, `scaleRatio` (raw camera scale: screen pixels per 10 mil), `pixelsPerMil`, `fillRatio` and the visible `viewport` in mil. Schematic tabs use `zoomToRegion`; without `zoomTo`, the bridge falls back to a pan with `zoomed: false` and a warning. `easyeda_navigate_component` zooms to the component's box the same way
- fix(navigation): merging the zoom fix with H1M4W4R1's navigation changes keeps the PCB camera fit (their `zoomToRegion`-first order shows the whole board on EasyEDA 4.1.101) and takes their document-type handling: on a schematic tab a `false` from `dmt_EditorControl.zoomToRegion` throws `navigation_failed`, and the pan-only fallback uses `sch_Document.navigateToRegion` instead of the PCB one

### Copper pours, tracks, vias, DRC and stale instances (extension `0.5.2` to `0.5.7`)

- fix(pcb): copper pour and fill create failed on every outline with `Cannot read properties of undefined (reading 'primitiveId')`. The EasyEDA Pro 4.1.101 canvas builds a region only from a closed path, and the bridge sent the ring without its closing vertex; the canvas error is swallowed by EasyEDA's window bridge and the pro-api 0.3.99 wrapper then fails on `undefined`. Outlines are now closed on their first vertex
- fix(pcb): copper zone outlines are sent and read back in the same frame as tracks, pads and vias, without the Y flip: the EasyEDA Pro 4.1.126 code negates Y neither for `pcb_PrimitiveLine.create` nor for polygon sources, so the flip would have mirrored every pour across the X axis (and `easyeda_get_copper_zones` reported existing zones mirrored)
- fix(pcb): a refused copper zone create or modify now says what EasyEDA's canvas checks (active editable PCB tab, existing net, layer in the stack, closed outline with area) instead of the bare TypeError; a layer outside the board's layer stack and an outline without area are refused at prepare
- feat(pcb): copper zone create accepts `properties.kind: "fill"` (or `"pour"`) to make a static copper fill through `pcb_PrimitiveFill.create`, same as `fillType: "fill"`
- fix(pcb): copper `rebuild` reaches plane zones: `layer` accepts several layers, board layer names (`"GND"`) and `"planes"` (`rebuildCopperRegionsByLayer` refills plane copper on inner layers); a plane zone id is refilled through its layer (given, or found from its poured copper), and an unknown id explains which plane layers to pass. The readback reports `planePouredCount` and `includesPlanes`, and warns when the API in use skips plane copper
- fix(pcb): a via create, modify or delete on a board with inner plane layers warns that plane copper is not refilled (DRC `Plane Zone to Via` / `Hole to Plane Zone`) and lists `planeLayers`
- fix(pcb): track create no longer fails with `readback_failed` when EasyEDA merges the new line into collinear same-net copper or splits a track where it ends; the readback lists the covering tracks under their new ids
- fix(pcb): `easyeda_run_drc` clearance records: placeholders such as `{minDistance}` / `{shouldBe}` come from `explanation.param` (with units), `evidence` reads the measured `minDistance` against `shouldBe`, `rule` falls back to the object pair (`errorObjType`, e.g. `Plane Zone to Via`), `errData.obj1`/`obj2` give `primitiveId`, and kinds with parentheses (`Copper Region(Filled)`) parse
- fix(pcb): `easyeda_run_drc` reads the live verbose record format: `obj1`/`obj2` `{ typeName, suffix }` become `objects` (with `primitiveId` from `objs`), `explanation.str` is rendered into `message` with `{obj1}`/`{obj2}` filled in, `rule` is the check (`errData.errorType`, e.g. `No Connection`), layers come from `errData.layerIds`, and positions (`pos`, `errData.position`, EasyEDA's 10-mil unit) are converted to mil; the truncated `rawResult` echo is replaced by `rawSummary` (violations per DRC panel group)
- fix(bridge): after re-importing the extension, an older extension instance could keep answering calls. EasyEDA shares one `sys_WebSocket` per extension and id, and `register()` ignores new callbacks while that socket is active. Each extension load now has an `instanceId`; the instance that activates or reconnects last records itself in the extension user config, closes the shared socket and registers again, and older instances (0.5.4+) retire: no heartbeat, no answers, no reconnect
- fix(bridge): the server addresses each call to the instance that said hello last (`targetInstanceId`), ignores status updates and answers from other instances, reports `instanceId` and `lastResponder` in `easyeda_live_status`, and explains a timeout when only a stale instance answered (server change: needs a rebuild and restart)
- fix(pcb): `easyeda_run_drc` returns the real violation list: it calls `pcb_Drc.check(strict, false, true)` (verbose records, no DRC panel), flattens EasyEDA's grouped tree and normalizes each record into `rule`, `category`, `objects[{kind, net, id}]`, `layer` and `message`; `pcb_Drc.getDrcResult()` (EasyEDA 4.1.93+) supplies records when only pass/fail comes back and marks incomplete runs as not passed
- fix(pcb): tracks and vias are created with the official positional signatures `pcb_PrimitiveLine.create(net, layer, startX, startY, endX, endY, lineWidth)` and `pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, ...)`; values stay native mil, with mil defaults and a warning for values that look like mm
- fix(pcb): copper zones now use the official EasyEDA Pro pour API (`pcb_PrimitivePour`, `pcb_PrimitivePoured`, `pcb_PrimitiveFill`, `pcb_MathPolygon`) to list, create, modify, delete and refill pours; the non-existent `pcb_PrimitiveCopperArea` stays only as a feature-detected fallback, and `pcb_PrimitiveRegion` is no longer used for copper zones
- feat(pcb): `fillType` accepts `solid`, `90grid`/`hatched`, `45grid` and `fill` (static copper fill); pour options `pourName`, `pourPriority`, `preserveSilos`, `lineWidth`, `primitiveLock` and `rebuild` go in `properties`; rebuild can target one pour, one layer or the whole board
- feat(extension): `easyeda_get_context` reports `pcb_PrimitivePour.*`, `pcb_PrimitiveFill.*`, `pcb_MathPolygon.createPolygon` and derived `copperZone.*` capabilities

## `1.4.1` (Extension `0.5.1`)

- feat: reconcile single-page snapshots with native Protel2 netlists
- fix: serialize native wire readback as plain JSON
- fix: track mutation deadlines and reconcile late completion
- fix: decode native wire segment groups without artificial diagonals
- fix: preserve schematic wire geometry and net identity

## `1.4.0` (Extension `0.5.0`)

- feat(spice): simulation feasibility assessment, component audit and SPICE netlist generation (Phase 5.5)
- feat(export): manufacturing, image rendering, 3D mechanical CAD and project archive exports (Phase 5.4)
- feat(sync): schematic-pcb cross-domain comparison, synchronization and board generation (Phase 5.3)
- feat(schematic): net ports, hierarchical sheet connectors and multi-bit bus mutations (Phase 5.2)
- feat(library): device inspection, pin-to-pad correspondence and alternate part comparison
- feat(pcb): external routing/layout imports and 3D spatial clearance inspection
- feat(pcb): net classes, differential pairs and length matching constraints with API verification
- feat(pcb): airwires and placement/net physical reports with transparent tolerances and inference limits
- feat(pcb): copper zones, rebuild calculations and keepouts with readback verification
- feat(pcb): inspection, creation, modification and deletion of tracks and vias with readback verification
- feat(pcb): detailed DRC execution with categorized violations, evidence, document identity and editor comparison
- feat(pcb): native autoroute and autolayout mutations, destructive unrouting, and external import distinction
- feat(pcb): board outline inspection, creation, polygon sizing, clearing and readback verification
- feat(pcb): component transformation lifecycle with move, rotate, flip, delete and readback verification
- feat(pcb): inspect pads, nets, coordinates and properties with reconciled component tool
- feat(schematic): native nets and ERC inspection by page with explicit inconclusive handling
- feat(schematic): wire and net label mutation lifecycle with coordinate validation and affected connection analysis
- feat(schematic): component mutation lifecycle with create, move, update, delete, ID resolution and readback
- feat(documents): list and open documents by identity with canvas view rendering and focus tracking
- feat(mutation): implement generalized mutation lifecycle with preview, target validation, and readback
- feat(snapshots): enrich snapshots with document identity, completeness, and freshness validation
- feat(identity): add document identity, method capabilities and target validation
- feat(mcp): migrate from @modelcontextprotocol/sdk to modern v2 packages
- chore(quality): add eslint, prettier, dependency boundary checks and ci validation
- refactor(schematic): decouple analysis into types, normalization, connectivity, and checks
- refactor: decouple extension connection, dispatcher and domain handlers
- chore: share RPC contracts and decouple tools from bridge
- Merge PR #23: modularize MCP tools and extension helpers
- chore: remove AGENTS.md
- chore: remove specification template
- docs: remove evolution planning from published documentation
- docs: use project branch prefixes for evolution phases
- docs: establish phase 0A architecture and delivery governance
- chore: modularize mcp tools and extension helpers, add sdd spec template

## `1.3.1` (Extension `0.4.0`)

- docs: add github sponsors badge and support link
- chore: add github funding configuration
- fix(ci): support npm OIDC Trusted Publishing and npm stage publish

## `1.3.0` (Extension `0.4.0`)

**PCB DRC Execution, CPL Export, Layer Stackup, Routing Status, PCB Components, Net Highlighting, Canvas Selection, and Library Search**

- **Active PCB DRC execution (`easyeda_run_drc`)**: execute native PCB design rule checks (`eda.pcb_Drc.check`) with optional verbose violation reporting.
- **Pick-and-Place / CPL export (`easyeda_export_cpl`)**: generate component placement files (`eda.pcb_ManufactureData.getPickAndPlaceFile`) for SMT assembly workflows.
- **PCB layer stackup (`easyeda_get_pcb_layers`)**: inspect active PCB layers, copper thicknesses, visibility, and layer types with case-insensitive copper filtering.
- **PCB routing status (`easyeda_get_routing_status`)**: inspect routed vs. unrouted nets, track segments, vias, and airwire/ratline completion status on the active PCB.
- **PCB component placement inspection (`easyeda_list_pcb_components`)**: list placed PCB footprints with coordinates, rotation, layer side (`top`/`bottom`), and designator filters.
- **Interactive net highlighting (`easyeda_highlight_net`)**: highlight and dim specific nets directly on the active PCB canvas.
- **Canvas selection inspection (`easyeda_get_selection`)**: inspect currently selected primitives on the active schematic or PCB canvas.
- **Component library search (`easyeda_search_library`)**: search EasyEDA/LCSC component libraries (`eda.lib_Device.search`) by query and library UUID.

## `1.2.0` (Extension `0.2.0`)

**One-Command Client Setup, 1-Click Install Links, and Claude Desktop `.mcpb` Bundle**

- **Multi-client auto-installer (`npx -y @vlabsoftware/easyeda-pro-mcp setup`)**: automatically detects and configures **Claude Desktop**, **Cursor**, **VS Code** (`servers` schema), **Antigravity**, **Windsurf**, **Claude Code** (`~/.claude.json`), and **Codex** (`~/.codex/config.toml`) across macOS, Windows (`cmd /c npx`), and Linux while preserving existing MCP servers and comments.
- **Bundled `.eext` extension in npm package (`export-extension`)**: packages `build/dist/easyeda_mcp_bridge.eext` inside `@vlabsoftware/easyeda-pro-mcp` so `setup` and `export-extension` extract the version-matched EasyEDA Pro extension directly to disk without cloning the repository.
- **1-click install badges & Claude Desktop `.mcpb` bundle (`npm run package:mcpb`)**: adds verified 1-click install links for Cursor and VS Code plus a standalone `easyeda-pro-mcp.mcpb` (`manifest_version: "0.3"`) archive for Claude Desktop.
- **Bridge environment variable hardening**: safely falls back to `127.0.0.1:8765` when `EASYEDA_MCP_WS_HOST` or `EASYEDA_MCP_WS_PORT` are blank strings.

## `1.1.0` (Extension `0.2.0`)

**PCB DRC Design Rule Inspection and Editing ([#14](https://github.com/VLab-Software/easyeda_mcp/issues/14))**

- **Native PCB DRC rule reads (`easyeda_get_drc_rules`)**: inspect `current` PCB rules, saved `configurations`, `netRules`, `netByNetRules`, and `regionRules`, along with per-method runtime capability detection on `eda.pcb_Drc`.
- **Immutable DRC edit previews (`easyeda_prepare_drc_edit`)**: stage changes without modifying the PCB and receive an `editId`, target PCB identity (`projectUuid`, `documentUuid`, `tabId`), before/after snapshot, and exact confirmation phrase.
- **Confirmed DRC rule updates (`easyeda_confirmed_action` with `action: "editDrcRules"`)**:
  - `createConfiguration`: create a new named rule profile (`allowOverwrite=false`).
  - `updateCurrentConfiguration`: update the active PCB rule configuration.
  - `replaceNetRules`, `replaceNetByNetRules`, `replaceRegionRules`: replace rule tables on the active PCB.
- **Stale-state & transport safety (`easyeda_get_drc_edit_result`)**: enforce exact confirmation (`CONFIRM editDrcRules <editId>`) at both the MCP server and extension boundaries, block execution if the PCB target, session, or underlying rules changed since preview, verify changes via full native readback, and query inconclusive/timed-out edits without replaying mutations.
- **Release & CI hardening**: unified runtime/package/manifest version checks (`src/version.ts`), end-to-end stdio + WebSocket DRC smoke test (`npm run test:smoke:drc`), and [DRC Rule Editing documentation](./drc-rules.md).

## `0.1.0` (Extension `0.1.0`)

**Initial Public Release**

- Local MCP server over `stdio` paired with the EasyEDA Pro WebSocket bridge extension (`ws://127.0.0.1:8765`).
- Live project and active document context (`easyeda_live_status`, `easyeda_doctor`, `easyeda_get_context`).
- Schematic inspection (`easyeda_schematic_snapshot`, `easyeda_list_schematic_components`, `easyeda_get_component_pins`, `easyeda_find_component`, `easyeda_find_net`).
- Net and component tracing (`easyeda_trace_net`, `easyeda_trace_component`, `easyeda_find_unconnected_pins`).
- Schematic validation and targeted connection assertions (`easyeda_validate_schematic_area`, `easyeda_verify_connections`).
- Editor navigation and manufacturing exports (`easyeda_navigate_component`, `easyeda_navigate_region`, `easyeda_zoom_board`, `easyeda_export_bom`, `easyeda_export_netlist`, `easyeda_export_gerber`, `easyeda_export_pdf`).
- Confirmation-gated editor actions (`easyeda_confirmed_action`: `save`, `importChanges`, `autoroute`, `autolayout`).
