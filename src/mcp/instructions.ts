/**
 * Sent to every MCP client at initialize (`instructions`), so each assistant session that uses this server reads it
 * before its first tool call. Keep it short: rules that prevent damage to a live board, not tool documentation.
 */
export const SERVER_INSTRUCTIONS = [
  "EasyEDA Pro MCP drives a live EasyEDA Pro editor through the bridge extension. Several assistant sessions can share one EasyEDA window and one bridge.",
  "",
  "Shared bridge: re-importing or reloading the bridge extension, restarting EasyEDA, restarting this MCP server, or switching, opening or closing EasyEDA tabs interrupts every session that is using the bridge, and a mutation prepared on one tab is refused on another. Before doing any of these, or asking the user to, check that no other session is working on the board, and agree on the moment with the user.",
  "",
  "Writes: every change is prepared first and only applied by easyeda_confirmed_action with the exact confirmation phrase. EasyEDA applies writes only to the active PCB or schematic tab. After a confirmed change, trust the bridge's readback: an error such as readback_failed means the board did not change as asked.",
  "",
  "Units: tracks, vias, pads, pours and component positions are mil (Y up); board outline, net lengths, airwires and reports are mm.",
  "",
  "EasyEDA API pitfalls the bridge handles (pro-api 0.3.99, EasyEDA Pro 4.1.x):",
  '- pcb_Document.clearRouting(type) clears every route on the board when type is "all", which is its default; "net" and "connection" act on the current selection; any other value does nothing and still returns true. To unroute nets, use easyeda_prepare_pcb_routing (action "unroute" with nets or primitiveIds): it deletes the tracks, arc tracks and vias by id and verifies.',
  "- Delete calls can report success without deleting anything: the canvas error is swallowed, and pcb_PrimitiveLine.delete always returns true. Only the readback shows what was deleted.",
  '- Arc-shaped tracks are pcb_PrimitiveArc, separate from straight pcb_PrimitiveLine tracks. easyeda_get_pcb_tracks lists both; arcs have shape "arc".',
  "- Track and via lists return at most 500 items per call: page with offset and nextOffset."
].join("\n");
