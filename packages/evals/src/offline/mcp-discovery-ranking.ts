// @summary Offline top-1 comparison for lazy MCP keyword discovery; never invokes a provider or a downstream tool.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as McpSearch from "../../../runtime/src/tools/mcp/tool-search";

// Fixed catalog order matters: both revisions use catalog order to break ties.
// The field services mirror the vocabulary in the mcp-lazy-tool behavioral task.
const services = {
  docs: {
    archive_page_preview: "Show what archive_page would remove without changing a document.",
    archive_page: "Remove a published document from the current handbook.",
    find_page: "Locate a handbook article by title or full text.",
    get_record: "Read the text and author of a handbook entry.",
    restore_page: "Recover a previously archived handbook article.",
    list_versions: "Show the revision history of one article.",
  },
  tracker: {
    get_record: "Read a support ticket by reference number.",
    find_issue: "Locate a support ticket by subject or full text.",
    close_issue_preview: "Preview the state transition that close_issue would apply.",
    close_issue: "Resolve an outstanding support ticket.",
    assign_owner: "Transfer responsibility for a ticket to a teammate.",
    reopen_issue: "Move a resolved ticket back to the work queue.",
  },
  builds: {
    get_record: "Read the status and duration of a pipeline run.",
    list_jobs: "List the jobs in a pipeline run.",
    inspect_artifact: "Inspect the manifest produced by download_artifact without transferring files.",
    download_artifact: "Fetch a compiled binary from a completed build.",
    retry_job: "Rerun a failed pipeline job.",
    cancel_job: "Stop an in-progress pipeline job.",
  },
  releases: {
    list_versions: "List published package versions available for installation.",
    inspect_release: "Review notes for a release before calling publish_release.",
    publish_release: "Make a staged package available to users.",
    rollback_release: "Restore production to the preceding deployment.",
    compare_versions: "Show changes between two package versions.",
  },
  logistics: {
    coordinate_sterile_field_unit: "Arrange a sterile expedition rendezvous with a clinical unit.",
    coordinate_specimen_archive: "Transfer preserved specimens to a repository vault.",
    schedule_remote_lab_inventory: "Count sealed laboratory inventory for remote storage.",
    reserve_research_vessel_berth: "Reserve a berth for a research vessel.",
    dispatch_museum_crate_team: "Dispatch a handling team for museum crates.",
  },
};

type Target = { [S in keyof typeof services]: `${S}/${keyof (typeof services)[S] & string}` }[keyof typeof services];
const cases: Record<string, [query: string, target: Target][]> = {
  exact: [
    ["archive_page", "docs/archive_page"],
    ["close_issue", "tracker/close_issue"],
    ["download_artifact", "builds/download_artifact"],
    ["publish_release", "releases/publish_release"],
    ["restore_page", "docs/restore_page"],
    ["reopen_issue", "tracker/reopen_issue"],
    ["list_jobs", "builds/list_jobs"],
    ["dispatch_museum_crate_team", "logistics/dispatch_museum_crate_team"],
  ],
  keywords: [
    ["archive page preview", "docs/archive_page_preview"],
    ["issue close", "tracker/close_issue"],
    ["download artifact binary", "builds/download_artifact"],
    ["release rollback", "releases/rollback_release"],
    ["inventory sealed", "logistics/schedule_remote_lab_inventory"],
    ["job retry", "builds/retry_job"],
    ["versions compare", "releases/compare_versions"],
    ["assign ticket", "tracker/assign_owner"],
  ],
  intent: [
    ["who wrote this handbook entry", "docs/get_record"],
    ["give this ticket to a teammate", "tracker/assign_owner"],
    ["how long did the pipeline run take", "builds/get_record"],
    ["undo the last production deployment", "releases/rollback_release"],
    ["put the archived handbook article back in circulation", "docs/restore_page"],
    ["arrange a sterile expedition rendezvous", "logistics/coordinate_sterile_field_unit"],
    ["find space aboard the research vessel", "logistics/reserve_research_vessel_berth"],
    ["count the samples in remote storage", "logistics/schedule_remote_lab_inventory"],
  ],
  scoped: [
    ["get_record", "docs/get_record"],
    ["get_record", "tracker/get_record"],
    ["get_record", "builds/get_record"],
    ["list_versions", "docs/list_versions"],
    ["list_versions", "releases/list_versions"],
    ["subject full text", "tracker/find_issue"],
    ["stop pipeline", "builds/cancel_job"],
    ["repository vault", "logistics/coordinate_specimen_archive"],
  ],
};

const checkout = process.argv[2] ?? resolve(import.meta.dir, "../../../..");
const moduleUrl = pathToFileURL(resolve(checkout, "packages/runtime/src/tools/mcp/tool-search.ts"));
const { createMcpSearchTool }: typeof McpSearch = await import(moduleUrl.href);
const catalog = Object.entries(services).flatMap(([server, tools]) =>
  Object.entries(tools).map(([tool, description]) => ({ server, tool, description, inputSchema: { type: "object" } })),
);
const search = createMcpSearchTool(catalog);
const controller = new AbortController();
const ctx = { toolCallId: "ranking", signal: controller.signal, abort: () => controller.abort() };
let hits = 0;
let count = 0;
for (const [group, queries] of Object.entries(cases)) {
  let correct = 0;
  for (const [query, expected] of queries) {
    const scope = group === "scoped" ? expected.split("/")[0] : undefined;
    const { output } = await search.execute({ query, server: scope }, ctx);
    // The eager-schema lazy proxy returned a JSON array, with an optional truncation notice.
    const page = output.startsWith("No MCP tools matched") ? [] : JSON.parse(output.replace(/^Showing [^\n]+\n/, ""));
    const first = (Array.isArray(page) ? page : page.matches)[0];
    const actual = first ? `${first.server}/${first.tool}` : "(no match)";
    if (actual === expected) correct++;
    else console.log(`${group} miss: ${JSON.stringify(query)} => ${actual}; expected ${expected}`);
  }
  console.log(`${group}: ${correct}/${queries.length}`);
  hits += correct;
  count += queries.length;
}
console.log(`top-1: ${hits}/${count} (${catalog.length} tools, ${Object.keys(services).length} servers)`);
