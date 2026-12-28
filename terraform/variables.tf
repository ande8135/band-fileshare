variable "aws_region" {
  description = "Region to deploy into."
  type        = string
  default     = "us-east-1"
}

variable "name" {
  description = "Prefix for resource names. Lowercase letters, digits and hyphens. Must differ between deployments in one AWS account. Defaults to \"bandfileshare\" for the default deployment and \"<deployment>-fileshare\" for any other. Don't change it once deployed."
  type        = string
  default     = null
}

variable "app_name" {
  description = "Name shown in the web app, the browser tab and invitation emails."
  type        = string
  default     = "VDI File Share"

  validation {
    condition     = can(regex("^[^<>&\"{}]{1,60}$", var.app_name))
    error_message = "app_name must be 1-60 characters without < > & \" { or }."
  }
}

variable "accent_color" {
  description = "Accent color for buttons and highlights in the app and on the sign-in page, as #rrggbb."
  type        = string
  default     = "#ff6000"

  validation {
    condition     = can(regex("^#[0-9a-fA-F]{6}$", var.accent_color))
    error_message = "accent_color must look like #ff6000."
  }
}

variable "logo_file" {
  description = "PNG logo for the app and the sign-in page, as a path from the repository root. Cognito accepts at most 100 KB."
  type        = string
  default     = "web/public/logo.png"
}

variable "custom_domain" {
  description = "Optional address for the site, e.g. \"band.example.com\" (one label below a domain that has a public Route 53 hosted zone in this account; here, example.com). Leave unset to use the cloudfront.net address."
  type        = string
  default     = null

  validation {
    condition     = var.custom_domain == null || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.){2,}[a-z]{2,}$", var.custom_domain))
    error_message = "custom_domain must be a lowercase subdomain such as band.example.com, without https:// or a trailing slash."
  }
}

variable "cognito_domain_prefix" {
  description = <<-EOT
    Prefix for the Cognito hosted-UI domain (<prefix>.auth.<region>.amazoncognito.com).
    Must be unique within the region. You need to know it BEFORE the first apply because
    Google needs the redirect URI https://<prefix>.auth.<region>.amazoncognito.com/oauth2/idpresponse.
  EOT
  type        = string
}

variable "google_client_id" {
  description = "OAuth 2.0 Web client ID from Google Cloud Console."
  type        = string
}

variable "google_client_secret" {
  description = "OAuth 2.0 Web client secret from Google Cloud Console."
  type        = string
  sensitive   = true
}

variable "admin_emails" {
  description = "Owners: permanent administrators. Each gets an invitation email on apply. Other admins and members are managed in the app (Manage users); owners can't be demoted or removed there."
  type        = list(string)

  validation {
    condition     = length(var.admin_emails) > 0
    error_message = "Provide at least one admin email."
  }
}

variable "dev_origins" {
  description = "Extra origins allowed for local development, e.g. [\"http://localhost:8080\"]. Added to Cognito callback/logout URLs and to CORS."
  type        = list(string)
  default     = []
}

variable "lock_total_storage" {
  description = "When true, the total storage cap comes only from total_storage_limit_gb and app admins can't change it. Defaults to true for every deployment except the default one."
  type        = bool
  default     = null
}

variable "total_storage_limit_gb" {
  description = "Starting cap on everything stored in the file bucket, in GB (1 GB = 1024^3 bytes, the unit the app shows). Uploads that would exceed it are refused. Trashed files still count. With lock_total_storage, this is the cap and a redeploy changes it. Otherwise administrators can change it in the app (Settings); once they have, the value saved there wins and this variable is ignored."
  type        = number
  default     = 200

  validation {
    condition     = var.total_storage_limit_gb > 0
    error_message = "total_storage_limit_gb must be greater than 0."
  }
}

variable "max_file_size_gb" {
  description = "Starting limit for a single upload, in GB (1024^3 bytes). Uploads are one S3 request, so 5 GB is the most S3 allows. Administrators can change this in the app (Settings); once they have, the value saved there wins and this variable is ignored."
  type        = number
  default     = 1

  validation {
    condition     = var.max_file_size_gb > 0 && var.max_file_size_gb <= 5
    error_message = "max_file_size_gb must be between 0 and 5 (S3's single-PUT limit)."
  }
}

variable "presign_expiry_seconds" {
  description = "Lifetime of presigned upload/download URLs."
  type        = number
  default     = 900
}

variable "logo_light_file" {
  description = "Optional logo for the light theme, as a path from the repository root. Defaults to logo_file."
  type        = string
  default     = null
}

variable "create_budget" {
  description = "Whether to create the account-wide budget alert. Defaults to true only for the default deployment, so one account doesn't get a duplicate budget per band."
  type        = bool
  default     = null
}

variable "monthly_budget_usd" {
  description = "Monthly cost budget for the whole AWS account, in USD. Alerts at 80% actual, 100% actual and 100% forecast."
  type        = number
  default     = 10

  validation {
    condition     = var.monthly_budget_usd > 0
    error_message = "monthly_budget_usd must be greater than 0."
  }
}

variable "budget_alert_emails" {
  description = "Who gets budget alerts. Defaults to admin_emails when empty."
  type        = list(string)
  default     = []
}
