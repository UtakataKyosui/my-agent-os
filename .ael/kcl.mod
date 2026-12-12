[package]
name = "cloudflare_os"
edition = "v0.13.3"
version = "0.1.0"

[dependencies]
ael = { path = ".gen/ael" }
packs = { path = ".gen/packs" }

[ael]
ignore = [
  "*.ts",
  "*.js",
  "*.mjs",
  "scripts/**",
  "packages/api-cli/**",
  "packages/api-schema/**",
  "packages/bundled-blueprints/**",
  "packages/configurator-ui/**",
  "packages/error-reporting/**",
  "packages/gatekeeper-cloudflare/**",
  "packages/gatekeeper-confluence/**",
  "packages/gatekeeper-email/**",
  "packages/gatekeeper-gitlab/**",
  "packages/gatekeeper-google/**",
  "packages/gatekeeper-homeassistant/**",
  "packages/gatekeeper-kit/**",
  "packages/gatekeeper-linear/**",
  "packages/gatekeeper-microsoft/**",
  "packages/gatekeeper-pagerduty/**",
  "packages/gatekeeper-scheduler/**",
  "packages/gatekeeper-slack/**",
  "packages/gatekeeper-spotify/**",
  "packages/gatekeeper-supabase/**",
  "packages/gatekeeper-websearch/**",
  "packages/gatekeeper-x/**",
  "packages/gatekeeper-zoominfo/**",
  "packages/integration-tests/**",
  "packages/observability/**",
  "packages/office-content/**",
  "packages/pdf-renderer/**",
  "packages/router/**",
  "packages/typed-storage/**",
  "packages/ui/**",
  "packages/workshop-evals/**",
]
