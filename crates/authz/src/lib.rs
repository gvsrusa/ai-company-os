/// Tenant RBAC for verified human and service principals. Unknown inputs fail closed.
pub fn can(role: &str, action: &str) -> bool {
    match action {
        "tenant.read" | "company.read" | "project.read" | "knowledge.read" | "catalog.read"
        | "run.read" | "approval.read" => matches!(role, "owner" | "admin" | "member" | "auditor"),
        "company.create"
        | "company.update"
        | "agent.manage"
        | "policy.manage"
        | "integration.manage"
        | "member.invite"
        | "member.roles"
        | "reuse.decide"
        | "approval.revoke"
        | "integration.query"
        | "blueprint.manage"
        | "tracker.resolve"
        | "knowledge.quarantine" => {
            matches!(role, "owner" | "admin")
        }
        "project.create" | "project.update" | "objective.write" | "requirement.write"
        | "knowledge.write" | "catalog.write" | "task.write" | "task.review" | "run.start"
        | "design.write" | "design.review" | "approval.request" | "approval.decide"
        | "signal.write" => matches!(role, "owner" | "admin" | "member"),
        "member.suspend" | "run.abandon" => matches!(role, "owner"),
        "audit.read" => matches!(role, "owner" | "admin" | "auditor"),
        "events.relay"
        | "integration.reconcile"
        | "knowledge.ingest"
        | "signals.ingest"
        | "releases.ingest"
        | "tracker.sync" => matches!(role, "service"),
        _ => false,
    }
}
