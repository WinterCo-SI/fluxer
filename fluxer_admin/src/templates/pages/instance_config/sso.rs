// SPDX-License-Identifier: AGPL-3.0-or-later

use crate::templates::pages::instance_config::ConfigForm;
use crate::{
    api::types::{AccountIdentityMode, SsoConfigResponse},
    templates::components::{
        alert::{AlertVariant, alert},
        form::{
            Checkbox, FORM_INPUT_CLASS, NumberField, form_actions, form_field_group, select_input,
            submit_button, text_input, textarea_input,
        },
        section_card::section_card_with_description,
    },
};
use maud::{Markup, html};

use super::{SSO_ALLOWED_DOMAINS_FIELD, allowed_domains_input};

const SSO_BUTTON_LABEL_MAX_CHARS: usize = 64;

pub(super) fn sso_config_section(
    base: &str,
    config_form: ConfigForm<'_>,
    sso: &SsoConfigResponse,
    identity: AccountIdentityMode,
) -> Markup {
    let allowed_domains = sso.allowed_domains.join("\n");
    let group_role_mappings = sso
        .group_role_mappings
        .iter()
        .map(|mapping| format!("{} = {}", mapping.group, mapping.role_id))
        .collect::<Vec<_>>()
        .join("\n");
    let button_label_placeholder = match sso.display_name.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => format!("Continue with {name}"),
        _ => "Continue with SSO".to_string(),
    };
    let secret_caption = if sso.client_secret_set {
        "A secret is set. Check to clear, or enter a new value to rotate."
    } else {
        "No secret set yet."
    };
    let protocol = if sso.protocol == "saml" { "saml" } else { "oidc" };
    let scim_token_caption = if sso.scim_token_set {
        "A token is set. Check to clear, or enter a new value to rotate."
    } else {
        "No token set yet."
    };
    section_card_with_description(
        "Single Sign-On (SSO)",
        "Configure OpenID Connect or SAML 2.0 SSO for the admin and client apps. When enabled, \
         users can sign in through your SSO provider. Require SSO to block local \
         password registration and login. The provider can also provision accounts and groups over SCIM.",
        html! {
            form method="post" action={(base) "/instance-config?action=update_sso"} {
                (config_form.fields())
                div class="space-y-6" {
                    @if sso.enabled && sso.issuer.as_deref().is_none_or(|issuer| issuer.trim().is_empty()) {
                        (alert(
                            AlertVariant::Warning,
                            Some("SSO is off until you add an issuer."),
                            html! { "Fill in Issuer below, or run rexctl config set sso.issuer <issuer URL> on the server." },
                        ))
                    }
                    div class="flex flex-col gap-2" {
                        (Checkbox {
                            name: "sso_enabled",
                            value: "true",
                            label: "Enable SSO",
                            checked: sso.enabled,
                            enabled: true,
                        }.render())
                        (Checkbox {
                            name: "sso_enforced",
                            value: "true",
                            label: "Require SSO (disables local password login and registration)",
                            checked: sso.enforced,
                            enabled: true,
                        }.render())
                        p class="text-xs text-neutral-500" {
                            "If your provider is down, run rexctl admins sign-in-link <admin> on the server to get in."
                        }
                        (Checkbox {
                            name: "sso_auto_provision",
                            value: "true",
                            label: "Automatically provision users on first SSO login",
                            checked: sso.auto_provision,
                            enabled: true,
                        }.render())
                        p class="text-xs text-neutral-500" {
                            "New people get an account even when registration is closed, and still wait for approval if accounts need it. Limit who gets in at your provider or with Allowed Email Domains."
                        }
                        (Checkbox {
                            name: "sso_username_from_provider",
                            value: "true",
                            label: "Usernames come from your sign-in provider",
                            checked: sso.username_from_provider,
                            enabled: identity.is_username(),
                        }.render())
                        p class="text-xs text-neutral-500" {
                            @if identity.is_username() {
                                "Every SSO sign-in sets the person's username from the provider, and people can't change it in Fluxer."
                            } @else {
                                "Only for instances where people sign in with a username."
                            }
                        }
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (select_input("sso_protocol", "Protocol", &[
                            ("oidc", "OpenID Connect"),
                            ("saml", "SAML 2.0"),
                        ], protocol))
                        p class="text-xs text-neutral-500 self-end" {
                            "OIDC uses the Issuer, Authorization URL, Token URL, Client ID and Secret. SAML 2.0 uses the Issuer as the IdP Entity ID, the IdP SSO URL and the IdP certificate below."
                        }
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (form_field_group("Issuer / IdP Entity ID", "sso_issuer", true, None,
                            Some("For OIDC, the issuer URL of your sign-in provider. For SAML, the Entity ID of the identity provider. For Microsoft Entra, use https://login.microsoftonline.com/<tenant>/v2.0, not /common."),
                            html! {
                                input type="text" id="sso_issuer" name="sso_issuer"
                                    value=(sso.issuer.as_deref().unwrap_or(""))
                                    placeholder="https://idp.example.com"
                                    class=(FORM_INPUT_CLASS);
                            },
                        ))
                        div class="space-y-2" {
                            (select_input("sso_migrate_identities", "SSO Links When the Issuer Changes", &[
                                ("", "Don't save if accounts are linked"),
                                ("move", "Move them to the new issuer"),
                                ("leave", "Leave them on the old issuer"),
                            ], ""))
                            p class="text-xs text-neutral-500" {
                                "Only used for this save. Move them when it's the same provider at a new address. Leave them when it's a different provider."
                            }
                        }
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (text_input("sso_display_name", "Display Name", sso.display_name.as_deref().unwrap_or(""), "Example Identity Provider"))
                        (form_field_group("Button Text", "sso_button_label", false, None,
                            Some("Shown on the sign-in button. Leave empty to use \"Continue with\" and the display name, or \"Continue with SSO\" if there's no display name."),
                            html! {
                                input type="text" id="sso_button_label" name="sso_button_label"
                                    value=(sso.button_label.as_deref().unwrap_or(""))
                                    placeholder=(button_label_placeholder)
                                    maxlength=(SSO_BUTTON_LABEL_MAX_CHARS)
                                    class=(FORM_INPUT_CLASS);
                            },
                        ))
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (text_input("sso_authorization_url", "Authorization URL", sso.authorization_url.as_deref().unwrap_or(""), "https://idp.example.com/oauth/authorize"))
                        (text_input("sso_token_url", "Token URL", sso.token_url.as_deref().unwrap_or(""), "https://idp.example.com/oauth/token"))
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (text_input("sso_userinfo_url", "User Info URL", sso.userinfo_url.as_deref().unwrap_or(""), "https://idp.example.com/oauth/userinfo"))
                        (text_input("sso_jwks_url", "JWKS URL", sso.jwks_url.as_deref().unwrap_or(""), "https://idp.example.com/.well-known/jwks.json"))
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (text_input("sso_client_id", "Client ID", sso.client_id.as_deref().unwrap_or(""), "client-id"))
                        div class="space-y-2" {
                            (form_field_group("Client Secret", "sso_client_secret", false, None, None, html! {
                                input type="password" id="sso_client_secret" name="sso_client_secret"
                                    placeholder="Leave blank to keep existing"
                                    class=(FORM_INPUT_CLASS);
                            }))
                            (Checkbox {
                                name: "sso_clear_client_secret",
                                value: "true",
                                label: "Clear secret",
                                checked: false,
                                enabled: true,
                            }.render())
                            p class="text-xs text-neutral-500" {
                                (secret_caption)
                            }
                        }
                    }
                    div class="space-y-4" {
                        h3 class="text-sm font-semibold" { "SAML 2.0" }
                        div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                            (text_input("sso_saml_idp_sso_url", "IdP SSO URL", sso.saml_idp_sso_url.as_deref().unwrap_or(""), "https://idp.example.com/saml/sso"))
                            (text_input("sso_saml_sp_entity_id", "SP Entity ID", sso.saml_sp_entity_id.as_str(), "https://api.example.com/auth/sso/saml/metadata"))
                        }
                        div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                            (form_field_group("SP ACS URL", "sso_saml_sp_acs_url", false, None, None, html! {
                                input type="url" id="sso_saml_sp_acs_url" name="sso_saml_sp_acs_url"
                                    value=(sso.saml_sp_acs_url.as_str()) disabled class=(FORM_INPUT_CLASS);
                            }))
                            (form_field_group("SP Metadata URL", "sso_saml_sp_metadata_url", false, None, None, html! {
                                input type="url" id="sso_saml_sp_metadata_url" name="sso_saml_sp_metadata_url"
                                    value=(sso.saml_sp_metadata_url.as_str()) disabled class=(FORM_INPUT_CLASS);
                            }))
                        }
                        (textarea_input(
                            "sso_saml_idp_certificate",
                            "IdP Certificate (PEM)",
                            "-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----",
                            sso.saml_idp_certificate.as_deref().unwrap_or(""),
                            4,
                            false,
                        ))
                        div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                            (text_input("sso_saml_email_attribute", "Email Attribute", sso.saml_email_attribute.as_deref().unwrap_or(""), "email"))
                            (text_input("sso_saml_name_attribute", "Name Attribute", sso.saml_name_attribute.as_deref().unwrap_or(""), "name"))
                            (text_input("sso_saml_username_attribute", "Username Attribute", sso.saml_username_attribute.as_deref().unwrap_or(""), "username"))
                            (text_input("sso_saml_groups_attribute", "Groups Attribute", sso.saml_groups_attribute.as_deref().unwrap_or(""), "roles"))
                        }
                        p class="text-xs text-neutral-500" {
                            "Leave attribute names empty to try the common SAML names. The NameID is the stable subject. The groups attribute falls back to the Groups Claim below."
                        }
                    }
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (text_input("sso_scope", "Scope", sso.scope.as_deref().unwrap_or(""), "openid email profile"))
                        (form_field_group("Redirect URI", "sso_redirect_uri", false, None,
                            Some("Register this exact URI with your identity provider. It is the web app address followed by /auth/sso/callback. The desktop and mobile apps sign in through the same URI."),
                            html! {
                                input type="url" id="sso_redirect_uri" name="sso_redirect_uri"
                                    value=(sso.redirect_uri.as_deref().unwrap_or(""))
                                    disabled class=(FORM_INPUT_CLASS);
                            },
                        ))
                    }
                    div class="space-y-4" {
                        h3 class="text-sm font-semibold" { "SCIM Provisioning" }
                        (Checkbox {
                            name: "sso_scim_enabled",
                            value: "true",
                            label: "Allow the provider to provision users and groups over SCIM",
                            checked: sso.scim_enabled,
                            enabled: true,
                        }.render())
                        div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                            div class="space-y-2" {
                                (form_field_group("SCIM Bearer Token", "sso_scim_token", false, None, None, html! {
                                    input type="password" id="sso_scim_token" name="sso_scim_token"
                                        placeholder="Leave blank to keep existing"
                                        class=(FORM_INPUT_CLASS);
                                }))
                                (Checkbox {
                                    name: "sso_clear_scim_token",
                                    value: "true",
                                    label: "Clear token",
                                    checked: false,
                                    enabled: true,
                                }.render())
                                p class="text-xs text-neutral-500" { (scim_token_caption) }
                            }
                            (form_field_group("SCIM Base URL", "sso_scim_base_url", false, None,
                                Some("Register this base URL and the bearer token with your provider."),
                                html! {
                                    input type="url" id="sso_scim_base_url" name="sso_scim_base_url"
                                        value=(sso.scim_base_url.as_str()) disabled class=(FORM_INPUT_CLASS);
                                },
                            ))
                        }
                    }
                    (allowed_domains_input(
                        SSO_ALLOWED_DOMAINS_FIELD,
                        &allowed_domains,
                        "Limit SSO logins to these domains (one per line). Leave empty to allow any verified email.",
                    ))
                    div class="grid grid-cols-1 gap-4 sm:grid-cols-2" {
                        (select_input("sso_session_lifetime_mode", "Sign People Out", &[
                            ("inactivity", "After this many days of inactivity"),
                            ("fixed", "This many days after sign-in"),
                            ("never", "Never sign people out"),
                        ], &sso.session_lifetime_mode))
                        (NumberField {
                            name: "sso_session_lifetime_days",
                            label: "Days",
                            value: &sso.session_lifetime_days.to_string(),
                            min: Some(1),
                            max: Some(3650),
                            step: "1",
                            helper: Some("Applies to sessions from your sign-in provider, including ones that already exist. Not used when people are never signed out. Passwords and passkeys are not affected."),
                            placeholder: Some("30"),
                        }.render())
                    }
                    div class="space-y-2" {
                        (text_input("sso_groups_claim", "Groups Claim", sso.groups_claim.as_deref().unwrap_or(""), "groups"))
                        (textarea_input(
                            "sso_group_role_mappings",
                            "Community Roles From Groups",
                            "staff = 1400000000000000001\n/engineering/devs = 1400000000000000002",
                            &group_role_mappings,
                            4,
                            false,
                        ))
                        p class="text-xs text-neutral-500" {
                            "Only used in single-community mode. Write one mapping per line, as the group name the provider sends, \"=\" and the ID of a role in the single community. \
                             At every SSO sign-in, members get each listed role whose group they are in and lose each listed role whose group they left. \
                             Roles not listed here are never changed. If the provider sends no groups claim, members lose every listed role. Keycloak leaves the claim out when someone is in no groups. \
                             Leave the claim empty to use \"groups\"."
                        }
                    }
                    (form_actions(html! {
                        (submit_button("Save SSO Settings"))
                    }))
                }
            }
        },
    )
}
