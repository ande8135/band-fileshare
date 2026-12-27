locals {
  # Each deployment has its own Terraform workspace (see deploy.sh).
  is_default = terraform.workspace == "default"
  name       = coalesce(var.name, local.is_default ? "bandfileshare" : "${terraform.workspace}-fileshare")
  logo_path  = "${path.module}/../${var.logo_file}"
  # Keep the reference to the distribution even when custom_domain is set. It makes everything
  # that uses site_url (Cognito callbacks, CORS, config.js) wait until the distribution serves
  # that domain, so a failed certificate can't leave sign-in pointing at a dead address.
  site_url        = "https://${coalesce(var.custom_domain, aws_cloudfront_distribution.site.domain_name)}"
  allowed_origins = concat([local.site_url], var.dev_origins)
  callback_urls   = [for o in local.allowed_origins : "${o}/"]
}
