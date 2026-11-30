//! Standalone integrations retain the bundled root set from the application's pinned Node runtime.
//! The embedding runtime can instead supply its exact, thread-local list of trusted certificates.
use native_tls::{Certificate, TlsConnector, TlsConnectorBuilder};
use rustls_pki_types::{CertificateDer, pem::PemObject};
use std::{env, fs};

pub struct Trust(Vec<Certificate>);

impl Trust {
    pub fn explicit(roots: &[String]) -> Result<Self, native_tls::Error> {
        roots
            .iter()
            .map(|pem| Certificate::from_pem(pem.as_bytes()))
            .collect::<Result<_, _>>()
            .map(Self)
    }

    pub fn standalone() -> Result<Self, native_tls::Error> {
        let options = env::var("NODE_OPTIONS").unwrap_or_default();
        let flags = flags(&options);
        let system = enabled(
            &flags,
            "use-system-ca",
            env::var("NODE_USE_SYSTEM_CA").as_deref() == Ok("1"),
        );
        let openssl = enabled(&flags, "use-openssl-ca", false);
        let mut roots = Vec::new();
        if !openssl {
            for cert in CertificateDer::pem_slice_iter(include_bytes!("../trust/node-bundled.pem"))
            {
                let cert = cert.expect("checked-in public CA bundle");
                roots.push(Certificate::from_der(&cert)?);
            }
        }
        // Node's explicit getCACertificates('default') list omits both bundled and
        // system roots when --use-openssl-ca is selected. Extra roots still apply.
        if system && !openssl {
            for cert in rustls_native_certs::load_native_certs().certs {
                if let Ok(root) = Certificate::from_der(&cert) {
                    roots.push(root);
                }
            }
        }
        if let Some(path) = env::var_os("NODE_EXTRA_CA_CERTS").filter(|p| !p.is_empty()) {
            match fs::read(path) {
                Ok(bytes) => {
                    for result in CertificateDer::pem_slice_iter(&bytes) {
                        let Ok(cert) = result else {
                            eprintln!("Ignoring an invalid extra CA certificate.");
                            break;
                        };
                        match Certificate::from_der(&cert) {
                            Ok(root) => roots.push(root),
                            Err(_) => {
                                eprintln!("Ignoring an invalid extra CA certificate.");
                                break;
                            }
                        }
                    }
                }
                Err(_) => eprintln!("Could not read the extra CA certificate file."),
            }
        }
        Ok(Self(roots))
    }

    pub fn builder(&self) -> TlsConnectorBuilder {
        let mut tls = TlsConnector::builder();
        tls.disable_built_in_roots(true);
        for root in &self.0 {
            tls.add_root_certificate(root.clone());
        }
        tls
    }
}

pub fn env_proxy_enabled() -> bool {
    enabled(
        &flags(&env::var("NODE_OPTIONS").unwrap_or_default()),
        "use-env-proxy",
        env::var("NODE_USE_ENV_PROXY").as_deref() == Ok("1"),
    )
}

fn enabled(args: &[String], name: &str, default: bool) -> bool {
    let yes = format!("--{name}");
    let no = format!("--no-{name}");
    args.iter().fold(default, |current, arg| {
        let arg = arg.replace('_', "-");
        if arg == yes {
            true
        } else if arg == no {
            false
        } else {
            current
        }
    })
}

// NODE_OPTIONS splits on spaces outside double quotes and supports backslash escaping in a
// quoted argument. A flag inside another option's quoted value must not change trust.
fn flags(options: &str) -> Vec<String> {
    let mut args = vec![];
    let mut current = String::new();
    let mut quoted = false;
    let mut chars = options.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => quoted = !quoted,
            '\\' if quoted => {
                if let Some(c) = chars.next() {
                    current.push(c);
                }
            }
            ' ' if !quoted => {
                if !current.is_empty() {
                    args.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current);
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_options_and_public_bundle() {
        assert_eq!(
            flags(r#"--title="option --use-system-ca" --use-bundled-ca"#),
            ["--title=option --use-system-ca", "--use-bundled-ca"]
        );
        assert!(!enabled(
            &flags("--use-system-ca --no-use_system_ca"),
            "use-system-ca",
            true
        ));
        assert!(enabled(
            &flags("--no-use-openssl-ca --use_openssl_ca"),
            "use-openssl-ca",
            false
        ));
        let roots = CertificateDer::pem_slice_iter(include_bytes!("../trust/node-bundled.pem"))
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(roots.len(), 121);
        for root in roots {
            Certificate::from_der(&root).unwrap();
        }
    }
}
