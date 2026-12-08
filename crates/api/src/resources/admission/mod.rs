//! ADR-0221: fair admission of distinct tasks and aggregate reservation of unattended spend.
//!
//! - `reservations`: the claim every run passes in `Dispatcher::decide` before its workflow is
//!   started (direct starts, plan launches, authorized starts, review children, mandate wakes and
//!   recovered dispatches), and the unattended spend envelope.
//! - `scheduler`: leases waiting requests across tenants in rotation and decides them.
//! - `limits`: `GET/PUT /v1/companies/{companyId}/admission-limits`, the owner's authorization.
//! - `status`: one request's read-only status by request id or by run id (Cowork 15b).
mod limits;
pub(crate) mod reservations;
pub(crate) mod scheduler;
pub(crate) mod status;

pub fn router() -> axum::Router<crate::App> {
    limits::router().merge(status::router())
}
