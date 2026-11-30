use icu_collator::{Collator, CollatorBorrowed};
use icu_locale_core::Locale;
use std::{env, sync::LazyLock};

pub(super) static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(|key| env::var(key).ok())
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    let name = locale
        .split(['.', '@'])
        .next()
        .unwrap_or_default()
        .replace('_', "-");
    let prefs = name.parse::<Locale>().map(|l| l.into()).unwrap_or_default();
    Collator::try_new(prefs, Default::default()).expect("compiled collation data")
});
