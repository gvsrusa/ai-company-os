use ipnet::IpNet;
use std::{net::IpAddr, sync::LazyLock};

static PRIVATE: LazyLock<Vec<IpNet>> = LazyLock::new(|| {
    [
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.0.2.0/24",
        "192.88.99.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "198.51.100.0/24",
        "203.0.113.0/24",
        "224.0.0.0/4",
        "240.0.0.0/4",
        "::/96",
        "64:ff9b::/96",
        "64:ff9b:1::/48",
        "100::/64",
        "2001::/23",
        "2001:db8::/32",
        "2002::/16",
        "fc00::/7",
        "fe80::/10",
        "fec0::/10",
        "ff00::/8",
    ]
    .iter()
    .map(|s| s.parse().expect("integration address range"))
    .collect()
});

#[derive(Clone, Copy, PartialEq)]
pub enum Class {
    Public,
    Loopback,
    Private,
}
impl Class {
    pub fn name(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Loopback => "loopback",
            Self::Private => "private",
        }
    }
}

pub fn classify(address: &str) -> Class {
    // A scoped address may be returned by the local resolver. Classify its actual interface IP.
    let bare = address
        .split_once('%')
        .filter(|(ip, zone)| ip.contains(':') && !zone.is_empty())
        .map_or(address, |(ip, _)| ip);
    let Ok(mut ip) = bare.parse::<IpAddr>() else {
        return Class::Private;
    };
    if let IpAddr::V6(v6) = ip
        && let Some(mapped) = v6.to_ipv4_mapped()
    {
        // Preserve the distinction made by the existing policy for canonical ::ffff:hex.
        if bare
            .get(..7)
            .is_some_and(|s| s.eq_ignore_ascii_case("::ffff:"))
            && !bare.contains('.')
        {
            return Class::Private;
        }
        ip = IpAddr::V4(mapped);
    }
    if ip.is_loopback() {
        Class::Loopback
    } else if PRIVATE.iter().any(|range| range.contains(&ip)) {
        Class::Private
    } else {
        Class::Public
    }
}

#[derive(Clone, Copy)]
pub struct Policy {
    pub allow_loopback: bool,
    pub allow_private: bool,
}
impl Policy {
    pub fn admit(self, addr: Class) -> bool {
        match addr {
            Class::Public => true,
            Class::Loopback => self.allow_loopback,
            Class::Private => self.allow_private,
        }
    }
}
