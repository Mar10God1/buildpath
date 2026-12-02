/**
 * Who owns a core record. LifePath scopes every row to one user; BuildPath scopes to a project (most records) or an
 * organization (companies and people shared across jobs). Every lib/core function that reads or writes records takes
 * one of these instead of a hard-coded id, so the same code can serve another Path app later.
 * See docs/LIFEPATH_CORE_PORT.md, "Owner scope".
 */
export type OwnerScope =
  | { kind: "project"; projectId: string }
  | { kind: "organization"; organizationId: string };

export const projectScope = (projectId: string): OwnerScope => ({ kind: "project", projectId });
export const organizationScope = (organizationId: string): OwnerScope => ({ kind: "organization", organizationId });

/** The column that carries the scope on a core table, and its value: for `.eq(...scopeFilter(scope))`. */
export function scopeFilter(scope: OwnerScope): [column: "project_id" | "organization_id", id: string] {
  return scope.kind === "project" ? ["project_id", scope.projectId] : ["organization_id", scope.organizationId];
}

/** The scope columns to set when inserting a core row. */
export function scopeColumns(scope: OwnerScope): { project_id: string } | { organization_id: string } {
  return scope.kind === "project" ? { project_id: scope.projectId } : { organization_id: scope.organizationId };
}

/**
 * The capability a caller needs, as `private.can_project(project_id, capability)` checks it in the database.
 * Organization-scoped records use `private.is_org_member(organization_id)` instead and have no capability.
 */
export type CoreAccess = "view_project" | "edit_timeline" | "view_costs" | "manage_project";
