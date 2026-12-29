use vp_shared::EnvConfig;

use crate::{Error, PackageManagerType, load_config};

pub type PackageManagerSpec = (PackageManagerType, String, Option<String>);

/// Parse a package manager requirement, including an optional Corepack integrity hash.
pub fn parse_package_manager_spec(value: &str) -> Result<PackageManagerSpec, Error> {
    let invalid_spec = || Error::InvalidPackageManagerSpec(value.to_string());
    let (name, version) = value.split_once('@').ok_or_else(invalid_spec)?;
    let package_manager = PackageManagerType::from_name(name).ok_or_else(invalid_spec)?;
    let (version, hash) = version
        .split_once('+')
        .map_or((version, None), |(version, hash)| (version, Some(hash.to_string())));
    if version.is_empty() || hash.as_deref() == Some("") {
        return Err(invalid_spec());
    }
    Ok((package_manager, version.to_string(), hash))
}

/// An integrity hash in the form `algorithm.hex`. The SRI form of npm, `algorithm-base64`, can
/// contain `=`, `/`, and `+`, which make a version with the hash invalid SemVer.
pub fn semver_integrity_hash(hash: &str) -> Result<String, Error> {
    let invalid_hash = || vp_error::Error::InvalidHashFormat(hash.into());
    let semver_hash = match hash.split_once('-') {
        Some((algorithm, digest)) => {
            let digest = base64_simd::STANDARD.decode_to_vec(digest).map_err(|_| invalid_hash())?;
            [algorithm, &hex::encode(digest)].join(".")
        }
        None => hash.to_string(),
    };
    // A version that is not valid SemVer is read as any version.
    js_semver::Version::parse(&["0.0.0", &semver_hash].join("+")).map_err(|_| invalid_hash())?;
    Ok(semver_hash)
}

/// Read the package manager override used by `vp` commands.
pub fn package_manager_override() -> Result<Option<PackageManagerSpec>, Error> {
    EnvConfig::get()
        .package_manager
        .as_deref()
        .map(str::trim)
        .filter(|spec| !spec.is_empty())
        .map(parse_package_manager_spec)
        .transpose()
}

/// The version for a package manager that only a lockfile or its config file selected: the one
/// in `VP_PACKAGE_MANAGER`, or else the one set with `vp env default`.
pub async fn version_for_lockfile(
    kind: PackageManagerType,
) -> Result<Option<(String, Option<String>)>, Error> {
    let spec = match package_manager_override()? {
        Some(spec) if spec.0 == kind => Some(spec),
        _ => load_config()
            .await?
            .default_package_manager_version_for(kind)
            .map(|version| parse_package_manager_spec(&vt_str::format!("{kind}@{version}")))
            .transpose()?,
    };
    Ok(spec.map(|(_, version, hash)| (version, hash)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_preserves_version_and_integrity() {
        EnvConfig::with_vars(
            [("VP_PACKAGE_MANAGER", " pnpm@10.6.1+sha512.0123456789abcdef ")],
            |_| {
                assert_eq!(
                    package_manager_override().unwrap(),
                    Some((
                        PackageManagerType::Pnpm,
                        "10.6.1".into(),
                        Some("sha512.0123456789abcdef".into())
                    ))
                );
            },
        );
    }

    #[test]
    fn empty_override_is_ignored() {
        EnvConfig::with_vars([("VP_PACKAGE_MANAGER", "  ")], |_| {
            assert_eq!(package_manager_override().unwrap(), None);
        });
    }

    #[test]
    fn invalid_override_is_rejected() {
        for value in ["pnpm", "pnpm@", "pnpm@+sha512.abc", "pnpm@10.6.1+", "other@1"] {
            EnvConfig::with_vars([("VP_PACKAGE_MANAGER", value)], |_| {
                assert!(package_manager_override().is_err(), "{value}");
            });
        }
    }
}
