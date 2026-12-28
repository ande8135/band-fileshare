locals {
  # Each deployment has its own Terraform workspace (see deploy.sh).
  is_default = terraform.workspace == "default"
  name       = coalesce(var.name, local.is_default ? "bandfileshare" : "${terraform.workspace}-fileshare")
  logo_path  = "${path.module}/../${var.logo_file}"
  # coalesce: the light theme reuses the main logo unless it has its own.
  logo_light_path = "${path.module}/../${coalesce(var.logo_light_file, var.logo_file)}"

  # Cognito's CSS has no color functions, so derive the sign-in button's shades here.
  accent_rgb   = [for i in [1, 3, 5] : parseint(substr(var.accent_color, i, 2), 16)]
  accent_hover = format("#%02x%02x%02x", [for c in local.accent_rgb : floor(c * 0.88)]...)
  accent_is_light = (
    local.accent_rgb[0] * 299 + local.accent_rgb[1] * 587 + local.accent_rgb[2] * 114
  ) / 1000 > 160
  accent_button_text = local.accent_is_light ? "#111111" : "#ffffff"
  # Keep the reference to the distribution even when custom_domain is set. It makes everything
  # that uses site_url (Cognito callbacks, CORS, config.js) wait until the distribution serves
  # that domain, so a failed certificate can't leave sign-in pointing at a dead address.
  site_url        = "https://${coalesce(var.custom_domain, aws_cloudfront_distribution.site.domain_name)}"
  allowed_origins = concat([local.site_url], var.dev_origins)
  callback_urls   = [for o in local.allowed_origins : "${o}/"]
}
