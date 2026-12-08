//! Personal WeChat (Cowork 21). **Blocked.** WeChat offers no permitted integration for personal
//! accounts, and automating a personal account through an unofficial client is not acceptable.
//! Until a permitted integration passes, this adapter has no credentials, sends nothing and
//! refuses every inbound request; it stays outside the pilot gate. Corporate WeCom is a separate
//! provider (`wecom`); connecting it connects no WeChat account.
use super::{Refusal, Verdict};

pub(in crate::resources::channels) fn authenticate() -> Result<Verdict, Refusal> {
    Err(Refusal::Unsupported("no_permitted_integration"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_request_is_refused() {
        assert_eq!(
            authenticate(),
            Err(Refusal::Unsupported("no_permitted_integration"))
        );
    }
}
