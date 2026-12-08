//! ADR-0232 addendum (Cowork 20b): review pairing requests, test the provider per operation and
//! return one approved file to the verified requester.
//!
//! - **Pairing queue.** A pairing request is a 20 chat binding challenge. Its person approves it
//!   (the same-person web confirmation of 20, idempotent for a lost response); its person or an
//!   owner/admin rejects it; a binding is removed by disconnecting it. Each decision is an
//!   immutable receipt written by the database in the same transaction.
//! - **Provider tests.** Credential, text send, document send and image send are tested and
//!   recorded separately, pinned to the bot version and identity, and expire after a day.
//! - **File return.** `/file` in a bound chat records a request pinned to the provider account,
//!   sender, conversation, inbound update and binding revision. In web, the bound person or an
//!   owner/admin previews one authorized artifact against that exact destination and confirms it:
//!   an immutable selection and one keyed delivery attempt. Destination authority (binding
//!   revision, bot version and identity) and source disclosure (as the bound person) are checked
//!   again immediately before any byte is sent; unbind and bot replacement fence queued sends; a
//!   send with no answer is `unknown` and never resent.
macro_rules! iso {
    ($c:literal) => {
        concat!(
            "to_char(",
            $c,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

mod deliver;
mod probe;
mod queue;
pub(in crate::resources::channels) mod returns;
mod source;

use super::super::{TenantScope, Tx, input, scope, service_scope, uuid_param};
use super::bindings::{coded, manager, telegram};
use crate::{App, http::Problem};
use axum::{
    Router,
    routing::{get, post},
};

pub fn router() -> Router<App> {
    Router::new()
        .route(
            "/v1/companies/{company_id}/channels/pairing",
            get(queue::overview),
        )
        .route(
            "/v1/companies/{company_id}/channels/telegram/tests",
            post(probe::run),
        )
        .route(
            "/v1/companies/{company_id}/channels/telegram/returns/retry",
            post(deliver::retry),
        )
        .route(
            "/v1/channel-pairings/{challenge_id}/approve",
            post(queue::approve),
        )
        .route(
            "/v1/channel-pairings/{challenge_id}/reject",
            post(queue::reject),
        )
        .route(
            "/v1/channel-return-requests/{request_id}",
            get(returns::detail),
        )
        .route(
            "/v1/channel-return-requests/{request_id}/sources",
            get(returns::sources),
        )
        .route(
            "/v1/channel-return-requests/{request_id}/preview",
            get(returns::preview),
        )
        .route(
            "/v1/channel-return-requests/{request_id}/confirm",
            post(returns::confirm),
        )
        .route(
            "/v1/channel-return-requests/{request_id}/reject",
            post(returns::reject),
        )
}

/// Hours a provider test observation stays current.
const TEST_HOURS: i32 = 24;
/// Hours a file request stays open for review.
const REQUEST_HOURS: i32 = 24;
/// Longest note a file request keeps (until it is decided).
const NOTE_MAX: usize = 500;

/// Switch the transaction's person (the bound person, then back): RLS evaluates as them.
async fn act_as(tx: &mut Tx, user: &str) -> Result<(), Problem> {
    sqlx::query("SELECT set_config('app.user_id',$1,true)")
        .bind(user)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
